const { describe, beforeEach, it } = require("node:test");
const assert = require("node:assert/strict");
("use strict");

const Panel = require("../../src/panel");
const PanelContainer = require("../../src/panel-container");

describe("PanelContainer", () => {
  let container;

  class TestPanelItem {}

  beforeEach(() => {
    container = new PanelContainer({ viewRegistry: lumine.views });
  });

  it("presents panels registered before its lazy DOM is created", () => {
    const item = document.createElement("div");
    const panel = new Panel({ item }, lumine.views);
    container.addPanel(panel);
    const element = container.getElement();
    assert.equal(element.children.length, 1);
    assert.equal(element.firstElementChild, panel.getElement());
    assert.equal(element.contains(item), true);
    panel.destroy();
    assert.equal(element.children.length, 0);
  });

  describe("::addPanel(panel)", () => {
    it("emits an onDidAddPanel event with the index the panel was inserted at", (t) => {
      const addPanelSpy = t.mock.fn();
      container.onDidAddPanel(addPanelSpy);

      const panel1 = new Panel({ item: new TestPanelItem() }, lumine.views);
      container.addPanel(panel1);
      assert.ok(
        addPanelSpy.mock.calls.some((call) =>
          require("node:util").isDeepStrictEqual(call.arguments, [{ panel: panel1, index: 0 }]),
        ),
      );

      const panel2 = new Panel({ item: new TestPanelItem() }, lumine.views);
      container.addPanel(panel2);
      assert.ok(
        addPanelSpy.mock.calls.some((call) =>
          require("node:util").isDeepStrictEqual(call.arguments, [{ panel: panel2, index: 1 }]),
        ),
      );
    });
  });

  describe("when a panel is destroyed", () => {
    it("emits an onDidRemovePanel event with the index of the removed item", (t) => {
      const removePanelSpy = t.mock.fn();
      container.onDidRemovePanel(removePanelSpy);

      const panel1 = new Panel({ item: new TestPanelItem() }, lumine.views);
      container.addPanel(panel1);
      const panel2 = new Panel({ item: new TestPanelItem() }, lumine.views);
      container.addPanel(panel2);

      assert.equal(removePanelSpy.mock.callCount(), 0);

      panel2.destroy();
      assert.ok(
        removePanelSpy.mock.calls.some((call) =>
          require("node:util").isDeepStrictEqual(call.arguments, [{ panel: panel2, index: 1 }]),
        ),
      );

      panel1.destroy();
      assert.ok(
        removePanelSpy.mock.calls.some((call) =>
          require("node:util").isDeepStrictEqual(call.arguments, [{ panel: panel1, index: 0 }]),
        ),
      );
    });
  });

  describe("::destroy()", () => {
    it("destroys the container and all of its panels", () => {
      const destroyedPanels = [];

      const panel1 = new Panel({ item: new TestPanelItem() }, lumine.views);
      panel1.onDidDestroy(() => {
        destroyedPanels.push(panel1);
      });
      container.addPanel(panel1);

      const panel2 = new Panel({ item: new TestPanelItem() }, lumine.views);
      panel2.onDidDestroy(() => {
        destroyedPanels.push(panel2);
      });
      container.addPanel(panel2);

      container.destroy();

      assert.equal(container.getPanels().length, 0);
      assert.deepEqual(destroyedPanels, [panel1, panel2]);
    });
  });

  describe("panel priority", () => {
    describe("left / top panel container", () => {
      let initialPanel;
      beforeEach(() => {
        // 'left' logic is the same as 'top'
        container = new PanelContainer({ location: "left" });
        initialPanel = new Panel({ item: new TestPanelItem() }, lumine.views);
        container.addPanel(initialPanel);
      });

      describe("when a panel with low priority is added", () => {
        it("is inserted at the beginning of the list", (t) => {
          const addPanelSpy = t.mock.fn();
          container.onDidAddPanel(addPanelSpy);
          const panel = new Panel({ item: new TestPanelItem(), priority: 0 }, lumine.views);
          container.addPanel(panel);

          assert.ok(
            addPanelSpy.mock.calls.some((call) =>
              require("node:util").isDeepStrictEqual(call.arguments, [{ panel, index: 0 }]),
            ),
          );
          assert.equal(container.getPanels()[0], panel);
        });
      });

      describe("when a panel with priority between two other panels is added", () => {
        it("is inserted at the between the two panels", (t) => {
          const addPanelSpy = t.mock.fn();
          let panel = new Panel({ item: new TestPanelItem(), priority: 1000 }, lumine.views);
          container.addPanel(panel);

          container.onDidAddPanel(addPanelSpy);
          panel = new Panel({ item: new TestPanelItem(), priority: 101 }, lumine.views);
          container.addPanel(panel);

          assert.ok(
            addPanelSpy.mock.calls.some((call) =>
              require("node:util").isDeepStrictEqual(call.arguments, [{ panel, index: 1 }]),
            ),
          );
          assert.equal(container.getPanels()[1], panel);
        });
      });
    });

    describe("right / bottom panel container", () => {
      let initialPanel;
      beforeEach(() => {
        // 'bottom' logic is the same as 'right'
        container = new PanelContainer({ location: "right" });
        initialPanel = new Panel({ item: new TestPanelItem() }, lumine.views);
        container.addPanel(initialPanel);
      });

      describe("when a panel with high priority is added", () => {
        it("is inserted at the beginning of the list", (t) => {
          const addPanelSpy = t.mock.fn();
          container.onDidAddPanel(addPanelSpy);
          const panel = new Panel({ item: new TestPanelItem(), priority: 1000 }, lumine.views);
          container.addPanel(panel);

          assert.ok(
            addPanelSpy.mock.calls.some((call) =>
              require("node:util").isDeepStrictEqual(call.arguments, [{ panel, index: 0 }]),
            ),
          );
          assert.equal(container.getPanels()[0], panel);
        });
      });

      describe("when a panel with low priority is added", () => {
        it("is inserted at the end of the list", (t) => {
          const addPanelSpy = t.mock.fn();
          container.onDidAddPanel(addPanelSpy);
          const panel = new Panel({ item: new TestPanelItem(), priority: 0 }, lumine.views);
          container.addPanel(panel);

          assert.ok(
            addPanelSpy.mock.calls.some((call) =>
              require("node:util").isDeepStrictEqual(call.arguments, [{ panel, index: 1 }]),
            ),
          );
          assert.equal(container.getPanels()[1], panel);
        });
      });
    });
  });
});
