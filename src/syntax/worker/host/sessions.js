"use strict";

const TextBuffer = require("../../../buffer/text-buffer");
const indentationContext = require("./indentation-context");
const runtime = require("../../tree-sitter/runtime");
const { createInputSnapshot, isWhitespaceInsertion } = require("../../tree-sitter/input/snapshot");
const { pendingMoveInput } = require("../../tree-sitter/input/pending-move");
const { SNAPSHOT_PACKET_UNITS } = require("../protocol");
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
// Fresh reconciliation validates the owners needed by the private request.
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

async function settleInputBaseline(host, session, signal, warmRow) {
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
    // Whitespace projection needs the complete forest. For a fresh draft
    // parse only warm the root and the layers near the edit. The row is a
    // scheduling hint; claim() still validates every owner and exact edit.
    const ready =
      warmRow == null
        ? mode.atGrammarSettlement()
        : mode.waitForHighlightRange(mode.buffer.rangeForRow(warmRow), combined);
    const transaction = await waitFor(ready, combined);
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
  // A repeated move or replacement can catch the previous edit between
  // publication of the text and its incremental parse. Without a current
  // baseline the private request would parse the whole document afresh.
  // Only wait on an existing input dependency, never on a cold open or a
  // plain fork. A short sequence of whole-line transfers can replay both
  // journals directly. The draft always gets its own fully parsed tree.
  const project = changes && isWhitespaceInsertion(changes);
  const parentMode = session.forkBase?.mode;
  const warmRow = data.indentationRanges?.[0]?.[0];
  const refreshBaseline =
    session.purpose === "input" &&
    Number.isSafeInteger(warmRow) &&
    !session.inputBaseline?.complete &&
    parentMode.rootLanguageLayer?.backgroundTree &&
    !parentMode.hasExternalInjectionContent &&
    (parentMode.transactionChangeCount > 0 || !parentMode.publicationPending);
  // A current root can still be waiting for unrelated highlights. A valid
  // input snapshot already supplies it. Only a missing snapshot needs a seed.
  const move =
    refreshBaseline &&
    !project &&
    !data.singleUseInput &&
    pendingMoveInput(session.forkBase, changes);
  if (move && !session.inputBaseline) session.initialMoveInput = move;
  let snapshot;
  if (project || (refreshBaseline && !move)) {
    const mode = await settleInputBaseline(host, session, signal, project ? undefined : warmRow);
    signal?.throwIfAborted();
    if (
      host.sessions.get(session.id) !== session ||
      mode.getSyntaxRequestEpoch() !== session.forkBase.epoch
    )
      throw aborted();
    if (project) {
      session.inputChanges = changes;
      snapshot = createInputSnapshot(mode, buffer, changes, {
        signal,
        snapshot: session.inputBaseline,
      });
    }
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
  if (session.parent && data.indentationRanges?.length) {
    const check = () => {
      signal?.throwIfAborted();
      if (host.sessions.get(session.id) !== session) throw aborted();
    };
    const ownership =
      session.inputChanges && session.inputBaseline?.complete ? session.inputBaseline : null;
    const context = await indentationContext(buffer, data, ownership, check);
    check();
    session.indentationRanges = context?.ranges;
    session.editedIndentationRows = context?.editedRows;
  }
  host.installMode(session);
  return;
}

module.exports = { openSession, forkSession, initializeSession, INPUT_PARSE_PRIORITY };
