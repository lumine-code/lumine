"use strict";

const assert = require("node:assert/strict");
const { beforeEach, test } = require("node:test");
const TextEditor = require("../../../src/editor/text-editor");
const TextBuffer = require("../../../src/buffer/text-buffer");

beforeEach((t) => {
  const clipboard = TextEditor.clipboard;
  TextEditor.setClipboard({});
  t.after(() => TextEditor.setClipboard(clipboard));
});

function build(t, params) {
  const editor = new TextEditor(params);
  t.after(() => editor.destroy());
  return editor;
}

test("a split inherits editing restrictions and can then diverge independently", (t) => {
  const source = build(t, { readOnly: true, keyboardInputEnabled: false, showLineNumbers: false });
  const copy = source.copy();
  t.after(() => copy.destroy());
  assert.equal(copy.getBuffer(), source.getBuffer());
  assert.equal(copy.isReadOnly(), true);
  assert.equal(copy.isKeyboardInputEnabled(), false);
  assert.equal(copy.doesShowLineNumbers(), false);
  assert.notEqual(copy.displayLayer, source.displayLayer);
  copy.setReadOnly(false);
  copy.enableKeyboardInput(true);
  assert.equal(source.isReadOnly(), true);
  assert.equal(source.isKeyboardInputEnabled(), false);
  assert.equal(source.component, undefined);
});

test("closing repeated splits releases only the layers belonging to each copy", (t) => {
  const source = build(t);
  const buffer = source.getBuffer();
  const original = Object.keys(buffer.markerLayers);
  for (let i = 0; i < 3; i++) {
    const copy = source.copy();
    assert.notEqual(copy.selectionsMarkerLayer.id, source.selectionsMarkerLayer.id);
    copy.destroy();
    assert.deepEqual(Object.keys(buffer.markerLayers), original);
    assert.equal(source.getCursorCount(), 1);
  }
});

test("a rejected settings batch cannot change the wrapping model or publish events", (t) => {
  const editor = build(t, { softWrapped: true, editorWidthInChars: 40 });
  editor.setText("x".repeat(100));
  const events = [];
  editor.onDidChangeSoftWrapped((wrapped) => events.push(wrapped));
  assert.throws(
    () => editor.update({ softWrapped: false, typo: true }),
    /Invalid TextEditor parameter/,
  );
  assert.equal(editor.isSoftWrapped(), true);
  assert.deepEqual(events, []);
  editor.update({ softWrapped: false });
  assert.equal(editor.getSoftWrapColumn(), editor.displayLayer.softWrapColumn);
  assert.equal(editor.getScreenLineCount(), 1);
  assert.deepEqual(events, [false]);
});

test("line number gutter visibility emits only actual transitions", (t) => {
  const editor = build(t, { lineNumberGutterVisible: false });
  const events = [];
  editor.onDidChangeLineNumberGutterVisible((value) => events.push(value));
  for (const visible of [false, true, true, false, false])
    editor.setLineNumberGutterVisible(visible);
  assert.deepEqual(events, [true, false]);
});

test("detached editors can restore and capture view state without a renderer", (t) => {
  const editor = build(t, { initialScrollTopRow: 3, initialScrollLeftColumn: 7 });
  editor.setText("one\ntwo\nthree\nfour");
  assert.equal(editor.serializeViewState().scrollTopRow, 3);
  const state = {
    selections: [
      {
        range: [
          [1, 0],
          [1, 2],
        ],
        reversed: true,
      },
    ],
    scrollAnchor: { type: "row", bufferPosition: [2, 0], offset: 2.5 },
    scrollLeftColumn: 4,
  };
  editor.restoreViewState(state);
  const before = editor.serialize();
  assert.deepEqual(before.viewState.selections, state.selections);
  assert.equal(before.viewState.scrollLeftColumn, 4);
  assert.deepEqual(before.viewState.scrollAnchor, state.scrollAnchor);
  editor.getBuffer().insert([0, 0], "header\n");
  assert.deepEqual(editor.serializeViewState().scrollAnchor.bufferPosition, [3, 0]);
  editor.restoreViewState({ scrollTopRow: 1 });
  const next = editor.serializeViewState();
  assert.equal(next.scrollTopRow, 1);
  assert.equal(next.scrollAnchor, undefined);
  assert.equal(editor.component, undefined);
});

test("restoration accepts immutable editor state and keeps the serialized data reusable", async (t) => {
  const editor = build(t, { readOnly: true, keyboardInputEnabled: false });
  const state = Object.freeze(JSON.parse(JSON.stringify(editor.serialize())));
  const original = JSON.stringify(state);
  const snapshot = editor.buffer.serialize();
  for (let i = 0; i < 2; i++) {
    const restored = await TextBuffer.deserialize(structuredClone(snapshot));
    const next = TextEditor.deserialize(state, {
      project: { bufferForIdSync: () => restored },
      assert() {},
    });
    try {
      assert.equal(next.isReadOnly(), true);
      assert.equal(next.isKeyboardInputEnabled(), false);
      assert.equal(JSON.stringify(state), original);
    } finally {
      next.destroy();
    }
  }
});
