"use strict";

const completeCleanup = require("../../base/complete-cleanup");
const { copySettings } = require("../configuration/editor-settings");
const { captureViewport } = require("./view-state");

module.exports = function copyEditor(TextEditor, source) {
  const settings = copySettings(source);
  const viewport = captureViewport(source);
  const buffer = source.getBuffer();
  const displayLayer = source.displayLayer.copy();
  try {
    const selections = buffer.getMarkerLayer(source.selectionsMarkerLayer.id).copy();
    const selectionsMarkerLayer = displayLayer.adoptSelectionMarkerLayer(selections.id);
    return new TextEditor({
      ...settings,
      buffer,
      displayLayer,
      selectionsMarkerLayer,
      suppressCursorCreation: true,
      assert: source.assert,
      initialScrollTopRow: viewport.scrollTopRow,
      initialScrollLeftColumn: viewport.scrollLeftColumn,
      initialScrollAnchor: viewport.scrollAnchor,
      largeDocumentWrapEnabled: source.largeDocumentWrapEnabled,
      largeDocumentCostActive: source.largeDocumentCostActive,
    });
  } catch (error) {
    completeCleanup([() => displayLayer.destroy()], "Unable to release a split editor", [error]);
  }
};
