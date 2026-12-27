"use strict";

const PendingScrollAnchor = require("../pending-scroll-anchor");

function isNonNegativeFiniteNumber(value) {
  return Number.isFinite(value) && value >= 0;
}

function normalizeSerializedPoint(point) {
  if (typeof point?.serialize === "function") point = point.serialize();
  if (!Array.isArray(point) || point.length !== 2) return null;
  if (!point.every((value) => Number.isInteger(value) && value >= 0)) return null;
  return point.slice();
}

function normalizeSerializedRange(range) {
  if (typeof range?.serialize === "function") range = range.serialize();
  if (!Array.isArray(range) || range.length !== 2) return null;
  const start = normalizeSerializedPoint(range[0]);
  const end = normalizeSerializedPoint(range[1]);
  return start && end ? [start, end] : null;
}

function normalizeSerializedScrollAnchor(anchor) {
  if (!anchor || typeof anchor !== "object") return null;
  if (anchor.type === "bottom" && isNonNegativeFiniteNumber(anchor.bottomOffset)) {
    return { type: "bottom", bottomOffset: anchor.bottomOffset };
  }
  if (anchor.type === "row" && Number.isFinite(anchor.offset)) {
    const bufferPosition = normalizeSerializedPoint(anchor.bufferPosition);
    if (bufferPosition) {
      const { offset, preserveScrollExtent, rowEdge } = anchor;
      return {
        type: "row",
        bufferPosition,
        offset,
        ...(rowEdge === "text-start" || rowEdge === "text-end" ? { rowEdge } : {}),
        ...(preserveScrollExtent === true ? { preserveScrollExtent } : {}),
      };
    }
  }
  return null;
}

// Unmounted editors retain logical coordinates until the first layout.
// Reading a session or making a split must not materialize a DOM element.
function captureViewport(editor) {
  const component = editor.component;
  const scrollTopRow = component ? component.getScrollTopRow() : (editor.initialScrollTopRow ?? 0);
  const scrollLeftColumn = component
    ? component.getScrollLeftColumn()
    : (editor.initialScrollLeftColumn ?? 0);
  const scrollAnchor = normalizeSerializedScrollAnchor(
    component ? component.getScrollAnchorForState() : editor.initialScrollAnchor?.snapshot(),
  );
  return { scrollTopRow, scrollLeftColumn, ...(scrollAnchor && { scrollAnchor }) };
}

function captureViewState(editor) {
  return {
    selections: editor.getSelections().map((selection) => ({
      range: selection.getBufferRange().serialize(),
      reversed: selection.isReversed(),
    })),
    ...captureViewport(editor),
  };
}

function restoreViewState(editor, state) {
  if (!state || typeof state !== "object") return;
  if (Array.isArray(state.selections) && state.selections.length > 0) {
    const selections = state.selections.map((selection) => {
      const range = normalizeSerializedRange(selection?.range);
      return range ? { range, reversed: selection?.reversed === true } : null;
    });
    if (selections.every(Boolean)) {
      const options = (selection) => ({
        reversed: selection.reversed,
        preserveFolds: true,
        autoscroll: false,
      });
      editor.setSelectedBufferRange(selections[0].range, options(selections[0]));
      for (const selection of selections.slice(1)) {
        editor.addSelectionForBufferRange(selection.range, options(selection));
      }
    }
  }

  const anchor = normalizeSerializedScrollAnchor(state.scrollAnchor);
  const hasRow = isNonNegativeFiniteNumber(state.scrollTopRow);
  const hasColumn = isNonNegativeFiniteNumber(state.scrollLeftColumn);
  if (!editor.component) {
    if (anchor || hasRow) editor.takeInitialScrollAnchor()?.dispose();
    if (anchor) editor.initialScrollAnchor = new PendingScrollAnchor(anchor, editor.getBuffer());
    if (hasRow) editor.initialScrollTopRow = state.scrollTopRow;
    if (hasColumn) editor.initialScrollLeftColumn = state.scrollLeftColumn;
    return;
  }
  if (anchor) editor.component.setScrollAnchor(anchor, { trackBufferPosition: true });
  else if (hasRow) editor.setScrollTopRow(state.scrollTopRow);
  if (hasColumn) editor.setScrollLeftColumn(state.scrollLeftColumn);
}
module.exports = {
  captureViewport,
  captureViewState,
  restoreViewState,
  normalizeSerializedScrollAnchor,
};
