const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const PaneContainer = require("../../../src/workspace/panes/pane-container");
const TextEditor = require("../../../src/editor/text-editor");
const TextBuffer = require("../../../src/buffer/text-buffer");
const { roundToPhysicalPixelBoundary } = require("../../../src/editor/view/component-helpers");
const { conditionPromise, timeoutPromise } = require("../../../spec/helpers/async-spec-helpers");

describe("text editor rendering after a split pane closes", () => {
  let container;

  beforeEach(() => {
    container = new PaneContainer({
      location: "center",
      config: lumine.config,
      applicationDelegate: lumine.applicationDelegate,
      notificationManager: lumine.notifications,
      deserializerManager: lumine.deserializers,
      viewRegistry: lumine.views,
    });
    const element = container.getElement();
    element.style.width = "800px";
    element.style.height = "360px";
    globalThis.attachToDOM(element);
  });

  afterEach(() => {
    container.destroy();
  });

  for (const smoothScrolling of [false, true]) {
    it(`renders a ${smoothScrolling ? "smooth" : "direct"} wheel scroll when a visible editor still has stale hidden state`, (t) => {
      const editor = buildEditor(false);
      editor.update({ smoothScrolling });
      container.getActivePane().addItem(editor);
      const element = editor.getElement();
      const component = element.component;
      editor.setCursorBufferPosition([80, 12]);
      element.setScrollTop(78 * component.getLineHeight());
      expectPaintedViewport(editor);

      // Advance smooth scrolling explicitly so this also runs in an occluded
      // test window whose requestAnimationFrame callbacks are paused.
      component.scrollAnimator.raf = () => null;
      component.scrollAnimator.caf = () => {};

      // An asynchronous visibility sample can lag behind the live layout. A
      // wheel event received by the actual editor must not scroll its model
      // while leaving the visible text and gutter frozen at the previous rows.
      component.didHide();
      const didScroll = t.mock.fn();
      const subscription = element.onDidChangeScrollTop(didScroll);
      element.dispatchEvent(new WheelEvent("wheel", { deltaY: 2000, cancelable: true }));
      for (let frame = 0; frame < 100 && component.scrollAnimator.isAnimating(); frame++) {
        component.scrollAnimator.advance(1000);
      }
      subscription.dispose();
      assert.equal(component.scrollAnimator.isAnimating(), false);
      assert.notEqual(didScroll.mock.callCount(), 0);
      assert.equal(
        component.renderedScrollTop,
        roundToPhysicalPixelBoundary(component.getScrollTop()),
      );
      expectPaintedViewport(editor);

      element.style.display = "none";
      component.didHide();
      element.dispatchEvent(new WheelEvent("wheel", { deltaY: 100, cancelable: true }));
      assert.equal(component.visible, false);

      element.remove();
      element.style.display = "";
      element.dispatchEvent(new WheelEvent("wheel", { deltaY: 100, cancelable: true }));
      assert.equal(component.attached, false);
      assert.equal(component.visible, false);
    });
  }

  it("ignores a queued visibility entry from the observer disconnected during pane collapse", async (t) => {
    const NativeIntersectionObserver = window.IntersectionObserver;
    const callbacks = new WeakMap();
    t.mock.method(window, "IntersectionObserver", function (callback, options) {
      const observer = new NativeIntersectionObserver(callback, options);
      callbacks.set(observer, callback);
      return observer;
    });

    const survivingPane = container.getActivePane();
    const editor = buildEditor(true);
    survivingPane.addItem(editor);
    const closingPane = survivingPane.splitRight();
    closingPane.addItem(buildEditor(false));
    await waitForEditorLayout(editor);

    const element = editor.getElement();
    const component = element.component;
    editor.setCursorBufferPosition([80, 12]);
    element.setScrollTop(
      component.pixelPositionBeforeBlocksForRow(editor.getCursorScreenPosition().row) -
        2 * component.getLineHeight(),
    );
    const disconnectedObserver = component.intersectionObserver;
    const deliverQueuedEntry = callbacks.get(disconnectedObserver);
    closingPane.activate();
    closingPane.destroy();
    assert.notEqual(component.intersectionObserver, disconnectedObserver);
    expectPaintedViewport(editor);

    // disconnect() removes observation targets but does not clear queued
    // entries. A queued zero-intersection entry can arrive after the
    // replacement observer has shown the editor.
    deliverQueuedEntry(
      [{ target: element, intersectionRect: { width: 0, height: 0 }, isIntersecting: false }],
      disconnectedObserver,
    );

    const didScroll = t.mock.fn();
    const subscription = element.onDidChangeScrollTop(didScroll);
    element.setScrollTop(element.getScrollTop() + 40 * component.getLineHeight());
    subscription.dispose();
    assert.notEqual(didScroll.mock.callCount(), 0);
    assert.equal(
      component.renderedScrollTop,
      roundToPhysicalPixelBoundary(component.getScrollTop()),
    );
    expectPaintedViewport(editor);

    // The replacement observer still owns real hide/reveal transitions.
    const activeObserver = component.intersectionObserver;
    const deliverActiveEntry = callbacks.get(activeObserver);
    element.style.display = "none";
    deliverActiveEntry(
      [{ target: element, intersectionRect: { width: 0, height: 0 }, isIntersecting: false }],
      activeObserver,
    );
    assert.equal(component.visible, false);
    element.style.display = "";
    deliverActiveEntry(
      [
        {
          target: element,
          intersectionRect: element.getBoundingClientRect(),
          isIntersecting: true,
        },
      ],
      activeObserver,
    );
    expectPaintedViewport(editor);
  });

  for (const [splitMethod, orientation] of [
    ["splitRight", "horizontal"],
    ["splitDown", "vertical"],
  ]) {
    for (const survivorIndex of [0, 1]) {
      for (const softWrapped of [false, true]) {
        it(`keeps the ${survivorIndex === 0 ? "first" : "second"} editor painted after a ${orientation} split closes${softWrapped ? " with soft wrap" : ""}`, async () => {
          const firstPane = container.getActivePane();
          const firstEditor = buildEditor(softWrapped);
          firstPane.addItem(firstEditor);
          const secondPane = firstPane[splitMethod]();
          const secondEditor = buildEditor(softWrapped);
          secondPane.addItem(secondEditor);
          await waitForEditorLayout(firstEditor, secondEditor);

          const panes = [firstPane, secondPane];
          const editors = [firstEditor, secondEditor];
          const survivingPane = panes[survivorIndex];
          const editor = editors[survivorIndex];
          const element = editor.getElement();
          const component = element.component;

          survivingPane.activate();
          editor.setCursorBufferPosition([80, 12]);
          element.setScrollTop(
            component.pixelPositionBeforeBlocksForRow(editor.getCursorScreenPosition().row) -
              2 * component.getLineHeight(),
          );
          assert.ok(element.getScrollTop() > 0);
          expectPaintedViewport(editor);

          const closingPane = panes[1 - survivorIndex];
          closingPane.activate();
          closingPane.destroy();

          assert.deepEqual(container.getPanes(), [survivingPane]);
          assert.equal(container.getRoot(), survivingPane);
          expectPaintedViewport(editor);

          // Include observer delivery and browser focus scrolling after the
          // synchronous detach/reparent/attach sequence has completed.
          await timeoutPromise(50);
          expectPaintedViewport(editor);

          element.setScrollTop(element.getScrollTop() + 8 * component.getLineHeight());
          expectPaintedViewport(editor);
        });
      }
    }
  }
});

