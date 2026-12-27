"use strict";

const { canPrepareInputIndentation } = require("../worker/protocol");

// Draft history uses original coordinates. Syntax sessions apply each change
// to the result of its predecessor, so their offsets include the running delta.
function sequentialChanges(draft, checkpoint, source) {
  let delta = 0;
  return draft.getChangesSinceCheckpoint(checkpoint).map((change) => {
    const start = source.offsetAt(change.oldRange.start),
      end = source.offsetAt(change.oldRange.end);
    const inserted = change.newTextSource ?? change.newText;
    const result = {
      oldRange: change.oldRange,
      startIndex: start + delta,
      oldEndIndex: end + delta,
      newTextSource: inserted,
    };
    delta += inserted.length - (end - start);
    return result;
  });
}

// Keep planning lazy until the editor has checked its private draft. A bounded
// plan delivers all rows in one batch. Streams keep their own backpressure.
module.exports = function draftIndentation(
  mode,
  { draft, checkpoint, source, ranges, tabLength, interactive, options, signal, isCurrent, check },
) {
  const canPlan = interactive && typeof mode.prepareInputIndentation === "function";
  const canStream = typeof mode.scanPreparedIndentation === "function";
  const changes = canPlan || canStream ? sequentialChanges(draft, checkpoint, source) : null;
  if (canPlan && canPrepareInputIndentation(changes, ranges)) {
    return {
      bounded: true,
      async *scan() {
        const result = await mode.prepareInputIndentation({
          changes,
          ranges,
          tabLength,
          options,
          signal,
          isCurrent,
        });
        check();
        if (result?.kind !== "ready" || !Array.isArray(result.levels))
          throw new TypeError("Invalid prepared input indentation result");
        yield result.levels;
      },
    };
  }
  const scanOptions = { ...options, signal, isCurrent };
  return {
    bounded: false,
    scan: () =>
      canStream
        ? mode.scanPreparedIndentation(changes, ranges, tabLength, scanOptions)
        : mode.scanDraftIndentation(draft, ranges, tabLength, scanOptions),
  };
};
