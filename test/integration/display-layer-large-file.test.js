const { describe, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const TextBuffer = require("../../src/text-buffer");
const TestLanguageMode = require("../../spec/text-buffer-helpers/test-language-mode");

describe("DisplayLayer sparse unwrapped projection", () => {
  const buffers = [];
  function build(text, params = {}) {
    const buffer = new TextBuffer({ text });
    buffers.push(buffer);
    return { buffer, layer: buffer.addDisplayLayer({ softWrapColumn: Infinity, ...params }) };
  }
  afterEach(() => {
    while (buffers.length) buffers.pop().destroy();
  });

  it("jumps to a distant row without indexing its prefix and edits only measured blocks", (t) => {
    const { buffer, layer } = build("x\n".repeat(1_000_000));
    const lineReads = t.mock.method(buffer, "lineForRow");
    assert.deepEqual(layer.translateBufferPosition([999_999, 1]).toArray(), [999_999, 1]);
    assert.equal(layer.getScreenLineCount(), 1_000_001);
    assert.equal(layer.screenLineLengths.storedCount, 1);
    assert.ok(!(lineReads.mock.callCount() > 0));
    const copy = layer.copy();
    assert.deepEqual(
      copy.getScreenLines(999_999, 1_000_001).map((line) => line.lineText),
      ["x", ""],
    );
    buffer.insert([0, 0], "\n");
    assert.deepEqual(layer.translateBufferPosition([1_000_000, 1]).toArray(), [1_000_000, 1]);
    assert.equal(copy.layoutState, layer.layoutState);
    assert.ok(layer.screenLineLengths.storedCount < 10);
    buffer.undo();
    assert.equal(layer.getScreenLineCount(), 1_000_001);
    assert.deepEqual(layer.translateBufferPosition([999_999, 1]).toArray(), [999_999, 1]);
  });

  it("handles distant folds, overlapping folds, restoration, and copies without scanning hidden rows", (t) => {
    const { buffer, layer } = build("ab\tcd\n".repeat(100_000));
    const lineReads = t.mock.method(buffer, "lineForRow");
    layer.foldBufferRange([
      [10, 1],
      [90_000, 2],
    ]);
    assert.equal(layer.getScreenLineCount(), 10_011);
    assert.equal(layer.getScreenLine(10).lineText, "a⋯  cd");
    assert.ok(lineReads.mock.callCount() < 10);
    const copy = layer.copy();
    layer.foldBufferRange([
      [90_000, 1],
      [90_001, 3],
    ]);
    assert.equal(copy.getScreenLineCount(), 10_011);
    assert.equal(layer.getScreenLineCount(), 10_010);
    buffer.insert([0, 0], "lead\n");
    buffer.undo();
    assert.equal(layer.getScreenLine(10).lineText, "a⋯cd");
    layer.destroyAllFolds();
    assert.equal(layer.getScreenLineCount(), 100_001);
    assert.equal(copy.getScreenLineCount(), 10_011);
  });

  it("builds bounded windows without materializing giant source lines", (t) => {
    const { buffer, layer } = build(`${"a".repeat(40_000)}\tAB😀CD${"z".repeat(40_000)}`);
    const full = layer.getScreenLine(0).lineText;
    t.mock.method(
      buffer,
      "lineForRow",
      ((value) => () => {
        throw typeof value === "string" ? new Error(value) : value;
      })("unbounded line read"),
    );
    for (const [start, end] of [
      [0, 7],
      [39_998, 40_007],
      [40_007, 40_017],
      [79_999, 80_010],
    ]) {
      const window = layer.getScreenLineWindow(0, start, end);
      assert.equal(
        window.lineText,
        full.slice(window.startScreenColumn, window.startScreenColumn + window.lineText.length),
      );
      assert.ok(window.lineText.length < 30);
      assert.equal(window.totalScreenLineLength, full.length);
      assert.equal(/^[\udc00-\udfff]/.test(window.lineText), false);
      assert.equal(/[\ud800-\udbff]$/.test(window.lineText), false);
    }
    buffer.insert([0, 0], "\n");
    assert.equal(layer.getScreenLineWindow(1, 39_998, 40_010).lineText, full.slice(39_998, 40_010));
    assert.equal(layer.translateBufferPosition([1, 40_001]).column, 40_004);
    assert.equal(
      layer.translateScreenPosition([1, 40_003], { clipDirection: "forward" }).column,
      40_001,
    );
  });

  it("preserves fold, tab, invisible and syntax scopes in a horizontal window", () => {
    const { buffer, layer } = build("   abc\tdef hidden\nother hidden\ntail  xyz   ", {
      invisibles: { space: "·", tab: "→" },
    });
    buffer.setLanguageMode(
      new TestLanguageMode([
        [
          "outer",
          [
            [0, 1],
            [2, 10],
          ],
        ],
        [
          "inner",
          [
            [0, 4],
            [0, 10],
          ],
        ],
      ]),
    );
    layer.foldBufferRange([
      [0, 11],
      [2, 4],
    ]);
    const full = layer.getScreenLine(0);
    for (let start = 0; start < full.lineText.length - 4; start++) {
      const window = layer.getScreenLineWindow(0, start, start + 4);
      assert.equal(
        window.lineText,
        full.lineText.slice(
          window.startScreenColumn,
          window.startScreenColumn + window.lineText.length,
        ),
      );
      assert.deepEqual(
        characterScopes(layer, window),
        characterScopes(layer, full).slice(
          window.startScreenColumn,
          window.startScreenColumn + window.lineText.length,
        ),
      );
    }
  });

  it("requires bounded source reads even when a fold makes a giant line look short", (t) => {
    const { buffer, layer } = build(`a${"x".repeat(100_000)}z`);
    layer.foldBufferRange([
      [0, 1],
      [0, 100_001],
    ]);
    t.mock.method(
      buffer,
      "lineForRow",
      ((value) => () => {
        throw typeof value === "string" ? new Error(value) : value;
      })("unbounded folded line read"),
    );
    assert.equal(layer.lineLengthForScreenRow(0), 3);
    assert.equal(layer.requiresScreenLineWindow(0), true);
    assert.equal(layer.getScreenLineWindow(0, 0, 3).lineText, "a⋯z");
  });

  it("switches projection before a large insertion is laid out", (t) => {
    const { buffer, layer } = build("small", {
      softWrapColumn: 8,
      resolveSoftWrapColumn: ({ lineCount }) => (lineCount > 100 ? Infinity : 8),
    });
    buffer.insert([0, 0], "x\n".repeat(1000));
    assert.equal(layer.softWrapColumn, Infinity);
    assert.equal(layer.getScreenLineCount(), 1001);
    assert.ok(layer.screenLineLengths.storedCount < 10);
    const copy = layer.copy();
    const layouts = t.mock.method(layer, "updateSpatialIndex");
    buffer.undo();
    assert.equal(layer.softWrapColumn, 8);
    assert.deepEqual(
      layer.getScreenLines().map((line) => line.lineText),
      ["small"],
    );
    assert.equal(copy.softWrapColumn, 8);
    assert.equal(copy.layoutState, layer.layoutState);
    assert.equal(
      layouts.mock.calls.map((call) => call.arguments).every((args) => args[2] <= 1),
      true,
    );
  });
});

function characterScopes(layer, line) {
  const active = [];
  const scopes = [];
  for (const tag of line.tags) {
    if (tag >= 0) {
      for (let index = 0; index < tag; index++) scopes.push(active.slice().sort());
    } else if (layer.isOpenTag(tag)) active.push(layer.classNameForScopeId(-tag));
    else active.splice(active.lastIndexOf(layer.classNameForScopeId(-tag - 1)), 1);
  }
  return scopes;
}
