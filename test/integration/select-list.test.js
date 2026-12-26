const { describe, beforeEach, it, afterEach } = require("node:test");
const assert = require("node:assert/strict");
const { isDeepStrictEqual } = require("node:util");
const specClock = require("../../spec/helpers/test-clock")();
let testMocks;
beforeEach((t) => {
  testMocks = t.mock;
});
const etch = require("@lumine-code/etch");
const { Disposable } = require("@lumine-code/event-kit");
const SelectList = require("../../src/select-list");
const { buildKeydownEvent } = require("../../spec/keymap-spec-helpers/helpers");

describe("SelectList", () => {
  let view, host;

  function createSelectList(props) {
    const list = lumine.workspace.buildSelectList(props);
    list.getElement();
    return list;
  }

  function addHost(options = {}) {
    host = lumine.workspace.addSelectList(view, options);
    return host;
  }

  function listElement() {
    return view.getElement();
  }

  function find(selector) {
    return listElement().querySelector(selector);
  }

  function textItemView(props = {}) {
    return createSelectList({
      items: ["one", "two", "three"],
      renderItem: (item) => {
        const li = document.createElement("li");
        li.textContent = item;
        return li;
      },
      ...props,
    });
  }

  function listTexts() {
    return Array.from(listElement().querySelectorAll("li"), (li) => li.textContent);
  }

  async function nextUpdate() {
    const ranking = view?.queryWork?.promise;
    await etch.getScheduler().getNextUpdatePromise();
    await ranking;
  }

  beforeEach(() => {
    host = null;
    globalThis.attachToDOM(lumine.views.getView(lumine.workspace));
  });

  describe("public model API", () => {
    it("keeps alternate-label highlights separate and refreshes prepared text after source changes", async () => {
      const item = { id: "item", text: "Straße" };
      view = createSelectList({
        items: [item],
        getItemId: (item) => item.id,
        search: { getFilterText: (item) => item.text, ignoreDiacritics: true },
        renderItem: (item) => ({ primary: item.text }),
      });
      await view.setQuery("ss");
      assert.deepEqual(view.getMatchIndices(item), [4, 4]);
      assert.deepEqual(view.getMatchIndices(item, "ss"), [0, 1]);
      assert.deepEqual(view.getMatchIndices(item), [4, 4]);
      item.text = "ss-new";
      await view.setItems([item]);
      assert.deepEqual(view.getMatchIndices(item), [0, 1]);
    });

    it("keeps the prepared ranking batch while the query changes", async () => {
      view = textItemView();
      await view.setQuery("o");
      const preparation = view.workerPreparation;
      assert.notEqual(preparation, null);
      for (const item of view.getFilteredItems()) view.getMatchIndices(item);
      await view.setQuery("on");
      for (const item of view.getFilteredItems()) view.getMatchIndices(item);
      assert.equal(view.workerPreparation, preparation);
    });

    it("materializes its DOM lazily and stays out of the editor registry while detached", () => {
      view = lumine.workspace.buildSelectList({
        items: ["one"],
        renderItem: (item) => ({ primary: item }),
      });
      const queryEditor = view.getQueryEditor();

      assert.equal(view.component, null);
      assert.equal(lumine.textEditors.roleFor(queryEditor), null);

      const element = view.getElement();

      assert.equal(element.getModel(), view);
      assert.equal(element.isConnected, false);
      assert.notEqual(view.component, null);
      assert.equal(lumine.textEditors.roleFor(queryEditor), null);
    });

    it("exposes source, filtered, displayed, and selected state through methods", async () => {
      view = textItemView();

      assert.equal(view.getElement().getModel(), view);
      assert.deepEqual(view.getItems(), ["one", "two", "three"]);
      assert.deepEqual(view.getFilteredItems(), ["one", "two", "three"]);
      assert.deepEqual(view.getDisplayedItems(), ["one", "two", "three"]);
      assert.equal(view.getItemCount(), 3);
      assert.equal(view.getMatchCount(), 3);
      assert.equal(view.getSelectedItem(), "one");
      assert.equal(view.getSelectedItemId(), "one");
      assert.equal(view.getSelectedIndex(), 0);
      const listbox = view.getElement().querySelector('[role="listbox"]');
      const selected = listbox.querySelector('[role="option"]');
      assert.equal(view.getQueryEditor().getElement().getAttribute("aria-controls"), listbox.id);
      assert.equal(view.getQueryEditor().getElement().getAttribute("aria-expanded"), "false");
      assert.equal(
        view.getQueryEditor().getElement().getAttribute("aria-activedescendant"),
        selected.id,
      );
      assert.equal(selected.getAttribute("aria-selected"), "true");

      view.getQueryEditor().setText("tw");
      await nextUpdate();
      assert.deepEqual(view.getFilteredItems(), ["two"]);
      assert.deepEqual(view.getDisplayedItems(), ["two"]);
    });

    it("keeps combobox relationships aligned with an empty or visible listbox", async () => {
      view = textItemView({ items: [], emptyMessage: "Nothing" });
      const editorElement = view.getQueryEditor().getElement();
      assert.equal(editorElement.getAttribute("aria-controls"), null);
      assert.equal(editorElement.getAttribute("aria-expanded"), "false");

      addHost().show();
      await view.setItems(["one"]);
      assert.equal(
        editorElement.getAttribute("aria-controls"),
        view.getElement().querySelector('[role="listbox"]').id,
      );
      assert.equal(editorElement.getAttribute("aria-expanded"), "true");

      await view.setItems([]);
      assert.equal(editorElement.getAttribute("aria-controls"), null);
      assert.equal(editorElement.getAttribute("aria-expanded"), "false");
    });

    it("publishes item, selection, and recent changes", async () => {
      view = textItemView();
      const itemChanges = [];
      const selectionChanges = [];
      const recentChanges = [];
      view.onDidChangeItems((event) => itemChanges.push(event.items));
      view.onDidChangeSelection((event) => selectionChanges.push(event));
      view.onDidChangeRecentItemIds((event) => recentChanges.push(event.recentItemIds));

      await view.setItems(["one", "four"]);
      await view.selectItemById("four");
      await view.recordRecentItem("four");

      assert.deepEqual(itemChanges, [["one", "four"]]);
      assert.equal(selectionChanges.at(-1).item, "four");
      assert.equal(selectionChanges.at(-1).itemId, "four");
      assert.deepEqual(recentChanges, [["four"]]);
    });

    it("exposes pagination without leaking the Show more row as an item", async () => {
      view = textItemView({ items: Array.from({ length: 101 }, (_, index) => `item-${index}`) });

      assert.equal(view.hasMoreItems(), true);
      assert.equal(view.getItems().length, 101);
      assert.equal(view.getDisplayedItems().length, 99);
      assert.equal(view.getRemainingItemCount(), 2);
      assert.equal(
        view.getItems().some((item) => item?.showMoreSentinel),
        false,
      );
      assert.equal(
        view.getFilteredItems().some((item) => item?.showMoreSentinel),
        false,
      );
      assert.equal(
        view.getDisplayedItems().some((item) => item?.showMoreSentinel),
        false,
      );

      // The UI may select its private row, but no public model or action API
      // can mistake that chrome for a package item.
      await view.selectIndex(99);
      assert.equal(view.getSelectedItem(), null);
      assert.equal(view.getSelectedItemId(), null);
      assert.equal(view.getSelectedIndex(), null);
      assert.equal(view.getActionContext("spec").item, null);

      await view.showMore();
      assert.equal(view.hasMoreItems(), false);
      assert.equal(view.getDisplayedItems().length, 101);
      assert.equal(view.getSelectedItem(), "item-99");
    });

    it("preserves selection by stable ID when source objects are replaced", async () => {
      const original = [
        { id: "one", label: "One" },
        { id: "two", label: "Two" },
      ];
      view = createSelectList({
        items: original,
        search: { getFilterText: (item) => item.label },
        renderItem: (item, { highlight }) => ({ primary: highlight(item.label) }),
      });
      await view.selectItemById("two");

      const replacement = { id: "two", label: "Two, refreshed" };
      await view.update({ items: [replacement, { id: "one", label: "One, refreshed" }] });

      assert.equal(view.getSelectedItem(), replacement);
      assert.equal(view.getSelectedItemId(), "two");
      assert.equal(view.getSelectedIndex(), 0);
      assert.equal(find("li.selected").textContent, "Two, refreshed");
    });

    it("uses the new getItemId, search, and renderItem contract", async () => {
      const items = [
        { key: "alpha", title: "Alpha" },
        { key: "beta", title: "Beta" },
      ];
      view = createSelectList({
        items,
        getItemId: (item) => item.key,
        search: { getFilterText: (item) => item.title },
        renderItem: (item, { highlight }) => ({ primary: highlight(item.title) }),
      });

      await view.selectItemById("beta");
      assert.equal(view.getSelectedItem(), items[1]);
      assert.equal(view.getSelectedItemId(), "beta");

      view.getQueryEditor().setText("alp");
      await nextUpdate();
      assert.deepEqual(view.getFilteredItems(), [items[0]]);
      assert.equal(find(".character-match").textContent, "Alp");
    });

    it("keeps an initial query consistent across the editor, model, and rows", async () => {
      view = textItemView({ query: "tw" });
      await nextUpdate();

      assert.equal(view.getQuery(), "tw");
      assert.deepEqual(view.getDisplayedItems(), ["two"]);
      assert.deepEqual(listTexts(), ["two"]);

      await addHost().show();
      assert.equal(view.getQuery(), "");
      assert.deepEqual(view.getDisplayedItems(), ["one", "two", "three"]);
    });

    it("keeps selection modes distinct from stable IDs named first or none", async () => {
      view = textItemView({
        items: ["later", "first", "none"],
        selection: { initial: { id: "none" } },
      });
      assert.equal(view.getSelectedItem(), "none");

      await view.update({ selection: { initial: { id: "first" } } });
      assert.equal(view.getSelectedItem(), "first");
    });

    it("renders sections at rest and flattens them into one queried result set", async () => {
      view = createSelectList({
        sections: [
          {
            id: "first",
            items: [
              { id: "z", label: "Zulu" },
              { id: "a", label: "Alpha" },
            ],
          },
          {
            id: "second",
            items: [
              { id: "b", label: "Bravo" },
              { id: "m", label: "Mike" },
            ],
          },
        ],
        search: {
          getFilterText: (item) => item.label,
          filter: (items, query, { getFilterText }) =>
            items.filter((item) => getFilterText(item).toLowerCase().includes(query)),
          sort: (left, right) => left.label.localeCompare(right.label),
        },
        renderItem: (item, { highlight }) => ({ primary: highlight(item.label) }),
      });

      assert.deepEqual(
        view.getItems().map(({ id }) => id),
        ["z", "a", "b", "m"],
      );
      assert.deepEqual(
        view.getFilteredItems().map(({ id }) => id),
        ["a", "z", "b", "m"],
      );
      assert.equal(listElement().querySelectorAll(".select-list-separator").length, 1);

      view.getQueryEditor().setText("a");
      await nextUpdate();

      assert.deepEqual(
        view.getFilteredItems().map(({ id }) => id),
        ["a", "b"],
      );
      assert.deepEqual(
        view.getDisplayedItems().map(({ id }) => id),
        ["a", "b"],
      );
      assert.equal(find(".select-list-separator"), null);
    });

    it("runs the applicable primary action with a stable item context", async () => {
      const contexts = [];
      view = createSelectList({
        items: [{ id: "one", label: "One" }],
        getItemId: (item) => item.id,
        search: { getFilterText: (item) => item.label },
        renderItem: (item) => ({ primary: item.label }),
        commands: {
          "spec:open-item": {
            description: "Open the selected item.",
            didDispatch: (event) => contexts.push(event.detail),
          },
        },
        actions: [
          {
            command: "spec:open-item",
            context: "item",
            primary: true,
            disposition: "stay",
          },
        ],
      });

      const result = await view.confirm();

      assert.equal(result.status, "success");
      assert.equal(contexts.length, 1);
      assert.equal(contexts[0].item.id, "one");
      assert.equal(contexts[0].itemId, "one");
      assert.equal(view.getAvailableActions()[0].description, "Open the selected item.");
    });

    it("revalidates action snapshots by ID and never retargets a missing item", async () => {
      const selected = { id: "same", version: 1 };
      const replacement = { id: "same", version: 2 };
      const seen = [];
      view = createSelectList({
        items: [selected],
        getItemId: (item) => item.id,
        search: { getFilterText: (item) => item.id },
        renderItem: (item) => ({ primary: item.id }),
        commands: {
          "spec:inspect-item": (event) => seen.push(event.detail.item),
        },
        actions: [
          {
            command: "spec:inspect-item",
            context: "item",
            disposition: "stay",
          },
        ],
      });
      const context = view.getActionContext("spec");

      await view.update({ items: [replacement] });
      await view.runAction("spec:inspect-item", { context });
      assert.deepEqual(seen, [replacement]);

      const missingContext = view.getActionContext("spec");
      await view.update({ items: [] });
      const result = await view.runAction("spec:inspect-item", { context: missingContext });
      assert.equal(result.status, "unavailable");
      assert.deepEqual(view.getStatus(), {
        type: "warning",
        message: "This action is no longer available.",
      });
      assert.deepEqual(seen, [replacement]);
    });

    it("lets a query source own filtering and receives parsed query metadata", async () => {
      const requests = [];
      view = createSelectList({
        items: [],
        getItemId: (item) => item.id,
        search: {
          getFilterText: (item) => item.label,
          parseQuery: (query) => ({
            text: query.split(":")[0],
            data: { suffix: query.split(":")[1] },
          }),
        },
        renderItem: (item) => ({ primary: item.label }),
        source: {
          mode: "query",
          debounceMs: 0,
          load({ query, parsedQuery }) {
            requests.push({ query, parsedQuery });
            return [{ id: query, label: `Provider result for ${query}` }];
          },
        },
      });

      await addHost().show({ query: "alpha:12" });

      assert.deepEqual(requests, [
        {
          query: "alpha:12",
          parsedQuery: { text: "alpha", data: { suffix: "12" } },
        },
      ]);
      assert.deepEqual(
        view.getDisplayedItems().map(({ id }) => id),
        ["alpha:12"],
      );
      assert.deepEqual(view.getParsedQuery(), { text: "alpha", data: { suffix: "12" } });
    });

    it("keeps filtering aligned when setSource changes the source mode", async () => {
      view = textItemView();
      await view.setQuery("tw");
      assert.deepEqual(view.getDisplayedItems(), ["two"]);

      await view.setSource({
        mode: "query",
        load: () => ["one", "two", "three"],
      });
      assert.deepEqual(view.getDisplayedItems(), ["one", "two", "three"]);

      await view.setSource(null);
      assert.deepEqual(view.getDisplayedItems(), ["two"]);
    });

    it("owns recents ordering, persistence, limits, and standard actions", async (t) => {
      const save = t.mock.fn(async () => undefined);
      view = textItemView({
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
      assert.ok(
        save.mock.calls.some((call) =>
          isDeepStrictEqual(call.arguments, [
            ["two", "three"],
            {
              type: "record",
              id: "two",
              limit: 2,
            },
          ]),
        ),
      );

      await view.selectItemById("two");
      await view.runAction("select-list:remove-recent");
      assert.deepEqual(view.getRecentItemIds(), ["three"]);
      assert.equal(view.getSelectedItem(), "two");
    });

    it("passes explicit record, removal, clear, limit and replacement intents to persistence", async (t) => {
      const save = t.mock.fn();
      view = textItemView({ recents: { adapter: { load: () => [], save } } });
      await view.recordRecentItem("one");
      await view.removeRecentItem("one");
      await view.clearRecentItems();
      await view.setRecentLimit(2);
      await view.setRecentItemIds(["two"]);

      assert.deepEqual(
        save.mock.calls.map((call) => call.arguments).map(([, change]) => change),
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
      view = textItemView({
        recents: { adapter: { load: () => ["one"], save: () => ["one", "two"] } },
      });
      await view.recordRecentItem("one");
      assert.deepEqual(view.getRecentItemIds(), ["one", "two"]);
    });

    it("rejects a non-boolean adapter write-ordering capability", () => {
      assert.throws(
        () =>
          textItemView({
            recents: { adapter: { load: () => [], save: () => {}, serializesWrites: "yes" } },
          }),
        { message: "recents.adapter.serializesWrites must be a boolean." },
      );
    });

    it("does not let a completed save overwrite newer recent state", async () => {
      let finishSave;
      view = textItemView({
        recents: {
          adapter: {
            load: () => [],
            save: () => new Promise((resolve) => (finishSave = resolve)),
          },
        },
      });
      const saving = view.recordRecentItem("one");
      await view.setRecentItemIds(["three"], { persist: false });
      finishSave(["one", "two"]);
      await saving;
      assert.deepEqual(view.getRecentItemIds(), ["three"]);
    });

    it("keeps standard recent actions across command maps and command updates", async (t) => {
      const open = t.mock.fn();
      view = textItemView({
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
      let finishLoad;
      view = textItemView({
        recents: {
          adapter: {
            load: () => new Promise((resolve) => (finishLoad = resolve)),
            save: () => {},
          },
        },
      });

      await view.update({ recentItemIds: ["two"] });
      finishLoad(["one"]);
      await view.recentsReady;

      assert.deepEqual(view.getRecentItemIds(), ["two"]);
    });

    it("applies only the newest adapter reload", async () => {
      let notify;
      let loadCount = 0;
      const pendingLoads = [];
      view = textItemView({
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
      let failLoad;
      view = textItemView({
        recents: {
          adapter: {
            load: () => new Promise((resolve, reject) => (failLoad = reject)),
            save() {},
          },
        },
      });
      const ready = view.recentsReady;
      await view.destroy();
      view = null;

      failLoad(new Error("offline"));

      await assert.doesNotReject(ready);
    });

    it("serializes asynchronous recent persistence in call order", async () => {
      const saves = [];
      const finishSaves = [];
      view = textItemView({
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
      view = textItemView({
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
      addHost().show();

      const result = await view.confirm();

      assert.equal(result.status, "success");
      assert.notEqual(opened.mock.callCount(), 0);
      assert.equal(host.isVisible(), false);
      assert.deepEqual(view.getStatus(), { type: "error", message: "History is read-only" });
    });
  });

  afterEach(async () => {
    if (host) {
      await host.destroy();
      host = null;
    }
    if (view) {
      await view.destroy();
      view = null;
    }
  });

  describe("overflow sections", () => {
    const naturalItems = ["Auto", "one", "two", "three"];
    const overflowSections = [
      { id: "current", items: ["Auto", "three"] },
      { id: "available", items: ["one", "two"] },
    ];

    async function openList(maxHeight) {
      view = createSelectList({
        items: naturalItems,
        overflowSections,
        selection: { initial: { id: "three" } },
        renderItem: (item) => {
          const row = document.createElement("li");
          row.textContent = item;
          row.style.cssText =
            "height: 30px; line-height: 30px; padding: 0; margin: 0; border: 0; box-sizing: border-box";
          return row;
        },
      });
      const scroller = find("ol.list-group");
      scroller.style.maxHeight = `${maxHeight}px`;
      addHost().show();
      await view.update({});
      return scroller;
    }

    it("preserves the natural order without a separator when the viewport fits", async () => {
      const scroller = await openList(1000);

      assert.equal(scroller.scrollHeight, scroller.clientHeight);
      assert.deepEqual(view.getDisplayedItems(), naturalItems);
      assert.equal(find(".select-list-separator"), null);
      assert.equal(view.getSelectedItemId(), "three");
      assert.equal(listElement().querySelectorAll("li.selected").length, 1);
    });

    it("hoists only an overflowing list and restores its order after resizing", async (t) => {
      const scroller = await openList(80);
      assert.ok(scroller.scrollHeight > scroller.clientHeight);
      assert.deepEqual(view.getDisplayedItems(), ["Auto", "three", "one", "two"]);
      assert.equal(find(".select-list-separator").previousElementSibling.textContent, "three");
      await view.selectItemById("two");
      const selectionChanged = t.mock.fn();
      view.onDidChangeSelection(selectionChanged);

      scroller.style.maxHeight = "1000px";
      await conditionPromise(() => view.getDisplayedItems()[1] === "one");

      assert.deepEqual(view.getDisplayedItems(), naturalItems);
      assert.equal(find(".select-list-separator"), null);
      assert.equal(view.getSelectedItemId(), "two");
      assert.equal(selectionChanged.mock.callCount(), 0);
      assert.equal(listElement().querySelectorAll("li.selected").length, 1);
    });

    it("does not let its own separator create or perpetuate overflow", async () => {
      const scroller = await openList(1000);
      const naturalHeight = scroller.getBoundingClientRect().height;
      scroller.style.maxHeight = `${naturalHeight}px`;
      await view.update({});
      assert.equal(scroller.scrollHeight, scroller.clientHeight);
      assert.equal(find(".select-list-separator"), null);

      scroller.style.maxHeight = `${naturalHeight - 1}px`;
      await view.update({});
      assert.notEqual(find(".select-list-separator"), null);
      scroller.style.maxHeight = `${naturalHeight}px`;
      await view.update({});

      assert.deepEqual(view.getDisplayedItems(), naturalItems);
      assert.equal(find(".select-list-separator"), null);
      assert.equal(scroller.scrollHeight, scroller.clientHeight);
    });

    it("filters the natural source and restores overflow sections after clearing the query", async () => {
      await openList(80);
      view.getQueryEditor().setText("t");
      await nextUpdate();

      assert.deepEqual(view.getDisplayedItems(), ["two", "three", "Auto"]);
      assert.equal(find(".select-list-separator"), null);
      view.getQueryEditor().setText("");
      await view.update({});

      assert.deepEqual(view.getDisplayedItems(), ["Auto", "three", "one", "two"]);
      assert.notEqual(find(".select-list-separator"), null);
    });

    it("removes the alternative explicitly while retaining the flat source and selection", async () => {
      await openList(80);
      await view.update({ overflowSections: null });

      assert.deepEqual(view.getDisplayedItems(), naturalItems);
      assert.equal(view.getSelectedItemId(), "three");
      assert.equal(find(".select-list-separator"), null);
    });

    it("rejects alternatives that replace or omit source items without changing the list", async () => {
      await openList(1000);
      assert.throws(
        () => view.update({ overflowSections: [{ id: "current", items: ["Auto", "other"] }] }),
        { message: "overflowSections must contain exactly the same items as items." },
      );
      assert.deepEqual(view.getDisplayedItems(), naturalItems);
      assert.equal(view.getSelectedItemId(), "three");
    });
  });

  describe("row geometry", () => {
    let pixelRatio;

    beforeEach(() => {
      pixelRatio = testMocks.getter(window, "devicePixelRatio", () => 1);
    });

    function naturalRow(text) {
      const row = document.createElement("li");
      row.style.cssText =
        "display: block; line-height: 20.25px; padding: 3.2px 0; margin: 0; border: 0; min-height: 0; box-sizing: border-box";
      const label = document.createElement("div");
      label.className = "primary-line";
      label.style.whiteSpace = "pre";
      label.textContent = text;
      row.appendChild(label);
      return row;
    }

    async function showNaturalRows(items, renderItem = naturalRow) {
      view = createSelectList({ items, renderItem });
      const scroller = find('ol[role="listbox"]');
      scroller.style.cssText =
        "height: 103px; max-height: 103px; overflow-y: auto; padding: 0; margin: 0; border: 0";
      await addHost().show();
      await nextUpdate();
      return scroller;
    }

    it("preserves the viewport on status updates and reveals an explicitly selected item", async () => {
      const scroller = await showNaturalRows(
        Array.from({ length: 40 }, (_, index) => `row-${index}`),
      );
      await view.selectIndex(20);
      scroller.scrollTop = 0;

      await view.setStatus({ message: "Ready" });
      assert.equal(scroller.scrollTop, 0);

      assert.equal(view.scrollToItem("row-20"), true);
      await nextUpdate();
      assert.equal(view.getSelectedItem(), "row-20");
      assert.ok(scroller.scrollTop > 0);
    });

    it("reveals a retained selection after its row moves in updated results", async () => {
      const items = Array.from({ length: 40 }, (_, index) => `row-${index}`);
      const scroller = await showNaturalRows(items);
      assert.equal(view.getSelectedItem(), "row-0");

      await view.setItems(items.toReversed());

      assert.equal(view.getSelectedItem(), "row-0");
      assert.ok(scroller.scrollTop > 0);
    });

    it("keeps the viewport independent of selection on a passive source refresh", async () => {
      const items = Array.from({ length: 40 }, (_, index) => `row-${index}`);
      const scroller = await showNaturalRows(items);
      scroller.scrollTop = 360;
      const top = scroller.scrollTop;
      await view.setItems(items.slice(1), { preserveViewport: true });
      assert.equal(view.getSelectedItem(), "row-1");
      assert.equal(scroller.scrollTop, top);
      await view.refresh({ preserveViewport: true });
      assert.equal(scroller.scrollTop, top);
      await view.selectNext();
      assert.ok(scroller.scrollTop < top);

      scroller.scrollTop = top;
      const move = view.selectNext();
      await Promise.all([move, view.refresh({ preserveViewport: true })]);
      assert.equal(view.getSelectedItem(), "row-3");
      assert.ok(scroller.scrollTop < top);
    });

    it("keeps the label at a stable position while stepping past either viewport edge", async () => {
      const scroller = await showNaturalRows(
        Array.from({ length: 40 }, (_, index) => `row-${index}`),
      );
      const downPositions = [];
      const upPositions = [];

      function selectedLabelPosition() {
        const viewport = scroller.getBoundingClientRect();
        const selected = find('li[aria-selected="true"]');
        const row = selected.getBoundingClientRect();
        assert.equal(row.height, 27);
        assert.ok(!(row.top < viewport.top - 0.02));
        assert.ok(!(row.bottom > viewport.bottom + 0.02));
        return selected.querySelector(".primary-line").getBoundingClientRect().top - viewport.top;
      }

      await view.selectIndex(9);
      for (let index = 10; index < 20; index++) {
        await view.selectNext();
        assert.equal(view.getSelectedItem(), `row-${index}`);
        downPositions.push(selectedLabelPosition());
      }
      assert.ok(scroller.scrollTop > 0);
      assert.ok(Math.max(...downPositions) - Math.min(...downPositions) < 0.02);

      // Bring the leading edge into view before sampling repeated upward moves.
      await view.selectIndex(16);
      for (let index = 15; index > 5; index--) {
        await view.selectPrevious();
        assert.equal(view.getSelectedItem(), `row-${index}`);
        upPositions.push(selectedLabelPosition());
      }
      assert.ok(Math.max(...upPositions) - Math.min(...upPositions) < 0.02);
    });

    it("preserves different natural heights and follows content changes without a rerender", async () => {
      await showNaturalRows(["one", "two\nlines"]);
      const rows = Array.from(listElement().querySelectorAll('li[role="option"]'));
      assert.equal(rows[0].getBoundingClientRect().height, 27);
      assert.equal(rows[1].getBoundingClientRect().height, 47);

      rows[0].querySelector(".primary-line").textContent = "one\ntwo\nthree";
      assert.equal(rows[0].getBoundingClientRect().height, 68);
      assert.equal(rows[1].getBoundingClientRect().height, 47);

      rows[0].querySelector(".primary-line").textContent = "one";
      assert.equal(rows[0].getBoundingClientRect().height, 27);
    });

    it("keeps separators thin and their vertical spacing on the pixel grid", async () => {
      view = createSelectList({
        sections: [
          { id: "first", items: ["one", "two"] },
          { id: "second", items: ["three"] },
        ],
        renderItem: naturalRow,
      });
      view.getElement().style.setProperty("--ui-spacing", "10.4px");
      await addHost().show();
      await nextUpdate();
      const separator = find('[role="separator"]');
      const style = getComputedStyle(separator);
      assert.equal(separator.getBoundingClientRect().height, 1);
      assert.equal(parseFloat(style.marginTop), 5);
      assert.equal(parseFloat(style.marginBottom), 5);
      assert.equal(style.padding, "0px");
    });

    it("lets a consumer override the default with an explicit row height", async () => {
      const stylesheet = lumine.styles.addStyleSheet(
        ".spec-select-list-fixed-height { height: 35.5px; }",
      );
      try {
        await showNaturalRows(["fixed"], (text) => {
          const row = naturalRow(text);
          row.className = "spec-select-list-fixed-height";
          return row;
        });
        assert.equal(find('li[role="option"]').getBoundingClientRect().height, 35.5);
      } finally {
        stylesheet.dispose();
      }
    });

    it("leaves legacy select-list markup without a listbox role at its natural size", () => {
      // Autocomplete also uses these classes, but owns its row measurements.
      const container = document.createElement("div");
      container.className = "select-list";
      const scroller = document.createElement("ol");
      scroller.className = "list-group";
      const row = naturalRow("completion");
      row.setAttribute("role", "option");
      scroller.appendChild(row);
      container.appendChild(scroller);
      globalThis.attachToDOM(container);

      const height = row.getBoundingClientRect().height;
      assert.ok(height > 26);
      assert.ok(height < 27);
    });

    it("updates its pixel size on resolution changes and releases listeners while detached", async (t) => {
      view = textItemView();
      const element = view.getElement();
      const container = document.createElement("div");
      globalThis.attachToDOM(container);
      const queries = [];
      const matchMedia = window.matchMedia.bind(window);
      t.mock.method(window, "matchMedia", (queryText) => {
        const query = matchMedia(queryText);
        if (queryText.startsWith("(resolution:")) {
          t.mock.method(query, "addEventListener");
          t.mock.method(query, "removeEventListener");
          queries.push(query);
        }
        return query;
      });

      assert.equal(queries.length, 0);
      container.appendChild(element);
      assert.equal(queries.length, 1);
      assert.equal(element.style.getPropertyValue("--select-list-pixel-size"), "1px");

      pixelRatio.mock.mockImplementation(() => 2);
      queries[0].dispatchEvent(new Event("change"));
      assert.ok(
        queries[0].removeEventListener.mock.calls.some((call) =>
          isDeepStrictEqual(call.arguments, [
            "change",
            queries[0].addEventListener.mock.calls.at(-1).arguments[1],
          ]),
        ),
      );
      assert.equal(queries.length, 2);
      assert.equal(element.style.getPropertyValue("--select-list-pixel-size"), "0.5px");

      element.remove();
      assert.ok(
        queries[1].removeEventListener.mock.calls.some((call) =>
          isDeepStrictEqual(call.arguments, [
            "change",
            queries[1].addEventListener.mock.calls.at(-1).arguments[1],
          ]),
        ),
      );
      pixelRatio.mock.mockImplementation(() => 1.25);
      container.appendChild(element);
      assert.equal(queries.length, 3);
      assert.equal(element.style.getPropertyValue("--select-list-pixel-size"), "0.8px");

      await view.destroy();
      view = null;
      assert.ok(
        queries[2].removeEventListener.mock.calls.some((call) =>
          isDeepStrictEqual(call.arguments, [
            "change",
            queries[2].addEventListener.mock.calls.at(-1).arguments[1],
          ]),
        ),
      );
    });
  });

  describe("rendering and filtering", () => {
    it("distinguishes the automatic result icon from the mode checkmark without indenting rows", async () => {
      view = createSelectList({
        items: ["Auto", "JavaScript"],
        itemsClassList: ["mark-active"],
        renderItem: (item) => ({
          className: item === "Auto" ? "active" : "auto-selected",
          primary: item,
          trailing: item === "JavaScript" ? [{ text: "source.js", className: "badge" }] : [],
        }),
      });
      addHost().show();
      await nextUpdate();
      const active = find("li.active");
      const automatic = find("li.auto-selected");
      const checkmark = getComputedStyle(active, "::before").content;
      const resultIcon = getComputedStyle(automatic, "::before").content;

      assert.ok(checkmark.includes(String.fromCodePoint(0xf03a)));
      assert.ok(resultIcon.includes(String.fromCodePoint(0xf0e4)));
      assert.notEqual(resultIcon, checkmark);
      assert.ok(
        Math.abs(
          active.querySelector(".primary-line").getBoundingClientRect().left -
            automatic.querySelector(".primary-line").getBoundingClientRect().left,
        ) < 1,
      );
      assert.equal(automatic.querySelector(".badge").textContent, "source.js");
      assert.equal(listElement().querySelectorAll("li.selected").length, 1);
    });

    it("renders all items initially and filters them as the query changes", async () => {
      view = textItemView();
      assert.deepEqual(listTexts(), ["one", "two", "three"]);

      view.getQueryEditor().setText("tw");
      await nextUpdate();
      assert.deepEqual(listTexts(), ["two"]);

      view.getQueryEditor().setText("");
      await nextUpdate();
      assert.deepEqual(listTexts(), ["one", "two", "three"]);
    });

    it("filters via search.getFilterText for object items", async () => {
      view = createSelectList({
        items: [
          { id: "alpha", name: "alpha" },
          { id: "beta", name: "beta" },
        ],
        search: { getFilterText: (item) => item.name },
        renderItem: (item) => {
          const li = document.createElement("li");
          li.textContent = item.name;
          return li;
        },
      });

      view.getQueryEditor().setText("bet");
      await nextUpdate();
      assert.deepEqual(listTexts(), ["beta"]);
    });

    it("renders separators between declared sections", async () => {
      view = textItemView({
        items: undefined,
        sections: [
          { id: "first", items: ["one"] },
          { id: "second", items: ["two", "three"] },
        ],
      });

      let separator = find(".select-list-separator");
      assert.equal(separator.tagName, "LI");
      assert.equal(separator.getAttribute("role"), "separator");
      assert.equal(separator.previousElementSibling.textContent, "one");
      assert.equal(separator.nextElementSibling.textContent, "two");
      assert.deepEqual(view.getDisplayedItems(), ["one", "two", "three"]);

      await view.selectNext();
      assert.equal(view.getSelectedItem(), "two");
      assert.equal(find("li.selected").textContent, "two");

      await view.setSections([
        { id: "first", items: ["one", "two"] },
        { id: "second", items: ["three"] },
      ]);
      separator = find(".select-list-separator");
      assert.equal(separator.previousElementSibling.textContent, "two");
      assert.equal(separator.nextElementSibling.textContent, "three");
    });

    it("supports custom stable item identifiers inside sections", () => {
      const items = [{ name: "alpha" }, { name: "beta" }];
      view = createSelectList({
        sections: [
          { id: "first", items: [items[0]] },
          { id: "second", items: [items[1]] },
        ],
        getItemId: (item) => item.name.toUpperCase(),
        search: { getFilterText: (item) => item.name },
        renderItem: (item) => ({ primary: item.name }),
      });

      const separator = find(".select-list-separator");
      assert.equal(separator.previousElementSibling.textContent, "alpha");
      assert.equal(separator.nextElementSibling.textContent, "beta");
    });

    it("limits rendering to the core page behind the Show more row", () => {
      view = textItemView({
        items: Array.from({ length: 101 }, (_, index) => `item-${index}`),
      });
      assert.equal(listTexts().length, 100);
      assert.equal(listTexts().at(-1), "Show more…");
    });

    it("renders emptyMessage when no items match", async () => {
      view = textItemView({ emptyMessage: "nothing here" });
      view.getQueryEditor().setText("zzz");
      await nextUpdate();
      assert.equal(find(".empty-message").textContent, "nothing here");
    });

    it("renders two-line items from {primary, secondary} descriptors", () => {
      view = createSelectList({
        items: ["item"],
        renderItem: (item) => ({ primary: item, secondary: "detail" }),
      });
      const li = find("li");
      assert.equal(li.classList.contains("two-lines"), true);
      assert.equal(li.querySelector(".primary-line").textContent, "item");
      assert.equal(li.querySelector(".secondary-line").textContent, "detail");
    });

    it("aligns a descriptor's secondary line with primary text after an icon", () => {
      view = createSelectList({
        items: ["item"],
        renderItem: (item) => ({
          icon: ["icon-file-text"],
          primary: item,
          secondary: "detail",
        }),
      });
      addHost().show();

      const primaryText = find(".primary-text").getBoundingClientRect();
      const secondaryText = document.createRange();
      secondaryText.selectNodeContents(find(".secondary-line"));
      assert.ok(Math.abs(secondaryText.getBoundingClientRect().left - primaryText.left) <= 1);
    });

    describe("descriptor row layout", () => {
      async function showRows(descriptors, width = 240) {
        view = createSelectList({
          items: descriptors.map((_, index) => String(index)),
          renderItem: (index) => descriptors[Number(index)],
        });
        await addHost().show();
        find("ol.list-group").style.width = `${width}px`;
        return Array.from(listElement().querySelectorAll("li"));
      }

      function center(element) {
        const { top, height } = element.getBoundingClientRect();
        return top + height / 2;
      }

      it("truncates long labels beside badges while preserving icons and description alignment", async () => {
        const [shortRow, longRow] = await showRows(
          ["Repository", "Repository with a very long name ".repeat(12)].map((primary) => ({
            icon: ["icon-repo"],
            primary,
            secondary: "C:/Projects/repository",
            trailing: [{ text: "master", className: "badge" }],
          })),
        );

        for (const width of [240, 120]) {
          find("ol.list-group").style.width = `${width}px`;
          const line = longRow.querySelector(".primary-line");
          const text = longRow.querySelector(".primary-text");
          const badge = longRow.querySelector(".badge");
          const icon = getComputedStyle(line, "::before");
          const description = document.createRange();
          description.selectNodeContents(longRow.querySelector(".secondary-line"));

          assert.equal(
            line.getBoundingClientRect().height,
            shortRow.querySelector(".primary-line").getBoundingClientRect().height,
          );
          assert.ok(Math.abs(center(badge) - center(line)) <= 1);
          assert.ok(text.scrollWidth > text.clientWidth);
          assert.ok(text.getBoundingClientRect().right <= badge.getBoundingClientRect().left);
          assert.ok(
            Math.abs(
              description.getBoundingClientRect().left - text.getBoundingClientRect().left,
            ) <= 1,
          );
          assert.ok(
            Math.abs(
              text.getBoundingClientRect().left -
                line.getBoundingClientRect().left -
                (parseFloat(icon.width) +
                  parseFloat(icon.marginLeft) +
                  parseFloat(icon.marginRight)),
            ) <
              0.5 * 10 ** -1,
          );
        }
      });

      it("keeps mixed status text and a badge in order on the primary line", async () => {
        const [plainRow, statusRow] = await showRows([
          { primary: "Repository" },
          {
            primary: "Repository with a long name ".repeat(12),
            trailing: [
              { text: "+7", className: "text-success" },
              { text: "↑2" },
              { text: "main", className: "badge" },
            ],
          },
        ]);
        const line = statusRow.querySelector(".primary-line");
        const chips = Array.from(statusRow.querySelector(".trailing-block").children);

        assert.equal(
          line.getBoundingClientRect().height,
          plainRow.querySelector(".primary-line").getBoundingClientRect().height,
        );
        for (const chip of chips) {
          assert.ok(Math.abs(center(chip) - center(line)) <= 1);
        }
        for (let index = 1; index < chips.length; index++) {
          assert.ok(
            chips[index - 1].getBoundingClientRect().right <=
              chips[index].getBoundingClientRect().left,
          );
        }
      });

      it("contains an overlong trailing badge in a narrow primary line", async () => {
        const [plainRow, narrowRow] = await showRows(
          [
            { primary: "Repository" },
            {
              icon: ["icon-repo"],
              primary: "Repository",
              trailing: [{ text: "feature/very-long-branch-name/".repeat(12), className: "badge" }],
            },
          ],
          120,
        );
        const line = narrowRow.querySelector(".primary-line");
        const trailing = narrowRow.querySelector(".trailing-block");

        assert.equal(
          line.getBoundingClientRect().height,
          plainRow.querySelector(".primary-line").getBoundingClientRect().height,
        );
        assert.ok(trailing.getBoundingClientRect().right <= line.getBoundingClientRect().right);
        assert.ok(line.scrollWidth <= line.clientWidth);
        assert.ok(trailing.scrollWidth > trailing.clientWidth);
      });

      it("lets a tall badge enlarge the line without covering its description or the next row", async () => {
        const badge = document.createElement("span");
        badge.className = "badge";
        badge.textContent = "main";
        badge.style.cssText = "font-size: 32px; padding-block: 12px";
        const [tallRow, nextRow] = await showRows([
          { primary: "Repository", secondary: "C:/Projects/repository", trailing: [badge] },
          { primary: "Next repository" },
        ]);
        const line = tallRow.querySelector(".primary-line");
        const description = tallRow.querySelector(".secondary-line");

        assert.ok(
          badge.getBoundingClientRect().height > parseFloat(getComputedStyle(line).lineHeight),
        );
        assert.ok(line.getBoundingClientRect().height >= badge.getBoundingClientRect().height);
        assert.ok(Math.abs(center(tallRow.querySelector(".primary-text")) - center(badge)) <= 1);
        assert.ok(description.getBoundingClientRect().top >= badge.getBoundingClientRect().bottom);
        assert.ok(
          nextRow.getBoundingClientRect().top >= description.getBoundingClientRect().bottom,
        );
      });
    });

    it("passes matchIndices aligned with the filter key to renderItem", async () => {
      view = createSelectList({
        items: ["abc", "xyz"],
        renderItem: (item, { filterKey, matchIndices, highlight }) => {
          const li = document.createElement("li");
          // Handed back explicitly rather than defaulted, so the assertion is
          // about the indices lining up with the filter key.
          li.appendChild(highlight(filterKey, matchIndices));
          return li;
        },
      });

      view.getQueryEditor().setText("ac");
      await nextUpdate();
      const matches = listElement().querySelectorAll(".character-match");
      assert.deepEqual(
        Array.from(matches, (m) => m.textContent),
        ["a", "c"],
      );
    });

    it("hands a descriptor's didRender the finished element", async () => {
      const rendered = [];
      view = createSelectList({
        items: ["one", "two"],
        renderItem: (item) => ({
          primary: item,
          didRender: (li) => {
            li.dataset.item = item;
            rendered.push(li);
          },
        }),
      });

      await nextUpdate();
      assert.equal(rendered.length, 2);
      assert.equal(rendered[0].tagName, "LI");
      assert.deepEqual(
        Array.from(listElement().querySelectorAll("li"), (li) => li.dataset.item),
        ["one", "two"],
      );
    });

    it("disposes descriptor decorations and custom row views when rows are replaced", async (t) => {
      const descriptorDispose = t.mock.fn();
      const rowDestroy = t.mock.fn();
      view = createSelectList({
        items: ["descriptor"],
        renderItem: (item) => {
          if (item === "descriptor") {
            return {
              primary: item,
              didRender: () => ({ dispose: descriptorDispose }),
            };
          }
          const element = document.createElement("li");
          element.textContent = item;
          return { element, destroy: rowDestroy };
        },
      });

      await view.setItems(["custom"]);
      assert.equal(descriptorDispose.mock.callCount(), 1);

      await view.destroy();
      view = null;
      assert.equal(rowDestroy.mock.callCount(), 1);
    });

    it("keeps managed row views mounted when a selection rerenders them", async () => {
      view = createSelectList({
        items: ["one", "two"],
        renderItem: (item) => {
          const element = document.createElement("li");
          element.textContent = item;
          return {
            element,
            destroy() {
              element.remove();
            },
          };
        },
      });
      await nextUpdate();

      await view.selectNext();

      assert.deepEqual(
        Array.from(listElement().querySelectorAll("li"), (item) => item.textContent),
        ["one", "two"],
      );
      assert.equal(find("li.selected").textContent, "two");
    });

    it("passes a highlight function bound to the item's own match indices", async () => {
      view = createSelectList({
        items: ["abc", "xyz"],
        renderItem: (item, { filterKey, highlight }) => {
          const li = document.createElement("li");
          li.appendChild(highlight(filterKey));
          return li;
        },
      });

      view.getQueryEditor().setText("ac");
      await nextUpdate();
      const matches = listElement().querySelectorAll(".character-match");
      assert.deepEqual(
        Array.from(matches, (m) => m.textContent),
        ["a", "c"],
      );
    });

    it("matches Unicode case without removing accents or changing displayed text", async () => {
      view = createSelectList({ items: ["🙂ŻÓŁĆ.txt", "🙂żółć.txt", "zolc.txt"] });

      view.getQueryEditor().setText("żółć");
      await nextUpdate();

      assert.deepEqual([...view.getDisplayedItems()].sort(), ["🙂ŻÓŁĆ.txt", "🙂żółć.txt"].sort());
      assert.deepEqual(listTexts().sort(), ["🙂ŻÓŁĆ.txt", "🙂żółć.txt"].sort());
      assert.deepEqual(
        Array.from(listElement().querySelectorAll(".character-match"), (m) => m.textContent).sort(),
        ["ŻÓŁĆ", "żółć"].sort(),
      );
    });

    it("matches an ASCII candidate with a Unicode case variant in the query", async () => {
      view = createSelectList({ items: ["Kb", "kb"] });

      view.getQueryEditor().setText("Kb");
      await nextUpdate();

      assert.deepEqual(listTexts().sort(), ["Kb", "kb"].sort());
      assert.deepEqual(
        Array.from(listElement().querySelectorAll(".character-match"), (m) => m.textContent).sort(),
        ["Kb", "kb"].sort(),
      );
    });

    it("highlights a folded character once even when it matches multiple query characters", async () => {
      view = createSelectList({
        items: ["Straße"],
        search: { ignoreDiacritics: true },
      });

      for (const query of ["ss", "strasse"]) {
        view.getQueryEditor().setText(query);
        await nextUpdate();

        assert.deepEqual(view.getDisplayedItems(), ["Straße"]);
        assert.deepEqual(listTexts(), ["Straße"]);
        assert.deepEqual(
          Array.from(listElement().querySelectorAll(".character-match"), (m) => m.textContent),
          [query === "ss" ? "ß" : "Straße"],
        );
      }
    });

    it("keeps Unicode row text intact when highlighting matches after and inside surrogate pairs", async () => {
      view = createSelectList({
        items: ["😀éx😀"],
        search: { ignoreDiacritics: true },
      });

      view.getQueryEditor().setText("😀x");
      await nextUpdate();

      assert.deepEqual(view.getDisplayedItems(), ["😀éx😀"]);
      assert.deepEqual(listTexts(), ["😀éx😀"]);
      const matches = listElement().querySelectorAll(".character-match");
      assert.deepEqual(
        Array.from(matches, (m) => m.textContent),
        ["😀", "x"],
      );
    });

    it("lets highlight take explicit indices, for callers that shift offsets", async () => {
      view = createSelectList({
        items: ["abc"],
        renderItem: (item, { highlight }) => {
          const li = document.createElement("li");
          li.appendChild(highlight(`>${item}`, [1, 3]));
          return li;
        },
      });

      await nextUpdate();
      const matches = listElement().querySelectorAll(".character-match");
      assert.deepEqual(
        Array.from(matches, (m) => m.textContent),
        ["a", "c"],
      );
    });

    it("does not compute match indices unless highlight is called without them", async (t) => {
      const getMatchIndicesSpy = t.mock.method(SelectList.prototype, "getMatchIndices");

      view = createSelectList({
        items: ["abc"],
        renderItem: (item, { highlight }) => {
          const li = document.createElement("li");
          li.appendChild(highlight(item, [0]));
          return li;
        },
      });

      await nextUpdate();
      assert.equal(getMatchIndicesSpy.mock.callCount(), 0);
    });

    it("provides highlight on the re-render path as well", async () => {
      view = createSelectList({
        items: ["abc", "abd"],
        renderItem: (item, { highlight }) => {
          const li = document.createElement("li");
          li.appendChild(highlight(item));
          return li;
        },
      });

      view.getQueryEditor().setText("ab");
      await nextUpdate();
      await view.selectIndex(1);
      const matches = listElement().querySelectorAll("li .character-match");
      assert.deepEqual(
        Array.from(matches, (m) => m.textContent),
        ["ab", "ab"],
      );
    });
  });

  describe("selection", () => {
    it("keeps navigation available without a list scrollport for empty, loading and unmatched sources", async (t) => {
      view = textItemView({ items: [], emptyMessage: "Nothing", search: { worker: false } });
      await addHost().show();
      const reveal = t.mock.method(lumine.scrollbars, "reveal");
      const commands = [
        "core:move-up",
        "core:move-down",
        "core:move-to-top",
        "core:move-to-bottom",
      ];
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
        view = textItemView({
          items: [],
          selection: { allowEmpty: true, initial: { mode: "none" } },
        });
        await addHost().show();
        const reveal = t.mock.method(lumine.scrollbars, "reveal");
        const paint = view.setItems(["one", "two"]);
        assert.equal(view.component.refs.items, undefined);
        assert.doesNotThrow(() =>
          lumine.commands.dispatch(view.getQueryEditor().getElement(), command),
        );
        assert.equal(view.getSelectedItem(), selected);
        assert.equal(reveal.mock.callCount(), 0);
        await paint;
        assert.equal(view.component.refs.items, find('[role="listbox"]'));
      });
    }

    it("reveals the actual rendered scrollport for navigation and repeated boundary actions", async (t) => {
      view = textItemView();
      await addHost().show();
      const scrollport = find('[role="listbox"]');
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
      view = textItemView();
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
      view = textItemView({ selection: { allowEmpty: true, initial: { mode: "none" } } });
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
      view = textItemView({ selection: { allowEmpty: true, initial: { mode: "first" } } });
      assert.equal(view.getSelectedItem(), "one");

      await view.selectPrevious();
      assert.equal(view.getSelectedItem(), null);
    });

    it("names an end rather than emptying the selection when asked for one", async () => {
      view = textItemView({ selection: { allowEmpty: true, initial: { mode: "none" } } });

      await view.selectLast();
      assert.equal(view.getSelectedItem(), "three");
      await view.selectFirst();
      assert.equal(view.getSelectedItem(), "one");
    });

    it("marks the selected item's element and reports selection changes", async () => {
      const selections = [];
      view = textItemView();
      view.onDidChangeSelection(({ item }) => selections.push(item));

      await view.selectNext();
      assert.equal(find("li.selected").textContent, "two");
      assert.equal(selections[selections.length - 1], "two");
    });

    it("selects an item with the middle mouse button without confirming it", async () => {
      const confirmed = [];
      view = textItemView();
      view.onDidConfirmSelection(({ item }) => confirmed.push(item));
      const secondItem = listElement().querySelectorAll("li")[1];
      const event = new MouseEvent("mousedown", {
        bubbles: true,
        button: 1,
        cancelable: true,
      });

      secondItem.dispatchEvent(event);
      await nextUpdate();

      assert.equal(event.defaultPrevented, true);
      assert.equal(view.getSelectedItem(), "two");
      assert.deepEqual(confirmed, []);
    });

    it("confirms the selected item and empty selections", async () => {
      const confirmed = [];
      let confirmedEmpty = false;
      view = textItemView();
      view.onDidConfirmSelection(({ item }) => confirmed.push(item));
      view.onDidConfirmEmptySelection(() => (confirmedEmpty = true));

      view.confirmSelection();
      assert.deepEqual(confirmed, ["one"]);

      view.getQueryEditor().setText("zzz");
      await nextUpdate();
      view.confirmSelection();
      assert.equal(confirmedEmpty, true);
    });

    it("lets its host publish cancellation", () => {
      let cancelled = false;
      view = textItemView();
      addHost().onDidCancel(() => (cancelled = true));
      host.show();
      host.cancel();
      assert.equal(cancelled, true);
    });
  });

  describe("panel management", () => {
    it("registers the query editor only after the lazy host materializes its panel", async () => {
      view = textItemView();
      const queryEditor = view.getQueryEditor();
      addHost();

      assert.equal(lumine.textEditors.roleFor(queryEditor), null);

      host.getPanel();
      assert.equal(lumine.textEditors.roleFor(queryEditor), "input");

      await host.destroy();
      host = null;
      assert.equal(lumine.textEditors.roleFor(queryEditor), null);
    });

    it("shows and hides a modal panel and focuses the query editor", () => {
      view = textItemView();
      addHost();
      assert.equal(host.isVisible(), false);

      host.show();
      assert.equal(host.isVisible(), true);
      assert.ok(lumine.workspace.getModalPanels().includes(host.getPanel()));
      assert.equal(listElement().contains(document.activeElement), true);

      host.hide();
      assert.equal(host.isVisible(), false);

      host.toggle();
      assert.equal(host.isVisible(), true);
    });

    it("resets selection to the first item on every fresh show", async () => {
      view = textItemView();
      addHost().show();
      await view.selectLast();
      assert.equal(view.getSelectedItem(), "three");
      host.hide();

      host.show();

      assert.equal(view.getQuery(), "");
      assert.equal(view.getSelectedItem(), "one");
      assert.equal(view.getSelectedIndex(), 0);
    });

    it("resets selection when a fresh show supplies the same query", async () => {
      view = textItemView();
      await addHost().show({ query: "t" });
      await view.selectLast();
      assert.equal(view.getSelectedItem(), "three");
      host.hide();

      await host.show({ query: "t" });

      assert.equal(view.getSelectedItem(), "two");
      assert.equal(view.getSelectedIndex(), 0);
    });

    it("reapplies an explicit initial selection on a fresh show", async () => {
      view = textItemView({ selection: { initial: { id: "two" } } });
      addHost().show();
      await view.selectLast();
      assert.equal(view.getSelectedItem(), "three");
      host.hide();

      host.show();

      assert.equal(view.getSelectedItem(), "two");
    });

    it("keeps an explicitly empty initial selection on a fresh show", async () => {
      view = textItemView({ selection: { allowEmpty: true, initial: { mode: "none" } } });
      addHost().show();
      await view.selectLast();
      assert.equal(view.getSelectedItem(), "three");
      host.hide();

      host.show();

      assert.equal(view.getSelectedItem(), null);
    });

    it("selects the first item from a reordered snapshot source on fresh show", async () => {
      const snapshots = [
        ["one", "two", "three"],
        ["three", "one", "two"],
      ];
      view = textItemView({
        source: {
          mode: "snapshot",
          load: () => Promise.resolve(snapshots.shift()),
        },
      });
      addHost();
      await host.show();
      await view.selectItemById("two");
      host.hide();

      await host.show();

      assert.deepEqual(view.getItems(), ["three", "one", "two"]);
      assert.equal(view.getSelectedItem(), "three");
      assert.equal(view.getSelectedIndex(), 0);
    });

    it("lets a source publication override the fresh-session selection", async () => {
      view = textItemView({
        source: {
          mode: "snapshot",
          load: () => ({
            items: ["three", "two", "one"],
            selection: { initial: { id: "two" } },
          }),
        },
      });
      addHost();

      await host.show();

      assert.deepEqual(view.getItems(), ["three", "two", "one"]);
      assert.equal(view.getSelectedItem(), "two");
    });

    it("waits through an empty progressive publication for the first source item", async () => {
      view = textItemView({
        source: {
          mode: "snapshot",
          async load({ publish }) {
            await publish([]);
            return ["three", "one", "two"];
          },
        },
      });
      addHost();

      await host.show();

      assert.equal(view.getSelectedItem(), "three");
      assert.equal(view.getSelectedIndex(), 0);
    });

    it("creates the panel hidden on getPanel() and reuses it on show()", () => {
      view = textItemView();
      addHost();
      const panel = host.getPanel();
      assert.equal(panel.isVisible(), false);
      assert.ok(lumine.workspace.getModalPanels().includes(panel));

      host.show();
      assert.equal(host.getPanel(), panel);
      assert.equal(panel.isVisible(), true);
    });

    it("uses the full list model as the panel item", () => {
      view = textItemView();
      addHost();
      assert.equal(host.getPanel().getItem(), view);
    });

    it("emits a fresh-open event whenever a hidden panel is shown", async () => {
      let openCalls = 0;
      view = textItemView();
      addHost().onDidOpen(() => openCalls++);
      host.show();
      assert.equal(openCalls, 1);

      // Showing while already visible does not re-run it.
      host.show();
      assert.equal(openCalls, 1);

      // The panel being shown from outside the model is still a fresh open.
      await view.selectLast();
      assert.equal(view.getSelectedItem(), "three");
      host.hide();
      host.getPanel().show();
      assert.equal(openCalls, 2);
      assert.equal(view.getSelectedItem(), "one");
    });

    it("destroys its panel when the host is destroyed", async () => {
      view = textItemView();
      addHost();
      const panel = host.getPanel();
      await host.destroy();
      host = null;
      assert.ok(!lumine.workspace.getModalPanels().includes(panel));
      assert.equal(view.isDestroyed(), false);
    });
  });

  describe("update()", () => {
    it("replaces items, query and messages", async () => {
      view = textItemView();

      await view.update({ items: ["four", "five"] });
      assert.deepEqual(listTexts(), ["four", "five"]);

      await view.update({ query: "fi" });
      assert.deepEqual(listTexts(), ["five"]);

      // One line, highest source wins: loading covers the status, which covers
      // the resting info line.
      await view.update({
        status: { type: "error", message: "boom" },
        infoMessage: "fyi",
        loadingMessage: "wait",
      });
      assert.equal(find(".loading-message").textContent, "wait");
      assert.equal(find(".status-message"), null);
      assert.equal(find(".info-message"), null);

      await view.update({ loadingMessage: null });
      assert.equal(find(".status-message").textContent, "boom");
      assert.equal(find(".info-message"), null);

      await view.update({ status: null });
      assert.equal(find(".info-message").textContent, "fyi");
    });

    it("leaves model, query, DOM, and events unchanged when an atomic update fails", async (t) => {
      view = createSelectList({
        items: [
          { id: "one", label: "One" },
          { id: "two", label: "Two" },
        ],
        search: { getFilterText: (item) => item.label },
        renderItem: (item) => ({ primary: item.label }),
      });
      await view.selectItemById("two");
      const itemChanges = t.mock.fn();
      const selectionChanges = t.mock.fn();
      view.onDidChangeItems(itemChanges);
      view.onDidChangeSelection(selectionChanges);

      assert.throws(
        () =>
          view.update({
            items: [
              { id: "duplicate", label: "First" },
              { id: "duplicate", label: "Second" },
            ],
            query: "broken",
            recentItemIds: ["duplicate"],
          }),
        { message: /Duplicate item ID/ },
      );

      assert.equal(view.getQuery(), "");
      assert.deepEqual(
        view.getItems().map(({ id }) => id),
        ["one", "two"],
      );
      assert.equal(view.getSelectedItemId(), "two");
      assert.deepEqual(view.getRecentItemIds(), []);
      assert.deepEqual(
        Array.from(listElement().querySelectorAll("li"), (row) => row.textContent),
        ["One", "Two"],
      );
      assert.equal(itemChanges.mock.callCount(), 0);
      assert.equal(selectionChanges.mock.callCount(), 0);
    });

    it("validates common options before committing a list update", async (t) => {
      const oldCommand = t.mock.fn();
      view = textItemView({ commands: { "spec:old": oldCommand } });

      assert.throws(
        () =>
          view.update({
            items: ["replacement"],
            commands: { "spec:broken": {} },
          }),
        { message: /didDispatch/ },
      );

      assert.deepEqual(view.getItems(), ["one", "two", "three"]);
      assert.deepEqual(listTexts(), ["one", "two", "three"]);
      await lumine.commands.dispatch(view.getElement(), "spec:old");
      assert.notEqual(oldCommand.mock.callCount(), 0);
    });

    it("validates an initial selection in the same model transaction", () => {
      view = textItemView();

      assert.throws(
        () =>
          view.update({
            items: ["replacement"],
            selection: { initial: { id: "missing" } },
          }),
        { message: /No filtered item has ID missing/ },
      );

      assert.deepEqual(view.getItems(), ["one", "two", "three"]);
      assert.equal(view.getSelectedItem(), "one");
      assert.deepEqual(listTexts(), ["one", "two", "three"]);
    });
  });

  describe("the message line", () => {
    it("colours a status by severity and marks an error as an alert", async () => {
      view = textItemView();

      await view.update({ status: { message: "plain" } });
      assert.equal(find(".status-message").classList.contains("text-info"), true);
      assert.equal(find(".status-message").getAttribute("role"), "status");

      await view.update({ status: { type: "warning", message: "careful" } });
      assert.equal(find(".status-message").classList.contains("text-warning"), true);

      await view.update({ status: { type: "error", message: "broken" } });
      assert.equal(find(".status-message").classList.contains("text-error"), true);
      assert.equal(find(".status-message").getAttribute("role"), "alert");
    });

    it("renders a spinner beside every loading message", async () => {
      view = textItemView();
      await view.update({ loadingMessage: "Indexing…", loadingBadge: 7 });
      assert.notEqual(find(".loading .loading-spinner-tiny"), null);
      assert.equal(find(".loading .badge").textContent, "7");
    });

    it("clears a status on the next query change, but keeps a sticky one", async () => {
      view = textItemView({ infoMessage: "resting" });

      await view.update({ status: { type: "error", message: "Enter a value." } });
      view.getQueryEditor().setText("o");
      // Polled rather than awaiting the next update: the render may already
      // have flushed by the time we ask, leaving no next update to wait for.
      await conditionPromise(() => !find(".status-message"));
      // Clearing the overlay uncovers the resting line; nothing had to save it.
      assert.equal(find(".info-message").textContent, "resting");

      await view.update({ status: { type: "error", message: "background", sticky: true } });
      view.getQueryEditor().setText("on");
      // A sticky status is expected not to move, so there is nothing to poll
      // for; flush with an update of our own instead.
      await view.update({});
      assert.equal(find(".status-message").textContent, "background");
    });

    it("expires a status after its duration", async () => {
      view = textItemView({ infoMessage: "resting" });

      await view.update({ status: { message: "Copied", duration: 2000 } });
      assert.equal(find(".status-message").textContent, "Copied");

      specClock.tick(2000);
      assert.equal(view.getStatus(), null);
      await conditionPromise(() => Boolean(find(".info-message")));
      assert.equal(find(".status-message"), null);
    });

    it("cancels a pending expiry when the status is superseded", async () => {
      view = textItemView();

      await view.update({ status: { message: "first", duration: 2000 } });
      await view.update({ status: { message: "second" } });

      // The first message's timer must not wipe the one that replaced it.
      specClock.tick(2000);
      assert.equal(view.getStatus().message, "second");
      assert.equal(find(".status-message").textContent, "second");
    });

    it("cancels a pending expiry when the view is destroyed", async () => {
      view = textItemView();
      await view.update({ status: { message: "Copied", duration: 2000 } });
      await view.destroy();
      view = null;
      // Updating a destroyed etch component throws, so a surviving timer would
      // fail the spec here.
      specClock.tick(2000);
    });

    it("stands the empty message down while a message is showing", async () => {
      view = textItemView({ emptyMessage: "nothing here" });
      view.getQueryEditor().setText("zzz");
      await nextUpdate();
      assert.equal(find(".empty-message").textContent, "nothing here");

      // A failure and an empty result are the same fact; reporting both twice
      // is what stacking used to do.
      await view.update({ status: { type: "error", message: "Load failed." } });
      assert.equal(find(".empty-message"), null);

      await view.update({ status: null, loadingMessage: "Reloading…" });
      assert.equal(find(".empty-message"), null);

      await view.update({ loadingMessage: null });
      assert.equal(find(".empty-message").textContent, "nothing here");
    });

    it("keeps the resting info line alongside an empty list", async () => {
      // A stat line and "no matches" are two different statements.
      view = textItemView({ emptyMessage: "nothing here", infoMessage: "3 items" });
      view.getQueryEditor().setText("zzz");
      await nextUpdate();
      assert.equal(find(".info-message").textContent, "3 items");
      assert.equal(find(".empty-message").textContent, "nothing here");
    });
  });

  describe("contentElement", () => {
    it("renders the content element inside the panel and preserves it across updates", async () => {
      const content = document.createElement("div");
      content.className = "custom-content";
      view = textItemView({ contentElement: content });
      assert.equal(listElement().contains(content), true);

      view.getQueryEditor().setText("tw");
      await nextUpdate();
      assert.equal(listElement().contains(content), true);

      const replacement = document.createElement("div");
      await view.update({ contentElement: replacement });
      assert.equal(listElement().contains(content), false);
      assert.equal(listElement().contains(replacement), true);
    });

    it("supports dialog-style views with no items", () => {
      const content = document.createElement("div");
      content.textContent = "dialog body";
      let confirmedEmpty = false;
      view = createSelectList({
        items: [],
        contentElement: content,
      });
      view.onDidConfirmEmptySelection(() => (confirmedEmpty = true));
      assert.equal(listElement().contains(content), true);
      assert.equal(find("li"), null);

      view.confirmSelection();
      assert.equal(confirmedEmpty, true);
    });
  });

  describe("show more", () => {
    function bigListView(count = 250, props = {}) {
      return textItemView({
        items: Array.from({ length: count }, (_, i) => `item-${String(i).padStart(3, "0")}`),
        ...props,
      });
    }

    it("caps the list at 99 by default and ends it with the Show more row", () => {
      view = bigListView();
      const rows = listElement().querySelectorAll("li");
      assert.equal(rows.length, 100);
      assert.equal(rows[99].textContent, "Show more…");
      assert.equal(rows[99].classList.contains("show-more-item"), true);
    });

    it("keeps raw rows and Show more to one line when reserving an active marker", () => {
      view = bigListView(250, { itemsClassList: ["mark-active"] });
      addHost().show();

      const item = find("li:not(.show-more-item)");
      const showMore = find("li.show-more-item");
      assert.equal(showMore.offsetHeight, item.offsetHeight);
    });

    it("keeps descriptor rows to one line when reserving an active marker", async () => {
      view = bigListView(250, {
        itemsClassList: ["mark-active"],
        renderItem: (item) => ({
          className: item === "item-000" ? "active" : null,
          primary: item,
        }),
      });
      addHost().show();

      const activeItem = find("li.active");
      const inactiveItem = find("li:not(.active, .show-more-item)");
      const showMore = find("li.show-more-item");
      assert.equal(activeItem.querySelector(".primary-line").textContent, "item-000");
      assert.equal(activeItem.offsetHeight, showMore.offsetHeight);
      assert.equal(inactiveItem.offsetHeight, showMore.offsetHeight);

      await view.selectIndex(1);
      const rerenderedShowMore = find("li.show-more-item");
      assert.equal(find("li.active:not(.selected)").offsetHeight, rerenderedShowMore.offsetHeight);
      assert.equal(find("li.selected:not(.active)").offsetHeight, rerenderedShowMore.offsetHeight);
    });

    it("renders no Show more row when everything fits", () => {
      view = bigListView(99);
      const rows = listElement().querySelectorAll("li");
      assert.equal(rows.length, 99);
      assert.equal(find(".show-more-item"), null);
    });

    it("reveals successive pages rather than dropping the remaining matches", async () => {
      view = bigListView(250);
      assert.equal(listElement().querySelectorAll("li").length, 100);

      await view.showMore();
      assert.equal(listElement().querySelectorAll("li").length, 199);

      await view.showMore();
      const rows = listElement().querySelectorAll("li");
      assert.equal(rows.length, 250);
      assert.equal(find(".show-more-item"), null);
    });

    it("keeps displayed records through navigation and renews them only on a page change", async () => {
      view = bigListView(250);
      const records = view.displayedRecords;
      assert.equal(find("ol.list-group").hasAttribute("data-scroll-wheel"), true);
      await view.selectIndex(17);
      await view.selectItemById("item-020");
      assert.equal(view.displayedRecords, records);
      assert.equal(view.getSelectedIndex(), 20);
      await view.selectItemById("item-170");
      assert.notEqual(view.displayedRecords, records);
      assert.equal(view.getSelectedIndex(), 170);
      assert.equal(find("li.selected").getAttribute("aria-selected"), "true");
    });

    it("bounds mounted rows across deep selections, jumps, mixed heights and a source reset", async (t) => {
      const destroyed = t.mock.fn();
      view = bigListView(10000, {
        renderItem: (item, { index }) => {
          const element = document.createElement("li");
          element.style.height = (index % 2 ? 18 : 28) + "px";
          element.textContent = item;
          return { element, destroy: destroyed };
        },
      });
      globalThis.attachToDOM(listElement());
      await view.selectItemById("item-8500");
      const port = find("ol.list-group");
      port.style.cssText = "height:200px;overflow:auto;position:relative";
      view.scrollToSelectedItem();
      const active = () => view.getQueryEditor().getElement().getAttribute("aria-activedescendant");
      assert.equal(find("li.selected").id, active());
      assert.equal(find("li.selected").textContent, "item-8500");
      assert.equal(find("li.selected").getAttribute("aria-posinset"), "8501");
      assert.ok(port.querySelectorAll("li").length < 160);
      for (const top of [0, 50000, 140000, 500, 0]) {
        view.setScrollTop(top);
        assert.equal(document.getElementById(active()), find("li.selected"));
        const options = Array.from(port.querySelectorAll("li[role=option]"));
        for (const y of [port.scrollTop + 1, port.scrollTop + port.clientHeight - 1])
          assert.equal(
            options.some((row) => row.offsetTop <= y && row.offsetTop + row.offsetHeight >= y),
            true,
          );
      }
      await view.selectIndex(8501);
      assert.equal(find("li.selected").textContent, "item-8501");
      assert.notEqual(destroyed.mock.callCount(), 0);
      await view.setItems(["small"]);
      assert.equal(find("li").textContent, "small");
      assert.equal(port.isConnected, false);
    });

    it("keeps the previous page in place when Show More first enables windowing", async () => {
      view = bigListView(1000);
      globalThis.attachToDOM(listElement());
      for (let i = 0; i < 4; i++) await view.showMore();
      const port = find("ol.list-group");
      port.scrollTop = port.scrollHeight;
      const top = port.scrollTop;
      assert.ok(top > 0);
      await view.showMore();
      assert.ok(Math.abs(view.getScrollTop() - top) <= 1);
      assert.equal(find("li.selected").textContent, "item-495");
      assert.ok(find("ol.list-group").querySelectorAll("li").length < 160);
    });

    it("moves an off-page selection into view when results are collapsed", async () => {
      view = bigListView(200);
      await view.selectItemById("item-150");
      assert.equal(view.getSelectedItem(), "item-150");

      await view.resetDisplayedItemLimit();

      assert.equal(view.getDisplayedItems().length, 99);
      assert.equal(view.getSelectedItem(), "item-000");
      assert.equal(view.getSelectedIndex(), 0);
      assert.notEqual(
        view.getQueryEditor().getElement().getAttribute("aria-activedescendant"),
        null,
      );
    });

    it("expands on confirm and selects the first newly revealed item", async () => {
      const confirmed = [];
      view = bigListView(101);
      view.onDidConfirmSelection(({ item }) => confirmed.push(item));
      // selectIndex is the raw path a mouse click takes — no auto-expand.
      await view.selectIndex(99);
      assert.equal(view.getSelectedItem(), null);

      view.confirmSelection();
      await etch.getScheduler().getNextUpdatePromise();

      assert.deepEqual(confirmed, []);
      assert.equal(view.getSelectedItem(), "item-099");
    });

    it("reports null selection while the Show more row is highlighted", async () => {
      const selections = [];
      view = bigListView(200);
      view.onDidChangeSelection(({ item }) => selections.push(item));
      await view.selectIndex(view.getDisplayedItems().length);
      assert.equal(selections[selections.length - 1], null);
    });

    it("auto-expands when keyboard navigation touches the row", async () => {
      const confirmed = [];
      view = bigListView(101);
      view.onDidConfirmSelection(({ item }) => confirmed.push(item));
      await view.selectIndex(98);

      await view.selectNext();

      assert.deepEqual(confirmed, []);
      assert.equal(listElement().querySelectorAll("li").length, 101);
      assert.equal(view.getSelectedItem(), "item-099");
    });

    it("expands a selected Show more row before entering an allowed empty state", async () => {
      view = bigListView(101, {
        selection: { allowEmpty: true, initial: { mode: "first" } },
      });
      await view.selectIndex(99);
      assert.equal(view.getSelectedItem(), null);

      await view.selectNext();

      assert.equal(view.getSelectedItem(), "item-099");
      assert.equal(view.hasMoreItems(), false);
    });

    it("auto-expands on the wrap-around and on select-last, one batch at a time", async () => {
      view = bigListView(250);

      // Wrapping upward from the first item lands on the row: expand instead.
      await view.selectPrevious();
      assert.equal(view.getSelectedItem(), "item-099");
      assert.equal(listElement().querySelectorAll("li").length, 199);

      // Select-last touches the new row: one more batch, no chain.
      await view.selectLast();
      assert.equal(view.getSelectedItem(), "item-198");
      assert.equal(listElement().querySelectorAll("li").length, 250);
      assert.equal(find(".show-more-item"), null);
    });

    it("expands the rest of the matches before it empties the selection", async () => {
      view = bigListView(101, {
        selection: { allowEmpty: true, initial: { mode: "none" } },
      });
      await view.selectIndex(98);

      // The bottom of the list is the Show more row, not the end of the
      // matches, so stepping down reveals them rather than leaving the list.
      await view.selectNext();
      assert.equal(view.getSelectedItem(), "item-099");

      await view.selectLast();
      assert.equal(view.getSelectedItem(), "item-100");
      await view.selectNext();
      assert.equal(view.getSelectedItem(), null);
    });

    it("starts from the base cap again when the query changes", async () => {
      view = bigListView();
      await view.showMore();
      assert.equal(listElement().querySelectorAll("li").length, 199);

      view.getQueryEditor().setText("item-0");
      await nextUpdate();

      // 100 matches (item-000 … item-099) cap back to 99 plus the row.
      assert.equal(listElement().querySelectorAll("li").length, 100);
      assert.notEqual(find(".show-more-item"), null);
    });

    it("keeps the scroll position when the row is clicked", async () => {
      view = bigListView();
      addHost().show();
      const scroller = find("ol.list-group");
      scroller.style.maxHeight = "100px";
      scroller.style.overflowY = "auto";
      scroller.scrollTop = scroller.scrollHeight;
      const before = scroller.scrollTop;
      assert.ok(before > 0);

      view.didClickItem(view.getDisplayedItems().length);
      await etch.getScheduler().getNextUpdatePromise();

      assert.equal(find("ol.list-group"), scroller);
      assert.equal(scroller.scrollTop, before);
    });

    it("scrolls the viewport to the selection when keyboard navigation expands from afar", async () => {
      view = bigListView();
      addHost().show();
      const scroller = find("ol.list-group");
      scroller.style.maxHeight = "100px";
      scroller.style.overflowY = "auto";
      scroller.scrollTop = 0;
      await view.selectIndex(0);

      await view.selectLast();

      assert.equal(view.getSelectedItem(), "item-099");
      assert.ok(scroller.scrollTop > 0);
      const selected = find("li.selected");
      const selRect = selected.getBoundingClientRect();
      const scrRect = scroller.getBoundingClientRect();
      assert.ok(!(selRect.top < scrRect.top - 1));
      assert.ok(!(selRect.bottom > scrRect.bottom + 1));
    });

    it("never hands the sentinel to the consumer's renderer or filter key", () => {
      const rendered = [];
      const keyed = [];
      view = createSelectList({
        items: Array.from({ length: 150 }, (_, i) => ({ id: i, name: `n${i}` })),
        search: {
          getFilterText: (item) => {
            keyed.push(item);
            return item.name;
          },
        },
        renderItem: (item) => {
          rendered.push(item);
          const li = document.createElement("li");
          li.textContent = item.name;
          return li;
        },
      });

      assert.equal(
        rendered.some((item) => item.showMoreSentinel),
        false,
      );
      assert.equal(
        keyed.some((item) => item.showMoreSentinel),
        false,
      );
      assert.notEqual(find(".show-more-item"), null);
    });
  });

  describe("hosted actions", () => {
    it("binds F12 to the shared model rather than unrelated controls using its CSS class", () => {
      view = textItemView();
      const command = "select-list:toggle-keep-open";
      const actual = lumine.keymaps.findKeyBindings({
        command,
        target: view.getQueryEditor().getElement(),
      });
      assert.deepEqual(
        actual.map(({ keystrokes }) => keystrokes),
        ["f12"],
      );
      const styled = document.createElement("div");
      styled.className = "select-list";
      const input = document.createElement("lumine-text-editor");
      input.setAttribute("mini", "");
      styled.appendChild(input);
      assert.deepEqual(lumine.keymaps.findKeyBindings({ command, target: input }), []);
    });

    function repeatableList(disposition = "close", didDispatch = () => {}, props = {}) {
      view = textItemView({
        commands: { "spec:use-item": { didDispatch } },
        actions: [{ command: "spec:use-item", context: "item", primary: true, disposition }],
        ...props,
      });
      addHost().show();
      return view;
    }

    function actionPicker() {
      return lumine.workspace
        .getElement()
        .querySelector(".select-list-actions lumine-input-dialog")
        ?.getModel();
    }

    async function inspectActions(query, count, optionsForIndex) {
      const names = Array.from({ length: count }, (_, i) => `spec:inspect-${100 + i}`);
      repeatableList("stay", () => {}, {
        supportsKeepOpen: false,
        commands: Object.fromEntries(names.map((name) => [name, () => {}])),
        actions: names.map((command, index) => ({
          command,
          context: "item",
          disposition: "stay",
          ...optionsForIndex(index),
        })),
      });
      await host.showActions();
      const picker = actionPicker();
      if (query) await picker.setQuery(query);
      const scroller = picker.getElement().querySelector("ol.list-group");
      scroller.style.cssText = "max-height: 100px; overflow-y: auto";
      return { names, picker, scroller };
    }

    for (const query of ["", "inspect"]) {
      const mode = query ? "filtered" : "unfiltered";

      it(`keeps the scrolled Actions viewport during ${mode} availability refreshes`, async () => {
        let enabled = true;
        const { names, picker, scroller } = await inspectActions(query, 40, (index) => ({
          enabled: () => index !== 3 || enabled,
        }));
        await picker.selectItemById(names[1]);
        const first = scroller.firstElementChild;
        picker.setScrollTop(360);
        const top = picker.getScrollTop();
        assert.ok(top > 0);

        lumine.commands.invalidateAvailability();
        await flushMicrotasks();
        await conditionPromise(() => !picker.isFiltering());
        await new Promise(requestAnimationFrame);
        assert.equal(scroller.firstElementChild, first);
        assert.equal(picker.getScrollTop(), top);

        enabled = false;
        lumine.commands.invalidateAvailability();
        await conditionPromise(() => scroller.querySelector('[aria-disabled="true"]'));
        await new Promise(requestAnimationFrame);
        assert.equal(picker.getScrollTop(), top);
        assert.equal(picker.getSelectedItemId(), names[1]);
        assert.equal(picker.getQuery(), query);

        await picker.selectNext();
        assert.equal(picker.getSelectedItemId(), names[2]);
        assert.ok(picker.getScrollTop() < top);

        await picker.selectFirst();
        picker.setScrollTop(top);
        await picker.setQuery(query ? "inspec" : "inspect");
        assert.equal(picker.getSelectedItemId(), names[0]);
        assert.equal(picker.getScrollTop(), 0);
      });

      it(`keeps the ${mode} Actions viewport when the selected action disappears`, async () => {
        let hidden = null;
        const { names, picker, scroller } = await inspectActions(query, 40, (index) => ({
          when: () => index !== hidden,
        }));
        await picker.selectFirst();
        picker.setScrollTop(360);
        const top = picker.getScrollTop();
        assert.ok(top > 0);

        // The first fallback already has a row. The second one must be mounted again.
        for (const [removed, selected] of [
          [0, 1],
          [1, 0],
          [null, 0],
        ]) {
          hidden = removed;
          lumine.commands.invalidateAvailability();
          await flushMicrotasks();
          await conditionPromise(() => !picker.isFiltering());
          await new Promise(requestAnimationFrame);
          assert.equal(picker.getDisplayedItems().length, removed == null ? 40 : 39);
          assert.equal(picker.getSelectedItemId(), names[selected]);
          assert.equal(scroller.firstElementChild.classList.contains("selected"), true);
          assert.equal(picker.getScrollTop(), top);
        }
        await picker.selectNext();
        assert.equal(picker.getSelectedItemId(), names[1]);
        assert.ok(picker.getScrollTop() < top);
      });

      it(`keeps expanded ${mode} Actions pages when availability changes`, async () => {
        let enabled = true;
        const { names, picker, scroller } = await inspectActions(query, 120, (index) => ({
          enabled: () => index !== 3 || enabled,
        }));
        assert.equal(picker.getDisplayedItems().length, 99);
        await picker.showMore();
        await picker.selectFirst();
        picker.setScrollTop(scroller.scrollHeight);
        const top = picker.getScrollTop();
        assert.ok(top > 0);

        enabled = false;
        lumine.commands.invalidateAvailability();
        await conditionPromise(() => scroller.querySelector('[aria-disabled="true"]'));
        await new Promise(requestAnimationFrame);
        assert.equal(picker.getSelectedItemId(), names[0]);
        assert.equal(picker.getDisplayedItems().length, 120);
        assert.equal(scroller.querySelector(".show-more-item"), null);
        assert.equal(picker.getScrollTop(), top);
      });
    }

    it("consumes right-clicks inside Actions without opening another level", async (t) => {
      const used = t.mock.fn();
      repeatableList("stay", used);
      await host.showActions();
      const picker = actionPicker();
      const selected = picker.getSelectedItemId();
      const trail = lumine.workspace.getModalTrail();
      const request = t.mock.method(picker, "requestActions");
      const row = picker.getElement().querySelector('[role="option"]:not(.selected)');
      const event = new MouseEvent("contextmenu", { button: 2, bubbles: true, cancelable: true });
      row.dispatchEvent(event);
      assert.equal(event.defaultPrevented, true);
      assert.equal(request.mock.callCount(), 0);
      assert.equal(picker.hasAvailableActions(), false);
      assert.deepEqual(picker.getAvailableActions(), []);
      assert.equal(await picker.host.showActions(), false);
      assert.equal(picker.getSelectedItemId(), selected);
      assert.deepEqual(lumine.workspace.getModalTrail(), trail);
      assert.equal(used.mock.callCount(), 0);
      await picker.confirmSelection();
      assert.equal(used.mock.callCount(), 1);
      assert.equal(host.isVisible(), true);
    });

    it("returns to the original list after right-clicking an action and toggling Actions", async () => {
      repeatableList();
      const rightClick = (row) =>
        row.dispatchEvent(
          new MouseEvent("contextmenu", { button: 2, bubbles: true, cancelable: true }),
        );
      rightClick(find('[role="option"]:nth-child(2)'));
      await conditionPromise(() => actionPicker()?.host.isVisible());
      const picker = actionPicker();
      rightClick(picker.getElement().querySelector('[role="option"]'));
      await lumine.commands.dispatch(picker.getQueryEditor().getElement(), "select-list:actions");
      assert.equal(host.isVisible(), true);
      assert.equal(view.getSelectedItem(), "two");
      assert.equal(picker.host.isVisible(), false);
    });

    it("uses the selected item's name and description only for presentation and forwarding", async (t) => {
      const command = "spec:use-item";
      const used = t.mock.fn();
      const presentation = t.mock.fn(({ item }) => ({
        label: item.label,
        description: item.description,
      }));
      const first = { id: "one", label: "Use: one" };
      const second = { id: "two", label: "Use: two", description: "Run the second task." };
      repeatableList("stay", used, {
        items: [first, second],
        getItemId: (item) => item.id,
        search: { getFilterText: (item) => item.label },
        renderItem: (item) => ({ primary: item.label }),
        actions: [{ command, context: "item", primary: true, disposition: "stay", presentation }],
      });
      assert.equal(view.hasAvailableActions(), true);
      assert.equal(view.isActionAvailable(command), true);
      assert.equal((await view.getActionAvailability(command)).status, "available");
      await view.confirmSelection();
      assert.equal(used.mock.callCount(), 1);
      assert.equal(presentation.mock.callCount(), 0);

      assert.equal(view.getAvailableActions()[0].name, "Use: one");
      assert.equal(presentation.mock.callCount(), 1);
      assert.equal(Object.isFrozen(presentation.mock.calls[0].arguments[0]), true);
      await view.selectItemById("two");
      await host.showActions();
      const picker = lumine.workspace
        .getElement()
        .querySelector(".select-list-actions lumine-input-dialog")
        .getModel();
      const target = picker.getElement();
      const forwarded = () => lumine.commands.getCommandPresentation(command, { target });
      assert.equal(picker.getSelectedItem().name, "Use: two");
      assert.equal(picker.getSelectedItem().description, second.description);
      assert.equal(forwarded().displayName, "Use: two");
      assert.equal(forwarded().description, second.description);

      const renamed = { ...second, label: "Run: two" };
      await view.setItems([first, renamed]);
      lumine.commands.invalidateAvailability({ target: view.getElement() });
      await conditionPromise(() => picker.getSelectedItem()?.name === renamed.label);
      assert.equal(forwarded().displayName, renamed.label);

      const replacement = { ...renamed, description: "Run the changed task." };
      await view.setItems([first, replacement]);
      lumine.commands.invalidateAvailability({ target: view.getElement() });
      await conditionPromise(
        () => picker.getSelectedItem()?.description === replacement.description,
      );
      assert.equal(forwarded().description, replacement.description);
      await picker.setQuery("changed");
      await conditionPromise(() => !picker.isFiltering());
      assert.deepEqual(
        picker.getFilteredItems().map((item) => item.command),
        [command],
      );
      await picker.confirmSelection();
      assert.equal(used.mock.calls.at(-1).arguments[0].detail.item, replacement);
      assert.equal(
        lumine.commands.getCommandPresentation(command, { target: view.getElement() }).displayName,
        "Spec: Use Item",
      );
    });

    it("executes the same registered toggle action from F12 and the Actions list", async () => {
      repeatableList();
      const query = view.getQueryEditor().getElement();
      assert.equal(view.isKeepOpen(), false);
      assert.equal(
        view
          .getAvailableActions()
          .some(({ command }) => command === "select-list:toggle-keep-open"),
        true,
      );
      lumine.keymaps.handleKeyboardEvent(buildKeydownEvent({ key: "F12", target: query }));
      await conditionPromise(() => view.isKeepOpen());
      assert.equal(host.getPanel().getElement().hasAttribute("keep-open"), true);

      await host.showActions();
      const picker = lumine.workspace
        .getElement()
        .querySelector(".select-list-actions lumine-input-dialog")
        .getModel();
      assert.equal(
        picker.getActions().some(({ command }) => command === "select-list:toggle-keep-open"),
        false,
      );
      await picker.selectItemById("select-list:toggle-keep-open");
      await picker.confirmSelection();
      assert.equal(view.isKeepOpen(), false);
      assert.equal(host.isVisible(), true);
      assert.equal(host.getPanel().getElement().hasAttribute("keep-open"), false);
    });

    it("preserves the rows, action control and viewport when F12 toggles", async () => {
      repeatableList("close", () => {}, {
        items: Array.from({ length: 40 }, (_, index) => `item-${index}`),
      });
      const scroller = find("ol.list-group");
      scroller.style.cssText = "max-height: 100px; overflow-y: auto";
      await nextUpdate();
      scroller.scrollTop = scroller.scrollHeight;
      const scrollTop = view.getScrollTop();
      assert.ok(scrollTop > 0);
      const rows = Array.from(scroller.children);
      const indicator = find(".item-actions-indicator");
      const mutations = [];
      const observer = new MutationObserver((records) => mutations.push(...records));
      observer.observe(scroller, { childList: true, subtree: true });
      observer.observe(indicator, { attributes: true, childList: true, subtree: true });

      try {
        for (const keepOpen of [true, false]) {
          const finished = new Promise((resolve) => {
            const subscription = view.onDidFinishAction((event) => {
              subscription.dispose();
              resolve(event);
            });
          });
          lumine.keymaps.handleKeyboardEvent(
            buildKeydownEvent({ key: "F12", target: view.getQueryEditor().getElement() }),
          );
          assert.equal((await finished).status, "success");
          await new Promise(requestAnimationFrame);
          assert.equal(view.isKeepOpen(), keepOpen);
          assert.equal(view.getSelectedItem(), "item-0");
          assert.equal(host.getPanel().getElement().hasAttribute("keep-open"), keepOpen);
          assert.equal(view.getScrollTop(), scrollTop);
          rows.forEach((row, index) => assert.equal(scroller.children[index], row));
          assert.equal(mutations.length, 0);
        }
      } finally {
        observer.disconnect();
      }
    });

    it("repeats successful actions without resetting the query, selection or scroll", async () => {
      const used = [];
      repeatableList("close", ({ detail }) => used.push(detail.item), {
        items: Array.from({ length: 40 }, (_, index) => `item-${index}`),
      });
      const scroller = find("ol.list-group");
      scroller.style.cssText = "max-height: 100px; overflow-y: auto";
      await view.setQuery("item");
      await view.selectItem("item-20");
      await view.runAction("select-list:toggle-keep-open");
      scroller.scrollTop = 0;
      const scrollTop = view.getScrollTop();
      await view.confirmSelection();
      await nextUpdate();
      assert.equal(view.getScrollTop(), scrollTop);
      await view.confirmSelection();
      await nextUpdate();
      assert.deepEqual(used, ["item-20", "item-20"]);
      assert.equal(host.isVisible(), true);
      assert.equal(view.getQuery(), "item");
      assert.equal(view.getSelectedItem(), "item-20");
      assert.equal(view.getScrollTop(), scrollTop);
      await view.runAction("select-list:toggle-keep-open");
      await view.confirmSelection();
      assert.equal(host.isVisible(), false);
    });

    it("always closes a completed one-shot choice even in keep-open mode", async () => {
      repeatableList("complete");
      await view.setKeepOpen(true);
      await view.confirmSelection();
      assert.equal(host.isVisible(), false);
    });

    it("lets a list opt out of the mode, its Action and F12", async () => {
      repeatableList();
      await view.update({ supportsKeepOpen: false });
      assert.equal(view.supportsKeepOpen(), false);
      assert.equal(
        view
          .getAvailableActions()
          .some(({ command }) => command === "select-list:toggle-keep-open"),
        false,
      );
      assert.equal(
        lumine.commands.canDispatch(view.getElement(), "select-list:toggle-keep-open"),
        false,
      );
      lumine.keymaps.handleKeyboardEvent(
        buildKeydownEvent({ key: "F12", target: view.getQueryEditor().getElement() }),
      );
      assert.equal(view.isKeepOpen(), false);
      assert.throws(() => view.setKeepOpen(true), { message: /does not support keep-open/ });
      await view.confirmSelection();
      assert.equal(host.isVisible(), false);
    });

    it("turns the mode off when a list withdraws support and can enable support again", async () => {
      repeatableList();
      await view.setKeepOpen(true);
      await view.update({ supportsKeepOpen: false });
      assert.equal(view.isKeepOpen(), false);
      assert.equal(host.getPanel().getElement().hasAttribute("keep-open"), false);
      assert.throws(() => view.update({ supportsKeepOpen: "yes" }), {
        message: /must be a boolean/,
      });
      assert.equal(view.supportsKeepOpen(), false);
      await view.update({ supportsKeepOpen: true });
      await view.runAction("select-list:toggle-keep-open");
      assert.equal(view.isKeepOpen(), true);
    });

    it("captures the closing policy at invocation while asynchronous work runs", async () => {
      let finish;
      repeatableList(
        "close",
        () =>
          new Promise((resolve) => {
            finish = resolve;
          }),
      );
      await view.setKeepOpen(true);
      const action = view.confirmSelection();
      await conditionPromise(() => finish != null);
      await view.setKeepOpen(false);
      finish();
      await action;
      assert.equal(host.isVisible(), true);
    });

    it("preserves mode through Actions and resets it on a fresh opening", async () => {
      repeatableList();
      await view.setKeepOpen(true);
      await host.showActions();
      lumine.workspace.popModal();
      assert.equal(host.isVisible(), true);
      assert.equal(view.isKeepOpen(), true);
      host.hide();
      await host.show();
      assert.equal(view.isKeepOpen(), false);
    });

    it("ignores late completion belonging to a previous modal session", async () => {
      let finish;
      repeatableList(
        "complete",
        () =>
          new Promise((resolve) => {
            finish = resolve;
          }),
      );
      const action = view.confirmSelection();
      await conditionPromise(() => finish != null);
      host.hide();
      await host.show();
      finish();
      await action;
      assert.equal(host.isVisible(), true);
    });

    it("does not start an old action after its session has already been replaced", async (t) => {
      const used = t.mock.fn();
      repeatableList("close", used);
      const action = view.confirmSelection();
      host.hide();
      await host.show();
      await action;
      assert.equal(used.mock.callCount(), 0);
      assert.equal(host.isVisible(), true);
      assert.equal(view.getStatus(), null);
    });

    it("keeps a fresh session's status when a previous action fails late", async () => {
      let rejectPrevious;
      repeatableList(
        "close",
        () =>
          new Promise((_resolve, reject) => {
            rejectPrevious = reject;
          }),
      );
      const action = view.confirmSelection();
      await conditionPromise(() => rejectPrevious != null);
      host.hide();
      await host.show();
      await view.setStatus({ type: "info", message: "Current session" });
      rejectPrevious(new Error("Previous session"));
      await assert.rejects(action, { message: "Previous session" });
      assert.deepEqual(view.getStatus(), { type: "info", message: "Current session" });
      assert.equal(host.isVisible(), true);
    });

    it("returns focus after an action focuses the document without a delayed cancellation", async (t) => {
      t.mock.method(document, "hasFocus", () => true);
      const editor = await lumine.workspace.open();
      repeatableList("close", () => editor.getElement().focus());
      await view.setKeepOpen(true);
      await view.confirmSelection();
      await new Promise(requestAnimationFrame);
      assert.equal(host.isVisible(), true);
      assert.equal(view.getQueryEditor().getElement().contains(document.activeElement), true);
    });

    it("applies the same policy to conditional completion requests", async () => {
      repeatableList();
      await view.setKeepOpen(true);
      const context = view.getActionContext();
      await view.setKeepOpen(false);
      view.requestDisposition("close", { context });
      assert.equal(host.isVisible(), true);
      view.requestDisposition("complete", { context });
      assert.equal(host.isVisible(), false);
    });

    it("keeps a selected danger action in the error colour", async () => {
      view = textItemView({
        commands: {
          "spec:remove-item": {
            description: "Remove the selected item.",
            didDispatch() {},
          },
        },
        actions: [
          {
            command: "spec:remove-item",
            context: "item",
            disposition: "stay",
            tone: "danger",
          },
        ],
      });
      addHost({ crumb: "Items" }).show();

      await host.showActions();

      const selectedAction = lumine.workspace
        .getElement()
        .querySelector(".select-list-actions [role='option'].selected");
      assert.equal(selectedAction.classList.contains("text-error"), true);

      const errorText = document.createElement("span");
      errorText.className = "text-error";
      lumine.workspace.getElement().appendChild(errorText);
      assert.equal(getComputedStyle(selectedAction).color, getComputedStyle(errorText).color);
      errorText.remove();
    });
  });

  describe("the query", () => {
    it("clears the query on every show, and remembers what it cleared", () => {
      view = textItemView();
      addHost().show();
      view.getQueryEditor().setText("tw");
      host.hide();

      host.show();
      assert.equal(view.getQuery(), "");

      assert.equal(host.restoreQuery(), true);
      assert.equal(view.getQuery(), "tw");
      // Selected, so the next keystroke replaces it rather than appending.
      assert.equal(view.getQueryEditor().getSelectedText(), "tw");
    });

    it("has nothing to restore before the first close", () => {
      view = textItemView();
      addHost().show();
      view.getQueryEditor().setText("tw");

      assert.equal(host.restoreQuery(), false);
      assert.equal(view.getQuery(), "tw");
    });

    it("clears before the fresh-open event", () => {
      const queries = [];
      view = textItemView();
      addHost().onDidOpen(() => queries.push(view.getQuery()));
      host.show();
      view.getQueryEditor().setText("tw");
      host.hide();
      host.show();

      assert.deepEqual(queries, ["", ""]);
    });

    it("keeps the query across a flow round trip rather than treating it as an open", async () => {
      view = textItemView({
        commands: {
          "spec:some-action": { description: "Do something.", didDispatch() {} },
        },
        actions: [
          {
            command: "spec:some-action",
            context: "item",
            disposition: "stay",
          },
        ],
      });
      addHost({ crumb: "Files", className: "spec-query" }).show();
      view.getQueryEditor().setText("tw");

      await host.showActions();
      assert.equal(host.isVisible(), false);
      lumine.workspace.popModal();

      // Returning from the actions list is a resume: the query the action was
      // chosen under is still there.
      assert.equal(host.isVisible(), true);
      assert.equal(view.getQuery(), "tw");
    });

    it("keeps selection across a modal-flow resume", async () => {
      view = textItemView({
        commands: {
          "spec:some-action": { description: "Do something.", didDispatch() {} },
        },
        actions: [
          {
            command: "spec:some-action",
            context: "item",
            disposition: "stay",
          },
        ],
      });
      addHost({ crumb: "Files" }).show();
      await view.selectLast();

      await host.showActions();
      lumine.workspace.popModal();

      assert.equal(host.isVisible(), true);
      assert.equal(view.getSelectedItem(), "three");
    });

    it("does not carry an abandoned suspension into the next open", async () => {
      view = textItemView({
        commands: {
          "spec:some-action": { description: "Do something.", didDispatch() {} },
        },
        actions: [
          {
            command: "spec:some-action",
            context: "item",
            disposition: "stay",
          },
        ],
      });
      addHost({ crumb: "Files", className: "spec-query" }).show();
      view.getQueryEditor().setText("tw");

      // Shift-F10, then cancel the owner instead of returning through the
      // breadcrumb: the next show is a fresh open, not a resume.
      await host.showActions();
      host.cancel("action-picker");
      host.show();

      assert.equal(view.getQuery(), "");
    });
  });

  describe("recent items", () => {
    function recentView(props = {}) {
      return createSelectList({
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
      view = recentView({ recentItemIds: ["three", "one"] });

      assert.deepEqual(view.getDisplayedItems(), ["three", "one", "two", "four"]);
      const separator = view.getElement().querySelector(".select-list-separator");
      assert.equal(separator.previousElementSibling.textContent, "one");
      assert.equal(separator.nextElementSibling.textContent, "two");
    });

    it("ignores recent ids that no longer match an item", () => {
      view = recentView({ recentItemIds: ["gone", "four"] });

      assert.deepEqual(view.getDisplayedItems(), ["four", "one", "two", "three"]);
      assert.equal(view.getElement().querySelectorAll(".select-list-separator").length, 1);
    });

    it("stands down under a query, where the ranking is the answer", async () => {
      view = recentView({ recentItemIds: ["three", "one"] });

      view.getQueryEditor().setText("o");
      await nextUpdate();
      assert.equal(view.getElement().querySelector(".select-list-separator"), null);

      view.getQueryEditor().setText("");
      await nextUpdate();
      assert.equal(view.getDisplayedItems()[0], "three");
      assert.notEqual(view.getElement().querySelector(".select-list-separator"), null);
    });

    it("draws no rule when every item is recent, or none is", async () => {
      view = recentView({ recentItemIds: ["one", "two", "three", "four"] });
      assert.equal(view.getElement().querySelector(".select-list-separator"), null);

      await view.setRecentItemIds([]);
      assert.equal(view.getElement().querySelector(".select-list-separator"), null);
      assert.deepEqual(view.getDisplayedItems(), ["one", "two", "three", "four"]);
    });

    it("resolves recent ids through getItemId", () => {
      view = createSelectList({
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
      view = recentView({
        recentItemIds: ["four"],
        search: { sort: (a, b) => a.localeCompare(b) },
      });

      assert.deepEqual(view.getDisplayedItems(), ["four", "one", "three", "two"]);
    });
  });
});
