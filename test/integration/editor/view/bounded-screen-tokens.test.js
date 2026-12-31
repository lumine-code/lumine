const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
describe("Bounded tokens for auxiliary renderers", () => {
  let editor;
  beforeEach(() => {
    editor = lumine.workspace.buildTextEditor();
  });
  afterEach(() => editor.destroy());

  it("reports wrapped text once and keeps gaps for folded source", () => {
    const text = Array.from(
      { length: 10 },
      (_, n) => "    const item" + n + " = " + "word ".repeat(20) + ";",
    ).join("\r\n");
    editor.setText(text);
    editor.update({ autoHeight: false, softWrapped: true, softWrapMaxColumn: 40 });
    const element = editor.element;
    element.style.cssText = "width:640px;height:1100px";
    attachToDOM(element);
    element.setUpdatedSynchronously(true);
    const ranges = () => {
      element.component.updateSync();
      return editor.getRenderedBufferRanges().map((range) => range.serialize());
    };
    const end = editor.getBuffer().getEndPosition().toArray();
    assert.ok(element.clientWidth > 0 && element.clientHeight > 0);
    assert.ok(editor.getScreenLineCount() > editor.getLineCount());
    assert.deepEqual(ranges(), [[[0, 0], end]]);
    editor.foldBufferRange([
      [2, 15],
      [6, 12],
    ]);
    assert.deepEqual(ranges(), [
      [
        [0, 0],
        [2, 15],
      ],
      [[6, 12], end],
    ]);
    editor.unfoldBufferRow(2);
    assert.deepEqual(ranges(), [[[0, 0], end]]);
  });

  it("exposes bounded rendered source ranges without creating a view for a background editor", () => {
    assert.equal(editor.component, undefined);
    assert.deepEqual(editor.getRenderedBufferRanges(), []);
    assert.equal(editor.component, undefined);
    editor.setText("x".repeat(1000000));
    editor.update({ autoHeight: false, softWrapped: false, unwrappedLineLengthLimit: Infinity });
    const element = editor.element;
    element.style.cssText = "width:800px;height:200px";
    attachToDOM(element);
    element.setUpdatedSynchronously(true);
    const component = element.component;
    component.updateSync();
    let ranges = editor.getRenderedBufferRanges();
    assert.equal(ranges.length, 1);
    assert.ok(ranges[0].end.column - ranges[0].start.column < 8192);
    component.setScrollLeft(400000 * component.getBaseCharacterWidth());
    component.updateSync();
    ranges = editor.getRenderedBufferRanges();
    assert.ok(ranges[0].start.column > 390000);
    assert.ok(ranges[0].end.column - ranges[0].start.column < 8192);
    element.remove();
    assert.deepEqual(editor.getRenderedBufferRanges(), []);
  });

  it("does not materialize a very long row to draw its small visible prefix", (testContext) => {
    editor.setText("x".repeat(1000000));
    editor.update({ softWrapped: false, unwrappedLineLengthLimit: Infinity });
    const full = testContext.mock.method(editor.displayLayer, "getScreenLine");
    const window = testContext.mock.method(editor.displayLayer, "getScreenLineWindow");
    const tokens = editor.tokensForScreenRow(0, { maxTokens: 10, maxColumns: 120 });
    assert.equal(full.mock.callCount(), 0);
    assert.notEqual(window.mock.callCount(), 0);
    assert.equal(tokens.map((token) => token.text).join(""), "x".repeat(120));
  });

  it("skips width probes only after a short unfolded row finishes its edit", (testContext) => {
    editor.setText("x".repeat(12000) + "\r\nnext");
    editor.update({ softWrapped: false, unwrappedLineLengthLimit: Infinity });
    const layer = editor.displayLayer;
    const buffer = editor.getBuffer();
    const width = testContext.mock.method(layer, "lineLengthForScreenRow");
    assert.equal(layer.requiresScreenLineWindow(0), true);

    buffer.transact(() => {
      buffer.delete([
        [0, 4],
        [0, 12000],
      ]);
      width.mock.resetCalls();
      assert.equal(layer.requiresScreenLineWindow(0), false);
      assert.deepEqual(globalThis.callArgs(width), [[0]]);
    });

    width.mock.resetCalls();
    assert.equal(layer.requiresScreenLineWindow(0), false);
    assert.equal(width.mock.callCount(), 0);
    assert.equal(
      editor
        .tokensForScreenRow(0, { maxColumns: 80 })
        .map(({ text }) => text)
        .join(""),
      "xxxx",
    );
    buffer.undo();
    assert.equal(layer.requiresScreenLineWindow(0), true);
    buffer.redo();
    assert.equal(layer.requiresScreenLineWindow(0), false);
  });

  it("still measures short source rows that can exceed the window limit after tabs or folds", (testContext) => {
    editor.update({ softWrapped: false, unwrappedLineLengthLimit: Infinity, tabLength: 4 });
    const layer = editor.displayLayer;
    const width = testContext.mock.method(layer, "lineLengthForScreenRow");
    editor.setText("\t".repeat(3000) + "\r\nnext");
    width.mock.resetCalls();
    assert.equal(layer.requiresScreenLineWindow(0), true);
    assert.deepEqual(globalThis.callArgs(width), [[0]]);

    editor.setText(("x".repeat(2001) + "\r\n").repeat(6));
    for (let row = 0; row < 5; row++)
      editor.foldBufferRange([
        [row, 2000],
        [row + 1, 0],
      ]);
    width.mock.resetCalls();
    assert.equal(layer.requiresScreenLineWindow(0), true);
    assert.deepEqual(globalThis.callArgs(width), [[0]]);
  });

  it("clips token prefixes without splitting a surrogate pair or borrowing another row", () => {
    editor.setText("a🦉b\nnext");
    assert.equal(
      editor
        .tokensForScreenRow(0, { maxColumns: 2 })
        .map((t) => t.text)
        .join(""),
      "a",
    );
    assert.equal(
      editor
        .tokensForScreenRow(0, { maxColumns: 3 })
        .map((t) => t.text)
        .join(""),
      "a🦉",
    );
    assert.deepEqual(editor.tokensForScreenRow(0, { maxColumns: 0 }), []);
    assert.throws(() => editor.tokensForScreenRow(0, { maxColumns: NaN }), RangeError);
  });

  it("a pre-requested column read cannot replace its owner's larger viewport", (testContext) => {
    editor.setText("x".repeat(20000));
    editor.update({ softWrapped: false, unwrappedLineLengthLimit: Infinity });
    const prepare = testContext.mock.method(
      editor.displayLayer,
      "prepareHighlightingForScreenRows",
    );
    editor.tokensForScreenRow(0, { highlightingOwner: {}, maxColumns: 80 });
    assert.equal(prepare.mock.callCount(), 0);
  });

  it("limits an auxiliary owner's long-row highlighting to its token prefix", (testContext) => {
    editor.setText("x".repeat(20000));
    editor.update({ softWrapped: false, unwrappedLineLengthLimit: Infinity });
    const mode = editor.getBuffer().getLanguageMode();
    mode.asynchronousSyntax = true;
    mode.requestHighlighting = testContext.mock.fn();
    const owner = {};
    editor.requestHighlightingForScreenRows(owner, 0, 1, { maxColumns: 121 });
    const tokens = editor.tokensForScreenRow(0, { highlightingOwner: owner, maxColumns: 121 });
    assert.equal(tokens.map(({ text }) => text).join(""), "x".repeat(121));
    assert.equal(mode.requestHighlighting.mock.callCount(), 1);
    const [requestOwner, , , { windows, prefetch }] =
      mode.requestHighlighting.mock.calls.at(0).arguments;
    assert.equal(requestOwner, owner);
    assert.equal(prefetch, false);
    assert.equal(windows.length, 1);
    assert.deepEqual(windows[0].end.serialize(), [0, 121]);

    editor.requestHighlightingForScreenRows(owner, 0, 1, { maxColumns: 0 });
    assert.deepEqual(mode.requestHighlighting.mock.calls.at(-1).arguments, [owner, []]);
    editor.setText("short");
    editor.requestHighlightingForScreenRows(owner, 0, 1, { maxColumns: 121 });
    assert.equal(mode.requestHighlighting.mock.calls.at(-1).arguments[3].prefetch, true);
    assert.throws(
      () => editor.requestHighlightingForScreenRows(owner, 0, 1, { maxColumns: -1 }),
      RangeError,
    );
  });

  it("skips short-row probes until the current snapshot can contain a long row", (testContext) => {
    const buffer = editor.getBuffer();
    editor.setText("source line\r\n".repeat(32));
    editor.update({ softWrapped: false, unwrappedLineLengthLimit: Infinity });
    const mode = buffer.getLanguageMode();
    mode.asynchronousSyntax = true;
    mode.requestHighlighting = testContext.mock.fn(() => false);
    const layer = editor.displayLayer;
    const owner = {};
    layer.getScreenLineCount();
    const lineLength = testContext.mock.method(buffer, "lineLengthForRow");

    layer.prepareHighlightingForScreenRows(0, 20, owner);
    assert.ok(
      !lineLength.mock.calls.some((call) =>
        require("node:util").isDeepStrictEqual(call.arguments, [11]),
      ),
    );
    assert.deepEqual(mode.requestHighlighting.mock.calls.at(-1).arguments[1], [[0, 19]]);
    assert.equal(mode.requestHighlighting.mock.calls.at(-1).arguments[3].windows, undefined);

    buffer.insert([11, 0], "x".repeat(11000));
    layer.prepareHighlightingForScreenRows(0, 20, owner);
    assert.ok(mode.requestHighlighting.mock.calls.at(-1).arguments[3].windows.length > 0);

    buffer.undo();
    layer.getScreenLineCount();
    lineLength.mock.resetCalls();
    layer.prepareHighlightingForScreenRows(0, 20, owner);
    assert.ok(
      !lineLength.mock.calls.some((call) =>
        require("node:util").isDeepStrictEqual(call.arguments, [11]),
      ),
    );
    assert.equal(mode.requestHighlighting.mock.calls.at(-1).arguments[3].windows, undefined);
  });

  it("builds a complete band without testing each short unwrapped row for a window", (t) => {
    editor.update({ softWrapped: false, unwrappedLineLengthLimit: Infinity });
    editor.setText("abc\n".repeat(300));
    const element = editor.element;
    element.style.cssText = "width:640px;height:300px";
    attachToDOM(element);
    element.setUpdatedSynchronously(true);
    const view = element.component;
    view.updateSync();
    const layer = editor.displayLayer;
    assert.equal(layer.softWrapColumn, Infinity);
    const check = t.mock.method(layer, "requiresScreenLineWindow");
    const rows = view.screenLinesForRendering(0, 100);
    assert.equal(rows.length, 100);
    assert.ok(rows.every((line) => line.lineText === "abc"));
    assert.equal(check.mock.callCount(), 0);

    editor.getBuffer().insert([55, 2], "x".repeat(20000));
    const bounded = view.screenLinesForRendering(0, 100);
    assert.equal(bounded.length, 100);
    assert.ok(bounded[55].lineText.startsWith("abx"));
    assert.ok(bounded[55].lineText.length < 8192);
    assert.equal(bounded[56].lineText, "abc");
  });

  it("column preparation does not query a folded interior between two long visible fragments", (testContext) => {
    editor.setText("x".repeat(20000) + "\n" + "hidden\n".repeat(1000) + "y".repeat(20000));
    editor.update({ softWrapped: false, unwrappedLineLengthLimit: Infinity });
    editor.foldBufferRange([
      [0, 100],
      [1001, 100],
    ]);
    const mode = editor.getBuffer().getLanguageMode();
    mode.asynchronousSyntax = true;
    mode.requestHighlighting = testContext.mock.fn(() => false);
    editor.displayLayer.prepareHighlightingForScreenRows(
      0,
      1,
      {},
      {
        columnsForRow: () => ({ start: 0, end: 1000 }),
      },
    );
    const windows = mode.requestHighlighting.mock.calls.at(-1).arguments[3].windows;
    assert.equal(windows.length, 2);
    assert.deepEqual(windows[0].start.serialize(), [0, 0]);
    assert.deepEqual(windows[0].end.serialize(), [0, 100]);
    assert.deepEqual(windows[1].start.serialize(), [1001, 100]);
    assert.equal(windows[1].end.row, 1001);
  });
});
