const ContextViewManager = require("../src/context-view-manager");
const { showMenuPopup } = require("../src/menu-view");
const SelectBoxView = require("../src/select-box-view");

describe("Context view ownership", () => {
  let manager, owner, trigger, other, selectBox;
  beforeEach(() => {
    manager = new ContextViewManager({ document, window });
    owner = document.createElement("section");
    trigger = document.createElement("button");
    other = document.createElement("button");
    owner.append(trigger);
    document.body.append(owner, other);
  });
  afterEach(() => {
    selectBox?.destroy();
    manager.destroy();
    owner.remove();
    other.remove();
  });

  it("retires a popup closed during its own render before observing or focusing it", () => {
    const dispose = jasmine.createSpy("dispose");
    const focus = jasmine.createSpy("focus");
    const handle = manager.show({
      render(_surface, handle) {
        handle.close();
        return dispose;
      },
      focus,
    });
    expect(handle.closed).toBeTrue();
    expect(manager.activeHandle).toBeNull();
    expect(dispose).toHaveBeenCalledTimes(1);
    expect(focus).not.toHaveBeenCalled();
  });

  it("removes the mounted surface when rendering throws and accepts a later popup", () => {
    const failure = new Error("Renderer failed");
    const changes = jasmine.createSpy("active changes");
    manager.onDidChangeActive(changes);
    let failed;
    expect(() =>
      manager.show({
        render(_surface, handle) {
          failed = handle;
          expect(handle.element.isConnected).toBeTrue();
          throw failure;
        },
      }),
    ).toThrow(failure);
    expect(failed.closed).toBeTrue();
    expect(failed.element.isConnected).toBeFalse();
    expect(manager.activeHandle).toBeNull();
    expect(changes).not.toHaveBeenCalled();
    const next = manager.show({ render() {} });
    expect(manager.activeHandle).toBe(next);
  });

  it("publishes only the child popup opened from its parent's render", () => {
    const changes = jasmine.createSpy("active changes");
    const dispose = jasmine.createSpy("dispose parent");
    const focus = jasmine.createSpy("focus parent");
    manager.onDidChangeActive(changes);
    let child;
    const parent = manager.show({
      ownerElement: trigger,
      render(surface) {
        const button = document.createElement("button");
        surface.append(button);
        child = manager.show({ ownerElement: button, render() {} });
        return dispose;
      },
      focus,
    });
    expect(parent.closed).toBeTrue();
    expect(parent.element.isConnected).toBeFalse();
    expect(dispose).toHaveBeenCalledTimes(1);
    expect(focus).not.toHaveBeenCalled();
    expect(changes).toHaveBeenCalledOnceWith(child);
    expect(manager.activeHandle).toBe(child);
    expect(manager.getOwnedSurfaces(owner)).toEqual([child.element]);
  });

  for (const phase of ["dispose", "onHide"]) {
    it(`keeps the newest popup when the previous ${phase} opens another one`, () => {
      let replacement;
      const reopen = () => {
        replacement = manager.show({ render() {} });
      };
      const previous = manager.show({
        render: () => (phase === "dispose" ? reopen : undefined),
        onHide: phase === "onHide" ? reopen : undefined,
      });
      const render = jasmine.createSpy("superseded render");
      const superseded = manager.show({ render });

      expect(render).not.toHaveBeenCalled();
      expect(previous.element.isConnected).toBeFalse();
      expect(superseded.closed).toBeTrue();
      expect(superseded.element.isConnected).toBeFalse();
      expect(manager.activeHandle).toBe(replacement);
      expect(replacement.element.isConnected).toBeTrue();
    });
  }

  it("finishes cleanup after a failing disposer and leaves a new popup focused", () => {
    trigger.focus();
    const failure = new Error("Disposer failed");
    const closed = jasmine.createSpy("closed");
    let replacement;
    const previous = manager.show({
      render(surface) {
        surface.tabIndex = -1;
        return () => {
          replacement = manager.show({
            render(next) {
              next.tabIndex = -1;
            },
            focus: (next) => next.focus(),
          });
          throw failure;
        };
      },
      focus: (surface) => surface.focus(),
    });
    previous.onDidClose(closed);
    expect(() => manager.hide()).toThrow(failure);
    expect(previous.element.isConnected).toBeFalse();
    expect(closed).toHaveBeenCalledTimes(1);
    expect(manager.activeHandle).toBe(replacement);
    expect(document.activeElement).toBe(replacement.surface);
  });

  it("keeps the focus chosen by the renderer while the popup closes", () => {
    trigger.focus();
    const handle = manager.show({
      render(surface) {
        surface.tabIndex = -1;
        return () => other.focus();
      },
      focus: (surface) => surface.focus(),
    });
    expect(document.activeElement).toBe(handle.surface);
    handle.close();
    expect(document.activeElement).toBe(other);
  });

  it("does not restore focus to a trigger adopted by another document", () => {
    trigger.focus();
    const handle = manager.show({
      render(surface) {
        surface.tabIndex = -1;
      },
      focus: (surface) => surface.focus(),
    });
    const adopted = document.implementation.createHTMLDocument();
    adopted.body.append(trigger);
    expect(trigger.isConnected).toBeTrue();
    const restore = spyOn(trigger, "focus");
    handle.close();
    expect(restore).not.toHaveBeenCalled();
  });

  it("coalesces layout events in the owner window and discards a closed popup's frame", () => {
    manager.destroy();
    const ownerWindow = Object.assign(new window.EventTarget(), {
      innerWidth: 800,
      innerHeight: 600,
      requestAnimationFrame: jasmine.createSpy("request").and.returnValue(7),
      cancelAnimationFrame: jasmine.createSpy("cancel"),
    });
    manager = new ContextViewManager({ document, window: ownerWindow });
    const onLayout = jasmine.createSpy("layout");
    const handle = manager.show({ render() {}, onLayout });
    ownerWindow.dispatchEvent(new Event("resize"));
    ownerWindow.dispatchEvent(new Event("scroll"));
    expect(onLayout).toHaveBeenCalledTimes(1);
    expect(ownerWindow.requestAnimationFrame).toHaveBeenCalledTimes(1);
    ownerWindow.requestAnimationFrame.calls.first().args[0](10);
    expect(onLayout).toHaveBeenCalledTimes(2);

    ownerWindow.dispatchEvent(new Event("scroll"));
    const late = ownerWindow.requestAnimationFrame.calls.mostRecent().args[0];
    handle.close();
    expect(ownerWindow.cancelAnimationFrame).toHaveBeenCalledOnceWith(7);
    late(20);
    expect(onLayout).toHaveBeenCalledTimes(2);
  });

  it("publishes explicit ownership before focusing and retires only its own portal", () => {
    const changes = jasmine.createSpy("active changes");
    manager.onDidChangeActive(changes);
    const handle = manager.show({
      ownerElement: trigger,
      render: (surface) => {
        surface.tabIndex = -1;
      },
      focus: (surface) => {
        expect(manager.containsOwnedElement(owner, surface)).toBe(true);
        expect(changes).toHaveBeenCalledTimes(1);
        surface.focus();
      },
    });
    expect(manager.getOwnedSurfaces(owner)).toEqual([handle.element]);
    expect(manager.hideOwnedBy(other)).toBe(false);
    expect(handle.closed).toBe(false);
    expect(manager.hideOwnedBy(owner, { restoreFocus: false })).toBe(true);
    expect(changes).toHaveBeenCalledTimes(2);
  });

  it("does not infer ownership from saved focus and keeps explicit ownership through child replacement", () => {
    trigger.focus();
    const unrelated = manager.show({ render() {}, anchor: other });
    expect(manager.getOwnedSurfaces(owner)).toEqual([]);
    manager.hideOwnedBy(owner);
    expect(unrelated.closed).toBe(false);
    const parent = manager.show({ ownerElement: trigger, render() {} });
    const childTrigger = document.createElement("button");
    parent.surface.append(childTrigger);
    const child = manager.show({ ownerElement: childTrigger, render() {} });
    expect(parent.closed).toBe(true);
    expect(manager.containsOwnedElement(owner, child.surface)).toBe(true);
  });

  it("forwards an actual menu trigger instead of its previously focused editor", () => {
    trigger.focus();
    const popup = showMenuPopup(manager, {
      target: other,
      focusTarget: trigger,
      anchor: other,
      template: [{ label: "Action", command: "test:action" }],
    });
    expect(manager.getOwnedSurfaces(owner)).toEqual([]);
    expect(manager.containsOwnedElement(other, popup.element)).toBe(true);
    const eventPopup = showMenuPopup(manager, {
      target: trigger,
      focusTarget: trigger,
      anchor: { target: other, clientX: 1, clientY: 1 },
      template: [{ label: "Action", command: "test:action" }],
    });
    expect(manager.getOwnedSurfaces(owner)).toEqual([]);
    expect(manager.containsOwnedElement(other, eventPopup.element)).toBe(true);
  });

  it("opens select options with their adopted document's manager and explicit trigger", async () => {
    const ensure = jasmine.createSpy("document manager").and.returnValue(manager);
    selectBox = new SelectBoxView(
      { ensureContextViewManager: ensure },
      {
        items: ["alpha", "beta"],
        document,
      },
    );
    owner.append(selectBox.element);
    await selectBox.open();
    expect(ensure).toHaveBeenCalledOnceWith(selectBox.element.ownerDocument);
    expect(selectBox.listElement.ownerDocument).toBe(document);
    expect(manager.containsOwnedElement(owner, selectBox.listElement)).toBe(true);
    selectBox.listElement.dispatchEvent(
      new KeyboardEvent("keydown", {
        key: "Escape",
        bubbles: true,
        cancelable: true,
      }),
    );
    expect(selectBox.popup).toBeNull();
    expect(document.activeElement).toBe(selectBox.element);
  });

  it("creates adopted select options in the detached document", async () => {
    jasmine.useRealClock();
    const extra = await lumine.workspace.openEditorWindow({ show: false });
    const remote = lumine.menu.ensureContextViewManager(extra.getDocument());
    try {
      selectBox = new SelectBoxView(lumine.menu, { items: ["alpha", "beta"] });
      extra.getDocument().body.append(selectBox.element);
      await selectBox.open();
      expect(selectBox.listElement.ownerDocument).toBe(extra.getDocument());
      expect(remote.containsOwnedElement(selectBox.element, selectBox.listElement)).toBe(true);
      expect(manager.getOwnedSurfaces(selectBox.element)).toEqual([]);
    } finally {
      selectBox.destroy();
      await lumine.workspace.closeEditorWindow(extra);
    }
  });
});
