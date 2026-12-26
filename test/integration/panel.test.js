const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const Panel = require("../../src/panel");

describe("Panel", () => {
  class TestPanelItem {
    getElement() {
      if (!this.element) {
        this.element = document.createElement("div");
        this.element.tabIndex = -1;
        this.element.className = "test-root";
      }
      return this.element;
    }
  }

  it("adds the item's element as a child of the panel", () => {
    const panel = new Panel({ item: new TestPanelItem() }, lumine.views);
    const element = panel.getElement();
    assert.equal(element.tagName.toLowerCase(), "lumine-panel");
    assert.equal(element.firstChild, panel.getItem().getElement());
  });

  describe("destroying the panel", () => {
    it("removes the element when the panel is destroyed", () => {
      const panel = new Panel({ item: new TestPanelItem() }, lumine.views);
      const element = panel.getElement();
      const testContent = document.getElementById("test-content");
      testContent.appendChild(element);

      assert.equal(element.parentNode, testContent);
      panel.destroy();
      assert.notEqual(element.parentNode, testContent);
    });

    it("does not try to remove the element twice", () => {
      const item = new TestPanelItem();
      const panel = new Panel({ item }, lumine.views);
      const element = panel.getElement();
      const testContent = document.getElementById("test-content");
      testContent.appendChild(element);

      item.getElement().focus();
      assert.equal(item.getElement().ownerDocument.activeElement, item.getElement());

      // Avoid this error:
      //   NotFoundError: Failed to execute 'remove' on 'Element':
      //   The node to be removed is no longer a child of this node.
      //   Perhaps it was moved in a 'blur' event handler?
      item.getElement().addEventListener("blur", () => panel.destroy());
      panel.destroy();
    });
  });

  describe("changing panel visibility", () => {
    it("notifies observers added with onDidChangeVisible", (t) => {
      const panel = new Panel({ item: new TestPanelItem() }, lumine.views);

      const spy = t.mock.fn();
      panel.onDidChangeVisible(spy);

      panel.hide();
      assert.equal(panel.isVisible(), false);
      assert.ok(
        spy.mock.calls.some((call) =>
          require("node:util").isDeepStrictEqual(call.arguments, [false]),
        ),
      );
      spy.mock.resetCalls();

      panel.show();
      assert.equal(panel.isVisible(), true);
      assert.ok(
        spy.mock.calls.some((call) =>
          require("node:util").isDeepStrictEqual(call.arguments, [true]),
        ),
      );

      panel.destroy();
      assert.equal(panel.isVisible(), false);
      assert.ok(
        spy.mock.calls.some((call) =>
          require("node:util").isDeepStrictEqual(call.arguments, [false]),
        ),
      );
    });

    it("marks and hides a panel created with visible: false", () => {
      const panel = new Panel({ visible: false, item: new TestPanelItem() }, lumine.views);
      const element = panel.getElement();
      globalThis.attachToDOM(element);

      assert.equal(element.hasAttribute("data-panel-hidden"), true);
      assert.equal(getComputedStyle(element).display, "none");
    });

    it("keeps the visibility attribute in sync when a panel is hidden, shown or destroyed", () => {
      const panel = new Panel({ item: new TestPanelItem() }, lumine.views);
      const element = panel.getElement();
      globalThis.attachToDOM(element);
      assert.equal(element.hasAttribute("data-panel-hidden"), false);
      assert.notEqual(getComputedStyle(element).display, "none");

      panel.hide();
      assert.equal(element.hasAttribute("data-panel-hidden"), true);
      assert.equal(getComputedStyle(element).display, "none");

      panel.show();
      assert.equal(element.hasAttribute("data-panel-hidden"), false);
      assert.notEqual(getComputedStyle(element).display, "none");

      panel.destroy();
      assert.equal(element.hasAttribute("data-panel-hidden"), true);
    });
  });

  describe("when a class name is specified", () => {
    it("initially renders panel created with visible: false", () => {
      const panel = new Panel(
        { className: "some classes", item: new TestPanelItem() },
        lumine.views,
      );
      const element = panel.getElement();

      assert.ok(element.classList.contains("some"));
      assert.ok(element.classList.contains("classes"));
    });
  });

  describe("creating an lumine-panel via markup", () => {
    it("does not throw an error", () => {
      document.createElement("lumine-panel");
    });
  });
});
