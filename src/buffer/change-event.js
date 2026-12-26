const Range = require("../text/range");
const { normalizePatchChanges } = require("./text-changes");
const { traversal } = require("../text/point-arithmetic");

// Patch geometry can address the physical boundary between CR and LF. Editor
// points clip that boundary, so retain its code unit when reading patch data.
function indexForPatchPoint(buffer, point) {
  const clipped = buffer.clipPosition(point);
  return buffer.characterIndexForPosition(clipped) + point.column - clipped.column;
}

function changeOrigin(origins) {
  if (origins.size === 0) return "edit";
  return origins.size === 1 ? origins.values().next().value : "mixed";
}

function lazyEventValue(read) {
  let value;
  const set = (next) => {
    value = next;
    read = null;
  };
  return {
    enumerable: true,
    configurable: true,
    get() {
      if (read) set(read());
      return value;
    },
    set,
  };
}

function immutableTransaction({ origin, changes }) {
  const normalized = normalizePatchChanges(changes);
  for (const change of normalized) {
    change.oldRange.freeze();
    change.newRange.freeze();
    Object.freeze(change);
  }
  return Object.freeze({ origin, changes: Object.freeze(normalized) });
}

class ChangeEvent {
  constructor(buffer, changes, origin = "edit") {
    this.origin = origin;
    Object.defineProperty(
      this,
      "changes",
      lazyEventValue(() => Object.freeze(normalizePatchChanges(changes))),
    );

    const start = changes[0].oldStart;
    const { oldEnd, newEnd } = changes[changes.length - 1];
    this.oldRange = new Range(start, oldEnd).freeze();
    this.newRange = new Range(start, newEnd).freeze();
    Object.defineProperty(this, "startIndex", {
      value: indexForPatchPoint(buffer, this.newRange.start),
    });

    const single =
      changes.length === 1 && changes[0].oldTextSource && changes[0].newTextSource
        ? changes[0]
        : null;
    const current = single ? null : buffer.getTextSnapshot();
    const newTextSource =
      single?.newTextSource ??
      current.subtext(this.startIndex, indexForPatchPoint(buffer, this.newRange.end));
    // Resolve offsets relative to the immutable event slice only on demand.
    // Avoid retaining the whole document for a delayed oldText read.
    const restoreOldText = () => {
      const inverse = changes.map((change) => {
        const offset = newTextSource.offsetAt(traversal(change.newStart, start));
        return {
          start: offset,
          end: offset + (change.newTextSource?.length ?? change.newText.length),
          text: change.oldTextSource ?? change.oldText,
        };
      });
      return newTextSource.replaceAll(inverse);
    };
    let oldTextSource = single?.oldTextSource,
      oldText,
      newText;
    Object.defineProperties(this, {
      newTextSource: { value: newTextSource },
      oldTextSource: { get: () => (oldTextSource ??= restoreOldText()) },
      newText: { get: () => (newText ??= newTextSource.toString()) },
      oldText: { get: () => (oldText ??= this.oldTextSource.toString()) },
    });
  }

  isEqual(other) {
    return (
      this.origin === other.origin &&
      this.changes.length === other.changes.length &&
      this.changes.every((change, i) => change.isEqual(other.changes[i])) &&
      this.oldRange.isEqual(other.oldRange) &&
      this.newRange.isEqual(other.newRange)
    );
  }
}

module.exports = {
  ChangeEvent,
  lazyEventValue,
  changeOrigin,
  immutableTransaction,
  indexForPatchPoint,
};
