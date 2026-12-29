const { describe, it, beforeEach } = require("node:test");
const assert = require("node:assert/strict");
const { copyableElement } = require("../../../spec/helpers/pane-item-fixtures");
const { waitForFrames } = require("../../../spec/helpers/async-spec-helpers");
const enableScrollMotion = require("../../../spec/helpers/enable-scroll-motion");
const PaneContainer = require("../../../src/workspace/panes/pane-container");
const PaneAxis = require("../../../src/workspace/panes/pane-axis");

const params = {
  location: "center",
  config: lumine.config,
  confirm: lumine.window.confirm.bind(lumine.window),
  viewRegistry: lumine.views,
  applicationDelegate: lumine.applicationDelegate,
};

describe("PaneContainerElement", function () {
  describe("when panes are added or removed", function () {
    it("inserts or removes resize elements", function () {
      const childTagNames = () =>
        Array.from(paneAxisElement.children).map((child) => child.nodeName.toLowerCase());

      const paneAxis = new PaneAxis({}, lumine.views);
      var paneAxisElement = paneAxis.getElement();

      assert.deepEqual(childTagNames(), []);

      paneAxis.addChild(new PaneAxis({}, lumine.views));
      assert.deepEqual(childTagNames(), ["lumine-pane-axis"]);

      paneAxis.addChild(new PaneAxis({}, lumine.views));
      assert.deepEqual(childTagNames(), [
        "lumine-pane-axis",
        "lumine-pane-resize-handle",
        "lumine-pane-axis",
      ]);

      paneAxis.addChild(new PaneAxis({}, lumine.views));
      assert.deepEqual(childTagNames(), [
        "lumine-pane-axis",
        "lumine-pane-resize-handle",
        "lumine-pane-axis",
        "lumine-pane-resize-handle",
        "lumine-pane-axis",
      ]);

      paneAxis.removeChild(paneAxis.getChildren()[2]);
      assert.deepEqual(childTagNames(), [
        "lumine-pane-axis",
        "lumine-pane-resize-handle",
        "lumine-pane-axis",
      ]);
    });

    it("transfers focus to the next pane if a focused pane is removed", function () {
      const container = new PaneContainer(params);
      const containerElement = container.getElement();
      const leftPane = container.getActivePane();
      const leftPaneElement = leftPane.getElement();
      const rightPane = leftPane.splitRight();
      const rightPaneElement = rightPane.getElement();

      globalThis.attachToDOM(containerElement);
      rightPaneElement.focus();
      assert.equal(document.activeElement, rightPaneElement);

      rightPane.destroy();
      assert.ok(containerElement.classList.contains("panes"));
      assert.equal(document.activeElement, leftPaneElement);
    });

    it("transfers focus to the surviving pane's active view when the focused pane is closed", function () {
      const container = new PaneContainer(params);
      const containerElement = container.getElement();
      const leftPane = container.getActivePane();
      const leftItem = copyableElement("div");
      leftItem.tabIndex = -1;
      leftPane.addItem(leftItem);
      const rightPane = leftPane.splitRight();
      const rightItem = copyableElement("div");
      rightItem.tabIndex = -1;
      rightPane.addItem(rightItem);

      globalThis.attachToDOM(containerElement);
      rightItem.focus();
      assert.equal(document.activeElement, rightItem);

      rightPane.destroy();
      assert.equal(document.activeElement, leftItem);
      assert.equal(leftPane.isFocused(), true);
    });

    it("keeps focus in the surviving pane when its view cannot take focus", function () {
      // A view whose root is a plain unfocusable element -- `focus()` on it is
      // a silent no-op. The pane element itself (tabindex -1) has to take
      // focus instead, or the reparent that collapses the axis leaves nothing
      // in the workspace focused at all.
      const container = new PaneContainer(params);
      const containerElement = container.getElement();
      const leftPane = container.getActivePane();
      const unfocusableItem = copyableElement("div");
      leftPane.addItem(unfocusableItem);
      const rightPane = leftPane.splitRight();
      const rightItem = copyableElement("div");
      rightItem.tabIndex = -1;
      rightPane.addItem(rightItem);

      globalThis.attachToDOM(containerElement);
      rightItem.focus();
      assert.equal(document.activeElement, rightItem);

      rightPane.destroy();
      assert.equal(document.activeElement, leftPane.getElement());
      assert.equal(leftPane.isFocused(), true);
    });
  });

  describe("when a pane is split", () => {
    it("resizes visible items and their embedded editors without visiting hidden tabs", (t) => {
      const container = new PaneContainer(params);
      t.after(() => container.destroy());
      const pane = container.getActivePane();
      const element = container.getElement();
      element.style.cssText = "width: 800px; height: 360px";
      globalThis.attachToDOM(element);
      const inactive = lumine.workspace.buildTextEditor();
      const active = lumine.workspace.buildTextEditor();
      const embedded = lumine.workspace.buildTextEditor({ mini: true });
      t.after(() => embedded.destroy());
      const panel = document.createElement("div");
      panel.append(embedded.getElement());
      pane.activateItem(inactive);
      pane.activateItem(active);
      const hidden = t.mock.method(inactive.getElement().component, "didResize");
      const visible = t.mock.method(active.getElement().component, "didResize");
      const nested = t.mock.method(embedded.getElement().component, "didResize");

      const sibling = pane.splitRight({ activate: false, items: [panel] });
      assert.equal(hidden.mock.callCount(), 0);
      assert.ok(visible.mock.callCount() > 0);
      assert.ok(nested.mock.callCount() > 0);
      visible.mock.resetCalls();
      sibling.destroy();
      assert.equal(hidden.mock.callCount(), 0);
      assert.equal(visible.mock.callCount(), 1);
    });

    it("preserves focus taken by another control during a split", (t) => {
      const container = new PaneContainer(params);
      t.after(() => container.destroy());
      const element = container.getElement();
      element.style.cssText = "width: 800px; height: 360px";
      const other = document.createElement("input");
      globalThis.attachToDOM(element);
      globalThis.attachToDOM(other);
      const pane = container.getActivePane();
      const editor = lumine.workspace.buildTextEditor();
      pane.activateItem(editor, { activatePane: true });
      assert.ok(editor.getElement().contains(document.activeElement));
      const view = editor.getElement().component;
      const resize = view.didResize.bind(view);
      let moved = false;
      t.mock.method(view, "didResize", () => {
        resize();
        if (!moved) {
          moved = true;
          other.focus();
        }
      });

      pane.splitRight({ activate: false });

      assert.ok(moved);
      assert.ok(document.activeElement === other);
    });

    it("reveals the current text at the new width after a hidden tab changed parents", async (t) => {
      enableScrollMotion(t);
      const container = new PaneContainer(params);
      t.after(() => container.destroy());
      const element = container.getElement();
      element.style.cssText = "width: 800px; height: 360px";
      globalThis.attachToDOM(element);
      const pane = container.getActivePane();
      const editor = lumine.workspace.buildTextEditor();
      editor.setText("initial\n".repeat(180));
      editor.update({ smoothScrolling: true, wheelScrollMultiplier: 1, wheelScrollDuration: 120 });
      const other = lumine.workspace.buildTextEditor();
      const input = document.createElement("input");
      globalThis.attachToDOM(input);
      pane.activateItem(editor);
      const view = editor.getElement();
      view.setUpdatedSynchronously(false);
      const component = view.component;
      const width = () => component.refs.clientContainer.offsetWidth;
      await waitForFrames(() => component.visible && width() > 0 && component.nativeScroll, {
        description: "native editor before a split",
      });
      const full = width();
      const top = 70 * component.getLineHeight();
      view.setScrollTop(top);
      await waitForFrames(() => editor.getFirstVisibleScreenRow() === 70);
      input.focus();
      const resize = t.mock.method(component, "didResize");
      let sibling;
      for (const action of ["split", "collapse"]) {
        pane.activateItem(other);
        await waitForFrames(() => !component.isVisible(), { description: "hidden editor" });
        assert.ok(view.hasAttribute("data-pane-layout-inactive"));
        resize.mock.resetCalls();
        if (action === "split") sibling = pane.splitRight({ activate: false });
        else sibling.destroy();
        assert.equal(resize.mock.callCount(), 0);
        await editor.setTextInBufferRange(
          [
            [71, 0],
            [71, 7],
          ],
          action,
        );
        pane.activateItem(editor);
        await waitForFrames(
          () => component.visible && component.getClientContainerWidth() === width(),
        );
        assert.ok(action === "split" ? width() < full : width() === full);
        assert.equal(view.getScrollTop(), top);
        assert.equal(component.lineComponentForRow(71)?.element.textContent, action);
        assert.ok(document.activeElement === input);
      }
    });

    it("still measures an unrelated editor moved during a pane layout", (t) => {
      const container = new PaneContainer(params);
      t.after(() => container.destroy());
      const parent = document.createElement("div");
      const destination = document.createElement("div");
      parent.append(destination);
      globalThis.attachToDOM(parent);
      globalThis.attachToDOM(container.getElement());
      const editor = lumine.workspace.buildTextEditor();
      const other = lumine.workspace.buildTextEditor({ mini: true });
      t.after(() => other.destroy());
      const pane = container.getActivePane();
      pane.activateItem(editor);
      const outer = editor.getElement().component;
      const move = outer.didMove.bind(outer);
      const independent = other.getElement();
      parent.append(independent);
      const resize = t.mock.method(independent.component, "didResize");
      t.mock.method(outer, "didMove", () => {
        destination.moveBefore(independent, null);
        move();
      });

      pane.splitRight({ activate: false });

      assert.equal(resize.mock.callCount(), 1);
    });

    it("builds appropriately-oriented lumine-pane-axis elements", function () {
      const container = new PaneContainer(params);
      const containerElement = container.getElement();

      const pane1 = container.getActivePane();
      const pane2 = pane1.splitRight();
      const pane3 = pane2.splitDown();

      const horizontalPanes = containerElement.querySelectorAll(
        "lumine-pane-container > lumine-pane-axis.horizontal > lumine-pane",
      );
      assert.equal(horizontalPanes.length, 1);
      assert.equal(horizontalPanes[0], pane1.getElement());

      let verticalPanes = containerElement.querySelectorAll(
        "lumine-pane-container > lumine-pane-axis.horizontal > lumine-pane-axis.vertical > lumine-pane",
      );
      assert.equal(verticalPanes.length, 2);
      assert.equal(verticalPanes[0], pane2.getElement());
      assert.equal(verticalPanes[1], pane3.getElement());

      pane1.destroy();
      verticalPanes = containerElement.querySelectorAll(
        "lumine-pane-container > lumine-pane-axis.vertical > lumine-pane",
      );
      assert.equal(verticalPanes.length, 2);
      assert.equal(verticalPanes[0], pane2.getElement());
      assert.equal(verticalPanes[1], pane3.getElement());
    });
  });

  describe("resize handle hit testing", () => {
    for (const orientation of ["horizontal", "vertical"]) {
      it(`keeps the ${orientation} split grip 5px wide beside a scrollbar`, async () => {
        const workspace = lumine.workspace;
        const root = workspace.getElement();
        root.style.cssText = "position: fixed; left: 0; top: 0; width: 800px; height: 500px;";
        globalThis.attachToDOM(root);

        const sideBySide = orientation === "horizontal";
        const pane = workspace.getCenter().getActivePane();
        const item = copyableElement("div", ["center"]);
        item.style.zIndex = "1";
        const context = item.appendChild(document.createElement("div"));
        context.style.cssText = sideBySide
          ? "position: absolute; inset: 40px 0 auto; height: 100px; isolation: isolate;"
          : "position: absolute; inset: 0 auto 0 40px; width: 100px; isolation: isolate;";
        const scrollport = context.appendChild(document.createElement("div"));
        scrollport.style.cssText = "position: absolute; inset: 0; overflow: auto;";
        const content = scrollport.appendChild(document.createElement("div"));
        content.style[sideBySide ? "height" : "width"] = "2000px";
        pane.activateItem(item);
        if (sideBySide) pane.splitRight({ activate: false });
        else pane.splitDown({ activate: false });

        const controller = lumine.scrollbars.attach(scrollport, {
          kind: "panel",
          layout: "overlay",
          policy: "always",
          horizontal: !sideBySide,
          vertical: sideBySide,
        });
        try {
          const track = (sideBySide ? controller.vertical : controller.horizontal).element;
          const handle = pane.getElement().nextElementSibling;
          await waitForFrames(() => track.classList.contains("is-scrollable"), {
            frames: 30,
            description: "split pane scrollbar geometry",
          });

          const divider = handle.getBoundingClientRect();
          const rail = track.getBoundingClientRect();
          const seam = sideBySide ? divider.left : divider.top;
          const railPoint = (sideBySide ? rail.right : rail.bottom) - 5;
          const railStart = sideBySide ? rail.top : rail.left;
          const alongRail = (railStart + (sideBySide ? rail.bottom : rail.right)) / 2;
          const hit = (across, along) =>
            sideBySide
              ? document.elementFromPoint(across, along)
              : document.elementFromPoint(along, across);
          assert.equal(track.contains(hit(railPoint, alongRail)), true);
          assert.equal(hit(seam - 1, alongRail), handle);

          const awayFromRail = railStart - 8;
          const gripSize = sideBySide ? "width" : "height";
          assert.equal(getComputedStyle(handle, "::before")[gripSize], "5px");
          assert.equal(hit(seam - 2, awayFromRail), handle);
          assert.equal(hit(seam + 2, awayFromRail), handle);
          assert.notEqual(hit(seam - 4, awayFromRail), handle);
          assert.notEqual(hit(seam + 4, awayFromRail), handle);
        } finally {
          controller.dispose();
        }
      });
    }
  });

  describe("when the resize element is dragged ", function () {
    let [container, containerElement] = [];

    beforeEach(function () {
      container = new PaneContainer(params);
      containerElement = container.getElement();
      document.querySelector("#test-content").appendChild(containerElement);
    });

    const dragElementToPosition = function (element, clientX) {
      element.dispatchEvent(
        new MouseEvent("mousedown", {
          view: window,
          bubbles: true,
          button: 0,
          buttons: 1,
          clientX: element.getBoundingClientRect().left,
        }),
      );

      element.dispatchEvent(
        new MouseEvent("mousemove", {
          view: window,
          bubbles: true,
          clientX,
          buttons: 1,
        }),
      );

      element.dispatchEvent(
        new MouseEvent("mouseup", {
          view: window,
          bubbles: true,
          button: 0,
          buttons: 0,
          clientX,
        }),
      );
    };

    const getElementWidth = (element) => element.getBoundingClientRect().width;

    const expectPaneScale = (...pairs) =>
      (() => {
        const result = [];
        for (let [pane, expectedFlexScale] of pairs) {
          result.push(
            assert.ok(Math.abs(pane.getFlexScale() - expectedFlexScale) < 0.5 * 10 ** -0.1),
          );
        }
        return result;
      })();

    const getResizeElement = (i) =>
      containerElement.querySelectorAll("lumine-pane-resize-handle")[i];

    const getPaneElement = (i) => containerElement.querySelectorAll("lumine-pane")[i];

    it("ends a split resize when a control consumes the final mouseup", () => {
      container.getActivePane().splitRight();
      const handle = getResizeElement(0);
      const x = handle.getBoundingClientRect().left;
      handle.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, clientX: x, buttons: 1 }));
      try {
        assert.ok(handle.layoutDrag);
        handle.dispatchEvent(
          new MouseEvent("mouseup", { bubbles: true, clientX: x, button: 2, buttons: 1 }),
        );
        assert.ok(handle.layoutDrag);
        handle.addEventListener("mouseup", (event) => event.stopPropagation(), { once: true });
        handle.dispatchEvent(new MouseEvent("mouseup", { bubbles: true, clientX: x }));
        assert.ok(!handle.layoutDrag);
        assert.equal(handle.querySelector(".lumine-pane-cursor-overlay"), null);
      } finally {
        handle.resizeStopped(false);
      }
    });

    it("adds and removes panes in the direction that the pane is being dragged", async function () {
      const leftPane = container.getActivePane();
      expectPaneScale([leftPane, 1]);

      const middlePane = leftPane.splitRight();
      expectPaneScale([leftPane, 1], [middlePane, 1]);

      dragElementToPosition(getResizeElement(0), getElementWidth(getPaneElement(0)) / 2);
      expectPaneScale([leftPane, 0.5], [middlePane, 1.5]);

      const rightPane = middlePane.splitRight();
      expectPaneScale([leftPane, 0.5], [middlePane, 1.5], [rightPane, 1]);

      dragElementToPosition(
        getResizeElement(1),
        getElementWidth(getPaneElement(0)) + getElementWidth(getPaneElement(1)) / 2,
      );
      expectPaneScale([leftPane, 0.5], [middlePane, 0.75], [rightPane, 1.75]);

      await middlePane.close();
      expectPaneScale([leftPane, 0.44], [rightPane, 1.55]);

      await leftPane.close();
      expectPaneScale([rightPane, 1]);
    });

    it("reveals collapsed neighbors when the only expanded pane closes", async () => {
      const left = container.getActivePane();
      const middle = left.splitRight();
      const right = middle.splitRight();
      const bounds = containerElement.getBoundingClientRect();
      dragElementToPosition(getResizeElement(0), bounds.left - 100);
      dragElementToPosition(getResizeElement(1), bounds.right + 100);
      assert.equal(left.getFlexScale(), 0);
      assert.equal(right.getFlexScale(), 0);

      await middle.close();

      assert.equal(left.getFlexScale(), 1);
      assert.equal(right.getFlexScale(), 1);
      for (const pane of [left, right])
        assert.ok(Math.abs(getElementWidth(pane.getElement()) - bounds.width / 2) <= 1);
    });

    it("splits or closes panes in orthogonal direction that the pane is being dragged", async function () {
      const leftPane = container.getActivePane();
      expectPaneScale([leftPane, 1]);

      const rightPane = leftPane.splitRight();
      expectPaneScale([leftPane, 1], [rightPane, 1]);

      dragElementToPosition(getResizeElement(0), getElementWidth(getPaneElement(0)) / 2);
      expectPaneScale([leftPane, 0.5], [rightPane, 1.5]);

      // dynamically split pane, pane's flexScale will become to 1
      const lowerPane = leftPane.splitDown();
      expectPaneScale([lowerPane, 1], [leftPane, 1], [leftPane.getParent(), 0.5]);

      // dynamically close pane, the pane's flexscale will recover to origin value
      await lowerPane.close();

      expectPaneScale([leftPane, 0.5], [rightPane, 1.5]);
    });

    describe("when the pane is detached", () => {
      let element;

      beforeEach((t) => {
        container.getActivePane().splitRight();
        element = getResizeElement(0);

        t.mock.method(document, "addEventListener");
        t.mock.method(document, "removeEventListener");
        t.mock.method(element, "resizeStopped");

        element.dispatchEvent(
          new MouseEvent("mousedown", {
            view: window,
            bubbles: true,
            button: 0,
          }),
        );
      });

      it("unsubscribes from mouse events", function () {
        globalThis.assertCalledWith(
          document.addEventListener,
          "mousemove",
          element.resizePane,
          true,
        );
        globalThis.assertCalledWith(
          document.addEventListener,
          "mouseup",
          element.resizeStopped,
          true,
        );
        assert.equal(element.resizeStopped.mock.callCount(), 0);
        container.destroy();
        assert.equal(element.resizeStopped.mock.callCount(), 1);
        globalThis.assertCalledWith(
          document.removeEventListener,
          "mousemove",
          element.resizePane,
          true,
        );
        globalThis.assertCalledWith(
          document.removeEventListener,
          "mouseup",
          element.resizeStopped,
          true,
        );
        assert.equal(element.layoutDrag, null);
      });
    });

    it("does not throw an error when resized to fit content in a detached state", function () {
      container.getActivePane().splitRight();
      const element = getResizeElement(0);
      element.remove();
      assert.doesNotThrow(() => element.resizeToFitContent());
    });
  });

  describe("pane resizing", function () {
    let [leftPane, rightPane] = [];

    beforeEach(function () {
      const container = new PaneContainer(params);
      leftPane = container.getActivePane();
      rightPane = leftPane.splitRight();
    });

    describe("when pane:increase-size is triggered", () => {
      it("increases the size of the pane", function () {
        assert.equal(leftPane.getFlexScale(), 1);
        assert.equal(rightPane.getFlexScale(), 1);

        lumine.commands.dispatch(leftPane.getElement(), "pane:increase-size");
        assert.equal(leftPane.getFlexScale(), 1.1);
        assert.equal(rightPane.getFlexScale(), 1);

        lumine.commands.dispatch(rightPane.getElement(), "pane:increase-size");
        assert.equal(leftPane.getFlexScale(), 1.1);
        assert.equal(rightPane.getFlexScale(), 1.1);
      });
    });

    describe("when pane:decrease-size is triggered", () => {
      it("decreases the size of the pane", function () {
        assert.equal(leftPane.getFlexScale(), 1);
        assert.equal(rightPane.getFlexScale(), 1);

        lumine.commands.dispatch(leftPane.getElement(), "pane:decrease-size");
        assert.equal(leftPane.getFlexScale(), 1 / 1.1);
        assert.equal(rightPane.getFlexScale(), 1);

        lumine.commands.dispatch(rightPane.getElement(), "pane:decrease-size");
        assert.equal(leftPane.getFlexScale(), 1 / 1.1);
        assert.equal(rightPane.getFlexScale(), 1 / 1.1);
      });
    });
  });

  describe("when only a single pane is present", function () {
    let [singlePane] = [];

    beforeEach(function () {
      const container = new PaneContainer(params);
      singlePane = container.getActivePane();
    });

    describe("when pane:increase-size is triggered", () => {
      it("does not increases the size of the pane", function () {
        assert.equal(singlePane.getFlexScale(), 1);

        lumine.commands.dispatch(singlePane.getElement(), "pane:increase-size");
        assert.equal(singlePane.getFlexScale(), 1);

        lumine.commands.dispatch(singlePane.getElement(), "pane:increase-size");
        assert.equal(singlePane.getFlexScale(), 1);
      });
    });

    describe("when pane:decrease-size is triggered", () => {
      it("does not decreases the size of the pane", function () {
        assert.equal(singlePane.getFlexScale(), 1);

        lumine.commands.dispatch(singlePane.getElement(), "pane:decrease-size");
        assert.equal(singlePane.getFlexScale(), 1);

        lumine.commands.dispatch(singlePane.getElement(), "pane:decrease-size");
        assert.equal(singlePane.getFlexScale(), 1);
      });
    });
  });
});
