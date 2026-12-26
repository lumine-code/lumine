const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const {
  beginLayoutResize,
  isLayoutResizeActive,
  onDidEndLayoutResize,
} = require("../../../src/ui/layout-resize");
const {
  beginLayoutDrag,
  isLayoutDragActive,
  onDidEndLayoutDrag,
} = require("../../../src/workspace/layout/layout-drag");

describe("continuous layout resize sessions", () => {
  let resources;

  beforeEach(() => {
    resources = [];
  });

  afterEach(() => {
    resources.reverse().forEach((resource) => resource.dispose());
  });

  function own(resource) {
    resources.push(resource);
    return resource;
  }

  it("reports the final resize through the workspace and releases the subscription", () => {
    const { workspace } = lumine;
    const drag = own(beginLayoutDrag());
    assert.equal(workspace.isLayoutResizeActive(), true);
    const states = [];
    const subscription = own(
      workspace.onDidEndLayoutResize(() => states.push(workspace.isLayoutResizeActive())),
    );
    const animation = own(workspace.beginLayoutResize());
    drag.dispose();
    assert.equal(workspace.isLayoutResizeActive(), true);
    assert.deepEqual(states, []);
    animation.dispose();
    assert.deepEqual(states, [false]);

    subscription.dispose();
    workspace.beginLayoutDrag().dispose();
    assert.deepEqual(states, [false]);
  });

  it("settles only after every overlapping resize session ends", (t) => {
    const ended = t.mock.fn();
    own(onDidEndLayoutResize(ended));
    const first = own(beginLayoutResize());
    const second = own(beginLayoutResize());
    assert.equal(isLayoutResizeActive(), true);
    first.dispose();
    first.dispose();
    assert.equal(isLayoutResizeActive(), true);
    assert.equal(ended.mock.callCount(), 0);
    second.dispose();
    assert.equal(isLayoutResizeActive(), false);
    assert.equal(ended.mock.callCount(), 1);
  });

  it("combines pointer drags with animation sessions while keeping pointer shielding separate", (t) => {
    const resized = t.mock.fn();
    const dragged = t.mock.fn();
    own(onDidEndLayoutResize(resized));
    own(onDidEndLayoutDrag(dragged));
    const animation = own(beginLayoutResize());
    assert.equal(isLayoutDragActive(), false);
    assert.equal(document.documentElement.classList.contains("lumine-layout-dragging"), false);
    const drag = own(beginLayoutDrag());
    assert.equal(isLayoutResizeActive(), true);
    assert.equal(document.documentElement.classList.contains("lumine-layout-dragging"), true);

    drag.dispose();

    assert.equal(isLayoutResizeActive(), true);
    assert.equal(isLayoutDragActive(), false);
    assert.equal(document.documentElement.classList.contains("lumine-layout-dragging"), false);
    assert.equal(dragged.mock.callCount(), 1);
    assert.equal(resized.mock.callCount(), 0);
    animation.dispose();
    assert.equal(resized.mock.callCount(), 1);
  });

  it("keeps a remaining pointer drag active after an overlapping animation ends", () => {
    const animation = own(beginLayoutResize());
    const drag = own(beginLayoutDrag());
    animation.dispose();
    assert.equal(isLayoutResizeActive(), true);
    assert.equal(isLayoutDragActive(), true);
    assert.equal(document.documentElement.classList.contains("lumine-layout-dragging"), true);
    drag.dispose();
    assert.equal(isLayoutResizeActive(), false);
  });

  itWithDocumentFocus("leaves native input and embedded-frame pointer events enabled", () => {
    const input = document.createElement("input");
    const frame = document.createElement("iframe");
    frame.style.pointerEvents = "auto";
    attachToDOM(input);
    attachToDOM(frame);
    input.focus();
    const session = own(lumine.workspace.beginLayoutResize());
    assert.equal(isLayoutResizeActive(), true);
    assert.equal(isLayoutDragActive(), false);
    assert.equal(getComputedStyle(frame).pointerEvents, "auto");
    assert.equal(document.activeElement, input);
    input.value = "Editable throughout the animation";
    session.dispose();
    assert.equal(document.activeElement, input);
    assert.equal(input.value, "Editable throughout the animation");
    assert.equal(getComputedStyle(frame).pointerEvents, "auto");
  });
});