function buildEditor(softWrapped) {
  const buffer = new TextBuffer({
    text: Array.from(
      { length: 240 },
      (_, row) => `line ${row + 1}: ${"rendered text ".repeat(12)}`,
    ).join("\n"),
  });
  const editor = new TextEditor({
    buffer,
    autoHeight: false,
    autoWidth: false,
    softWrapped,
    showLineNumbers: true,
  });
  editor.getElement().component.updatedSynchronously = true;
  return editor;
}

async function waitForEditorLayout(...editors) {
  // The initial split needs browser resize delivery before the test starts
  // scrolling. A fixed delay can expire before that delivery on a busy runner.
  await conditionPromise(
    () =>
      editors.every((editor) => {
        const component = editor.getElement().component;
        const client = component.refs.clientContainer;
        return (
          component.visible &&
          client.offsetWidth > 0 &&
          client.offsetHeight > 0 &&
          component.getClientContainerWidth() === client.offsetWidth &&
          component.getClientContainerHeight() === client.offsetHeight
        );
      }),
    "initial split editor measurements",
  );
}

function expectPaintedViewport(editor) {
  const element = editor.getElement();
  const component = element.component;
  const viewport = component.refs.clientContainer.getBoundingClientRect();
  assert.equal(element.isConnected, true);
  assert.equal(component.attached, true);
  assert.equal(component.visible, true);
  assert.equal(component.getClientContainerWidth(), component.refs.clientContainer.offsetWidth);
  assert.equal(component.getClientContainerHeight(), component.refs.clientContainer.offsetHeight);
  assert.ok(viewport.width > 0);
  assert.ok(viewport.height > 0);
  assert.ok(element.getScrollTop() > 0);

  const screenRow = Math.min(component.getFirstVisibleRow() + 1, editor.getLastScreenRow());
  const line = element.querySelector(`.line[data-screen-row="${screenRow}"]`);
  const lineNumber = element.querySelector(`.line-number[data-screen-row="${screenRow}"]`);
  assert.notEqual(line, null);
  assert.notEqual(lineNumber, null);
  if (line && lineNumber) {
    assert.equal(line.textContent, editor.lineTextForScreenRow(screenRow));
    for (const node of [line, lineNumber]) {
      const rect = node.getBoundingClientRect();
      assert.ok(rect.height > 0);
      assert.ok(rect.bottom > viewport.top);
      assert.ok(rect.top < viewport.bottom);
    }
  }
}
