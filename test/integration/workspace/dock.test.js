const { describe, it, beforeEach, afterEach } = require("node:test");
const assert = require("node:assert/strict");
const { copyableElement } = require("../../../spec/helpers/pane-item-fixtures");
const { waitForFrames } = require("../../../spec/helpers/async-spec-helpers");

// Wait for the read phase even when the dock used a synchronous Etch update.
const getNextUpdatePromise = () => new Promise((resolve) => lumine.views.readDocument(resolve));

describe("Dock", () => {
  it("offers a matching scroll background only inside opaque dock masks", () => {
    const panel = document.createElement("div");
    panel.className = "lumine-dock-mask";
    const port = document.createElement("div");
    port.style.backgroundColor = "var(--dock-scroll-background-color, transparent)";
    // The mask supplies its actual background even when a nested component
    // sets a different tool panel color for its own children.
    port.style.setProperty("--tool-panel-background-color", "red");
    panel.append(port);
    attachToDOM(panel);
    const property = "--tool-panel-background-color";
    const context = document.createElement("canvas").getContext("2d", { willReadFrequently: true });
    for (const [color, expected] of [
      ["#f3f5f7", [243, 245, 247, 255]],
      ["rgb(21 22 23)", [21, 22, 23, 255]],
      ["rgb(20 30 40 / 70%)", [0, 0, 0, 0]],
      ["transparent", [0, 0, 0, 0]],
    ]) {
      panel.style.setProperty(property, color);
      context.clearRect(0, 0, 1, 1);
      context.fillStyle = getComputedStyle(port).backgroundColor;
      context.fillRect(0, 0, 1, 1);
      assert.deepEqual([...context.getImageData(0, 0, 1, 1).data], expected, color);
    }
    panel.style.setProperty(property, "blue");
    port.remove();
    attachToDOM(port);
    assert.ok(!panel.contains(port));
    assert.equal(getComputedStyle(port).backgroundColor, "rgba(0, 0, 0, 0)");
  });

  it("reserves loading space and fades in only after 200 ms", () => {
    const status = lumine.views.createDockLoadingView({ message: "Loading…" });
    const spinner = document.createElement("span");
    spinner.className = "loading-spinner-tiny";
    for (const indicator of [status, spinner]) {
      attachToDOM(indicator);
      const animation = indicator
        .getAnimations()
        .find((a) => a.animationName === "lumine-loading-delay");
      assert.notEqual(animation, undefined);
      animation.pause();
      animation.currentTime = 199;
      const height = indicator.getBoundingClientRect().height;
      assert.ok(height > 0);
      assert.equal(getComputedStyle(indicator).opacity, "0");
      animation.currentTime = 200;
      assert.equal(getComputedStyle(indicator).opacity, "0");
      animation.currentTime = 216;
      assert.ok(Number(getComputedStyle(indicator).opacity) < 0.1);
      animation.currentTime = 270;
      const partial = Number(getComputedStyle(indicator).opacity);
      assert.ok(partial > 0 && partial < 1);
      animation.currentTime = 340;
      assert.equal(getComputedStyle(indicator).opacity, "1");
      assert.equal(indicator.getBoundingClientRect().height, height);
    }
  });

  it("does not repeat the delay when a panel has already waited", () => {
    const status = lumine.views.createDockLoadingView({ message: "Loading…" });
    status.dataset.loadingReady = "";
    attachToDOM(status);
    const animation = status
      .getAnimations()
      .find((a) => a.animationName === "lumine-loading-delay");
    animation.pause();
    assert.equal(animation.effect.getTiming().delay, 0);
    animation.currentTime = 70;
    const opacity = Number(getComputedStyle(status).opacity);
    assert.ok(opacity > 0 && opacity < 1);
    status.hidden = true;
    assert.equal(status.getBoundingClientRect().height, 0);
  });

  describe("showDockItem", () => {
    function panel(uri) {
      const item = copyableElement("div", ["left", "right"]);
      item.getURI = () => uri;
      item.getDefaultLocation = () => "left";
      return item;
    }

    it("selects and reveals a new panel immediately without activating its pane", () => {
      const workspace = lumine.workspace;
      attachToDOM(workspace.getElement());
      const centerPane = workspace.getCenter().getActivePane();
      centerPane.activate();
      const item = panel("dock-spec://immediate");
      const dock = workspace.getLeftDock();

      assert.equal(workspace.showDockItem(item), item);
      assert.equal(dock.isContentVisible(), true);
      assert.equal(dock.getActivePaneItem(), item);
      assert.equal(item.isConnected, true);
      assert.equal(workspace.getActivePane(), centerPane);

      workspace.showDockItem(item, { focus: true });
      assert.equal(workspace.getActivePane(), dock.getActivePane());
    });

    it("reveals the existing split and keeps the remembered dock after the item is removed", () => {
      const workspace = lumine.workspace;
      const item = panel("dock-spec://placement");
      workspace.showDockItem(item, { location: "right", split: "down" });
      const dock = workspace.getRightDock();
      const pane = workspace.paneForItem(item);
      assert.equal(dock.getPanes().length, 2);

      workspace.toggleDockItem(item);
      assert.equal(dock.isVisible(), false);
      assert.equal(workspace.showDockItem(panel(item.getURI())), item);
      assert.equal(workspace.paneForItem(item), pane);

      pane.removeItem(item);
      const { dockItemLocations } = workspace.serialize();
      assert.ok(
        dockItemLocations.some(
          ([name, location]) => name === item.getURI() && location === "right",
        ),
      );
      workspace.beginInitialDockRestore({ dockItemLocations });
      workspace.endInitialDockRestore();

      const replacement = panel(item.getURI());
      assert.equal(workspace.showDockItem(replacement), replacement);
      assert.equal(workspace.paneContainerForItem(replacement), dock);
    });

    it("forgets dock placement on full reset until the window snapshot is restored", async () => {
      const uri = "dock-spec://reset-placement";
      lumine.workspace.showDockItem(panel(uri), { location: "right" });
      const { dockItemLocations } = lumine.workspace.serialize();
      assert.ok(dockItemLocations.some(([name, location]) => name === uri && location === "right"));
      await lumine.reset();
      const workspace = lumine.workspace;
      assert.equal(workspace.getPaneItemForURI(uri), undefined);
      const current = workspace.showDockItem(panel(uri));
      assert.equal(workspace.paneContainerForItem(current), workspace.getLeftDock());
      workspace.paneForItem(current).removeItem(current);
      workspace.beginInitialDockRestore({ dockItemLocations });
      workspace.endInitialDockRestore();
      const restored = workspace.showDockItem(panel(uri));
      assert.equal(workspace.paneContainerForItem(restored), workspace.getRightDock());
    });

    it("leaves focus with the editor if a reveal observer selects another item", () => {
      const workspace = lumine.workspace;
      attachToDOM(workspace.getElement());
      const centerPane = workspace.getCenter().getActivePane();
      centerPane.activate();
      const dock = workspace.getLeftDock();
      const dockPane = dock.getActivePane();
      const other = panel("dock-spec://observer-selection");
      dockPane.addItem(other);
      dock.onDidChangeVisible((visible) => {
        if (visible) dockPane.activateItem(other);
      });

      assert.equal(
        workspace.showDockItem(panel("dock-spec://superseded"), { focus: true }),
        undefined,
      );
      assert.equal(dock.getActivePaneItem(), other);
      assert.equal(workspace.getActivePane(), centerPane);
    });

    it("does not place a panel when its location callback starts a project change", () => {
      const workspace = lumine.workspace;
      const item = panel("dock-spec://blocked-placement");
      let lock;
      item.getAllowedLocations = () => {
        lock ??= workspace.beginProjectStateChange();
        return ["left", "right"];
      };
      try {
        const shown = workspace.showDockItem(item, { location: "right", split: "down" });
        assert.ok(lock);
        assert.equal(shown, undefined);
        assert.equal(workspace.paneForItem(item), undefined);
        assert.equal(workspace.getRightDock().getPanes().length, 1);
      } finally {
        lock?.dispose();
      }
    });

    it("does not focus or publish a reveal when a visibility listener starts a project change", () => {
      const workspace = lumine.workspace;
      attachToDOM(workspace.getElement());
      const centerPane = workspace.getCenter().getActivePane();
      centerPane.activate();
      const item = panel("dock-spec://blocked-reveal");
      const dock = workspace.getLeftDock();
      let lock;
      const opened = [];
      const observer = dock.onDidChangeVisible((visible) => {
        if (visible) lock ??= workspace.beginProjectStateChange();
      });
      const events = workspace.onDidOpen((event) => opened.push(event.item));
      try {
        const shown = workspace.showDockItem(item, { focus: true });
        assert.ok(lock);
        assert.equal(shown, undefined);
        assert.equal(opened.length, 0);
        assert.ok(workspace.getActivePane() === centerPane);
      } finally {
        events.dispose();
        observer.dispose();
        lock?.dispose();
      }
    });

    it("lets a nested reveal of the same URI own the open event and focus choice", () => {
      const workspace = lumine.workspace;
      attachToDOM(workspace.getElement());
      const centerPane = workspace.getCenter().getActivePane();
      centerPane.activate();
      const uri = "dock-spec://nested";
      const item = panel(uri);
      let nested;
      const opened = [];
      const observer = workspace.getLeftDock().onDidChangeVisible((visible) => {
        if (visible) nested = workspace.showDockItem(panel(uri));
      });
      const events = workspace.onDidOpen((event) => opened.push(event.item));
      try {
        const outer = workspace.showDockItem(item, { focus: true });
        assert.ok(nested === item);
        assert.equal(opened.length, 1);
        assert.ok(opened[0] === item);
        assert.ok(workspace.getActivePane() === centerPane);
        assert.equal(outer, undefined);
      } finally {
        events.dispose();
        observer.dispose();
      }
    });

    it("preserves a reveal that runs while resolving an equivalent URI", () => {
      const workspace = lumine.workspace;
      const uri = "dock-spec://resolve";
      const incoming = panel(uri);
      const owner = panel(uri);
      const opened = [];
      const events = workspace.onDidOpen((event) => opened.push(event.item));
      incoming.getURI = () => {
        workspace.showDockItem(owner, { location: "right" });
        return uri;
      };
      try {
        const shown = workspace.showDockItem(incoming);
        assert.equal(opened.length, 1);
        assert.ok(opened[0] === owner);
        assert.ok(workspace.getRightDock().getActivePaneItem() === owner);
        assert.equal(workspace.paneForItem(incoming), undefined);
        assert.equal(shown, undefined);
      } finally {
        events.dispose();
      }
    });

    it("does not announce a panel superseded while reading its URI", () => {
      const workspace = lumine.workspace;
      const dock = workspace.getLeftDock();
      const item = panel("dock-spec://stale");
      const other = panel("dock-spec://replacement");
      workspace.showDockItem(item);
      const pane = workspace.paneForItem(item);
      pane.addItem(other);
      const opened = [];
      const events = workspace.onDidOpen((event) => opened.push(event.item));
      const uri = item.getURI();
      workspace.closedItems.record(uri);
      let switched = false;
      item.getURI = () => {
        if (!switched) {
          switched = true;
          pane.activateItem(other);
        }
        return uri;
      };
      try {
        const shown = workspace.showDockItem(item);
        assert.equal(switched, true);
        assert.ok(dock.getActivePaneItem() === other);
        assert.equal(opened.length, 0);
        assert.ok(workspace.closedItems.has(uri));
        assert.equal(shown, undefined);
      } finally {
        events.dispose();
      }
    });

    it("keeps a dock command's placement in the window and persists a later move", (t) => {
      const workspace = lumine.workspace;
      const original = workspace.enablePersistence;
      workspace.enablePersistence = true;
      const save = t.mock.method(workspace.itemLocationStore, "save", () => {});
      const remove = t.mock.method(workspace.itemLocationStore, "delete", () => {});
      const uri = "dock-spec://window-placement";
      const item = panel(uri);
      try {
        workspace.showDockItem(item, { location: "right" });
        assert.ok(
          workspace
            .serialize()
            .dockItemLocations.some(([name, location]) => name === uri && location === "right"),
        );
        assert.equal(save.mock.callCount(), 0);
        assert.equal(remove.mock.callCount(), 0);
        workspace
          .paneForItem(item)
          .moveItemToPane(item, workspace.getLeftDock().getActivePane(), 0);
        assert.equal(remove.mock.callCount(), 1);
        assert.deepEqual(remove.mock.calls[0].arguments, [uri]);
        assert.equal(
          workspace.serialize().dockItemLocations.some(([name]) => name === uri),
          false,
        );
      } finally {
        workspace.enablePersistence = original;
      }
    });

    it("toggles the requested visibility when restore is still masking the dock", () => {
      const workspace = lumine.workspace;
      const dock = workspace.getLeftDock();
      const item = panel("dock-spec://restoring-toggle");
      dock.beginInitialRestore({ visible: true });
      dock.getActivePane().activateItem(item);

      assert.equal(workspace.toggleDockItem(item), undefined);
      assert.equal(workspace.toggleDockItem(item), item);
      assert.equal(dock.isContentVisible(), false);

      dock.endInitialRestore();
      assert.equal(dock.isContentVisible(), true);
    });
  });

  describe("an empty dock's context menu", () => {
    it("offers Hide Dock in every dock and hides the selected dock", async () => {
      await lumine.reset();
      attachToDOM(lumine.workspace.getElement());

      const docks = [
        lumine.workspace.getLeftDock(),
        lumine.workspace.getRightDock(),
        lumine.workspace.getBottomDock(),
      ];

      for (const dock of docks) {
        dock.show();
        const pane = dock.getActivePane();
        const itemViews = pane.getElement().querySelector(":scope > .item-views");
        const items = lumine.contextMenu
          .templateForElement(itemViews)
          .map(({ label, command }) => ({ label, command }));

        assert.deepEqual(items, [{ label: "Hide Dock", command: "dock:hide" }]);
        assert.equal(dock.isVisible(), true);
        lumine.commands.dispatch(itemViews, "dock:hide");
        assert.equal(dock.isVisible(), false);
      }
    });
  });

  describe("an empty split pane's context menu", () => {
    it("offers Hide Dock before the separated Close Pane action", async () => {
      await lumine.reset();
      attachToDOM(lumine.workspace.getElement());

      const dock = lumine.workspace.getLeftDock();
      const occupiedPane = dock.getActivePane();
      occupiedPane.addItem(copyableElement("div", [dock.getLocation()]));
      const emptyPane = occupiedPane.splitRight();
      const itemViews = emptyPane.getElement().querySelector(":scope > .item-views");
      const items = lumine.contextMenu
        .templateForElement(itemViews)
        .map(({ label, command, type }) => (type === "separator" ? { type } : { label, command }));

      assert.deepEqual(items, [
        { label: "Hide Dock", command: "dock:hide" },
        { type: "separator" },
        { label: "Close Pane", command: "pane:close" },
        { label: "Close Pane and Shrink Dock", command: "dock:close-pane-and-shrink" },
      ]);
      await lumine.commands.dispatch(itemViews, "pane:close");
      assert.equal(emptyPane.isDestroyed(), true);
      assert.deepEqual(dock.getPanes(), [occupiedPane]);
      assert.equal(dock.isVisible(), true);
    });
  });

  describe("dock:close-pane-and-shrink", () => {
    const command = "dock:close-pane-and-shrink";
    let dock, pane;
    beforeEach(() => {
      attachToDOM(lumine.workspace.getElement());
      dock = lumine.workspace.getLeftDock();
      pane = dock.getActivePane();
      pane.activateItem(copyableElement("div", ["left"]));
      dock.setState({ visible: true, size: 300 });
    });

    it("closes the targeted column without changing the stacked panes beside it", async () => {
      const column = pane.splitRight({ activate: false });
      column.setFlexScale(0.7);
      const below = pane.splitDown({ items: [copyableElement("div", ["left"])] });
      const width = pane.getElement().getBoundingClientRect().width;
      assert.equal(lumine.commands.canDispatch(pane.getElement(), command), false);
      await lumine.commands.dispatch(column.getElement().querySelector(".item-views"), command);
      assert.deepEqual(dock.getPanes(), [pane, below]);
      for (const remaining of dock.getPanes()) {
        assert.ok(Math.abs(remaining.getElement().getBoundingClientRect().width - width) <= 1);
      }
    });

    it("disables closing a single pane, a partial column or a permanent dock item", () => {
      assert.equal(
        lumine.commands.canDispatch(
          lumine.workspace.getCenter().getActivePane().getElement(),
          command,
        ),
        false,
      );
      assert.equal(lumine.commands.canDispatch(pane.getElement(), command), false);
      const below = pane.splitDown();
      assert.equal(lumine.commands.canDispatch(below.getElement(), command), false);
      const item = copyableElement("div", ["left"]);
      item.isPermanentDockItem = () => true;
      const column = pane.splitAtContainerEdge("right", { items: [item] });
      assert.equal(lumine.commands.canDispatch(column.getElement(), command), false);
    });

    it("uses the current size after approval and respects the minimum dock size", async () => {
      const column = pane.splitRight({ items: [copyableElement("div", ["left"])] });
      const listener = dock.onWillDestroyPaneItem(() => dock.setState({ size: 160 }));
      try {
        await lumine.commands.dispatch(column.getElement(), command);
        assert.equal(dock.state.size, 100);
        assert.deepEqual(dock.getPanes(), [pane]);
        const other = pane.splitRight();
        assert.equal(lumine.commands.canDispatch(other.getElement(), command), false);
      } finally {
        listener.dispose();
      }
    });

    it("keeps every tab and the dock size when a close is vetoed", async () => {
      const items = [copyableElement("div", ["left"]), copyableElement("div", ["left"])];
      const column = pane.splitRight({ items });
      const veto = dock.onWillDestroyPaneItem(({ item, prevent }) => {
        if (item === items[1]) prevent();
      });
      try {
        await lumine.commands.dispatch(column.getElement(), command);
        assert.deepEqual(column.getItems(), items);
        assert.equal(dock.state.size, 300);
      } finally {
        veto.dispose();
      }
    });

    it("does not close the last pane when another column disappears during approval", async () => {
      const column = pane.splitRight({ items: [copyableElement("div", ["left"])] });
      const listener = dock.onWillDestroyPaneItem(() => pane.destroy());
      try {
        await lumine.commands.dispatch(column.getElement(), command);
        assert.deepEqual(dock.getPanes(), [column]);
        assert.equal(column.getItems().length, 1);
        assert.equal(dock.state.size, 300);
      } finally {
        listener.dispose();
      }
    });
  });

  describe("when a pane becomes empty", () => {
    it("removes the pane even when core.destroyEmptyPanes is false", async () => {
      lumine.config.set("core.destroyEmptyPanes", false);
      const dock = lumine.workspace.getLeftDock();
      const occupiedPane = dock.getActivePane();
      occupiedPane.addItem(copyableElement("div", [dock.getLocation()]));
      const emptiedPane = occupiedPane.splitRight({
        items: [copyableElement("div", [dock.getLocation()])],
      });

      await emptiedPane.destroyActiveItem();

      assert.equal(emptiedPane.isDestroyed(), true);
      assert.deepEqual(dock.getPanes(), [occupiedPane]);
    });

    it("returns to the last used pane when closing the last item in a dock split", async () => {
      const docks = [
        lumine.workspace.getLeftDock(),
        lumine.workspace.getRightDock(),
        lumine.workspace.getBottomDock(),
      ];

      for (const dock of docks) {
        const pane1 = dock.getActivePane();
        pane1.addItem(copyableElement("div", [dock.getLocation()]));
        const pane2 = pane1.splitRight({ items: [copyableElement("div", [dock.getLocation()])] });
        const pane3 = pane2.splitRight({ items: [copyableElement("div", [dock.getLocation()])] });
        pane2.activate();
        pane3.activate();

        await pane3.destroyActiveItem();

        assert.equal(pane3.isDestroyed(), true);
        assert.equal(dock.getActivePane(), pane2);
        assert.equal(lumine.workspace.getActivePane(), pane2);
        assert.equal(dock.isVisible(), true);
      }
    });
  });

  describe("hover-area hit testing", () => {
    it("reports no hover area before the dock has rendered", () => {
      const Dock = require("../../../src/workspace/layout/dock");
      const dock = new Dock({
        ...lumine.workspace.getLeftDock(),
        workspace: lumine.workspace,
        didChangeActivePane: () => {},
        didChangeActivePaneItem: () => {},
        didDestroyPaneItem: () => {},
      });
      try {
        assert.ok(!(dock.refs && dock.refs.innerElement));
        assert.equal(dock.pointWithinHoverArea({ x: 0, y: 0 }), false);
        assert.equal(dock.pointWithinHoverArea({ x: 0, y: 0 }, true), false);
      } finally {
        dock.destroy();
      }
    });
  });

  describe("when a dock is activated", () => {
    it("opens the dock and activates its active pane", (testContext) => {
      attachToDOM(lumine.workspace.getElement());
      const dock = lumine.workspace.getLeftDock();
      const didChangeVisibleSpy = testContext.mock.fn();
      dock.onDidChangeVisible(didChangeVisibleSpy);

      assert.equal(dock.isVisible(), false);
      assert.equal(
        document.activeElement,
        lumine.workspace.getCenter().getActivePane().getElement(),
      );
      dock.activate();
      assert.equal(dock.isVisible(), true);
      assert.equal(document.activeElement, dock.getActivePane().getElement());
      assert.ok(
        didChangeVisibleSpy.mock.calls.some((call) =>
          require("node:util").isDeepStrictEqual(call.arguments, [true]),
        ),
      );
    });
  });

  describe("when a dock is hidden", () => {
    for (const [location, edge, opposite] of [
      ["left", "right", "left"],
      ["right", "left", "right"],
      ["bottom", "top", "bottom"],
    ]) {
      it(`keeps an input in the closed ${location} dock out of keyboard navigation`, () => {
        attachToDOM(lumine.workspace.getElement());
        const dock = lumine.workspace.paneContainers[location];
        const input = document.createElement("input");
        // A package can explicitly reveal a child after loading its content.
        input.style.visibility = "visible";
        const item = { element: input, getDefaultLocation: () => location };
        dock.getActivePane().activateItem(item);
        dock.show();
        input.focus();
        assert.ok(document.activeElement === input);
        dock.hide();
        lumine.workspace.getCenter().activate();
        const center = document.activeElement;
        input.focus();
        assert.ok(document.activeElement === center);
        assert.equal(dock.isVisible(), false);
        dock.show();
        input.focus();
        assert.ok(document.activeElement === input);
      });

      it(`does not flash the ${location} toggle at the window edge after a click`, async () => {
        attachToDOM(lumine.workspace.getElement());
        const dock = lumine.workspace.paneContainers[location];
        dock.getElement().style.setProperty("--lumine-reveal-transition", "120ms ease-out");
        dock.show();
        dock.setHovered(true);
        await getNextUpdatePromise();
        const toggle = dock.refs.toggleButton;
        const transitions = () => toggle.element.getAnimations({ subtree: true });
        for (const animation of transitions()) animation.finish();
        toggle.refs.innerElement.click();
        assert.equal(dock.isVisible(), false);
        const boundary = toggle.element.getBoundingClientRect()[opposite];
        for (const time of [0, 60, 120]) {
          for (const animation of transitions()) {
            animation.pause();
            animation.currentTime = time;
          }
          const cap = toggle.refs.innerElement.getBoundingClientRect()[edge];
          const exposed = (cap - boundary) * (location === "left" ? 1 : -1);
          assert.ok(exposed <= 0, `at ${time}ms`);
        }
        dock.setHovered(true);
        await getNextUpdatePromise();
        assert.equal(
          transitions().some((a) => a.transitionProperty === "transform"),
          true,
        );
      });
    }

    it("transfers focus back to the active center pane if the dock had focus", (testContext) => {
      attachToDOM(lumine.workspace.getElement());
      const dock = lumine.workspace.getLeftDock();
      const didChangeVisibleSpy = testContext.mock.fn();
      dock.onDidChangeVisible(didChangeVisibleSpy);

      dock.activate();
      assert.equal(document.activeElement, dock.getActivePane().getElement());
      assert.equal(didChangeVisibleSpy.mock.calls.at(-1).arguments[0], true);

      dock.hide();
      assert.equal(
        document.activeElement,
        lumine.workspace.getCenter().getActivePane().getElement(),
      );
      assert.equal(didChangeVisibleSpy.mock.calls.at(-1).arguments[0], false);

      dock.activate();
      assert.equal(document.activeElement, dock.getActivePane().getElement());
      assert.equal(didChangeVisibleSpy.mock.calls.at(-1).arguments[0], true);

      dock.toggle();
      assert.equal(
        document.activeElement,
        lumine.workspace.getCenter().getActivePane().getElement(),
      );
      assert.equal(didChangeVisibleSpy.mock.calls.at(-1).arguments[0], false);

      // Don't change focus if the dock was not focused in the first place
      const modalElement = document.createElement("div");
      modalElement.setAttribute("tabindex", -1);
      lumine.workspace.addModalPanel({ item: modalElement });
      modalElement.focus();
      assert.equal(document.activeElement, modalElement);

      dock.show();
      assert.equal(document.activeElement, modalElement);
      assert.equal(didChangeVisibleSpy.mock.calls.at(-1).arguments[0], true);

      dock.hide();
      assert.equal(document.activeElement, modalElement);
      assert.equal(didChangeVisibleSpy.mock.calls.at(-1).arguments[0], false);
    });

    it("does not collapse a dock revealed as a drop target", () => {
      attachToDOM(lumine.workspace.getElement());
      const dock = lumine.workspace.getRightDock();
      const inner = () => dock.getElement().querySelector(".lumine-dock-inner");
      const mask = () => inner().querySelector(".lumine-dock-mask");

      // A frameless window puts an OS resize border along its edge, so a hidden
      // side dock is widened into an invisible strip and its toggle button
      // pulled back out over it -- otherwise the button sits under the border
      // and cannot be clicked.
      assert.equal(getComputedStyle(mask()).width, "8px");
      assert.equal(getComputedStyle(mask()).visibility, "hidden");
      assert.equal(getComputedStyle(inner()).pointerEvents, "none");

      // A dock revealed as a drop target is open, so none of that applies to
      // it: it has to be painted and hit-testable, or the item being dragged
      // falls through to whatever sits underneath the dock.
      dock.handleToggleButtonDragEnter();
      assert.equal(getComputedStyle(mask()).width, "300px");
      assert.equal(getComputedStyle(mask()).visibility, "visible");
      assert.notEqual(getComputedStyle(inner()).pointerEvents, "none");

      // Detaches the drag listeners this dock added to the window.
      dock.draggedOut();
    });
  });

  describe("when a pane in a dock is activated", () => {
    it("opens the dock", async () => {
      const item = {
        element: document.createElement("div"),
        getDefaultLocation() {
          return "left";
        },
      };

      await lumine.workspace.open(item, { activatePane: false });
      assert.equal(lumine.workspace.getLeftDock().isVisible(), false);

      lumine.workspace.getLeftDock().getPanes()[0].activate();
      assert.equal(lumine.workspace.getLeftDock().isVisible(), true);
    });
  });

  describe("activating the next pane", () => {
    describe("when the dock has more than one pane", () => {
      it("activates the next pane", () => {
        const dock = lumine.workspace.getLeftDock();
        const pane1 = dock.getPanes()[0];
        const pane2 = pane1.splitRight();
        const pane3 = pane2.splitRight();
        pane2.activate();
        assert.equal(pane1.isActive(), false);
        assert.equal(pane2.isActive(), true);
        assert.equal(pane3.isActive(), false);

        dock.activateNextPane();
        assert.equal(pane1.isActive(), false);
        assert.equal(pane2.isActive(), false);
        assert.equal(pane3.isActive(), true);
      });
    });

    describe("when the dock has only one pane", () => {
      it("leaves the current pane active", () => {
        const dock = lumine.workspace.getLeftDock();

        assert.equal(dock.getPanes().length, 1);
        const pane = dock.getPanes()[0];
        assert.equal(pane.isActive(), true);
        dock.activateNextPane();
        assert.equal(pane.isActive(), true);
      });
    });
  });

  describe("activating the previous pane", () => {
    describe("when the dock has more than one pane", () => {
      it("activates the previous pane", () => {
        const dock = lumine.workspace.getLeftDock();
        const pane1 = dock.getPanes()[0];
        const pane2 = pane1.splitRight();
        const pane3 = pane2.splitRight();
        pane2.activate();
        assert.equal(pane1.isActive(), false);
        assert.equal(pane2.isActive(), true);
        assert.equal(pane3.isActive(), false);

        dock.activatePreviousPane();
        assert.equal(pane1.isActive(), true);
        assert.equal(pane2.isActive(), false);
        assert.equal(pane3.isActive(), false);
      });
    });

    describe("when the dock has only one pane", () => {
      it("leaves the current pane active", () => {
        const dock = lumine.workspace.getLeftDock();

        assert.equal(dock.getPanes().length, 1);
        const pane = dock.getPanes()[0];
        assert.equal(pane.isActive(), true);
        dock.activatePreviousPane();
        assert.equal(pane.isActive(), true);
      });
    });
  });

  describe("dock toggle geometry", () => {
    let workspace;

    beforeEach(() => {
      workspace = lumine.workspace;
      const themeStyle = document.createElement("style");
      themeStyle.textContent = `
        .lumine-dock-toggle-button.left { margin-left: -2px; }
        .lumine-dock-toggle-button.right { margin-right: -2px; }
        .lumine-dock-inner:not(.lumine-dock-open) .lumine-dock-toggle-button.bottom {
          margin-bottom: -1px;
        }
        lumine-workspace[ui-dock-buttons="hidden"] .lumine-dock-toggle-button {
          display: none;
        }
        .lumine-dock-toggle-button-inner { transition: none !important; }
      `;
      attachToDOM(themeStyle);
      const root = workspace.getElement();
      root.style.cssText = "position: fixed; left: 0; top: 0; width: 800px; height: 500px;";
      root.style.setProperty("--pane-item-border-color", "rgb(147, 72, 13)");
      root.style.setProperty("--tool-panel-border-color", "rgb(20, 40, 60)");
      attachToDOM(root);
    });

    for (const location of ["left", "right", "bottom"]) {
      it(`covers the ${location} divider with the toggle without shifting its exterior cap`, async () => {
        const dock = workspace
          .getPaneContainers()
          .find((container) => container.getLocation() === location);
        dock.setState({ size: 160 });
        dock.show();
        dock.setHovered(true);
        await getNextUpdatePromise();

        const element = dock.getElement();
        const grip = element.querySelector(".lumine-dock-resize-handle");
        const toggle = element.querySelector(".lumine-dock-toggle-button");
        const button = toggle.querySelector(".lumine-dock-toggle-button-inner");
        const divider = grip.getBoundingClientRect();
        const bounds = toggle.getBoundingClientRect();
        const buttonBounds = button.getBoundingClientRect();
        const icon = button.querySelector(".icon").getBoundingClientRect();
        const [dockEdge, workspaceEdge] = {
          left: ["left", "right"],
          right: ["right", "left"],
          bottom: ["bottom", "top"],
        }[location];
        const x =
          location === "bottom"
            ? (bounds.left + bounds.right) / 2
            : (bounds[workspaceEdge] + divider[workspaceEdge]) / 2;
        const y =
          location === "bottom" ? (bounds.top + divider.top) / 2 : (bounds.top + bounds.bottom) / 2;
        const centerX = (buttonBounds.left + buttonBounds.right) / 2;
        const centerY = (buttonBounds.top + buttonBounds.bottom) / 2;
        const capBase = location === "bottom" ? centerY : centerX;
        const buttonStyle = getComputedStyle(button);
        const fillRadius = buttonBounds.width / 2 - parseFloat(buttonStyle.borderTopWidth);
        const centroidOffset = (4 * fillRadius) / (3 * Math.PI);
        const [iconX, iconY] = {
          left: [centerX + centroidOffset, centerY],
          right: [centerX - centroidOffset, centerY],
          bottom: [centerX, centerY - centroidOffset],
        }[location];
        const borderSide = { left: "Right", right: "Left", bottom: "Top" }[location];

        assert.ok(Math.round(Math.abs(bounds[dockEdge] - divider[dockEdge]) * 1000) <= 5);
        assert.ok(Math.round(Math.abs(capBase - divider[workspaceEdge]) * 1000) <= 5);
        assert.equal(
          buttonStyle.borderTopColor,
          getComputedStyle(grip)[`border${borderSide}Color`],
        );
        assert.ok(Math.round(Math.abs((icon.left + icon.right) / 2 - iconX) * 100) <= 5);
        assert.ok(Math.round(Math.abs((icon.top + icon.bottom) / 2 - iconY) * 100) <= 5);

        const hitAtDivider =
          location === "bottom"
            ? document.elementFromPoint(x, Math.ceil(divider.top))
            : document.elementFromPoint(Math.ceil(divider.left), y);
        assert.equal(button.contains(hitAtDivider), true);

        // Blink can round fractional hit-test coordinates to the next pixel.
        const hitInDock = {
          left: () => document.elementFromPoint(Math.ceil(divider.left) - 1, y),
          right: () => document.elementFromPoint(Math.ceil(divider.right), y),
          bottom: () => document.elementFromPoint(x, Math.ceil(divider.bottom)),
        }[location];
        assert.equal(toggle.contains(hitInDock()), false);
        assert.notEqual(hitInDock(), grip);

        const outsideToggle =
          location === "bottom" ? [bounds.left, bounds.right] : [bounds.top, bounds.bottom];
        for (const coordinate of [
          Math.floor(outsideToggle[0]) - 7,
          Math.ceil(outsideToggle[1]) + 7,
        ]) {
          const hit =
            location === "bottom"
              ? document.elementFromPoint(coordinate, Math.ceil(divider.top))
              : document.elementFromPoint(Math.ceil(divider.left), coordinate);
          assert.equal(hit, grip);
        }

        const workspaceElement = workspace.getElement();
        workspaceElement.setAttribute("ui-dock-buttons", "hidden");
        assert.equal(hitInDock(), grip);
        workspaceElement.removeAttribute("ui-dock-buttons");

        dock.setHovered(false);
        await getNextUpdatePromise();

        const hiddenEdge = button.getBoundingClientRect()[workspaceEdge];
        const maskEdge = toggle.getBoundingClientRect()[dockEdge];
        const overlap = (hiddenEdge - maskEdge) * (location === "left" ? 1 : -1);
        assert.ok(overlap <= 0);
        assert.equal(hitInDock(), grip);
      });
    }

    it("keeps the closed bottom toggle above the footer boundary", async () => {
      const footerItem = document.createElement("div");
      footerItem.style.height = "32px";
      const footer = workspace.addFooterPanel({ item: footerItem }).getElement();
      const dock = workspace.getBottomDock();
      dock.setHovered(true);
      await getNextUpdatePromise();

      const toggle = dock.getElement().querySelector(".lumine-dock-toggle-button");
      const button = toggle.querySelector(".lumine-dock-toggle-button-inner");
      const bounds = toggle.getBoundingClientRect();
      const icon = button.querySelector(".icon").getBoundingClientRect();
      const footerTop = footer.getBoundingClientRect().top;
      const x = (bounds.left + bounds.right) / 2;
      const fillRadius = bounds.width / 2 - parseFloat(getComputedStyle(button).borderTopWidth);
      const iconY = footerTop - (4 * fillRadius) / (3 * Math.PI) - 1;

      assert.equal(dock.isVisible(), false);
      assert.ok(Math.round(Math.abs(bounds.bottom - footerTop) * 1000) <= 5);
      assert.ok(Math.round(Math.abs((icon.top + icon.bottom) / 2 - iconY) * 100) <= 5);
      assert.equal(button.contains(document.elementFromPoint(x, Math.ceil(footerTop) - 1)), true);
      assert.equal(footer.contains(document.elementFromPoint(x, Math.ceil(footerTop))), true);
    });
  });

  describe("dock size limits", () => {
    let root, originalStyle, left, right, bottom;

    beforeEach(() => {
      root = lumine.workspace.getElement();
      originalStyle = root.style.cssText;
      root.style.cssText = "position: fixed; top: 0; left: 0; width: 800px; height: 500px;";
      attachToDOM(root);
      left = lumine.workspace.getLeftDock();
      right = lumine.workspace.getRightDock();
      bottom = lumine.workspace.getBottomDock();
    });

    afterEach(() => {
      root.style.cssText = originalStyle;
    });

    function expectWidth(dock, width) {
      assert.equal(dock.getElement().offsetWidth, width);
      assert.equal(dock.refs.wrapperElement.offsetWidth, width);
    }

    it("clips oversized dock content without scrolling the mask or moving fixed overlays", async (t) => {
      for (const dock of [left, right, bottom]) {
        dock.setState({ visible: true, size: 180 });
        const mask = dock.refs.maskElement;
        const wrapper = dock.refs.wrapperElement;
        const target = document.createElement("button");
        target.style.cssText = "position:absolute;left:120%;top:120%;width:30px;height:20px";
        const overlay = document.createElement("span");
        overlay.style.cssText = "position:fixed;left:45px;top:50px;width:10px;height:10px";
        const reference = overlay.cloneNode();
        mask.parentElement.append(reference);
        wrapper.append(target, overlay);
        t.after(() => {
          target.remove();
          overlay.remove();
          reference.remove();
        });
        const before = wrapper.getBoundingClientRect();
        assert.ok(before.width > 0 && before.height > 0);
        const outside = target.getBoundingClientRect();
        assert.ok(outside.left > before.right && outside.top > before.bottom);
        target.scrollIntoView({ block: "nearest", inline: "nearest" });
        const check = () => {
          assert.equal(mask.scrollLeft, 0);
          assert.equal(mask.scrollTop, 0);
          assert.equal(wrapper.getBoundingClientRect().left, before.left);
          assert.equal(wrapper.getBoundingClientRect().top, before.top);
          const fixed = overlay.getBoundingClientRect();
          const expected = reference.getBoundingClientRect();
          assert.equal(fixed.left, expected.left);
          assert.equal(fixed.top, expected.top);
        };
        check();
        await new Promise(requestAnimationFrame);
        check();
      }
    });

    it("applies size-only changes without rendering the dock and preserves them on reattach", async (t) => {
      for (const dock of [left, right, bottom]) {
        const dimension = dock === bottom ? "height" : "width";
        const mask = dock.getElement().querySelector(".lumine-dock-mask");
        const wrapper = dock.refs.wrapperElement;
        dock.show();
        await getNextUpdatePromise();
        const render = t.mock.method(dock, "render");
        for (const size of [160, 80, 175, 175]) {
          dock.show();
          dock.setState({ size });
          const expected = Math.max(size, 100);
          assert.equal(mask.getBoundingClientRect()[dimension], expected);
          assert.equal(wrapper.style[dimension], `${expected}px`);
        }
        await getNextUpdatePromise();
        assert.equal(render.mock.callCount(), 0);
        dock.hide();
        dock.setState({ size: 140 });
        assert.equal(mask.style[dimension], "0px");
        assert.equal(wrapper.style[dimension], "140px");
        root.remove();
        attachToDOM(root);
        dock.show();
        assert.equal(mask.getBoundingClientRect()[dimension], 140);
        dock.hide();
      }
    });

    it("caps one side at 50% and both at 33% each as docks and the workspace change", () => {
      bottom.setState({ visible: true, size: 180 });
      left.setState({ visible: true, size: 550 });
      expectWidth(left, 400);

      right.setState({ visible: true, size: 600 });
      expectWidth(left, 264);
      expectWidth(right, 264);
      assert.equal(root.verticalAxis.offsetWidth, 272);

      root.style.width = "1000px";
      expectWidth(left, 330);
      expectWidth(right, 330);
      assert.equal(bottom.getElement().offsetHeight, 180);

      left.hide();
      expectWidth(right, 500);
      root.style.width = "1400px";
      expectWidth(right, 600);
    });

    it("caps the bottom dock at half the height available above the footer", () => {
      const item = document.createElement("div");
      item.style.height = "40px";
      const footer = lumine.workspace.addFooterPanel({ item });
      bottom.setState({ visible: true, size: 280 });
      assert.equal(root.verticalAxis.offsetHeight, 460);
      assert.equal(bottom.getElement().offsetHeight, 230);
      assert.equal(bottom.refs.wrapperElement.offsetHeight, 230);

      footer.hide();
      assert.equal(bottom.getElement().offsetHeight, 250);
      root.style.height = "640px";
      assert.equal(bottom.getElement().offsetHeight, 280);
    });

    it("releases the opposite side's limit when a temporary drag target closes", () => {
      left.setState({ visible: true, size: 365 });
      right.handleToggleButtonDragEnter();
      try {
        expectWidth(left, 264);
        expectWidth(right, 264);
      } finally {
        right.draggedOut();
      }
      expectWidth(left, 365);
    });

    it("limits manual resizing even when the pointer travels well past the maximum", () => {
      function dragGrip(dock, position) {
        const grip = dock.getElement().querySelector(".lumine-dock-resize-handle");
        const bounds = grip.getBoundingClientRect();
        grip.dispatchEvent(
          new MouseEvent("mousedown", { clientX: bounds.left, clientY: bounds.top, buttons: 1 }),
        );
        window.dispatchEvent(new MouseEvent("mousemove", { ...position, buttons: 1 }));
        window.dispatchEvent(new MouseEvent("mouseup", position));
      }

      left.setState({ visible: true, size: 150 });
      dragGrip(left, { clientX: 700 });
      expectWidth(left, 400);
      right.setState({ visible: true, size: 150 });
      dragGrip(right, { clientX: 100 });
      expectWidth(right, 264);
      expectWidth(left, 264);
      bottom.setState({ visible: true, size: 150 });
      dragGrip(bottom, { clientY: 40 });
      assert.equal(bottom.getElement().offsetHeight, 250);
    });
  });

  describe("resize handle hit testing", () => {
    let workspace, controllers;

    beforeEach(() => {
      workspace = lumine.workspace;
      controllers = [];
      // Existing themes absolutely position dock grips and add their own border.
      // Keep those overrides in play because core also runs with older theme pins.
      const themeStyle = document.createElement("style");
      themeStyle.textContent = `
        .lumine-dock-resize-handle { position: absolute; z-index: 11; }
        .lumine-dock-resize-handle.left { inset: 0 0 0 auto; }
        .lumine-dock-resize-handle.right { inset: 0 auto 0 0; }
        .lumine-dock-resize-handle.bottom { inset: 0 0 auto; }
        .lumine-dock-inner.lumine-dock-open.left { border-right: 1px solid; }
        .lumine-dock-inner.lumine-dock-open.right { border-left: 1px solid; }
        .lumine-dock-inner.lumine-dock-open.bottom { border-top: 1px solid; }
        .dock-spec-native-scrollport::-webkit-scrollbar { width: 12px; }
      `;
      attachToDOM(themeStyle);
      const root = workspace.getElement();
      root.style.cssText = "position: fixed; left: 0; top: 0; width: 800px; height: 500px;";
      attachToDOM(root);
    });

    afterEach(() => {
      for (const controller of controllers) controller.dispose();
    });

    async function showDock(dock) {
      dock.setState({ size: 160 });
      dock.show();
      await getNextUpdatePromise();
    }

    function addScrollbar(container, location, { edge, horizontal = false } = {}) {
      const item = copyableElement("div", [location]);
      item.style.zIndex = "1";
      const context = item.appendChild(document.createElement("div"));
      context.style.cssText = "position: absolute; inset: 0; isolation: isolate;";
      const scrollport = context.appendChild(document.createElement("div"));
      scrollport.style.cssText = "position: absolute; inset: 0; overflow: auto;";
      const content = scrollport.appendChild(document.createElement("div"));
      content.style[horizontal ? "width" : "height"] = "2000px";
      container.getActivePane().activateItem(item);
      const controller = lumine.scrollbars.attach(scrollport, {
        kind: "panel",
        layout: "overlay",
        policy: "always",
        edge,
        horizontal,
        vertical: !horizontal,
      });
      controllers.push(controller);
      return horizontal ? controller.horizontal.element : controller.vertical.element;
    }

    function getDock(location) {
      return workspace
        .getPaneContainers()
        .find((container) => container.getLocation() === location);
    }

    async function waitForScrollbar(track) {
      await waitForFrames(() => Boolean(track.offsetHeight && track.offsetWidth), {
        frames: 30,
        description: "dock scrollbar geometry",
      });
      return track.getBoundingClientRect();
    }

    function waitForHit(target, x, y) {
      return waitForFrames(() => target.contains(document.elementFromPoint(x, y)), {
        frames: 30,
        description: "dock resize handle or scrollbar hit area",
      });
    }

    function pressAt(x, y) {
      const target = document.elementFromPoint(x, y);
      target?.dispatchEvent(
        new MouseEvent("mousedown", {
          clientX: x,
          clientY: y,
          buttons: 1,
          detail: 1,
          bubbles: true,
          cancelable: true,
        }),
      );
      return target;
    }

    it("ends a dock resize when a control consumes the final mouseup", async () => {
      const dock = getDock("left");
      dock.getActivePane().activateItem(copyableElement("div", ["left"]));
      await showDock(dock);
      const divider = dock.getElement().querySelector(".lumine-dock-resize-handle");
      const bounds = divider.getBoundingClientRect();
      const clientX = bounds.left + bounds.width / 2;
      const clientY = bounds.top + bounds.height / 4;
      await waitForHit(divider, clientX, clientY);
      assert.equal(pressAt(clientX, clientY), divider);
      try {
        assert.ok(dock.layoutDrag);
        divider.dispatchEvent(
          new MouseEvent("mouseup", { bubbles: true, clientX, clientY, button: 2, buttons: 1 }),
        );
        assert.ok(dock.layoutDrag);
        divider.addEventListener("mouseup", (event) => event.stopPropagation(), { once: true });
        divider.dispatchEvent(new MouseEvent("mouseup", { bubbles: true, clientX, clientY }));
        assert.ok(!dock.layoutDrag);
        assert.equal(dock.state.resizing, false);
      } finally {
        dock.cancelResize();
      }
    });

    it("keeps the left dock grip usable after closing the first of three center panes", async () => {
      const dock = getDock("left");
      dock.getActivePane().activateItem(copyableElement("div", ["left"]));
      await showDock(dock);

      const first = workspace.getCenter().getActivePane();
      const second = first.splitRight({ activate: false });
      const third = second.splitRight({ activate: false });
      const separator = second.getElement().nextElementSibling;
      const divider = dock.getElement().querySelector(".lumine-dock-resize-handle");
      const bounds = divider.getBoundingClientRect();
      const width = dock.getElement().getBoundingClientRect().width;
      const x = bounds.left + bounds.width / 2;
      const y = bounds.top + bounds.height / 4;
      await waitForHit(divider, x, y);

      first.destroy();
      assert.deepEqual(Array.from(second.getElement().parentElement.children), [
        second.getElement(),
        separator,
        third.getElement(),
      ]);

      assert.equal(pressAt(x, y), divider);
      assert.equal(dock.state.resizing, true);
      window.dispatchEvent(
        new MouseEvent("mousemove", { clientX: x + 50, clientY: y, buttons: 1 }),
      );
      window.dispatchEvent(new MouseEvent("mouseup", { clientX: x + 50, clientY: y }));
      assert.equal(dock.getElement().getBoundingClientRect().width, width + 50);
    });

    for (const location of ["left", "right", "bottom"]) {
      it(`fits ${location} dock content to its one-pixel divider and resizes from both sides`, async () => {
        const dock = getDock(location);
        const item = copyableElement("div", [location]);
        item.style.backgroundColor = "rgb(20, 40, 60)";
        dock.getActivePane().activateItem(item);
        await showDock(dock);
        const element = dock.getElement();
        const mask = element.querySelector(".lumine-dock-mask").getBoundingClientRect();
        const center = workspace.getCenter().getActivePane().getElement().getBoundingClientRect();
        const itemBounds = item.getBoundingClientRect();
        const grip = element.querySelector(".lumine-dock-resize-handle");
        const rect = grip.getBoundingClientRect();
        const style = getComputedStyle(grip);
        const { edges, contentEdge, dividerStart, size, borderWidth, cross, direction } = {
          left: {
            edges: [rect.right, mask.right, center.left],
            contentEdge: itemBounds.right,
            dividerStart: rect.left,
            size: rect.width,
            borderWidth: style.borderRightWidth,
            cross: (rect.top + rect.bottom) / 2,
            direction: 1,
          },
          right: {
            edges: [rect.left, mask.left, center.right],
            contentEdge: itemBounds.left,
            dividerStart: rect.right,
            size: rect.width,
            borderWidth: style.borderLeftWidth,
            cross: (rect.top + rect.bottom) / 2,
            direction: -1,
          },
          bottom: {
            edges: [rect.top, mask.top, center.bottom],
            contentEdge: itemBounds.top,
            dividerStart: rect.bottom,
            size: rect.height,
            borderWidth: style.borderTopWidth,
            cross: (rect.left + rect.right) / 2,
            direction: -1,
          },
        }[location];
        const [dividerEnd, dockPaintEdge, workspaceEdge] = edges;
        assert.equal(dividerEnd, dockPaintEdge);
        assert.equal(dividerEnd, workspaceEdge);
        assert.equal(contentEdge, dividerStart);
        assert.equal(size, 1);
        assert.equal(borderWidth, "1px");
        const pseudoSize = location === "bottom" ? "height" : "width";
        assert.equal(getComputedStyle(grip, "::before")[pseudoSize], "5px");

        const line = (dividerStart + dividerEnd) / 2;
        for (const offset of [-3.5, -1.5, 1.5, 3.5]) {
          const position = line + direction * offset;
          const target =
            location === "bottom" ? pressAt(cross, position) : pressAt(position, cross);
          const onGrip = Math.abs(offset) < 2.5;
          assert.equal(target === grip, onGrip);
          if (offset === -3.5) assert.equal(target, item);
          assert.equal(Boolean(dock.layoutDrag), onGrip);
          window.dispatchEvent(
            new MouseEvent(
              "mouseup",
              location === "bottom"
                ? { clientX: cross, clientY: position }
                : { clientX: position, clientY: cross },
            ),
          );
        }
      });
    }

    it("leaves the dock corner to the outer chrome when the active item is a panel", async () => {
      const themeStyle = document.createElement("style");
      themeStyle.textContent = "lumine-panel { border-bottom: 1px solid; }";
      attachToDOM(themeStyle);

      const dock = workspace.getLeftDock();
      const item = copyableElement("lumine-panel", ["left"]);
      const section = item.appendChild(document.createElement("lumine-panel"));
      dock.getActivePane().activateItem(item);
      await showDock(dock);

      assert.equal(getComputedStyle(item).borderBottomWidth, "0px");
      assert.equal(getComputedStyle(section).borderBottomWidth, "1px");
    });

    it("keeps a single separator above the bottom dock without erasing split pane borders", async () => {
      const themeStyle = document.createElement("style");
      themeStyle.textContent = "lumine-pane, lumine-panel { border-bottom: 1px solid; }";
      attachToDOM(themeStyle);

      const upperPane = workspace.getCenter().getActivePane();
      const lowerPane = upperPane.splitDown();
      const lowerRightPane = lowerPane.splitRight();
      const upper = upperPane.getElement();
      const lower = lowerPane.getElement();
      const lowerRight = lowerRightPane.getElement();
      const bottomBorder = (element) => getComputedStyle(element).borderBottomWidth;

      const dock = workspace.getBottomDock();
      assert.equal(bottomBorder(lower), "1px");
      await showDock(dock);
      assert.equal(bottomBorder(upper), "1px");
      assert.equal(bottomBorder(lower), "0px");
      assert.equal(bottomBorder(lowerRight), "0px");

      const presentation = upperPane.getContainer().presentPane(upperPane);
      try {
        assert.equal(bottomBorder(upper), "1px");
        assert.equal(bottomBorder(lower), "0px");
      } finally {
        presentation.dispose();
      }

      const panel = workspace.addBottomPanel({
        item: document.createElement("div"),
        visible: false,
      });
      const lastPanel = workspace.addBottomPanel({
        item: document.createElement("div"),
        priority: 50,
        visible: false,
      });
      const panelElement = panel.getElement();
      const lastPanelElement = lastPanel.getElement();
      panelElement.style.setProperty("--dock-spec-text", '"display: none"');

      assert.equal(bottomBorder(lower), "0px");
      panel.show();
      assert.equal(bottomBorder(panelElement), "0px");
      assert.equal(bottomBorder(lower), "1px");
      assert.equal(bottomBorder(lowerRight), "1px");

      lastPanel.show();
      assert.equal(bottomBorder(panelElement), "1px");
      assert.equal(bottomBorder(lastPanelElement), "0px");
      lastPanel.hide();
      assert.equal(bottomBorder(panelElement), "0px");

      panel.hide();
      assert.equal(bottomBorder(lower), "0px");
      assert.equal(bottomBorder(lowerRight), "0px");
    });

    for (const location of ["left", "right"]) {
      it(`resizes the ${location} dock at the seam and leaves the rest of each scrollbar usable`, async () => {
        const dock = getDock(location);
        const dockEdge = location === "left" ? "right" : "left";
        const dockTrack = addScrollbar(dock, location, { edge: dockEdge });
        const centerTrack = addScrollbar(workspace.getCenter(), "center", {
          edge: location,
        });
        await showDock(dock);
        const divider = dock.getElement().querySelector(".lumine-dock-resize-handle");
        const dividerBounds = divider.getBoundingClientRect();
        const dividerX = dividerBounds.left + dividerBounds.width / 2;
        for (const [track, edge] of [
          [dockTrack, dockEdge],
          [centerTrack, location],
        ]) {
          const rect = await waitForScrollbar(track);
          const adjacent = edge === "right" ? rect.right - 1 : rect.left + 1;
          const insideTrack = edge === "right" ? rect.right - 4 : rect.left + 4;
          const y = (rect.top + rect.bottom) / 2;
          assert.ok(Math.abs(adjacent - dividerX) < 2.5);
          assert.ok(Math.abs(insideTrack - dividerX) > 2.5);
          assert.equal(pressAt(adjacent, y), divider);
          assert.notEqual(dock.layoutDrag, null);
          window.dispatchEvent(new MouseEvent("mouseup", { clientX: adjacent, clientY: y }));

          await waitForHit(track, insideTrack, y);
          assert.equal(track.contains(pressAt(insideTrack, y)), true);
          assert.equal(dock.layoutDrag, null);
          window.dispatchEvent(new MouseEvent("mouseup", { clientX: insideTrack, clientY: y }));
        }
      });

      it(`keeps the workspace side of the ${location} grip available with a far-edge scrollbar`, async () => {
        const dock = getDock(location);
        const farEdge = location === "left" ? "right" : "left";
        const center = workspace.getCenter();
        const track = addScrollbar(center, "center", { edge: farEdge });
        await showDock(dock);
        const trackBounds = await waitForScrollbar(track);

        const grip = dock.getElement().querySelector(".lumine-dock-resize-handle");
        const gripBounds = grip.getBoundingClientRect();
        const centerOffset = location === "left" ? 1.5 : -1.5;
        const x = gripBounds.left + gripBounds.width / 2 + centerOffset;
        const y = (trackBounds.top + trackBounds.bottom) / 2;
        assert.equal(pressAt(x, y), grip);
        assert.notEqual(dock.layoutDrag, null);
        window.dispatchEvent(new MouseEvent("mouseup", { clientX: x, clientY: y }));
      });
    }

    it("keeps the center's horizontal scrollbar clickable outside the bottom dock grip", async () => {
      const track = addScrollbar(workspace.getCenter(), "center", { horizontal: true });
      const dock = workspace.getBottomDock();
      await showDock(dock);
      const rect = await waitForScrollbar(track);
      const divider = dock.getElement().querySelector(".lumine-dock-resize-handle");
      const x = (rect.left + rect.right) / 2;
      assert.equal(pressAt(x, rect.bottom - 1), divider);
      assert.notEqual(dock.layoutDrag, null);
      window.dispatchEvent(new MouseEvent("mouseup", { clientX: x, clientY: rect.bottom - 1 }));

      const y = rect.bottom - 4;
      await waitForHit(track, x, y);
      const target = pressAt(x, y);
      assert.equal(track.contains(target), true);
      assert.equal(dock.layoutDrag, null);
      window.dispatchEvent(new MouseEvent("mouseup", { clientX: x, clientY: y }));
    });

    for (const location of ["left", "right"]) {
      it(`preserves the native scrollbar outside the ${location} dock grip`, async () => {
        const scrollLocation = location === "left" ? "left" : "center";
        const scrollport = copyableElement("div", [scrollLocation]);
        scrollport.dataset.scrollbar = "none";
        scrollport.classList.add("dock-spec-native-scrollport");
        scrollport.style.cssText = "overflow-y: scroll; scrollbar-gutter: stable;";
        scrollport.appendChild(document.createElement("div")).style.height = "2000px";
        getDock(scrollLocation).getActivePane().activateItem(scrollport);
        const dock = getDock(location);
        await showDock(dock);

        const rect = scrollport.getBoundingClientRect();
        const x = rect.right - 4;
        const y = (rect.top + rect.bottom) / 2;
        assert.ok(scrollport.offsetWidth - scrollport.clientWidth > 4);
        await waitForHit(scrollport, x, y);
        assert.equal(pressAt(x, y), scrollport);
        assert.equal(dock.layoutDrag, null);
        window.dispatchEvent(new MouseEvent("mouseup", { clientX: x, clientY: y }));
      });
    }
  });

  describe("when the dock resize handle is double-clicked", () => {
    describe("when the dock is open", () => {
      it("resizes a vertically-oriented dock to the current item's preferred width", async () => {
        attachToDOM(lumine.workspace.getElement());

        const item = {
          element: document.createElement("div"),
          getDefaultLocation() {
            return "left";
          },
          getPreferredWidth() {
            return 142;
          },
          getPreferredHeight() {
            return 122;
          },
        };

        await lumine.workspace.open(item);
        const dock = lumine.workspace.getLeftDock();
        const dockElement = dock.getElement();

        dock.setState({ size: 300 });
        await getNextUpdatePromise();
        assert.equal(dockElement.offsetWidth, 300);
        dockElement
          .querySelector(".lumine-dock-resize-handle")
          .dispatchEvent(new MouseEvent("mousedown", { detail: 2 }));
        await getNextUpdatePromise();

        assert.equal(dockElement.offsetWidth, item.getPreferredWidth());
      });

      it("resizes a bottom dock to the current item's preferred height", async () => {
        const root = lumine.workspace.getElement();
        root.style.height = "700px";
        attachToDOM(root);

        const item = {
          element: document.createElement("div"),
          getDefaultLocation() {
            return "bottom";
          },
          getPreferredWidth() {
            return 122;
          },
          getPreferredHeight() {
            return 142;
          },
        };

        await lumine.workspace.open(item);
        const dock = lumine.workspace.getBottomDock();
        const dockElement = dock.getElement();

        dock.setState({ size: 300 });
        await getNextUpdatePromise();
        assert.equal(dockElement.offsetHeight, 300);
        dockElement
          .querySelector(".lumine-dock-resize-handle")
          .dispatchEvent(new MouseEvent("mousedown", { detail: 2 }));
        await getNextUpdatePromise();

        assert.equal(dockElement.offsetHeight, item.getPreferredHeight());
      });
    });

    describe("when the dock is closed", () => {
      it("does nothing", async () => {
        attachToDOM(lumine.workspace.getElement());

        const item = {
          element: document.createElement("div"),
          getDefaultLocation() {
            return "bottom";
          },
          getPreferredWidth() {
            return 122;
          },
          getPreferredHeight() {
            return 142;
          },
        };

        await lumine.workspace.open(item, { activatePane: false });

        const dockElement = lumine.workspace.getBottomDock().getElement();
        dockElement
          .querySelector(".lumine-dock-resize-handle")
          .dispatchEvent(new MouseEvent("mousedown", { detail: 2 }));
        assert.equal(dockElement.offsetHeight, 0);
        assert.equal(dockElement.querySelector(".lumine-dock-inner").offsetHeight, 0);
        // The content should be masked away.
        assert.equal(dockElement.querySelector(".lumine-dock-mask").offsetHeight, 0);
      });
    });
  });

  describe("when you add an item to an empty dock", () => {
    it("sizes a hidden dock from the first occupied split when the active pane is empty", (testContext) => {
      const dock = lumine.workspace.getLeftDock();
      const active = dock.getActivePane();
      const other = active.splitDown({ activate: false });
      const item = copyableElement("div", ["left"]);
      item.getPreferredWidth = () => 218;
      assert.equal(dock.hasPaneItems(), false);
      other.addItem(item);
      assert.equal(dock.getActivePane(), active);
      assert.equal(dock.isVisible(), false);
      const snapshot = testContext.mock.method(dock.paneContainer, "getPaneItems");
      assert.equal(dock.hasPaneItems(), true);
      assert.equal(dock.getInitialSize(), 218);
      assert.equal(snapshot.mock.callCount(), 0);
      other.removeItem(item);
      assert.equal(dock.hasPaneItems(), false);
      assert.equal(dock.state.size, null);
    });

    describe("when the item has a preferred size", () => {
      it("is takes the preferred size of the item", async () => {
        attachToDOM(lumine.workspace.getElement());

        const createItem = (preferredWidth) => ({
          element: document.createElement("div"),
          getDefaultLocation() {
            return "left";
          },
          getPreferredWidth() {
            return preferredWidth;
          },
        });

        const dock = lumine.workspace.getLeftDock();
        const dockElement = dock.getElement();
        assert.equal(dock.getPaneItems().length, 0);

        const item1 = createItem(111);
        await lumine.workspace.open(item1);

        // It should update the width every time we go from 0 -> 1 items, not just the first.
        assert.equal(dock.isVisible(), true);
        assert.equal(dockElement.offsetWidth, 111);
        dock.destroyActivePane();
        assert.equal(dock.getPaneItems().length, 0);
        assert.equal(dock.isVisible(), false);
        const item2 = createItem(222);
        await lumine.workspace.open(item2);
        assert.equal(dock.isVisible(), true);
        assert.equal(dockElement.offsetWidth, 222);

        // Adding a second shouldn't change the size.
        const item3 = createItem(333);
        await lumine.workspace.open(item3);
        assert.equal(dockElement.offsetWidth, 222);
      });
    });

    describe("when the item has no preferred size", () => {
      it("is still has an explicit size", async () => {
        attachToDOM(lumine.workspace.getElement());

        const item = {
          element: document.createElement("div"),
          getDefaultLocation() {
            return "left";
          },
        };
        const dock = lumine.workspace.getLeftDock();
        assert.equal(dock.getPaneItems().length, 0);

        assert.equal(dock.state.size, null);
        await lumine.workspace.open(item);
        assert.notEqual(dock.state.size, null);
      });
    });
  });

  describe("reserving space for a default item", () => {
    for (const [location, getDock, dimension, preferred] of [
      ["left", "getLeftDock", "offsetWidth", 211],
      ["right", "getRightDock", "offsetWidth", 233],
      ["bottom", "getBottomDock", "offsetHeight", 157],
    ]) {
      it(`reserves the preferred ${location} dock size before adding the item`, () => {
        const root = lumine.workspace.getElement();
        root.style.height = "500px";
        attachToDOM(root);
        const dock = lumine.workspace[getDock]();
        let preferredSize = preferred;
        const item = {
          element: document.createElement("div"),
          getDefaultLocation: () => location,
          getAllowedLocations: () => [location],
          getPreferredWidth: () => (location === "bottom" ? 999 : preferredSize),
          getPreferredHeight: () => (location === "bottom" ? preferredSize : 999),
        };

        dock.reserveSpaceForItem(item);

        assert.deepEqual(dock.getPaneItems(), []);
        assert.equal(dock.isVisible(), true);
        assert.equal(dock.getElement()[dimension], preferred);
        assert.ok(!dock.state.restoring);
        assertLoadingBounds(dock);

        preferredSize += 100;
        dock.getActivePane().addItem(item);

        assert.equal(dock.state.size, preferred);
        assert.equal(dock.getElement()[dimension], preferred);
      });
    }

    for (const [preferredSize, reservedSize] of [
      [undefined, 300],
      [0, 300],
      [45, 100],
    ]) {
      it(`reserves ${reservedSize}px when the preferred size is ${preferredSize}`, () => {
        attachToDOM(lumine.workspace.getElement());
        const dock = lumine.workspace.getLeftDock();

        dock.reserveSpaceForItem({ getPreferredWidth: () => preferredSize });

        assert.equal(dock.state.size, reservedSize);
        assert.equal(dock.getElement().offsetWidth, reservedSize);
      });
    }

    it("retains the existing dock size", () => {
      attachToDOM(lumine.workspace.getElement());
      const dock = lumine.workspace.getLeftDock();
      dock.setState({ size: 417 });

      dock.reserveSpaceForItem({ getPreferredWidth: () => 233 });

      assert.equal(dock.state.size, 417);
      assert.equal(dock.getElement().offsetWidth, 417);
    });

    it("preserves normal visibility changes while the item has not been added", (testContext) => {
      const dock = lumine.workspace.getLeftDock();
      const changed = testContext.mock.fn();
      const subscription = dock.onDidChangeVisible(changed);
      try {
        dock.reserveSpaceForItem({});
        dock.hide();
        dock.show();

        assert.deepEqual(
          changed.mock.calls.map((call) => call.arguments),
          [[true], [false], [true]],
        );
        assert.equal(dock.isVisible(), true);
        assert.ok(!dock.state.restoring);
      } finally {
        subscription.dispose();
      }
    });
  });

  function assertLoadingBounds(dock) {
    const element = dock.getElement();
    const divider = element.querySelector(".lumine-dock-resize-handle");
    const loading = element.querySelector(".dock-loading-layout");
    const panes = element.querySelector("lumine-pane-container");
    assert.equal(getComputedStyle(divider).visibility, "visible");
    assert.equal(getComputedStyle(loading).borderBottomWidth, "1px");
    assert.deepEqual(
      loading.getBoundingClientRect().toJSON(),
      panes.getBoundingClientRect().toJSON(),
    );
  }

  describe("a deserialized dock", () => {
    it("reserves each saved split and shows only its active item while restoring", () => {
      const workspace = lumine.workspace.getElement();
      workspace.style.cssText = "width: 1200px; height: 600px;";
      attachToDOM(workspace);
      const dock = lumine.workspace.getLeftDock();
      function item(title) {
        return {
          element: document.createElement("div"),
          getTitle: () => title,
          getAllowedLocations: () => ["left"],
          serialize: () => ({ deserializer: "DockTestItem", title }),
        };
      }
      const project = dock.getActivePane();
      project.addItem(item("Inactive"));
      project.activateItem(item("Project"));
      const git = project.splitRight({ items: [item("Git")] });
      const navigation = git.splitRight({ items: [item("Navigation")] });
      navigation.splitDown({ items: [item("Outline")] });
      project.setFlexScale(2);
      navigation.setFlexScale(3);
      dock.setState({ size: 500, visible: true });

      const saved = dock.serialize();
      dock.beginInitialRestore(saved);
      assertLoadingBounds(dock);
      const element = dock.getElement();
      const statuses = [...element.querySelectorAll(".dock-loading-layout > .dock-loading")];
      assert.deepEqual(
        statuses.map((status) => status.textContent),
        ["Loading Project…", "Loading Git…", "Loading Navigation…", "Loading Outline…"],
      );
      const [first, second, top, bottom] = statuses.map((status) => status.getBoundingClientRect());
      assert.ok(Math.abs(first.width - 2 * second.width) < 1);
      assert.ok(Math.abs(top.height - 3 * bottom.height) < 1);
      assert.equal(second.left - first.right, 1);
      assert.equal(top.left - second.right, 1);
      assert.equal(bottom.top - top.bottom, 1);
      // Only sibling sections own dividers. An unrelated child must never
      // match the orientation selector, even in a deeply nested split.
      for (const [direction, edge] of [
        ["horizontal", "borderRightWidth"],
        ["vertical", "borderBottomWidth"],
      ]) {
        const layout = element.querySelector(`.dock-loading-layout.${direction}`);
        const other = document.createElement("span");
        layout.prepend(other);
        assert.equal(getComputedStyle(other)[edge], "0px");
        assert.equal(getComputedStyle(other.nextElementSibling)[edge], "1px");
        other.remove();
      }
      assert.equal(getComputedStyle(project.getElement()).visibility, "hidden");
      dock.endInitialRestore();
      assert.equal(element.querySelector(".dock-loading-layout"), null);
      assert.equal(getComputedStyle(project.getElement()).visibility, "visible");
    });

    it("places an older session's single loading status in its active split", () => {
      const workspace = lumine.workspace.getElement();
      workspace.style.height = "500px";
      attachToDOM(workspace);
      const dock = lumine.workspace.getRightDock();
      dock.beginInitialRestore({
        visible: true,
        loading: { message: "Loading Project…" },
        paneContainer: {
          activePaneId: 2,
          root: {
            deserializer: "PaneAxis",
            orientation: "vertical",
            children: [{ id: 1 }, { id: 2 }],
          },
        },
      });
      assertLoadingBounds(dock);
      const statuses = dock.getElement().querySelectorAll(".dock-loading");
      assert.deepEqual(
        [...statuses].map((status) => status.textContent),
        ["Restoring dock…", "Loading Project…"],
      );
      dock.endInitialRestore();
    });

    it("reserves its saved geometry without painting provisional contents", (testContext) => {
      attachToDOM(lumine.workspace.getElement());
      const dock = lumine.workspace.getLeftDock();
      const item = copyableElement("div", ["left"]);
      const contentChanged = testContext.mock.fn();
      dock.onDidChangeContentVisibility(contentChanged);

      dock.beginInitialRestore({ size: 173, visible: true });
      dock.getActivePane().addItem(item);
      dock.activate();

      assert.equal(lumine.workspace.getElement().style.visibility, "");
      assert.equal(dock.isVisible(), true);
      assert.equal(dock.getElement().offsetWidth, 173);
      assert.ok(dock.refs.wrapperElement.classList.contains("lumine-dock-restoring"));
      assert.ok(dock.getElement().querySelector('.dock-loading[role="status"]'));
      assert.equal(dock.isContentVisible(), false);
      assert.equal(contentChanged.mock.callCount(), 0);

      dock.endInitialRestore();

      assert.equal(dock.isVisible(), true);
      assert.equal(dock.getActivePaneItem(), item);
      assert.ok(!dock.refs.wrapperElement.classList.contains("lumine-dock-restoring"));
      assert.equal(dock.getElement().querySelector(".dock-loading"), null);
      assert.equal(dock.isContentVisible(), true);
      assert.deepEqual(
        contentChanged.mock.calls.map((call) => call.arguments),
        [[true]],
      );
    });

    it("defers a package's request to show a saved hidden dock", async () => {
      attachToDOM(lumine.workspace.getElement());
      const dock = lumine.workspace.getLeftDock();
      const item = {
        element: document.createElement("div"),
        getDefaultLocation: () => "left",
      };

      dock.beginInitialRestore({ size: 150, visible: false });
      await lumine.workspace.open(item);

      assert.equal(dock.isVisible(), false);
      assert.ok(dock.refs.wrapperElement.classList.contains("lumine-dock-restoring"));

      dock.endInitialRestore();

      assert.equal(dock.isVisible(), true);
      assert.equal(dock.getActivePaneItem(), item);
      assert.ok(!dock.refs.wrapperElement.classList.contains("lumine-dock-restoring"));
    });

    it("restores the serialized size", async () => {
      attachToDOM(lumine.workspace.getElement());

      const item = {
        element: document.createElement("div"),
        getDefaultLocation() {
          return "left";
        },
        getPreferredWidth() {
          return 122;
        },
        serialize: () => ({ deserializer: "DockTestItem" }),
      };
      lumine.deserializers.add({
        name: "DockTestItem",
        deserialize: () => item,
      });
      const dock = lumine.workspace.getLeftDock();
      const dockElement = dock.getElement();

      await lumine.workspace.open(item);
      dock.setState({ size: 150 });
      assert.equal(dockElement.offsetWidth, 150);
      const serialized = dock.serialize();
      dock.setState({ size: 122 });
      assert.equal(dockElement.offsetWidth, 122);
      dock.destroyActivePane();
      dock.deserialize(serialized, lumine.deserializers);
      assert.equal(dockElement.offsetWidth, 150);
    });

    it("isn't visible if it has no items", async () => {
      attachToDOM(lumine.workspace.getElement());

      const item = {
        element: document.createElement("div"),
        getDefaultLocation() {
          return "left";
        },
        getPreferredWidth() {
          return 122;
        },
      };
      const dock = lumine.workspace.getLeftDock();

      await lumine.workspace.open(item);
      assert.equal(dock.isVisible(), true);
      const serialized = dock.serialize();
      dock.deserialize(serialized, lumine.deserializers);
      assert.equal(dock.getPaneItems().length, 0);
      assert.equal(dock.isVisible(), false);
    });

    it("removes splits whose items do not deserialize", () => {
      const restoredItem = {
        getAllowedLocations: () => ["left"],
        element: document.createElement("div"),
        serialize: () => ({ deserializer: "DockTestItem" }),
      };
      const transientItem = {
        getAllowedLocations: () => ["left"],
        element: document.createElement("div"),
      };
      lumine.deserializers.add({
        name: "DockTestItem",
        deserialize: () => restoredItem,
      });

      const dock = lumine.workspace.getLeftDock();
      const restoredPane = dock.getActivePane();
      restoredPane.addItem(restoredItem);
      restoredPane.splitRight({ items: [transientItem] });
      const serialized = dock.serialize();

      lumine.workspace.getCenter().getActivePane().activate();
      dock.deserialize(serialized, lumine.deserializers);

      assert.equal(dock.getPanes().length, 1);
      assert.deepEqual(dock.getPaneItems(), [restoredItem]);
      assert.equal(lumine.workspace.getActivePaneContainer(), lumine.workspace.getCenter());
    });
  });

  describe("drag handling", () => {
    it("expands docks to match the preferred size of the dragged item", async () => {
      attachToDOM(lumine.workspace.getElement());

      const element = document.createElement("div");
      element.setAttribute("is", "tabs-tab");
      element.item = {
        element,
        getDefaultLocation() {
          return "left";
        },
        getPreferredWidth() {
          return 144;
        },
      };

      const dragEvent = new DragEvent("dragstart");
      Object.defineProperty(dragEvent, "target", { value: element });

      lumine.workspace.getElement().handleDragStart(dragEvent);
      await getNextUpdatePromise();
      assert.equal(lumine.workspace.getLeftDock().refs.wrapperElement.offsetWidth, 144);
    });

    it("does nothing when text nodes are dragged", () => {
      attachToDOM(lumine.workspace.getElement());

      const textNode = document.createTextNode("hello");

      const dragEvent = new DragEvent("dragstart");
      Object.defineProperty(dragEvent, "target", { value: textNode });

      assert.doesNotThrow(() => lumine.workspace.getElement().handleDragStart(dragEvent));
    });

    it("opens an empty dock as a drop target without making it visible", async () => {
      attachToDOM(lumine.workspace.getElement());
      const dock = lumine.workspace.getRightDock();

      const element = document.createElement("div");
      element.setAttribute("is", "tabs-tab");
      element.item = {
        element,
        getDefaultLocation() {
          return "right";
        },
      };

      const dragEvent = new DragEvent("dragstart");
      Object.defineProperty(dragEvent, "target", { value: element });

      lumine.workspace.getElement().handleDragStart(dragEvent);
      await getNextUpdatePromise();

      // The toggle button is offered even though the dock is empty and hidden.
      assert.equal(dock.getPaneItems().length, 0);
      assert.ok(
        dock.refs.toggleButton.element.classList.contains("lumine-dock-toggle-button-visible"),
      );
      assert.ok(!dock.refs.innerElement.classList.contains("lumine-dock-open"));

      dock.handleToggleButtonDragEnter();
      await getNextUpdatePromise();

      // Revealed as a drop target, the dock is open like any other: it takes up layout
      // space and can be hit tested, so the drop lands in it instead of falling through
      // to whatever is underneath. Assert the declared size rather than the measured
      // one — the mask animates open, so measuring here races the transition.
      const maskOf = () => dock.refs.innerElement.querySelector(".lumine-dock-mask");
      assert.ok(dock.refs.innerElement.classList.contains("lumine-dock-open"));
      assert.equal(getComputedStyle(dock.refs.innerElement).position, "static");
      assert.equal(maskOf().style.width, "300px");
      // ...but it is still only a peek: nothing has actually been opened yet.
      assert.equal(dock.isVisible(), false);

      dock.draggedOut();
      await getNextUpdatePromise();
      assert.ok(!dock.refs.innerElement.classList.contains("lumine-dock-open"));
      assert.equal(getComputedStyle(dock.refs.innerElement).position, "absolute");
      assert.equal(maskOf().style.width, "0px");
    });

    it("does not offer a dock outside an item's implicit default location", async () => {
      attachToDOM(lumine.workspace.getElement());
      const leftDock = lumine.workspace.getLeftDock();
      const rightDock = lumine.workspace.getRightDock();
      const element = document.createElement("div");
      element.setAttribute("is", "tabs-tab");
      element.item = {
        element,
        getDefaultLocation: () => "left",
      };
      const dragEvent = new DragEvent("dragstart");
      Object.defineProperty(dragEvent, "target", { value: element });

      lumine.workspace.getElement().handleDragStart(dragEvent);
      await getNextUpdatePromise();

      assert.ok(
        leftDock.refs.toggleButton.element.classList.contains("lumine-dock-toggle-button-visible"),
      );
      assert.ok(
        !rightDock.refs.toggleButton.element.classList.contains(
          "lumine-dock-toggle-button-visible",
        ),
      );
    });

    it("prevents a queued drag from dismissing the next drop target", async (t) => {
      const dock = lumine.workspace.getLeftDock();
      dock.getElement();
      const check = t.mock.method(dock, "pointWithinHoverArea", () => false);
      dock.handleToggleButtonDragEnter();
      dock.handleDrag(new DragEvent("drag", { clientX: 400, clientY: 80 }));
      dock.handleDragEnd();
      dock.handleToggleButtonDragEnter();
      try {
        await new Promise((resolve) => window.requestAnimationFrame(resolve));
        assert.equal(check.mock.callCount(), 0);
        assert.equal(dock.state.showDropTarget, true);
        dock.handleDrag(new DragEvent("drag", { clientX: 10, clientY: 30 }));
        dock.handleDrag(new DragEvent("drag", { clientX: 100, clientY: 40 }));
        await new Promise((resolve) => window.requestAnimationFrame(resolve));
        assert.equal(check.mock.callCount(), 1);
        assert.deepEqual(check.mock.calls[0].arguments, [{ x: 100, y: 40 }, true]);
        assert.equal(dock.state.showDropTarget, false);
      } finally {
        dock.handleDragEnd();
      }
    });

    it("clears an empty dock's drop target when the drop finishes without dragend", async () => {
      const workspaceElement = lumine.workspace.getElement();
      attachToDOM(workspaceElement);
      const sourcePane = lumine.workspace.getLeftDock().getActivePane();
      const targetDock = lumine.workspace.getRightDock();
      const targetPane = targetDock.getActivePane();
      const item = {
        getAllowedLocations: () => ["left", "right"],
        element: document.createElement("div"),
        getDefaultLocation() {
          return "right";
        },
      };
      sourcePane.addItem(item);

      const tab = document.createElement("div");
      tab.setAttribute("is", "tabs-tab");
      tab.item = item;
      const dragEvent = new DragEvent("dragstart");
      Object.defineProperty(dragEvent, "target", { value: tab });

      workspaceElement.handleDragStart(dragEvent);
      targetDock.handleToggleButtonDragEnter();
      assert.ok(targetDock.refs.innerElement.classList.contains("lumine-dock-open"));
      assert.equal(targetDock.isVisible(), false);

      // Dropping a tab can detach its source element before `dragend` reaches
      // window. The workspace's drop cleanup must therefore close the temporary
      // target on its own.
      workspaceElement.handleDrop(new DragEvent("drop"));
      sourcePane.moveItemToPane(item, targetPane);
      targetPane.activateItem(item);
      targetPane.activate();
      await getNextUpdatePromise();

      assert.equal(targetDock.state.draggingItem, null);
      assert.equal(targetDock.state.showDropTarget, false);
      assert.equal(targetDock.isVisible(), true);

      targetDock.setHovered(true);
      await getNextUpdatePromise();
      targetDock.refs.toggleButton.refs.innerElement.click();
      await getNextUpdatePromise();

      assert.equal(targetDock.isVisible(), false);
      assert.ok(!targetDock.refs.innerElement.classList.contains("lumine-dock-open"));

      targetDock.show();
      await getNextUpdatePromise();
      const itemViews = targetPane.getElement().querySelector(":scope > .item-views");
      lumine.commands.dispatch(itemViews, "dock:hide");
      await getNextUpdatePromise();

      assert.equal(targetDock.isVisible(), false);
      assert.ok(!targetDock.refs.innerElement.classList.contains("lumine-dock-open"));
    });

    it("gives an empty dock revealed as a drop target real layout space", async () => {
      attachToDOM(lumine.workspace.getElement());
      const dock = lumine.workspace.getRightDock();
      assert.equal(dock.getPaneItems().length, 0);
      assert.equal(dock.getElement().offsetWidth, 0);

      dock.handleToggleButtonDragEnter();
      await getNextUpdatePromise();

      // The whole point: the dock claims width from the workspace, so the pane inside
      // it is hit testable and the item can be dropped there.
      assert.equal(dock.getElement().offsetWidth, 300);
      assert.equal(dock.getElement().parentElement.offsetWidth, 300);

      dock.draggedOut();
      await getNextUpdatePromise();
      assert.equal(dock.getElement().offsetWidth, 0);
    });

    it("shows and hides a dock without animating it", async () => {
      attachToDOM(lumine.workspace.getElement());
      const dock = lumine.workspace.getRightDock();
      const mask = () => dock.refs.innerElement.querySelector(".lumine-dock-mask");
      const wrapper = () => dock.refs.wrapperElement;

      // Neither the space the dock occupies nor its contents may transition. The dock
      // takes up layout space, so animating the size reflows the workspace on every
      // frame, and callers that open a dock and measure it would read a size
      // mid-animation.
      assert.equal(getComputedStyle(mask()).transitionDuration, "0s");
      assert.equal(getComputedStyle(wrapper()).transitionDuration, "0s");
      assert.equal(getComputedStyle(wrapper()).transform, "none");

      dock.show();
      await getNextUpdatePromise();
      assert.equal(getComputedStyle(mask()).transitionDuration, "0s");
      assert.equal(getComputedStyle(wrapper()).transitionDuration, "0s");
      assert.equal(getComputedStyle(wrapper()).transform, "none");
    });

    it("offers the toggle button for an empty, hidden dock on hover", async () => {
      attachToDOM(lumine.workspace.getElement());
      const dock = lumine.workspace.getRightDock();

      assert.equal(dock.getPaneItems().length, 0);
      assert.equal(dock.isVisible(), false);
      assert.ok(
        !dock.refs.toggleButton.element.classList.contains("lumine-dock-toggle-button-visible"),
      );

      dock.setHovered(true);
      await getNextUpdatePromise();
      assert.ok(
        dock.refs.toggleButton.element.classList.contains("lumine-dock-toggle-button-visible"),
      );
    });
  });
});
