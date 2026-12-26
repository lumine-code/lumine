const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const useSelectList = require("../../../helpers/select-list-fixture");

const fixture = useSelectList();
describe("selection", () => {
  it("keeps navigation available without a list scrollport for empty, loading and unmatched sources", async (t) => {
    const view = fixture.textItems({
      items: [],
      emptyMessage: "Nothing",
      search: { worker: false },
    });
    await fixture.addHost().show();
    const reveal = t.mock.method(lumine.scrollbars, "reveal");
    const commands = ["core:move-up", "core:move-down", "core:move-to-top", "core:move-to-bottom"];
    const navigate = () => {
      assert.equal(view.component.refs.items, undefined);
      for (const command of commands) {
        assert.doesNotThrow(
          () => lumine.commands.dispatch(view.getQueryEditor().getElement(), command),
          command,
        );
        assert.equal(view.getSelectedItem(), null);
      }
      assert.equal(reveal.mock.callCount(), 0);
    };
    navigate();
    await view.update({ loadingMessage: "Loading…" });
    navigate();
    await view.update({ loadingMessage: null });
    await view.setItems(["one"]);
    await view.setQuery("no matching item");
    navigate();
  });

  for (const [command, selected] of [
    ["core:move-up", "two"],
    ["core:move-down", "one"],
    ["core:move-to-top", "one"],
    ["core:move-to-bottom", "two"],
  ]) {
    it(`handles ${command} before the first source paint without requiring a scrollport`, async (t) => {
      const view = fixture.textItems({
        items: [],
        selection: { allowEmpty: true, initial: { mode: "none" } },
      });
      await fixture.addHost().show();
      const reveal = t.mock.method(lumine.scrollbars, "reveal");
      const paint = view.setItems(["one", "two"]);
      assert.equal(view.component.refs.items, undefined);
      assert.doesNotThrow(() =>
        lumine.commands.dispatch(view.getQueryEditor().getElement(), command),
      );
      assert.equal(view.getSelectedItem(), selected);
      assert.equal(reveal.mock.callCount(), 0);
      await paint;
      assert.equal(view.component.refs.items, fixture.find('[role="listbox"]'));
    });
  }

  it("reveals the actual rendered scrollport for navigation and repeated boundary actions", async (t) => {
    const view = fixture.textItems();
    await fixture.addHost().show();
    const scrollport = fixture.find('[role="listbox"]');
    assert.equal(scrollport.isConnected, true);
    const reveal = t.mock.method(lumine.scrollbars, "reveal");
    const actions = [
      ["core:move-up", "three"],
      ["core:move-down", "one"],
      ["core:move-to-top", "one"],
      ["core:move-to-bottom", "three"],
      ["core:move-to-bottom", "three"],
    ];
    for (const [index, [command, selected]] of actions.entries()) {
      lumine.commands.dispatch(view.getQueryEditor().getElement(), command);
      assert.equal(view.getSelectedItem(), selected);
      assert.equal(reveal.mock.callCount(), index + 1);
      assert.deepEqual(reveal.mock.calls.at(-1).arguments, [scrollport]);
    }
  });

  it("wraps when navigating past the ends of the list", async () => {
    const view = fixture.textItems();
    assert.equal(view.getSelectedItem(), "one");

    await view.selectPrevious();
    assert.equal(view.getSelectedItem(), "three");

    await view.selectNext();
    assert.equal(view.getSelectedItem(), "one");

    await view.selectLast();
    assert.equal(view.getSelectedItem(), "three");

    await view.selectFirst();
    assert.equal(view.getSelectedItem(), "one");
  });

  it("starts empty and steps off both ends into the empty selection when allowed", async () => {
    const view = fixture.textItems({ selection: { allowEmpty: true, initial: { mode: "none" } } });
    // The state has to be reachable to be useful, so the list starts in it.
    assert.equal(view.getSelectedItem(), null);

    await view.selectNext();
    assert.equal(view.getSelectedItem(), "one");
    await view.selectNext();
    await view.selectNext();
    assert.equal(view.getSelectedItem(), "three");

    // Off the end, then back in at the far end.
    await view.selectNext();
    assert.equal(view.getSelectedItem(), null);
    await view.selectNext();
    assert.equal(view.getSelectedItem(), "one");

    // Up is the same cycle in reverse.
    await view.selectPrevious();
    assert.equal(view.getSelectedItem(), null);
    await view.selectPrevious();
    assert.equal(view.getSelectedItem(), "three");
  });

  it("still takes an explicit initial selection when empty selections are allowed", async () => {
    const view = fixture.textItems({ selection: { allowEmpty: true, initial: { mode: "first" } } });
    assert.equal(view.getSelectedItem(), "one");

    await view.selectPrevious();
    assert.equal(view.getSelectedItem(), null);
  });

  it("names an end rather than emptying the selection when asked for one", async () => {
    const view = fixture.textItems({ selection: { allowEmpty: true, initial: { mode: "none" } } });

    await view.selectLast();
    assert.equal(view.getSelectedItem(), "three");
    await view.selectFirst();
    assert.equal(view.getSelectedItem(), "one");
  });

  it("marks the selected item's element and reports selection changes", async () => {
    const selections = [];
    const view = fixture.textItems();
    view.onDidChangeSelection(({ item }) => selections.push(item));

    await view.selectNext();
    assert.equal(fixture.find("li.selected").textContent, "two");
    assert.equal(selections[selections.length - 1], "two");
  });

  it("selects an item with the middle mouse button without confirming it", async () => {
    const confirmed = [];
    const view = fixture.textItems();
    view.onDidConfirmSelection(({ item }) => confirmed.push(item));
    const secondItem = fixture.listElement().querySelectorAll("li")[1];
    const event = new MouseEvent("mousedown", {
      bubbles: true,
      button: 1,
      cancelable: true,
    });

    secondItem.dispatchEvent(event);
    await fixture.nextUpdate();

    assert.equal(event.defaultPrevented, true);
    assert.equal(view.getSelectedItem(), "two");
    assert.deepEqual(confirmed, []);
  });

  it("confirms the selected item and empty selections", async () => {
    const confirmed = [];
    let confirmedEmpty = false;
    const view = fixture.textItems();
    view.onDidConfirmSelection(({ item }) => confirmed.push(item));
    view.onDidConfirmEmptySelection(() => (confirmedEmpty = true));

    view.confirmSelection();
    assert.deepEqual(confirmed, ["one"]);

    view.getQueryEditor().setText("zzz");
    await fixture.nextUpdate();
    view.confirmSelection();
    assert.equal(confirmedEmpty, true);
  });

  it("lets its host publish cancellation", () => {
    let cancelled = false;
    fixture.textItems();
    fixture.addHost().onDidCancel(() => (cancelled = true));
    fixture.host.show();
    fixture.host.cancel();
    assert.equal(cancelled, true);
  });
});
