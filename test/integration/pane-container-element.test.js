const { describe, it, beforeEach } = require("node:test");
const assert = require("node:assert/strict");
const { copyableElement } = require("../../spec/helpers/pane-item-fixtures");
const { waitForFrames } = require("../../spec/helpers/async-spec-helpers");
const PaneContainer = require("../../src/pane-container");
const PaneAxis = require("../../src/pane-axis");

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
        assert.ok(
          document.addEventListener.mock.calls.some((call) =>
            require("node:util").isDeepStrictEqual(call.arguments, [
              "mousemove",
              element.resizePane,
            ]),
          ),
        );
        assert.ok(
          document.addEventListener.mock.calls.some((call) =>
            require("node:util").isDeepStrictEqual(call.arguments, [
              "mouseup",
              element.resizeStopped,
            ]),
          ),
        );
        assert.equal(element.resizeStopped.mock.callCount(), 0);
        container.destroy();
        assert.equal(element.resizeStopped.mock.callCount(), 1);
        assert.ok(
          document.removeEventListener.mock.calls.some((call) =>
            require("node:util").isDeepStrictEqual(call.arguments, [
              "mousemove",
              element.resizePane,
            ]),
          ),
        );
        assert.ok(
          document.removeEventListener.mock.calls.some((call) =>
            require("node:util").isDeepStrictEqual(call.arguments, [
              "mouseup",
              element.resizeStopped,
            ]),
          ),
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
