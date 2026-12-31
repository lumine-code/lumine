"use strict";

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const TextEditorComponent = require("../../../../src/editor/view/text-editor-component");
const { useEditorComponents } = require("../../../helpers/editor-component");

describe("Scheduled editor rendering", () => {
  const { buildComponent, buildEditor } = useEditorComponents();

  function fixture(t) {
    const pane = document.createElement("div");
    pane.className = "item-views";
    globalThis.attachToDOM(pane);
    const { editor, component, element } = buildComponent({
      text: "original",
      height: 200,
      attach: false,
    });
    pane.append(element);
    assert.ok(component.visible && element.clientHeight > 0);
    const readers = [];
    const writers = [];
    const scheduler = TextEditorComponent.getScheduler();
    t.mock.method(scheduler, "readDocument", (callback) => readers.push(callback));
    t.mock.method(scheduler, "updateDocument", (callback) => writers.push(callback));
    const measure = t.mock.method(component, "measureContentDuringUpdateSync");
    const publish = t.mock.method(component, "updateSyncAfterMeasuringContent");
    const pending = component.getNextUpdatePromise();
    component.updateSync({ useScheduler: true });
    assert.equal(component.pendingScheduledUpdates, 1);
    return { editor, component, element, readers, writers, measure, publish, pending };
  }

  it("retires the first writer when an immediate measurement overtakes typing", async (t) => {
    const { editor, component, readers, writers, pending } = fixture(t);
    readers.shift()();
    writers.shift()();
    await pending;
    const scheduler = TextEditorComponent.getScheduler();
    const dispose = t.mock.fn();
    scheduler.updateDocument.mock.mockImplementation((fn) => {
      writers.push(fn);
      return { dispose };
    });
    const write = t.mock.method(component, "updateSyncBeforeMeasuringContent");
    editor.insertText("a");
    const stale = writers.shift();
    component.updateSync();
    assert.equal(dispose.mock.callCount(), 1);
    const next = component.getNextUpdatePromise();
    editor.insertText("b");
    editor.insertText("c");
    stale();
    assert.equal(write.mock.callCount(), 1);
    assert.equal(readers.length, 0);
    assert.ok(component.nextUpdatePromise === next, "latest input still owns the frame");
    assert.equal(writers.length, 1);
    writers.shift()();
    readers.shift()();
    writers.shift()();
    await next;
    assert.equal(write.mock.callCount(), 2);
    assert.equal(component.lineComponentForRow(0).element.textContent, editor.getText());
  });

  it("accepts new work after the scheduler rejects a write", async (t) => {
    const { component, readers, writers, pending } = fixture(t);
    readers.shift()();
    writers.shift()();
    await pending;
    const scheduler = TextEditorComponent.getScheduler();
    scheduler.updateDocument.mock.mockImplementationOnce(() => {
      throw new Error("Cannot enqueue");
    });
    const failed = component.getNextUpdatePromise();
    assert.throws(() => component.scheduleUpdate(), /Cannot enqueue/);
    await failed;
    component.scheduleUpdate();
    assert.equal(writers.length, 1);
    writers.shift()();
    readers.shift()();
    writers.shift()();
    assert.equal(component.pendingScheduledUpdates, 0);
  });

  it("keeps a queued height update when an embedded editor scrolls offscreen", async (t) => {
    const { editor, component, element } = buildComponent({ text: "one", autoHeight: true });
    component.updateSync();
    const before = element.offsetHeight;
    assert.ok(before > 0);
    const scheduler = TextEditorComponent.getScheduler();
    const writers = [];
    t.mock.method(scheduler, "updateDocument", (write) => writers.push(write));
    const readers = [];
    t.mock.method(scheduler, "readDocument", (read) => readers.push(read));
    const pending = component.getNextUpdatePromise();
    editor.setText("one\ntwo\nthree");
    component.didHide();
    assert.ok(component.updateScheduled, "the parent still needs the new height");
    while (writers.length) writers.shift()();
    while (readers.length) readers.shift()();
    while (writers.length) writers.shift()();
    await pending;
    assert.ok(element.offsetHeight > before);
  });

  it("publishes the caret once and only repositions a retained popup when its anchor moves", async (t) => {
    const { editor, component } = buildComponent({ text: "key", height: 200 });
    editor.moveToEndOfLine();
    const item = document.createElement("div");
    item.style.cssText = "width:80px;height:24px";
    const marker = editor.markBufferPosition([0, 0]);
    editor.decorateMarker(marker, { type: "overlay", item });
    component.updateSync();
    const overlay = component.overlayComponentsByElement.get(item);
    const left = overlay.props.pixelLeft;
    const update = t.mock.method(overlay, "update");
    const cursor = t.mock.method(component, "buildCursorsAndInputProps");
    editor.insertText("w");
    editor.insertText("o");
    component.updateSync();
    assert.equal(cursor.mock.callCount(), 1);
    assert.equal(update.mock.callCount(), 1);
    assert.equal(overlay.props.pixelLeft, left);
    assert.equal(component.lineComponentForRow(0).element.textContent, "keywo");
    assert.deepEqual(editor.getCursorBufferPosition().toArray(), [0, 5]);
    marker.setBufferRange([
      [0, 3],
      [0, 3],
    ]);
    const moved = overlay.getNextUpdatePromise();
    component.updateSync();
    await moved;
    assert.ok(overlay.props.pixelLeft > left, "placed the popup at the new column");
    assert.ok(item.parentElement === overlay.element, "the original wrapper is still mounted");
  });

  it("skips geometry reads for an evicted tab on late resize deliveries", (t) => {
    const { component, element, readers } = fixture(t);
    element.style.display = "none";
    readers.shift()();
    assert.ok(!component.visible);
    for (const name of ["offsetWidth", "offsetHeight"]) {
      t.mock.getter(element, name, () => assert.fail("measured hidden " + name));
    }
    component.didResize();
    component.didResizeGutterContainer();
    component.didEndLayoutResize();
  });

  for (const phase of ["measurement", "final write"]) {
    it(`skips ${phase} if a pane hides the editor after the first write`, async (t) => {
      const { editor, component, element, readers, writers, measure, publish, pending } =
        fixture(t);
      if (phase === "final write") readers.shift()();
      element.style.display = "none";
      // IntersectionObserver has not delivered the hidden state yet.
      if (phase === "measurement") readers.shift()();
      else writers.shift()();
      await pending;
      assert.equal(component.visible, false);
      assert.equal(component.pendingScheduledUpdates, 0);
      assert.equal(measure.mock.callCount(), phase === "measurement" ? 0 : 1);
      assert.equal(publish.mock.callCount(), 0);
      editor.setText("changed while hidden");
      element.style.display = "";
      component.didShow();
      assert.equal(component.lineComponentForRow(0).element.textContent, editor.getText());
    });

    it(`discards stale ${phase} after a same-frame return without settling a new waiter`, async (t) => {
      const { component, element, readers, writers, measure, publish, pending } = fixture(t);
      if (phase === "final write") readers.shift()();
      const stale = phase === "measurement" ? readers.shift() : writers.shift();
      element.setAttribute("data-pane-layout-inactive", "");
      assert.equal(component.visible, false);
      element.removeAttribute("data-pane-layout-inactive");
      component.didShow();
      await pending;
      const current = component.getNextUpdatePromise();
      component.updateSync({ useScheduler: true });
      measure.mock.resetCalls();
      publish.mock.resetCalls();
      stale();
      assert.equal(measure.mock.callCount(), 0);
      assert.equal(publish.mock.callCount(), 0);
      assert.equal(component.pendingScheduledUpdates, 1);
      assert.ok(component.nextUpdatePromise === current, "the current waiter must survive");
      readers.shift()();
      writers.shift()();
      await current;
      assert.equal(publish.mock.callCount(), 1);
      assert.equal(component.pendingScheduledUpdates, 0);
    });
  }

  it("retires a pass when a callback hides the editor during its first write", async (t) => {
    const { component, element, readers, measure, publish, pending } = fixture(t);
    const write = component.updateSyncBeforeMeasuringContent.bind(component);
    t.mock.method(component, "updateSyncBeforeMeasuringContent", (mode) => {
      const request = write(mode);
      element.setAttribute("data-pane-layout-inactive", "");
      return request;
    });
    component.updateSync({ useScheduler: true });
    assert.equal(component.pendingScheduledUpdates, 0);
    assert.equal(component.updateScheduled, false);
    await pending;
    for (const read of readers) read();
    assert.equal(measure.mock.callCount(), 0);
    assert.equal(publish.mock.callCount(), 0);
  });

  it("does not paint an old model after a rebind between measurement and publication", async (t) => {
    const { component, element, readers, writers, publish, pending } = fixture(t);
    readers.shift()();
    const stale = writers.shift();
    const replacement = buildEditor({ text: "replacement", height: 200 });
    element.setModel(replacement);
    await pending;
    const current = component.getNextUpdatePromise();
    stale();
    assert.equal(publish.mock.callCount(), 0);
    assert.ok(component.nextUpdatePromise === current, "the replacement owns the waiter");
    component.updateSync();
    await current;
    assert.equal(component.lineComponentForRow(0).element.textContent, replacement.getText());
  });
});
