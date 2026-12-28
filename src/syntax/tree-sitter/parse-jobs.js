"use strict";

const runtime = require("./runtime");
const TreeSitterParser = require("./parser");
const parserScheduler = require("./scheduler");
const waitWithSignal = require("../../base/wait-with-signal");

// The snapshot, included ranges and compacted edits must refer to the same
// submitted revision whether a parser finishes now or resumes on a later turn.
function parseOptions(mode, capture, scopeName, signal, includedRanges, extraEdits, depth) {
  return {
    signal,
    runtimeContext: runtime.contextForBuffer(mode.buffer, scopeName),
    deadlineForSlice: () => parserScheduler.deadline(4000),
    previous: capture.previous,
    edits: extraEdits.length ? Object.freeze([...capture.edits, ...extraEdits]) : capture.edits,
    revision: capture.revision,
    includedRanges: includedRanges ?? undefined,
    allowLocalInjectionReuse: depth > 0 && !mode.indentationOnly,
  };
}

function describeParseFailure(mode, error, { scopeName, includedRanges }) {
  const where = scopeName ? `grammar '${scopeName}'` : "an unknown grammar";
  const ranges = includedRanges?.length ? ` over ${includedRanges.length} included range(s)` : "";
  const detail = `${where}${ranges}, buffer length ${mode.buffer.getLength()}`;
  const wrapped = new Error(`Tree-sitter parse failed in ${detail}: ${error.message}`);
  wrapped.stack = `${wrapped.message}\n${error.stack ?? ""}`;
  wrapped.cause = error;
  if (error.failure) wrapped.failure = error.failure;
  return wrapped;
}

async function parseAsync(
  mode,
  language,
  oldTree,
  includedRanges,
  { scopeName = null, signal, depth = 0, onStart, extraEdits = [], layer: parseLayer } = {},
) {
  if (mode.destroyed || signal?.aborted) return null;
  let pending;
  while (depth === 0 && oldTree && (pending = mode.waitForRootUpdate())) {
    // A slow parse cannot finish between repeat-key events. Coalesce them
    // before copying a tree or capturing a growing revision journal. Ranges
    // still belong to the submitted revision; never pair them with new text.
    const revision = mode.buffer.getTextRevision();
    await waitWithSignal(pending, signal, () => null);
    if (mode.destroyed || signal?.aborted || revision !== mode.buffer.getTextRevision())
      return null;
  }
  // Ranges and compaction edits describe the revision at submission. Capture
  // its input before queuing so a later edit cannot pair them with new text.
  const previous =
    oldTree?.language === language && mode.backgroundSnapshots.has(oldTree) ? oldTree : null;
  const layer = depth === 0 ? mode.rootLanguageLayer : null;
  const checkpoint =
    layer?.backgroundHasErrors && oldTree === layer.backgroundTree ? layer.errorFreeTree : null;
  let capture;
  let fromCheckpoint = false;
  if (checkpoint && checkpoint.language === language && mode.backgroundSnapshots.has(checkpoint)) {
    capture = mode.document.capture(checkpoint);
    fromCheckpoint = capture.previous === checkpoint;
    if (!fromCheckpoint) layer.errorFreeTree = null;
  }
  if (!fromCheckpoint) capture = mode.document.capture(previous);
  const comparison = fromCheckpoint ? mode.document.capture(previous) : null;
  const epoch = mode.getSyntaxRequestEpoch();
  return (async () => {
    // Ordinary documents coalesce edit bursts before leasing a parser.
    // A private indentation candidate already contains its complete edit;
    // delaying it cannot coalesce anything and adds a task to every Enter.
    // It still shares the same bounded synchronous allowance and scheduler.
    if (mode.indentationOnly) await Promise.resolve();
    else await new Promise((resolve) => setImmediate(resolve));
    if (mode.destroyed || signal?.aborted) return null;
    onStart?.();
    const parser = mode.acquireParserForLanguage(language);
    try {
      signal?.throwIfAborted();
      const options = {
        ...parseOptions(mode, capture, scopeName, signal, includedRanges, extraEdits, depth),
        priority: () => mode.parsePriorityForRevision(capture.revision, depth, parseLayer, epoch),
        comparison: mode.indentationOnly
          ? null
          : fromCheckpoint
            ? comparison.previous
              ? {
                  previous: comparison.previous,
                  edits: extraEdits.length
                    ? [...comparison.edits, ...extraEdits]
                    : comparison.edits,
                }
              : null
            : undefined,
      };
      let tree =
        mode.syncTimeoutMicros > 0
          ? parser.tryParseSync(capture.text, {
              ...options,
              deadline: parserScheduler.deadline(mode.syncTimeoutMicros),
            })
          : null;
      if (!tree) tree = await parser.parse(capture.text, options);
      if (!tree) return null;
      mode.backgroundSnapshots.add(tree);
      const details = {
        incremental: tree.incremental && tree.changedRangesBaseRevision === previous?.revision,
      };
      if (fromCheckpoint && details.incremental) details.changedRanges = tree.changedRanges;
      mode.parseDetails.set(tree, details);
      return tree;
    } catch (error) {
      if (error.name === "AbortError" || mode.destroyed) return null;
      throw mode.describeParseFailure(error, { scopeName, includedRanges });
    } finally {
      mode.releaseParserForLanguage(language, parser);
    }
  })().catch((error) => {
    if (error.name === "AbortError" || mode.destroyed) return null;
    throw error;
  });
}

