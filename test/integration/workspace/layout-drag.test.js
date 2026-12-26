const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const {
  beginLayoutDrag,
  isLayoutDragActive,
  onDidEndLayoutDrag,
} = require("../../../src/workspace/layout/layout-drag");

describe("layout drags", () => {
  let drags, subscription, elements;

  beforeEach(() => {
    drags = [];
    elements = [];
  });

  afterEach(() => {
    if (subscription) {
      subscription.dispose();
      subscription = null;
    }
    drags.forEach((drag) => drag.dispose());
    elements.forEach((element) => element.remove());
  });

  function begin() {
    const drag = beginLayoutDrag();
    drags.push(drag);
    return drag;
  }

  it("reports whether a drag is in progress", () => {
    assert.equal(isLayoutDragActive(), false);
    const drag = begin();
    assert.equal(isLayoutDragActive(), true);
    drag.dispose();
    assert.equal(isLayoutDragActive(), false);
  });

  it("notifies subscribers when the last drag ends", (t) => {
    const ended = t.mock.fn();
    subscription = onDidEndLayoutDrag(ended);

    const drag = begin();
    assert.equal(ended.mock.callCount(), 0);

    drag.dispose();
    assert.equal(ended.mock.callCount(), 1);
  });

  // A gesture ends down several paths — a mouseup, a mousemove that finds no
  // button held, a handle disconnected mid-drag, a dock destroyed — and more
  // than one of them can run for the same drag.
  it("ignores a repeated dispose", (t) => {
    const ended = t.mock.fn();
    subscription = onDidEndLayoutDrag(ended);

    const drag = begin();
    drag.dispose();
    drag.dispose();

    assert.equal(ended.mock.callCount(), 1);
    assert.equal(isLayoutDragActive(), false);
  });

  it("stays active until every drag has ended", (t) => {
    const ended = t.mock.fn();
    subscription = onDidEndLayoutDrag(ended);

    const divider = begin();
    const dockHandle = begin();

    divider.dispose();
    assert.equal(isLayoutDragActive(), true);
    assert.equal(ended.mock.callCount(), 0);

    dockHandle.dispose();
    assert.equal(isLayoutDragActive(), false);
    assert.equal(ended.mock.callCount(), 1);
  });

  it("is reachable from the workspace", () => {
    const drag = lumine.workspace.beginLayoutDrag();
    drags.push(drag);
    assert.equal(isLayoutDragActive(), true);
    drag.dispose();
    assert.equal(isLayoutDragActive(), false);
  });

  it("shields embedded surfaces until the last drag ends without rewriting their styles", () => {
    const frames = ["iframe", "webview", "embed", "object"].map((name) => {
      const element = document.createElement(name);
      element.style.pointerEvents = "auto";
      attachToDOM(element);
      elements.push(element);
      return element;
    });
    const first = begin();
    const second = begin();
    frames.forEach((frame) => assert.equal(getComputedStyle(frame).pointerEvents, "none"));
    first.dispose();
    frames.forEach((frame) => assert.equal(getComputedStyle(frame).pointerEvents, "none"));
    second.dispose();
    frames.forEach((frame) => {
      assert.equal(getComputedStyle(frame).pointerEvents, "auto");
      assert.equal(frame.style.pointerEvents, "auto");
    });
  });

  it("shields frames added after a drag starts", () => {
    const drag = begin();
    const frame = document.createElement("iframe");
    attachToDOM(frame);
    elements.push(frame);
    assert.equal(getComputedStyle(frame).pointerEvents, "none");
    drag.dispose();
    assert.equal(getComputedStyle(frame).pointerEvents, "auto");
  });

  it("keeps pointer shields local to each document while the global drag signal remains active", () => {
    const otherDocument = document.implementation.createHTMLDocument("Other presentation");
    const first = begin();
    const second = beginLayoutDrag(otherDocument);
    drags.push(second);
    assert.equal(document.documentElement.classList.contains("lumine-layout-dragging"), true);
    assert.equal(otherDocument.documentElement.classList.contains("lumine-layout-dragging"), true);
    first.dispose();
    assert.equal(document.documentElement.classList.contains("lumine-layout-dragging"), false);
    assert.equal(otherDocument.documentElement.classList.contains("lumine-layout-dragging"), true);
    assert.equal(isLayoutDragActive(), true);
    second.dispose();
    assert.equal(otherDocument.documentElement.classList.contains("lumine-layout-dragging"), false);
    assert.equal(isLayoutDragActive(), false);
  });
});
