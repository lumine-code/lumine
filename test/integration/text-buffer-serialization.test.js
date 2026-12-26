const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const { isEqual } = require("@lumine-code/underscore-plus");
const fs = require("@lumine-code/fs-plus");
const { join } = require("node:path");
const temp = require("../../spec/text-buffer-helpers/temp");
const { useFileBuffers } = require("../helpers/text-buffer");
const { createBuffer, loadBufferSync, deserializeBuffer } = useFileBuffers();

describe("TextBuffer", () => {
  let buffer;
  describe("serialization", function () {
    const expectSameMarkers = function (left, right) {
      const markers1 = left.getMarkers().sort((a, b) => a.compare(b));
      const markers2 = right.getMarkers().sort((a, b) => a.compare(b));
      assert.equal(markers1.length, markers2.length);
      for (let i = 0; i < markers1.length; i++) {
        assert.ok(markers1[i].isEqual(markers2[i]), "Restored marker " + i);
      }
    };

    it("keeps outstanding changes compact through JSON while preserving text and history", async function () {
      const tempDir = fs.realpathSync(temp.mkdirSync("text-buffer"));
      const filePath = join(tempDir, "compact-changes.txt");
      const original = "first 😀\r\nsecond Ω\r\n";
      const changed = "changed 🧪\r\n\ud800 lone \u0000 終\r\n";
      fs.writeFileSync(filePath, original);
      const source = loadBufferSync(filePath);
      source.setTextInRange(source.getRange(), changed, { normalizeLineEndings: false });

      const serialized = source.serialize();
      assert.equal(typeof serialized.outstandingChanges, "string");
      const state = JSON.parse(JSON.stringify(serialized));
      assert.equal(state.outstandingChanges, serialized.outstandingChanges);
      const restored = await deserializeBuffer(state);

      assert.equal(restored.getText(), changed);
      assert.equal(restored.getFileState(), "modified");
      assert.equal(fs.readFileSync(filePath, "utf8"), original);
      assert.equal(restored.undo(), true);
      assert.equal(restored.getText(), original);
      assert.equal(restored.redo(), true);
      assert.equal(restored.getText(), changed);
    });

    it("restores outstanding changes saved as binary buffers by earlier sessions", async function () {
      const tempDir = fs.realpathSync(temp.mkdirSync("text-buffer"));
      const filePath = join(tempDir, "legacy-changes.txt");
      fs.writeFileSync(filePath, "before\r\n");
      const source = loadBufferSync(filePath);
      source.insert([0, 6], " 😀");
      const state = source.serialize();
      state.outstandingChanges = source.buffer.serializeChanges();
      const stored = JSON.parse(JSON.stringify(state), (_key, value) =>
        value?.type === "Buffer" ? Buffer.from(value.data) : value,
      );

      for (const previous of [state, stored]) {
        const restored = await deserializeBuffer(previous);
        assert.equal(restored.getText(), "before 😀\r\n");
        assert.equal(restored.getFileState(), "modified");
        assert.equal(restored.undo(), true);
        assert.equal(restored.getText(), "before\r\n");
      }
    });

    it("recovers compact dirty state as conflicted when its saved base changed on disk", async function () {
      const tempDir = fs.realpathSync(temp.mkdirSync("text-buffer"));
      const filePath = join(tempDir, "changed-base.txt");
      fs.writeFileSync(filePath, "before\r\n");
      const source = loadBufferSync(filePath);
      source.setText("unsaved 終\r\n");
      const state = JSON.parse(JSON.stringify(source.serialize()));
      source.destroy();
      fs.writeFileSync(filePath, "external changes\r\n");

      const restored = await deserializeBuffer(state);

      assert.equal(restored.getText(), "unsaved 終\r\n");
      assert.equal(restored.getFileState(), "conflicted");
      assert.equal(restored.undo(), false);
      assert.equal(fs.readFileSync(filePath, "utf8"), "external changes\r\n");
    });

    it("discards stale folds and clips other markers when the file changed on disk", async function () {
      const tempDir = fs.realpathSync(temp.mkdirSync("text-buffer"));
      const filePath = join(tempDir, "changed-and-shortened.txt");
      fs.writeFileSync(filePath, "one\ntwo\nthree\nfour\n");

      const bufferA = loadBufferSync(filePath);
      const displayLayerA = bufferA.addDisplayLayer();
      displayLayerA.foldBufferRange([
        [1, 0],
        [3, 4],
      ]);
      const selectionsLayerA = bufferA.addMarkerLayer({
        persistent: true,
        role: "selections",
      });
      selectionsLayerA.markRange([
        [3, 2],
        [3, 4],
      ]);
      const state = JSON.parse(JSON.stringify(bufferA.serialize()));
      const displayLayerId = displayLayerA.id;
      const selectionsLayerId = selectionsLayerA.id;
      bufferA.destroy();

      fs.writeFileSync(filePath, "short\n");
      buffer = await deserializeBuffer(state);

      const displayLayerB = buffer.getDisplayLayer(displayLayerId);
      const selectionsLayerB = buffer.getMarkerLayer(selectionsLayerId);
      assert.equal(buffer.getText(), "short\n");
      assert.doesNotThrow(() => displayLayerB.getText());
      assert.equal(displayLayerB.getText(), "short\n");
      assert.equal(displayLayerB.foldsMarkerLayer.getMarkerCount(), 0);
      assert.equal(displayLayerB.foldsMarkerLayer.destroyInvalidatedMarkers, true);
      assert.ok(
        isEqual(selectionsLayerB.getMarkers()[0].getRange(), [
          [1, 0],
          [1, 0],
        ]),
      );
    });

    it("discards folds after an on-disk change even when their old ranges still fit", async function () {
      const tempDir = fs.realpathSync(temp.mkdirSync("text-buffer"));
      const filePath = join(tempDir, "changed-and-expanded.txt");
      fs.writeFileSync(filePath, "alpha\nbeta\ngamma\n");

      const bufferA = loadBufferSync(filePath);
      const displayLayerA = bufferA.addDisplayLayer();
      displayLayerA.foldBufferRange([
        [0, 1],
        [1, 4],
      ]);
      const state = JSON.parse(JSON.stringify(bufferA.serialize()));
      const displayLayerId = displayLayerA.id;
      bufferA.destroy();

      fs.writeFileSync(filePath, "alpha changed\nbeta\ngamma\ndelta\n");
      buffer = await deserializeBuffer(state);

      const displayLayerB = buffer.getDisplayLayer(displayLayerId);
      assert.equal(displayLayerB.foldsMarkerLayer.getMarkerCount(), 0);
      assert.equal(displayLayerB.getText(), "alpha changed\nbeta\ngamma\ndelta\n");
    });

    it("keeps folds when the file digest is unchanged", async function () {
      const tempDir = fs.realpathSync(temp.mkdirSync("text-buffer"));
      const filePath = join(tempDir, "unchanged.txt");
      fs.writeFileSync(filePath, "alpha\nbeta\ngamma\n");

      const bufferA = loadBufferSync(filePath);
      const displayLayerA = bufferA.addDisplayLayer();
      displayLayerA.foldBufferRange([
        [0, 1],
        [1, 4],
      ]);
      const state = JSON.parse(JSON.stringify(bufferA.serialize()));
      const displayLayerId = displayLayerA.id;
      bufferA.destroy();

      buffer = await deserializeBuffer(state);

      const displayLayerB = buffer.getDisplayLayer(displayLayerId);
      assert.equal(displayLayerB.foldsMarkerLayer.getMarkerCount(), 1);
      assert.notEqual(displayLayerB.getText(), buffer.getText());
    });

    it("round-trips marker invalidation behavior and restores legacy fold invariants", async function () {
      const bufferA = createBuffer({ text: "alpha\nbeta\ngamma" });
      const customLayerA = bufferA.addMarkerLayer({
        destroyInvalidatedMarkers: true,
        persistent: true,
      });
      customLayerA.markPosition([0, 1]);
      const displayLayerA = bufferA.addDisplayLayer();
      displayLayerA.foldBufferRange([
        [0, 1],
        [1, 4],
      ]);
      const state = JSON.parse(JSON.stringify(bufferA.serialize()));
      const customLayerId = customLayerA.id;
      const displayLayerId = displayLayerA.id;
      delete state.markerLayers[displayLayerA.foldsMarkerLayer.id].destroyInvalidatedMarkers;
      bufferA.destroy();

      buffer = await deserializeBuffer(state);

      const displayLayerB = buffer.getDisplayLayer(displayLayerId);
      assert.equal(buffer.getMarkerLayer(customLayerId).destroyInvalidatedMarkers, true);
      assert.equal(displayLayerB.foldsMarkerLayer.persistent, true);
      assert.equal(displayLayerB.foldsMarkerLayer.maintainHistory, true);
      assert.equal(displayLayerB.foldsMarkerLayer.destroyInvalidatedMarkers, true);
    });

    it("can serialize / deserialize the buffer along with its history, marker layers, and display layers", async () => {
      const bufferA = createBuffer({ text: "hello\nworld\r\nhow are you doing?" });
      const displayLayer1A = bufferA.addDisplayLayer();
      const displayLayer2A = bufferA.addDisplayLayer();
      displayLayer1A.foldBufferRange([
        [0, 1],
        [0, 3],
      ]);
      displayLayer2A.foldBufferRange([
        [0, 0],
        [0, 2],
      ]);
      bufferA.createCheckpoint();
      bufferA.setTextInRange(
        [
          [0, 5],
          [0, 5],
        ],
        " there",
      );
      bufferA.transact(() =>
        bufferA.setTextInRange(
          [
            [1, 0],
            [1, 5],
          ],
          "friend",
        ),
      );
      const layerA = bufferA.addMarkerLayer({ maintainHistory: true, persistent: true });
      layerA.markRange(
        [
          [0, 6],
          [0, 8],
        ],
        { reversed: true, foo: 1 },
      );
      const layerB = bufferA.addMarkerLayer({
        maintainHistory: true,
        persistent: true,
        role: "selections",
      });
      const marker2A = bufferA.markPosition([2, 2], { bar: 2 });
      bufferA.transact(function () {
        bufferA.setTextInRange(
          [
            [1, 0],
            [1, 0],
          ],
          "good ",
        );
        bufferA.append("?");
        marker2A.setProperties({ bar: 3, baz: 4 });
      });
      layerA.markRange(
        [
          [0, 4],
          [0, 5],
        ],
        { invalidate: "inside" },
      );
      bufferA.setTextInRange(
        [
          [0, 5],
          [0, 5],
        ],
        "oo",
      );
      bufferA.undo();

      const state = JSON.parse(JSON.stringify(bufferA.serialize()));
      const bufferB = await deserializeBuffer(state);
      assert.equal(bufferB.getText(), "hello there\ngood friend\r\nhow are you doing??");
      expectSameMarkers(bufferB.getMarkerLayer(layerA.id), layerA);
      assert.equal(
        bufferB.getDisplayLayer(displayLayer1A.id).foldsIntersectingBufferRange([
          [0, 1],
          [0, 3],
        ]).length,
        1,
      );
      assert.equal(
        bufferB.getDisplayLayer(displayLayer2A.id).foldsIntersectingBufferRange([
          [0, 0],
          [0, 2],
        ]).length,
        1,
      );
      const displayLayer3B = bufferB.addDisplayLayer();
      assert.ok(displayLayer3B.id > displayLayer1A.id);
      assert.ok(displayLayer3B.id > displayLayer2A.id);

      assert.equal(bufferB.getMarkerLayer(layerB.id).getRole(), "selections");
      assert.equal(bufferB.selectionsMarkerLayerIds.has(layerB.id), true);
      assert.equal(bufferB.selectionsMarkerLayerIds.size, 1);

      bufferA.redo();
      bufferB.redo();
      assert.equal(bufferB.getText(), "hellooo there\ngood friend\r\nhow are you doing??");
      expectSameMarkers(bufferB.getMarkerLayer(layerA.id), layerA);
      assert.equal(bufferB.getMarkerLayer(layerA.id).maintainHistory, true);
      assert.equal(bufferB.getMarkerLayer(layerA.id).persistent, true);

      bufferA.undo();
      bufferB.undo();
      assert.equal(bufferB.getText(), "hello there\ngood friend\r\nhow are you doing??");
      expectSameMarkers(bufferB.getMarkerLayer(layerA.id), layerA);

      bufferA.undo();
      bufferB.undo();
      assert.equal(bufferB.getText(), "hello there\nfriend\r\nhow are you doing?");
      expectSameMarkers(bufferB.getMarkerLayer(layerA.id), layerA);

      bufferA.undo();
      bufferB.undo();
      assert.equal(bufferB.getText(), "hello there\nworld\r\nhow are you doing?");
      expectSameMarkers(bufferB.getMarkerLayer(layerA.id), layerA);

      bufferA.undo();
      bufferB.undo();
      assert.equal(bufferB.getText(), "hello\nworld\r\nhow are you doing?");
      expectSameMarkers(bufferB.getMarkerLayer(layerA.id), layerA);

      // Accounts for deserialized markers when selecting the next marker's id
      const marker3A = layerA.markRange([
        [0, 1],
        [2, 3],
      ]);
      const marker3B = bufferB.getMarkerLayer(layerA.id).markRange([
        [0, 1],
        [2, 3],
      ]);
      assert.equal(marker3B.id, marker3A.id);

      // Doesn't try to reload the buffer since it has no file.
      await new Promise((resolve) => setTimeout(resolve, 50));
      assert.equal(bufferB.getText(), "hello\nworld\r\nhow are you doing?");
    });

    it("serializes / deserializes the buffer's persistent custom marker layers", async () => {
      const bufferA = createBuffer("abcdefghijklmnopqrstuvwxyz");

      const layer1A = bufferA.addMarkerLayer();
      const layer2A = bufferA.addMarkerLayer({ persistent: true });

      layer1A.markRange([
        [0, 1],
        [0, 2],
      ]);
      layer1A.markRange([
        [0, 3],
        [0, 4],
      ]);

      layer2A.markRange([
        [0, 5],
        [0, 6],
      ]);
      layer2A.markRange([
        [0, 7],
        [0, 8],
      ]);

      const bufferB = await deserializeBuffer(JSON.parse(JSON.stringify(bufferA.serialize())));

      const layer1B = bufferB.getMarkerLayer(layer1A.id);
      const layer2B = bufferB.getMarkerLayer(layer2A.id);
      assert.equal(layer2B.persistent, true);

      assert.equal(layer1B, undefined);
      expectSameMarkers(layer2A, layer2B);
    });

    it("doesn't serialize the default marker layer", async () => {
      const bufferA = createBuffer({ text: "hello\nworld\r\nhow are you doing?" });
      bufferA.getDefaultMarkerLayer();
      const marker1A = bufferA.markRange(
        [
          [0, 1],
          [1, 2],
        ],
        { foo: 1 },
      );

      const bufferB = await deserializeBuffer(bufferA.serialize());

      bufferB.getDefaultMarkerLayer();
      assert.equal(bufferB.getMarker(marker1A.id), undefined);
    });

    it("doesn't attempt to serialize snapshots for destroyed marker layers", function () {
      buffer = createBuffer({ text: "abc" });
      const markerLayer = buffer.addMarkerLayer({ maintainHistory: true, persistent: true });
      markerLayer.markPosition([0, 3]);
      buffer.insert([0, 0], "x");
      markerLayer.destroy();

      assert.doesNotThrow(() => buffer.serialize());
    });

    it("doesn't remember marker layers when calling serialize with {markerLayers: false}", async () => {
      const bufferA = createBuffer({ text: "world" });
      const layerA = bufferA.addMarkerLayer({ maintainHistory: true });
      const markerA = layerA.markPosition([0, 3]);
      let markerB = null;
      bufferA.transact(function () {
        bufferA.insert([0, 0], "hello ");
        markerB = layerA.markPosition([0, 5]);
      });
      bufferA.undo();

      const bufferB = await deserializeBuffer(bufferA.serialize({ markerLayers: false }));

      assert.equal(bufferB.getText(), "world");
      assert.equal(bufferB.getMarkerLayer(layerA.id)?.getMarker(markerA.id), undefined);
      assert.equal(bufferB.getMarkerLayer(layerA.id)?.getMarker(markerB.id), undefined);

      bufferB.redo();
      assert.equal(bufferB.getText(), "hello world");
      assert.equal(bufferB.getMarkerLayer(layerA.id)?.getMarker(markerA.id), undefined);
      assert.equal(bufferB.getMarkerLayer(layerA.id)?.getMarker(markerB.id), undefined);

      bufferB.undo();
      assert.equal(bufferB.getText(), "world");
      assert.equal(bufferB.getMarkerLayer(layerA.id)?.getMarker(markerA.id), undefined);
      assert.equal(bufferB.getMarkerLayer(layerA.id)?.getMarker(markerB.id), undefined);
    });

    it("doesn't remember history when calling serialize with {history: false}", async () => {
      const bufferA = createBuffer({ text: "abc" });
      bufferA.append("def");
      bufferA.append("ghi");

      const bufferB = await deserializeBuffer(bufferA.serialize({ history: false }));

      assert.equal(bufferB.getText(), "abcdefghi");
      assert.equal(bufferB.undo(), false);
      assert.equal(bufferB.getText(), "abcdefghi");
    });

    it("serializes / deserializes the buffer's unique identifier", async () => {
      const bufferA = createBuffer();
      const bufferB = await deserializeBuffer(JSON.parse(JSON.stringify(bufferA.serialize())));

      assert.deepEqual(bufferB.getId(), bufferA.getId());
    });

    it("doesn't deserialize a state that was serialized with a different buffer version", async () => {
      const bufferA = createBuffer();
      const serializedBuffer = JSON.parse(JSON.stringify(bufferA.serialize()));
      serializedBuffer.version = 123456789;

      const bufferB = await deserializeBuffer(serializedBuffer);

      assert.equal(bufferB, undefined);
    });

    it("doesn't deserialize a state referencing a file that no longer exists", async () => {
      const tempDir = fs.realpathSync(temp.mkdirSync("text-buffer"));
      const filePath = join(tempDir, "file.txt");
      fs.writeFileSync(filePath, "something\n");

      const bufferA = loadBufferSync(filePath);
      const state = bufferA.serialize();

      fs.unlinkSync(filePath);

      state.mustExist = true;
      await assert.rejects(deserializeBuffer(state), { code: "ENOENT" });
    });

    describe("when the serialized buffer was unsaved and had no path", () => {
      it("restores the previous unsaved state of the buffer", async () => {
        buffer = createBuffer();
        buffer.setText("abc");

        const buffer2 = await deserializeBuffer(buffer.serialize());

        assert.equal(buffer2.getPath(), undefined);
        assert.equal(buffer2.getText(), "abc");
      });
    });
  });
});
