"use strict";

// The scope mapping, per-editor defaults and the fields carried by copies
// and sessions are one contract. Measured dimensions belong to a single view.
const settings = {
  encoding: { config: "editor.fileEncoding", owner: "buffer" },
  atomicSoftTabs: { config: "editor.atomicSoftTabs", layer: "atomicSoftTabs", default: true },
  showInvisibles: { config: "editor.showInvisibles", default: true, persist: true },
  tabLength: { config: "editor.tabLength", layer: "tabLength", default: 2 },
  invisibles: { config: "editor.invisibles", persist: true },
  showLineNumbers: { config: "editor.showLineNumbers", default: true },
  softWrapped: { config: "editor.softWrap", default: false, persist: true },
  softWrapHangingIndentLength: {
    config: "editor.softWrapHangingIndent",
    layer: "softWrapHangingIndent",
    default: 0,
  },
  softWrapMinColumn: { config: "editor.softWrapMinColumn", default: 0, persist: true },
  softWrapMaxColumn: { config: "editor.softWrapMaxColumn", default: 0, persist: true },
  softWrapDebounceInterval: { config: "editor.softWrapDebounceInterval", default: 0 },
  preferredLineLength: { config: "editor.preferredLineLength", default: 80, persist: true },
  unwrappedLineLengthLimit: {
    config: "editor.unwrappedLineLengthLimit",
    default: 500,
    persist: true,
  },
  largeFileOptimizations: { config: "editor.largeFileOptimizations", default: true, persist: true },
  autoIndent: { config: "editor.autoIndent", default: true },
  autoIndentOnPaste: { config: "editor.autoIndentOnPaste", default: true },
  scrollPastEnd: { config: "editor.scrollPastEnd", default: false, persist: true },
  undoGroupingInterval: { config: "editor.undoGroupingInterval", default: 300 },
  // Embedded editors without a managed scope follow global Editor settings.
  wheelScrollMultiplier: { config: "editor.wheelScrollMultiplier", default: null },
  smoothScrolling: { config: "editor.smoothScrolling", default: null },
  // Paired views may need one shared vertical position for both editors.
  nativeScrolling: { default: true },
  wheelScrollDuration: { config: "editor.wheelScrollDuration", default: null },
  commandScrollDuration: { config: "editor.commandScrollDuration", default: null },
  altWheelScrollMultiplier: { config: "editor.altWheelScrollMultiplier", default: null },
  commandScrollDistance: { config: "editor.commandScrollDistance", default: null },
  softTabs: { default: true, persist: true },
  mini: { default: false, persist: true },
  readOnly: { default: false, persist: "readOnly2" },
  keyboardInputEnabled: { default: true, persist: true },
  placeholderText: {},
  lineNumberGutterVisible: { owner: "gutter" },
  editorWidthInChars: { persist: true },
  width: { owner: "view", persist: true },
  autoHeight: { persist: true },
  autoWidth: { persist: true },
};

const entries = Object.entries(settings);
const modelSettings = entries.filter(([, field]) => !field.owner && !field.layer);
const layerSettings = entries.filter(([, field]) => field.layer);
const scopedSettings = entries
  .filter(([, field]) => field.config)
  .map(([name, field]) => [field.config, name]);

function initializeEditorSettings(editor, params) {
  for (const [name, field] of modelSettings) {
    editor[name] = Object.hasOwn(field, "default") ? (params[name] ?? field.default) : params[name];
  }
  editor.largeFileOptimizations = params.largeFileOptimizations !== false;
  const layer = {};
  for (const [name, field] of layerSettings) layer[field.layer] = params[name] ?? field.default;
  return layer;
}

function copySettings(editor) {
  const result = {};
  for (const [name] of modelSettings) result[name] = editor[name];
  result.editorWidthInChars = editor.getEditorWidthInChars();
  result.lineNumberGutterVisible = editor.isLineNumberGutterVisible();
  for (const [name, field] of layerSettings) result[name] = editor.displayLayer[field.layer];
  return result;
}

function serializeSettings(editor) {
  const result = {};
  for (const [name, field] of entries) {
    if (field.layer) result[name] = editor.displayLayer[field.layer];
    else if (field.persist) result[field.persist === true ? name : field.persist] = editor[name];
  }
  return result;
}

module.exports = {
  settings,
  scopedSettings,
  initializeEditorSettings,
  copySettings,
  serializeSettings,
};
