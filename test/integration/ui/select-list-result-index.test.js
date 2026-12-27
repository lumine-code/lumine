const { describe, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const SelectListModel = require("../../../src/ui/lists/select-list/select-list-model");

describe("SelectList prepared result positions", () => {
  let list;

  afterEach(async () => {
    await list?.destroy();
    list = null;
  });

  function denseItems() {
    const ids = [false, true, 0, "0", "", 1n, Symbol("row"), NaN];
    return Array.from({ length: 4096 }, (_, index) => ({
      id: index < ids.length ? ids[index] : `row-${index}`,
      index,
      text: "match",
    }));
  }

  function assertPositions(model, items) {
    assert.deepEqual(model.getFilteredItems(), items);
    for (let index = 0; index < items.length; index++) {
      assert.equal(
        model._filteredIndexById.get(items[index].id),
        index,
        `position of source row ${items[index].index}`,
      );
    }
    assert.equal(model._filteredIndexById.has("absent"), false);
    for (const index of [0, 1, 2, 3, 4, 5, 6, 7, 2048, items.length - 1]) {
      model.selectId(items[index].id);
      assert.equal(model.getSelectedIndex(), index);
      assert.equal(model.getSelectedItem(), items[index]);
    }
  }

  it("publishes all dense mixed-ID positions atomically after real worker ranking", async (t) => {
    const items = denseItems();
    list = lumine.workspace.buildSelectList({
      items,
      search: { getFilterText: (item) => item.text },
    });
    const prepare = list.model._prepareResultIndex;
    let prepared;
    let publishedIndex;
    t.mock.method(list.model, "_prepareResultIndex", function (records) {
      prepared = prepare.call(this, records);
      publishedIndex = this._filteredIndexById;
      const add = prepared.add;
      prepared.add = (record, position) => {
        add(record, position);
        if (position === 0 || position === records.length - 1) {
          assert.equal(this._filteredIndexById, publishedIndex);
          assert.equal(this.getMatchCount(), 0);
        }
      };
      return prepared;
    });

    await list.setQuery("match");
    assert.equal(list.workerPreparation.next, items.length);
    assert.equal(prepared.count, items.length);
    assert.equal(list.model._filteredIndexById, prepared.index);
    assert.notEqual(list.model._filteredIndexById, publishedIndex);
    assertPositions(list.model, items);
  });

  it("indexes flattened section records by their original source positions", async () => {
    const items = denseItems();
    list = lumine.workspace.buildSelectList({
      sections: [
        { id: "first", items: items.slice(0, 2048) },
        { id: "second", items: items.slice(2048) },
      ],
      search: { getFilterText: (item) => item.text },
    });
    await list.setQuery("match");
    assert.equal(list.workerPreparation.next, items.length);
    assertPositions(list.model, items);
    for (const index of [0, 2047, 2048, 4095]) {
      const record = list.model._filteredRecords[index];
      assert.equal(record.sectionId, null);
      assert.equal(record.sourceSectionId, index < 2048 ? "first" : "second");
      assert.equal(record.sourceIndex, index);
      assert.notEqual(record, list.model._records[index]);
    }
    await list.setQuery("");
    assert.equal(list.model._filteredRecords[2048].sectionId, "second");
    assertPositions(list.model, items);
  });

  it("uses final custom-sort positions rather than worker rank positions", async () => {
    const items = denseItems();
    list = lumine.workspace.buildSelectList({
      items,
      search: {
        getFilterText: (item) => item.text,
        sort: (left, right, context) => (context.query ? right.index - left.index : 0),
      },
    });
    await list.setQuery("match");
    assert.equal(list.workerPreparation.next, items.length);
    assertPositions(list.model, items.slice().reverse());
  });

  it("cannot publish a partially built index after its query is superseded", async (t) => {
    const items = denseItems();
    list = lumine.workspace.buildSelectList({
      items,
      search: { getFilterText: (item) => item.text },
    });
    const prepare = list.model._prepareResultIndex;
    let abandoned;
    let replacement;
    let replacementIndex;
    t.mock.method(list.model, "_prepareResultIndex", function (records) {
      abandoned = prepare.call(this, records);
      const add = abandoned.add;
      abandoned.add = (record, position) => {
        add(record, position);
        if (position === 31) {
          assert.equal(abandoned.count, 32);
          assert.ok(abandoned.count < records.length);
          assert.notEqual(this._filteredIndexById, abandoned.index);
          // Supersede at an observed preparation boundary, independent of the
          // host's clock speed or whether this particular batch needs to yield.
          replacement = list.setQuery("");
          replacementIndex = this._filteredIndexById;
        }
      };
      return abandoned;
    });
    await list.setQuery("match");
    assert.notEqual(replacement, undefined);
    await replacement;
    assert.equal(list.isFiltering(), false);
    assert.equal(list.model.getQuery(), "");
    assert.equal(list.model._filteredIndexById, replacementIndex);
    assert.notEqual(list.model._filteredIndexById, abandoned.index);
    assertPositions(list.model, items);
  });

  for (const invalid of ["incomplete", "different source", "different ID table", "reordered"]) {
    it(`rebuilds positions when the prepared index is ${invalid}`, () => {
      const items = denseItems();
      const model = new SelectListModel({ items });
      const records = model._records.slice().reverse();
      const prepared = model._prepareResultIndex(records);
      const count = invalid === "incomplete" ? records.length - 1 : records.length;
      for (let index = 0; index < count; index++) prepared.add(records[index], index);
      if (invalid === "different source") prepared.sourceRecords = model._records.slice();
      if (invalid === "different ID table") prepared.recordById = new Map(model._recordById);
      const finalRecords = invalid === "reordered" ? records.slice().reverse() : records;

      model._applyUpdate({ query: "match" }, false, finalRecords, prepared);
      assert.notEqual(model._filteredIndexById, prepared.index);
      assertPositions(
        model,
        finalRecords.map((record) => record.item),
      );
    });
  }
});
