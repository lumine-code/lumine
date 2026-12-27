"use strict";

const TextBuffer = require("../../../buffer/text-buffer");
const Range = require("../../../text/range");
const runtime = require("../../tree-sitter/runtime");
const { createInputSnapshot, isWhitespaceInsertion } = require("../../tree-sitter/input/snapshot");
const { INLINE_INDENT_ROWS, SNAPSHOT_PACKET_UNITS } = require("../protocol");
const { aborted, waitFor } = require("./request");

const INPUT_PARSE_PRIORITY = -100;

function openSession(host, data) {
  if (host.sessions.has(data.session)) throw new Error("Duplicate syntax session");
  const text = data.initialText ?? "";
  if (typeof text !== "string" || text.length > SNAPSHOT_PACKET_UNITS)
    throw new RangeError("Invalid initial syntax packet");
  const buffer = new TextBuffer({ text });
  buffer.getPath = () => data.path;
  const session = {
    id: data.session,
    buffer,
    scopeName: data.scopeName,
    revision: data.revision,
    generation: 0,
    initialized: false,
    jobs: new Set(),
  };
  host.sessions.set(data.session, session);
  runtime.registerBuffer(buffer, () => host.contextFor(session));
  if (data.rootRanges)
    session.rootRanges = host.grammars.setRootLanguageRanges(buffer, data.rootRanges);
  return { revision: session.revision, generation: session.generation };
}

// Retain available syntax baselines without waiting for parent parsing.
// Fresh reconciliation validates the complete embedded-language graph.
function forkSession(host, session, data, { mode, revision, generation }) {
  const { buffer } = session;
  if (!Number.isSafeInteger(data.target) || host.sessions.has(data.target))
    throw new Error("Invalid speculative syntax session");
  if (data.purpose !== undefined && data.purpose !== "input")
    throw new TypeError("Invalid speculative syntax purpose");
  const source = buffer.getTextSnapshot();
  const copy = new TextBuffer({ text: source });
  copy.getPath = () => buffer.getPath();
  const fork = {
    id: data.target,
    parent: session.id,
    buffer: copy,
    scopeName: session.scopeName,
    revision: 0,
    generation: 0,
    initialized: false,
    purpose: data.purpose,
    forkBase: {
      source,
      draftRevision: copy.getTextRevision(),
      mode,
      revision,
      generation,
      epoch: mode.getSyntaxRequestEpoch(),
    },
    jobs: new Set(),
    initialSyntaxChanges: [],
  };
  host.sessions.set(fork.id, fork);
  (session.forks ??= new Set()).add(fork.id);
  try {
    // Input intent survives transport boundaries. A streamed operation
    // owns this lease through initialization and every acknowledged
    // packet, until its private session is released or invalidated.
    if (fork.purpose === "input") fork.releaseInputPriority = host.acquireInputPriority();
    runtime.registerBuffer(copy, () => host.contextFor(fork));
    const policy = host.grammars.rootLanguageRangesByBuffer.get(buffer)?.descriptor;
    if (policy) fork.rootRanges = host.grammars.setRootLanguageRanges(copy, policy);
    fork.inputBaseline = mode.captureSyntaxSnapshot({ indentationOnly: true });
    fork.initialSyntaxSnapshot = fork.inputBaseline?.fork(copy);
    fork.captureInitialChanges = copy.onDidApplyChanges((batch) =>
      fork.initialSyntaxChanges.push(batch),
    );
    return { revision, generation, value: { id: fork.id } };
  } catch (error) {
    host.closeSession(fork.id);
    throw error;
  }
}

