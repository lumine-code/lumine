const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const TextBuffer = require("../../../../src/buffer/text-buffer");
const TextEditor = require("../../../../src/editor/text-editor");

describe("Selection changes in a hidden wrapped editor", () => {
  const readingRow = 9000;
  const selectionStart = [8499, 1];
  const selectionEnd = [8501, 2];
  const text = Array.from({ length: 12000 }, (_, row) =>
    row < 1000 ? `row-${row}:${" word".repeat(30)}` : `row-${row}`,
  ).join("\n");

  let editor, foreground, cover, pane, component;

  beforeEach(async () => {
    // The test host has auto height. Size the clipping ancestor as well as
    // the editor so both panes really intersect the viewport on first paint.
    const workspace = lumine.workspace.getElement();
    workspace.style.cssText =
      "position: fixed; top: 0; left: 0; width: min(1200px, 100vw); height: 340px";
    globalThis.attachToDOM(workspace);
    pane = lumine.workspace.getActivePane();
    const foregroundPane = pane.splitRight({ activate: false });
    const buffer = new TextBuffer(text);
    editor = new TextEditor({ buffer, softWrapped: true, autoHeight: false, scrollPastEnd: false });
    const element = editor.getElement();
    element.style.height = "300px";
    element.style.width = "600px";
    await lumine.workspace.open(editor, { pane });
    foreground = editor.copy();
    await lumine.workspace.open(foreground, { pane: foregroundPane });
    component = element.getComponent();
    await waitForFrames(
      () =>
        component.visible &&
        component.getScrollContainerClientHeight() > 0 &&
        component.getScrollContainerClientWidth() > 0 &&
        foreground.getElement().isVisible(),
      { description: "both wrapped splits to be visible with a measured editor viewport" },
    );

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
    assert.notEqual(cover, editor);
    assert.equal(pane.getActiveItem(), cover);
    assert.equal(foregroundPane.getActiveItem(), foreground);
    await waitForFrames(() => !component.visible, {
      description: "the cover tab to hide the original wrapped editor",
    });
  });

  afterEach(() => {
    cover?.destroy();
    foreground?.destroy();
    editor?.destroy();
  });

  function resetHiddenWrap() {
    const previousWrapColumn = editor.getSoftWrapColumn();
    editor.update({ softWrapMaxColumn: 40 });
    assert.ok(editor.getSoftWrapColumn() < previousWrapColumn);
    assert.ok(editor.displayLayer.indexedBufferRowCount < 64);
  }

  async function reveal() {
    pane.activateItem(editor);
    await waitForFrames(() => component.visible, {
      description: "the original wrapped editor to become visible after reactivation",
    });
    component.updateSync();
    const screenRow = component.getFirstVisibleRow();
    assert.deepEqual(editor.bufferPositionForScreenPosition([screenRow, 0]).serialize(), [
      readingRow + 1,
      0,
    ]);
    assert.ok(
      Math.abs(
        component.getScrollTop() - component.pixelPositionAfterBlocksForRow(screenRow) - 1.25,
      ) <
        0.5 * 10 ** -5,
    );
  }

  it("keeps a distant selection current without indexing the hidden wrapped prefix", async () => {
    const previousScreenPosition = editor.getCursorScreenPosition();
    resetHiddenWrap();
    foreground.insertText("prefix\n");

    const indexedAfterEdit = editor.displayLayer.indexedBufferRowCount;
    assert.ok(indexedAfterEdit < 64);
    assert.deepEqual(editor.getSelectedBufferRange().serialize(), [
      [8500, 1],
      [8502, 2],
    ]);
    assert.equal(editor.getLastSelection().isReversed(), true);
    assert.deepEqual(editor.getCursorBufferPosition().serialize(), [8500, 1]);
    assert.equal(editor.displayLayer.indexedBufferRowCount, indexedAfterEdit);

    const screenPosition = editor.getCursorScreenPosition();
    const screenRange = editor.getSelectedScreenRange();
    assert.deepEqual(screenPosition, editor.screenPositionForBufferPosition([8500, 1]));
    assert.notDeepEqual(screenPosition, previousScreenPosition);
    assert.deepEqual(
      screenRange,
      editor.screenRangeForBufferRange([
        [8500, 1],
        [8502, 2],
      ]),
    );
    await reveal();
    assert.deepEqual(editor.getCursorScreenPosition(), screenPosition);
  });

  it("publishes buffer events synchronously while a visible split retains exact screen events", async (t) => {
    const cursorChanged = t.mock.fn();
    const selectionChanged = t.mock.fn();
    const visibleCursorChanged = t.mock.fn();
    const visibleSelectionChanged = t.mock.fn();
    editor.onDidChangeCursorBufferPosition(cursorChanged);
    editor.onDidChangeSelectionBufferRange(selectionChanged);
    foreground.onDidChangeCursorPosition(visibleCursorChanged);
    foreground.onDidChangeSelectionRange(visibleSelectionChanged);
    const previousForegroundScreenPosition = foreground.getCursorScreenPosition();
    const previousForegroundScreenRange = foreground.getSelectedScreenRange();

    resetHiddenWrap();
    assert.equal(cursorChanged.mock.callCount(), 0);
    assert.equal(selectionChanged.mock.callCount(), 0);
    foreground.insertText("prefix\n");

    assert.equal(cursorChanged.mock.callCount(), 1);
    const cursorEvent = cursorChanged.mock.calls.at(-1).arguments[0];
    assert.deepEqual(cursorEvent.oldBufferPosition.serialize(), selectionStart);
    assert.deepEqual(cursorEvent.newBufferPosition.serialize(), [8500, 1]);
    assert.equal(cursorEvent.cursor, editor.getLastCursor());
    assert.equal(cursorEvent.textChanged, true);
    assert.equal(cursorEvent.origin, "edit");

    assert.equal(selectionChanged.mock.callCount(), 1);
    const selectionEvent = selectionChanged.mock.calls.at(-1).arguments[0];
    assert.deepEqual(selectionEvent.oldBufferRange.serialize(), [selectionStart, selectionEnd]);
    assert.deepEqual(selectionEvent.newBufferRange.serialize(), [
      [8500, 1],
      [8502, 2],
    ]);
    assert.equal(selectionEvent.selection, editor.getLastSelection());
    assert.equal(selectionEvent.textChanged, true);
    assert.equal(selectionEvent.origin, "edit");
    assert.ok(editor.displayLayer.indexedBufferRowCount < 64);

    assert.notEqual(visibleCursorChanged.mock.callCount(), 0);
    const visibleEvent = visibleCursorChanged.mock.calls.at(-1).arguments[0];
    assert.deepEqual(visibleEvent.oldScreenPosition, previousForegroundScreenPosition);
    assert.deepEqual(visibleEvent.newScreenPosition, foreground.getCursorScreenPosition());
    const visibleRangeEvent = visibleSelectionChanged.mock.calls.at(-1).arguments[0];
    assert.deepEqual(visibleRangeEvent.oldScreenRange, previousForegroundScreenRange);
    assert.deepEqual(visibleRangeEvent.newScreenRange, foreground.getSelectedScreenRange());

    await reveal();
    assert.equal(cursorChanged.mock.callCount(), 1);
    assert.equal(selectionChanged.mock.callCount(), 1);
  });

  it("uses the current hidden mapping as the baseline for a new screen observer", (t) => {
    resetHiddenWrap();
    foreground.insertText("prefix\n");
    assert.ok(editor.displayLayer.indexedBufferRowCount < 64);

    const cursorChanged = t.mock.fn();
    const oldPosition = editor.getCursorBufferPosition();
    const newPosition = [8500, 3];
    editor.onDidChangeCursorPosition(cursorChanged);
    assert.equal(cursorChanged.mock.callCount(), 0);
    editor.setCursorBufferPosition(newPosition, { autoscroll: false });

    assert.equal(cursorChanged.mock.callCount(), 1);
    const event = cursorChanged.mock.calls.at(-1).arguments[0];
    assert.deepEqual(event.oldBufferPosition, oldPosition);
    assert.deepEqual(event.newBufferPosition.serialize(), newPosition);
    assert.deepEqual(event.oldScreenPosition, editor.screenPositionForBufferPosition(oldPosition));
    assert.deepEqual(event.newScreenPosition, editor.screenPositionForBufferPosition(newPosition));
  });
});
