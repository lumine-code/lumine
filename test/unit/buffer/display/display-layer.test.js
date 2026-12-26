const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const TextBuffer = require("../../../../src/buffer/text-buffer");
const Point = require("../../../../src/text/point");
const Range = require("../../../../src/text/range");
const SAMPLE_TEXT = require("../../../../spec/text-buffer-helpers/sample-text");
const {
  expectPositionTranslations,
  expectTokenBoundaries,
} = require("../../../helpers/display-layer");

describe("DisplayLayer", () => {
  describe("copy()", () => {
    it("creates a new DisplayLayer having the same settings", () => {
      const buffer = new TextBuffer({
        text: SAMPLE_TEXT,
      });

      const displayLayer1 = buffer.addDisplayLayer({
        invisibles: {
          eol: "X",
        },
        tabLength: 3,
        softWrapColumn: 20,
        softWrapHangingIndent: 2,
        foldCharacter: "Y",
        atomicSoftTabs: false,
        ratioForCharacter: () => 3,
        isWrapBoundary: () => false,
      });

      displayLayer1.foldBufferRange(Range(Point(0, 1), Point(1, 1)));
      const displayLayer2 = displayLayer1.copy();
      assert.equal(displayLayer2.getText(), displayLayer1.getText());
      assert.equal(
        displayLayer2.foldsMarkerLayer.getMarkers().length,
        displayLayer1.foldsMarkerLayer.getMarkers().length,
      );
      assert.deepEqual(displayLayer2.invisibles, displayLayer1.invisibles);
      assert.equal(displayLayer2.tabLength, displayLayer1.tabLength);
      assert.equal(displayLayer2.softWrapColumn, displayLayer1.softWrapColumn);
      assert.equal(displayLayer2.softWrapHangingIndent, displayLayer1.softWrapHangingIndent);
      assert.equal(displayLayer2.foldCharacter, displayLayer1.foldCharacter);
      assert.equal(displayLayer2.atomicSoftTabs, displayLayer1.atomicSoftTabs);
      assert.equal(displayLayer2.ratioForCharacter, displayLayer1.ratioForCharacter);
      assert.equal(displayLayer2.isWrapBoundary, displayLayer1.isWrapBoundary);
    });
  });

  describe("reset()", () => {
    it("updates the screen lines to reflect the new parameters", () => {
      const buffer = new TextBuffer({ text: "abc def\nghi jkl\nmno pqr" });
      const displayLayer = buffer.addDisplayLayer({});
      assert.deepEqual(displayLayer.translateScreenPosition(Point(1, 3)), Point(1, 3));

      displayLayer.reset({ softWrapColumn: 4 });
      assert.deepEqual(displayLayer.translateScreenPosition(Point(1, 3)), Point(0, 7));
    });

    it("resets the rightmost screen position", () => {
      const buffer = new TextBuffer({ text: "abc def\nghi jkl\nmnopqrst" });
      const displayLayer = buffer.addDisplayLayer({ softWrapColumn: 5 });
      assert.deepEqual(displayLayer.getApproximateRightmostScreenPosition(), Point(0, 0));
      assert.deepEqual(displayLayer.getRightmostScreenPosition(), Point(4, 5));

      displayLayer.reset({ softWrapColumn: 4 });
      assert.deepEqual(displayLayer.getApproximateRightmostScreenPosition(), Point(0, 0));
      assert.deepEqual(displayLayer.getRightmostScreenPosition(), Point(0, 4));
    });
  });

  describe("destroy", function () {
    for (const softWrapColumn of [8, Infinity]) {
      it(`releases standalone and copied layers when the buffer closes (wrap ${softWrapColumn})`, () => {
        const buffer = new TextBuffer("abc\ndef\nabc");
        const first = buffer.addDisplayLayer({ softWrapColumn });
        first.foldBufferRange([
          [0, 1],
          [1, 2],
        ]);
        const second = first.copy();
        const shared = first.layoutState;
        const markers = first.addMarkerLayer();
        const marker = markers.markBufferRange([
          [0, 0],
          [1, 0],
        ]);
        const events = [];
        buffer.onDidDestroy(() => events.push(["buffer", first.isDestroyed()]));
        marker.onDidDestroy(() => events.push(["marker", markers.isDestroyed()]));
        markers.onDidDestroy(() => events.push(["markers", marker.isDestroyed()]));

        assert.equal(first.getText(), "a⋯f\nabc");
        assert.equal(second.getText(), first.getText());
        buffer.destroy();
        buffer.destroy();

        assert.deepEqual(events, [
          ["buffer", false],
          ["marker", false],
          ["markers", true],
        ]);
        for (const layer of [first, second]) {
          assert.equal(layer.isDestroyed(), true);
          assert.equal(buffer.getDisplayLayer(layer.id), undefined);
          assert.notEqual(layer.layoutState, shared);
          assert.equal(layer.cachedScreenLines.length, 0);
          assert.equal(layer.getText(), "");
          assert.equal(layer.getScreenLineCount(), 1);
        }
      });
    }

    it("does not destroy editor-owned layers twice when the last editor releases its buffer", (t) => {
      const TextEditor = require("../../../../src/editor/text-editor");
      const clipboard = TextEditor.clipboard;
      TextEditor.setClipboard({});
      t.after(() => TextEditor.setClipboard(clipboard));
      const buffer = new TextBuffer("shared");
      const left = new TextEditor({ buffer });
      const right = new TextEditor({ buffer });
      t.after(() => buffer.destroy());
      const destroyLeft = t.mock.method(left.displayLayer, "destroy");
      const destroyRight = t.mock.method(right.displayLayer, "destroy");
      left.destroy();
      assert.equal(buffer.isDestroyed(), false);
      assert.equal(right.displayLayer.getText(), "shared");
      assert.equal(destroyRight.mock.callCount(), 0);
      right.destroy();
      assert.equal(buffer.isDestroyed(), true);
      assert.equal(destroyLeft.mock.callCount(), 1);
      assert.equal(destroyRight.mock.callCount(), 1);
    });

    for (const outcome of ["success", "failure"]) {
      it(`drops cached rows read while the destroyed buffer finishes saving (${outcome})`, async () => {
        const { Writable } = require("node:stream");
        const chunks = [];
        const buffer = new TextBuffer("first\nsecond");
        const layer = buffer.addDisplayLayer();
        buffer.setFile({
          getPath: () => "sample.txt",
          existsSync: () => false,
          onDidChange: () => ({ dispose() {} }),
          createWriteStream: () =>
            new Writable({
              write(chunk, _encoding, done) {
                chunks.push(chunk);
                done();
              },
            }),
        });
        const hook = Promise.withResolvers();
        const started = Promise.withResolvers();
        buffer.onWillSave(() => {
          started.resolve();
          return hook.promise;
        });
        const saving = buffer.save();
        await started.promise;
        buffer.destroy();
        assert.equal(layer.getText(), "first\nsecond");
        if (outcome === "success") {
          hook.resolve();
          await saving;
          assert.equal(Buffer.concat(chunks).toString(), "first\nsecond");
        } else {
          hook.reject(new Error("save vetoed"));
          await assert.rejects(saving, /save vetoed/);
          assert.deepEqual(chunks, []);
        }
        assert.equal(buffer.getText(), "");
        assert.equal(layer.getText(), "");
        assert.equal(layer.isDestroyed(), true);
      });
    }

    it("releases geometry even when destroyed views remain reachable", () => {
      const { spawnSync } = require("node:child_process");
      const path = require("node:path");
      const env = { ...process.env, ELECTRON_RUN_AS_NODE: "1" };
      delete env.CI;
      const result = spawnSync(
        process.execPath,
        [
          "--expose-gc",
          path.join(__dirname, "../../../../spec", "fixtures/display-layer-destroy-gc.js"),
        ],
        { env, encoding: "utf8", windowsHide: true, timeout: 30000 },
      );
      if (result.error) throw result.error;
      assert.equal(result.status, 0, result.stderr);
      assert.ok(
        result.stdout.includes("Destroyed views release geometry while live splits keep it"),
      );
    });

    it("keeps the surviving split's geometry and edits intact", () => {
      const buffer = new TextBuffer({ text: "\talpha beta gamma\nlast line" });
      const first = buffer.addDisplayLayer({ softWrapColumn: 12 });
      const text = first.getText();
      const second = first.copy();
      const shared = first.layoutState;
      const position = second.translateBufferPosition([1, 4]);
      first.destroy();
      try {
        assert.notEqual(first.layoutState, shared);
        assert.equal(second.layoutState, shared);
        assert.equal(second.getText(), text);
        assert.deepEqual(second.translateBufferPosition([1, 4]), position);
        buffer.insert([0, 0], "prefix\n");
        const fresh = buffer.addDisplayLayer({ softWrapColumn: 12 });
        try {
          assert.equal(second.getText(), fresh.getText());
          assert.deepEqual(
            second.translateBufferPosition([2, 4]),
            fresh.translateBufferPosition([2, 4]),
          );
        } finally {
          fresh.destroy();
        }
      } finally {
        second.destroy();
        buffer.destroy();
      }
    });

    it("does not throw exceptions when queried after destruction", function () {
      const buffer = new TextBuffer({ text: "hi" });

      const displayLayer = buffer.addDisplayLayer({});

      displayLayer.destroy();

      assert.equal(displayLayer.isDestroyed(), true);
      assert.equal(displayLayer.getText(), "hi");
      assert.deepEqual(displayLayer.translateScreenPosition(Point(0, 0)), Point(0, 0));
    });
  });

  describe("hard tabs", () => {
    it("expands hard tabs to their tab stops", () => {
      const buffer = new TextBuffer({
        text: "\ta\tbc\tdef\tg\nh\t\ti",
      });

      const displayLayer = buffer.addDisplayLayer({
        tabLength: 4,
      });

      assert.equal(displayLayer.getText(), "    a   bc  def g\nh       i");

      expectTokenBoundaries(displayLayer, [
        { text: "    ", close: [], open: ["hard-tab leading-whitespace"] },
        { text: "a", close: ["hard-tab leading-whitespace"], open: [] },
        { text: "   ", close: [], open: ["hard-tab"] },
        { text: "bc", close: ["hard-tab"], open: [] },
        { text: "  ", close: [], open: ["hard-tab"] },
        { text: "def", close: ["hard-tab"], open: [] },
        { text: " ", close: [], open: ["hard-tab"] },
        { text: "g", close: ["hard-tab"], open: [] },
        { text: "h", close: [], open: [] },
        { text: "   ", close: [], open: ["hard-tab"] },
        { text: "    ", close: ["hard-tab"], open: ["hard-tab"] },
        { text: "i", close: ["hard-tab"], open: [] },
      ]);

      expectPositionTranslations(displayLayer, [
        [Point(0, 0), Point(0, 0)],
        [Point(0, 1), [Point(0, 0), Point(0, 1)]],
        [Point(0, 2), [Point(0, 0), Point(0, 1)]],
        [Point(0, 3), [Point(0, 0), Point(0, 1)]],
        [Point(0, 4), Point(0, 1)],
        [Point(0, 5), Point(0, 2)],
        [Point(0, 6), [Point(0, 2), Point(0, 3)]],
        [Point(0, 7), [Point(0, 2), Point(0, 3)]],
        [Point(0, 8), Point(0, 3)],
        [Point(0, 9), Point(0, 4)],
        [Point(0, 10), Point(0, 5)],
        [Point(0, 11), [Point(0, 5), Point(0, 6)]],
        [Point(0, 12), Point(0, 6)],
        [Point(0, 13), Point(0, 7)],
        [Point(0, 14), Point(0, 8)],
        [Point(0, 15), Point(0, 9)],
        [Point(0, 16), Point(0, 10)],
        [Point(0, 17), Point(0, 11)],
        [Point(0, 18), [Point(0, 11), Point(1, 0)]],
        [Point(1, 0), Point(1, 0)],
        [Point(1, 1), Point(1, 1)],
        [Point(1, 2), [Point(1, 1), Point(1, 2)]],
        [Point(1, 3), [Point(1, 1), Point(1, 2)]],
        [Point(1, 4), Point(1, 2)],
        [Point(1, 5), [Point(1, 2), Point(1, 3)]],
        [Point(1, 2), [Point(1, 1), Point(1, 2)]],
        [Point(1, 3), [Point(1, 1), Point(1, 2)]],
        [Point(1, 4), Point(1, 2)],
        [Point(1, 5), [Point(1, 2), Point(1, 3)]],
        [Point(1, 6), [Point(1, 2), Point(1, 3)]],
        [Point(1, 7), [Point(1, 2), Point(1, 3)]],
        [Point(1, 8), Point(1, 3)],
      ]);
    });

    it("expands hard tabs on soft-wrapped line segments", function () {
      const buffer = new TextBuffer({
        text: "  abcdef\tgh\tijk",
      });

      const displayLayer = buffer.addDisplayLayer({
        tabLength: 4,
        softWrapColumn: 8,
      });

      expectPositionTranslations(displayLayer, [
        [Point(1, 2), Point(0, 8)],
        [Point(1, 0), [Point(0, 7), Point(0, 8)]],
        [Point(1, 1), [Point(0, 7), Point(0, 8)]],
        [Point(1, 2), Point(0, 8)],
        [Point(1, 3), [Point(0, 8), Point(0, 9)]],
        [Point(1, 4), Point(0, 9)],
        [Point(1, 5), Point(0, 10)],
        [Point(1, 6), Point(0, 11)],
        [Point(1, 7), [Point(0, 11), Point(0, 12)]],
        [Point(2, 0), [Point(0, 11), Point(0, 12)]],
        [Point(2, 1), [Point(0, 11), Point(0, 12)]],
        [Point(2, 2), Point(0, 12)],
        [Point(2, 3), Point(0, 13)],
      ]);
    });

    it("expands hard tabs on lines with folds", function () {
      const buffer = new TextBuffer({
        text: "a\tbc\ndefg\thij\tk\nlm\tn",
      });

      const displayLayer = buffer.addDisplayLayer({
        tabLength: 4,
      });

      displayLayer.foldBufferRange(Range(Point(0, 3), Point(1, 3)));
      displayLayer.foldBufferRange(Range(Point(1, 3), Point(1, 6)));
      displayLayer.foldBufferRange(Range(Point(1, 10), Point(2, 2)));

      assert.equal(displayLayer.getText(), "a   b⋯⋯ij   k⋯  n");

      expectPositionTranslations(displayLayer, [
        [Point(0, 6), Point(1, 3)],
        [Point(0, 7), Point(1, 6)],
        [Point(0, 8), Point(1, 7)],
        [Point(0, 9), Point(1, 8)],
        [Point(0, 10), [Point(1, 8), Point(1, 9)]],
        [Point(0, 11), [Point(1, 8), Point(1, 9)]],
        [Point(0, 12), Point(1, 9)],
        [Point(0, 13), Point(1, 10)],
        [Point(0, 14), Point(2, 2)],
        [Point(0, 15), [Point(2, 2), Point(2, 3)]],
        [Point(0, 16), Point(2, 3)],
        [Point(0, 17), Point(2, 4)],
      ]);
    });
  });

  describe("soft tabs", () => {
    it("breaks leading whitespace into atomic units corresponding to the tab length", () => {
      const buffer = new TextBuffer({
        text: "          a\n     \n      \t  ",
      });

      const displayLayer = buffer.addDisplayLayer({
        tabLength: 4,

        invisibles: {
          space: "•",
        },
      });

      assert.equal(displayLayer.getText(), "••••••••••a\n•••••\n••••••  ••");

      expectPositionTranslations(displayLayer, [
        [Point(0, 0), Point(0, 0)],
        [Point(0, 1), [Point(0, 0), Point(0, 4)]],
        [Point(0, 2), [Point(0, 0), Point(0, 4)]],
        [Point(0, 3), [Point(0, 0), Point(0, 4)]],
        [Point(0, 4), Point(0, 4)],
        [Point(0, 5), [Point(0, 4), Point(0, 8)]],
        [Point(0, 6), [Point(0, 4), Point(0, 8)]],
        [Point(0, 7), [Point(0, 4), Point(0, 8)]],
        [Point(0, 8), Point(0, 8)],
        [Point(1, 0), Point(1, 0)],
        [Point(1, 1), [Point(1, 0), Point(1, 4)]],
        [Point(1, 2), [Point(1, 0), Point(1, 4)]],
        [Point(1, 3), [Point(1, 0), Point(1, 4)]],
        [Point(1, 4), Point(1, 4)],
        [Point(1, 5), Point(1, 5)],
        [Point(2, 0), Point(2, 0)],
        [Point(2, 1), [Point(2, 0), Point(2, 4)]],
        [Point(2, 2), [Point(2, 0), Point(2, 4)]],
        [Point(2, 3), [Point(2, 0), Point(2, 4)]],
        [Point(2, 4), Point(2, 4)],
        [Point(2, 5), Point(2, 5)],
        [Point(2, 6), Point(2, 6)],
        [Point(2, 7), [Point(2, 6), Point(2, 7)]],
        [Point(2, 8), Point(2, 7)],
        [Point(2, 9), Point(2, 8)],
        [Point(2, 10), Point(2, 9)],
      ]);
    });

    it("does not treat soft tabs as atomic if the atomicSoftTabs option is false", () => {
      const buffer = new TextBuffer({
        text: "    a\n        b",
      });

      const displayLayer = buffer.addDisplayLayer({
        tabLength: 4,
        atomicSoftTabs: false,
      });

      assert.deepEqual(displayLayer.clipScreenPosition([0, 2]).serialize(), [0, 2]);
      assert.deepEqual(displayLayer.clipScreenPosition([1, 6]).serialize(), [1, 6]);

      assert.deepEqual(displayLayer.translateBufferPosition([0, 2]).serialize(), [0, 2]);
      assert.deepEqual(displayLayer.translateBufferPosition([1, 6]).serialize(), [1, 6]);
    });

    it("checks long leading whitespace without reading every character through the buffer", (testContext) => {
      const buffer = new TextBuffer({ text: `${" ".repeat(80)}x` });
      const displayLayer = buffer.addDisplayLayer({ tabLength: 4 });
      const characterReads = testContext.mock.method(buffer, "getCharacterAtPosition");

      assert.deepEqual(
        displayLayer.translateBufferPosition([0, 79], { clipDirection: "closest" }).serialize(),
        [0, 80],
      );
      assert.equal(characterReads.mock.callCount(), 1);
    });
  });

  describe("paired characters", () => {
    it("treats paired characters as atomic units", () => {
      const buffer = new TextBuffer({
        text: "abc🐲def",
      });

      const displayLayer = buffer.addDisplayLayer();

      expectPositionTranslations(displayLayer, [
        [Point(0, 0), Point(0, 0)],
        [Point(0, 1), Point(0, 1)],
        [Point(0, 2), Point(0, 2)],
        [Point(0, 3), Point(0, 3)],
        [Point(0, 4), [Point(0, 3), Point(0, 5)]],
        [Point(0, 5), Point(0, 5)],
        [Point(0, 6), Point(0, 6)],
        [Point(0, 7), Point(0, 7)],
        [Point(0, 8), Point(0, 8)],
      ]);
    });

    it("doesn't soft wrap when the wrap boundary is between two paired characters", () => {
      const buffer = new TextBuffer({
        text: "abcde🐲fghij",
      });

      const displayLayer = buffer.addDisplayLayer({
        softWrapColumn: 6,
      });

      assert.equal(JSON.stringify(displayLayer.getText()), JSON.stringify("abcde🐲\nfghij"));
    });
  });
});
