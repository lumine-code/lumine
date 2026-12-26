const { CompositeDisposable } = require("@lumine-code/event-kit");
const { Point } = require("../buffer/text-buffer");
const mergeRanges = require("./selection-merge");
const columnSelectionRows = require("./column-selection-rows");

const columnOptions = { atomicSoftTabs: false };

function corner(editor, value) {
  const point = Point.fromObject(value, true);
  if (
    !Number.isSafeInteger(point.row) ||
    !Number.isSafeInteger(point.column) ||
    point.row < 0 ||
    point.column < 0 ||
    editor.lineLengthForScreenRow(point.row) == null
  )
    throw new RangeError("Column selection requires a nonnegative screen position");
  return point.freeze();
}

// The model keeps its original selections until publication. A preview owns
// no markers, so scrolling never has to move or retire offscreen objects.
module.exports = class ColumnSelection {
  constructor(editor, anchor, { preserve = false, onWillCommit, onDidEnd } = {}) {
    this.anchor = corner(editor, anchor);
    this.editor = editor;
    this.preserve = preserve;
    this.onWillCommit = onWillCommit;
    this.onDidEnd = onDidEnd;
    const cancel = () => this.cancel();
    this.subscriptions = new CompositeDisposable(
      editor.onDidAddSelection(cancel),
      editor.onDidRemoveSelection(cancel),
      editor.onDidChangeSelectionBufferRange(cancel),
      editor.displayLayer.onDidReset(cancel),
      editor.displayLayer.onDidChange((changes) => {
        if (changes.some((change) => change.origin !== "highlight")) cancel();
      }),
    );
  }

  update(position, { preserve = this.preserve } = {}) {
    if (!this.editor) return;
    const end = corner(this.editor, position);
    if (this.end?.isEqual(end) && preserve === this.preserve) return;
    this.preserve = preserve;
    if (this.end?.column !== end.column) this.blocks = new Map();
    this.rows = undefined;
    this.publication = null;
    this.end = end;
    this.reversed = end.column < this.anchor.column;
    this.first = Math.min(this.anchor.row, end.row);
    this.last = Math.max(this.anchor.row, end.row);
    const editor = this.editor;
    const bufferPosition = editor.bufferPositionForScreenPosition(end, columnOptions);
    // Later scrolling can index wraps below the box. Keep the strategy that
    // describes the mapped rows at the time these corners were resolved.
    this.requiresPlan = this.preserve || editor.displayLayer.spatialIndex.getChangeCount() > 0;
    this.preview = Object.freeze({
      kind: "column",
      anchor: this.anchor,
      head: end,
      bufferPosition: bufferPosition.copy().freeze(),
      preserve: this.preserve,
    });
    editor.setSelectionPreview(this.preview);
    if (editor.isAlive()) editor.scheduleComponentUpdate();
  }

  previewRows() {
    if (!this.end || !this.editor) return null;
    if (this.rows === undefined) this.rows = columnSelectionRows(this, this.editor, this.blocks);
    return this.rows;
  }

  classifyRows(first, last, editor = this.editor) {
    const { anchor, end } = this;
    first = Math.max(first, this.first);
    last = Math.min(last, this.last);
    if (first > last) return { ranges: [], zero: [] };
    const ranges = [],
      zero = [];
    const block = editor.bufferRangesForScreenColumnBlock(
      first,
      last,
      anchor.column,
      end.column,
      columnOptions,
    );
    for (const { bufferRange, screenColumn } of block) {
      if (bufferRange.isEmpty()) {
        if (screenColumn !== anchor.column && screenColumn !== end.column) continue;
        if (screenColumn === 0) {
          zero.push(bufferRange);
          continue;
        }
      }
      ranges.push(bufferRange);
    }
    return { ranges, zero };
  }

  rangesForRows(first, last, editor = this.editor) {
    const { ranges, zero } = this.classifyRows(first, last, editor);
    const { anchor, end } = this;
    if (first <= this.first && last >= this.last) this.includeZero = !ranges.length;
    if (ranges.length) return ranges;
    // A hard tab or a character pair may clip both ends to column zero.
    // Only the classified rows of the complete gesture can decide this.
    if (zero.length && anchor.column !== end.column && (first > this.first || last < this.last)) {
      this.previewRows();
      if (!this.includeZero) return [];
    }
    return zero;
  }

  intersectsBufferRange(range, excludeEnds) {
    const intersects = (target) => target.intersectsWith(range, excludeEnds && !target.isEmpty());
    if (!this.publication)
      return this.rangesForRows(range.start.row, range.end.row).some(intersects);
    const { ordered } = this.publication;
    // Survivors are disjoint, so their ends are sorted too.
    let low = 0,
      high = ordered.length;
    while (low < high) {
      const mid = (low + high) >>> 1;
      if (ordered[mid].range.end.isLessThan(range.start)) low = mid + 1;
      else high = mid;
    }
    for (let i = low; i < ordered.length; i++) {
      const target = ordered[i].range;
      if (target.start.isGreaterThan(range.end)) break;
      if (intersects(target)) return true;
    }
    return false;
  }

  screenEntries(first, last) {
    if (this.requiresPlan) {
      if (!this.previewRows()) return null;
      // Preserve, folds and wraps use the same merged survivors for paint,
      // row summaries and publication. Several may start on a single row.
      return this.publication.ordered.filter((entry) =>
        entry.screenRange.intersectsRowRange(first, last),
      );
    }
    const ranges = this.rangesForRows(first, last);
    if (!ranges.length && !this.previewRows()) return null;
    return ranges.map((range) => ({
      screenRange: this.editor.selectionsMarkerLayer.translateBufferRange(range),
      reversed: this.reversed,
    }));
  }

  commit() {
    const flush = this.onWillCommit;
    this.onWillCommit = null;
    try {
      flush?.();
    } catch (error) {
      this.cancel();
      throw error;
    }
    this.finish(true);
  }

  cancel() {
    this.finish(false);
  }

  finish(commit) {
    const { editor, onDidEnd } = this;
    if (!editor) return;
    this.editor = null;
    this.onWillCommit = null;
    this.onDidEnd = null;
    if (editor.columnSelection === this) editor.columnSelection = null;
    this.subscriptions.dispose();
    try {
      if (commit && this.end && editor.isAlive()) {
        this.publish(editor);
      }
    } finally {
      this.publication = null;
      this.blocks = null;
      this.rows = null;
      try {
        if (this.preview && editor.getSelectionPreview() === this.preview)
          editor.setSelectionPreview(null);
        if (editor.isAlive() && this.end) editor.scheduleComponentUpdate();
      } finally {
        onDidEnd?.();
      }
    }
  }

  plan(editor) {
    if (this.publication) return this.publication;
    const ranges = this.rangesForRows(this.first, this.last, editor);
    if (!ranges.length) return;
    if (this.anchor.row > this.end.row) ranges.reverse();
    // Replacement owns the whole selection layer, including cursors that a
    // package temporarily excludes from ordinary editing commands.
    const existing = editor.selections.slice();
    // Resolve overlap before allocating any markers. Keep creation order
    // separate from buffer order, including for upward drags.
    const plan = this.preserve
      ? existing.map((selection) => ({ selection, range: selection.getBufferRange() }))
      : [];
    for (const range of ranges) plan.push({ range });
    const ordered = plan.slice().sort((a, b) => a.range.compare(b.range));
    mergeRanges(ordered);
    this.publication = {
      entries: plan,
      ordered: ordered.filter((entry) => !entry.removed),
      existing,
    };
    return this.publication;
  }

  publish(editor) {
    const publication = this.plan(editor);
    if (!publication) return;
    const { entries: plan, existing } = publication;
    // Only the discarded suffix can be reused without changing the order
    // of preserved selections. This includes a whole column replaced by a
    // wider one, which needs no cursor allocation or destruction at all.
    let reusableFrom = 0;
    if (this.preserve) {
      reusableFrom = existing.length;
      while (reusableFrom && plan[reusableFrom - 1].removed) reusableFrom--;
    }
    editor.batchDecorations(() =>
      editor.avoidMergingSelections(() => {
        const remove = [];
        let next = reusableFrom;
        for (let i = 0; i < plan.length; i++) {
          if (!editor.isAlive()) return;
          const entry = plan[i];
          if (entry.removed) {
            if (i < reusableFrom) remove.push(entry.selection);
          } else if (!entry.selection || entry.merged) {
            const selection = entry.selection ?? existing[next++];
            const options = {
              autoscroll: false,
              preserveFolds: true,
              reversed: entry.selection?.isReversed() ?? this.reversed,
            };
            // A zero-width drag creates insertion points. Giving each one
            // a tail would require clearing every tail on the first key.
            if (
              !entry.selection &&
              this.anchor.column === this.end.column &&
              entry.range.isEmpty()
            ) {
              if (selection) selection.cursor.setBufferPosition(entry.range.start, options);
              else editor.addCursorAtBufferPosition(entry.range.start, options);
            } else if (selection) selection.setBufferRange(entry.range, options);
            else editor.addSelectionForBufferRange(entry.range, options);
          }
        }
        for (; next < existing.length; next++) remove.push(existing[next]);
        if (remove.length) editor.destroySelections(remove);
      }),
    );
  }
};
