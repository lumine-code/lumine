const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const useSelectList = require("../../../helpers/select-list-fixture");

const fixture = useSelectList();
describe("panel management", () => {
  it("registers the query editor only after the lazy host materializes its panel", async () => {
    const view = fixture.textItems();
    const queryEditor = view.getQueryEditor();
    fixture.addHost();

    assert.equal(lumine.textEditors.roleFor(queryEditor), null);

    fixture.host.getPanel();
    assert.equal(lumine.textEditors.roleFor(queryEditor), "input");

    await fixture.destroyHost();
    assert.equal(lumine.textEditors.roleFor(queryEditor), null);
  });

  it("shows and hides a modal panel and focuses the query editor", () => {
    fixture.textItems();
    fixture.addHost();
    assert.equal(fixture.host.isVisible(), false);

    fixture.host.show();
    assert.equal(fixture.host.isVisible(), true);
    assert.ok(lumine.workspace.getModalPanels().includes(fixture.host.getPanel()));
    assert.equal(fixture.listElement().contains(document.activeElement), true);

    fixture.host.hide();
    assert.equal(fixture.host.isVisible(), false);

    fixture.host.toggle();
    assert.equal(fixture.host.isVisible(), true);
  });

  it("resets selection to the first item on every fresh show", async () => {
    const view = fixture.textItems();
    fixture.addHost().show();
    await view.selectLast();
    assert.equal(view.getSelectedItem(), "three");
    fixture.host.hide();

    fixture.host.show();

    assert.equal(view.getQuery(), "");
    assert.equal(view.getSelectedItem(), "one");
    assert.equal(view.getSelectedIndex(), 0);
  });

  it("resets selection when a fresh show supplies the same query", async () => {
    const view = fixture.textItems();
    await fixture.addHost().show({ query: "t" });
    await view.selectLast();
    assert.equal(view.getSelectedItem(), "three");
    fixture.host.hide();

    await fixture.host.show({ query: "t" });

    assert.equal(view.getSelectedItem(), "two");
    assert.equal(view.getSelectedIndex(), 0);
  });

  for (const [title, selection, expected] of [
    ["reapplies an explicit initial selection on a fresh show", { initial: { id: "two" } }, "two"],
    [
      "keeps an explicitly empty initial selection on a fresh show",
      { allowEmpty: true, initial: { mode: "none" } },
      null,
    ],
  ]) {
    it(title, async () => {
      const view = fixture.textItems({ selection });
      const host = fixture.addHost();
      host.show();
      await view.selectLast();
      assert.equal(view.getSelectedItem(), "three");
      host.hide();
      host.show();
      assert.equal(view.getSelectedItem(), expected);
    });
  }

  it("selects the first item from a reordered snapshot source on fresh show", async () => {
    const snapshots = [
      ["one", "two", "three"],
      ["three", "one", "two"],
    ];
    const view = fixture.textItems({
      source: {
        mode: "snapshot",
        load: () => Promise.resolve(snapshots.shift()),
      },
    });
    fixture.addHost();
    await fixture.host.show();
    await view.selectItemById("two");
    fixture.host.hide();

    await fixture.host.show();

    assert.deepEqual(view.getItems(), ["three", "one", "two"]);
    assert.equal(view.getSelectedItem(), "three");
    assert.equal(view.getSelectedIndex(), 0);
  });

  it("lets a source publication override the fresh-session selection", async () => {
    const view = fixture.textItems({
      source: {
        mode: "snapshot",
        load: () => ({
          items: ["three", "two", "one"],
          selection: { initial: { id: "two" } },
        }),
      },
    });
    fixture.addHost();

    await fixture.host.show();

    assert.deepEqual(view.getItems(), ["three", "two", "one"]);
    assert.equal(view.getSelectedItem(), "two");
  });

  it("waits through an empty progressive publication for the first source item", async () => {
    const view = fixture.textItems({
      source: {
        mode: "snapshot",
        async load({ publish }) {
          await publish([]);
          return ["three", "one", "two"];
        },
      },
    });
    fixture.addHost();

    await fixture.host.show();

    assert.equal(view.getSelectedItem(), "three");
    assert.equal(view.getSelectedIndex(), 0);
  });

  it("creates the panel hidden on getPanel() and reuses it on show()", () => {
    fixture.textItems();
    fixture.addHost();
    const panel = fixture.host.getPanel();
    assert.equal(panel.isVisible(), false);
    assert.ok(lumine.workspace.getModalPanels().includes(panel));

    fixture.host.show();
    assert.equal(fixture.host.getPanel(), panel);
    assert.equal(panel.isVisible(), true);
  });

  it("uses the full list model as the panel item", () => {
    const view = fixture.textItems();
    fixture.addHost();
    assert.equal(fixture.host.getPanel().getItem(), view);
  });

  it("emits a fresh-open event whenever a hidden panel is shown", async () => {
    let openCalls = 0;
    const view = fixture.textItems();
    fixture.addHost().onDidOpen(() => openCalls++);
    fixture.host.show();
    assert.equal(openCalls, 1);

    // Showing while already visible does not re-run it.
    fixture.host.show();
    assert.equal(openCalls, 1);

    // The panel being shown from outside the model is still a fresh open.
    await view.selectLast();
    assert.equal(view.getSelectedItem(), "three");
    fixture.host.hide();
    fixture.host.getPanel().show();
    assert.equal(openCalls, 2);
    assert.equal(view.getSelectedItem(), "one");
  });

  it("destroys its panel when the host is destroyed", async () => {
    const view = fixture.textItems();
    fixture.addHost();
    const panel = fixture.host.getPanel();
    await fixture.destroyHost();
    assert.ok(!lumine.workspace.getModalPanels().includes(panel));
    assert.equal(view.isDestroyed(), false);
  });
});
