const fs = require("node:fs");
const TextEditor = require("../../src/editor/text-editor");
const TextBuffer = require("../../src/buffer/text-buffer");
const sample = fs.readFileSync(require.resolve("../../spec/fixtures/sample.js"), "utf8");

function createSampleEditor(t) {
  const editor = new TextEditor({
    buffer: new TextBuffer(sample),
    autoIndent: false,
    softTabs: true,
    tabLength: 2,
  });
  t.after(() => editor.destroy());
  return editor;
}

async function openSampleEditor() {
  const editor = await lumine.workspace.open("sample.js");
  editor.update({ autoIndent: false });
  return editor;
}

async function enableJavaScript(editor) {
  await lumine.packages.activatePackage("language-javascript");
  const mode = editor.getBuffer().getLanguageMode();
  if ("useAsyncParsing" in mode) {
    mode.useAsyncParsing = false;
    mode.useAsyncIndent = false;
  }
  await mode.ready;
}

// A path or grammar change may replace the original mode during a test.
async function settleEditor(editor) {
  const buffer = editor?.getBuffer();
  if (buffer && !buffer.isDestroyed()) await buffer.getLanguageMode().atTransactionEnd?.();
}

// Shared by the specs that pin the three bulk discards: each drops a run of
// selections at once, and each must still account for every one.
function recordBulkRemovals(editor) {
  const removedSelections = [];
  const removedCursors = [];
  editor.onDidRemoveSelection((each) => removedSelections.push(each));
  editor.onDidRemoveCursor((each) => removedCursors.push(each));
  return { removedSelections, removedCursors };
}

function convertToHardTabs(buffer) {
  buffer.setText(buffer.getText().replace(/[ ]{2}/g, "\t"));
}

module.exports = {
  createSampleEditor,
  openSampleEditor,
  enableJavaScript,
  settleEditor,
  recordBulkRemovals,
  convertToHardTabs,
};
