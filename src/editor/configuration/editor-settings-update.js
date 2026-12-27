"use strict";

const valuesEqual = require("../../base/values-equal");
const { settings } = require("./editor-settings");
const { inputFor } = require("../input/input-lifecycle");

// Validate the full request before invoking setters, publishing notifications
// or cancelling an in-flight edit. The display layer receives one reset.
function applyEditorSettings(editor, params) {
  const entries = Object.entries(params);
  for (const [name] of entries) {
    if (!Object.hasOwn(settings, name) && name !== "ref" && name !== "key") {
      throw new TypeError(`Invalid TextEditor parameter: '${name}'`);
    }
  }
  const layer = {};
  for (const [name, value] of entries) {
    if (name === "ref" || name === "key") continue;
    const field = settings[name];
    if (field.layer) {
      if (value === editor.displayLayer[field.layer]) continue;
      if (name === "tabLength") {
        if (!(value > 0)) continue;
        inputFor(editor).cancelPreparation();
      }
      layer[field.layer] = value;
      continue;
    }

    switch (name) {
      case "encoding":
        editor.buffer.setEncoding(value);
        break;
      case "lineNumberGutterVisible": {
        const visible = Boolean(value);
        if (editor.isLineNumberGutterVisible() === visible) break;
        if (visible) editor.lineNumberGutter.show();
        else editor.lineNumberGutter.hide();
        editor.emitter.emit(
          "did-change-line-number-gutter-visible",
          editor.isLineNumberGutterVisible(),
        );
        break;
      }
      case "largeFileOptimizations":
        editor.largeFileOptimizations = value !== false;
        layer.softWrapColumn = editor.getSoftWrapColumn();
        editor.notifySoftWrapState();
        break;
      case "smoothScrolling":
        if (value === editor.smoothScrolling) break;
        editor.smoothScrolling = value;
        if (editor.component && !editor.getSmoothScrolling())
          editor.component.stopSmoothScrolling();
        editor.scheduleComponentUpdate();
        break;
      default:
        if (name === "editorWidthInChars" && !(value > 0)) continue;
        if (name === "invisibles" ? valuesEqual(value, editor[name]) : value === editor[name])
          continue;
        if (name === "softTabs") inputFor(editor).cancelPreparation();
        editor[name] = value;
        didChangeSetting(editor, name, value, layer);
    }
  }
  return editor.finishUpdate(layer);
}

function didChangeSetting(editor, name, value, layer) {
  switch (name) {
    case "mini":
      editor.emitter.emit("did-change-mini", value);
      layer.invisibles = editor.getInvisibles();
      layer.softWrapColumn = editor.getSoftWrapColumn();
      if (value) {
        for (const decoration of editor.cursorLineDecorations) decoration.destroy();
        editor.cursorLineDecorations = null;
      } else editor.decorateCursorLine();
      editor.scheduleComponentUpdate();
      break;
    case "readOnly":
      editor.component?.didChangeReadOnly(value);
      editor.emitter.emit("did-change-read-only", value);
      break;
    case "keyboardInputEnabled":
    case "nativeScrolling":
    case "wheelScrollDuration":
    case "wheelScrollMultiplier":
    case "showLineNumbers":
    case "scrollPastEnd":
      editor.scheduleComponentUpdate();
      break;
    case "placeholderText":
      editor.emitter.emit("did-change-placeholder-text", value);
      break;
    case "preferredLineLength":
      editor.emitter.emit("did-change-preferred-line-length", value);
      break;
    case "showInvisibles":
    case "invisibles":
      layer.invisibles = editor.getInvisibles();
      break;
    case "softWrapped":
    case "autoHeight":
      layer.softWrapColumn = editor.getSoftWrapColumn();
      editor.notifySoftWrapState();
      if (name === "autoHeight") editor.scheduleComponentUpdate();
      break;
    case "softWrapMinColumn":
    case "softWrapMaxColumn":
    case "unwrappedLineLengthLimit":
    case "editorWidthInChars":
    case "width":
    case "autoWidth":
      layer.softWrapColumn = editor.getSoftWrapColumn();
      if (name === "autoWidth") editor.scheduleComponentUpdate();
      break;
  }
}

module.exports = applyEditorSettings;
