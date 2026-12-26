const { describe, beforeEach, afterEach, it } = require("node:test");
const useTestClock = require("../../spec/helpers/test-clock");
const clock = useTestClock();
const assert = require("node:assert/strict");
const { EditorViewport } = require("lumine");

describe("EditorViewport", () => {
  let editor, element, tracker;

  beforeEach(async () => {
    editor = lumine.workspace.buildTextEditor({ autoHeight: false, softWrapped: false });
    editor.setText("row\n".repeat(300));
    element = editor.getElement();
    element.style.cssText = "width: 600px; height: 240px";
    element.setUpdatedSynchronously(true);
    attachToDOM(element);
    await waitForFrames(() => element.isVisible());
    clock.tick(editor.getBuffer().stoppedChangingDelay + 1);
  });

  afterEach(() => {
    tracker?.dispose();
    element.remove();
    editor.destroy();
  });

  it("reports an already visible editor once and coalesces scroll and geometry updates", () => {
    tracker = new EditorViewport({ horizontal: true, layout: true, margin: 3 });
    const changes = [];
    const ranges = [];
    tracker.onDidChangeViewport((event) => changes.push(event.editor));
    tracker.onDidBecomeStale(({ range }) => ranges.push(range));
    tracker.watchEditor(editor);
    tracker.watchEditor(editor);
    assert.deepEqual(changes, [editor]);
    assert.deepEqual(ranges, [editor.getVisibleBufferRowRange({ margin: 3 })]);
    changes.length = ranges.length = 0;

    element.emitter.emit("did-change-scroll-left", 10);
    clock.tick(100);
    element.emitter.emit("did-change-scroll-geometry", { viewportHeight: 240 });
    assert.deepEqual(changes, [editor, editor]);
    clock.tick(149);
    assert.deepEqual(ranges, []);
    clock.tick(1);
    assert.deepEqual(ranges, [tracker.visibleRangeForEditor(editor)]);
  });

  it("drops queued work and hidden edits until the measured view is revealed", (t) => {
    tracker = new EditorViewport({ layout: true });
    tracker.watchEditor(editor);
    const stale = t.mock.fn();
    const measure = t.mock.method(editor, "getVisibleBufferRowRange");
    tracker.onDidBecomeStale(stale);
    element.emitter.emit("did-change-scroll-top", 30);
    element.style.display = "none";
    element.getComponent().didHide();
    element.emitter.emit("did-change-scroll-top", 80);
    editor.getBuffer().insert([0, 0], "prefix");
    clock.tick(editor.getBuffer().stoppedChangingDelay + 150);
    assert.equal(tracker.visibleRangeForEditor(editor), null);
    assert.ok(!(measure.mock.callCount() > 0));
    assert.ok(!(stale.mock.callCount() > 0));

    element.style.removeProperty("display");
    element.getComponent().didShow();
    clock.tick(150);
    assert.deepEqual(
      stale.mock.calls.map((call) => call.arguments),
      [[{ editor, range: tracker.rangeForEditor(editor) }]],
    );
  });

  it("does not deliver an initial callback from a previous watch in the same window", async (t) => {
    tracker = new EditorViewport({ deferInitial: true });
    const stale = t.mock.fn();
    tracker.onDidBecomeStale(stale);
    tracker.watchEditor(editor);
    tracker.unwatchEditor(editor);
    tracker.watchEditor(editor);
    assert.ok(!(stale.mock.callCount() > 0));
    await Promise.resolve();
    assert.equal(stale.mock.callCount(), 1);
  });

  it("stops a reentrant viewport notification when its consumer releases the editor", (t) => {
    tracker = new EditorViewport();
    const stale = t.mock.fn();
    tracker.onDidChangeViewport(({ editor }) => tracker.unwatchEditor(editor));
    tracker.onDidBecomeStale(stale);
    tracker.watchEditor(editor);
    clock.tick(150);
    assert.ok(!(stale.mock.callCount() > 0));
    assert.equal(tracker.visibleRangeForEditor(editor), null);
  });

  it("retires the view and its timer before notifying its owner of destruction", (t) => {
    tracker = new EditorViewport();
    const destroyed = t.mock.fn((target) => {
      assert.equal(tracker.visibleRangeForEditor(target), null);
    });
    tracker.watchEditor(editor, destroyed);
    const stale = t.mock.fn();
    tracker.onDidBecomeStale(stale);
    element.emitter.emit("did-change-scroll-top", 30);
    editor.destroy();
    clock.tick(150);
    assert.deepEqual(
      destroyed.mock.calls.map((call) => call.arguments),
      [[editor]],
    );
    assert.ok(!(stale.mock.callCount() > 0));
  });
});
