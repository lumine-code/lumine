const TextEditorComponent = require("../src/text-editor-component");

describe("Editor drag frame ownership", () => {
  let owner, component, frames, didDrag, didStopDragging;
  beforeEach(() => {
    owner = new EventTarget();
    frames = [];
    owner.requestAnimationFrame = (callback) => frames.push(callback) - 1;
    owner.cancelAnimationFrame = jasmine.createSpy("cancel");
    component = Object.create(TextEditorComponent.prototype);
    component.element = { ownerDocument: { defaultView: owner } };
    component.props = { model: { isDestroyed: () => false } };
    component.visible = true;
    component.isVisible = () => true;
    didDrag = jasmine.createSpy("drag");
    didStopDragging = jasmine.createSpy("stop");
    component.handleMouseDragUntilMouseUp({ didDrag, didStopDragging });
  });
  afterEach(() => component.stopDragging?.());

  for (const event of ["mouseup", "blur"]) {
    it(`releases the editor's mouse handlers and queued frame on ${event}`, () => {
      owner.dispatchEvent(new Event("mousemove"));
      owner.dispatchEvent(new Event("mousemove"));
      expect(frames.length).toBe(1);
      owner.dispatchEvent(new Event(event));
      expect(component.stopDragging).toBeNull();
      expect(owner.cancelAnimationFrame).toHaveBeenCalledOnceWith(0);
      frames[0]();
      owner.dispatchEvent(new Event("mousemove"));
      expect(didDrag).not.toHaveBeenCalled();
      expect(didStopDragging).toHaveBeenCalledTimes(1);
      expect(frames.length).toBe(1);
    });
  }

  it("keeps a superseded drag from changing the current selection", () => {
    owner.dispatchEvent(new Event("mousemove"));
    const next = jasmine.createSpy("next");
    component.handleMouseDragUntilMouseUp({ didDrag: next, didStopDragging });
    owner.dispatchEvent(new Event("mousemove"));
    frames[0]();
    frames[1]();
    expect(didDrag).not.toHaveBeenCalled();
    expect(next).toHaveBeenCalledTimes(1);
    expect(didStopDragging).toHaveBeenCalledTimes(1);
    owner.dispatchEvent(new Event("mouseup"));
    expect(didStopDragging).toHaveBeenCalledTimes(2);
  });
});
