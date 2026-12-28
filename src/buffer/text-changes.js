const { TextPatch: Patch } = require("../text/model/text-model");
const Range = require("../text/range");
const { traverse, traversal } = require("../text/point-arithmetic");

exports.debounce = function debounce(fn, wait) {
  let timestamp, timeout;

  function later() {
    const last = Date.now() - timestamp;
    if (last < wait && last >= 0) {
      timeout = setTimeout(later, wait - last);
    } else {
      timeout = null;
      fn();
    }
  }

  function debounced() {
    timestamp = Date.now();
    if (timeout == null) timeout = setTimeout(later, wait);
  }
  debounced.cancel = () => {
    if (timeout != null) clearTimeout(timeout);
    timeout = null;
  };
  return debounced;
};

exports.spliceArray = function spliceArray(array, start, removedCount, insertedItems = []) {
  if (insertedItems === array) insertedItems = insertedItems.slice();
  const oldLength = array.length;
  const insertedCount = insertedItems.length;
  removedCount = Math.min(removedCount, oldLength - start);
  const lengthDelta = insertedCount - removedCount;
  // Small row edits are the hot path in display caches. Let V8 move the
  // unchanged tail in bulk instead of assigning every following row in JS.
  // Bound both sides: splice allocates a removed-items array and spreading a
  // large insertion can exceed the argument limit. Keep the streaming path
  // for large edits and array-like invalidation spans.
  if (
    lengthDelta !== 0 &&
    Number.isInteger(start) &&
    start >= 0 &&
    start <= oldLength &&
    Number.isInteger(removedCount) &&
    removedCount >= 0 &&
    removedCount <= 1024 &&
    insertedCount <= 1024 &&
    Array.isArray(insertedItems)
  ) {
    array.splice(start, removedCount, ...insertedItems);
    return;
  }
  const newLength = oldLength + lengthDelta;

  if (lengthDelta > 0) {
    array.length = newLength;
    for (let i = newLength - 1, end = start + insertedCount; i >= end; i--) {
      array[i] = array[i - lengthDelta];
    }
  } else if (lengthDelta < 0) {
    for (let i = start + insertedCount, end = newLength; i < end; i++) {
      array[i] = array[i - lengthDelta];
    }
    array.length = newLength;
  }

  for (let i = 0; i < insertedItems.length; i++) {
    array[start + i] = insertedItems[i];
  }
};

exports.patchFromChanges = function patchFromChanges(changes) {
  const patch = new Patch();
  for (let i = 0; i < changes.length; i++) {
    const { oldStart, oldEnd, newStart, newEnd } = changes[i];
    const oldText = changes[i].oldTextSource ?? changes[i].oldText;
    const newText = changes[i].newTextSource ?? changes[i].newText;
    const oldExtent = traversal(oldEnd, oldStart);
    const newExtent = traversal(newEnd, newStart);
    patch.splice(newStart, oldExtent, newExtent, oldText, newText);
  }
  return patch;
};

