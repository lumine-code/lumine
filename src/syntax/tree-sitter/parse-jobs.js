"use strict";

const runtime = require("./runtime");
const TreeSitterParser = require("./parser");
const parserScheduler = require("./scheduler");
const waitWithSignal = require("../../base/wait-with-signal");
const { captureMoveInput, recoverCombinedMove, recoverRootMove } = require("./input/pending-move");
const preparedMove = require("./input/prepared-move");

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

// Explicit reads and indentation candidates require the ordinary snapshot.
// Only a root update can discard a dense journal before asking for a parser.
function captureInput(mode, previous, layer) {
  if (mode.initialMoveInput && !previous && layer && layer === mode.rootLanguageLayer) {
    const input = captureMoveInput(mode, layer);
    if (input) return input;
  }
  if (
    previous &&
    mode.useAsyncParsing &&
    !mode.indentationOnly &&
    layer != null &&
    layer === mode.rootLanguageLayer
  )
    return mode.document.captureForRoot(previous, TreeSitterParser.bulkEditLimit);
  return mode.document.capture(previous);
}

function tryParseSync(mode, parser, previous, capture, options, timeout) {
  const deadline = parserScheduler.deadline(timeout);
  const root = mode.rootLanguageLayer;
  if (
    capture.replacements &&
    previous &&
    !options.includedRanges &&
    !options.edits.length &&
    mode.grammar?.queryPaths?.interchangeableAsciiGraphicCharacters === true &&
    !root.rootRangeInvalidationPending &&
    !root.rootRangesRestricted &&
    !root.hasInjectionDescendants()
  ) {
    options.signal?.throwIfAborted();
    const reused = runtime.run(options.runtimeContext, () =>
      TreeSitterParser.reuseAsciiGraphics(
        previous,
        capture.text,
        capture.revision,
        capture.replacements,
        deadline,
      ),
    );
    if (reused) return reused;
  }
  return parser.tryParseSync(capture.text, { ...options, deadline });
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
  if (!fromCheckpoint) capture = captureInput(mode, previous, parseLayer);
  if (parseLayer?.moveCheckpoint && !extraEdits.length) {
    const recovery =
      depth === 0
        ? recoverRootMove(parseLayer, capture, includedRanges)
        : recoverCombinedMove(parseLayer, capture, includedRanges);
    if (recovery) {
      capture = recovery;
      fromCheckpoint = true;
    }
  }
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
      // A recovered combined child can reuse the clean draft. Its capture
      // starts at the same clean checkpoint, but changed ranges still need
      // the intervening live tree and its separate edit journal.
      if (
        mode.preparedMove &&
        !extraEdits.length &&
        (!fromCheckpoint || (depth > 0 && options.comparison))
      )
        options.preparedMove = preparedMove.claim(mode, parseLayer, capture, includedRanges);
      let tree =
        mode.syncTimeoutMicros > 0
          ? tryParseSync(mode, parser, previous, capture, options, mode.syncTimeoutMicros)
          : null;
      if (!tree) tree = await parser.parse(capture.text, options);
      if (fromCheckpoint && depth > 0 && tree?.rootNode.hasError) {
        // A still-invalid combined child can recover differently from an
        // earlier clean seed (for example a Python print statement versus
        // a call). Repeat the ordinary parse before exposing any nodes.
        if (mode.destroyed || signal?.aborted) return null;
        fromCheckpoint = false;
        options.previous = previous;
        options.edits = comparison.edits;
        options.comparison = mode.indentationOnly ? null : undefined;
        tree =
          mode.syncTimeoutMicros > 0
            ? tryParseSync(mode, parser, previous, comparison, options, mode.syncTimeoutMicros)
            : null;
        if (!tree) tree = await parser.parse(comparison.text, options);
      }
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
  const capture = captureInput(mode, previous, budgetOnly ? null : layer);
  const epoch = mode.getSyntaxRequestEpoch();
  const options = parseOptions(mode, capture, scopeName, signal, includedRanges, extraEdits, depth);
  if (mode.preparedMove && !budgetOnly && !extraEdits.length)
    options.preparedMove = preparedMove.claim(mode, layer, capture, includedRanges);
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
  // A full root reparse can exceed the edit budget even in a small file.
  const canResume = resumable || capture.bulkReplacement;
  let retained = false;
  try {
    const tree =
      canResume ||
      (budgetOnly && (!mode.shouldParseSynchronously() || mode.shouldBudgetSynchronousParse()))
        ? tryParseSync(
            mode,
            parser,
            previous,
            capture,
            options,
            capture.bulkReplacement || mode.shouldBudgetSynchronousParse()
              ? (mode.editTimeoutMicros ?? mode.syncTimeoutMicros)
              : mode.syncTimeoutMicros,
          )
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
