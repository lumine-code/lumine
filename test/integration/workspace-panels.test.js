const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const { isEqual } = require("@lumine-code/underscore-plus");
const { conditionPromise } = require("../../spec/helpers/async-spec-helpers");

describe("Workspace", () => {
  describe("adding panels", () => {
    class TestItem {
      canCopy() {
        return false;
      }
    }

    beforeEach((t) => {
      const registration = lumine.views.addViewProvider(TestItem, (model) => {
        const element = document.createElement("div");
        element.getModel = () => model;
        return element;
      });
      t.after(() => registration.dispose());
    });

    for (const location of ["left", "right", "top", "bottom", "header", "footer", "modal"]) {
      const suffix = location[0].toUpperCase() + location.slice(1);
      it(`add${suffix}Panel adds a panel to the correct container`, (t) => {
        const panels = () => lumine.workspace[`get${suffix}Panels`]();
        assert.equal(panels().length, 0);
        const added = [];
        const registration = lumine.workspace.panelContainers[location].onDidAddPanel((event) =>
          added.push(event),
        );
        t.after(() => registration.dispose());
        const item = new TestItem();
        const panel = lumine.workspace[`add${suffix}Panel`]({ item });
        assert.ok(panel);
        assert.deepEqual(added, [{ panel, index: 0 }]);
        assert.equal(panels()[0], panel);
        const view = lumine.views.getView(panel.getItem());
        assert.ok(view instanceof HTMLElement);
        assert.equal(view.getModel(), item);
      });
    }

    it("returns the panel associated with the item", () => {
      const item = new TestItem();
      const panel = lumine.workspace.addLeftPanel({ item });
      assert.equal(lumine.workspace.panelForItem(item), panel);
      assert.equal(lumine.workspace.panelForItem(new TestItem()), null);
    });
  });

  describe("::buildSelectList(options)", () => {
    let lists;

    beforeEach(() => {
      lists = [];
    });

    afterEach(() => {
      for (const list of lists) list.destroy();
    });

    function build(props = {}) {
      const list = lumine.workspace.buildSelectList({
        items: ["alpha", "beta"],
        renderItem: (item) => {
          const li = document.createElement("li");
          li.textContent = item;
          return li;
        },
        ...props,
      });
      lists.push(list);
      return list;
    }

    it("returns a detached model without registering a modal panel", () => {
      const panelCount = lumine.workspace.getModalPanels().length;
      const list = build();

      assert.equal(lumine.workspace.getModalPanels().length, panelCount);
      assert.equal(list.getElement().isConnected, false);
      assert.equal(list.getElement().classList.contains("select-list"), true);
      assert.ok(
        isEqual(
          Array.from(list.getElement().querySelectorAll("li"), (li) => li.textContent),
          ["alpha", "beta"],
        ),
      );
      assert.equal(list.getSelectedItem(), "alpha");
      assert.equal(lumine.workspace.getModalPanels().length, panelCount);
    });

    it("gives every caller its own model", () => {
      const first = build();
      const second = build();

      assert.notEqual(first, second);
      assert.notEqual(first.getQueryEditor(), second.getQueryEditor());
    });

    it("hands renderItem a highlight function bound to the item", async () => {
      const list = build({
        renderItem: (item, { highlight }) => {
          const li = document.createElement("li");
          li.appendChild(highlight(item));
          return li;
        },
      });
      const element = list.getElement();

      await list.setQuery("al");

      const matches = element.querySelectorAll(".character-match");
      assert.ok(
        isEqual(
          Array.from(matches, (m) => m.textContent),
          ["al"],
        ),
      );
    });

    it("builds a two-line row when renderItem returns a descriptor", () => {
      const list = build({
        renderItem: (item) => ({ primary: item, secondary: "detail" }),
      });

      const li = list.getElement().querySelector("li");
      assert.equal(li.classList.contains("two-lines"), true);
      assert.equal(li.querySelector(".primary-line").textContent, "alpha");
      assert.equal(li.querySelector(".secondary-line").textContent, "detail");
    });
  });

  describe("::addSelectList(modelOrOptions, hostOptions)", () => {
    let hosts;
    let lists;

    beforeEach(() => {
      hosts = [];
      lists = [];
    });

    afterEach(async () => {
      await Promise.all(hosts.map((host) => host.destroy()));
      await Promise.all(lists.map((list) => list.destroy()));
    });

    function listOptions() {
      return {
        items: ["alpha", "beta"],
        renderItem: (item) => ({ primary: item }),
      };
    }

    function build() {
      const list = lumine.workspace.buildSelectList(listOptions());
      lists.push(list);
      return list;
    }

    function add(modelOrOptions, hostOptions) {
      const host = lumine.workspace.addSelectList(modelOrOptions, hostOptions);
      hosts.push(host);
      return host;
    }

    it("returns a lazy host for a detached model", async () => {
      const panelCount = lumine.workspace.getModalPanels().length;
      const list = build();
      const host = add(list);

      assert.equal(host.getModel(), list);
      assert.equal(lumine.workspace.getModalPanels().length, panelCount);

      await host.show();

      assert.ok(lumine.workspace.getModalPanels().includes(host.getPanel()));
      assert.equal(host.getPanel().getItem(), list);
      assert.equal(host.isVisible(), true);
    });

    it("does not own a model supplied by the caller", async () => {
      const list = build();
      const host = add(list);

      await host.destroy();

      assert.equal(host.isDestroyed(), true);
      assert.equal(list.isDestroyed(), false);
    });

    it("owns a model built from options", async () => {
      const host = add(listOptions());
      const list = host.getModel();
      lists.push(list);

      await host.destroy();

      assert.equal(host.isDestroyed(), true);
      assert.equal(list.isDestroyed(), true);
    });

    it("allows only one live host for a model", () => {
      const list = build();
      add(list);

      assert.throws(() => lumine.workspace.addSelectList(list), {
        message: "This dialog model already has a modal host.",
      });
    });

    it("rejects an input-dialog model instead of treating it as list options", async () => {
      const dialog = lumine.workspace.buildInputDialog();
      try {
        assert.throws(
          () => lumine.workspace.addSelectList(dialog),
          (error) =>
            error instanceof TypeError && /requires a SelectList model/.test(error.message),
        );
      } finally {
        await dialog.destroy();
      }
    });

    it("allows a borrowed model to be hosted again after its host is destroyed", async () => {
      const list = build();
      const first = add(list);
      await first.destroy();

      const second = add(list);
      await second.show();

      assert.equal(second.getModel(), list);
      assert.equal(second.isVisible(), true);
    });

    it("destroys the live host when its model is destroyed directly", async () => {
      const list = build();
      const host = add(list);
      const panel = host.getPanel();

      await list.destroy();

      assert.equal(host.isDestroyed(), true);
      assert.ok(!lumine.workspace.getModalPanels().includes(panel));
    });

    it("destroys an owned model when its panel is destroyed directly", async () => {
      const host = add(listOptions());
      const list = host.getModel();
      lists.push(list);

      host.getPanel().destroy();
      await conditionPromise(() => host.isDestroyed() && list.isDestroyed());

      assert.equal(host.isDestroyed(), true);
      assert.equal(list.isDestroyed(), true);
    });

    it("chains hosts into the modal breadcrumb trail via show({crumb})", () => {
      globalThis.attachToDOM(lumine.workspace.getElement());
      let cancelled = false;
      const root = add(listOptions(), { crumb: "Root" });
      const step = add(listOptions());
      root.onDidCancel(() => (cancelled = true));

      root.show();
      step.show({ crumb: "Step" });

      assert.equal(cancelled, false);
      assert.equal(root.isVisible(), false);
      assert.equal(step.isVisible(), true);
      assert.ok(isEqual(lumine.workspace.getModalTrail(), ["Root", "Step"]));

      assert.equal(lumine.workspace.popModal(), true);
      assert.equal(root.isVisible(), true);
      assert.ok(isEqual(lumine.workspace.getModalTrail(), ["Root"]));
    });
  });

  describe("::buildInputDialog(options)", () => {
    let dialogs;

    beforeEach(() => {
      dialogs = [];
    });

    afterEach(() => {
      for (const dialog of dialogs) dialog.destroy();
    });

    function build(props = {}) {
      const dialog = lumine.workspace.buildInputDialog(props);
      dialogs.push(dialog);
      return dialog;
    }

    it("returns a detached dialog model with a query editor and no list", () => {
      const panelCount = lumine.workspace.getModalPanels().length;
      const dialog = build({ placeholderText: "Name" });

      assert.equal(lumine.workspace.getModalPanels().length, panelCount);
      assert.equal(dialog.getElement().isConnected, false);
      assert.equal(dialog.getElement().classList.contains("input-dialog"), true);
      assert.equal(dialog.getElement().classList.contains("select-list"), false);
      assert.equal(dialog.getElement().querySelector("ol.list-group"), null);
      assert.equal(dialog.getQuery(), "");
      assert.equal(lumine.workspace.getModalPanels().length, panelCount);
    });

    it("reports the typed query through onDidConfirm", () => {
      let confirmed = null;
      const dialog = build();
      dialog.onDidConfirm(({ query }) => (confirmed = query));

      dialog.getQueryEditor().setText("a-name");
      dialog.confirm();

      assert.equal(confirmed, "a-name");
    });

    it("gives every caller its own dialog model", () => {
      const first = build();
      const second = build();

      assert.notEqual(first, second);
      assert.notEqual(first.getQueryEditor(), second.getQueryEditor());
    });
  });

  describe("::addInputDialog(modelOrOptions, hostOptions)", () => {
    let hosts;
    let dialogs;

    beforeEach(() => {
      hosts = [];
      dialogs = [];
    });

    afterEach(async () => {
      await Promise.all(hosts.map((host) => host.destroy()));
      await Promise.all(dialogs.map((dialog) => dialog.destroy()));
    });

    function build() {
      const dialog = lumine.workspace.buildInputDialog({ placeholderText: "Name" });
      dialogs.push(dialog);
      return dialog;
    }

    function add(modelOrOptions, hostOptions) {
      const host = lumine.workspace.addInputDialog(modelOrOptions, hostOptions);
      hosts.push(host);
      return host;
    }

    it("returns a lazy host for a detached model", async () => {
      const panelCount = lumine.workspace.getModalPanels().length;
      const dialog = build();
      const host = add(dialog);

      assert.equal(host.getModel(), dialog);
      assert.equal(lumine.workspace.getModalPanels().length, panelCount);

      await host.show({ query: "a-name" });

      assert.equal(host.getPanel().getItem(), dialog);
      assert.equal(host.isVisible(), true);
      assert.equal(dialog.getQuery(), "a-name");
    });

    it("does not own a model supplied by the caller", async () => {
      const dialog = build();
      const host = add(dialog);

      await host.destroy();

      assert.equal(host.isDestroyed(), true);
      assert.equal(dialog.isDestroyed(), false);
    });

    it("owns a model built from options", async () => {
      const host = add({ placeholderText: "Name" });
      const dialog = host.getModel();
      dialogs.push(dialog);

      await host.destroy();

      assert.equal(host.isDestroyed(), true);
      assert.equal(dialog.isDestroyed(), true);
    });

    it("allows only one live host for a model", () => {
      const dialog = build();
      add(dialog);

      assert.throws(() => lumine.workspace.addInputDialog(dialog), {
        message: "This dialog model already has a modal host.",
      });
    });

    it("rejects a select-list model instead of treating it as dialog options", async () => {
      const list = lumine.workspace.buildSelectList({ items: [] });
      try {
        assert.throws(
          () => lumine.workspace.addInputDialog(list),
          (error) =>
            error instanceof TypeError && /requires an InputDialog model/.test(error.message),
        );
      } finally {
        await list.destroy();
      }
    });

    it("defers visible: true until explicit panel materialization", () => {
      const panelCount = lumine.workspace.getModalPanels().length;
      const host = add({ placeholderText: "Name" }, { visible: true });

      assert.equal(lumine.workspace.getModalPanels().length, panelCount);
      assert.equal(host.getModel().component, null);
      assert.equal(host.isVisible(), false);

      assert.equal(host.getPanel().isVisible(), true);
      assert.equal(host.isVisible(), true);
    });

    it("does not destroy a borrowed model when its panel is destroyed directly", async () => {
      const dialog = build();
      const host = add(dialog);

      host.getPanel().destroy();
      await conditionPromise(() => host.isDestroyed());

      assert.equal(host.isDestroyed(), true);
      assert.equal(dialog.isDestroyed(), false);
    });
  });
});
