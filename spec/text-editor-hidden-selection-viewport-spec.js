const TextBuffer = require("../src/text-buffer");
const TextEditor = require("../src/text-editor");

describe("Selection changes in a hidden wrapped editor", () => {
  const readingRow = 9000;
  const selectionStart = [8499, 1];
  const selectionEnd = [8501, 2];
  const text = Array.from({ length: 12000 }, (_, row) =>
    row < 1000 ? `row-${row}:${" word".repeat(30)}` : `row-${row}`,
  ).join("\n");

  let editor, foreground, cover, pane, component;

  beforeEach(async () => {
    jasmine.useRealClock();
    jasmine.attachToDOM(lumine.workspace.getElement());
    pane = lumine.workspace.getActivePane();
    const foregroundPane = pane.splitRight({ activate: false });
    const buffer = new TextBuffer(text);
    editor = new TextEditor({ buffer, softWrapped: true, autoHeight: false, scrollPastEnd: false });
    await lumine.workspace.open(editor, { pane });
    foreground = editor.copy();
    await lumine.workspace.open(foreground, { pane: foregroundPane });
    component = editor.getElement().getComponent();
    component.element.style.height = "300px";
    component.element.style.width = "600px";
    await waitForFrames(() => {
      component.didResize();
      return component.visible && component.getScrollContainerClientHeight() > 0;
    });

    editor.setSelectedBufferRange([selectionStart, selectionEnd], {
      reversed: true,
      autoscroll: false,
    });
    const screenRow = editor.screenPositionForBufferPosition([readingRow, 0]).row;
    component.setScrollTop(component.pixelPositionAfterBlocksForRow(screenRow) + 1.25);
    component.updateSync();
    foreground.setCursorBufferPosition([5, 0], { autoscroll: false });
    foreground.setScrollTopRow(0);

    cover = await lumine.workspace.open(undefined, { pane });
    expect(cover).not.toBe(editor);
    expect(pane.getActiveItem()).toBe(cover);
    expect(foregroundPane.getActiveItem()).toBe(foreground);
    await waitForFrames(() => !component.visible);
  });

  afterEach(() => {
    cover?.destroy();
    foreground?.destroy();
    editor?.destroy();
  });

  function resetHiddenWrap() {
    const previousWrapColumn = editor.getSoftWrapColumn();
    editor.update({ softWrapMaxColumn: 40 });
    expect(editor.getSoftWrapColumn()).toBeLessThan(previousWrapColumn);
    expect(editor.displayLayer.indexedBufferRowCount).toBeLessThan(64);
  }

  async function reveal() {
    pane.activateItem(editor);
    await waitForFrames(() => component.visible);
    component.updateSync();
    const screenRow = component.getFirstVisibleRow();
    expect(editor.bufferPositionForScreenPosition([screenRow, 0])).toEqual([readingRow + 1, 0]);
    expect(
      component.getScrollTop() - component.pixelPositionAfterBlocksForRow(screenRow),
    ).toBeCloseTo(1.25, 5);
  }

  it("keeps a distant selection current without indexing the hidden wrapped prefix", async () => {
    const previousScreenPosition = editor.getCursorScreenPosition();
    resetHiddenWrap();
    foreground.insertText("prefix\n");

    const indexedAfterEdit = editor.displayLayer.indexedBufferRowCount;
    expect(indexedAfterEdit).toBeLessThan(64);
    expect(editor.getSelectedBufferRange()).toEqual([
      [8500, 1],
      [8502, 2],
    ]);
    expect(editor.getLastSelection().isReversed()).toBe(true);
    expect(editor.getCursorBufferPosition()).toEqual([8500, 1]);
    expect(editor.displayLayer.indexedBufferRowCount).toBe(indexedAfterEdit);

    const screenPosition = editor.getCursorScreenPosition();
    const screenRange = editor.getSelectedScreenRange();
    expect(screenPosition).toEqual(editor.screenPositionForBufferPosition([8500, 1]));
    expect(screenPosition).not.toEqual(previousScreenPosition);
    expect(screenRange).toEqual(
      editor.screenRangeForBufferRange([
        [8500, 1],
        [8502, 2],
      ]),
    );
    await reveal();
    expect(editor.getCursorScreenPosition()).toEqual(screenPosition);
  });

  it("publishes buffer events synchronously while a visible split retains exact screen events", async () => {
    const cursorChanged = jasmine.createSpy("hidden cursor buffer position");
    const selectionChanged = jasmine.createSpy("hidden selection buffer range");
    const visibleCursorChanged = jasmine.createSpy("visible cursor screen position");
    const visibleSelectionChanged = jasmine.createSpy("visible selection screen range");
    editor.onDidChangeCursorBufferPosition(cursorChanged);
    editor.onDidChangeSelectionBufferRange(selectionChanged);
    foreground.onDidChangeCursorPosition(visibleCursorChanged);
    foreground.onDidChangeSelectionRange(visibleSelectionChanged);
    const previousForegroundScreenPosition = foreground.getCursorScreenPosition();
    const previousForegroundScreenRange = foreground.getSelectedScreenRange();

    resetHiddenWrap();
    expect(cursorChanged).not.toHaveBeenCalled();
    expect(selectionChanged).not.toHaveBeenCalled();
    foreground.insertText("prefix\n");

    expect(cursorChanged).toHaveBeenCalledTimes(1);
    const cursorEvent = cursorChanged.calls.mostRecent().args[0];
    expect(cursorEvent.oldBufferPosition).toEqual(selectionStart);
    expect(cursorEvent.newBufferPosition).toEqual([8500, 1]);
    expect(cursorEvent.cursor).toBe(editor.getLastCursor());
    expect(cursorEvent.textChanged).toBe(true);
    expect(cursorEvent.origin).toBe("edit");

    expect(selectionChanged).toHaveBeenCalledTimes(1);
    const selectionEvent = selectionChanged.calls.mostRecent().args[0];
    expect(selectionEvent.oldBufferRange).toEqual([selectionStart, selectionEnd]);
    expect(selectionEvent.newBufferRange).toEqual([
      [8500, 1],
      [8502, 2],
    ]);
    expect(selectionEvent.selection).toBe(editor.getLastSelection());
    expect(selectionEvent.textChanged).toBe(true);
    expect(selectionEvent.origin).toBe("edit");
    expect(editor.displayLayer.indexedBufferRowCount).toBeLessThan(64);

    expect(visibleCursorChanged).toHaveBeenCalled();
    const visibleEvent = visibleCursorChanged.calls.mostRecent().args[0];
    expect(visibleEvent.oldScreenPosition).toEqual(previousForegroundScreenPosition);
    expect(visibleEvent.newScreenPosition).toEqual(foreground.getCursorScreenPosition());
    const visibleRangeEvent = visibleSelectionChanged.calls.mostRecent().args[0];
    expect(visibleRangeEvent.oldScreenRange).toEqual(previousForegroundScreenRange);
    expect(visibleRangeEvent.newScreenRange).toEqual(foreground.getSelectedScreenRange());

    await reveal();
    expect(cursorChanged).toHaveBeenCalledTimes(1);
    expect(selectionChanged).toHaveBeenCalledTimes(1);
  });

  it("uses the current hidden mapping as the baseline for a new screen observer", () => {
    resetHiddenWrap();
    foreground.insertText("prefix\n");
    expect(editor.displayLayer.indexedBufferRowCount).toBeLessThan(64);

    const cursorChanged = jasmine.createSpy("hidden cursor screen position");
    const oldPosition = editor.getCursorBufferPosition();
    const newPosition = [8500, 3];
    editor.onDidChangeCursorPosition(cursorChanged);
    expect(cursorChanged).not.toHaveBeenCalled();
    editor.setCursorBufferPosition(newPosition, { autoscroll: false });

    expect(cursorChanged).toHaveBeenCalledTimes(1);
    const event = cursorChanged.calls.mostRecent().args[0];
    expect(event.oldBufferPosition).toEqual(oldPosition);
    expect(event.newBufferPosition).toEqual(newPosition);
    expect(event.oldScreenPosition).toEqual(editor.screenPositionForBufferPosition(oldPosition));
    expect(event.newScreenPosition).toEqual(editor.screenPositionForBufferPosition(newPosition));
  });
});