// A single splice is already compact. Keep its existing JS strings instead of
// copying them into a Patch and immediately copying them back out. Undo
// updates may have different old/new starts, so anchor both ranges at newStart
// just as patchFromChanges does. Fresh points preserve the patch result's
// independence when event consumers freeze or retain their ranges.
exports.compactPatchChanges = function compactPatchChanges(changes) {
  if (
    changes.some(
      (change) =>
        (change.oldTextSource?.length ?? 0) > 1024 * 1024 ||
        (change.newTextSource?.length ?? 0) > 1024 * 1024,
    )
  )
    return exports.patchFromChanges(changes).getChanges();
  if (changes.length !== 1) {
    const independent = compactIndependentRows(changes) ?? compactIndependentSplices(changes);
    return independent ?? exports.patchFromChanges(changes).getChanges();
  }
  const { oldStart, oldEnd, newStart, newEnd, oldText, newText } = changes[0];
  // Keep coordinate coercion and saturation for nonstandard coordinates. In
  // particular, clipPosition permits fractions even though patch edits use
  // integer coordinates. The common path only handles ordinary text splices.
  if (
    typeof oldText !== "string" ||
    typeof newText !== "string" ||
    !isOrdinaryPatchPoint(oldStart) ||
    !isOrdinaryPatchPoint(oldEnd) ||
    !isOrdinaryPatchPoint(newStart) ||
    !isOrdinaryPatchPoint(newEnd)
  )
    return exports.patchFromChanges(changes).getChanges();
  const oldExtent = traversal(oldEnd, oldStart);
  const newExtent = traversal(newEnd, newStart);
  if (!isOrdinaryPatchPoint(oldExtent) || !isOrdinaryPatchPoint(newExtent)) {
    return exports.patchFromChanges(changes).getChanges();
  }
  if (
    oldExtent.row === 0 &&
    oldExtent.column === 0 &&
    newExtent.row === 0 &&
    newExtent.column === 0
  ) {
    return [];
  }
  const rebasedOldEnd = traverse(newStart, oldExtent);
  const rebasedNewEnd = traverse(newStart, newExtent);
  if (!isOrdinaryPatchPoint(rebasedOldEnd) || !isOrdinaryPatchPoint(rebasedNewEnd)) {
    return exports.patchFromChanges(changes).getChanges();
  }
  return [
    Object.defineProperties(
      {
        oldStart: { row: newStart.row + 0, column: newStart.column + 0 },
        oldEnd: { row: rebasedOldEnd.row + 0, column: rebasedOldEnd.column + 0 },
        newStart: { row: newStart.row + 0, column: newStart.column + 0 },
        newEnd: { row: rebasedNewEnd.row + 0, column: rebasedNewEnd.column + 0 },
        oldText,
        newText,
      },
      {
        oldTextSource: { value: changes[0].oldTextSource },
        newTextSource: { value: changes[0].newTextSource },
      },
    ),
  ];
};

// Recover original coordinates from ordered disjoint splices using the old
// and new end of the previous change, including row shifts. Overlaps and mixed
// ordering retain the general composer.
function compactIndependentSplices(changes) {
  // Reverse diffs already carry original coordinates. A replacement can
  // change its end column without moving a later edit on a separate row.
  if (changes.length > 1 && changes[0].oldStart.row > changes[1].oldStart.row) {
    let nextRow = Infinity;
    for (const { oldStart, oldEnd, newStart, newEnd } of changes) {
      if (
        oldStart.row !== newStart.row ||
        oldStart.column !== newStart.column ||
        oldEnd.row !== newEnd.row ||
        oldEnd.row >= nextRow
      )
        return null;
      nextRow = oldStart.row;
    }
    return Patch.fromIndependentChanges(changes.toReversed())?.getChanges() ?? null;
  }
  let previousOldEnd = { row: 0, column: 0 },
    previousNewEnd = previousOldEnd;
  const canonical = [];
  for (const change of changes) {
    const { oldStart, oldEnd, newStart, newEnd, oldText, newText } = change;
    if (
      ![oldStart, oldEnd, newStart, newEnd].every(isOrdinaryPatchPoint) ||
      typeof oldText !== "string" ||
      typeof newText !== "string" ||
      oldStart.row !== newStart.row ||
      oldStart.column !== newStart.column ||
      oldStart.row < previousNewEnd.row ||
      (oldStart.row === previousNewEnd.row && oldStart.column < previousNewEnd.column)
    )
      return null;
    const originalStart = traverse(previousOldEnd, traversal(oldStart, previousNewEnd));
    const originalEnd = traverse(originalStart, traversal(oldEnd, oldStart));
    canonical.push({
      oldStart: originalStart,
      oldEnd: originalEnd,
      newStart,
      newEnd,
      oldText,
      newText,
    });
    previousOldEnd = originalEnd;
    previousNewEnd = newEnd;
  }
  return Patch.fromIndependentChanges(canonical)?.getChanges() ?? null;
}

