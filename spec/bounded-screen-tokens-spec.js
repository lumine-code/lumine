describe("Bounded tokens for auxiliary renderers", () => {
  let editor;
  beforeEach(() => {
    editor = lumine.workspace.buildTextEditor();
  });
  afterEach(() => editor.destroy());

  it("exposes bounded rendered source ranges without creating a view for a background editor", () => {
    expect(editor.component).toBeUndefined();
    expect(editor.getRenderedBufferRanges()).toEqual([]);
    expect(editor.component).toBeUndefined();
    editor.setText("x".repeat(1000000));
    editor.update({ autoHeight: false, softWrapped: false, unwrappedLineLengthLimit: Infinity });
    const element = editor.element;
    element.style.cssText = "width:800px;height:200px";
    jasmine.attachToDOM(element);
    element.setUpdatedSynchronously(true);
    const component = element.component;
    component.updateSync();
    let ranges = editor.getRenderedBufferRanges();
    expect(ranges.length).toBe(1);
    expect(ranges[0].end.column - ranges[0].start.column).toBeLessThan(8192);
    component.setScrollLeft(400000 * component.getBaseCharacterWidth());
    component.updateSync();
    ranges = editor.getRenderedBufferRanges();
    expect(ranges[0].start.column).toBeGreaterThan(390000);
    expect(ranges[0].end.column - ranges[0].start.column).toBeLessThan(8192);
    element.remove();
    expect(editor.getRenderedBufferRanges()).toEqual([]);
  });

  it("does not materialize a very long row to draw its small visible prefix", () => {
    editor.setText("x".repeat(1000000));
    editor.update({ softWrapped: false, unwrappedLineLengthLimit: Infinity });
    const full = spyOn(editor.displayLayer, "getScreenLine").and.callThrough();
    const window = spyOn(editor.displayLayer, "getScreenLineWindow").and.callThrough();
    const tokens = editor.tokensForScreenRow(0, { maxTokens: 10, maxColumns: 120 });
    expect(full).not.toHaveBeenCalled();
    expect(window).toHaveBeenCalled();
    expect(tokens.map((token) => token.text).join("")).toBe("x".repeat(120));
  });

  it("skips width probes only after a short unfolded row finishes its edit", () => {
    editor.setText("x".repeat(12000) + "\r\nnext");
    editor.update({ softWrapped: false, unwrappedLineLengthLimit: Infinity });
    const layer = editor.displayLayer;
    const buffer = editor.getBuffer();
    const width = spyOn(layer, "lineLengthForScreenRow").and.callThrough();
    expect(layer.requiresScreenLineWindow(0)).toBeTrue();

    buffer.transact(() => {
      buffer.delete([
        [0, 4],
        [0, 12000],
      ]);
      width.calls.reset();
      expect(layer.requiresScreenLineWindow(0)).toBeFalse();
      expect(width).toHaveBeenCalledOnceWith(0);
    });

    width.calls.reset();
    expect(layer.requiresScreenLineWindow(0)).toBeFalse();
    expect(width).not.toHaveBeenCalled();
    expect(
      editor
        .tokensForScreenRow(0, { maxColumns: 80 })
        .map(({ text }) => text)
        .join(""),
    ).toBe("xxxx");
    buffer.undo();
    expect(layer.requiresScreenLineWindow(0)).toBeTrue();
    buffer.redo();
    expect(layer.requiresScreenLineWindow(0)).toBeFalse();
  });

  it("still measures short source rows that can exceed the window limit after tabs or folds", () => {
    editor.update({ softWrapped: false, unwrappedLineLengthLimit: Infinity, tabLength: 4 });
    const layer = editor.displayLayer;
    const width = spyOn(layer, "lineLengthForScreenRow").and.callThrough();
    editor.setText("\t".repeat(3000) + "\r\nnext");
    width.calls.reset();
    expect(layer.requiresScreenLineWindow(0)).toBeTrue();
    expect(width).toHaveBeenCalledOnceWith(0);

    editor.setText(("x".repeat(2001) + "\r\n").repeat(6));
    for (let row = 0; row < 5; row++)
      editor.foldBufferRange([
        [row, 2000],
        [row + 1, 0],
      ]);
    width.calls.reset();
    expect(layer.requiresScreenLineWindow(0)).toBeTrue();
    expect(width).toHaveBeenCalledOnceWith(0);
  });

  it("clips token prefixes without splitting a surrogate pair or borrowing another row", () => {
    editor.setText("a🦉b\nnext");
    expect(
      editor
        .tokensForScreenRow(0, { maxColumns: 2 })
        .map((t) => t.text)
        .join(""),
    ).toBe("a");
    expect(
      editor
        .tokensForScreenRow(0, { maxColumns: 3 })
        .map((t) => t.text)
        .join(""),
    ).toBe("a🦉");
    expect(editor.tokensForScreenRow(0, { maxColumns: 0 })).toEqual([]);
    expect(() => editor.tokensForScreenRow(0, { maxColumns: NaN })).toThrowError(RangeError);
  });

  it("a pre-requested column read cannot replace its owner's larger viewport", () => {
    editor.setText("x".repeat(20000));
    editor.update({ softWrapped: false, unwrappedLineLengthLimit: Infinity });
    const prepare = spyOn(
      editor.displayLayer,
      "prepareHighlightingForScreenRows",
    ).and.callThrough();
    editor.tokensForScreenRow(0, { highlightingOwner: {}, maxColumns: 80 });
    expect(prepare).not.toHaveBeenCalled();
  });

  it("limits an auxiliary owner's long-row highlighting to its token prefix", () => {
    editor.setText("x".repeat(20000));
    editor.update({ softWrapped: false, unwrappedLineLengthLimit: Infinity });
    const mode = editor.getBuffer().getLanguageMode();
    mode.asynchronousSyntax = true;
    mode.requestHighlighting = jasmine.createSpy("requestHighlighting");
    const owner = {};
    editor.requestHighlightingForScreenRows(owner, 0, 1, { maxColumns: 121 });
    const tokens = editor.tokensForScreenRow(0, { highlightingOwner: owner, maxColumns: 121 });
    expect(tokens.map(({ text }) => text).join("")).toBe("x".repeat(121));
    expect(mode.requestHighlighting).toHaveBeenCalledTimes(1);
    const [requestOwner, , , { windows, prefetch }] = mode.requestHighlighting.calls.first().args;
    expect(requestOwner).toBe(owner);
    expect(prefetch).toBeFalse();
    expect(windows.length).toBe(1);
    expect(windows[0].end.serialize()).toEqual([0, 121]);

    editor.requestHighlightingForScreenRows(owner, 0, 1, { maxColumns: 0 });
    expect(mode.requestHighlighting.calls.mostRecent().args).toEqual([owner, []]);
    editor.setText("short");
    editor.requestHighlightingForScreenRows(owner, 0, 1, { maxColumns: 121 });
    expect(mode.requestHighlighting.calls.mostRecent().args[3].prefetch).toBeTrue();
    expect(() =>
      editor.requestHighlightingForScreenRows(owner, 0, 1, { maxColumns: -1 }),
    ).toThrowError(RangeError);
  });

  it("skips short-row probes until the current snapshot can contain a long row", () => {
    const buffer = editor.getBuffer();
    editor.setText("source line\r\n".repeat(32));
    editor.update({ softWrapped: false, unwrappedLineLengthLimit: Infinity });
    const mode = buffer.getLanguageMode();
    mode.asynchronousSyntax = true;
    mode.requestHighlighting = jasmine.createSpy("prepare").and.returnValue(false);
    const layer = editor.displayLayer;
    const owner = {};
    layer.getScreenLineCount();
    const lineLength = spyOn(buffer, "lineLengthForRow").and.callThrough();

    layer.prepareHighlightingForScreenRows(0, 20, owner);
    expect(lineLength).not.toHaveBeenCalledWith(11);
    expect(mode.requestHighlighting.calls.mostRecent().args[1]).toEqual([[0, 19]]);
    expect(mode.requestHighlighting.calls.mostRecent().args[3].windows).toBeUndefined();

    buffer.insert([11, 0], "x".repeat(11000));
    layer.prepareHighlightingForScreenRows(0, 20, owner);
    expect(mode.requestHighlighting.calls.mostRecent().args[3].windows.length).toBeGreaterThan(0);

    buffer.undo();
    layer.getScreenLineCount();
    lineLength.calls.reset();
    layer.prepareHighlightingForScreenRows(0, 20, owner);
    expect(lineLength).not.toHaveBeenCalledWith(11);
    expect(mode.requestHighlighting.calls.mostRecent().args[3].windows).toBeUndefined();
  });

  it("column preparation does not query a folded interior between two long visible fragments", () => {
    editor.setText("x".repeat(20000) + "\n" + "hidden\n".repeat(1000) + "y".repeat(20000));
    editor.update({ softWrapped: false, unwrappedLineLengthLimit: Infinity });
    editor.foldBufferRange([
      [0, 100],
      [1001, 100],
    ]);
    const mode = editor.getBuffer().getLanguageMode();
    mode.asynchronousSyntax = true;
    mode.requestHighlighting = jasmine.createSpy("prepare").and.returnValue(false);
    editor.displayLayer.prepareHighlightingForScreenRows(
      0,
      1,
      {},
      {
        columnsForRow: () => ({ start: 0, end: 1000 }),
      },
    );
    const windows = mode.requestHighlighting.calls.mostRecent().args[3].windows;
    expect(windows.length).toBe(2);
    expect(windows[0].start.serialize()).toEqual([0, 0]);
    expect(windows[0].end.serialize()).toEqual([0, 100]);
    expect(windows[1].start.serialize()).toEqual([1001, 100]);
    expect(windows[1].end.row).toBe(1001);
  });
});
