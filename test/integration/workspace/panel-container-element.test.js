const { describe, beforeEach, it } = require("node:test");
const assert = require("node:assert/strict");
("use strict");

const Panel = require("../../../src/workspace/layout/panel");
const PanelContainer = require("../../../src/workspace/layout/panel-container");
const { conditionPromise } = require("../../../spec/helpers/async-spec-helpers");

describe("PanelContainerElement", () => {
  let testContent, element, container;

  class TestPanelContainerItem {}

  class TestPanelContainerItemElement_ extends HTMLElement {
    connectedCallback() {
      this.classList.add("test-root");
    }
    initialize(model) {
      this.model = model;
      return this;
    }
    focus() {}
  }

  window.customElements.define(
    "lumine-test-container-item-element",
    TestPanelContainerItemElement_,
  );

  const TestPanelContainerItemElement = document.createElement(
    "lumine-test-container-item-element",
  );

  beforeEach(() => {
    testContent = document.body.querySelector("#test-content");

    lumine.views.addViewProvider(TestPanelContainerItem, (model) =>
      TestPanelContainerItemElement.initialize(model),
    );

    container = new PanelContainer({
      viewRegistry: lumine.views,
      location: "left",
    });
    element = container.getElement();
    testContent.appendChild(element);
  });

  it("has a location class with value from the model", () => {
    assert.ok(element.classList.contains("left"));
  });

  it("removes the element when the container is destroyed", () => {
    assert.equal(element.parentNode, testContent);
    container.destroy();
    assert.notEqual(element.parentNode, testContent);
  });

  describe("adding and removing panels", () => {
    it("allows panels to be inserted at any position", () => {
      const panel1 = new Panel({ item: new TestPanelContainerItem(), priority: 10 }, lumine.views);
      const panel2 = new Panel({ item: new TestPanelContainerItem(), priority: 5 }, lumine.views);
      const panel3 = new Panel({ item: new TestPanelContainerItem(), priority: 8 }, lumine.views);

      container.addPanel(panel1);
      container.addPanel(panel2);
      container.addPanel(panel3);

      assert.equal(element.childNodes[2], panel1.getElement());
      assert.equal(element.childNodes[1], panel3.getElement());
      assert.equal(element.childNodes[0], panel2.getElement());
    });

    describe("when the container is at the left location", () => {
      it("adds lumine-panel elements when a new panel is added to the container; removes them when the panels are destroyed", () => {
        assert.equal(element.childNodes.length, 0);

        const panel1 = new Panel({ item: new TestPanelContainerItem() }, lumine.views);
        container.addPanel(panel1);
        assert.equal(element.childNodes.length, 1);
        assert.ok(element.childNodes[0].classList.contains("left"));
        assert.ok(element.childNodes[0].classList.contains("tool-panel")); // legacy selector support
        assert.ok(element.childNodes[0].classList.contains("panel-left")); // legacy selector support

        assert.equal(element.childNodes[0].tagName, "LUMINE-PANEL");

        const panel2 = new Panel({ item: new TestPanelContainerItem() }, lumine.views);
        container.addPanel(panel2);
        assert.equal(element.childNodes.length, 2);

        assert.notEqual(panel1.getElement().style.display, "none");
        assert.notEqual(panel2.getElement().style.display, "none");

        panel1.destroy();
        assert.equal(element.childNodes.length, 1);

        panel2.destroy();
        assert.equal(element.childNodes.length, 0);
      });
    });

    describe("when the container is at the bottom location", () => {
      beforeEach(() => {
        container = new PanelContainer({
          viewRegistry: lumine.views,
          location: "bottom",
        });
        element = container.getElement();
        testContent.appendChild(element);
      });

      it("adds lumine-panel elements when a new panel is added to the container; removes them when the panels are destroyed", () => {
        assert.equal(element.childNodes.length, 0);

        const panel1 = new Panel(
          { item: new TestPanelContainerItem(), className: "one" },
          lumine.views,
        );
        container.addPanel(panel1);
        assert.equal(element.childNodes.length, 1);
        assert.ok(element.childNodes[0].classList.contains("bottom"));
        assert.ok(element.childNodes[0].classList.contains("tool-panel")); // legacy selector support
        assert.ok(element.childNodes[0].classList.contains("panel-bottom")); // legacy selector support
        assert.equal(element.childNodes[0].tagName, "LUMINE-PANEL");
        assert.ok(panel1.getElement().classList.contains("one"));

        const panel2 = new Panel(
          { item: new TestPanelContainerItem(), className: "two" },
          lumine.views,
        );
        container.addPanel(panel2);
        assert.equal(element.childNodes.length, 2);
        assert.ok(panel2.getElement().classList.contains("two"));

        panel1.destroy();
        assert.equal(element.childNodes.length, 1);

        panel2.destroy();
        assert.equal(element.childNodes.length, 0);
      });
    });
  });

  describe("when the container is modal", () => {
    beforeEach(() => {
      container = new PanelContainer({
        viewRegistry: lumine.views,
        location: "modal",
      });
      element = container.getElement();
      testContent.appendChild(element);
    });

    it("releases closed modals across repeated shows and container reattachment", () => {
      const { emitter } = lumine.menu.ensureContextViewManager(document);
      const listeners = () => emitter.listenerCountForEventName("did-change-active");
      const initialListeners = listeners();
      const initialSubscriptions = element.subscriptions.disposables.size;
      for (const autoFocus of [true, false, true]) {
        const panel = container.addPanel(
          new Panel(
            { item: document.createElement("button"), visible: false, autoFocus },
            lumine.views,
          ),
        );
        assert.equal(listeners(), initialListeners);
        panel.show();
        panel.hide();
        assert.equal(listeners(), initialListeners);
        element.remove();
        testContent.appendChild(element);
        panel.show();
        assert.equal(listeners(), initialListeners + Number(autoFocus));
        panel.destroy();
        assert.equal(container.getPanels().length, 0);
        assert.equal(element.childElementCount, 0);
        assert.equal(listeners(), initialListeners);
        assert.equal(element.subscriptions.disposables.size, initialSubscriptions);
      }
    });

    it("does not reactivate a focus trap destroyed by the outgoing modal", (t) => {
      const FocusPolicy = require("../../../src/ui/dialogs/modal-panel-focus-policy");
      const activate = t.mock.method(FocusPolicy.prototype, "activate");
      const current = container.addPanel(
        new Panel({ item: document.createElement("div") }, lumine.views),
      );
      const incoming = container.addPanel(
        new Panel(
          { item: document.createElement("button"), visible: false, autoFocus: true },
          lumine.views,
        ),
      );
      current.onDidChangeVisible(() => incoming.destroy());
      incoming.show();
      assert.equal(activate.mock.callCount(), 0);
      assert.deepEqual(container.getPanels(), [current]);
    });

    it("leaves a replacement opened by the outgoing modal's dismissal on screen", () => {
      const add = (visible) =>
        container.addPanel(
          new Panel({ item: document.createElement("input"), visible }, lumine.views),
        );
      const current = add(true);
      const incoming = add(false);
      const replacement = add(false);
      current.onDidChangeVisible((visible) => {
        if (!visible) replacement.show();
      });

      incoming.show();

      assert.equal(current.isVisible(), false);
      assert.equal(incoming.isVisible(), false);
      assert.equal(replacement.isVisible(), true);
    });

    it("keeps a modal's focus policy when an earlier listener reopens it", (t) => {
      const panel = new Panel(
        { item: document.createElement("input"), visible: false, autoFocus: true },
        lumine.views,
      );
      t.after(() => panel.destroy());
      panel.onDidChangeVisible((visible) => {
        if (!visible && !panel.destroyed) panel.show();
      });
      container.addPanel(panel);
      panel.show();
      panel.hide();

      const press = new MouseEvent("mousedown", { bubbles: true, cancelable: true });
      document.body.dispatchEvent(press);
      assert.equal(panel.isVisible(), true);
      assert.equal(press.defaultPrevented, true);
    });

    it("allows only one panel to be visible at a time", () => {
      const panel1 = new Panel({ item: new TestPanelContainerItem() }, lumine.views);
      container.addPanel(panel1);

      assert.notEqual(panel1.getElement().style.display, "none");

      const panel2 = new Panel({ item: new TestPanelContainerItem() }, lumine.views);
      container.addPanel(panel2);

      assert.equal(panel1.getElement().style.display, "none");
      assert.notEqual(panel2.getElement().style.display, "none");

      panel1.show();

      assert.notEqual(panel1.getElement().style.display, "none");
      assert.equal(panel2.getElement().style.display, "none");
    });

    it("adds the 'modal' class to panels", () => {
      const panel1 = new Panel({ item: new TestPanelContainerItem() }, lumine.views);
      container.addPanel(panel1);

      assert.ok(panel1.getElement().classList.contains("modal"));

      // legacy selector support
      assert.ok(!panel1.getElement().classList.contains("tool-panel"));
      assert.ok(panel1.getElement().classList.contains("overlay"));
      assert.ok(panel1.getElement().classList.contains("from-top"));
    });

    describe("autoFocus", () => {
      function createPanel(autoFocus = true) {
        const panel = new Panel(
          {
            item: new TestPanelContainerItem(),
            autoFocus: autoFocus,
            visible: false,
          },
          lumine.views,
        );

        container.addPanel(panel);
        return panel;
      }

      it("focuses the first tabbable item if available", () => {
        const panel = createPanel();
        const panelEl = panel.getElement();
        const inputEl = document.createElement("input");

        panelEl.appendChild(inputEl);
        assert.notEqual(document.activeElement, inputEl);

        panel.show();
        assert.equal(document.activeElement, inputEl);
        panel.destroy();
      });

      it("focuses the autoFocus element if available", () => {
        const inputEl1 = document.createElement("input");
        const inputEl2 = document.createElement("input");
        const panel = createPanel(inputEl2);
        const panelEl = panel.getElement();

        panelEl.appendChild(inputEl1);
        panelEl.appendChild(inputEl2);
        assert.notEqual(document.activeElement, inputEl2);

        panel.show();
        assert.equal(document.activeElement, inputEl2);
        panel.destroy();
      });

      it("focuses the entire panel item when no tabbable item is available and the panel is focusable", (t) => {
        const panel = createPanel();
        const panelEl = panel.getElement();

        t.mock.method(panelEl, "focus", () => {});
        panel.show();
        assert.notEqual(panelEl.focus.mock.callCount(), 0);
        panel.destroy();
      });

      it("lets window controls run while keeping other outside clicks blocked", (t) => {
        const panel = createPanel();
        const input = document.createElement("input");
        panel.getElement().appendChild(input);
        const windowControl = document.createElement("button");
        windowControl.setAttribute("data-window-control", "minimize");
        const icon = document.createElement("span");
        windowControl.appendChild(icon);
        const outside = document.createElement("button");
        const activateWindowControl = t.mock.fn();
        const activateOutside = t.mock.fn();
        windowControl.addEventListener("click", activateWindowControl);
        outside.addEventListener("click", activateOutside);
        testContent.append(windowControl, outside);

        try {
          panel.show();
          const press = new MouseEvent("mousedown", { bubbles: true, cancelable: true });
          icon.dispatchEvent(press);
          windowControl.focus();
          icon.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));

          assert.equal(press.defaultPrevented, false);
          assert.equal(activateWindowControl.mock.callCount(), 1);
          assert.equal(panel.isVisible(), true);
          assert.equal(document.activeElement, input);

          const outsidePress = new MouseEvent("mousedown", {
            bubbles: true,
            cancelable: true,
          });
          outside.dispatchEvent(outsidePress);
          outside.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));

          assert.equal(outsidePress.defaultPrevented, true);
          assert.equal(activateOutside.mock.callCount(), 0);
        } finally {
          panel.destroy();
          windowControl.remove();
          outside.remove();
        }
      });

      it("returns focus to the original activeElement", async () => {
        const panel = createPanel();
        const previousActiveElement = document.activeElement;
        const panelEl = panel.getElement();
        panelEl.appendChild(document.createElement("input"));

        panel.show();
        panel.hide();

        await conditionPromise(() => document.activeElement === previousActiveElement);

        assert.equal(document.activeElement, previousActiveElement);
      });
    });

    describe("restoreFocus", () => {
      let outsideEl;

      function createPanel(options = {}) {
        const panel = new Panel(
          { item: new TestPanelContainerItem(), visible: false, ...options },
          lumine.views,
        );
        container.addPanel(panel);
        const inputEl = document.createElement("input");
        panel.getElement().appendChild(inputEl);
        return [panel, inputEl];
      }

      beforeEach(() => {
        outsideEl = document.createElement("input");
        testContent.appendChild(outsideEl);
        outsideEl.focus();
      });

      it("returns focus to the previously focused element when the panel hides", () => {
        const [panel, inputEl] = createPanel();

        panel.show();
        inputEl.focus();
        panel.hide();

        assert.equal(document.activeElement, outsideEl);
      });

      it("returns focus to the element focused before the first modal in a chain", () => {
        const [panelA, inputA] = createPanel();
        const [panelB, inputB] = createPanel();

        panelA.show();
        inputA.focus();

        panelB.show(); // hides panelA
        inputB.focus();
        assert.equal(panelA.isVisible(), false);

        panelB.hide();
        assert.equal(document.activeElement, outsideEl);
      });

      it("restores focus once when a breadcrumb flow closes, never between its steps", (t) => {
        globalThis.attachToDOM(lumine.workspace.getElement());
        const step = (crumb) => {
          const item = document.createElement("input");
          const panel = lumine.workspace.addModalPanel({ item, crumb, visible: false });
          t.after(() => panel.destroy());
          return panel;
        };
        const root = step("Root");
        const next = step("Next");
        outsideEl.focus();
        const restore = t.mock.method(outsideEl, "focus");
        root.show();
        root.getItem().focus();
        next.show({ crumb: true });
        next.getItem().focus();
        assert.equal(restore.mock.callCount(), 0);
        assert.equal(lumine.workspace.popModal(), true);
        root.getItem().focus();
        assert.equal(restore.mock.callCount(), 0);
        root.hide();
        assert.equal(restore.mock.callCount(), 1);
        assert.ok(document.activeElement === outsideEl);
      });

      it("does not steal focus when the user has already focused elsewhere", () => {
        const [panel, inputEl] = createPanel();
        const otherEl = document.createElement("input");
        testContent.appendChild(otherEl);

        panel.show();
        inputEl.focus();
        otherEl.focus();
        panel.hide();

        assert.equal(document.activeElement, otherEl);
        otherEl.remove();
        panel.show();
        inputEl.focus();
        panel.hide();
        assert.ok(document.activeElement !== outsideEl);
      });

      it("does nothing when restoreFocus is disabled", () => {
        const [panel, inputEl] = createPanel({ restoreFocus: false });

        panel.show();
        inputEl.focus();
        panel.hide();

        assert.notEqual(document.activeElement, outsideEl);
      });
    });
  });
});
