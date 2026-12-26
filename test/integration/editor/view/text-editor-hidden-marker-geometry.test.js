const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const TextBuffer = require("../../../../src/buffer/text-buffer");
const TextEditor = require("../../../../src/editor/text-editor");

describe("Screen marker notifications in hidden editors", () => {
  let editor, buffer;

  beforeEach(() => {
    buffer = new TextBuffer(("word ".repeat(36) + "\n").repeat(1000));
    editor = new TextEditor({ buffer, softWrapped: true, editorWidthInChars: 80 });
    editor.setCursorBufferPosition([900, 0], { autoscroll: false });
  });

  afterEach(() => {
    return editor.destroy();
  });

  it("leaves a hidden wrapped index cold and coalesces screen changes at show", (t) => {
    const listener = t.mock.fn();
    const oldScreenPosition = editor.getCursorScreenPosition();
    editor.onDidChangeCursorPosition(listener);
    editor.setVisible(false);

    editor.update({ softWrapMaxColumn: 40 });
    editor.update({ softWrapMaxColumn: 25 });

    assert.equal(editor.displayLayer.indexedBufferRowCount, 0);
    assert.equal(listener.mock.callCount(), 0);

    editor.setVisible(true);

    assert.equal(listener.mock.callCount(), 1);
    const change = listener.mock.calls.at(-1).arguments[0];
    const newScreenPosition = editor.getCursorScreenPosition();
    assert.deepEqual(change.oldScreenPosition, oldScreenPosition);
    assert.deepEqual(change.newScreenPosition, newScreenPosition);
    assert.equal(change.textChanged, false);
    assert.notDeepEqual(newScreenPosition, oldScreenPosition);
  });

  it("keeps coordinate reads exact without consuming pending screen change notifications", (t) => {
    const listener = t.mock.fn();
    const oldScreenPosition = editor.getCursorScreenPosition();
    editor.onDidChangeCursorPosition(listener);
    editor.setVisible(false);
    editor.update({ softWrapMaxColumn: 40 });
    buffer.insert([0, 0], "x");

    const screenPosition = editor.getCursorScreenPosition();

    assert.deepEqual(screenPosition, editor.screenPositionForBufferPosition([900, 0]));
    assert.notDeepEqual(screenPosition, oldScreenPosition);
    assert.equal(listener.mock.callCount(), 0);
    editor.setVisible(true);
    assert.equal(listener.mock.callCount(), 1);
    const change = listener.mock.calls.at(-1).arguments[0];
    assert.deepEqual(change.oldScreenPosition, oldScreenPosition);
    assert.deepEqual(change.newScreenPosition, screenPosition);
  });

  it("delivers direct and text-based changes while only the owning editor is hidden", (t) => {
    const copy = editor.copy();
    try {
      const hidden = t.mock.fn();
      const visible = t.mock.fn();
      editor.onDidChangeCursorPosition(hidden);
      copy.onDidChangeCursorPosition(visible);
      editor.setVisible(false);
      copy.setVisible(true);

      editor.update({ softWrapMaxColumn: 40 });
      copy.update({ softWrapMaxColumn: 30 });
      assert.equal(hidden.mock.callCount(), 0);
      assert.equal(visible.mock.callCount(), 1);

      editor.setCursorBufferPosition([800, 0], { autoscroll: false });
      assert.deepEqual(
        hidden.mock.calls.at(-1).arguments[0].newBufferPosition.serialize(),
        [800, 0],
      );
      assert.equal(hidden.mock.calls.at(-1).arguments[0].textChanged, false);

      buffer.insert([0, 0], "prefix\n");
      assert.deepEqual(
        hidden.mock.calls.at(-1).arguments[0].newBufferPosition.serialize(),
        [801, 0],
      );
      assert.equal(hidden.mock.calls.at(-1).arguments[0].textChanged, true);
      assert.equal(hidden.mock.callCount(), 2);

      editor.setVisible(true);
      assert.equal(hidden.mock.callCount(), 2);
    } finally {
      copy.destroy();
    }
  });

  it("delivers logical marker events without warming a hidden screen index", (t) => {
    const marker = editor.markBufferPosition([950, 0]);
    const listener = t.mock.fn();
    editor.setVisible(false);
    editor.update({ softWrapMaxColumn: 40 });
    marker.onDidChangeBufferRange(listener);
    assert.equal(editor.displayLayer.indexedBufferRowCount, 0);

    // Keep the editor's exact cursor observer off the cold suffix.
    editor.setCursorBufferPosition([0, 0], { autoscroll: false });
    editor.update({ softWrapMaxColumn: 35 });
    buffer.insert([1, 0], "prefix\n");

    assert.ok(editor.displayLayer.indexedBufferRowCount < 16);
    assert.equal(listener.mock.callCount(), 1);
    const change = listener.mock.calls.at(-1).arguments[0];
    assert.deepEqual(change.oldBufferRange.serialize(), [
      [950, 0],
      [950, 0],
    ]);
    assert.deepEqual(change.newBufferRange.serialize(), [
      [951, 0],
      [951, 0],
    ]);
    assert.equal(change.newHeadScreenPosition, undefined);
  });

  it("publishes settled screen positions for an opt-in listener after an exact observer attaches", (t) => {
    editor.setCursorBufferPosition([0, 0], { autoscroll: false });
    const marker = editor.markBufferPosition([950, 0]);
    const deferred = t.mock.fn();
    const exact = t.mock.fn();
    marker.onDidChange(deferred, { deferScreenPositionsWhenHidden: true });
    editor.setVisible(false);
    editor.update({ softWrapMaxColumn: 40 });

    buffer.insert([1, 0], "prefix\n");

    assert.ok(editor.displayLayer.indexedBufferRowCount < 16);
    assert.equal(deferred.mock.callCount(), 1);
    assert.deepEqual(
      deferred.mock.calls.at(-1).arguments[0].newHeadBufferPosition.serialize(),
      [951, 0],
    );
    assert.equal(deferred.mock.calls.at(-1).arguments[0].newHeadScreenPosition, undefined);

    marker.onDidChange(exact);
    const settled = marker.getHeadScreenPosition();
    editor.setVisible(true);

    assert.equal(deferred.mock.callCount(), 2);
    assert.deepEqual(deferred.mock.calls.at(-1).arguments[0].newHeadScreenPosition, settled);
    assert.equal(exact.mock.callCount(), 0);

    marker.setHeadBufferPosition([952, 0]);

    assert.equal(exact.mock.callCount(), 1);
    assert.deepEqual(exact.mock.calls.at(-1).arguments[0].oldHeadScreenPosition, settled);
    assert.deepEqual(
      exact.mock.calls.at(-1).arguments[0].newHeadScreenPosition,
      marker.getHeadScreenPosition(),
    );
  });

  it("keeps first opt-in attachment cold and supplies its first screen baseline on show", (t) => {
    editor.setCursorBufferPosition([0, 0], { autoscroll: false });
    editor.setVisible(false);
    editor.update({ softWrapMaxColumn: 40 });
    const marker = editor.markBufferPosition([950, 0]);
    const listener = t.mock.fn();
    marker.onDidChange(listener, { deferScreenPositionsWhenHidden: true });

    assert.equal(editor.displayLayer.indexedBufferRowCount, 0);
    assert.equal(listener.mock.callCount(), 0);

    editor.setVisible(true);

    assert.equal(listener.mock.callCount(), 1);
    const change = listener.mock.calls.at(-1).arguments[0];
    const position = marker.getHeadScreenPosition();
    assert.deepEqual(change.oldHeadScreenPosition, position);
    assert.deepEqual(change.newHeadScreenPosition, position);
    assert.equal(change.textChanged, false);
  });
});
