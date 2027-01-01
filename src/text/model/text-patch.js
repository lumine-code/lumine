const PieceTree = require("./piece-tree");
const ChangeTree = require("./change-tree");
const TextChangeMap = require("./change-map");
const point = (p) => ({ row: p.row + 0, column: p.column + 0 });
const coordinate = (value) => Math.min(0xffffffff, Math.max(0, Math.trunc(value) || 0));
const inputPoint = (p) => ({ row: coordinate(p.row), column: coordinate(p.column) });
const compare = (a, b) => a.row - b.row || a.column - b.column;
const traverse = (a, b) => ({
  row: Math.min(0xffffffff, a.row + b.row),
  column: b.row ? b.column : Math.min(0xffffffff, a.column + b.column),
});
const distance = (a, b) => ({
  row: a.row - b.row,
  column: a.row === b.row ? a.column - b.column : a.column,
});
const shift = (p, before, after) => traverse(after, distance(p, before));
const zero = (p) => p.row === 0 && p.column === 0;
const asText = (value) =>
  value == null ? null : value instanceof PieceTree ? value : new PieceTree(value);
const append = (a, b) => a.replace(a.length, a.length, b);

// Geometry records are immutable once stored in ChangeTree. Lazy suffix shifts
// create new records, while copied roots can safely share this frozen snapshot.
// Text-bearing records stay uncached so their lazy flattened strings do not
// acquire the lifetime of a persistent patch merely because it was queried.
const geometrySnapshots = new WeakMap();

function snapshot(change) {
  const geometryOnly = change.oldSource == null && change.newSource == null;
  const cached = geometryOnly && geometrySnapshots.get(change);
  if (cached) return cached;
  let oldText, newText;
  const result = {
    oldStart: Object.freeze(point(change.oldStart)),
    oldEnd: Object.freeze(point(change.oldEnd)),
    newStart: Object.freeze(point(change.newStart)),
    newEnd: Object.freeze(point(change.newEnd)),
  };
  Object.defineProperties(result, {
    oldTextSource: { value: change.oldSource },
    newTextSource: { value: change.newSource },
  });
  if (change.oldSource && change.newSource)
    Object.defineProperties(result, {
      oldText: { enumerable: true, get: () => (oldText ??= change.oldSource.toString()) },
      newText: { enumerable: true, get: () => (newText ??= change.newSource.toString()) },
    });
  Object.freeze(result);
  if (geometryOnly) geometrySnapshots.set(change, result);
  return result;
}

function lowerBound(array, predicate) {
  if (array instanceof ChangeTree) return array.lowerBound(predicate);
  let low = 0,
    high = array.length;
  while (low < high) {
    const middle = Math.floor((low + high) / 2);
    if (predicate(array[middle])) high = middle;
    else low = middle + 1;
  }
  return low;
}

class Patch {
  #changes = new ChangeTree();
  #merge;
  #discardIdentities = false;
  constructor({ mergeAdjacentChanges = true, discardIdentityChanges = false } = {}) {
    this.#merge = mergeAdjacentChanges;
    this.#discardIdentities = discardIdentityChanges;
  }