function parse(
  mode,
  language,
  oldTree,
  includedRanges,
  {
    scopeName = null,
    extraEdits = [],
    budgetOnly = false,
    resumable = false,
    signal,
    depth = 0,
    layer,
  } = {},
) {
  if (mode.destroyed) return null;
  const previous =
    oldTree?.language === language && mode.backgroundSnapshots.has(oldTree) ? oldTree : null;
  const capture = mode.document.capture(previous);
  const epoch = mode.getSyntaxRequestEpoch();
  const options = parseOptions(mode, capture, scopeName, signal, includedRanges, extraEdits, depth);
  const parser = mode.acquireParserForLanguage(language);
  const finish = (tree) => {
    if (!tree) return null;
    mode.backgroundSnapshots.add(tree);
    mode.parseDetails.set(tree, { incremental: tree.incremental });
    return tree;
  };
  const fail = (error) => {
    if (error.name === "AbortError" || mode.destroyed) return null;
    throw mode.describeParseFailure(error, { scopeName, includedRanges });
  };
  // A dense diff can require a full reparse below the large-file limit.
  // Restrict suspension to the root update for disjoint replacements in
  // reverse order. Keep explicit reads and bulk comment edits synchronous.
  const bulkRoot =
    mode.useAsyncParsing &&
    !mode.indentationOnly &&
    !budgetOnly &&
    layer != null &&
    layer === mode.rootLanguageLayer &&
    capture.edits.length >= TreeSitterParser.bulkEditLimit &&
    capture.edits.every(
      (edit, i, edits) =>
        edit.oldEndIndex > edit.startIndex &&
        edit.newEndIndex > edit.startIndex &&
        (i === 0 || edit.oldEndIndex < edits[i - 1].startIndex),
    );
  const canResume = resumable || bulkRoot;
  let retained = false;
  try {
    const tree =
      canResume ||
      (budgetOnly && (!mode.shouldParseSynchronously() || mode.shouldBudgetSynchronousParse()))
        ? parser.tryParseSync(capture.text, {
            ...options,
            deadline: parserScheduler.deadline(
              bulkRoot || mode.shouldBudgetSynchronousParse()
                ? (mode.editTimeoutMicros ?? mode.syncTimeoutMicros)
                : mode.syncTimeoutMicros,
            ),
          })
        : parser.parseSync(capture.text, options);
    if (tree) return finish(tree);
    if (mode.shouldBudgetSynchronousParse()) {
      mode.deferLargeBufferUpdates = true;
      mode.lastLargeBufferEditAt = performance.now();
    }
    if (budgetOnly) {
      parser.reset();
      return null;
    }
    if (canResume) {
      retained = true;
      return Promise.resolve()
        .then(() => {
          signal?.throwIfAborted();
          if (mode.destroyed) return null;
          return parser.parse(capture.text, {
            ...options,
            priority: () => mode.parsePriorityForRevision(capture.revision, depth, layer, epoch),
          });
        })
        .then(finish, fail)
        .finally(() => {
          // A queued cancellation has not entered parser.parse's cleanup.
          try {
            if (parser.pending) parser.reset();
          } finally {
            mode.releaseParserForLanguage(language, parser);
          }
        });
    }
    return null;
  } catch (error) {
    return fail(error);
  } finally {
    if (!retained) mode.releaseParserForLanguage(language, parser);
  }
}

module.exports = { describeParseFailure, parseAsync, parse };
