const etch = require("@lumine-code/etch");
const { Disposable } = require("@lumine-code/event-kit");
const SelectList = require("../src/select-list");
const { buildKeydownEvent } = require("./keymap-spec-helpers/helpers");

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
    jasmine.attachToDOM(lumine.views.getView(lumine.workspace));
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
      expect(view.getMatchIndices(item)).toEqual([4, 4]);
      expect(view.getMatchIndices(item, "ss")).toEqual([0, 1]);
      expect(view.getMatchIndices(item)).toEqual([4, 4]);
      item.text = "ss-new";
      await view.setItems([item]);
      expect(view.getMatchIndices(item)).toEqual([0, 1]);
    });

    it("keeps the prepared ranking batch while the query changes", async () => {
      view = textItemView();
      await view.setQuery("o");
      const preparation = view.workerPreparation;
      expect(preparation).not.toBeNull();
      for (const item of view.getFilteredItems()) view.getMatchIndices(item);
      await view.setQuery("on");
      for (const item of view.getFilteredItems()) view.getMatchIndices(item);
      expect(view.workerPreparation).toBe(preparation);
    });

    it("materializes its DOM lazily and stays out of the editor registry while detached", () => {
      view = lumine.workspace.buildSelectList({
        items: ["one"],
        renderItem: (item) => ({ primary: item }),
      });
      const queryEditor = view.getQueryEditor();

      expect(view.component).toBeNull();
      expect(lumine.textEditors.roleFor(queryEditor)).toBeNull();

      const element = view.getElement();

      expect(element.getModel()).toBe(view);
      expect(element.isConnected).toBe(false);
      expect(view.component).not.toBeNull();
      expect(lumine.textEditors.roleFor(queryEditor)).toBeNull();
    });

    it("exposes source, filtered, displayed, and selected state through methods", async () => {
      view = textItemView();

      expect(view.getElement().getModel()).toBe(view);
      expect(view.getItems()).toEqual(["one", "two", "three"]);
      expect(view.getFilteredItems()).toEqual(["one", "two", "three"]);
      expect(view.getDisplayedItems()).toEqual(["one", "two", "three"]);
      expect(view.getItemCount()).toBe(3);
      expect(view.getMatchCount()).toBe(3);
      expect(view.getSelectedItem()).toBe("one");
      expect(view.getSelectedItemId()).toBe("one");
      expect(view.getSelectedIndex()).toBe(0);
      const listbox = view.getElement().querySelector('[role="listbox"]');
      const selected = listbox.querySelector('[role="option"]');
      expect(view.getQueryEditor().getElement().getAttribute("aria-controls")).toBe(listbox.id);
      expect(view.getQueryEditor().getElement().getAttribute("aria-expanded")).toBe("false");
      expect(view.getQueryEditor().getElement().getAttribute("aria-activedescendant")).toBe(
        selected.id,
      );
      expect(selected.getAttribute("aria-selected")).toBe("true");

      view.getQueryEditor().setText("tw");
      await nextUpdate();
      expect(view.getFilteredItems()).toEqual(["two"]);
      expect(view.getDisplayedItems()).toEqual(["two"]);
    });

    it("keeps combobox relationships aligned with an empty or visible listbox", async () => {
      view = textItemView({ items: [], emptyMessage: "Nothing" });
      const editorElement = view.getQueryEditor().getElement();
      expect(editorElement.getAttribute("aria-controls")).toBeNull();
      expect(editorElement.getAttribute("aria-expanded")).toBe("false");

      addHost().show();
      await view.setItems(["one"]);
      expect(editorElement.getAttribute("aria-controls")).toBe(
        view.getElement().querySelector('[role="listbox"]').id,
      );
      expect(editorElement.getAttribute("aria-expanded")).toBe("true");

      await view.setItems([]);
      expect(editorElement.getAttribute("aria-controls")).toBeNull();
      expect(editorElement.getAttribute("aria-expanded")).toBe("false");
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

      expect(itemChanges).toEqual([["one", "four"]]);
      expect(selectionChanges.at(-1).item).toBe("four");
      expect(selectionChanges.at(-1).itemId).toBe("four");
      expect(recentChanges).toEqual([["four"]]);
    });

    it("exposes pagination without leaking the Show more row as an item", async () => {
      view = textItemView({ items: Array.from({ length: 101 }, (_, index) => `item-${index}`) });

      expect(view.hasMoreItems()).toBe(true);
      expect(view.getItems().length).toBe(101);
      expect(view.getDisplayedItems().length).toBe(99);
      expect(view.getRemainingItemCount()).toBe(2);
      expect(view.getItems().some((item) => item?.showMoreSentinel)).toBe(false);
      expect(view.getFilteredItems().some((item) => item?.showMoreSentinel)).toBe(false);
      expect(view.getDisplayedItems().some((item) => item?.showMoreSentinel)).toBe(false);

      // The UI may select its private row, but no public model or action API
      // can mistake that chrome for a package item.
      await view.selectIndex(99);
      expect(view.getSelectedItem()).toBeNull();
      expect(view.getSelectedItemId()).toBeNull();
      expect(view.getSelectedIndex()).toBeNull();
      expect(view.getActionContext("spec").item).toBeNull();

      await view.showMore();
      expect(view.hasMoreItems()).toBe(false);
      expect(view.getDisplayedItems().length).toBe(101);
      expect(view.getSelectedItem()).toBe("item-99");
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

      expect(view.getSelectedItem()).toBe(replacement);
      expect(view.getSelectedItemId()).toBe("two");
      expect(view.getSelectedIndex()).toBe(0);
      expect(find("li.selected").textContent).toBe("Two, refreshed");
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
      expect(view.getSelectedItem()).toBe(items[1]);
      expect(view.getSelectedItemId()).toBe("beta");

      view.getQueryEditor().setText("alp");
      await nextUpdate();
      expect(view.getFilteredItems()).toEqual([items[0]]);
      expect(find(".character-match").textContent).toBe("Alp");
    });

    it("keeps an initial query consistent across the editor, model, and rows", async () => {
      view = textItemView({ query: "tw" });
      await nextUpdate();

      expect(view.getQuery()).toBe("tw");
      expect(view.getDisplayedItems()).toEqual(["two"]);
      expect(listTexts()).toEqual(["two"]);

      await addHost().show();
      expect(view.getQuery()).toBe("");
      expect(view.getDisplayedItems()).toEqual(["one", "two", "three"]);
    });

    it("keeps selection modes distinct from stable IDs named first or none", async () => {
      view = textItemView({
        items: ["later", "first", "none"],
        selection: { initial: { id: "none" } },
      });
      expect(view.getSelectedItem()).toBe("none");

      await view.update({ selection: { initial: { id: "first" } } });
      expect(view.getSelectedItem()).toBe("first");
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

      expect(view.getItems().map(({ id }) => id)).toEqual(["z", "a", "b", "m"]);
      expect(view.getFilteredItems().map(({ id }) => id)).toEqual(["a", "z", "b", "m"]);
      expect(listElement().querySelectorAll(".select-list-separator").length).toBe(1);

      view.getQueryEditor().setText("a");
      await nextUpdate();

      expect(view.getFilteredItems().map(({ id }) => id)).toEqual(["a", "b"]);
      expect(view.getDisplayedItems().map(({ id }) => id)).toEqual(["a", "b"]);
      expect(find(".select-list-separator")).toBeNull();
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

      expect(result.status).toBe("success");
      expect(contexts.length).toBe(1);
      expect(contexts[0].item.id).toBe("one");
      expect(contexts[0].itemId).toBe("one");
      expect(view.getAvailableActions()[0].description).toBe("Open the selected item.");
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
      expect(seen).toEqual([replacement]);

      const missingContext = view.getActionContext("spec");
      await view.update({ items: [] });
      const result = await view.runAction("spec:inspect-item", { context: missingContext });
      expect(result.status).toBe("unavailable");
      expect(view.getStatus()).toEqual({
        type: "warning",
        message: "This action is no longer available.",
      });
      expect(seen).toEqual([replacement]);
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

      expect(requests).toEqual([
        {
          query: "alpha:12",
          parsedQuery: { text: "alpha", data: { suffix: "12" } },
        },
      ]);
      expect(view.getDisplayedItems().map(({ id }) => id)).toEqual(["alpha:12"]);
      expect(view.getParsedQuery()).toEqual({ text: "alpha", data: { suffix: "12" } });
    });

    it("keeps filtering aligned when setSource changes the source mode", async () => {
      view = textItemView();
      await view.setQuery("tw");
      expect(view.getDisplayedItems()).toEqual(["two"]);

      await view.setSource({
        mode: "query",
        load: () => ["one", "two", "three"],
      });
      expect(view.getDisplayedItems()).toEqual(["one", "two", "three"]);

      await view.setSource(null);
      expect(view.getDisplayedItems()).toEqual(["two"]);
    });

    it("owns recents ordering, persistence, limits, and standard actions", async () => {
      const save = jasmine.createSpy("save").and.resolveTo();
      view = textItemView({
        recents: {
          limit: 2,
          adapter: {
            load: () => ["three", "one"],
            save,
          },
        },
      });

      expect(view.getRecentItemIds()).toEqual(["three", "one"]);
      expect(view.getFilteredItems()).toEqual(["three", "one", "two"]);
      expect(view.getActions().map(({ command }) => command)).toEqual([
        "select-list:toggle-keep-open",
        "select-list:remove-recent",
        "select-list:clear-recents",
      ]);

      await view.recordRecentItem("two");
      expect(view.getRecentItemIds()).toEqual(["two", "three"]);
      expect(save).toHaveBeenCalledWith(["two", "three"], {
        type: "record",
        id: "two",
        limit: 2,
      });

      await view.selectItemById("two");
      await view.runAction("select-list:remove-recent");
      expect(view.getRecentItemIds()).toEqual(["three"]);
      expect(view.getSelectedItem()).toBe("two");
    });

    it("passes explicit record, removal, clear, limit and replacement intents to persistence", async () => {
      const save = jasmine.createSpy("save");
      view = textItemView({ recents: { adapter: { load: () => [], save } } });
      await view.recordRecentItem("one");
      await view.removeRecentItem("one");
      await view.clearRecentItems();
      await view.setRecentLimit(2);
      await view.setRecentItemIds(["two"]);

      expect(save.calls.allArgs().map(([, change]) => change)).toEqual([
        { type: "record", id: "one", limit: Infinity },
        { type: "remove", id: "one", limit: Infinity },
        { type: "clear", limit: Infinity },
        { type: "limit", limit: 2 },
        { type: "replace", limit: 2 },
      ]);
    });

    it("accepts canonical IDs from a successful save without requiring a change event", async () => {
      view = textItemView({
        recents: { adapter: { load: () => ["one"], save: () => ["one", "two"] } },
      });
      await view.recordRecentItem("one");
      expect(view.getRecentItemIds()).toEqual(["one", "two"]);
    });

    it("rejects a non-boolean adapter write-ordering capability", () => {
      expect(() =>
        textItemView({
          recents: { adapter: { load: () => [], save: () => {}, serializesWrites: "yes" } },
        }),
      ).toThrowError("recents.adapter.serializesWrites must be a boolean.");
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
      expect(view.getRecentItemIds()).toEqual(["three"]);
    });

    it("keeps standard recent actions across command maps and command updates", async () => {
      const open = jasmine.createSpy("open");
      view = textItemView({
        recents: { adapter: { load: () => ["one"], save: () => {} } },
        commands: { "spec:open": open },
        actions: {
          "spec:open": { context: "item", disposition: "stay" },
        },
      });

      expect(view.getActions().map(({ command }) => command)).toEqual([
        "spec:open",
        "select-list:toggle-keep-open",
        "select-list:remove-recent",
        "select-list:clear-recents",
      ]);
      expect(() => view.setActions(view.getActions())).not.toThrow();
      await view.update({ commands: { "spec:open": open } });
      await view.runAction("select-list:remove-recent");

      expect(view.getRecentItemIds()).toEqual([]);
      expect(view.getStatus()).toBeNull();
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

      expect(view.getRecentItemIds()).toEqual(["two"]);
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

      expect(view.getRecentItemIds()).toEqual(["two"]);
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

      await expectAsync(ready).toBeResolved();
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
      expect(saves).toEqual([["one"]]);

      finishSaves.shift()();
      await conditionPromise(() => saves.length === 2);
      finishSaves.shift()();
      await Promise.all([first, second]);
      expect(saves).toEqual([["one"], ["two"]]);
    });

    it("does not turn a completed action into a failure when recent persistence fails", async () => {
      const opened = jasmine.createSpy("opened");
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

      expect(result.status).toBe("success");
      expect(opened).toHaveBeenCalled();
      expect(host.isVisible()).toBe(false);
      expect(view.getStatus()).toEqual({ type: "error", message: "History is read-only" });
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

      expect(scroller.scrollHeight).toBe(scroller.clientHeight);
      expect(view.getDisplayedItems()).toEqual(naturalItems);
      expect(find(".select-list-separator")).toBeNull();
      expect(view.getSelectedItemId()).toBe("three");
      expect(listElement().querySelectorAll("li.selected").length).toBe(1);
    });

    it("hoists only an overflowing list and restores its order after resizing", async () => {
      const scroller = await openList(80);
      expect(scroller.scrollHeight).toBeGreaterThan(scroller.clientHeight);
      expect(view.getDisplayedItems()).toEqual(["Auto", "three", "one", "two"]);
      expect(find(".select-list-separator").previousElementSibling.textContent).toBe("three");
      await view.selectItemById("two");
      const selectionChanged = jasmine.createSpy("selectionChanged");
      view.onDidChangeSelection(selectionChanged);

      scroller.style.maxHeight = "1000px";
      await conditionPromise(() => view.getDisplayedItems()[1] === "one");

      expect(view.getDisplayedItems()).toEqual(naturalItems);
      expect(find(".select-list-separator")).toBeNull();
      expect(view.getSelectedItemId()).toBe("two");
      expect(selectionChanged).not.toHaveBeenCalled();
      expect(listElement().querySelectorAll("li.selected").length).toBe(1);
    });

    it("does not let its own separator create or perpetuate overflow", async () => {
      const scroller = await openList(1000);
      const naturalHeight = scroller.getBoundingClientRect().height;
      scroller.style.maxHeight = `${naturalHeight}px`;
      await view.update({});
      expect(scroller.scrollHeight).toBe(scroller.clientHeight);
      expect(find(".select-list-separator")).toBeNull();

      scroller.style.maxHeight = `${naturalHeight - 1}px`;
      await view.update({});
      expect(find(".select-list-separator")).not.toBeNull();
      scroller.style.maxHeight = `${naturalHeight}px`;
      await view.update({});

      expect(view.getDisplayedItems()).toEqual(naturalItems);
      expect(find(".select-list-separator")).toBeNull();
      expect(scroller.scrollHeight).toBe(scroller.clientHeight);
    });

    it("filters the natural source and restores overflow sections after clearing the query", async () => {
      await openList(80);
      view.getQueryEditor().setText("t");
      await nextUpdate();

      expect(view.getDisplayedItems()).toEqual(["two", "three", "Auto"]);
      expect(find(".select-list-separator")).toBeNull();
      view.getQueryEditor().setText("");
      await view.update({});

      expect(view.getDisplayedItems()).toEqual(["Auto", "three", "one", "two"]);
      expect(find(".select-list-separator")).not.toBeNull();
    });

    it("removes the alternative explicitly while retaining the flat source and selection", async () => {
      await openList(80);
      await view.update({ overflowSections: null });

      expect(view.getDisplayedItems()).toEqual(naturalItems);
      expect(view.getSelectedItemId()).toBe("three");
      expect(find(".select-list-separator")).toBeNull();
    });

    it("rejects alternatives that replace or omit source items without changing the list", async () => {
      await openList(1000);
      expect(() =>
        view.update({ overflowSections: [{ id: "current", items: ["Auto", "other"] }] }),
      ).toThrowError("overflowSections must contain exactly the same items as items.");
      expect(view.getDisplayedItems()).toEqual(naturalItems);
      expect(view.getSelectedItemId()).toBe("three");
    });
  });

  describe("row geometry", () => {
    let pixelRatio;

    beforeEach(() => {
      pixelRatio = spyOnProperty(window, "devicePixelRatio", "get").and.returnValue(1);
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
      expect(scroller.scrollTop).toBe(0);

      expect(view.scrollToItem("row-20")).toBe(true);
      await nextUpdate();
      expect(view.getSelectedItem()).toBe("row-20");
      expect(scroller.scrollTop).toBeGreaterThan(0);
    });

    it("reveals a retained selection after its row moves in updated results", async () => {
      const items = Array.from({ length: 40 }, (_, index) => `row-${index}`);
      const scroller = await showNaturalRows(items);
      expect(view.getSelectedItem()).toBe("row-0");

      await view.setItems(items.toReversed());

      expect(view.getSelectedItem()).toBe("row-0");
      expect(scroller.scrollTop).toBeGreaterThan(0);
    });

    it("keeps the viewport independent of selection on a passive source refresh", async () => {
      const items = Array.from({ length: 40 }, (_, index) => `row-${index}`);
      const scroller = await showNaturalRows(items);
      scroller.scrollTop = 360;
      const top = scroller.scrollTop;
      await view.setItems(items.slice(1), { preserveViewport: true });
      expect(view.getSelectedItem()).toBe("row-1");
      expect(scroller.scrollTop).toBe(top);
      await view.refresh({ preserveViewport: true });
      expect(scroller.scrollTop).toBe(top);
      await view.selectNext();
      expect(scroller.scrollTop).toBeLessThan(top);

      scroller.scrollTop = top;
      const move = view.selectNext();
      await Promise.all([move, view.refresh({ preserveViewport: true })]);
      expect(view.getSelectedItem()).toBe("row-3");
      expect(scroller.scrollTop).toBeLessThan(top);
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
        expect(row.height).toBe(27);
        expect(row.top).not.toBeLessThan(viewport.top - 0.02);
        expect(row.bottom).not.toBeGreaterThan(viewport.bottom + 0.02);
        return selected.querySelector(".primary-line").getBoundingClientRect().top - viewport.top;
      }

      await view.selectIndex(9);
      for (let index = 10; index < 20; index++) {
        await view.selectNext();
        expect(view.getSelectedItem()).toBe(`row-${index}`);
        downPositions.push(selectedLabelPosition());
      }
      expect(scroller.scrollTop).toBeGreaterThan(0);
      expect(Math.max(...downPositions) - Math.min(...downPositions)).toBeLessThan(0.02);

      // Bring the leading edge into view before sampling repeated upward moves.
      await view.selectIndex(16);
      for (let index = 15; index > 5; index--) {
        await view.selectPrevious();
        expect(view.getSelectedItem()).toBe(`row-${index}`);
        upPositions.push(selectedLabelPosition());
      }
      expect(Math.max(...upPositions) - Math.min(...upPositions)).toBeLessThan(0.02);
    });

    it("preserves different natural heights and follows content changes without a rerender", async () => {
      await showNaturalRows(["one", "two\nlines"]);
      const rows = Array.from(listElement().querySelectorAll('li[role="option"]'));
      expect(rows[0].getBoundingClientRect().height).toBe(27);
      expect(rows[1].getBoundingClientRect().height).toBe(47);

      rows[0].querySelector(".primary-line").textContent = "one\ntwo\nthree";
      expect(rows[0].getBoundingClientRect().height).toBe(68);
      expect(rows[1].getBoundingClientRect().height).toBe(47);

      rows[0].querySelector(".primary-line").textContent = "one";
      expect(rows[0].getBoundingClientRect().height).toBe(27);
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
      expect(separator.getBoundingClientRect().height).toBe(1);
      expect(parseFloat(style.marginTop)).toBe(5);
      expect(parseFloat(style.marginBottom)).toBe(5);
      expect(style.padding).toBe("0px");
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
        expect(find('li[role="option"]').getBoundingClientRect().height).toBe(35.5);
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
      jasmine.attachToDOM(container);

      const height = row.getBoundingClientRect().height;
      expect(height).toBeGreaterThan(26);
      expect(height).toBeLessThan(27);
    });

    it("updates its pixel size on resolution changes and releases listeners while detached", async () => {
      view = textItemView();
      const element = view.getElement();
      const container = document.createElement("div");
      jasmine.attachToDOM(container);
      const queries = [];
      const matchMedia = window.matchMedia.bind(window);
      spyOn(window, "matchMedia").and.callFake((queryText) => {
        const query = matchMedia(queryText);
        if (queryText.startsWith("(resolution:")) {
          spyOn(query, "addEventListener").and.callThrough();
          spyOn(query, "removeEventListener").and.callThrough();
          queries.push(query);
        }
        return query;
      });

      expect(queries.length).toBe(0);
      container.appendChild(element);
      expect(queries.length).toBe(1);
      expect(element.style.getPropertyValue("--select-list-pixel-size")).toBe("1px");

      pixelRatio.and.returnValue(2);
      queries[0].dispatchEvent(new Event("change"));
      expect(queries[0].removeEventListener).toHaveBeenCalledWith(
        "change",
        queries[0].addEventListener.calls.mostRecent().args[1],
      );
      expect(queries.length).toBe(2);
      expect(element.style.getPropertyValue("--select-list-pixel-size")).toBe("0.5px");

      element.remove();
      expect(queries[1].removeEventListener).toHaveBeenCalledWith(
        "change",
        queries[1].addEventListener.calls.mostRecent().args[1],
      );
      pixelRatio.and.returnValue(1.25);
      container.appendChild(element);
      expect(queries.length).toBe(3);
      expect(element.style.getPropertyValue("--select-list-pixel-size")).toBe("0.8px");

      await view.destroy();
      view = null;
      expect(queries[2].removeEventListener).toHaveBeenCalledWith(
        "change",
        queries[2].addEventListener.calls.mostRecent().args[1],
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

      expect(checkmark).toContain(String.fromCodePoint(0xf03a));
      expect(resultIcon).toContain(String.fromCodePoint(0xf0e4));
      expect(resultIcon).not.toBe(checkmark);
      expect(
        Math.abs(
          active.querySelector(".primary-line").getBoundingClientRect().left -
            automatic.querySelector(".primary-line").getBoundingClientRect().left,
        ),
      ).toBeLessThan(1);
      expect(automatic.querySelector(".badge").textContent).toBe("source.js");
      expect(listElement().querySelectorAll("li.selected").length).toBe(1);
    });

    it("renders all items initially and filters them as the query changes", async () => {
      view = textItemView();
      expect(listTexts()).toEqual(["one", "two", "three"]);

      view.getQueryEditor().setText("tw");
      await nextUpdate();
      expect(listTexts()).toEqual(["two"]);

      view.getQueryEditor().setText("");
      await nextUpdate();
      expect(listTexts()).toEqual(["one", "two", "three"]);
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
      expect(listTexts()).toEqual(["beta"]);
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
      expect(separator.tagName).toBe("LI");
      expect(separator.getAttribute("role")).toBe("separator");
      expect(separator.previousElementSibling.textContent).toBe("one");
      expect(separator.nextElementSibling.textContent).toBe("two");
      expect(view.getDisplayedItems()).toEqual(["one", "two", "three"]);

      await view.selectNext();
      expect(view.getSelectedItem()).toBe("two");
      expect(find("li.selected").textContent).toBe("two");

      await view.setSections([
        { id: "first", items: ["one", "two"] },
        { id: "second", items: ["three"] },
      ]);
      separator = find(".select-list-separator");
      expect(separator.previousElementSibling.textContent).toBe("two");
      expect(separator.nextElementSibling.textContent).toBe("three");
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
      expect(separator.previousElementSibling.textContent).toBe("alpha");
      expect(separator.nextElementSibling.textContent).toBe("beta");
    });

    it("limits rendering to the core page behind the Show more row", () => {
      view = textItemView({
        items: Array.from({ length: 101 }, (_, index) => `item-${index}`),
      });
      expect(listTexts().length).toBe(100);
      expect(listTexts().at(-1)).toBe("Show more…");
    });

    it("renders emptyMessage when no items match", async () => {
      view = textItemView({ emptyMessage: "nothing here" });
      view.getQueryEditor().setText("zzz");
      await nextUpdate();
      expect(find(".empty-message").textContent).toBe("nothing here");
    });

    it("renders two-line items from {primary, secondary} descriptors", () => {
      view = createSelectList({
        items: ["item"],
        renderItem: (item) => ({ primary: item, secondary: "detail" }),
      });
      const li = find("li");
      expect(li.classList.contains("two-lines")).toBe(true);
      expect(li.querySelector(".primary-line").textContent).toBe("item");
      expect(li.querySelector(".secondary-line").textContent).toBe("detail");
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
      expect(
        Math.abs(secondaryText.getBoundingClientRect().left - primaryText.left),
      ).toBeLessThanOrEqual(1);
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

          expect(line.getBoundingClientRect().height).toBe(
            shortRow.querySelector(".primary-line").getBoundingClientRect().height,
          );
          expect(Math.abs(center(badge) - center(line))).toBeLessThanOrEqual(1);
          expect(text.scrollWidth).toBeGreaterThan(text.clientWidth);
          expect(text.getBoundingClientRect().right).toBeLessThanOrEqual(
            badge.getBoundingClientRect().left,
          );
          expect(
            Math.abs(description.getBoundingClientRect().left - text.getBoundingClientRect().left),
          ).toBeLessThanOrEqual(1);
          expect(text.getBoundingClientRect().left - line.getBoundingClientRect().left).toBeCloseTo(
            parseFloat(icon.width) + parseFloat(icon.marginLeft) + parseFloat(icon.marginRight),
            1,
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

        expect(line.getBoundingClientRect().height).toBe(
          plainRow.querySelector(".primary-line").getBoundingClientRect().height,
        );
        for (const chip of chips) {
          expect(Math.abs(center(chip) - center(line))).toBeLessThanOrEqual(1);
        }
        for (let index = 1; index < chips.length; index++) {
          expect(chips[index - 1].getBoundingClientRect().right).toBeLessThanOrEqual(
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

        expect(line.getBoundingClientRect().height).toBe(
          plainRow.querySelector(".primary-line").getBoundingClientRect().height,
        );
        expect(trailing.getBoundingClientRect().right).toBeLessThanOrEqual(
          line.getBoundingClientRect().right,
        );
        expect(line.scrollWidth).toBeLessThanOrEqual(line.clientWidth);
        expect(trailing.scrollWidth).toBeGreaterThan(trailing.clientWidth);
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

        expect(badge.getBoundingClientRect().height).toBeGreaterThan(
          parseFloat(getComputedStyle(line).lineHeight),
        );
        expect(line.getBoundingClientRect().height).toBeGreaterThanOrEqual(
          badge.getBoundingClientRect().height,
        );
        expect(
          Math.abs(center(tallRow.querySelector(".primary-text")) - center(badge)),
        ).toBeLessThanOrEqual(1);
        expect(description.getBoundingClientRect().top).toBeGreaterThanOrEqual(
          badge.getBoundingClientRect().bottom,
        );
        expect(nextRow.getBoundingClientRect().top).toBeGreaterThanOrEqual(
          description.getBoundingClientRect().bottom,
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
      expect(Array.from(matches, (m) => m.textContent)).toEqual(["a", "c"]);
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
      expect(rendered.length).toBe(2);
      expect(rendered[0].tagName).toBe("LI");
      expect(Array.from(listElement().querySelectorAll("li"), (li) => li.dataset.item)).toEqual([
        "one",
        "two",
      ]);
    });

    it("disposes descriptor decorations and custom row views when rows are replaced", async () => {
      const descriptorDispose = jasmine.createSpy("descriptorDispose");
      const rowDestroy = jasmine.createSpy("rowDestroy");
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
      expect(descriptorDispose).toHaveBeenCalledTimes(1);

      await view.destroy();
      view = null;
      expect(rowDestroy).toHaveBeenCalledTimes(1);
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

      expect(Array.from(listElement().querySelectorAll("li"), (item) => item.textContent)).toEqual([
        "one",
        "two",
      ]);
      expect(find("li.selected").textContent).toBe("two");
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
      expect(Array.from(matches, (m) => m.textContent)).toEqual(["a", "c"]);
    });

    it("matches Unicode case without removing accents or changing displayed text", async () => {
      view = createSelectList({ items: ["🙂ŻÓŁĆ.txt", "🙂żółć.txt", "zolc.txt"] });

      view.getQueryEditor().setText("żółć");
      await nextUpdate();

      expect([...view.getDisplayedItems()].sort()).toEqual(["🙂ŻÓŁĆ.txt", "🙂żółć.txt"].sort());
      expect(listTexts().sort()).toEqual(["🙂ŻÓŁĆ.txt", "🙂żółć.txt"].sort());
      expect(
        Array.from(listElement().querySelectorAll(".character-match"), (m) => m.textContent).sort(),
      ).toEqual(["ŻÓŁĆ", "żółć"].sort());
    });

    it("matches an ASCII candidate with a Unicode case variant in the query", async () => {
      view = createSelectList({ items: ["Kb", "kb"] });

      view.getQueryEditor().setText("Kb");
      await nextUpdate();

      expect(listTexts().sort()).toEqual(["Kb", "kb"].sort());
      expect(
        Array.from(listElement().querySelectorAll(".character-match"), (m) => m.textContent).sort(),
      ).toEqual(["Kb", "kb"].sort());
    });

    it("highlights a folded character once even when it matches multiple query characters", async () => {
      view = createSelectList({
        items: ["Straße"],
        search: { ignoreDiacritics: true },
      });

      for (const query of ["ss", "strasse"]) {
        view.getQueryEditor().setText(query);
        await nextUpdate();

        expect(view.getDisplayedItems()).toEqual(["Straße"]);
        expect(listTexts()).toEqual(["Straße"]);
        expect(
          Array.from(listElement().querySelectorAll(".character-match"), (m) => m.textContent),
        ).toEqual([query === "ss" ? "ß" : "Straße"]);
      }
    });

    it("keeps Unicode row text intact when highlighting matches after and inside surrogate pairs", async () => {
      view = createSelectList({
        items: ["😀éx😀"],
        search: { ignoreDiacritics: true },
      });

      view.getQueryEditor().setText("😀x");
      await nextUpdate();

      expect(view.getDisplayedItems()).toEqual(["😀éx😀"]);
      expect(listTexts()).toEqual(["😀éx😀"]);
      const matches = listElement().querySelectorAll(".character-match");
      expect(Array.from(matches, (m) => m.textContent)).toEqual(["😀", "x"]);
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
      expect(Array.from(matches, (m) => m.textContent)).toEqual(["a", "c"]);
    });

    it("does not compute match indices unless highlight is called without them", async () => {
      const getMatchIndicesSpy = spyOn(SelectList.prototype, "getMatchIndices").and.callThrough();

      view = createSelectList({
        items: ["abc"],
        renderItem: (item, { highlight }) => {
          const li = document.createElement("li");
          li.appendChild(highlight(item, [0]));
          return li;
        },
      });

      await nextUpdate();
      expect(getMatchIndicesSpy).not.toHaveBeenCalled();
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
      expect(Array.from(matches, (m) => m.textContent)).toEqual(["ab", "ab"]);
    });
  });

  describe("selection", () => {
    it("keeps navigation available without a list scrollport for empty, loading and unmatched sources", async () => {
      view = textItemView({ items: [], emptyMessage: "Nothing", search: { worker: false } });
      await addHost().show();
      const reveal = spyOn(lumine.scrollbars, "reveal").and.callThrough();
      const commands = [
        "core:move-up",
        "core:move-down",
        "core:move-to-top",
        "core:move-to-bottom",
      ];
      const navigate = () => {
        expect(view.component.refs.items).toBeUndefined();
        for (const command of commands) {
          expect(() => lumine.commands.dispatch(view.getQueryEditor().getElement(), command))
            .withContext(command)
            .not.toThrow();
          expect(view.getSelectedItem()).toBeNull();
        }
        expect(reveal).not.toHaveBeenCalled();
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
      it(`handles ${command} before the first source paint without requiring a scrollport`, async () => {
        view = textItemView({
          items: [],
          selection: { allowEmpty: true, initial: { mode: "none" } },
        });
        await addHost().show();
        const reveal = spyOn(lumine.scrollbars, "reveal").and.callThrough();
        const paint = view.setItems(["one", "two"]);
        expect(view.component.refs.items).toBeUndefined();
        expect(() =>
          lumine.commands.dispatch(view.getQueryEditor().getElement(), command),
        ).not.toThrow();
        expect(view.getSelectedItem()).toBe(selected);
        expect(reveal).not.toHaveBeenCalled();
        await paint;
        expect(view.component.refs.items).toBe(find('[role="listbox"]'));
      });
    }

    it("reveals the actual rendered scrollport for navigation and repeated boundary actions", async () => {
      view = textItemView();
      await addHost().show();
      const scrollport = find('[role="listbox"]');
      expect(scrollport.isConnected).toBe(true);
      const reveal = spyOn(lumine.scrollbars, "reveal").and.callThrough();
      const actions = [
        ["core:move-up", "three"],
        ["core:move-down", "one"],
        ["core:move-to-top", "one"],
        ["core:move-to-bottom", "three"],
        ["core:move-to-bottom", "three"],
      ];
      for (const [index, [command, selected]] of actions.entries()) {
        lumine.commands.dispatch(view.getQueryEditor().getElement(), command);
        expect(view.getSelectedItem()).toBe(selected);
        expect(reveal).toHaveBeenCalledTimes(index + 1);
        expect(reveal.calls.mostRecent().args).toEqual([scrollport]);
      }
    });

    it("wraps when navigating past the ends of the list", async () => {
      view = textItemView();
      expect(view.getSelectedItem()).toBe("one");

      await view.selectPrevious();
      expect(view.getSelectedItem()).toBe("three");

      await view.selectNext();
      expect(view.getSelectedItem()).toBe("one");

      await view.selectLast();
      expect(view.getSelectedItem()).toBe("three");

      await view.selectFirst();
      expect(view.getSelectedItem()).toBe("one");
    });

    it("starts empty and steps off both ends into the empty selection when allowed", async () => {
      view = textItemView({ selection: { allowEmpty: true, initial: { mode: "none" } } });
      // The state has to be reachable to be useful, so the list starts in it.
      expect(view.getSelectedItem()).toBeNull();

      await view.selectNext();
      expect(view.getSelectedItem()).toBe("one");
      await view.selectNext();
      await view.selectNext();
      expect(view.getSelectedItem()).toBe("three");

      // Off the end, then back in at the far end.
      await view.selectNext();
      expect(view.getSelectedItem()).toBeNull();
      await view.selectNext();
      expect(view.getSelectedItem()).toBe("one");

      // Up is the same cycle in reverse.
      await view.selectPrevious();
      expect(view.getSelectedItem()).toBeNull();
      await view.selectPrevious();
      expect(view.getSelectedItem()).toBe("three");
    });

    it("still takes an explicit initial selection when empty selections are allowed", async () => {
      view = textItemView({ selection: { allowEmpty: true, initial: { mode: "first" } } });
      expect(view.getSelectedItem()).toBe("one");

      await view.selectPrevious();
      expect(view.getSelectedItem()).toBeNull();
    });

    it("names an end rather than emptying the selection when asked for one", async () => {
      view = textItemView({ selection: { allowEmpty: true, initial: { mode: "none" } } });

      await view.selectLast();
      expect(view.getSelectedItem()).toBe("three");
      await view.selectFirst();
      expect(view.getSelectedItem()).toBe("one");
    });

    it("marks the selected item's element and reports selection changes", async () => {
      const selections = [];
      view = textItemView();
      view.onDidChangeSelection(({ item }) => selections.push(item));

      await view.selectNext();
      expect(find("li.selected").textContent).toBe("two");
      expect(selections[selections.length - 1]).toBe("two");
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

      expect(event.defaultPrevented).toBe(true);
      expect(view.getSelectedItem()).toBe("two");
      expect(confirmed).toEqual([]);
    });

    it("confirms the selected item and empty selections", async () => {
      const confirmed = [];
      let confirmedEmpty = false;
      view = textItemView();
      view.onDidConfirmSelection(({ item }) => confirmed.push(item));
      view.onDidConfirmEmptySelection(() => (confirmedEmpty = true));

      view.confirmSelection();
      expect(confirmed).toEqual(["one"]);

      view.getQueryEditor().setText("zzz");
      await nextUpdate();
      view.confirmSelection();
      expect(confirmedEmpty).toBe(true);
    });

    it("lets its host publish cancellation", () => {
      let cancelled = false;
      view = textItemView();
      addHost().onDidCancel(() => (cancelled = true));
      host.show();
      host.cancel();
      expect(cancelled).toBe(true);
    });
  });

  describe("panel management", () => {
    it("registers the query editor only after the lazy host materializes its panel", async () => {
      view = textItemView();
      const queryEditor = view.getQueryEditor();
      addHost();

      expect(lumine.textEditors.roleFor(queryEditor)).toBeNull();

      host.getPanel();
      expect(lumine.textEditors.roleFor(queryEditor)).toBe("input");

      await host.destroy();
      host = null;
      expect(lumine.textEditors.roleFor(queryEditor)).toBeNull();
    });

    it("shows and hides a modal panel and focuses the query editor", () => {
      view = textItemView();
      addHost();
      expect(host.isVisible()).toBe(false);

      host.show();
      expect(host.isVisible()).toBe(true);
      expect(lumine.workspace.getModalPanels()).toContain(host.getPanel());
      expect(listElement().contains(document.activeElement)).toBe(true);

      host.hide();
      expect(host.isVisible()).toBe(false);

      host.toggle();
      expect(host.isVisible()).toBe(true);
    });

    it("resets selection to the first item on every fresh show", async () => {
      view = textItemView();
      addHost().show();
      await view.selectLast();
      expect(view.getSelectedItem()).toBe("three");
      host.hide();

      host.show();

      expect(view.getQuery()).toBe("");
      expect(view.getSelectedItem()).toBe("one");
      expect(view.getSelectedIndex()).toBe(0);
    });

    it("resets selection when a fresh show supplies the same query", async () => {
      view = textItemView();
      await addHost().show({ query: "t" });
      await view.selectLast();
      expect(view.getSelectedItem()).toBe("three");
      host.hide();

      await host.show({ query: "t" });

      expect(view.getSelectedItem()).toBe("two");
      expect(view.getSelectedIndex()).toBe(0);
    });

    it("reapplies an explicit initial selection on a fresh show", async () => {
      view = textItemView({ selection: { initial: { id: "two" } } });
      addHost().show();
      await view.selectLast();
      expect(view.getSelectedItem()).toBe("three");
      host.hide();

      host.show();

      expect(view.getSelectedItem()).toBe("two");
    });

    it("keeps an explicitly empty initial selection on a fresh show", async () => {
      view = textItemView({ selection: { allowEmpty: true, initial: { mode: "none" } } });
      addHost().show();
      await view.selectLast();
      expect(view.getSelectedItem()).toBe("three");
      host.hide();

      host.show();

      expect(view.getSelectedItem()).toBeNull();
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

      expect(view.getItems()).toEqual(["three", "one", "two"]);
      expect(view.getSelectedItem()).toBe("three");
      expect(view.getSelectedIndex()).toBe(0);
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

      expect(view.getItems()).toEqual(["three", "two", "one"]);
      expect(view.getSelectedItem()).toBe("two");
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

      expect(view.getSelectedItem()).toBe("three");
      expect(view.getSelectedIndex()).toBe(0);
    });

    it("creates the panel hidden on getPanel() and reuses it on show()", () => {
      view = textItemView();
      addHost();
      const panel = host.getPanel();
      expect(panel.isVisible()).toBe(false);
      expect(lumine.workspace.getModalPanels()).toContain(panel);

      host.show();
      expect(host.getPanel()).toBe(panel);
      expect(panel.isVisible()).toBe(true);
    });

    it("uses the full list model as the panel item", () => {
      view = textItemView();
      addHost();
      expect(host.getPanel().getItem()).toBe(view);
    });

    it("emits a fresh-open event whenever a hidden panel is shown", async () => {
      let openCalls = 0;
      view = textItemView();
      addHost().onDidOpen(() => openCalls++);
      host.show();
      expect(openCalls).toBe(1);

      // Showing while already visible does not re-run it.
      host.show();
      expect(openCalls).toBe(1);

      // The panel being shown from outside the model is still a fresh open.
      await view.selectLast();
      expect(view.getSelectedItem()).toBe("three");
      host.hide();
      host.getPanel().show();
      expect(openCalls).toBe(2);
      expect(view.getSelectedItem()).toBe("one");
    });

    it("destroys its panel when the host is destroyed", async () => {
      view = textItemView();
      addHost();
      const panel = host.getPanel();
      await host.destroy();
      host = null;
      expect(lumine.workspace.getModalPanels()).not.toContain(panel);
      expect(view.isDestroyed()).toBe(false);
    });
  });

  describe("update()", () => {
    it("replaces items, query and messages", async () => {
      view = textItemView();

      await view.update({ items: ["four", "five"] });
      expect(listTexts()).toEqual(["four", "five"]);

      await view.update({ query: "fi" });
      expect(listTexts()).toEqual(["five"]);

      // One line, highest source wins: loading covers the status, which covers
      // the resting info line.
      await view.update({
        status: { type: "error", message: "boom" },
        infoMessage: "fyi",
        loadingMessage: "wait",
      });
      expect(find(".loading-message").textContent).toBe("wait");
      expect(find(".status-message")).toBeNull();
      expect(find(".info-message")).toBeNull();

      await view.update({ loadingMessage: null });
      expect(find(".status-message").textContent).toBe("boom");
      expect(find(".info-message")).toBeNull();

      await view.update({ status: null });
      expect(find(".info-message").textContent).toBe("fyi");
    });

    it("leaves model, query, DOM, and events unchanged when an atomic update fails", async () => {
      view = createSelectList({
        items: [
          { id: "one", label: "One" },
          { id: "two", label: "Two" },
        ],
        search: { getFilterText: (item) => item.label },
        renderItem: (item) => ({ primary: item.label }),
      });
      await view.selectItemById("two");
      const itemChanges = jasmine.createSpy("itemChanges");
      const selectionChanges = jasmine.createSpy("selectionChanges");
      view.onDidChangeItems(itemChanges);
      view.onDidChangeSelection(selectionChanges);

      expect(() =>
        view.update({
          items: [
            { id: "duplicate", label: "First" },
            { id: "duplicate", label: "Second" },
          ],
          query: "broken",
          recentItemIds: ["duplicate"],
        }),
      ).toThrowError(/Duplicate item ID/);

      expect(view.getQuery()).toBe("");
      expect(view.getItems().map(({ id }) => id)).toEqual(["one", "two"]);
      expect(view.getSelectedItemId()).toBe("two");
      expect(view.getRecentItemIds()).toEqual([]);
      expect(Array.from(listElement().querySelectorAll("li"), (row) => row.textContent)).toEqual([
        "One",
        "Two",
      ]);
      expect(itemChanges).not.toHaveBeenCalled();
      expect(selectionChanges).not.toHaveBeenCalled();
    });

    it("validates common options before committing a list update", async () => {
      const oldCommand = jasmine.createSpy("oldCommand");
      view = textItemView({ commands: { "spec:old": oldCommand } });

      expect(() =>
        view.update({
          items: ["replacement"],
          commands: { "spec:broken": {} },
        }),
      ).toThrowError(/didDispatch/);

      expect(view.getItems()).toEqual(["one", "two", "three"]);
      expect(listTexts()).toEqual(["one", "two", "three"]);
      await lumine.commands.dispatch(view.getElement(), "spec:old");
      expect(oldCommand).toHaveBeenCalled();
    });

    it("validates an initial selection in the same model transaction", () => {
      view = textItemView();

      expect(() =>
        view.update({
          items: ["replacement"],
          selection: { initial: { id: "missing" } },
        }),
      ).toThrowError(/No filtered item has ID missing/);

      expect(view.getItems()).toEqual(["one", "two", "three"]);
      expect(view.getSelectedItem()).toBe("one");
      expect(listTexts()).toEqual(["one", "two", "three"]);
    });
  });

  describe("the message line", () => {
    it("colours a status by severity and marks an error as an alert", async () => {
      view = textItemView();

      await view.update({ status: { message: "plain" } });
      expect(find(".status-message").classList.contains("text-info")).toBe(true);
      expect(find(".status-message").getAttribute("role")).toBe("status");

      await view.update({ status: { type: "warning", message: "careful" } });
      expect(find(".status-message").classList.contains("text-warning")).toBe(true);

      await view.update({ status: { type: "error", message: "broken" } });
      expect(find(".status-message").classList.contains("text-error")).toBe(true);
      expect(find(".status-message").getAttribute("role")).toBe("alert");
    });

    it("renders a spinner beside every loading message", async () => {
      view = textItemView();
      await view.update({ loadingMessage: "Indexing…", loadingBadge: 7 });
      expect(find(".loading .loading-spinner-tiny")).not.toBeNull();
      expect(find(".loading .badge").textContent).toBe("7");
    });

    it("clears a status on the next query change, but keeps a sticky one", async () => {
      view = textItemView({ infoMessage: "resting" });

      await view.update({ status: { type: "error", message: "Enter a value." } });
      view.getQueryEditor().setText("o");
      // Polled rather than awaiting the next update: the render may already
      // have flushed by the time we ask, leaving no next update to wait for.
      await conditionPromise(() => !find(".status-message"));
      // Clearing the overlay uncovers the resting line; nothing had to save it.
      expect(find(".info-message").textContent).toBe("resting");

      await view.update({ status: { type: "error", message: "background", sticky: true } });
      view.getQueryEditor().setText("on");
      // A sticky status is expected not to move, so there is nothing to poll
      // for; flush with an update of our own instead.
      await view.update({});
      expect(find(".status-message").textContent).toBe("background");
    });

    it("expires a status after its duration", async () => {
      view = textItemView({ infoMessage: "resting" });

      await view.update({ status: { message: "Copied", duration: 2000 } });
      expect(find(".status-message").textContent).toBe("Copied");

      advanceClock(2000);
      expect(view.getStatus()).toBeNull();
      await conditionPromise(() => Boolean(find(".info-message")));
      expect(find(".status-message")).toBeNull();
    });

    it("cancels a pending expiry when the status is superseded", async () => {
      view = textItemView();

      await view.update({ status: { message: "first", duration: 2000 } });
      await view.update({ status: { message: "second" } });

      // The first message's timer must not wipe the one that replaced it.
      advanceClock(2000);
      expect(view.getStatus().message).toBe("second");
      expect(find(".status-message").textContent).toBe("second");
    });

    it("cancels a pending expiry when the view is destroyed", async () => {
      view = textItemView();
      await view.update({ status: { message: "Copied", duration: 2000 } });
      await view.destroy();
      view = null;
      // Updating a destroyed etch component throws, so a surviving timer would
      // fail the spec here.
      advanceClock(2000);
    });

    it("stands the empty message down while a message is showing", async () => {
      view = textItemView({ emptyMessage: "nothing here" });
      view.getQueryEditor().setText("zzz");
      await nextUpdate();
      expect(find(".empty-message").textContent).toBe("nothing here");

      // A failure and an empty result are the same fact; reporting both twice
      // is what stacking used to do.
      await view.update({ status: { type: "error", message: "Load failed." } });
      expect(find(".empty-message")).toBeNull();

      await view.update({ status: null, loadingMessage: "Reloading…" });
      expect(find(".empty-message")).toBeNull();

      await view.update({ loadingMessage: null });
      expect(find(".empty-message").textContent).toBe("nothing here");
    });

    it("keeps the resting info line alongside an empty list", async () => {
      // A stat line and "no matches" are two different statements.
      view = textItemView({ emptyMessage: "nothing here", infoMessage: "3 items" });
      view.getQueryEditor().setText("zzz");
      await nextUpdate();
      expect(find(".info-message").textContent).toBe("3 items");
      expect(find(".empty-message").textContent).toBe("nothing here");
    });
  });

  describe("contentElement", () => {
    it("renders the content element inside the panel and preserves it across updates", async () => {
      const content = document.createElement("div");
      content.className = "custom-content";
      view = textItemView({ contentElement: content });
      expect(listElement().contains(content)).toBe(true);

      view.getQueryEditor().setText("tw");
      await nextUpdate();
      expect(listElement().contains(content)).toBe(true);

      const replacement = document.createElement("div");
      await view.update({ contentElement: replacement });
      expect(listElement().contains(content)).toBe(false);
      expect(listElement().contains(replacement)).toBe(true);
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
      expect(listElement().contains(content)).toBe(true);
      expect(find("li")).toBeNull();

      view.confirmSelection();
      expect(confirmedEmpty).toBe(true);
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
      expect(rows.length).toBe(100);
      expect(rows[99].textContent).toBe("Show more…");
      expect(rows[99].classList.contains("show-more-item")).toBe(true);
    });

    it("keeps raw rows and Show more to one line when reserving an active marker", () => {
      view = bigListView(250, { itemsClassList: ["mark-active"] });
      addHost().show();

      const item = find("li:not(.show-more-item)");
      const showMore = find("li.show-more-item");
      expect(showMore.offsetHeight).toBe(item.offsetHeight);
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
      expect(activeItem.querySelector(".primary-line").textContent).toBe("item-000");
      expect(activeItem.offsetHeight).toBe(showMore.offsetHeight);
      expect(inactiveItem.offsetHeight).toBe(showMore.offsetHeight);

      await view.selectIndex(1);
      const rerenderedShowMore = find("li.show-more-item");
      expect(find("li.active:not(.selected)").offsetHeight).toBe(rerenderedShowMore.offsetHeight);
      expect(find("li.selected:not(.active)").offsetHeight).toBe(rerenderedShowMore.offsetHeight);
    });

    it("renders no Show more row when everything fits", () => {
      view = bigListView(99);
      const rows = listElement().querySelectorAll("li");
      expect(rows.length).toBe(99);
      expect(find(".show-more-item")).toBeNull();
    });

    it("reveals successive pages rather than dropping the remaining matches", async () => {
      view = bigListView(250);
      expect(listElement().querySelectorAll("li").length).toBe(100);

      await view.showMore();
      expect(listElement().querySelectorAll("li").length).toBe(199);

      await view.showMore();
      const rows = listElement().querySelectorAll("li");
      expect(rows.length).toBe(250);
      expect(find(".show-more-item")).toBeNull();
    });

    it("keeps displayed records through navigation and renews them only on a page change", async () => {
      view = bigListView(250);
      const records = view.displayedRecords;
      expect(find("ol.list-group").hasAttribute("data-scroll-wheel")).toBeTrue();
      await view.selectIndex(17);
      await view.selectItemById("item-020");
      expect(view.displayedRecords).toBe(records);
      expect(view.getSelectedIndex()).toBe(20);
      await view.selectItemById("item-170");
      expect(view.displayedRecords).not.toBe(records);
      expect(view.getSelectedIndex()).toBe(170);
      expect(find("li.selected").getAttribute("aria-selected")).toBe("true");
    });

    it("bounds mounted rows across deep selections, jumps, mixed heights and a source reset", async () => {
      const destroyed = jasmine.createSpy();
      view = bigListView(10000, {
        renderItem: (item, { index }) => {
          const element = document.createElement("li");
          element.style.height = (index % 2 ? 18 : 28) + "px";
          element.textContent = item;
          return { element, destroy: destroyed };
        },
      });
      jasmine.attachToDOM(listElement());
      await view.selectItemById("item-8500");
      const port = find("ol.list-group");
      port.style.cssText = "height:200px;overflow:auto;position:relative";
      view.scrollToSelectedItem();
      const active = () => view.getQueryEditor().getElement().getAttribute("aria-activedescendant");
      expect(find("li.selected").id).toBe(active());
      expect(find("li.selected").textContent).toBe("item-8500");
      expect(find("li.selected").getAttribute("aria-posinset")).toBe("8501");
      expect(port.querySelectorAll("li").length).toBeLessThan(160);
      for (const top of [0, 50000, 140000, 500, 0]) {
        view.setScrollTop(top);
        expect(document.getElementById(active())).toBe(find("li.selected"));
        const options = Array.from(port.querySelectorAll("li[role=option]"));
        for (const y of [port.scrollTop + 1, port.scrollTop + port.clientHeight - 1])
          expect(
            options.some((row) => row.offsetTop <= y && row.offsetTop + row.offsetHeight >= y),
          ).toBeTrue();
      }
      await view.selectIndex(8501);
      expect(find("li.selected").textContent).toBe("item-8501");
      expect(destroyed).toHaveBeenCalled();
      await view.setItems(["small"]);
      expect(find("li").textContent).toBe("small");
      expect(port.isConnected).toBeFalse();
    });

    it("keeps the previous page in place when Show More first enables windowing", async () => {
      view = bigListView(1000);
      jasmine.attachToDOM(listElement());
      for (let i = 0; i < 4; i++) await view.showMore();
      const port = find("ol.list-group");
      port.scrollTop = port.scrollHeight;
      const top = port.scrollTop;
      expect(top).toBeGreaterThan(0);
      await view.showMore();
      expect(view.getScrollTop()).toBeNear(top);
      expect(find("li.selected").textContent).toBe("item-495");
      expect(find("ol.list-group").querySelectorAll("li").length).toBeLessThan(160);
    });

    it("moves an off-page selection into view when results are collapsed", async () => {
      view = bigListView(200);
      await view.selectItemById("item-150");
      expect(view.getSelectedItem()).toBe("item-150");

      await view.resetDisplayedItemLimit();

      expect(view.getDisplayedItems().length).toBe(99);
      expect(view.getSelectedItem()).toBe("item-000");
      expect(view.getSelectedIndex()).toBe(0);
      expect(
        view.getQueryEditor().getElement().getAttribute("aria-activedescendant"),
      ).not.toBeNull();
    });

    it("expands on confirm and selects the first newly revealed item", async () => {
      const confirmed = [];
      view = bigListView(101);
      view.onDidConfirmSelection(({ item }) => confirmed.push(item));
      // selectIndex is the raw path a mouse click takes — no auto-expand.
      await view.selectIndex(99);
      expect(view.getSelectedItem()).toBeNull();

      view.confirmSelection();
      await etch.getScheduler().getNextUpdatePromise();

      expect(confirmed).toEqual([]);
      expect(view.getSelectedItem()).toBe("item-099");
    });

    it("reports null selection while the Show more row is highlighted", async () => {
      const selections = [];
      view = bigListView(200);
      view.onDidChangeSelection(({ item }) => selections.push(item));
      await view.selectIndex(view.getDisplayedItems().length);
      expect(selections[selections.length - 1]).toBeNull();
    });

    it("auto-expands when keyboard navigation touches the row", async () => {
      const confirmed = [];
      view = bigListView(101);
      view.onDidConfirmSelection(({ item }) => confirmed.push(item));
      await view.selectIndex(98);

      await view.selectNext();

      expect(confirmed).toEqual([]);
      expect(listElement().querySelectorAll("li").length).toBe(101);
      expect(view.getSelectedItem()).toBe("item-099");
    });

    it("expands a selected Show more row before entering an allowed empty state", async () => {
      view = bigListView(101, {
        selection: { allowEmpty: true, initial: { mode: "first" } },
      });
      await view.selectIndex(99);
      expect(view.getSelectedItem()).toBeNull();

      await view.selectNext();

      expect(view.getSelectedItem()).toBe("item-099");
      expect(view.hasMoreItems()).toBe(false);
    });

    it("auto-expands on the wrap-around and on select-last, one batch at a time", async () => {
      view = bigListView(250);

      // Wrapping upward from the first item lands on the row: expand instead.
      await view.selectPrevious();
      expect(view.getSelectedItem()).toBe("item-099");
      expect(listElement().querySelectorAll("li").length).toBe(199);

      // Select-last touches the new row: one more batch, no chain.
      await view.selectLast();
      expect(view.getSelectedItem()).toBe("item-198");
      expect(listElement().querySelectorAll("li").length).toBe(250);
      expect(find(".show-more-item")).toBeNull();
    });

    it("expands the rest of the matches before it empties the selection", async () => {
      view = bigListView(101, {
        selection: { allowEmpty: true, initial: { mode: "none" } },
      });
      await view.selectIndex(98);

      // The bottom of the list is the Show more row, not the end of the
      // matches, so stepping down reveals them rather than leaving the list.
      await view.selectNext();
      expect(view.getSelectedItem()).toBe("item-099");

      await view.selectLast();
      expect(view.getSelectedItem()).toBe("item-100");
      await view.selectNext();
      expect(view.getSelectedItem()).toBeNull();
    });

    it("starts from the base cap again when the query changes", async () => {
      view = bigListView();
      await view.showMore();
      expect(listElement().querySelectorAll("li").length).toBe(199);

      view.getQueryEditor().setText("item-0");
      await nextUpdate();

      // 100 matches (item-000 … item-099) cap back to 99 plus the row.
      expect(listElement().querySelectorAll("li").length).toBe(100);
      expect(find(".show-more-item")).not.toBeNull();
    });

    it("keeps the scroll position when the row is clicked", async () => {
      view = bigListView();
      addHost().show();
      const scroller = find("ol.list-group");
      scroller.style.maxHeight = "100px";
      scroller.style.overflowY = "auto";
      scroller.scrollTop = scroller.scrollHeight;
      const before = scroller.scrollTop;
      expect(before).toBeGreaterThan(0);

      view.didClickItem(view.getDisplayedItems().length);
      await etch.getScheduler().getNextUpdatePromise();

      expect(find("ol.list-group")).toBe(scroller);
      expect(scroller.scrollTop).toBe(before);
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

      expect(view.getSelectedItem()).toBe("item-099");
      expect(scroller.scrollTop).toBeGreaterThan(0);
      const selected = find("li.selected");
      const selRect = selected.getBoundingClientRect();
      const scrRect = scroller.getBoundingClientRect();
      expect(selRect.top).not.toBeLessThan(scrRect.top - 1);
      expect(selRect.bottom).not.toBeGreaterThan(scrRect.bottom + 1);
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

      expect(rendered.some((item) => item.showMoreSentinel)).toBe(false);
      expect(keyed.some((item) => item.showMoreSentinel)).toBe(false);
      expect(find(".show-more-item")).not.toBeNull();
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
      expect(actual.map(({ keystrokes }) => keystrokes)).toEqual(["f12"]);
      const styled = document.createElement("div");
      styled.className = "select-list";
      const input = document.createElement("lumine-text-editor");
      input.setAttribute("mini", "");
      styled.appendChild(input);
      expect(lumine.keymaps.findKeyBindings({ command, target: input })).toEqual([]);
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
        expect(top).toBeGreaterThan(0);

        lumine.commands.invalidateAvailability();
        await flushMicrotasks();
        await conditionPromise(() => !picker.isFiltering());
        await new Promise(requestAnimationFrame);
        expect(scroller.firstElementChild).toBe(first);
        expect(picker.getScrollTop()).toBe(top);

        enabled = false;
        lumine.commands.invalidateAvailability();
        await conditionPromise(() => scroller.querySelector('[aria-disabled="true"]'));
        await new Promise(requestAnimationFrame);
        expect(picker.getScrollTop()).toBe(top);
        expect(picker.getSelectedItemId()).toBe(names[1]);
        expect(picker.getQuery()).toBe(query);

        await picker.selectNext();
        expect(picker.getSelectedItemId()).toBe(names[2]);
        expect(picker.getScrollTop()).toBeLessThan(top);

        await picker.selectFirst();
        picker.setScrollTop(top);
        await picker.setQuery(query ? "inspec" : "inspect");
        expect(picker.getSelectedItemId()).toBe(names[0]);
        expect(picker.getScrollTop()).toBe(0);
      });

      it(`keeps the ${mode} Actions viewport when the selected action disappears`, async () => {
        let hidden = null;
        const { names, picker, scroller } = await inspectActions(query, 40, (index) => ({
          when: () => index !== hidden,
        }));
        await picker.selectFirst();
        picker.setScrollTop(360);
        const top = picker.getScrollTop();
        expect(top).toBeGreaterThan(0);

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
          expect(picker.getDisplayedItems().length).toBe(removed == null ? 40 : 39);
          expect(picker.getSelectedItemId()).toBe(names[selected]);
          expect(scroller.firstElementChild.classList.contains("selected")).toBeTrue();
          expect(picker.getScrollTop()).toBe(top);
        }
        await picker.selectNext();
        expect(picker.getSelectedItemId()).toBe(names[1]);
        expect(picker.getScrollTop()).toBeLessThan(top);
      });

      it(`keeps expanded ${mode} Actions pages when availability changes`, async () => {
        let enabled = true;
        const { names, picker, scroller } = await inspectActions(query, 120, (index) => ({
          enabled: () => index !== 3 || enabled,
        }));
        expect(picker.getDisplayedItems().length).toBe(99);
        await picker.showMore();
        await picker.selectFirst();
        picker.setScrollTop(scroller.scrollHeight);
        const top = picker.getScrollTop();
        expect(top).toBeGreaterThan(0);

        enabled = false;
        lumine.commands.invalidateAvailability();
        await conditionPromise(() => scroller.querySelector('[aria-disabled="true"]'));
        await new Promise(requestAnimationFrame);
        expect(picker.getSelectedItemId()).toBe(names[0]);
        expect(picker.getDisplayedItems().length).toBe(120);
        expect(scroller.querySelector(".show-more-item")).toBeNull();
        expect(picker.getScrollTop()).toBe(top);
      });
    }

    it("consumes right-clicks inside Actions without opening another level", async () => {
      const used = jasmine.createSpy("used");
      repeatableList("stay", used);
      await host.showActions();
      const picker = actionPicker();
      const selected = picker.getSelectedItemId();
      const trail = lumine.workspace.getModalTrail();
      const request = spyOn(picker, "requestActions").and.callThrough();
      const row = picker.getElement().querySelector('[role="option"]:not(.selected)');
      const event = new MouseEvent("contextmenu", { button: 2, bubbles: true, cancelable: true });
      row.dispatchEvent(event);
      expect(event.defaultPrevented).toBeTrue();
      expect(request).not.toHaveBeenCalled();
      expect(picker.hasAvailableActions()).toBeFalse();
      expect(picker.getAvailableActions()).toEqual([]);
      expect(await picker.host.showActions()).toBeFalse();
      expect(picker.getSelectedItemId()).toBe(selected);
      expect(lumine.workspace.getModalTrail()).toEqual(trail);
      expect(used).not.toHaveBeenCalled();
      await picker.confirmSelection();
      expect(used).toHaveBeenCalledTimes(1);
      expect(host.isVisible()).toBeTrue();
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
      expect(host.isVisible()).toBeTrue();
      expect(view.getSelectedItem()).toBe("two");
      expect(picker.host.isVisible()).toBeFalse();
    });

    it("uses the selected item's name and description only for presentation and forwarding", async () => {
      const command = "spec:use-item";
      const used = jasmine.createSpy("used");
      const presentation = jasmine.createSpy("presentation").and.callFake(({ item }) => ({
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
      expect(view.hasAvailableActions()).toBeTrue();
      expect(view.isActionAvailable(command)).toBeTrue();
      expect((await view.getActionAvailability(command)).status).toBe("available");
      await view.confirmSelection();
      expect(used).toHaveBeenCalledTimes(1);
      expect(presentation).not.toHaveBeenCalled();

      expect(view.getAvailableActions()[0].name).toBe("Use: one");
      expect(presentation).toHaveBeenCalledTimes(1);
      expect(Object.isFrozen(presentation.calls.first().args[0])).toBeTrue();
      await view.selectItemById("two");
      await host.showActions();
      const picker = lumine.workspace
        .getElement()
        .querySelector(".select-list-actions lumine-input-dialog")
        .getModel();
      const target = picker.getElement();
      const forwarded = () => lumine.commands.getCommandPresentation(command, { target });
      expect(picker.getSelectedItem().name).toBe("Use: two");
      expect(picker.getSelectedItem().description).toBe(second.description);
      expect(forwarded().displayName).toBe("Use: two");
      expect(forwarded().description).toBe(second.description);

      const renamed = { ...second, label: "Run: two" };
      await view.setItems([first, renamed]);
      lumine.commands.invalidateAvailability({ target: view.getElement() });
      await conditionPromise(() => picker.getSelectedItem()?.name === renamed.label);
      expect(forwarded().displayName).toBe(renamed.label);

      const replacement = { ...renamed, description: "Run the changed task." };
      await view.setItems([first, replacement]);
      lumine.commands.invalidateAvailability({ target: view.getElement() });
      await conditionPromise(
        () => picker.getSelectedItem()?.description === replacement.description,
      );
      expect(forwarded().description).toBe(replacement.description);
      await picker.setQuery("changed");
      await conditionPromise(() => !picker.isFiltering());
      expect(picker.getFilteredItems().map((item) => item.command)).toEqual([command]);
      await picker.confirmSelection();
      expect(used.calls.mostRecent().args[0].detail.item).toBe(replacement);
      expect(
        lumine.commands.getCommandPresentation(command, { target: view.getElement() }).displayName,
      ).toBe("Spec: Use Item");
    });

    it("executes the same registered toggle action from F12 and the Actions list", async () => {
      repeatableList();
      const query = view.getQueryEditor().getElement();
      expect(view.isKeepOpen()).toBe(false);
      expect(
        view
          .getAvailableActions()
          .some(({ command }) => command === "select-list:toggle-keep-open"),
      ).toBe(true);
      lumine.keymaps.handleKeyboardEvent(buildKeydownEvent({ key: "F12", target: query }));
      await conditionPromise(() => view.isKeepOpen());
      expect(host.getPanel().getElement().hasAttribute("keep-open")).toBe(true);

      await host.showActions();
      const picker = lumine.workspace
        .getElement()
        .querySelector(".select-list-actions lumine-input-dialog")
        .getModel();
      expect(
        picker.getActions().some(({ command }) => command === "select-list:toggle-keep-open"),
      ).toBe(false);
      await picker.selectItemById("select-list:toggle-keep-open");
      await picker.confirmSelection();
      expect(view.isKeepOpen()).toBe(false);
      expect(host.isVisible()).toBe(true);
      expect(host.getPanel().getElement().hasAttribute("keep-open")).toBe(false);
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
      expect(scrollTop).toBeGreaterThan(0);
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
          expect((await finished).status).toBe("success");
          await new Promise(requestAnimationFrame);
          expect(view.isKeepOpen()).toBe(keepOpen);
          expect(view.getSelectedItem()).toBe("item-0");
          expect(host.getPanel().getElement().hasAttribute("keep-open")).toBe(keepOpen);
          expect(view.getScrollTop()).toBe(scrollTop);
          rows.forEach((row, index) => expect(scroller.children[index]).toBe(row));
          expect(mutations.length).toBe(0);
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
      expect(view.getScrollTop()).toBe(scrollTop);
      await view.confirmSelection();
      await nextUpdate();
      expect(used).toEqual(["item-20", "item-20"]);
      expect(host.isVisible()).toBe(true);
      expect(view.getQuery()).toBe("item");
      expect(view.getSelectedItem()).toBe("item-20");
      expect(view.getScrollTop()).toBe(scrollTop);
      await view.runAction("select-list:toggle-keep-open");
      await view.confirmSelection();
      expect(host.isVisible()).toBe(false);
    });

    it("always closes a completed one-shot choice even in keep-open mode", async () => {
      repeatableList("complete");
      await view.setKeepOpen(true);
      await view.confirmSelection();
      expect(host.isVisible()).toBe(false);
    });

    it("lets a list opt out of the mode, its Action and F12", async () => {
      repeatableList();
      await view.update({ supportsKeepOpen: false });
      expect(view.supportsKeepOpen()).toBe(false);
      expect(
        view
          .getAvailableActions()
          .some(({ command }) => command === "select-list:toggle-keep-open"),
      ).toBe(false);
      expect(lumine.commands.canDispatch(view.getElement(), "select-list:toggle-keep-open")).toBe(
        false,
      );
      lumine.keymaps.handleKeyboardEvent(
        buildKeydownEvent({ key: "F12", target: view.getQueryEditor().getElement() }),
      );
      expect(view.isKeepOpen()).toBe(false);
      expect(() => view.setKeepOpen(true)).toThrowError(/does not support keep-open/);
      await view.confirmSelection();
      expect(host.isVisible()).toBe(false);
    });

    it("turns the mode off when a list withdraws support and can enable support again", async () => {
      repeatableList();
      await view.setKeepOpen(true);
      await view.update({ supportsKeepOpen: false });
      expect(view.isKeepOpen()).toBe(false);
      expect(host.getPanel().getElement().hasAttribute("keep-open")).toBe(false);
      expect(() => view.update({ supportsKeepOpen: "yes" })).toThrowError(/must be a boolean/);
      expect(view.supportsKeepOpen()).toBe(false);
      await view.update({ supportsKeepOpen: true });
      await view.runAction("select-list:toggle-keep-open");
      expect(view.isKeepOpen()).toBe(true);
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
      expect(host.isVisible()).toBe(true);
    });

    it("preserves mode through Actions and resets it on a fresh opening", async () => {
      repeatableList();
      await view.setKeepOpen(true);
      await host.showActions();
      lumine.workspace.popModal();
      expect(host.isVisible()).toBe(true);
      expect(view.isKeepOpen()).toBe(true);
      host.hide();
      await host.show();
      expect(view.isKeepOpen()).toBe(false);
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
      expect(host.isVisible()).toBe(true);
    });

    it("does not start an old action after its session has already been replaced", async () => {
      const used = jasmine.createSpy("used");
      repeatableList("close", used);
      const action = view.confirmSelection();
      host.hide();
      await host.show();
      await action;
      expect(used).not.toHaveBeenCalled();
      expect(host.isVisible()).toBe(true);
      expect(view.getStatus()).toBeNull();
    });

    it("keeps a fresh session's status when a previous action fails late", async () => {
      let fail;
      repeatableList(
        "close",
        () =>
          new Promise((_resolve, reject) => {
            fail = reject;
          }),
      );
      const action = view.confirmSelection();
      await conditionPromise(() => fail != null);
      host.hide();
      await host.show();
      await view.setStatus({ type: "info", message: "Current session" });
      fail(new Error("Previous session"));
      await expectAsync(action).toBeRejectedWithError("Previous session");
      expect(view.getStatus()).toEqual({ type: "info", message: "Current session" });
      expect(host.isVisible()).toBe(true);
    });

    it("returns focus after an action focuses the document without a delayed cancellation", async () => {
      spyOn(document, "hasFocus").and.returnValue(true);
      const editor = await lumine.workspace.open();
      repeatableList("close", () => editor.getElement().focus());
      await view.setKeepOpen(true);
      await view.confirmSelection();
      await new Promise(requestAnimationFrame);
      expect(host.isVisible()).toBe(true);
      expect(view.getQueryEditor().getElement().contains(document.activeElement)).toBe(true);
    });

    it("applies the same policy to conditional completion requests", async () => {
      repeatableList();
      await view.setKeepOpen(true);
      const context = view.getActionContext();
      await view.setKeepOpen(false);
      view.requestDisposition("close", { context });
      expect(host.isVisible()).toBe(true);
      view.requestDisposition("complete", { context });
      expect(host.isVisible()).toBe(false);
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
      expect(selectedAction.classList.contains("text-error")).toBe(true);

      const errorText = document.createElement("span");
      errorText.className = "text-error";
      lumine.workspace.getElement().appendChild(errorText);
      expect(getComputedStyle(selectedAction).color).toBe(getComputedStyle(errorText).color);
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
      expect(view.getQuery()).toBe("");

      expect(host.restoreQuery()).toBe(true);
      expect(view.getQuery()).toBe("tw");
      // Selected, so the next keystroke replaces it rather than appending.
      expect(view.getQueryEditor().getSelectedText()).toBe("tw");
    });

    it("has nothing to restore before the first close", () => {
      view = textItemView();
      addHost().show();
      view.getQueryEditor().setText("tw");

      expect(host.restoreQuery()).toBe(false);
      expect(view.getQuery()).toBe("tw");
    });

    it("clears before the fresh-open event", () => {
      const queries = [];
      view = textItemView();
      addHost().onDidOpen(() => queries.push(view.getQuery()));
      host.show();
      view.getQueryEditor().setText("tw");
      host.hide();
      host.show();

      expect(queries).toEqual(["", ""]);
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
      expect(host.isVisible()).toBe(false);
      lumine.workspace.popModal();

      // Returning from the actions list is a resume: the query the action was
      // chosen under is still there.
      expect(host.isVisible()).toBe(true);
      expect(view.getQuery()).toBe("tw");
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

      expect(host.isVisible()).toBe(true);
      expect(view.getSelectedItem()).toBe("three");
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

      expect(view.getQuery()).toBe("");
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

      expect(view.getDisplayedItems()).toEqual(["three", "one", "two", "four"]);
      const separator = view.getElement().querySelector(".select-list-separator");
      expect(separator.previousElementSibling.textContent).toBe("one");
      expect(separator.nextElementSibling.textContent).toBe("two");
    });

    it("ignores recent ids that no longer match an item", () => {
      view = recentView({ recentItemIds: ["gone", "four"] });

      expect(view.getDisplayedItems()).toEqual(["four", "one", "two", "three"]);
      expect(view.getElement().querySelectorAll(".select-list-separator").length).toBe(1);
    });

    it("stands down under a query, where the ranking is the answer", async () => {
      view = recentView({ recentItemIds: ["three", "one"] });

      view.getQueryEditor().setText("o");
      await nextUpdate();
      expect(view.getElement().querySelector(".select-list-separator")).toBeNull();

      view.getQueryEditor().setText("");
      await nextUpdate();
      expect(view.getDisplayedItems()[0]).toBe("three");
      expect(view.getElement().querySelector(".select-list-separator")).not.toBeNull();
    });

    it("draws no rule when every item is recent, or none is", async () => {
      view = recentView({ recentItemIds: ["one", "two", "three", "four"] });
      expect(view.getElement().querySelector(".select-list-separator")).toBeNull();

      await view.setRecentItemIds([]);
      expect(view.getElement().querySelector(".select-list-separator")).toBeNull();
      expect(view.getDisplayedItems()).toEqual(["one", "two", "three", "four"]);
    });

    it("resolves recent ids through getItemId", () => {
      view = createSelectList({
        items: [{ name: "alpha" }, { name: "beta" }],
        recentItemIds: ["BETA"],
        getItemId: (item) => item.name.toUpperCase(),
        search: { getFilterText: (item) => item.name },
        renderItem: (item) => ({ primary: item.name }),
      });

      expect(view.getDisplayedItems().map((item) => item.name)).toEqual(["beta", "alpha"]);
    });

    it("applies the caller's order among the items that are not recent", () => {
      view = recentView({
        recentItemIds: ["four"],
        search: { sort: (a, b) => a.localeCompare(b) },
      });

      expect(view.getDisplayedItems()).toEqual(["four", "one", "three", "two"]);
    });
  });
});
