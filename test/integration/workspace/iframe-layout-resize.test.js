const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const { ipcRenderer } = require("electron");
const { isLayoutDragActive } = require("../../../src/workspace/layout/layout-drag");

describe("layout resizing with focused embedded content", () => {
  let workspace, frame, sourcePane, handle;
  const settle = async () => {
    for (let i = 0; i < 3; i++) await new Promise((resolve) => requestAnimationFrame(resolve));
  };
  const mouse = (type, x, y, held = false) =>
    ipcRenderer.invoke("lumine:window", "sendInputEvent", {
      type,
      x: Math.round(x),
      y: Math.round(y),
      button: "left",
      clickCount: 1,
      modifiers: held ? ["leftButtonDown"] : [],
    });

  beforeEach(() => {
    frame = handle = null;
    workspace = lumine.workspace;
    const root = workspace.getElement();
    // Native mouse input can only reach handles inside the test window.
    root.style.cssText =
      "position: fixed; left: 0; top: 0; width: min(800px, 100vw); height: min(500px, 100vh);";
    attachToDOM(root);
    sourcePane = workspace.getCenter().getActivePane();
  });

  async function loadFrame(opaque = false) {
    const element = document.createElement("div");
    element.style.cssText = "height: 100%; width: 100%;";
    frame = document.createElement("iframe");
    frame.style.cssText = "height: 100%; width: 100%; border: 0;";
    if (opaque) frame.setAttribute("sandbox", "allow-scripts");
    const loaded = new Promise((resolve) =>
      frame.addEventListener("load", resolve, { once: true }),
    );
    frame.srcdoc = '<input id="input" value="retained"><p>Embedded viewer</p>';
    element.appendChild(frame);
    element.focus = () => frame.focus();
    sourcePane.activateItem({ element, getTitle: () => "Embedded viewer" });
    await loaded;
    sourcePane.activate();
    if (opaque) frame.focus();
    else frame.contentDocument.getElementById("input").focus();
    await settle();
    assert.equal(document.activeElement, frame);
    if (opaque) assert.equal(frame.contentDocument, null);
  }

  afterEach(async () => {
    await mouse("mouseUp", 1, 1);
    handle?.resizeStopped(false);
    // Retire the child browsing context after returning focus to the parent
    // widget, so the next spec can acquire native focus after its teardown.
    const focusExit = document.createElement("button");
    attachToDOM(focusExit);
    focusExit.focus();
    await settle();
  });

  function expectFrameFocus(opaque) {
    assert.equal(document.activeElement, frame);
    if (!opaque) assert.equal(frame.contentDocument.activeElement.id, "input");
  }

  it("preserves text-editor focus while resizing with native input", async () => {
    sourcePane.splitRight({ activate: false });
    const editor = await workspace.open();
    editor.getElement().focus();
    await settle();
    const input = document.activeElement;
    assert.equal(editor.getElement().contains(input), true);
    handle = workspace.getElement().querySelector("lumine-pane-resize-handle");
    const rect = handle.getBoundingClientRect();
    const x = rect.left + rect.width / 2;
    const y = rect.top + rect.height / 2;
    const before = sourcePane.getFlexScale();
    await mouse("mouseMove", x, y);
    await mouse("mouseDown", x, y, true);
    await mouse("mouseMove", x + 50, y, true);
    await settle();
    assert.notEqual(sourcePane.getFlexScale(), before);
    assert.equal(document.activeElement, input);
    await mouse("mouseUp", x + 50, y);
    await settle();
    assert.equal(isLayoutDragActive(), false);
  });

  for (const opaque of [false, true]) {
    for (const horizontal of [true, false]) {
      it(`resizes a ${horizontal ? "horizontal" : "vertical"} split over a focused ${opaque ? "opaque" : "same-origin"} iframe`, async () => {
        sourcePane[horizontal ? "splitRight" : "splitDown"]({ activate: false });
        await loadFrame(opaque);
        handle = workspace.getElement().querySelector("lumine-pane-resize-handle");
        const rect = handle.getBoundingClientRect();
        const x = rect.left + rect.width / 2;
        const y = rect.top + rect.height / 2;
        const nextX = x - (horizontal ? 80 : 0);
        const nextY = y - (horizontal ? 0 : 80);
        const before = sourcePane.getFlexScale();
        await mouse("mouseMove", x, y);
        await mouse("mouseDown", x, y, true);
        await settle();
        assert.equal(isLayoutDragActive(), true);
        assert.notEqual(handle.layoutDrag, null);
        assert.equal(getComputedStyle(frame).pointerEvents, "none");
        await mouse("mouseMove", nextX, nextY, true);
        await settle();
        assert.notEqual(sourcePane.getFlexScale(), before);
        expectFrameFocus(opaque);
        await mouse("mouseUp", nextX, nextY);
        await settle();
        assert.equal(isLayoutDragActive(), false);
        assert.equal(getComputedStyle(frame).pointerEvents, "auto");
        expectFrameFocus(opaque);
      });
    }

    for (const location of ["left", "right", "bottom"]) {
      it(`resizes the ${location} dock over a focused ${opaque ? "opaque" : "same-origin"} iframe`, async () => {
        const dock = workspace
          .getPaneContainers()
          .find((container) => container.getLocation() === location);
        dock.getActivePane().addItem({
          element: document.createElement("div"),
          getTitle: () => "Dock item",
          getAllowedLocations: () => [location],
          getDefaultLocation: () => location,
        });
        dock.setState({ size: 150 });
        dock.show();
        await loadFrame(opaque);
        const grip = dock.getElement().querySelector(".lumine-dock-resize-handle");
        const rect = grip.getBoundingClientRect();
        // Hover reveals the dock toggle over the middle of the divider. Aim
        // a quarter of the way along it and stay on the painted pixel.
        const x =
          location === "bottom" ? Math.round(rect.left + rect.width / 4) : Math.ceil(rect.left);
        const y =
          location === "bottom" ? Math.ceil(rect.top) : Math.round(rect.top + rect.height / 4);
        const nextX = x + (location === "left" ? 60 : location === "right" ? -60 : 0);
        const nextY = y - (location === "bottom" ? 60 : 0);
        await mouse("mouseMove", x, y);
        await window.waitForFrames(() => grip.matches(":hover"), {
          description: "native pointer to reach the dock resize handle",
        });
        assert.equal(document.elementFromPoint(x, y), grip);
        await mouse("mouseDown", x, y, true);
        await window.waitForFrames(isLayoutDragActive, {
          description: "native dock resize to start",
        });
        assert.equal(isLayoutDragActive(), true);
        assert.equal(getComputedStyle(frame).pointerEvents, "none");
        await mouse("mouseMove", nextX, nextY, true);
        await window.waitForFrames(() => dock.state.size > 150, {
          description: "native dock resize to change its size",
        });
        assert.ok(dock.state.size > 150);
        expectFrameFocus(opaque);
        await mouse("mouseUp", nextX, nextY);
        await window.waitForFrames(() => !isLayoutDragActive(), {
          description: "native dock resize to end",
        });
        assert.equal(isLayoutDragActive(), false);
        assert.equal(getComputedStyle(frame).pointerEvents, "auto");
        expectFrameFocus(opaque);
      });
    }
  }
});
