const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const TextEditorComponent = require("../../src/text-editor-component");

describe("Editor drag frame ownership", () => {
  let owner, component, frames, didDrag, didStopDragging;
  beforeEach((t) => {
    owner = new EventTarget();
    frames = [];
    owner.requestAnimationFrame = (callback) => frames.push(callback) - 1;
    owner.cancelAnimationFrame = t.mock.fn();
    component = Object.create(TextEditorComponent.prototype);
    component.element = { ownerDocument: { defaultView: owner } };
    component.props = { model: { isDestroyed: () => false } };
    component.visible = true;
    component.isVisible = () => true;
    didDrag = t.mock.fn();
    didStopDragging = t.mock.fn();
    component.handleMouseDragUntilMouseUp({ didDrag, didStopDragging });
  });
  afterEach(() => {
    return component.stopDragging?.();
  });

  for (const event of ["mouseup", "blur"]) {
    it(`releases the editor's mouse handlers and queued frame on ${event}`, () => {
      owner.dispatchEvent(new Event("mousemove"));
      owner.dispatchEvent(new Event("mousemove"));
      assert.equal(frames.length, 1);
      owner.dispatchEvent(new Event(event));
      assert.equal(component.stopDragging, null);
      assert.deepEqual(
        owner.cancelAnimationFrame.mock.calls.map((call) => call.arguments),
        [[0]],
      );
      frames[0]();
      owner.dispatchEvent(new Event("mousemove"));
      assert.equal(didDrag.mock.callCount(), 0);
      assert.equal(didStopDragging.mock.callCount(), 1);
      assert.equal(frames.length, 1);
    });
  }

  it("keeps a superseded drag from changing the current selection", (t) => {
    owner.dispatchEvent(new Event("mousemove"));
    const next = t.mock.fn();
    component.handleMouseDragUntilMouseUp({ didDrag: next, didStopDragging });
    owner.dispatchEvent(new Event("mousemove"));
    frames[0]();
    frames[1]();
    assert.equal(didDrag.mock.callCount(), 0);
    assert.equal(next.mock.callCount(), 1);
    assert.equal(didStopDragging.mock.callCount(), 1);
    owner.dispatchEvent(new Event("mouseup"));
    assert.equal(didStopDragging.mock.callCount(), 2);
  });
});