async function settleInputBaseline(host, session, signal) {
  const parent = host.sessions.get(session.parent);
  const { source, draftRevision, mode, revision, generation, epoch } = session.forkBase;
  const current = () => {
    if (
      !parent ||
      host.sessions.get(session.id) !== session ||
      parent.mode !== mode ||
      parent.revision !== revision ||
      parent.generation !== generation ||
      mode.getSyntaxRequestEpoch() !== epoch ||
      parent.buffer.getTextSnapshot() !== source
    )
      throw aborted();
  };
  current();
  if (
    !mode.publicationPending &&
    session.inputBaseline?.complete &&
    session.inputBaseline.epoch === epoch
  ) {
    if (mode.lastTransactionParseError) throw mode.lastTransactionParseError;
    return mode;
  }

  const controller = new AbortController();
  const combined = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;
  session.jobs.add(controller);
  const release =
    session.purpose === "input" ? mode.acquireInputParsePriority(INPUT_PARSE_PRIORITY) : null;
  try {
    const transaction = await waitFor(mode.atGrammarSettlement(), combined);
    combined.throwIfAborted();
    current();
    if (transaction.parseError || mode.lastTransactionParseError)
      throw transaction.parseError ?? mode.lastTransactionParseError;
    const baseline = mode.captureSyntaxSnapshot({ indentationOnly: true });
    session.inputBaseline = baseline;
    session.initialSyntaxSnapshot?.close();
    session.initialSyntaxSnapshot = baseline?.restore(source, draftRevision);
    return mode;
  } finally {
    release?.();
    session.jobs.delete(controller);
  }
}

async function initializeSession(host, session, data, signal) {
  const { buffer } = session;
  if (session.initialized) throw new Error("Syntax document is already initialized");
  session.initialized = true;
  const changes =
    session.parent && data.indentationOptions?.isPastedText === false
      ? session.initialSyntaxChanges.flatMap((batch) => batch.changes)
      : null;
  let snapshot;
  if (changes && isWhitespaceInsertion(changes)) {
    const mode = await settleInputBaseline(host, session, signal);
    signal?.throwIfAborted();
    if (
      host.sessions.get(session.id) !== session ||
      mode.getSyntaxRequestEpoch() !== session.forkBase.epoch
    )
      throw aborted();
    session.inputChanges = changes;
    snapshot = createInputSnapshot(mode, buffer, changes, {
      signal,
      snapshot: session.inputBaseline,
    });
  }
  session.forkBase = null;
  if (snapshot) {
    session.inputSnapshot = snapshot;
    session.mode = snapshot;
    session.captureInitialChanges?.dispose();
    session.initialSyntaxSnapshot?.close();
    session.initialSyntaxSnapshot = null;
    session.initialSyntaxChanges = null;
    return;
  }
  // A parsed ownership proof must discover the complete relevant forest.
  // Token-changing operations retain the ordinary local-context discovery.
  const validateInputOwnership = session.inputChanges && session.inputBaseline?.complete;
  if (session.parent && data.indentationRanges?.length && !validateInputOwnership) {
    const contexts = [];
    let deadline = performance.now() + 4;
    let previousEnd = -1;
    for (const [start, last] of data.indentationRanges) {
      if (
        !Number.isSafeInteger(start) ||
        !Number.isSafeInteger(last) ||
        start <= previousEnd ||
        last < start ||
        last > buffer.getLastRow()
      )
        throw new RangeError("Invalid indentation context");
      let first = Math.max(0, start - 1);
      while (first > previousEnd && first > 0 && buffer.isRowBlank(first)) {
        first--;
        if (performance.now() >= deadline) {
          await new Promise((resolve) => setImmediate(resolve));
          signal?.throwIfAborted();
          if (host.sessions.get(session.id) !== session) throw aborted();
          deadline = performance.now() + 4;
        }
      }
      const context = new Range([first, 0], buffer.clipPosition([last + 1, 0]));
      const previous = contexts.at(-1);
      if (previous?.intersectsWith(context))
        contexts[contexts.length - 1] = previous.union(context);
      else contexts.push(context);
      previousEnd = last;
      if (performance.now() >= deadline) {
        await new Promise((resolve) => setImmediate(resolve));
        signal?.throwIfAborted();
        if (host.sessions.get(session.id) !== session) throw aborted();
        deadline = performance.now() + 4;
      }
    }
    session.indentationRanges = contexts;
    const editedRows = [];
    for (const [start, last] of data.indentationRanges) {
      if (last - start + 1 + editedRows.length > INLINE_INDENT_ROWS) break;
      for (let row = start; row <= last; row++) editedRows.push(row);
    }
    if (
      editedRows.length ===
        data.indentationRanges.reduce((count, [first, last]) => count + last - first + 1, 0) &&
      editedRows.every((row) => data.indentationOptions?.rowOptions?.get(row)?.edited)
    )
      session.editedIndentationRows = editedRows;
  }
  host.installMode(session);
  return;
}

module.exports = { openSession, forkSession, initializeSession, INPUT_PARSE_PRIORITY };
