const { EditorViewport } = require("lumine");

describe("EditorViewport", () => {
  let editor, element, tracker;

  beforeEach(async () => {
    editor = lumine.workspace.buildTextEditor({ autoHeight: false, softWrapped: false });
    editor.setText("row\n".repeat(300));
    element = editor.getElement();
    element.style.cssText = "width: 600px; height: 240px";
    element.setUpdatedSynchronously(true);
    jasmine.attachToDOM(element);
    await waitForFrames(() => element.isVisible());
    advanceClock(editor.getBuffer().stoppedChangingDelay + 1);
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
    expect(changes).toEqual([editor]);
    expect(ranges).toEqual([editor.getVisibleBufferRowRange({ margin: 3 })]);
    changes.length = ranges.length = 0;

    element.emitter.emit("did-change-scroll-left", 10);
    advanceClock(100);
    element.emitter.emit("did-change-scroll-geometry", { viewportHeight: 240 });
    expect(changes).toEqual([editor, editor]);
    advanceClock(149);
    expect(ranges).toEqual([]);
    advanceClock(1);
    expect(ranges).toEqual([tracker.visibleRangeForEditor(editor)]);
  });

  it("drops queued work and hidden edits until the measured view is revealed", () => {
    tracker = new EditorViewport({ layout: true });
    tracker.watchEditor(editor);
    const stale = jasmine.createSpy("stale");
    const measure = spyOn(editor, "getVisibleBufferRowRange").and.callThrough();
    tracker.onDidBecomeStale(stale);
    element.emitter.emit("did-change-scroll-top", 30);
    element.style.display = "none";
    element.getComponent().didHide();
    element.emitter.emit("did-change-scroll-top", 80);
    editor.getBuffer().insert([0, 0], "prefix");
    advanceClock(editor.getBuffer().stoppedChangingDelay + 150);
    expect(tracker.visibleRangeForEditor(editor)).toBeNull();
    expect(measure).not.toHaveBeenCalled();
    expect(stale).not.toHaveBeenCalled();

    element.style.removeProperty("display");
    element.getComponent().didShow();
    advanceClock(150);
    expect(stale).toHaveBeenCalledOnceWith({ editor, range: tracker.rangeForEditor(editor) });
  });

  it("does not deliver an initial callback from a previous watch in the same window", async () => {
    tracker = new EditorViewport({ deferInitial: true });
    const stale = jasmine.createSpy("stale");
    tracker.onDidBecomeStale(stale);
    tracker.watchEditor(editor);
    tracker.unwatchEditor(editor);
    tracker.watchEditor(editor);
    expect(stale).not.toHaveBeenCalled();
    await Promise.resolve();
    expect(stale).toHaveBeenCalledTimes(1);
  });

  it("stops a reentrant viewport notification when its consumer releases the editor", () => {
    tracker = new EditorViewport();
    const stale = jasmine.createSpy("stale");
    tracker.onDidChangeViewport(({ editor }) => tracker.unwatchEditor(editor));
    tracker.onDidBecomeStale(stale);
    tracker.watchEditor(editor);
    advanceClock(150);
    expect(stale).not.toHaveBeenCalled();
    expect(tracker.visibleRangeForEditor(editor)).toBeNull();
  });

  it("retires the view and its timer before notifying its owner of destruction", () => {
    tracker = new EditorViewport();
    const destroyed = jasmine.createSpy("destroyed").and.callFake((target) => {
      expect(tracker.visibleRangeForEditor(target)).toBeNull();
    });
    tracker.watchEditor(editor, destroyed);
    const stale = jasmine.createSpy("stale");
    tracker.onDidBecomeStale(stale);
    element.emitter.emit("did-change-scroll-top", 30);
    editor.destroy();
    advanceClock(150);
    expect(destroyed).toHaveBeenCalledOnceWith(editor);
    expect(stale).not.toHaveBeenCalled();
  });
});
