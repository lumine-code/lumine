const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const { Disposable } = require("@lumine-code/event-kit");
const useSelectList = require("../../../helpers/select-list-fixture");

const fixture = useSelectList();
describe("recent persistence", () => {
  it("owns recents ordering, persistence, limits, and standard actions", async (t) => {
    const save = t.mock.fn(async () => undefined);
    const view = fixture.textItems({
      recents: {
        limit: 2,
        adapter: {
          load: () => ["three", "one"],
          save,
        },
      },
    });

    assert.deepEqual(view.getRecentItemIds(), ["three", "one"]);
    assert.deepEqual(view.getFilteredItems(), ["three", "one", "two"]);
    assert.deepEqual(
      view.getActions().map(({ command }) => command),
      ["select-list:toggle-keep-open", "select-list:remove-recent", "select-list:clear-recents"],
    );

    await view.recordRecentItem("two");
    assert.deepEqual(view.getRecentItemIds(), ["two", "three"]);
    globalThis.assertCalledWith(save, ["two", "three"], {
      type: "record",
      id: "two",
      limit: 2,
    });

    await view.selectItemById("two");
    await view.runAction("select-list:remove-recent");
    assert.deepEqual(view.getRecentItemIds(), ["three"]);
    assert.equal(view.getSelectedItem(), "two");
  });

  it("passes explicit record, removal, clear, limit and replacement intents to persistence", async (t) => {
    const save = t.mock.fn();
    const view = fixture.textItems({ recents: { adapter: { load: () => [], save } } });
    await view.recordRecentItem("one");
    await view.removeRecentItem("one");
    await view.clearRecentItems();
    await view.setRecentLimit(2);
    await view.setRecentItemIds(["two"]);

    assert.deepEqual(
      globalThis.callArgs(save).map(([, change]) => change),
      [
        { type: "record", id: "one", limit: Infinity },
        { type: "remove", id: "one", limit: Infinity },
        { type: "clear", limit: Infinity },
        { type: "limit", limit: 2 },
        { type: "replace", limit: 2 },
      ],
    );
  });

  it("accepts canonical IDs from a successful save without requiring a change event", async () => {
    const view = fixture.textItems({
      recents: { adapter: { load: () => ["one"], save: () => ["one", "two"] } },
    });
    await view.recordRecentItem("one");
    assert.deepEqual(view.getRecentItemIds(), ["one", "two"]);
  });

  it("rejects a non-boolean adapter write-ordering capability", () => {
    assert.throws(
      () =>
        fixture.textItems({
          recents: { adapter: { load: () => [], save: () => {}, serializesWrites: "yes" } },
        }),
      { message: "recents.adapter.serializesWrites must be a boolean." },
    );
  });

  it("does not let a completed save overwrite newer recent state", async () => {
    const save = Promise.withResolvers();
    const view = fixture.textItems({
      recents: {
        adapter: {
          load: () => [],
          save: () => save.promise,
        },
      },
    });
    const saving = view.recordRecentItem("one");
    await view.setRecentItemIds(["three"], { persist: false });
    save.resolve(["one", "two"]);
    await saving;
    assert.deepEqual(view.getRecentItemIds(), ["three"]);
  });

  it("keeps standard recent actions across command maps and command updates", async (t) => {
    const open = t.mock.fn();
    const view = fixture.textItems({
      recents: { adapter: { load: () => ["one"], save: () => {} } },
      commands: { "spec:open": open },
      actions: {
        "spec:open": { context: "item", disposition: "stay" },
      },
    });

    assert.deepEqual(
      view.getActions().map(({ command }) => command),
      [
        "spec:open",
        "select-list:toggle-keep-open",
        "select-list:remove-recent",
        "select-list:clear-recents",
      ],
    );
    assert.doesNotThrow(() => view.setActions(view.getActions()));
    await view.update({ commands: { "spec:open": open } });
    await view.runAction("select-list:remove-recent");

    assert.deepEqual(view.getRecentItemIds(), []);
    assert.equal(view.getStatus(), null);
  });

  it("does not let a late initial recent load overwrite newer state", async () => {
    const load = Promise.withResolvers();
    const view = fixture.textItems({
      recents: {
        adapter: {
          load: () => load.promise,
          save: () => {},
        },
      },
    });

    await view.update({ recentItemIds: ["two"] });
    load.resolve(["one"]);
    await view.recentsReady;

    assert.deepEqual(view.getRecentItemIds(), ["two"]);
  });

  it("applies only the newest adapter reload", async () => {
    let notify;
    let loadCount = 0;
    const pendingLoads = [];
    const view = fixture.textItems({
      recents: {
        adapter: {
          load() {
            if (loadCount++ === 0) return [];
            return new Promise((resolve) => pendingLoads.push(resolve));
          },
          save() {},
          onDidChange(callback) {
            notify = callback;
            return new Disposable();
          },
        },
      },
    });

    notify();
    notify();
    pendingLoads[1](["two"]);
    await conditionPromise(() => view.getRecentItemIds()[0] === "two");
    pendingLoads[0](["one"]);
    await Promise.resolve();

    assert.deepEqual(view.getRecentItemIds(), ["two"]);
  });

  it("settles a failed recent load safely after destruction", async () => {
    const load = Promise.withResolvers();
    const view = fixture.textItems({
      recents: {
        adapter: {
          load: () => load.promise,
          save() {},
        },
      },
    });
    const ready = view.recentsReady;
    await fixture.destroyView();

    load.reject(new Error("offline"));

    await assert.doesNotReject(ready);
  });

  it("serializes asynchronous recent persistence in call order", async () => {
    const saves = [];
    const finishSaves = [];
    const view = fixture.textItems({
      recents: {
        adapter: {
          load: () => [],
          save(ids) {
            saves.push(ids);
            return new Promise((resolve) => finishSaves.push(resolve));
          },
        },
      },
    });

    const first = view.setRecentItemIds(["one"]);
    await conditionPromise(() => saves.length === 1);
    const second = view.setRecentItemIds(["two"]);
    await Promise.resolve();
    assert.deepEqual(saves, [["one"]]);

    finishSaves.shift()();
    await conditionPromise(() => saves.length === 2);
    finishSaves.shift()();
    await Promise.all([first, second]);
    assert.deepEqual(saves, [["one"], ["two"]]);
  });

  it("does not turn a completed action into a failure when recent persistence fails", async (t) => {
    const opened = t.mock.fn();
    const view = fixture.textItems({
      recents: {
        adapter: {
          load: () => [],
          save: () => Promise.reject(new Error("History is read-only")),
        },
      },
      commands: { "spec:open": opened },
      actions: [
        {
          command: "spec:open",
          context: "item",
          disposition: "close",
          primary: true,
          recordsRecent: true,
        },
      ],
    });
    fixture.addHost().show();

    const result = await view.confirm();

    assert.equal(result.status, "success");
    assert.notEqual(opened.mock.callCount(), 0);
    assert.equal(fixture.host.isVisible(), false);
    assert.deepEqual(view.getStatus(), { type: "error", message: "History is read-only" });
  });
});
describe("recent items", () => {
  function recentView(props = {}) {
    return fixture.create({
      items: ["one", "two", "three", "four"],
      renderItem: (item) => {
        const li = document.createElement("li");
        li.textContent = item;
        return li;
      },
      ...props,
    });
  }

  it("hoists the recent items in order and rules them off", () => {
    const view = recentView({ recentItemIds: ["three", "one"] });

    assert.deepEqual(view.getDisplayedItems(), ["three", "one", "two", "four"]);
    const separator = view.getElement().querySelector(".select-list-separator");
    assert.equal(separator.previousElementSibling.textContent, "one");
    assert.equal(separator.nextElementSibling.textContent, "two");
  });

  it("ignores recent ids that no longer match an item", () => {
    const view = recentView({ recentItemIds: ["gone", "four"] });

    assert.deepEqual(view.getDisplayedItems(), ["four", "one", "two", "three"]);
    assert.equal(view.getElement().querySelectorAll(".select-list-separator").length, 1);
  });

  it("stands down under a query, where the ranking is the answer", async () => {
    const view = recentView({ recentItemIds: ["three", "one"] });

    view.getQueryEditor().setText("o");
    await fixture.nextUpdate();
    assert.equal(view.getElement().querySelector(".select-list-separator"), null);

    view.getQueryEditor().setText("");
    await fixture.nextUpdate();
    assert.equal(view.getDisplayedItems()[0], "three");
    assert.notEqual(view.getElement().querySelector(".select-list-separator"), null);
  });

  it("draws no rule when every item is recent, or none is", async () => {
    const view = recentView({ recentItemIds: ["one", "two", "three", "four"] });
    assert.equal(view.getElement().querySelector(".select-list-separator"), null);

    await view.setRecentItemIds([]);
    assert.equal(view.getElement().querySelector(".select-list-separator"), null);
    assert.deepEqual(view.getDisplayedItems(), ["one", "two", "three", "four"]);
  });

  it("resolves recent ids through getItemId", () => {
    const view = fixture.create({
      items: [{ name: "alpha" }, { name: "beta" }],
      recentItemIds: ["BETA"],
      getItemId: (item) => item.name.toUpperCase(),
      search: { getFilterText: (item) => item.name },
      renderItem: (item) => ({ primary: item.name }),
    });

    assert.deepEqual(
      view.getDisplayedItems().map((item) => item.name),
      ["beta", "alpha"],
    );
  });

  it("applies the caller's order among the items that are not recent", () => {
    const view = recentView({
      recentItemIds: ["four"],
      search: { sort: (a, b) => a.localeCompare(b) },
    });

    assert.deepEqual(view.getDisplayedItems(), ["four", "one", "three", "two"]);
  });
});
