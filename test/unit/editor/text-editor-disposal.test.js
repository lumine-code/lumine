const { test } = require("node:test");
const assert = require("node:assert/strict");
const TextEditor = require("../../../src/editor/text-editor");
const TextBuffer = require("../../../src/buffer/text-buffer");

function split(t) {
  const clipboard = TextEditor.clipboard;
  TextEditor.setClipboard({});
  t.after(() => TextEditor.setClipboard(clipboard));
  const buffer = new TextBuffer("abc");
  const left = new TextEditor({ buffer });
  const right = new TextEditor({ buffer });
  t.after(() => left.destroy());
  t.after(() => right.destroy());
  return { buffer, left, right };
}

test("closing a split retires its marker observers and keeps the remaining view live", (t) => {
  const { buffer, left, right } = split(t);
  const source = buffer.addMarkerLayer();
  const first = source.markPosition([0, 1]);
  const second = source.markPosition([0, 2]);
  const closed = left.getMarkerLayer(source.id);
  const peer = right.getMarkerLayer(source.id);
  const seen = [];
  closed.getMarker(first.id).onDidChange(() => seen.push("stale"));
  closed.getMarker(second.id).onDidDestroy(() => seen.push("destroy"));
  peer.getMarker(first.id).onDidChange(() => seen.push("live"));

  left.destroy();
  closed.clear();
  assert.equal(first.isDestroyed(), false);
  assert.equal(second.isDestroyed(), false);
  assert.equal(closed.markBufferPosition([0, 0]), undefined);
  assert.equal(source.getMarkerCount(), 2);
  buffer.insert([0, 0], "x");
  assert.deepEqual(seen, ["destroy", "live"]);
  assert.equal(peer.getMarker(first.id).getStartBufferPosition().column, 2);
  assert.equal(closed.getMarker(first.id), undefined);
  assert.deepEqual(closed.getMarkers(), []);
  assert.deepEqual(closed.findMarkers({}), []);
  assert.equal(closed.getMarkerCount(), 0);
});

test("a failing marker observer cannot keep a closed editor or its buffer alive", (t) => {
  const { buffer, left, right } = split(t);
  const failure = new Error("observer");
  const seen = [];
  left
    .addMarkerLayer()
    .markBufferPosition([0, 1])
    .onDidDestroy(() => {
      throw failure;
    });
  const other = left.addMarkerLayer();
  other.onDidDestroy(() => seen.push("layer"));
  left.onDidDestroy(() => seen.push("editor"));
  assert.throws(
    () => left.destroy(),
    (error) => error === failure,
  );
  assert.deepEqual(seen, ["layer", "editor"]);
  left.destroy();
  assert.ok(right.isAlive());
  assert.equal(right.getText(), "abc");
  right.destroy();
  assert.ok(buffer.isDestroyed());
});
