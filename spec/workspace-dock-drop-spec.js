const { copyableElement } = require("./helpers/pane-item-fixtures");
const { flushMicrotasks } = require("./helpers/async-spec-helpers");

describe("tab drops at the workspace-facing edge of a dock", () => {
  let root, rootStyle, manager, scope, provider, dock, pane, item, dataTransfer;

  beforeEach(() => {
    root = lumine.workspace.getElement();
    rootStyle = root.style.cssText;
    root.style.cssText = "position: fixed; top: 0; left: 0; width: 800px; height: 500px;";
    jasmine.attachToDOM(root);
    // The interactive reporter covers the workspace and would intercept hit testing.
    const style = document.createElement("style");
    style.textContent = `
      .spec-reporter-container { visibility: hidden; }
      .lumine-dock-toggle-button-inner { transition: none !important; }
    `;
    jasmine.attachToDOM(style);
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
    if (type !== "dragend") expect(event.defaultPrevented).toBeTrue();
    return target;
  }

  async function drop(x, y) {
    drag("drop", x, y);
    await flushMicrotasks();
    expect(manager.activeClaim).toBeNull();
    expect(manager.overlay.matches(":popover-open")).toBeFalse();
    return lumine.workspace.paneForItem(item);
  }

  function expectBounds(actual, expected) {
    // Allow for the one-pixel divider between the dock and the editor.
    for (const [field, value] of Object.entries(expected)) {
      expect(Math.abs(actual[field] - value))
        .withContext(field)
        .toBeLessThanOrEqual(1);
    }
  }

  for (const location of ["left", "right", "bottom"]) {
    it(`previews a new pane outside the ${location} dock and accepts the drop on its grip`, async () => {
      const before = startDrag(location);
      const grip = dock.getElement().querySelector(".lumine-dock-resize-handle");
      const rect = grip.getBoundingClientRect();
      const x = Math.floor(rect.left + rect.width / 4);
      const y = Math.floor(rect.top + rect.height / 4);
      expect(drag("dragover", x, y)).toBe(grip);
      const preview = manager.overlay.getBoundingClientRect();
      const adjacent = {
        left: { left: before.right, top: before.top },
        right: { right: before.left, top: before.top },
        bottom: { left: before.left, bottom: before.top },
      };
      expectBounds(preview, { ...adjacent[location], width: before.width, height: before.height });
      expect(dock.getPanes()).toEqual([pane]);
      expect(dock.state.size).toBe(120);

      const destination = await drop(x, y);
      expect(destination).not.toBe(pane);
      expect(destination.getActiveItem()).toBe(item);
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
    });
  }

  it("keeps the preview open across the divider, toggle and icon until drop", async () => {
    const before = startDrag();
    dock.setHovered(true);
    await new Promise((resolve) => lumine.views.readDocument(resolve));
    const x = before.right;
    const y = before.top + before.height / 2;
    const toggle = dock.refs.toggleButton.element;
    let previous = drag("dragover", x - 8, y);
    const hide = spyOn(manager.overlay, "hidePopover").and.callThrough();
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
      expect(manager.overlay.matches(":popover-open")).toBeTrue();
      previous = drag("dragover", clientX, clientY);
    }
    expect(toggle.contains(previous)).toBeTrue();
    expect(hide).not.toHaveBeenCalled();
    expectBounds(manager.overlay.getBoundingClientRect(), { left: before.right });
    expect(await drop(x, y)).not.toBe(pane);
    expect(dock.getElement().offsetWidth).toBeGreaterThan(before.width);
  });

  it("clears the preview when the drag leaves the divider for the document body", () => {
    const before = startDrag();
    const grip = drag("dragover", before.right - 1, before.top + before.height / 4);
    expect(grip.classList.contains("lumine-dock-resize-handle")).toBeTrue();
    expect(manager.overlay.matches(":popover-open")).toBeTrue();
    grip.dispatchEvent(
      new DragEvent("dragleave", { bubbles: true, dataTransfer, relatedTarget: document.body }),
    );
    expect(manager.overlay.matches(":popover-open")).toBeFalse();
    expect(manager.activeClaim).toBeNull();
  });

  it("switches between previews at 16px without moving the divider", () => {
    startDrag();
    const { right } = pane.getElement().getBoundingClientRect();
    for (const inset of [17, 16, 17]) {
      drag("dragover", right - inset, 100);
      const preview = manager.overlay.getBoundingClientRect();
      if (inset === 16) expect(preview.left).toBe(right);
      else expect(preview.right).toBe(right);
      expect(pane.getElement().getBoundingClientRect().right).toBe(right);
    }
  });

  it("keeps a single tab in its own pane even at the edge", async () => {
    const before = startDrag("left", 160, true);
    drag("dragover", before.right - 8, 100);
    expect(manager.overlay.getBoundingClientRect().right).toBeLessThanOrEqual(before.right);
    expect(await drop(before.right - 8, 100)).toBe(pane);
    expect(dock.getPanes()).toEqual([pane]);
    expect(dock.state.size).toBe(before.width);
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
      expect(drag("dragover", x, barRect.top + 8)).toBe(bar);
      expect(manager.activeClaim.context.surface).toBe("tab-bar");
      expect(manager.overlay.matches(":popover-open")).toBeFalse();

      drag("dragover", x, barRect.bottom + 8);
      expectBounds(manager.overlay.getBoundingClientRect(), {
        bottom: before.top,
        height: before.height,
      });
      const destination = await drop(x, barRect.bottom + 8);
      expect(dock.getPanes()).toEqual([destination, pane]);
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
    expect(manager.overlay.getBoundingClientRect().height).toBe(before.height);
    const destination = await drop(x, y);
    expect(destination.getElement().getBoundingClientRect().height).toBe(before.height);
    expect(pane.getParent()).toBe(below.getParent());
    expect(pane.getParent().getParent().getChildren()).toEqual([pane.getParent(), destination]);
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
    expect(dock.getPanes()).toEqual([pane, edge, destination]);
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
      expect(dock.state.size).toBe(size);
      expect(destination).not.toBe(pane);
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
    expect(manager.overlay.getBoundingClientRect().left).toBeGreaterThanOrEqual(before.right - 1);
    drag("dragend", before.right - 8, 100);
    expect(manager.overlay.matches(":popover-open")).toBeFalse();
    expect(dock.getPanes()).toEqual([pane]);
    expect(dock.state.size).toBe(before.width);
  });

  it("does not grow the dock when moving the only tab of another column", async () => {
    const before = startDrag("left", 280, true);
    pane.splitRight({ items: [copyableElement("div", ["left"])], activate: false });
    drag("dragover", before.right - 8, 100);
    expect(manager.overlay.getBoundingClientRect().right).toBeLessThanOrEqual(before.right);
    const destination = await drop(before.right - 8, 100);
    expect(dock.getPanes()).toHaveLength(2);
    expect(destination).not.toBe(pane);
    expect(dock.state.size).toBe(before.width);
  });

  it("removes a failed split without growing the dock", async () => {
    const before = startDrag();
    const failure = new Error("transfer failed");
    spyOn(console, "error");
    spyOn(scope, "performDrop").and.callFake((context) => {
      expect(context.resolvePane()).not.toBe(pane);
      throw failure;
    });
    drag("dragover", before.right - 8, 100);
    expect(await drop(before.right - 8, 100)).toBe(pane);
    expect(console.error).toHaveBeenCalledWith(failure);
    expect(dock.getPanes()).toEqual([pane]);
    expect(dock.state.size).toBe(before.width);
  });
});
