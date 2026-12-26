const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const { isDeepStrictEqual } = require("node:util");
const { copyableElement } = require("../../spec/helpers/pane-item-fixtures");
const { flushMicrotasks } = require("../../spec/helpers/async-spec-helpers");

describe("tab drops at the workspace-facing edge of a dock", () => {
  let root, rootStyle, manager, scope, provider, dock, pane, item, dataTransfer;

  beforeEach(() => {
    root = lumine.workspace.getElement();
    rootStyle = root.style.cssText;
    root.style.cssText = "position: fixed; top: 0; left: 0; width: 800px; height: 500px;";
    globalThis.attachToDOM(root);
    // The interactive reporter covers the workspace and would intercept hit testing.
    const style = document.createElement("style");
    style.textContent = `
      .spec-reporter-container { visibility: hidden; }
      .lumine-dock-toggle-button-inner { transition: none !important; }
    `;
    globalThis.attachToDOM(style);
    manager = lumine.workspaceDrops;
    scope = lumine.paneItemTransfers.createScope();
    provider = manager.addProvider({
      propose: ({ offer }) => offer.kind === "pane-item" && { effect: "move" },
      prepareDrop: ({ descriptor, pane }) => scope.prepareDrop(descriptor, pane),
      perform: (context, prepared) => scope.performDrop(context, prepared),
    });
  });

  afterEach(() => {
    manager.clearActiveClaim();
    provider.dispose();
    scope.dispose();
    root.dragEnded();
    root.style.cssText = rootStyle;
  });

  function startDrag(location = "left", size = 120, onlyItem = false) {
    dock = lumine.workspace.getPaneContainers().find((entry) => entry.getLocation() === location);
    pane = dock.getActivePane();
    if (!onlyItem) pane.addItem(copyableElement("div", [location]));
    item = copyableElement("div", [location]);
    pane.activateItem(item);
    dock.setState({ visible: true, size });
    dataTransfer = new DataTransfer();
    manager.write(dataTransfer, scope.createTransfer(pane, item));
    // Include the window capture listener that clears the dragged item before drop.
    const tab = document.createElement("div");
    tab.setAttribute("is", "tabs-tab");
    tab.item = item;
    root.handleDragStart({ target: tab });
    return dock.getElement().getBoundingClientRect();
  }

  function drag(type, clientX, clientY) {
    const target = document.elementFromPoint(clientX, clientY);
    const event = new DragEvent(type, {
      bubbles: true,
      cancelable: true,
      dataTransfer,
      clientX,
      clientY,
    });
    target.dispatchEvent(event);
    if (type !== "dragend") assert.equal(event.defaultPrevented, true);
    return target;
  }

  async function drop(x, y) {
    drag("drop", x, y);
    await flushMicrotasks();
    assert.equal(manager.activeClaim, null);
    assert.equal(manager.overlay.matches(":popover-open"), false);
    return lumine.workspace.paneForItem(item);
  }

  function expectBounds(actual, expected) {
    // Allow for the one-pixel divider between the dock and the editor.
    for (const [field, value] of Object.entries(expected)) {
      assert.ok(Math.abs(actual[field] - value) <= 1, field);
    }
  }

  for (const location of ["left", "right", "bottom"]) {
    it(`previews a new pane outside the ${location} dock and accepts the drop on its grip`, async () => {
      const before = startDrag(location);
      const grip = dock.getElement().querySelector(".lumine-dock-resize-handle");
      const rect = grip.getBoundingClientRect();
      const x = Math.floor(rect.left + rect.width / 4);
      const y = Math.floor(rect.top + rect.height / 4);
      assert.equal(drag("dragover", x, y), grip);
      const preview = manager.overlay.getBoundingClientRect();
      const adjacent = {
        left: { left: before.right, top: before.top },
        right: { right: before.left, top: before.top },
        bottom: { left: before.left, bottom: before.top },
      };
      expectBounds(preview, { ...adjacent[location], width: before.width, height: before.height });
      assert.deepEqual(dock.getPanes(), [pane]);
      assert.equal(dock.state.size, 120);

      const destination = await drop(x, y);
      assert.notEqual(destination, pane);
      assert.equal(destination.getActiveItem(), item);
      expectBounds(destination.getElement().getBoundingClientRect(), {
        left: preview.left,
        top: preview.top,
        width: preview.width,
        height: preview.height,
      });
      expectBounds(pane.getElement().getBoundingClientRect(), {
        width: before.width,
        height: before.height,
      });

      await lumine.commands.dispatch(destination.getElement(), "dock:close-pane-and-shrink");
      assert.deepEqual(dock.getPanes(), [pane]);
      expectBounds(dock.getElement().getBoundingClientRect(), {
        width: before.width,
        height: before.height,
      });
    });
  }

  it("keeps the preview open across the divider, toggle and icon until drop", async (t) => {
    const before = startDrag();
    dock.setHovered(true);
    await new Promise((resolve) => lumine.views.readDocument(resolve));
    const x = before.right;
    const y = before.top + before.height / 2;
    const toggle = dock.refs.toggleButton.element;
    let previous = drag("dragover", x - 8, y);
    const hide = t.mock.method(manager.overlay, "hidePopover");
    // Chromium enters the next DOM node before leaving the previous one.
    for (const [clientX, clientY] of [
      [x, y - 32],
      [x, y - 15],
      [x + 10, y],
      [x, y - 15],
      [x, y],
    ]) {
      const next = drag("dragenter", clientX, clientY);
      if (next !== previous) {
        previous.dispatchEvent(
          new DragEvent("dragleave", {
            bubbles: true,
            dataTransfer,
            clientX,
            clientY,
            relatedTarget: next,
          }),
        );
      }
      assert.equal(manager.overlay.matches(":popover-open"), true);
      previous = drag("dragover", clientX, clientY);
    }
    assert.equal(toggle.contains(previous), true);
    assert.equal(hide.mock.callCount(), 0);
    expectBounds(manager.overlay.getBoundingClientRect(), { left: before.right });
    assert.notEqual(await drop(x, y), pane);
    assert.ok(dock.getElement().offsetWidth > before.width);
  });

  it("clears the preview when the drag leaves the divider for the document body", () => {
    const before = startDrag();
    const grip = drag("dragover", before.right - 1, before.top + before.height / 4);
    assert.equal(grip.classList.contains("lumine-dock-resize-handle"), true);
    assert.equal(manager.overlay.matches(":popover-open"), true);
    grip.dispatchEvent(
      new DragEvent("dragleave", { bubbles: true, dataTransfer, relatedTarget: document.body }),
    );
    assert.equal(manager.overlay.matches(":popover-open"), false);
    assert.equal(manager.activeClaim, null);
  });

  for (const [location, edge, opposite] of [
    ["left", "right", "left"],
    ["right", "left", "right"],
    ["bottom", "top", "bottom"],
  ]) {
    it(`animates across the 20px edge of the ${location} dock without moving the divider`, () => {
      root.style.setProperty("--lumine-reveal-transition", "120ms ease-out");
      startDrag(location);
      const content = pane.getElement().querySelector(":scope > .item-views");
      const rect = content.getBoundingClientRect();
      const hover = (inset) => {
        if (location === "bottom") {
          drag("dragover", rect.left + rect.width / 2, rect.top + inset);
        } else {
          const x = location === "left" ? rect.right - inset : rect.left + inset;
          drag("dragover", x, rect.top + rect.height / 2);
        }
      };
      hover(21);
      const inside = manager.overlay.getBoundingClientRect();
      assert.equal(inside[edge], rect[edge]);
      for (const inset of [20, 21]) {
        hover(inset);
        const motion = manager.overlay
          .getAnimations()
          .find((a) => a.transitionProperty === "transform");
        assert.notEqual(motion, undefined);
        motion.pause();
        motion.currentTime = 60;
        const midway = manager.overlay.getBoundingClientRect();
        assert.ok(Math.min(midway[edge], midway[opposite]) < rect[edge]);
        assert.ok(Math.max(midway[edge], midway[opposite]) > rect[edge]);
        motion.finish();
        const preview = manager.overlay.getBoundingClientRect();
        if (inset === 20) assert.equal(preview[opposite], rect[edge]);
        else assert.equal(preview[edge], rect[edge]);
        assert.equal(content.getBoundingClientRect()[edge], rect[edge]);
      }
    });
  }

  it("expands the dock when dropped before the preview reaches the edge", async () => {
    root.style.setProperty("--lumine-reveal-transition", "120ms ease-out");
    const before = startDrag();
    const { right } = pane.getElement().getBoundingClientRect();
    drag("dragover", right - 24, 100);
    assert.equal(manager.overlay.getBoundingClientRect().right, right);
    drag("dragover", right - 8, 100);
    assert.ok(manager.overlay.getBoundingClientRect().left < right);
    const destination = await drop(right - 8, 100);
    assert.deepEqual(dock.getPanes(), [pane, destination]);
    expectBounds(destination.getElement().getBoundingClientRect(), { left: before.right });
    assert.ok(dock.getElement().offsetWidth > before.width);
  });

  it("keeps a single tab in its own pane even at the edge", async () => {
    const before = startDrag("left", 160, true);
    drag("dragover", before.right - 8, 100);
    assert.ok(manager.overlay.getBoundingClientRect().right <= before.right);
    assert.equal(await drop(before.right - 8, 100), pane);
    assert.deepEqual(dock.getPanes(), [pane]);
    assert.equal(dock.state.size, before.width);
  });

  it("keeps the bottom tab bar available for insertion and expands just below it", async () => {
    const before = startDrag("bottom");
    const bar = document.createElement("div");
    bar.style.height = "30px";
    pane.getElement().prepend(bar);
    const target = manager.addTarget(bar, { surface: "tab-bar", getPane: () => pane });
    try {
      const x = before.left + before.width / 2;
      const barRect = bar.getBoundingClientRect();
      assert.equal(drag("dragover", x, barRect.top + 8), bar);
      assert.equal(manager.activeClaim.context.surface, "tab-bar");
      assert.equal(manager.overlay.matches(":popover-open"), false);

      drag("dragover", x, barRect.bottom + 8);
      expectBounds(manager.overlay.getBoundingClientRect(), {
        bottom: before.top,
        height: before.height,
      });
      const destination = await drop(x, barRect.bottom + 8);
      assert.deepEqual(dock.getPanes(), [destination, pane]);
      expectBounds(destination.getElement().getBoundingClientRect(), {
        bottom: before.top,
        height: before.height,
      });
    } finally {
      target.dispose();
      bar.remove();
    }
  });

  it("preserves stacked rows and adds a full-height column beside them", async () => {
    const before = startDrag();
    const below = pane.splitDown({ items: [copyableElement("div", ["left"])], activate: false });
    const x = before.right - 8;
    const y = before.top + before.height / 4;
    drag("dragover", x, y);
    assert.equal(manager.overlay.getBoundingClientRect().height, before.height);
    const destination = await drop(x, y);
    assert.equal(destination.getElement().getBoundingClientRect().height, before.height);
    assert.equal(pane.getParent(), below.getParent());
    assert.deepEqual(pane.getParent().getParent().getChildren(), [pane.getParent(), destination]);
  });

  it("matches the edge column and preserves unequal existing widths", async () => {
    const before = startDrag("left", 260);
    const edge = pane.splitRight({ items: [copyableElement("div", ["left"])], activate: false });
    pane.setFlexScale(1.2);
    edge.setFlexScale(0.8);
    const firstWidth = pane.getElement().getBoundingClientRect().width;
    const edgeWidth = edge.getElement().getBoundingClientRect().width;
    drag("dragover", before.right - 8, 100);
    expectBounds(manager.overlay.getBoundingClientRect(), { width: edgeWidth });
    const destination = await drop(before.right - 8, 100);
    assert.deepEqual(dock.getPanes(), [pane, edge, destination]);
    expectBounds(pane.getElement().getBoundingClientRect(), { width: firstWidth });
    expectBounds(edge.getElement().getBoundingClientRect(), { width: edgeWidth });
    expectBounds(destination.getElement().getBoundingClientRect(), { width: edgeWidth });
  });

  for (const [size, inset] of [
    [140, 24],
    [350, 8],
  ]) {
    it(`keeps the ordinary split ${inset}px inside a ${size}px dock`, async () => {
      const before = startDrag("left", size);
      const x = before.right - inset;
      const y = before.top + before.height / 4;
      drag("dragover", x, y);
      expectBounds(manager.overlay.getBoundingClientRect(), {
        width: size / 2,
        right: before.right,
      });
      const destination = await drop(x, y);
      assert.equal(dock.state.size, size);
      assert.notEqual(destination, pane);
      expectBounds(destination.getElement().getBoundingClientRect(), { width: size / 2 });
    });
  }

  for (const [size, percentage] of [
    [260, 50],
    [140, 33],
  ]) {
    it(`caps the preview and resulting dock at ${percentage}% of the workspace width`, async () => {
      if (percentage === 33) {
        const right = lumine.workspace.getRightDock();
        right.getActivePane().activateItem(copyableElement("div", ["right"]));
        right.setState({ visible: true, size: 140 });
      }
      const before = startDrag("left", size);
      const limit = (root.getBoundingClientRect().width * percentage) / 100;
      const x = before.right - 8;
      const y = before.top + before.height / 4;
      drag("dragover", x, y);
      const preview = manager.overlay.getBoundingClientRect();
      expectBounds(preview, { left: before.right, width: limit - size });
      const destination = await drop(x, y);
      expectBounds(destination.getElement().getBoundingClientRect(), { width: preview.width });
      expectBounds(pane.getElement().getBoundingClientRect(), { width: before.width });
      expectBounds(dock.getElement().getBoundingClientRect(), { width: limit });
    });
  }

  it("cancels the edge preview without changing the layout", () => {
    const before = startDrag();
    drag("dragover", before.right - 8, 100);
    assert.ok(manager.overlay.getBoundingClientRect().left >= before.right - 1);
    drag("dragend", before.right - 8, 100);
    assert.equal(manager.overlay.matches(":popover-open"), false);
    assert.deepEqual(dock.getPanes(), [pane]);
    assert.equal(dock.state.size, before.width);
  });

  it("does not grow the dock when moving the only tab of another column", async () => {
    const before = startDrag("left", 280, true);
    pane.splitRight({ items: [copyableElement("div", ["left"])], activate: false });
    drag("dragover", before.right - 8, 100);
    assert.ok(manager.overlay.getBoundingClientRect().right <= before.right);
    const destination = await drop(before.right - 8, 100);
    assert.equal(dock.getPanes().length, 2);
    assert.notEqual(destination, pane);
    assert.equal(dock.state.size, before.width);
  });

  it("removes a failed split without growing the dock", async (t) => {
    const before = startDrag();
    const failure = new Error("transfer failed");
    t.mock.method(console, "error", () => {});
    t.mock.method(scope, "performDrop", (context) => {
      assert.notEqual(context.resolvePane(), pane);
      throw failure;
    });
    drag("dragover", before.right - 8, 100);
    assert.equal(await drop(before.right - 8, 100), pane);
    assert.ok(
      console.error.mock.calls.some((call) => isDeepStrictEqual(call.arguments, [failure])),
    );
    assert.deepEqual(dock.getPanes(), [pane]);
    assert.equal(dock.state.size, before.width);
  });
});
