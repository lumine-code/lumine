const TextEditor = require("../../editor/text-editor");

function fileEditorForItem(item) {
  if (item instanceof TextEditor) return item;
  if (typeof item?.getFileTextEditor !== "function") return;
  const editor = item.getFileTextEditor();
  return editor instanceof TextEditor ? editor : undefined;
}

function embeddedEditorForItem(item) {
  if (item instanceof TextEditor) return item;
  if (typeof item?.getActiveEmbeddedTextEditor !== "function") return;
  const editor = item.getActiveEmbeddedTextEditor();
  return editor instanceof TextEditor ? editor : undefined;
}

module.exports = { fileEditorForItem, embeddedEditorForItem };
