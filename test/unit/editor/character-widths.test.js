"use strict";

const assert = require("node:assert/strict");
const { beforeEach, test } = require("node:test");
const TextEditor = require("../../../src/editor/text-editor");
const TextBuffer = require("../../../src/buffer/text-buffer");

beforeEach((t) => {
  const previous = TextEditor.clipboard;
  TextEditor.setClipboard({});
  t.after(() => TextEditor.setClipboard(previous));
});

function makeEditor(t, text, options = {}) {
  const editor = new TextEditor({
    buffer: typeof text === "string" ? new TextBuffer(text) : text,
    unwrappedLineLengthLimit: 6,
    ...options,
  });
  t.after(() => editor.destroy());
  return editor;
}

const end = (editor) =>
  editor.screenPositionForBufferPosition(editor.getBuffer().getEndPosition()).toArray();

test("keeps the long-line wrap limit before font measurements arrive", (t) => {
  for (const glyph of ["中", "한", "ｱ"]) {
    const editor = makeEditor(t, glyph + "x".repeat(8192), { unwrappedLineLengthLimit: 500 });
    assert.equal(editor.ratioForCharacter(glyph), 1);
    assert.equal(editor.getScreenLineCount(), 17);
    assert.deepEqual(end(editor), [16, 193]);
    editor.setDefaultCharWidth(0, 0, 0, 0);
    assert.equal(editor.ratioForCharacter(glyph), 1);
    editor.setDefaultCharWidth(10, 20, 10, 20);
    const column = glyph === "ｱ" ? 193 : 194;
    assert.deepEqual(end(editor), [16, column]);
    editor.getBuffer().append("x");
    assert.deepEqual(end(editor), [16, column + 1]);
  }
});

for (const [glyph, widths, position] of [
  ["中", [10, 20, 10, 10], [3, 3]],
  ["한", [10, 10, 10, 20], [3, 3]],
  ["ｱ", [10, 10, 5, 10], [0, 12]],
]) {
  test("reflows a measured " + glyph + " row when just its character width changes", (t) => {
    const editor = makeEditor(t, glyph.repeat(12), {
      softWrapped: true,
      softWrapMinColumn: 6,
      softWrapMaxColumn: 6,
    });
    editor.setDefaultCharWidth(10);
    assert.deepEqual(end(editor), [1, 6]);
    const reset = t.mock.fn();
    editor.displayLayer.onDidReset(reset);
    editor.setDefaultCharWidth(...widths);
    assert.deepEqual(end(editor), position);
    assert.equal(reset.mock.callCount(), 1);
    editor.setDefaultCharWidth(...widths.map((width) => width * 2));
    assert.deepEqual(end(editor), position);
    assert.equal(reset.mock.callCount(), 1);
  });
}

test("keeps ASCII and unrelated character measurements out of reflow", (t) => {
  for (const glyph of ["A", "한"]) {
    const editor = makeEditor(t, glyph.repeat(12));
    assert.deepEqual(end(editor), [1, 6]);
    const reset = t.mock.fn();
    editor.displayLayer.onDidReset(reset);
    editor.setDefaultCharWidth(10, 20, 5, 10);
    assert.deepEqual(end(editor), [1, 6]);
    assert.equal(reset.mock.callCount(), 0);
  }
});

test("respects independent font ratios for two views of the same buffer", (t) => {
  const first = makeEditor(t, "中".repeat(12));
  const second = makeEditor(t, first.getBuffer());
  first.setDefaultCharWidth(10, 20);
  second.setDefaultCharWidth(10, 30);
  assert.deepEqual(end(first), [3, 3]);
  assert.deepEqual(end(second), [5, 2]);
  second.setDefaultCharWidth(10, 10);
  assert.deepEqual(end(first), [3, 3]);
  assert.deepEqual(end(second), [1, 6]);
  first.getBuffer().append("中");
  assert.deepEqual(end(first), [4, 1]);
  assert.deepEqual(end(second), [2, 1]);
});

test("updates unwrapped pixel ratios without discarding the spatial index", (t) => {
  const editor = makeEditor(t, "中".repeat(12), { unwrappedLineLengthLimit: Infinity });
  assert.deepEqual(end(editor), [0, 12]);
  const reset = t.mock.fn();
  editor.displayLayer.onDidReset(reset);
  editor.setDefaultCharWidth(10, 20, 5, 15);
  assert.deepEqual(editor.displayLayer.unwrappedPixelRatios(), [1, 2, 1.5, 0.5]);
  editor.setDefaultCharWidth(10, 30, 5, 15);
  assert.deepEqual(editor.displayLayer.unwrappedPixelRatios(), [1, 3, 1.5, 0.5]);
  assert.equal(reset.mock.callCount(), 0);
});

test("preserves a custom display width callback across font measurements", (t) => {
  const editor = makeEditor(t, "中".repeat(12));
  assert.deepEqual(end(editor), [1, 6]);
  const ratioForCharacter = (character) => (character === "中" ? 3 : 1);
  editor.displayLayer.reset({ ratioForCharacter });
  assert.deepEqual(end(editor), [5, 2]);
  editor.setDefaultCharWidth(10, 20);
  assert.equal(editor.displayLayer.ratioForCharacter, ratioForCharacter);
  assert.deepEqual(end(editor), [5, 2]);
});