  // TextBuffer has already checked that these are equal single-line
  // insertions on distinct, increasing rows. Reuse the store's immutable
  // fragments and keep a single start point for all three coincident ends.
  static fromColumnInsertions(column, inserted, removed) {
    const patch = new Patch();
    patch.#changes = new ChangeTree(
      column.map(({ newStart, newEnd }) => {
        const start = point(newStart);
        return {
          oldStart: start,
          oldEnd: start,
          newStart: start,
          newEnd: point(newEnd),
          oldSource: removed,
          newSource: inserted,
        };
      }),
    );
    return patch;
  }

  static fromIndependentChanges(changes, { discardIdentityChanges = false } = {}) {
    const records = [],
      texts = new Map();
    const source = (value) => {
      if (typeof value !== "string" || value.length > 1024) return asText(value);
      if (texts.has(value)) return texts.get(value);
      const text = asText(value);
      if (texts.size < 128) texts.set(value, text);
      return text;
    };
    let previous = null;
    for (const change of changes) {
      const { oldStart, oldEnd, newStart, newEnd } = change;
      if (
        ![oldStart, oldEnd, newStart, newEnd].every(
          (p) => p && coordinate(p.row) === p.row && coordinate(p.column) === p.column,
        ) ||
        (previous &&
          (compare(oldStart, previous.oldEnd) < 0 || compare(oldStart, previous.oldStart) <= 0)) ||
        compare(oldEnd, oldStart) < 0 ||
        compare(newEnd, newStart) < 0 ||
        compare(
          newStart,
          previous ? shift(oldStart, previous.oldEnd, previous.newEnd) : oldStart,
        ) !== 0
      )
        return null;
      const oldSource = source(change.oldTextSource ?? change.oldText);
      const newSource = source(change.newTextSource ?? change.newText);
      if (
        !oldSource ||
        !newSource ||
        compare(oldSource.positionAt(oldSource.length), distance(oldEnd, oldStart)) !== 0 ||
        compare(newSource.positionAt(newSource.length), distance(newEnd, newStart)) !== 0
      )
        return null;
      previous = change;
      if (
        (!oldSource.length && !newSource.length) ||
        (discardIdentityChanges && oldSource.equals(newSource))
      )
        continue;
      const record = {
        oldStart: point(oldStart),
        oldEnd: point(oldEnd),
        newStart: point(newStart),
        newEnd: point(newEnd),
        oldSource,
        newSource,
      };
      const last = records.at(-1);
      if (last && compare(last.oldEnd, oldStart) === 0 && compare(last.newEnd, newStart) === 0) {
        last.oldEnd = record.oldEnd;
        last.newEnd = record.newEnd;
        last.oldSource = append(last.oldSource, oldSource);
        last.newSource = append(last.newSource, newSource);
      } else records.push(record);
    }
    const patch = new Patch({ discardIdentityChanges });
    patch.#changes = new ChangeTree(records);
    return patch;
  }

  // Draft deltas arrive in reverse order. Merge the two ordered streams in
  // the coordinates of the document just before this keystroke.
  composeRowEdits(deltas) {
    if (!this.#merge || this.coordinateMap) return null;
    return this.#composeRowEdits(deltas.length, (index) => {
      const { oldRange, newRange, removed, inserted } = deltas[deltas.length - 1 - index];
      return {
        oldStart: oldRange.start,
        oldEnd: oldRange.end,
        newStart: newRange.start,
        newEnd: newRange.end,
        oldSource: removed,
        newSource: inserted,
      };
    });
  }

  #composeRowEdits(count, changeAt) {
    // When the existing patch dwarfs the edits, logarithmic splices cost
    // less than copying the entire patch for each keystroke.
    if (this.#changes.length > count * Math.ceil(Math.log2(this.#changes.length + 1))) return null;
    const records = [];
    const existing = this.#changes[Symbol.iterator]();
    const advance = () => {
      let h = existing.next().value;
      // History can include identities. Match the first stage of compose()
      // before deciding which existing change an edit touches.
      if (!this.#discardIdentities) {
        while (h?.oldSource && h.newSource && h.oldSource.equals(h.newSource))
          h = existing.next().value;
      }
      return h;
    };
    let next = advance();
    let previous, lastEdit, prior;
    const savedPoint = (p) => (previous ? shift(p, previous.newEnd, previous.oldEnd) : point(p));

    // Only the most recent row edit can move a subsequent hunk. Keep the
    // unshifted end as the anchor for mapping new edits back to saved text.
    const retain = () => {
      const h = next;
      previous = h;
      next = advance();
      if (lastEdit && h.newStart.row === lastEdit.oldEnd.row) {
        records.push({
          ...h,
          newStart: shift(h.newStart, lastEdit.oldEnd, lastEdit.newEnd),
          newEnd: shift(h.newEnd, lastEdit.oldEnd, lastEdit.newEnd),
        });
      } else records.push(h);
    };

    for (let index = 0; index < count; index++) {
      const edit = changeAt(index);
      const {
        oldStart: start,
        oldEnd: end,
        newStart,
        newEnd,
        oldSource: removed,
        newSource: inserted,
      } = edit;
      if (
        !removed ||
        !inserted ||
        (lastEdit && start.row <= lastEdit.oldEnd.row) ||
        end.row !== newEnd.row ||
        compare(start, newStart) !== 0
      )
        return null;
      while (next && compare(next.newEnd, start) < 0) retain();
      lastEdit = edit;

      if (!next || compare(next.newStart, end) > 0) {
        if (!removed.equals(inserted)) {
          records.push({
            oldStart: savedPoint(start),
            oldEnd: savedPoint(end),
            newStart: point(newStart),
            newEnd: point(newEnd),
            oldSource: removed,
            newSource: inserted,
          });
        }
        continue;
      }

      const h = next;
      next = advance();
      if (!h.oldSource || !h.newSource || (next && compare(next.newStart, end) <= 0)) return null;
      if (start.row !== end.row) {
        // Line diffs include their terminators. A replacement that contains
        // one earlier change can recover the saved text in a single splice.
        // Partial overlaps need the general algorithm to retain both edges.
        if (compare(start, h.newStart) > 0 || compare(end, h.newEnd) < 0) return null;
        const exact = compare(start, h.newStart) === 0 && compare(end, h.newEnd) === 0;
        const oldSource = exact
          ? h.oldSource
          : removed.replace(
              removed.offsetAt(distance(h.newStart, start)),
              removed.offsetAt(distance(h.newEnd, start)),
              h.oldSource,
            );
        if (!oldSource.equals(inserted)) {
          records.push({
            oldStart: savedPoint(start),
            oldEnd: shift(end, h.newEnd, h.oldEnd),
            newStart: point(start),
            newEnd: point(newEnd),
            oldSource,
            newSource: inserted,
          });
        }
        previous = h;
        continue;
      }
      if (h.newStart.row !== h.newEnd.row) return null;
      previous = h;
      const left = Math.max(0, h.newStart.column - start.column);
      const right = Math.max(0, end.column - h.newEnd.column);
      let oldSource = h.oldSource;
      if (left) oldSource = append(removed.subtext(0, left), oldSource);
      if (right) oldSource = append(oldSource, removed.subtext(removed.length - right));
      // Equal repeated inserts share immutable sources both in the original
      // batch and after grouping. They need only one concatenation.
      const from = Math.max(0, start.column - h.newStart.column);
      const to = Math.min(h.newSource.length, end.column - h.newStart.column);
      if (
        prior?.source !== h.newSource ||
        prior.from !== from ||
        prior.to !== to ||
        prior.inserted !== inserted
      ) {
        prior = {
          source: h.newSource,
          from,
          to,
          inserted,
          result: h.newSource.replace(from, to, inserted),
        };
      }
      const newSource = prior.result;
      if (oldSource.equals(newSource)) continue;
      const column = h.newStart.column - left;
      records.push({
        oldStart: { row: h.oldStart.row, column: h.oldStart.column - left },
        oldEnd: { row: h.oldEnd.row, column: h.oldEnd.column + right },
        newStart: { row: start.row, column },
        newEnd: { row: start.row, column: column + newSource.length },
        oldSource,
        newSource,
      });
    }
    while (next) retain();
    const patch = new Patch({ discardIdentityChanges: this.#discardIdentities });
    patch.#changes = new ChangeTree(records);
    return patch;
  }

  #project(position, axis, end = false) {
    const from = axis === "new" ? "new" : "old";
    const to = from === "new" ? "old" : "new";
    if (end) {
      const boundary = lowerBound(this.#changes, (h) => compare(h[`${from}Start`], position) >= 0);
      const next = this.#changes.at(boundary);
      if (next && compare(next[`${from}Start`], position) === 0) return point(next[`${to}Start`]);
    }
    const index = lowerBound(this.#changes, (h) => compare(h[`${from}Start`], position) > 0) - 1;
    if (index < 0) return point(position);
    const h = this.#changes.at(index);
    if (compare(position, h[`${from}End`]) < 0) return point(h[`${to}${end ? "End" : "Start"}`]);
    return traverse(h[`${to}End`], distance(position, h[`${from}End`]));
  }

  splice(start, oldExtent, newExtent, oldText, newText) {
    start = inputPoint(start);
    oldExtent = inputPoint(oldExtent);
    newExtent = inputPoint(newExtent);
    if (zero(oldExtent) && zero(newExtent)) return;
    const end = traverse(start, oldExtent),
      insertedEnd = traverse(start, newExtent);
    const deleted = asText(oldText),
      inserted = asText(newText);
    if (this.coordinateMap)
      this.coordinateMap = TextChangeMap.compose([
        this.coordinateMap,
        TextChangeMap.fromChanges([
          {
            oldStart: start,
            oldEnd: end,
            newStart: start,
            newEnd: insertedEnd,
            oldTextSource: deleted,
            newTextSource: inserted,
          },
        ]),
      ]);
    // History starts a patch for each edit. Until the first change exists
    // both coordinate spaces coincide and there is no suffix to shift.
    if (!this.#changes.length) {
      return this.#replace(0, 0, {
        oldStart: start,
        oldEnd: end,
        newStart: start,
        newEnd: insertedEnd,
        oldSource: inserted && deleted,
        newSource: deleted && inserted,
      });
    }
    this.#spliceExisting(start, oldExtent, end, insertedEnd, deleted, inserted);
  }

  #spliceExisting(start, oldExtent, end, insertedEnd, deleted, inserted) {
    const first = lowerBound(this.#changes, (h) =>
      this.#merge ? compare(h.newEnd, start) >= 0 : compare(h.newEnd, start) > 0,
    );
    let last = lowerBound(this.#changes, (h) =>
      this.#merge ? compare(h.newStart, end) > 0 : compare(h.newStart, end) >= 0,
    );
    last = Math.max(first, last);
    const overlapping = this.#changes.slice(first, last);
    const mergedStart =
      overlapping.length && compare(overlapping[0].newStart, start) < 0
        ? overlapping[0].newStart
        : start;
    const mergedEnd =
      overlapping.length && compare(overlapping.at(-1).newEnd, end) > 0
        ? overlapping.at(-1).newEnd
        : end;
    const oldStart =
      overlapping.length && compare(mergedStart, overlapping[0].newStart) === 0
        ? point(overlapping[0].oldStart)
        : this.#project(mergedStart, "new");
    const oldEnd =
      !overlapping.length && zero(oldExtent)
        ? point(oldStart)
        : overlapping.length && compare(mergedEnd, overlapping.at(-1).newEnd) === 0
          ? point(overlapping.at(-1).oldEnd)
          : this.#project(mergedEnd, "new", true);
    let oldSource = null,
      newSource = null;
    if (deleted && inserted && !overlapping.length) {
      oldSource = deleted;
      newSource = inserted;
    } else if (deleted && inserted && overlapping.every((h) => h.oldSource && h.newSource)) {
      let current = deleted;
      if (compare(mergedStart, start) < 0) {
        const h = overlapping[0];
        const length = h.newSource.offsetAt(distance(start, h.newStart));
        current = append(h.newSource.subtext(0, length), current);
      }
      if (compare(mergedEnd, end) > 0) {
        const h = overlapping.at(-1);
        current = append(
          current,
          h.newSource.subtext(h.newSource.offsetAt(distance(end, h.newStart))),
        );
      }
      const begin = current.offsetAt(distance(start, mergedStart));
      const finish = current.offsetAt(distance(end, mergedStart));
      newSource = current.replace(begin, finish, inserted);
      oldSource = current;
      for (let index = overlapping.length - 1; index >= 0; index--) {
        const h = overlapping[index];
        const a = oldSource.offsetAt(distance(h.newStart, mergedStart));
        const b = oldSource.offsetAt(distance(h.newEnd, mergedStart));
        oldSource = oldSource.replace(a, b, h.oldSource);
      }
    }
    const next = {
      oldStart,
      oldEnd,
      newStart: point(mergedStart),
      newEnd: shift(mergedEnd, end, insertedEnd),
      oldSource,
      newSource,
    };
    this.#changes.shiftSuffix(last, null, null, end, insertedEnd);
    this.#replace(first, last - first, next);
  }

  #replace(first, count, next) {
    const { oldSource, newSource } = next;
    const empty =
      (compare(next.oldStart, next.oldEnd) === 0 && compare(next.newStart, next.newEnd) === 0) ||
      (this.#discardIdentities && oldSource && newSource && oldSource.equals(newSource));
    this.#changes.splice(first, count, empty ? [] : [next]);
  }

  spliceOld(start, oldExtent, newExtent) {
    start = inputPoint(start);
    oldExtent = inputPoint(oldExtent);
    newExtent = inputPoint(newExtent);
    if (!this.#changes.length) return;
    const end = traverse(start, oldExtent),
      nextEnd = traverse(start, newExtent);
    const first = lowerBound(this.#changes, (h) => compare(h.oldEnd, start) > 0);
    const last = lowerBound(
      this.#changes,
      (h) => compare(h.oldStart, end) >= 0 && compare(h.oldStart, start) > 0,
    );
    const suffixIndex = Math.max(first, last);
    const lower = first > 0 ? this.#changes.at(first - 1) : null;
    const upper = this.#changes.at(suffixIndex);
    if (upper) {
      const anchor = lower ? traverse(lower.newEnd, distance(nextEnd, lower.oldEnd)) : nextEnd;
      const newNewStart = traverse(anchor, distance(upper.oldStart, end));
      this.#changes.shiftSuffix(suffixIndex, end, nextEnd, upper.newStart, newNewStart);
    }
    this.#changes.splice(first, suffixIndex - first);
    const a = first > 0 ? this.#changes.at(first - 1) : null,
      b = this.#changes.at(first);
    if (a && b && compare(a.oldEnd, b.oldStart) === 0) {
      this.#changes.splice(first - 1, 2, [
        {
          oldStart: a.oldStart,
          oldEnd: b.oldEnd,
          newStart: a.newStart,
          newEnd: traverse(a.newEnd, distance(b.newEnd, b.newStart)),
          oldSource: a.oldSource && b.oldSource ? append(a.oldSource, b.oldSource) : null,
          newSource: a.newSource && b.newSource ? append(a.newSource, b.newSource) : null,
        },
      ]);
    }
  }

  // Replace wraps in a fold-free, tab-free span of one buffer row. The incoming
  // wrap and any matching wrap at the suffix boundary belong to the retained
  // geometry. Only edges between consecutive lengths become new zero-indent
  // soft wraps.
  replaceSoftWraps(start, { oldEnd, newEnd, screenRow, lengths }) {
    if (this.#merge || this.coordinateMap) {
      throw new TypeError("Soft wraps require a geometry patch without merging");
    }
    const { row, column } = start;
    this.spliceOld(start, { row: 0, column: oldEnd - column }, { row: 0, column: newEnd - column });
    const wrapCount = lengths.length - 1;
    if (wrapCount === 0) return;

    const records = new Array(wrapCount);
    let bufferColumn = column;
    for (let index = 0; index < wrapCount; index++) {
      const width = lengths[index];
      bufferColumn += width;
      const position = { row, column: bufferColumn };
      records[index] = {
        oldStart: position,
        oldEnd: position,
        newStart: { row: screenRow + index, column: width },
        newEnd: { row: screenRow + index + 1, column: 0 },
        oldSource: null,
        newSource: null,
      };
    }

    const first = this.#changes.lowerBound(
      (change) => compare(change.oldStart, records[0].oldStart) >= 0,
    );
    const suffix = this.#changes.at(first);
    if (suffix) {
      const last = records[wrapCount - 1];
      const suffixStart = traverse(last.newEnd, distance(suffix.oldStart, last.oldEnd));
      this.#changes.shiftSuffix(first, null, null, suffix.newStart, suffixStart);
    }
    this.#changes.splice(first, 0, records);
  }

  // A reflow often replaces a whole block of soft wraps. These are
  // insertions in screen order. Project them back through the preceding
  // edge, shifting any retained suffix just once. Overlaps, folds and
  // coincident boundaries keep the general splice semantics.
  #insertWraps(values) {
    const start = { row: values[0], column: values[1] };
    const first = this.#changes.lowerBound((h) => compare(h.newStart, start) >= 0);
    let prior = first ? this.#changes.at(first - 1) : null;
    const suffix = this.#changes.at(first);
    const records = [];
    for (let i = 0; i < values.length; i += 6) {
      if (values[i + 2] || values[i + 3] || values[i + 4] !== 1 || values[i] === 0xffffffff)
        return false;
      const newStart = { row: values[i], column: values[i + 1] };
      if (prior && compare(newStart, prior.newEnd) <= 0) return false;
      const oldStart = prior ? shift(newStart, prior.newEnd, prior.oldEnd) : point(newStart);
      if (suffix && compare(oldStart, suffix.oldStart) >= 0) return false;
      const newEnd = { row: newStart.row + 1, column: values[i + 5] };
      prior = { oldStart, oldEnd: oldStart, newStart, newEnd, oldSource: null, newSource: null };
      records.push(prior);
    }
    if (suffix) {
      const shifted = shift(suffix.oldStart, prior.oldEnd, prior.newEnd);
      this.#changes.shiftSuffix(first, null, null, suffix.newStart, shifted);
    }
    this.#changes.splice(first, 0, records);
    return true;
  }

  spliceMany(values) {
    if (!(values instanceof Uint32Array) || values.length % 6)
      throw new TypeError("Invalid packed splices");
    if (values.length >= 64 * 6 && !this.#merge && !this.coordinateMap && this.#insertWraps(values))
      return;
    for (let i = 0; i < values.length; i += 6)
      this.splice(
        { row: values[i], column: values[i + 1] },
        { row: values[i + 2], column: values[i + 3] },
        { row: values[i + 4], column: values[i + 5] },
      );
  }

  getChanges() {
    const changes = this.#changes.map(snapshot);
    if (this.coordinateMap)
      Object.defineProperty(changes, "coordinateMap", { value: this.coordinateMap });
    return changes;
  }

  // Buffer edits consume the immutable sources directly. Copy the positions
  // to keep the tree private, without allocating four descriptors and two
  // lazy string caches for every splice in a large diff.
  getSourceChanges() {
    return this.#changes.map((change) => ({
      oldStart: point(change.oldStart),
      oldEnd: point(change.oldEnd),
      newStart: point(change.newStart),
      newEnd: point(change.newEnd),
      oldTextSource: change.oldSource,
      newTextSource: change.newSource,
    }));
  }

  getChangeCount() {
    return this.#changes.length;
  }
  getBounds() {
    if (!this.#changes.length) return undefined;
    const a = this.#changes.at(0),
      b = this.#changes.at(-1);
    return {
      oldStart: point(a.oldStart),
      oldEnd: point(b.oldEnd),
      newStart: point(a.newStart),
      newEnd: point(b.newEnd),
    };
  }
  #inRange(start, end, axis) {
    const first = lowerBound(this.#changes, (h) => compare(h[`${axis}End`], start) > 0);
    const last = lowerBound(this.#changes, (h) => compare(h[`${axis}Start`], end) >= 0);
    return this.#changes.slice(first, Math.max(first, last)).map(snapshot);
  }
  getChangesInOldRange(start, end) {
    return this.#inRange(start, end, "old");
  }
  getChangesInNewRange(start, end) {
    return this.#inRange(start, end, "new");
  }
  #before(position, axis) {
    const index =
      this.#changes.lowerBound(
        axis === "old"
          ? (h) => compare(h.oldStart, position) > 0
          : (h) => compare(h.newStart, position) > 0,
      ) - 1;
    return index < 0 ? undefined : snapshot(this.#changes.at(index));
  }
  changeForOldPosition(position) {
    return this.#before(position, "old");
  }
  changeForNewPosition(position) {
    return this.#before(position, "new");
  }
  changesForOldPositions(values) {
    if (!(values instanceof Uint32Array) || values.length % 2)
      throw new TypeError("Invalid packed positions");
    const result = new Uint32Array((values.length / 2) * 9);
    if (!this.#changes.length) return result;
    // Both endpoints of nearby decorations often share the same preceding
    // wrap. Reuse its interval in either direction, without building public
    // snapshots of internal records just to copy their coordinates.
    const position = { row: 0, column: 0 };
    const after = (change) => compare(change.oldStart, position) > 0;
    let previous, next;
    for (let i = 0, offset = 0; i < values.length; i += 2, offset += 9) {
      position.row = values[i];
      position.column = values[i + 1];
      if (i === 0 || (previous && after(previous)) || (next && !after(next))) {
        const index = this.#changes.lowerBound(after);
        previous = index > 0 ? this.#changes.at(index - 1) : null;
        next = this.#changes.at(index);
      }
      if (!previous) continue;
      result[offset] = 1;
      result[offset + 1] = previous.oldStart.row;
      result[offset + 2] = previous.oldStart.column;
      result[offset + 3] = previous.oldEnd.row;
      result[offset + 4] = previous.oldEnd.column;
      result[offset + 5] = previous.newStart.row;
      result[offset + 6] = previous.newStart.column;
      result[offset + 7] = previous.newEnd.row;
      result[offset + 8] = previous.newEnd.column;
    }
    return result;
  }
  copy({ discardIdentityChanges = this.#discardIdentities } = {}) {
    const patch = new Patch({
      mergeAdjacentChanges: this.#merge,
      discardIdentityChanges,
    });
    patch.#changes = this.#changes.copy();
    patch.coordinateMap = this.coordinateMap;
    return patch;
  }
  invert() {
    const patch = new Patch({ mergeAdjacentChanges: this.#merge });
    patch.coordinateMap = this.coordinateMap?.invert();
    patch.#changes = new ChangeTree(
      this.#changes.map((h) => ({
        oldStart: h.newStart,
        oldEnd: h.newEnd,
        newStart: h.oldStart,
        newEnd: h.oldEnd,
        oldSource: h.newSource,
        newSource: h.oldSource,
      })),
    );
    return patch;
  }
  serialize() {
    return Buffer.from(
      JSON.stringify({
        version: 2,
        merge: this.#merge,
        changes: this.getChanges(),
        coordinateMap: this.coordinateMap?.serializeSnapshot(false),
      }),
    );
  }
  serializeSnapshot(deferred = true) {
    return {
      version: 3,
      merge: this.#merge,
      coordinateMap: this.coordinateMap?.serializeSnapshot(deferred),
      changes: this.#changes.map((h) => ({
        oldStart: point(h.oldStart),
        oldEnd: point(h.oldEnd),
        newStart: point(h.newStart),
        newEnd: point(h.newEnd),
        oldText: h.oldSource && h.oldSource.serializeSnapshot(deferred),
        newText: h.newSource && h.newSource.serializeSnapshot(deferred),
      })),
    };
  }
  getTextSize() {
    let length = 0;
    for (const h of this.#changes)
      length += (h.oldSource?.length || 0) + (h.newSource?.length || 0);
    return length;
  }
  static deserialize(bytes) {
    const data = bytes?.version === 3 ? bytes : JSON.parse(Buffer.from(bytes).toString());
    if (data.version !== 2 && data.version !== 3) throw new Error("Unsupported text patch version");
    const readText = data.version === 3 ? PieceTree.deserializeSnapshot : asText;
    const patch = new Patch({ mergeAdjacentChanges: data.merge });
    if (data.coordinateMap) patch.coordinateMap = TextChangeMap.deserialize(data.coordinateMap);
    if (!Array.isArray(data.changes)) throw new Error("Invalid text patch changes");
    const changes = data.changes.map((h) => ({
      ...h,
      oldSource: h.oldText == null ? null : readText(h.oldText),
      newSource: h.newText == null ? null : readText(h.newText),
    }));
    if (data.version === 3) {
      let previous;
      for (const change of changes) {
        const { oldStart, oldEnd, newStart, newEnd, oldSource, newSource } = change;
        if (
          ![oldStart, oldEnd, newStart, newEnd].every(
            (p) => p && coordinate(p.row) === p.row && coordinate(p.column) === p.column,
          ) ||
          compare(oldStart, oldEnd) > 0 ||
          compare(newStart, newEnd) > 0 ||
          (previous &&
            (compare(previous.oldEnd, oldStart) > 0 || compare(previous.newEnd, newStart) > 0)) ||
          (oldSource &&
            compare(oldSource.positionAt(oldSource.length), distance(oldEnd, oldStart)) !== 0) ||
          (newSource &&
            compare(newSource.positionAt(newSource.length), distance(newEnd, newStart)) !== 0)
        )
          throw new Error("Invalid text patch geometry");
        previous = change;
      }
    }
    patch.#changes = new ChangeTree(changes);
    return patch;
  }
  static compose(patches) {
    const coordinateMap = patches.some((patch) => patch.coordinateMap)
      ? TextChangeMap.compose(
          patches.map(
            (patch) => patch.coordinateMap ?? TextChangeMap.fromChanges(patch.getChanges()),
          ),
        )
      : undefined;
    if (!coordinateMap && patches.length === 2) {
      const [before, after] = patches;
      if (before.#merge && after.#merge && after.#changes.length >= 64) {
        const changes = after.#changes[Symbol.iterator]();
        const combined = before.#composeRowEdits(after.#changes.length, () => changes.next().value);
        if (combined) {
          combined.#discardIdentities = false;
          return combined;
        }
      }
    }
    // Multicursor transactions produce one patch per selection. When those
    // splices are ordered and disjoint, recover original coordinates once
    // instead of repeatedly inserting them into the growing history tree.
    if (patches.length >= 64) {
      const independent = [];
      let oldEnd = { row: 0, column: 0 },
        newEnd = oldEnd,
        ordered = true;
      outer: for (const patch of patches) {
        for (const change of patch.#changes) {
          if (!change.oldSource || !change.newSource || compare(change.newStart, newEnd) < 0) {
            ordered = false;
            break outer;
          }
          const oldStart = shift(change.newStart, newEnd, oldEnd);
          oldEnd = traverse(oldStart, distance(change.oldEnd, change.oldStart));
          newEnd = change.newEnd;
          independent.push({
            oldStart,
            oldEnd,
            newStart: change.newStart,
            newEnd,
            oldTextSource: change.oldSource,
            newTextSource: change.newSource,
          });
        }
      }
      if (ordered) {
        const result = Patch.fromIndependentChanges(independent, { discardIdentityChanges: true });
        if (result) {
          result.#discardIdentities = false;
          result.coordinateMap = coordinateMap;
          return result;
        }
      }
    }
    const result = new Patch();
    result.#discardIdentities = true;
    let first = true;
    for (const patch of patches) {
      if (first && patch.#merge) {
        // Transaction grouping commonly receives one already canonical patch.
        // Preserve its persistent tree instead of replaying thousands of splices.
        const changes = [];
        let removedIdentity = false;
        for (const change of patch.#changes) {
          if (change.oldSource && change.newSource && change.oldSource.equals(change.newSource))
            removedIdentity = true;
          else changes.push(change);
        }
        result.#changes = removedIdentity ? new ChangeTree(changes) : patch.#changes.copy();
        first = false;
        continue;
      }
      first = false;
      for (const h of patch.#changes) {
        result.splice(
          h.newStart,
          distance(h.oldEnd, h.oldStart),
          distance(h.newEnd, h.newStart),
          h.oldSource,
          h.newSource,
        );
      }
    }
    result.#discardIdentities = false;
    result.coordinateMap = coordinateMap;
    return result;
  }
}

module.exports = Patch;
