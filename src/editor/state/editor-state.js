"use strict";

const Range = require("../../text/range");
const { serializeSettings } = require("../configuration/editor-settings");
const { normalizeSerializedScrollAnchor } = require("./view-state");

const SERIALIZATION_VERSION = 1;
function serializeEditor(editor) {
  const viewState = editor.serializeViewState();
  return {
    deserializer: "TextEditor",
    version: SERIALIZATION_VERSION,
    displayLayerId: editor.displayLayer.id,
    selectionsMarkerLayerId: editor.selectionsMarkerLayer.id,
    viewState,
    foldedBufferRanges: editor.displayLayer.foldRangesSnapshot().map((range) => range.serialize()),
    initialScrollTopRow: viewState.scrollTopRow,
    initialScrollLeftColumn: viewState.scrollLeftColumn,
    id: editor.id,
    bufferId: editor.buffer.id,
    largeDocumentWrapEnabled: editor.largeDocumentWrapEnabled,
    largeDocumentCostActive: editor.largeDocumentCostActive,
    ...serializeSettings(editor),
  };
}

function deserializeEditor(TextEditor, serialized, lumineEnvironment) {
  const state = { ...serialized };
  if (state.version !== SERIALIZATION_VERSION) return null;
  if (state.bufferId == null) return null;

  const bufferId = state.bufferId;

  try {
    state.buffer = lumineEnvironment.project.bufferForIdSync(bufferId);
    if (!state.buffer) return null;
  } catch (error) {
    if (error.syscall === "read") {
      return; // Error reading the file, don't deserialize an editor for it
    } else {
      throw error;
    }
  }

  state.assert = lumineEnvironment.assert.bind(lumineEnvironment);

  // Semantics of the readOnly flag have changed since its introduction.
  // Only respect readOnly2, which has been set with the current readOnly semantics.
  delete state.readOnly;
  state.readOnly = state.readOnly2;
  delete state.readOnly2;

  // Indent guides moved from the editor core to the indent-guide package.
  delete state.showIndentGuide;

  // Older states omitted this setting. Apply it before the first measurement
  // can clamp a saved past-end position while scoped configuration catches up.
  if (state.scrollPastEnd == null) {
    state.scrollPastEnd = lumineEnvironment.config?.get("editor.scrollPastEnd", {
      scope: state.buffer.getLanguageMode().rootScopeDescriptor,
    });
  }

  const retained = lumineEnvironment.project.restoredBufferAliases?.get(bufferId);
  if (retained?.buffer === state.buffer) {
    // A dock keeps its live buffer across project changes. Saved layer IDs
    // belong to a discarded editor, or even another window, and may collide
    // with the dock's layers. Restore the center with independent layers.
    const savedDisplayLayer = retained.state.displayLayers?.[state.displayLayerId];
    const savedSelections = retained.state.markerLayers?.[state.selectionsMarkerLayerId];
    const savedFolds = retained.state.markerLayers?.[savedDisplayLayer?.foldsMarkerLayerId];
    const viewState = state.viewState || {
      selections: Object.values(savedSelections?.markersById || {}).map(({ range, reversed }) => ({
        range: Range.fromObject(range).serialize(),
        reversed,
      })),
      scrollTopRow: state.initialScrollTopRow,
      scrollLeftColumn: state.initialScrollLeftColumn,
    };
    const folds =
      state.foldedBufferRanges ||
      Object.values(savedFolds?.markersById || {}).map(({ range }) => range);
    delete state.displayLayerId;
    delete state.selectionsMarkerLayerId;
    const editor = new TextEditor(state);
    const sameText =
      retained.state.textSnapshot != null
        ? editor
            .getBuffer()
            .getTextSnapshot()
            .equals(
              require("../../buffer/serialized-text").deserializeText(retained.state.textSnapshot),
            )
        : retained.state.text != null
          ? editor.getBuffer().getTextSnapshot().equals(retained.state.text)
          : retained.state.fileState === "unmodified" &&
            editor.getFileState() === "unmodified" &&
            retained.state.digestWhenLastPersisted === editor.buffer.digestWhenLastPersisted;
    if (sameText) {
      for (const range of folds) editor.foldBufferRange(range);
    }
    editor.restoreViewState(viewState);
    return editor;
  }

  // Marker layers already restore selections and folds. Carry the viewport
  // anchor separately so its pixel offset survives the first layout pass.
  state.initialScrollAnchor = normalizeSerializedScrollAnchor(state.viewState?.scrollAnchor);
  return new TextEditor(state);
}
module.exports = { serializeEditor, deserializeEditor };