function compactIndependentRows(changes) {
  const rows = new Set();
  for (const { oldStart, oldEnd, newStart, newEnd, oldText, newText } of changes) {
    if (
      !isOrdinaryPatchPoint(oldStart) ||
      !isOrdinaryPatchPoint(oldEnd) ||
      !isOrdinaryPatchPoint(newStart) ||
      !isOrdinaryPatchPoint(newEnd) ||
      typeof oldText !== "string" ||
      typeof newText !== "string" ||
      oldStart.row !== oldEnd.row ||
      oldStart.row !== newStart.row ||
      oldStart.row !== newEnd.row ||
      oldStart.column !== newStart.column ||
      oldEnd.column - oldStart.column !== oldText.length ||
      newEnd.column - newStart.column !== newText.length ||
      oldText.includes("\n") ||
      newText.includes("\n") ||
      rows.has(oldStart.row)
    )
      return null;
    rows.add(oldStart.row);
  }
  return changes
    .filter(({ oldText, newText }) => oldText.length || newText.length)
    .map(({ oldStart, oldEnd, newStart, newEnd, oldText, newText }) => ({
      oldStart: { row: oldStart.row + 0, column: oldStart.column + 0 },
      oldEnd: { row: oldEnd.row + 0, column: oldEnd.column + 0 },
      newStart: { row: newStart.row + 0, column: newStart.column + 0 },
      newEnd: { row: newEnd.row + 0, column: newEnd.column + 0 },
      oldText,
      newText,
    }))
    .sort((a, b) => a.oldStart.row - b.oldStart.row);
}

function isOrdinaryPatchPoint(point) {
  return (
    Number.isInteger(point.row) &&
    point.row >= 0 &&
    point.row <= 0xffffffff &&
    Number.isInteger(point.column) &&
    point.column >= 0 &&
    point.column <= 0xffffffff
  );
}

exports.normalizePatchChanges = function normalizePatchChanges(changes) {
  return changes.map(
    (change) =>
      new TextChange(
        Range(change.oldStart, change.oldEnd),
        Range(change.newStart, change.newEnd),
        change.oldTextSource ?? change.oldText,
        change.newTextSource ?? change.newText,
      ),
  );
};

exports.extentForText = function extentForText(text) {
  let lastLineStartIndex = 0;
  let row = 0;
  let newlineIndex = text.indexOf("\n");
  while (newlineIndex !== -1) {
    row++;
    lastLineStartIndex = newlineIndex + 1;
    newlineIndex = text.indexOf("\n", lastLineStartIndex);
  }
  return { row, column: text.length - lastLineStartIndex };
};

class TextChange {
  constructor(oldRange, newRange, oldText, newText) {
    this.oldRange = oldRange;
    this.newRange = newRange;
    if (typeof oldText === "string") this.oldText = oldText;
    else {
      Object.defineProperty(this, "oldTextSource", { value: oldText });
      Object.defineProperty(this, "oldText", { enumerable: true, get: () => oldText.toString() });
    }
    if (typeof newText === "string") this.newText = newText;
    else {
      Object.defineProperty(this, "newTextSource", { value: newText });
      Object.defineProperty(this, "newText", { enumerable: true, get: () => newText.toString() });
    }
  }

  isEqual(other) {
    return (
      this.oldRange.isEqual(other.oldRange) &&
      this.newRange.isEqual(other.newRange) &&
      (this.oldTextSource && other.oldTextSource
        ? this.oldTextSource.equals(other.oldTextSource)
        : this.oldText === other.oldText) &&
      (this.newTextSource && other.newTextSource
        ? this.newTextSource.equals(other.newTextSource)
        : this.newText === other.newText)
    );
  }
}

Object.defineProperty(TextChange.prototype, "start", {
  get() {
    return this.newRange.start;
  },
  enumerable: false,
});

Object.defineProperty(TextChange.prototype, "oldStart", {
  get() {
    return this.oldRange.start;
  },
  enumerable: false,
});

Object.defineProperty(TextChange.prototype, "newStart", {
  get() {
    return this.newRange.start;
  },
  enumerable: false,
});

Object.defineProperty(TextChange.prototype, "oldEnd", {
  get() {
    return this.oldRange.end;
  },
  enumerable: false,
});

Object.defineProperty(TextChange.prototype, "newEnd", {
  get() {
    return this.newRange.end;
  },
  enumerable: false,
});

Object.defineProperty(TextChange.prototype, "oldExtent", {
  get() {
    return this.oldRange.getExtent();
  },
  enumerable: false,
});

Object.defineProperty(TextChange.prototype, "newExtent", {
  get() {
    return this.newRange.getExtent();
  },
  enumerable: false,
});
