const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const useSelectList = require("../../../helpers/select-list-fixture");

const fixture = useSelectList();
describe("public model API", () => {
  it("keeps alternate-label highlights separate and refreshes prepared text after source changes", async () => {
    const item = { id: "item", text: "Straße" };
    const view = fixture.create({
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
    const view = fixture.textItems();
    await view.setQuery("o");
    const preparation = view.workerPreparation;
    assert.notEqual(preparation, null);
    for (const item of view.getFilteredItems()) view.getMatchIndices(item);
    await view.setQuery("on");
    for (const item of view.getFilteredItems()) view.getMatchIndices(item);
    assert.equal(view.workerPreparation, preparation);
  });

  it("materializes its DOM lazily and stays out of the editor registry while detached", () => {
    const view = fixture.build({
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
    const view = fixture.textItems();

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
    await fixture.nextUpdate();
    assert.deepEqual(view.getFilteredItems(), ["two"]);
    assert.deepEqual(view.getDisplayedItems(), ["two"]);
  });

  it("keeps combobox relationships aligned with an empty or visible listbox", async () => {
    const view = fixture.textItems({ items: [], emptyMessage: "Nothing" });
    const editorElement = view.getQueryEditor().getElement();
    assert.equal(editorElement.getAttribute("aria-controls"), null);
    assert.equal(editorElement.getAttribute("aria-expanded"), "false");

    fixture.addHost().show();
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
    const view = fixture.textItems();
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
    const view = fixture.textItems({
      items: Array.from({ length: 101 }, (_, index) => `item-${index}`),
    });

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
    const view = fixture.create({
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
    assert.equal(fixture.find("li.selected").textContent, "Two, refreshed");
  });

  it("uses the new getItemId, search, and renderItem contract", async () => {
    const items = [
      { key: "alpha", title: "Alpha" },
      { key: "beta", title: "Beta" },
    ];
    const view = fixture.create({
      items,
      getItemId: (item) => item.key,
      search: { getFilterText: (item) => item.title },
      renderItem: (item, { highlight }) => ({ primary: highlight(item.title) }),
    });

    await view.selectItemById("beta");
    assert.equal(view.getSelectedItem(), items[1]);
    assert.equal(view.getSelectedItemId(), "beta");

    view.getQueryEditor().setText("alp");
    await fixture.nextUpdate();
    assert.deepEqual(view.getFilteredItems(), [items[0]]);
    assert.equal(fixture.find(".character-match").textContent, "Alp");
  });

  it("keeps an initial query consistent across the editor, model, and rows", async () => {
    const view = fixture.textItems({ query: "tw" });
    await fixture.nextUpdate();

    assert.equal(view.getQuery(), "tw");
    assert.deepEqual(view.getDisplayedItems(), ["two"]);
    assert.deepEqual(fixture.listTexts(), ["two"]);

    await fixture.addHost().show();
    assert.equal(view.getQuery(), "");
    assert.deepEqual(view.getDisplayedItems(), ["one", "two", "three"]);
  });

  it("keeps selection modes distinct from stable IDs named first or none", async () => {
    const view = fixture.textItems({
      items: ["later", "first", "none"],
      selection: { initial: { id: "none" } },
    });
    assert.equal(view.getSelectedItem(), "none");

    await view.update({ selection: { initial: { id: "first" } } });
    assert.equal(view.getSelectedItem(), "first");
  });

  it("renders sections at rest and flattens them into one queried result set", async () => {
    const view = fixture.create({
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
    assert.equal(fixture.listElement().querySelectorAll(".select-list-separator").length, 1);

    view.getQueryEditor().setText("a");
    await fixture.nextUpdate();

    assert.deepEqual(
      view.getFilteredItems().map(({ id }) => id),
      ["a", "b"],
    );
    assert.deepEqual(
      view.getDisplayedItems().map(({ id }) => id),
      ["a", "b"],
    );
    assert.equal(fixture.find(".select-list-separator"), null);
  });

  it("runs the applicable primary action with a stable item context", async () => {
    const contexts = [];
    const view = fixture.create({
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
    const view = fixture.create({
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
    const view = fixture.create({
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

    await fixture.addHost().show({ query: "alpha:12" });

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
    const view = fixture.textItems();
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
});
