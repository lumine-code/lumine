const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
describe("Decoration publication batches", () => {
  let editor, layer, decoration;
  beforeEach(() => {
    editor = lumine.workspace.buildTextEditor();
    editor.setText("text\n".repeat(100));
    layer = editor.addMarkerLayer({ maintainHistory: false });
    decoration = editor.decorateMarkerLayer(layer, { type: "text", class: "base" });
  });
  afterEach(() => editor.destroy());

  it("does not keep cleared markers alive or publish stale decoration overrides", (t) => {
    const marker = layer.markBufferPosition([0, 0]);
    const override = { type: "text", class: "current" };
    decoration.setPropertiesForMarker(marker.bufferMarker, override);
    assert.equal(decoration.getPropertiesForMarker(marker), override);
    assert.ok(decoration.overridePropertiesByMarker instanceof WeakMap);
    layer.clear();
    const other = layer.markBufferPosition([0, 0]);
    assert.equal(decoration.getPropertiesForMarker(other), undefined);
    const update = t.mock.fn();
    editor.onDidUpdateDecorations(update);
    decoration.setPropertiesForMarker(marker, null);
    decoration.setPropertiesForMarker(marker.bufferMarker, override);
    decoration.setPropertiesForMarker(other, null);
    assert.equal(update.mock.callCount(), 0);
    assert.equal(decoration.getPropertiesForMarker(marker), undefined);
    decoration.setPropertiesForMarker(other, override);
    assert.equal(update.mock.callCount(), 1);
    decoration.destroy();
    assert.equal(decoration.getPropertiesForMarker(other), undefined);
  });

  it("publishes final marker and decoration state once without editing text or history", (t) => {
    const update = t.mock.fn(),
      markers = t.mock.fn();
    editor.onDidUpdateDecorations(update);
    layer.onDidUpdate(markers);
    const schedule = t.mock.method(editor, "scheduleComponentUpdate", () => {});
    const buffer = editor.getBuffer(),
      revision = buffer.getTextRevision();
    const checkpoint = t.mock.method(buffer, "createCheckpoint");
    const result = editor.batchDecorations(() => {
      for (let row = 0; row < 100; row++) {
        const marker = layer.markBufferRange([
          [row, 0],
          [row, 2],
        ]);
        decoration.setPropertiesForMarker(marker, { type: "text", class: "token" });
      }
      assert.equal(update.mock.callCount(), 0);
      assert.equal(markers.mock.callCount(), 0);
      return 42;
    });
    assert.equal(result, 42);
    assert.equal(update.mock.callCount(), 1);
    assert.equal(markers.mock.callCount(), 1);
    assert.equal(schedule.mock.callCount(), 1);
    assert.equal(layer.getMarkerCount(), 100);
    assert.equal(buffer.getTextRevision(), revision);
    assert.equal(checkpoint.mock.callCount(), 0);
  });

  it("coalesces nested batches, ignores empty batches and flushes applied work on failure", (t) => {
    const update = t.mock.fn();
    editor.onDidUpdateDecorations(update);
    editor.batchDecorations(() => editor.batchDecorations(() => {}));
    assert.equal(update.mock.callCount(), 0);
    assert.throws(
      () =>
        editor.batchDecorations(() => {
          editor.batchDecorations(() =>
            layer.markBufferRange([
              [0, 0],
              [0, 2],
            ]),
          );
          throw new Error("after marker creation");
        }),
      { message: "after marker creation" },
    );
    assert.equal(update.mock.callCount(), 1);
    editor.batchDecorations(() => layer.clear());
    assert.equal(update.mock.callCount(), 2);
  });

  it("does not publish a disposed editor after teardown inside a batch", (t) => {
    const update = t.mock.fn();
    editor.onDidUpdateDecorations(update);
    assert.doesNotThrow(() =>
      editor.batchDecorations(() => {
        layer.markBufferRange([
          [0, 0],
          [0, 2],
        ]);
        editor.destroy();
      }),
    );
    assert.equal(update.mock.callCount(), 0);
  });
});
