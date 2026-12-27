const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const mockResults = require("../../../spec/helpers/mock-results");
const { isDeepStrictEqual } = require("node:util");
const SelectListModel = require("../../../src/ui/lists/select-list/select-list-model");

describe("SelectListModel", () => {
  it("rejects preparation cancelled by the final identity callback", async () => {
    const controller = new AbortController();
    const model = new SelectListModel({
      getItemId: (item) => {
        if (item.id === "last") controller.abort("cancel from callback");
        return item.id;
      },
    });
    const items = Object.freeze([{ id: "last" }]);
    await assert.rejects(
      model.prepareItems(items, { signal: controller.signal }),
      (
        (expected) => (error) =>
          isDeepStrictEqual(error, expected)
      )("cancel from callback"),
    );
    assert.equal(model._preparedSources?.has(items) ?? false, false);
    assert.equal(model.getItemCount(), 0);
  });
  it("reuses immutable snapshots while keeping mutable replacement and public copy semantics", () => {
    const items = Object.freeze([Object.freeze({ id: "a" }), Object.freeze({ id: "b" })]);
    const model = new SelectListModel({ items });
    const records = model._records,
      generation = model.getGeneration();
    model.update({ items });
    assert.equal(model._records, records);
    assert.equal(model.getGeneration(), generation);
    const publicItems = model.getItems();
    publicItems.pop();
    assert.equal(model.getItemCount(), 2);
    const mutable = [{ id: "c" }];
    model.update({ items: mutable });
    mutable.push({ id: "d" });
    model.update({ items: mutable });
    assert.deepEqual(
      model.getItems().map((item) => item.id),
      ["c", "d"],
    );
  });

  it("prepares sources without publishing and cancels without changing selection", async (t) => {
    const model = new SelectListModel({ items: [{ id: "old" }] });
    const items = Object.freeze(Array.from({ length: 5000 }, (_, id) => Object.freeze({ id })));
    const controller = new AbortController();
    const preparation = model.prepareItems(items, { signal: controller.signal });
    controller.abort();
    await assert.rejects(preparation);
    assert.equal(model.getSelectedItem().id, "old");
    await model.prepareItems(items);
    assert.equal(model.getItemCount(), 1);
    t.mock.method(model, "_recordBuilder");
    model.update({ items });
    assert.equal(model._recordBuilder.mock.callCount(), 0);
    assert.equal(model.getItemCount(), 5000);
    const invalid = Object.freeze([{ id: "duplicate" }, { id: "duplicate" }]);
    await assert.rejects(model.prepareItems(invalid));
    assert.equal(model.getItemCount(), 5000);
  });

  it("reuses unaffected records in a prepared incremental snapshot", async () => {
    const a = Object.freeze({ id: "a" }),
      b = Object.freeze({ id: "b" });
    const model = new SelectListModel({ items: Object.freeze([a, b]) });
    const record = model._records[0];
    const next = Object.freeze([a, Object.freeze({ id: "c" })]);
    await model.prepareItems(next);
    model.update({ items: next });
    assert.equal(model._records[0], record);
    assert.equal(model.getItemById("b"), null);
    assert.deepEqual(
      model.getItems().map((item) => item.id),
      ["a", "c"],
    );
  });
  it("retains dense result positions across reordering, sparse matches and mixed primitive IDs", () => {
    const ids = [false, 0, "", 1n, Symbol("row")];
    const items = Array.from({ length: 4096 }, (_, i) => ({
      id: ids[i] ?? `row-${i}`,
      label: `item-${i}`,
    }));
    const model = new SelectListModel({
      items,
      search: {
        matcher: (rows, query) => (query === "sparse" ? [rows[4095], rows[2]] : rows.reverse()),
      },
    });
    model.update({ query: "dense" });
    for (const i of [0, 1, 2, 3, 4, 2048, 4095]) {
      model.selectId(items[i].id);
      assert.equal(model.getSelectedIndex(), items.length - 1 - i);
      assert.equal(model.getSelectedItem(), items[i]);
    }
    model.update({ query: "sparse" });
    model.selectId("");
    assert.equal(model.getSelectedIndex(), 1);
    model.update({ query: "", items: items.slice().reverse() });
    model.selectId(false);
    assert.equal(model.getSelectedIndex(), items.length - 1);
  });
  function item(id, label = id) {
    return { id, label };
  }

  it("lets custom matchers reorder each input without mutating prepared candidate order", () => {
    const seen = [];
    const model = new SelectListModel({
      items: ["alpha", "beta", "gamma"],
      search: {
        matcher(candidates) {
          seen.push(candidates.map((candidate) => candidate.item));
          return candidates.reverse();
        },
      },
    });
    model.update({ query: "a" });
    model.update({ query: "b" });
    assert.deepEqual(seen, [
      ["alpha", "beta", "gamma"],
      ["alpha", "beta", "gamma"],
    ]);
    assert.deepEqual(model.getFilteredItems(), ["gamma", "beta", "alpha"]);
  });

  describe("stable item identity", () => {
    it("uses primitive items as their own IDs", () => {
      const symbol = Symbol("symbol-item");
      const model = new SelectListModel({ items: [0, false, "text", symbol] });

      assert.equal(model.getSelectedId(), 0);
      model.selectItem(false);
      assert.equal(model.getSelectedId(), false);
      model.selectId(symbol);
      assert.equal(model.getSelectedItem(), symbol);
    });

    it("uses item.id for object items by default", () => {
      const alpha = item("alpha");
      const model = new SelectListModel({ items: [alpha] });

      assert.equal(model.getSelectedId(), "alpha");
      assert.equal(model.getSelectedItem(), alpha);
    });

    it("lets getItemId override primitive and object IDs", () => {
      const model = new SelectListModel({
        items: [item("ignored", "Alpha"), "Beta"],
        getItemId: (value, { index }) => `${index}:${value.label ?? value}`,
      });

      assert.equal(model.getSelectedId(), "0:Alpha");
      assert.equal(model.selectId("1:Beta"), "Beta");
    });

    it("rejects object items without a stable ID", () => {
      assert.throws(
        () => new SelectListModel({ items: [{ label: "Alpha" }] }),
        (error) => error instanceof TypeError && /require a stable `id`/.test(error.message),
      );
    });

    it("rejects null IDs returned by getItemId", () => {
      assert.throws(
        () => new SelectListModel({ items: [item("alpha")], getItemId: () => null }),
        (error) => error instanceof TypeError && /non-null primitive/.test(error.message),
      );
    });

    it("rejects duplicate IDs among primitives, objects, and sections", () => {
      assert.throws(
        () => new SelectListModel({ items: ["same", "same"] }),
        (error) => error instanceof Error && /Duplicate item ID: same/.test(error.message),
      );
      assert.throws(
        () => new SelectListModel({ items: [item("same"), item("same")] }),
        (error) => error instanceof Error && /Duplicate item ID: same/.test(error.message),
      );
      assert.throws(
        () =>
          new SelectListModel({
            sections: [
              { id: "left", items: [item("same")] },
              { id: "right", items: [item("same")] },
            ],
          }),
        (error) => error instanceof Error && /Duplicate item ID: same/.test(error.message),
      );
    });

    it("preserves a selection by ID when objects are replaced", () => {
      const model = new SelectListModel({ items: [item("a"), item("b"), item("c")] });
      model.selectId("b");

      const replacement = item("b", "Replacement");
      model.update({ items: [item("c"), replacement, item("a")] });

      assert.equal(model.getSelectedId(), "b");
      assert.equal(model.getSelectedItem(), replacement);
      assert.equal(model.getSelectedIndex(), 1);
    });

    it("selectItem can resolve a replacement object carrying the same ID", () => {
      const original = item("alpha");
      const model = new SelectListModel({ items: [original] });

      assert.equal(model.selectItem(item("alpha", "Equal by ID")), original);
    });
  });

  describe("atomic updates", () => {
    it("updates source, query, search, and recents as one state change", (t) => {
      const matcher = t.mock.fn((candidates, query) =>
        candidates.filter(({ filterText }) => filterText.startsWith(query)).reverse(),
      );
      const model = new SelectListModel({ items: [item("old", "Old")] });

      model.update({
        items: [item("a", "alpha"), item("b", "beta"), item("ab", "albatross")],
        query: "al",
        recentIds: ["b"],
        search: {
          getFilterText: (value) => value.label,
          matcher,
        },
      });

      assert.equal(matcher.mock.callCount(), 1);
      assert.deepEqual(
        model.getItems().map(({ id }) => id),
        ["a", "b", "ab"],
      );
      assert.deepEqual(
        model.getFilteredItems().map(({ id }) => id),
        ["ab", "a"],
      );
      assert.equal(model.getSelectedId(), "ab");
      assert.deepEqual(model.getRecentIds(), ["b"]);
    });

    it("leaves all prior state intact when a replacement has duplicate IDs", () => {
      const original = [item("a"), item("b")];
      const model = new SelectListModel({ items: original, query: "a", recentIds: ["b"] });
      model.selectId("a");
      const generation = model.getGeneration();

      assert.throws(
        () =>
          model.update({
            items: [item("duplicate"), item("duplicate")],
            query: "changed",
            recentIds: ["duplicate"],
          }),
        (error) => error instanceof Error && /Duplicate item ID/.test(error.message),
      );

      assert.deepEqual(model.getItems(), original);
      assert.equal(model.getQuery(), "a");
      assert.deepEqual(model.getRecentIds(), ["b"]);
      assert.equal(model.getSelectedId(), "a");
      assert.equal(model.getGeneration(), generation);
    });

    it("leaves all prior state intact when a search callback throws", () => {
      const model = new SelectListModel({ items: ["alpha", "beta"] });
      model.selectId("beta");
      const generation = model.getGeneration();

      assert.throws(
        () =>
          model.update({
            query: "a",
            search: {
              filter: () => {
                throw new Error("broken filter");
              },
            },
          }),
        (error) => error instanceof Error && error.message === "broken filter",
      );

      assert.equal(model.getQuery(), "");
      assert.deepEqual(model.getFilteredItems(), ["alpha", "beta"]);
      assert.equal(model.getSelectedId(), "beta");
      assert.equal(model.getGeneration(), generation);
    });

    it("does not let callers mutate the source through input or output arrays", () => {
      const input = ["alpha", "beta"];
      const model = new SelectListModel({ items: input });
      input.push("gamma");
      model.getItems().pop();
      model.getFilteredItems().splice(0);

      assert.deepEqual(model.getItems(), ["alpha", "beta"]);
      assert.deepEqual(model.getFilteredItems(), ["alpha", "beta"]);
    });

    it("treats items and sections as alternative atomic sources", () => {
      const model = new SelectListModel({ items: ["alpha"] });

      assert.throws(
        () => model.update({ items: ["beta"], sections: [{ id: "group", items: ["gamma"] }] }),
        (error) => error instanceof Error && /alternative list sources/.test(error.message),
      );
      assert.deepEqual(model.getItems(), ["alpha"]);

      model.update({ sections: [{ id: "group", items: ["gamma"] }] });
      assert.deepEqual(model.getItems(), ["gamma"]);
      model.update({ items: ["delta"] });
      assert.deepEqual(model.getItems(), ["delta"]);
    });
  });

  describe("filter-text generations and search", () => {
    it("caches filter text across query and recents updates within one generation", (t) => {
      const getFilterText = t.mock.fn((value) => value.label);
      const model = new SelectListModel({
        items: [item("a", "alpha"), item("b", "beta"), item("g", "gamma")],
        search: { getFilterText },
      });

      assert.equal(getFilterText.mock.callCount(), 0);
      model.update({ query: "a" });
      assert.equal(getFilterText.mock.callCount(), 3);
      model.update({ query: "m" });
      model.update({ recentIds: ["g"] });
      model.getFilteredItems();
      assert.equal(getFilterText.mock.callCount(), 3);

      model.update({
        items: [item("a", "alfa"), item("b", "bravo"), item("g", "golf")],
      });
      assert.equal(getFilterText.mock.callCount(), 6);
    });

    it("starts a new filter-text generation when search configuration changes", (t) => {
      const first = t.mock.fn((value) => value.label);
      const second = t.mock.fn((value) => value.label.toUpperCase());
      const model = new SelectListModel({
        items: [item("a", "alpha"), item("b", "beta")],
        query: "a",
        search: { getFilterText: first },
      });
      const generation = model.getGeneration();

      model.update({ search: { getFilterText: second } });

      assert.equal(first.mock.callCount(), 2);
      assert.equal(second.mock.callCount(), 2);
      assert.equal(model.getGeneration(), generation + 1);
    });

    it("caches repeated context.getFilterText calls inside a custom filter", (t) => {
      const getFilterText = t.mock.fn((value) => value.label);
      const model = new SelectListModel({
        items: [item("a", "alpha"), item("b", "beta")],
        query: "a",
        search: {
          getFilterText,
          filter: (items, query, context) =>
            items.filter((value) => {
              context.getFilterText(value);
              return context.getFilterText(value).includes(query);
            }),
        },
      });

      assert.deepEqual(
        model.getFilteredItems().map(({ id }) => id),
        ["a", "b"],
      );
      assert.equal(getFilterText.mock.callCount(), 2);
    });

    it("performs a default case-insensitive substring search", () => {
      const model = new SelectListModel({
        items: [item("a", "Alpha"), item("b", "BETA"), item("g", "gamma")],
        query: "TA",
      });

      assert.deepEqual(
        model.getFilteredItems().map(({ id }) => id),
        ["b"],
      );
    });

    it("accepts a custom filter and a replacement object with the same ID", (t) => {
      const replacement = item("b", "Replacement");
      const filter = t.mock.fn(mockResults.returns([replacement]));
      const model = new SelectListModel({
        items: [item("a"), item("b")],
        query: "anything",
        search: { filter },
      });

      assert.equal(filter.mock.callCount(), 1);
      const [items, query, context] = filter.mock.calls.at(-1).arguments;
      assert.deepEqual(
        items.map(({ id }) => id),
        ["a", "b"],
      );
      assert.equal(query, "anything");
      assert.equal(typeof context.getFilterText, "function");
      assert.equal(model.getFilteredItems()[0].id, "b");
      assert.equal(model.getFilteredItems()[0].label, "b");
    });

    it("accepts an injected matcher without importing a concrete fuzzy implementation", (t) => {
      const matcher = t.mock.fn((candidates, query, context) => {
        assert.equal(query, "pick");
        assert.ok(context.generation > 0);
        assert.deepEqual(
          candidates.map(({ filterText }) => filterText),
          ["Alpha", "Beta", "Gamma"],
        );
        assert.equal(Object.isFrozen(candidates[0]), true);
        return [candidates[2], { id: "a" }];
      });
      const model = new SelectListModel({
        items: [item("a", "Alpha"), item("b", "Beta"), item("g", "Gamma")],
        query: "pick",
        search: { getFilterText: (value) => value.label, matcher },
      });

      assert.deepEqual(
        model.getFilteredItems().map(({ id }) => id),
        ["g", "a"],
      );
      assert.equal(matcher.mock.callCount(), 1);
    });

    it("supports matcher index results for a native-matcher adapter", () => {
      const model = new SelectListModel({
        items: ["alpha", "beta", "gamma"],
        query: "query delegated elsewhere",
        search: { matcher: () => [{ index: 1 }, { index: 0 }] },
      });

      assert.deepEqual(model.getFilteredItems(), ["beta", "alpha"]);
    });

    it("does not confuse an original item index field with a matcher result", () => {
      const indexed = { id: "indexed", index: 999, label: "Indexed item" };
      const model = new SelectListModel({
        items: [indexed, item("other")],
        query: "delegated",
        search: { matcher: () => [indexed] },
      });

      assert.deepEqual(model.getFilteredItems(), [indexed]);
    });

    it("applies a custom sort after filtering", () => {
      const model = new SelectListModel({
        items: [item("a", "Alpha"), item("b", "Beta"), item("g", "Gamma")],
        query: "a",
        search: {
          getFilterText: (value) => value.label,
          sort: (left, right) => right.label.localeCompare(left.label),
        },
      });

      assert.deepEqual(
        model.getFilteredItems().map(({ id }) => id),
        ["g", "b", "a"],
      );
    });

    it("rejects ambiguous search strategies and malformed callback results", () => {
      assert.throws(
        () =>
          new SelectListModel({
            items: ["alpha"],
            query: "a",
            search: { filter: () => [], matcher: () => [] },
          }),
        (error) => error instanceof Error && /mutually exclusive/.test(error.message),
      );
      assert.throws(
        () =>
          new SelectListModel({
            items: ["alpha"],
            query: "a",
            search: { filter: () => null },
          }),
        (error) => error instanceof Error && /must return an array/.test(error.message),
      );
      assert.throws(
        () =>
          new SelectListModel({
            items: ["alpha"],
            query: "a",
            search: { matcher: () => ["missing"] },
          }),
        (error) => error instanceof Error && /unknown item/.test(error.message),
      );
      assert.throws(
        () =>
          new SelectListModel({
            items: ["alpha"],
            query: "a",
            search: { matcher: (candidates) => [candidates[0], candidates[0]] },
          }),
        (error) => error instanceof Error && /duplicate item ID/.test(error.message),
      );
    });
  });

  describe("sections and recents", () => {
    it("keeps section order without a query and sorts only inside each section", () => {
      const model = new SelectListModel({
        sections: [
          { id: "letters", items: [item("b", "Beta"), item("a", "Alpha")] },
          { id: "numbers", items: [item("two", "Two"), item("one", "One")] },
        ],
        search: { sort: (left, right) => left.label.localeCompare(right.label) },
      });

      assert.deepEqual(
        model.getFilteredItems().map(({ id }) => id),
        ["a", "b", "one", "two"],
      );
      assert.deepEqual(
        model._getFilteredRecords().map(({ sectionId }) => sectionId),
        ["letters", "letters", "numbers", "numbers"],
      );
    });

    it("flattens sections into one ranked result set while querying", () => {
      const model = new SelectListModel({
        sections: [
          { id: "first", items: [item("z", "Zulu"), item("a", "Alpha")] },
          { id: "second", items: [item("m", "Mike"), item("b", "Bravo")] },
        ],
        query: "a",
        search: {
          getFilterText: (value) => value.label,
          sort: (left, right) => left.label.localeCompare(right.label),
        },
      });

      assert.deepEqual(
        model.getFilteredItems().map(({ id }) => id),
        ["a", "b"],
      );
      assert.deepEqual(
        model._getFilteredRecords().map(({ sectionId }) => sectionId),
        [null, null],
      );
      assert.deepEqual(
        model._getFilteredRecords().map(({ sourceSectionId }) => sourceSectionId),
        ["first", "second"],
      );
    });

    it("rejects malformed and duplicate sections", () => {
      assert.throws(
        () => new SelectListModel({ sections: [{ items: [] }] }),
        (error) => error instanceof Error && /Section 0 ID/.test(error.message),
      );
      assert.throws(
        () =>
          new SelectListModel({
            sections: [
              { id: "same", items: [] },
              { id: "same", items: [] },
            ],
          }),
        (error) => error instanceof Error && /Duplicate section ID: same/.test(error.message),
      );
      assert.throws(
        () => new SelectListModel({ sections: [{ id: "broken", items: null }] }),
        (error) => error instanceof Error && /items must be an array/.test(error.message),
      );
    });

    it("hoists known recent IDs only while the query is empty", () => {
      const model = new SelectListModel({
        items: [item("a", "Alpha"), item("b", "Beta"), item("g", "Gamma")],
        recentIds: ["g", "missing", "a", "g"],
        search: { getFilterText: (value) => value.label },
      });

      assert.deepEqual(model.getRecentIds(), ["g", "missing", "a"]);
      assert.deepEqual(
        model.getFilteredItems().map(({ id }) => id),
        ["g", "a", "b"],
      );
      assert.deepEqual(
        model._getFilteredRecords().map(({ recent }) => recent),
        [true, true, false],
      );

      model.update({ query: "a" });
      assert.deepEqual(
        model.getFilteredItems().map(({ id }) => id),
        ["a", "b", "g"],
      );
      assert.equal(
        model._getFilteredRecords().every(({ recent }) => !recent),
        true,
      );
    });

    it("preserves selection by ID when recents reorder the list", () => {
      const model = new SelectListModel({ items: ["alpha", "beta", "gamma"] });
      model.selectId("beta");

      model.update({ recentIds: ["gamma"] });

      assert.deepEqual(model.getFilteredItems(), ["gamma", "alpha", "beta"]);
      assert.equal(model.getSelectedId(), "beta");
      assert.equal(model.getSelectedIndex(), 2);
    });
  });

  describe("selection", () => {
    it("selects the first result initially and after a query change", () => {
      const model = new SelectListModel({ items: ["alpha", "beta", "gamma"] });
      model.selectId("gamma");

      model.update({ query: "a" });

      assert.equal(model.getSelectedItem(), "alpha");
      assert.equal(model.getSelectedIndex(), 0);
    });

    it("selects none initially and after query changes when empty selection is allowed", () => {
      const model = new SelectListModel({
        items: ["alpha", "beta"],
        allowEmptySelection: true,
      });
      assert.equal(model.getSelectedItem(), null);
      assert.equal(model.getSelectedId(), null);
      assert.equal(model.getSelectedIndex(), -1);

      model.selectId("beta");
      model.update({ query: "a" });
      assert.equal(model.getSelectedItem(), null);
    });

    it("falls back to first or none when a data update removes the selection", () => {
      const first = new SelectListModel({ items: ["alpha", "beta"] });
      first.selectId("beta");
      first.update({ items: ["gamma"] });
      assert.equal(first.getSelectedItem(), "gamma");

      const empty = new SelectListModel({
        items: ["alpha", "beta"],
        allowEmptySelection: true,
      });
      empty.selectId("beta");
      empty.update({ items: ["gamma"] });
      assert.equal(empty.getSelectedItem(), null);
    });

    it("prefers the surviving ID even when it moves to a different position", () => {
      const model = new SelectListModel({ items: ["alpha", "beta", "gamma"] });
      model.selectId("beta");

      model.update({
        items: ["beta", "alpha", "gamma"],
        initialSelection: { mode: "preserve-position" },
      });

      assert.equal(model.getSelectedId(), "beta");
      assert.equal(model.getSelectedIndex(), 0);
    });

    it("uses the previous filtered index when the selection is removed", () => {
      const model = new SelectListModel({
        items: ["hidden", "alpha", "beta", "gamma"],
        query: "a",
      });
      model.selectId("beta");
      const initialSelection = { mode: "preserve-position" };

      model.update({ items: ["hidden", "alpha", "gamma"], initialSelection });
      assert.equal(model.getSelectedId(), "gamma");

      model.update({ items: ["hidden", "alpha"], initialSelection });
      assert.equal(model.getSelectedId(), "alpha");

      model.update({ items: ["hidden"], initialSelection });
      assert.equal(model.getSelectedId(), null);
    });

    it("uses the ordinary empty-selection policy when there is no position to keep", () => {
      const model = new SelectListModel({ items: ["alpha"], allowEmptySelection: true });
      const initialSelection = { mode: "preserve-position" };

      model.update({ items: ["beta"], initialSelection });
      assert.equal(model.getSelectedId(), null);

      model.update({ items: ["gamma"], initialSelection, allowEmptySelection: false });
      assert.equal(model.getSelectedId(), "gamma");
    });

    it("supports strict index, ID, item, first, last, and none selection", () => {
      const model = new SelectListModel({ items: ["alpha", "beta", "gamma"] });

      assert.equal(model.selectIndex(1), "beta");
      assert.equal(model.selectLast(), "gamma");
      assert.equal(model.selectFirst(), "alpha");
      assert.equal(model.selectNone(), null);
      assert.equal(model.selectItem("beta"), "beta");
      assert.throws(() => model.selectIndex(-1), RangeError);
      assert.throws(() => model.selectIndex(3), RangeError);
      assert.throws(() => model.selectId("missing"), RangeError);
    });

    it("wraps navigation and passes through an allowed empty selection", () => {
      const wrapping = new SelectListModel({ items: ["alpha", "beta"] });
      assert.equal(wrapping.selectPrevious(), "beta");
      assert.equal(wrapping.selectNext(), "alpha");

      const withEmpty = new SelectListModel({
        items: ["alpha", "beta"],
        allowEmptySelection: true,
      });
      assert.equal(withEmpty.selectNext(), "alpha");
      assert.equal(withEmpty.selectPrevious(), null);
      assert.equal(withEmpty.selectPrevious(), "beta");
      assert.equal(withEmpty.selectNext(), null);
    });

    it("has no selection when filtering produces no results", () => {
      const model = new SelectListModel({ items: ["alpha"], query: "missing" });

      assert.equal(model.getSelectedItem(), null);
      assert.equal(model.getSelectedIndex(), -1);
      assert.equal(model.selectNext(), null);
      assert.equal(model.selectPrevious(), null);
    });
  });

  describe("pagination", () => {
    it("displays 99 items per page without appending a sentinel", () => {
      const items = Array.from({ length: 250 }, (_, index) => `item-${index}`);
      const model = new SelectListModel({ items });

      assert.equal(model.getFilteredItems().length, 250);
      assert.deepEqual(model.getDisplayedItems(), items.slice(0, 99));
      assert.equal(model.getDisplayedCount(), 99);
      assert.equal(model.hasMore(), true);

      assert.equal(model.showMore(), true);
      assert.deepEqual(model.getDisplayedItems(), items.slice(0, 198));
      assert.equal(model.showMore(), true);
      assert.deepEqual(model.getDisplayedItems(), items);
      assert.equal(model.hasMore(), false);
      assert.equal(model.showMore(), false);
    });

    it("keeps selection while revealing another page", () => {
      const items = Array.from({ length: 120 }, (_, index) => `item-${index}`);
      const model = new SelectListModel({ items });
      model.selectId("item-50");

      model.showMore();

      assert.equal(model.getSelectedId(), "item-50");
    });

    it("reveals the next page when navigation crosses the displayed boundary", () => {
      const items = Array.from({ length: 120 }, (_, index) => `item-${index}`);
      const model = new SelectListModel({ items });
      model.selectIndex(98);

      assert.equal(model.selectNext(), "item-99");
      assert.equal(model.getDisplayedCount(), 120);
      assert.equal(model.hasMore(), false);
    });

    it("expands enough pages to make an explicitly selected ID visible", () => {
      const items = Array.from({ length: 250 }, (_, index) => item(index, `Item ${index}`));
      const model = new SelectListModel({ items });

      model.selectId(210);

      assert.equal(model.getSelectedId(), 210);
      assert.equal(model.getDisplayedCount(), 250);
      assert.ok(model.getDisplayedItems().includes(items[210]));
    });

    it("keeps a preserved selection visible after a replacement data update", () => {
      const original = Array.from({ length: 150 }, (_, index) => item(index));
      const model = new SelectListModel({ items: original });
      model.selectId(120);

      const replacements = original.map(({ id }) => item(id, `Replacement ${id}`));
      model.update({ items: replacements });

      assert.equal(model.getSelectedId(), 120);
      assert.equal(model.getDisplayedCount(), 150);
      assert.equal(model.getSelectedItem(), replacements[120]);
    });

    it("resets pagination when the query changes", () => {
      const items = Array.from({ length: 220 }, (_, index) => `item-${index}`);
      const model = new SelectListModel({ items });
      model.showMore();
      assert.equal(model.getDisplayedCount(), 198);

      model.update({ query: "item" });

      assert.equal(model.getDisplayedCount(), 99);
      assert.equal(model.hasMore(), true);
    });

    it("supports an explicit positive page size", () => {
      const model = new SelectListModel({ items: [1, 2, 3, 4, 5], pageSize: 2 });
      assert.deepEqual(model.getDisplayedItems(), [1, 2]);
      model.showMore();
      assert.deepEqual(model.getDisplayedItems(), [1, 2, 3, 4]);

      assert.throws(
        () => model.update({ pageSize: 0 }),
        (error) => error instanceof RangeError && /positive integer/.test(error.message),
      );
      assert.equal(model.getPageSize(), 2);
    });
  });
});
