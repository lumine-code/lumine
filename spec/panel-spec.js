const Panel = require("../src/panel");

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
    expect(element.tagName.toLowerCase()).toBe("lumine-panel");
    expect(element.firstChild).toBe(panel.getItem().getElement());
  });

  describe("destroying the panel", () => {
    it("removes the element when the panel is destroyed", () => {
      const panel = new Panel({ item: new TestPanelItem() }, lumine.views);
      const element = panel.getElement();
      const jasmineContent = document.getElementById("jasmine-content");
      jasmineContent.appendChild(element);

      expect(element.parentNode).toBe(jasmineContent);
      panel.destroy();
      expect(element.parentNode).not.toBe(jasmineContent);
    });

    it("does not try to remove the element twice", () => {
      const item = new TestPanelItem();
      const panel = new Panel({ item }, lumine.views);
      const element = panel.getElement();
      const jasmineContent = document.getElementById("jasmine-content");
      jasmineContent.appendChild(element);

      item.getElement().focus();
      expect(item.getElement()).toHaveFocus();

      // Avoid this error:
      //   NotFoundError: Failed to execute 'remove' on 'Element':
      //   The node to be removed is no longer a child of this node.
      //   Perhaps it was moved in a 'blur' event handler?
      item.getElement().addEventListener("blur", () => panel.destroy());
      panel.destroy();
    });
  });

  describe("changing panel visibility", () => {
    it("notifies observers added with onDidChangeVisible", () => {
      const panel = new Panel({ item: new TestPanelItem() }, lumine.views);

      const spy = jasmine.createSpy();
      panel.onDidChangeVisible(spy);

      panel.hide();
      expect(panel.isVisible()).toBe(false);
      expect(spy).toHaveBeenCalledWith(false);
      spy.calls.reset();

      panel.show();
      expect(panel.isVisible()).toBe(true);
      expect(spy).toHaveBeenCalledWith(true);

      panel.destroy();
      expect(panel.isVisible()).toBe(false);
      expect(spy).toHaveBeenCalledWith(false);
    });

    it("marks and hides a panel created with visible: false", () => {
      const panel = new Panel({ visible: false, item: new TestPanelItem() }, lumine.views);
      const element = panel.getElement();
      jasmine.attachToDOM(element);

      expect(element.hasAttribute("data-panel-hidden")).toBe(true);
      expect(getComputedStyle(element).display).toBe("none");
    });

    it("keeps the visibility attribute in sync when a panel is hidden, shown or destroyed", () => {
      const panel = new Panel({ item: new TestPanelItem() }, lumine.views);
      const element = panel.getElement();
      jasmine.attachToDOM(element);
      expect(element.hasAttribute("data-panel-hidden")).toBe(false);
      expect(getComputedStyle(element).display).not.toBe("none");

      panel.hide();
      expect(element.hasAttribute("data-panel-hidden")).toBe(true);
      expect(getComputedStyle(element).display).toBe("none");

      panel.show();
      expect(element.hasAttribute("data-panel-hidden")).toBe(false);
      expect(getComputedStyle(element).display).not.toBe("none");

      panel.destroy();
      expect(element.hasAttribute("data-panel-hidden")).toBe(true);
    });
  });

  describe("when a class name is specified", () => {
    it("initially renders panel created with visible: false", () => {
      const panel = new Panel(
        { className: "some classes", item: new TestPanelItem() },
        lumine.views,
      );
      const element = panel.getElement();

      expect(element).toHaveClass("some");
      expect(element).toHaveClass("classes");
    });
  });

  describe("creating an lumine-panel via markup", () => {
    it("does not throw an error", () => {
      document.createElement("lumine-panel");
    });
  });
});
