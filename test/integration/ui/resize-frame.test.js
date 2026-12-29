const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const etch = require("@lumine-code/etch");
const Dock = require("../../../src/workspace/layout/dock");
const {
  createPaneResizeHandleElement,
} = require("../../../src/workspace/panes/pane-resize-handle-element");
const {
  isLayoutDragActive,
  onDidEndLayoutDrag,
} = require("../../../src/workspace/layout/layout-drag");

describe("frame-bound layout resizing", () => {
  let dockPointer, dividerPointer;
  let frames, nextFrameId, docks, dividers, fixtures, subscriptions;

  beforeEach((t) => {
    dockPointer = dividerPointer = undefined;
    frames = new Map();
    nextFrameId = 1;
    docks = [];
    dividers = [];
    fixtures = [];
    subscriptions = [];
    t.mock.method(window, "requestAnimationFrame", (callback) => {
      const id = nextFrameId++;
      frames.set(id, callback);
      return id;
    });
    t.mock.method(window, "cancelAnimationFrame", (id) => frames.delete(id));
  });

  afterEach(() => {
    subscriptions.forEach((subscription) => subscription.dispose());
    dividers.forEach(({ handle }) => handle.resizeStopped(false));
    docks.forEach((dock) => {
      if (!dock.destroyed) dock.destroy();
    });
    fixtures.forEach((fixture) => fixture.remove());
    // Drain Etch updates scheduled by cursor and visibility changes as well as
    // the resize callbacks, so the shared scheduler keeps no fake frame alive.
    for (let count = 0; frames.size && count < 10; count++) advanceFrame();
    window.requestAnimationFrame.mock.restore();
    window.cancelAnimationFrame.mock.restore();
    for (const callback of frames.values()) window.requestAnimationFrame(callback);
    frames.clear();
  });

  function advanceFrame() {
    const callbacks = [...frames.values()];
    frames.clear();
    callbacks.forEach((callback) => callback(performance.now()));
  }

  function observeEnd(callback) {
    subscriptions.push(onDidEndLayoutDrag(callback));
  }

  function makeDock(location = "left") {
    const fixture = document.createElement("div");
    fixture.style.cssText =
      "position: fixed; left: 20px; top: 20px; width: 600px; height: 400px; display: flex;";
    if (location === "bottom") fixture.style.flexDirection = "column";
    if (location !== "left") fixture.style.justifyContent = "flex-end";
    const dock = new Dock({
      location,
      config: lumine.config,
      applicationDelegate: lumine.applicationDelegate,
      deserializerManager: lumine.deserializers,
      notificationManager: lumine.notifications,
      viewRegistry: lumine.views,
      didActivate() {},
      didChangeActivePane() {},
      didChangeActivePaneItem() {},
      didDestroyPaneItem() {},
    });
    fixture.appendChild(dock.getElement());
    globalThis.attachToDOM(fixture);
    dock.setState({ size: 200 });
    dock.show();
    fixtures.push(fixture);
    docks.push(dock);
    return dock;
  }

  function dockSize(dock) {
    return dock.location === "bottom" ? dock.element.offsetHeight : dock.element.offsetWidth;
  }

  function moveDock(dock, size, buttons = 1) {
    const rect = dock.element.getBoundingClientRect();
    const clientX = dock.location === "right" ? rect.right - size : rect.left + size;
    const clientY = dock.location === "bottom" ? rect.bottom - size : rect.top + 10;
    dockPointer = { clientX, clientY };
    window.dispatchEvent(new MouseEvent("mousemove", { ...dockPointer, buttons, button: 0 }));
  }

  function releaseDock() {
    window.dispatchEvent(new MouseEvent("mouseup", { ...dockPointer, button: 0 }));
  }

  function makeSide() {
    const element = document.createElement("div");
    element.style.cssText = "flex: 1 1 0; min-width: 0; min-height: 0; overflow: hidden;";
    let scale = 1;
    // These are the model methods used by the handle. The setter applies the
    // same synchronous flex-grow write as PaneElement's model subscription.
    element.model = {
      destroyed: false,
      isDestroyed() {
        return this.destroyed;
      },
      getFlexScale() {
        return scale;
      },
      setFlexScale(value) {
        scale = value;
        element.style.flexGrow = value;
      },
    };
    return element;
  }

  function makeDivider(horizontal = true) {
    const axis = document.createElement("div");
    axis.className = horizontal ? "horizontal" : "vertical";
    axis.style.cssText =
      "position: fixed; left: 20px; top: 20px; width: 600px; height: 400px; display: flex;";
    if (!horizontal) axis.style.flexDirection = "column";
    const previous = makeSide();
    const next = makeSide();
    const handle = createPaneResizeHandleElement();
    handle.style.flex = "0 0 0px";
    axis.append(previous, handle, next);
    globalThis.attachToDOM(axis);
    const origin = previous.getBoundingClientRect();
    const total = horizontal
      ? previous.clientWidth + next.clientWidth
      : previous.clientHeight + next.clientHeight;
    const divider = { axis, previous, next, handle, horizontal, origin, total };
    fixtures.push(axis);
    dividers.push(divider);
    return divider;
  }

  function startDivider({ handle }, offset = 0) {
    const rect = handle.getBoundingClientRect();
    dividerPointer = { clientX: rect.left + offset, clientY: rect.top + offset };
    handle.dispatchEvent(
      new MouseEvent("mousedown", {
        button: 0,
        buttons: 1,
        clientX: rect.left + offset,
        clientY: rect.top + offset,
      }),
    );
  }

  function moveDivider({ horizontal, origin }, size, buttons = 1) {
    const clientX = origin.left + (horizontal ? size : 10);
    const clientY = origin.top + (horizontal ? 10 : size);
    dividerPointer = { clientX, clientY };
    document.dispatchEvent(new MouseEvent("mousemove", { ...dividerPointer, buttons, button: 0 }));
  }

  function releaseDivider() {
    document.dispatchEvent(new MouseEvent("mouseup", { ...dividerPointer, button: 0 }));
  }

  function previousSize({ previous, horizontal }) {
    return horizontal ? previous.clientWidth : previous.clientHeight;
  }

  describe("docks", () => {
    for (const location of ["left", "right", "bottom"]) {
      it("uses the release position before the next " + location + " dock frame", () => {
        const dock = makeDock(location);
        dock.handleResizeHandleDragStart();
        moveDock(dock, 220);
        const delta = location === "left" ? 30 : -30;
        dockPointer[location === "bottom" ? "clientY" : "clientX"] += delta;
        releaseDock();
        assert.equal(dockSize(dock), 250);
        advanceFrame();
        assert.equal(dockSize(dock), 250);
        assert.equal(isLayoutDragActive(), false);
      });

      it(`commits only the latest ${location} dock size in a pointer burst`, (t) => {
        const dock = makeDock(location);
        dock.handleResizeHandleDragStart();
        advanceFrame();
        const update = t.mock.method(etch, "updateSync");
        const resize = t.mock.method(dock, "writeAfterUpdate");
        moveDock(dock, 220);
        moveDock(dock, 240);
        moveDock(dock, 260);
        assert.equal(dockSize(dock), 200);
        assert.equal(update.mock.callCount(), 0);
        assert.equal(resize.mock.callCount(), 0);

        advanceFrame();

        assert.equal(dockSize(dock), 260);
        assert.equal(resize.mock.callCount(), 1);
        assert.equal(dock.refs.maskElement.style[dock.widthOrHeight], "260px");
        assert.equal(dock.refs.wrapperElement.style[dock.widthOrHeight], "260px");
        assert.equal(
          globalThis.callArgs(update).filter(([component]) => component === dock).length,
          0,
        );
      });

      it(`preserves the pointer's grab offset while resizing the ${location} dock`, () => {
        const dock = makeDock(location);
        const grip = dock.getElement().querySelector(".lumine-dock-resize-handle");
        const gripBounds = grip.getBoundingClientRect();
        const dockBounds = dock.getElement().getBoundingClientRect();
        const clientX = gripBounds.left + gripBounds.width / 2 + (location === "bottom" ? 0 : 1);
        const clientY = gripBounds.top + gripBounds.height / 2 + (location === "bottom" ? 1 : 0);
        const sizeAtPress = {
          left: clientX - dockBounds.left,
          right: dockBounds.right - clientX,
          bottom: dockBounds.bottom - clientY,
        }[location];
        grip.dispatchEvent(
          new MouseEvent("mousedown", { detail: 1, buttons: 1, clientX, clientY }),
        );

        moveDock(dock, sizeAtPress);
        advanceFrame();
        assert.equal(dockSize(dock), 200);

        moveDock(dock, sizeAtPress + 25);
        advanceFrame();
        assert.equal(dockSize(dock), 225);
        releaseDock();
      });
    }

    it("settles the final size before drag-end observers run, even before the frame", () => {
      const dock = makeDock();
      const observed = [];
      observeEnd(() => observed.push([dockSize(dock), isLayoutDragActive()]));
      dock.handleResizeHandleDragStart();
      advanceFrame();
      moveDock(dock, 250);
      const canceledCallbacks = [...frames.values()];

      releaseDock();

      assert.deepEqual(observed, [[250, false]]);
      canceledCallbacks.forEach((callback) => callback(performance.now()));
      advanceFrame();
      assert.equal(dockSize(dock), 250);
      assert.equal(observed.length, 1);
    });

    it("updates the dock's cursor shield without waiting for or rendering a frame", (t) => {
      const dock = makeDock();
      const render = t.mock.method(dock, "render");
      const shield = dock.getElement().querySelector(".lumine-dock-cursor-overlay");
      dock.handleResizeHandleDragStart();
      assert.notEqual(getComputedStyle(shield).display, "none");
      advanceFrame();
      releaseDock();
      assert.equal(getComputedStyle(shield).display, "none");
      advanceFrame();
      assert.equal(render.mock.callCount(), 0);
    });

    it("keeps a copied dock frame from committing the next gesture early", () => {
      const dock = makeDock();
      dock.handleResizeHandleDragStart();
      advanceFrame();
      moveDock(dock, 250);
      const retired = [...frames.values()];
      releaseDock();
      dock.handleResizeHandleDragStart();
      moveDock(dock, 275);
      moveDock(dock, 290);
      for (const callback of retired) callback(performance.now());
      assert.equal(dockSize(dock), 250);
      advanceFrame();
      assert.equal(dockSize(dock), 290);
      releaseDock();
    });

    it("abandons a queued dock resize after the element moves to another window", () => {
      const dock = makeDock();
      const parent = dock.element.parentElement;
      const frame = document.createElement("iframe");
      fixtures.push(frame);
      globalThis.attachToDOM(frame);
      dock.handleResizeHandleDragStart();
      advanceFrame();
      moveDock(dock, 260);
      try {
        frame.contentDocument.body.appendChild(dock.element);
        advanceFrame();
        assert.equal(dock.state.size, 200);
        assert.equal(isLayoutDragActive(), false);
      } finally {
        parent.appendChild(dock.element);
      }
    });

    it("flushes the last held-button position when a release was missed", () => {
      const dock = makeDock();
      dock.handleResizeHandleDragStart();
      moveDock(dock, 250);
      moveDock(dock, 280, 0);

      assert.equal(dockSize(dock), 250);
      assert.equal(isLayoutDragActive(), false);
      advanceFrame();
      assert.equal(dockSize(dock), 250);
    });

    it("balances the drag signal after repeated start and release events", (t) => {
      const dock = makeDock();
      const ended = t.mock.fn();
      observeEnd(ended);
      dock.handleResizeHandleDragStart();
      dock.handleResizeHandleDragStart();
      releaseDock();
      releaseDock();

      assert.equal(ended.mock.callCount(), 1);
      assert.equal(isLayoutDragActive(), false);
    });

    it("keeps the dock grip until the primary button is released", () => {
      const dock = makeDock();
      const ended = [];
      observeEnd(() => ended.push(dockSize(dock)));
      dock.handleResizeHandleDragStart();
      moveDock(dock, 230, 3);
      window.dispatchEvent(new MouseEvent("mouseup", { button: 2, buttons: 1 }));
      assert.equal(isLayoutDragActive(), true);
      assert.equal(dockSize(dock), 200);
      moveDock(dock, 260);
      advanceFrame();
      assert.equal(dockSize(dock), 260);
      moveDock(dock, 275);
      moveDock(dock, 310, 2);
      releaseDock();
      assert.deepEqual(ended, [275]);
    });

    for (const action of ["hidden", "detached"]) {
      it(`discards pending pointer input when the dock is ${action} and shown in one frame`, (t) => {
        const dock = makeDock();
        const parent = dock.element.parentElement;
        const ended = t.mock.fn();
        observeEnd(ended);
        dock.handleResizeHandleDragStart();
        advanceFrame();
        moveDock(dock, 250);
        const stale = [...frames.values()];
        if (action === "hidden") {
          dock.hide();
          dock.show();
        } else {
          dock.element.remove();
          parent.appendChild(dock.element);
        }
        assert.equal(isLayoutDragActive(), false);
        assert.equal(dock.state.resizing, false);
        assert.equal(dockSize(dock), 200);
        dock.handleResizeHandleDragStart();
        moveDock(dock, 240);
        stale.forEach((callback) => callback(performance.now()));
        assert.equal(dockSize(dock), 200);
        releaseDock();
        advanceFrame();
        assert.equal(dockSize(dock), 240);
        assert.equal(ended.mock.callCount(), 2);
      });
    }

    it("ends a split resize when its dock closes, even if the split stays mounted", () => {
      const dock = makeDock();
      dock.getActivePane().splitDown();
      const handle = dock.element.querySelector("lumine-pane-resize-handle");
      startDivider({ handle });
      assert.equal(isLayoutDragActive(), true);
      document.dispatchEvent(new MouseEvent("mousemove", { clientY: 130, buttons: 1 }));
      dock.hide();
      dock.show();
      assert.equal(isLayoutDragActive(), false);
      assert.equal(handle.querySelector(".lumine-pane-cursor-overlay"), null);
      advanceFrame();
      for (const pane of dock.getPanes()) assert.equal(pane.getFlexScale(), 1);
    });

    it("discards queued sizes when the dock is destroyed", (t) => {
      const dock = makeDock();
      dock.handleResizeHandleDragStart();
      advanceFrame();
      moveDock(dock, 250);
      const canceledCallbacks = [...frames.values()];
      const setState = t.mock.method(dock, "setState");

      dock.destroy();
      canceledCallbacks.forEach((callback) => callback(performance.now()));
      advanceFrame();

      assert.equal(setState.mock.callCount(), 0);
      assert.equal(dockSize(dock), 200);
      assert.equal(dock.state.resizing, false);
      assert.equal(
        dock.element
          .querySelector(".lumine-dock-cursor-overlay")
          .classList.contains("lumine-dock-cursor-overlay-visible"),
        false,
      );
      assert.equal(isLayoutDragActive(), false);
    });

    it("keeps programmatic sizing, showing and double-click fitting synchronous", () => {
      const dock = makeDock();
      dock.setState({ size: 230 });
      assert.equal(dockSize(dock), 230);
      dock.hide();
      assert.equal(dockSize(dock), 0);
      advanceFrame();
      assert.equal(dockSize(dock), 0);
      dock.show();
      assert.equal(dockSize(dock), 230);
      dock.getActivePane().addItem({
        element: document.createElement("div"),
        getDefaultLocation: () => "left",
        getPreferredWidth: () => 215,
      });
      dock.element
        .querySelector(".lumine-dock-resize-handle")
        .dispatchEvent(new MouseEvent("mousedown", { detail: 2, button: 0, buttons: 1 }));

      assert.equal(dockSize(dock), 215);
      assert.equal(isLayoutDragActive(), false);
    });

    it("ignores a preferred width that belongs to a replaced dock item", () => {
      const dock = makeDock();
      const pane = dock.getActivePane();
      const item = { element: document.createElement("div"), getDefaultLocation: () => "left" };
      pane.activateItem(item);
      item.getPreferredWidth = () => {
        pane.activateItem({
          element: document.createElement("div"),
          getDefaultLocation: () => "left",
        });
        return 270;
      };

      dock.handleResizeToFit();

      assert.equal(dockSize(dock), 200);
    });
  });

  describe("pane dividers", () => {
    for (const horizontal of [true, false]) {
      it(
        "settles the " +
          (horizontal ? "horizontal" : "vertical") +
          " split at release after a painted move",
        () => {
          const divider = makeDivider(horizontal);
          startDivider(divider);
          moveDivider(divider, 170);
          advanceFrame();
          assert.equal(previousSize(divider), 170);
          dividerPointer[horizontal ? "clientX" : "clientY"] += 30;
          releaseDivider();
          assert.equal(previousSize(divider), 200);
          advanceFrame();
          assert.equal(previousSize(divider), 200);
          assert.equal(isLayoutDragActive(), false);
        },
      );

      it(`keeps the grabbed edge of the ${horizontal ? "horizontal" : "vertical"} grip under the pointer`, () => {
        const divider = makeDivider(horizontal);
        const initial = previousSize(divider);
        startDivider(divider, -2);
        moveDivider(divider, initial - 2);
        advanceFrame();
        assert.equal(previousSize(divider), initial);
        moveDivider(divider, initial + 23);
        releaseDivider();
        assert.equal(previousSize(divider), initial + 25);
      });

      it(`commits only the latest ${horizontal ? "horizontal" : "vertical"} split in a burst`, (t) => {
        const divider = makeDivider(horizontal);
        const { previous, next, total } = divider;
        const previousScale = t.mock.method(previous.model, "setFlexScale");
        const nextScale = t.mock.method(next.model, "setFlexScale");
        startDivider(divider);
        moveDivider(divider, total * 0.3);
        moveDivider(divider, total * 0.5);
        moveDivider(divider, total * 0.65);
        assert.equal(previousScale.mock.callCount(), 0);
        assert.equal(nextScale.mock.callCount(), 0);
        assert.equal(previousSize(divider), total / 2);

        advanceFrame();

        assert.equal(previousSize(divider), total * 0.65);
        assert.equal(previousScale.mock.callCount(), 1);
        assert.equal(nextScale.mock.callCount(), 1);
        assert.ok(
          Math.abs(previous.model.getFlexScale() + next.model.getFlexScale() - 2) < 0.5 * 10 ** -8,
        );
      });
    }

    it("exposes the final split to drag-end observers before its scheduled frame", () => {
      const divider = makeDivider();
      const observed = [];
      observeEnd(() => observed.push([previousSize(divider), isLayoutDragActive()]));
      startDivider(divider);
      moveDivider(divider, 390);
      const canceledCallbacks = [...frames.values()];

      releaseDivider();

      assert.deepEqual(observed, [[390, false]]);
      canceledCallbacks.forEach((callback) => callback(performance.now()));
      advanceFrame();
      assert.equal(previousSize(divider), 390);
      assert.equal(observed.length, 1);
    });

    it("keeps a copied divider frame from consuming a new gesture's last position", () => {
      const divider = makeDivider();
      startDivider(divider);
      moveDivider(divider, 390);
      const retired = [...frames.values()];
      releaseDivider();
      startDivider(divider);
      moveDivider(divider, 360);
      moveDivider(divider, 345);
      for (const callback of retired) callback(performance.now());
      assert.equal(previousSize(divider), 390);
      releaseDivider();
      assert.equal(previousSize(divider), 345);
      assert.equal(isLayoutDragActive(), false);
    });

    it("flushes the last held-button position after a missed release", () => {
      const divider = makeDivider();
      startDivider(divider);
      moveDivider(divider, 390);
      moveDivider(divider, 420, 0);

      assert.equal(previousSize(divider), 390);
      assert.equal(isLayoutDragActive(), false);
      advanceFrame();
      assert.equal(previousSize(divider), 390);
    });

    it("keeps the divider until the primary button is released", () => {
      const divider = makeDivider();
      const ended = [];
      observeEnd(() => ended.push(previousSize(divider)));
      startDivider(divider);
      moveDivider(divider, 360, 3);
      document.dispatchEvent(new MouseEvent("mouseup", { button: 2, buttons: 1 }));
      assert.equal(isLayoutDragActive(), true);
      assert.equal(previousSize(divider), 300);
      moveDivider(divider, 390);
      advanceFrame();
      assert.equal(previousSize(divider), 390);
      moveDivider(divider, 360);
      moveDivider(divider, 420, 2);
      releaseDivider();
      assert.deepEqual(ended, [360]);
    });

    for (const action of ["drag", "double-click"]) {
      it(`abandons the second ${action} flex write if the first listener replaces that pane`, (t) => {
        const divider = makeDivider();
        const replacement = makeSide();
        const oldScale = t.mock.method(divider.next.model, "setFlexScale");
        const newScale = t.mock.method(replacement.model, "setFlexScale");
        t.mock.method(divider.previous.model, "setFlexScale", () => {
          divider.next.replaceWith(replacement);
        });
        if (action === "drag") {
          startDivider(divider);
          moveDivider(divider, 390);
          advanceFrame();
        } else {
          divider.handle.dispatchEvent(new MouseEvent("dblclick", { button: 0 }));
        }
        assert.equal(oldScale.mock.callCount(), 0);
        assert.equal(newScale.mock.callCount(), 0);
        assert.equal(isLayoutDragActive(), false);
      });
    }

    it("does not publish the same split again when only moving along its seam", (t) => {
      const divider = makeDivider();
      const previous = t.mock.method(divider.previous.model, "setFlexScale");
      const next = t.mock.method(divider.next.model, "setFlexScale");
      startDivider(divider);
      moveDivider(divider, 360);
      advanceFrame();
      moveDivider(divider, 360);
      releaseDivider();
      assert.equal(previous.mock.callCount(), 1);
      assert.equal(next.mock.callCount(), 1);
    });

    it("balances the drag signal after repeated start and release events", (t) => {
      const divider = makeDivider();
      const ended = t.mock.fn();
      observeEnd(ended);
      startDivider(divider);
      startDivider(divider);
      releaseDivider();
      releaseDivider();

      assert.equal(ended.mock.callCount(), 1);
      assert.equal(isLayoutDragActive(), false);
      assert.equal(divider.handle.querySelector(".lumine-pane-cursor-overlay"), null);
    });

    for (const reparent of [false, true]) {
      it(`discards queued splits when the handle is ${reparent ? "reparented" : "disconnected"}`, (t) => {
        const divider = makeDivider();
        const previousScale = t.mock.method(divider.previous.model, "setFlexScale");
        const nextScale = t.mock.method(divider.next.model, "setFlexScale");
        startDivider(divider);
        moveDivider(divider, 390);
        const canceledCallbacks = [...frames.values()];

        if (reparent) {
          const destination = makeDivider(false);
          destination.handle.replaceWith(divider.handle);
          assert.ok(!divider.handle.classList.contains("horizontal"));
          assert.ok(divider.handle.classList.contains("vertical"));
        } else {
          divider.axis.remove();
        }
        canceledCallbacks.forEach((callback) => callback(performance.now()));
        advanceFrame();

        assert.equal(previousScale.mock.callCount(), 0);
        assert.equal(nextScale.mock.callCount(), 0);
        assert.equal(isLayoutDragActive(), false);
        assert.equal(divider.handle.querySelector(".lumine-pane-cursor-overlay"), null);
      });
    }

    it("does not apply a pending split to a replaced neighbor", (t) => {
      const divider = makeDivider();
      const replacement = makeSide();
      const previousScale = t.mock.method(divider.previous.model, "setFlexScale");
      const replacementScale = t.mock.method(replacement.model, "setFlexScale");
      startDivider(divider);
      moveDivider(divider, 390);
      divider.next.replaceWith(replacement);

      advanceFrame();

      assert.equal(previousScale.mock.callCount(), 0);
      assert.equal(replacementScale.mock.callCount(), 0);
      assert.equal(isLayoutDragActive(), false);
    });

    it("does not resize a pane whose model was destroyed before the frame", (t) => {
      const divider = makeDivider();
      const previousScale = t.mock.method(divider.previous.model, "setFlexScale");
      const nextScale = t.mock.method(divider.next.model, "setFlexScale");
      startDivider(divider);
      moveDivider(divider, 390);
      divider.next.model.destroyed = true;

      advanceFrame();

      assert.equal(previousScale.mock.callCount(), 0);
      assert.equal(nextScale.mock.callCount(), 0);
      assert.equal(isLayoutDragActive(), false);
    });

    it("keeps finite pane scales when either axis becomes hidden before the frame", () => {
      for (const horizontal of [true, false]) {
        const divider = makeDivider(horizontal);
        startDivider(divider);
        moveDivider(divider, divider.total * 0.65);
        divider.axis.style.display = "none";

        advanceFrame();

        assert.equal(divider.previous.model.getFlexScale(), 1);
        assert.equal(divider.next.model.getFlexScale(), 1);
        assert.equal(isLayoutDragActive(), false);
      }
    });
  });

  it("settles pending dock and divider positions when the window loses focus", async (t) => {
    t.mock.method(document, "hasFocus", () => false);
    const dock = makeDock();
    dock.handleResizeHandleDragStart();
    moveDock(dock, 250);
    window.dispatchEvent(new FocusEvent("blur"));
    await Promise.resolve();
    assert.equal(dockSize(dock), 250);
    assert.equal(isLayoutDragActive(), false);

    const divider = makeDivider();
    startDivider(divider);
    moveDivider(divider, 390);
    window.dispatchEvent(new FocusEvent("blur"));
    await Promise.resolve();
    assert.equal(previousSize(divider), 390);
    assert.equal(isLayoutDragActive(), false);
    advanceFrame();
    assert.equal(dockSize(dock), 250);
    assert.equal(previousSize(divider), 390);
  });

  it("keeps dock and divider gestures alive during in-window frame focus transitions", async (t) => {
    t.mock.method(document, "hasFocus", () => true);
    const dock = makeDock();
    dock.handleResizeHandleDragStart();
    moveDock(dock, 250);
    window.dispatchEvent(new FocusEvent("blur"));
    await Promise.resolve();
    assert.equal(isLayoutDragActive(), true);
    advanceFrame();
    assert.equal(dockSize(dock), 250);
    releaseDock();

    const divider = makeDivider();
    startDivider(divider);
    moveDivider(divider, 390);
    window.dispatchEvent(new FocusEvent("blur"));
    await Promise.resolve();
    assert.equal(isLayoutDragActive(), true);
    advanceFrame();
    assert.equal(previousSize(divider), 390);
    releaseDivider();
  });

  it("waits for a transient focus handoff to settle and ignores a retired gesture's blur", async (t) => {
    let focused = false;
    t.mock.method(document, "hasFocus", () => focused);
    const divider = makeDivider();
    startDivider(divider);
    window.dispatchEvent(new FocusEvent("blur"));
    focused = true;
    await Promise.resolve();
    assert.equal(isLayoutDragActive(), true);
    focused = false;
    window.dispatchEvent(new FocusEvent("blur"));
    releaseDivider();
    startDivider(divider);
    await Promise.resolve();
    assert.equal(isLayoutDragActive(), true);
    releaseDivider();
  });

  it("cancels resize-handle default focus changes and ignores non-primary presses", () => {
    const divider = makeDivider();
    const press = new MouseEvent("mousedown", { button: 0, buttons: 1, cancelable: true });
    divider.handle.dispatchEvent(press);
    assert.equal(press.defaultPrevented, true);
    releaseDivider();
    const dock = makeDock();
    const grip = dock.getElement().querySelector(".lumine-dock-resize-handle");
    const dockPress = new MouseEvent("mousedown", { button: 0, buttons: 1, cancelable: true });
    grip.dispatchEvent(dockPress);
    assert.equal(dockPress.defaultPrevented, true);
    releaseDock();
    const otherPress = () => new MouseEvent("mousedown", { button: 2, buttons: 2 });
    divider.handle.dispatchEvent(otherPress());
    grip.dispatchEvent(otherPress());
    assert.equal(isLayoutDragActive(), false);
  });
});
