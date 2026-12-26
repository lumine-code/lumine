const { describe, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
describe("SelectList large sources", () => {
  let list;
  const values = Array.from({ length: 8193 }, (_, i) => `Żółć/sample-${i}.js`);
  function create(search = {}) {
    return lumine.workspace.buildSelectList({
      items: values,
      search: {
        ignoreDiacritics: true,
        algorithm: "command-t",
        ...search,
      },
    });
  }

  afterEach(async () => {
    await list?.destroy();
    list = null;
  });

  it("reuses preparation when new input arrives after extraction has started", async () => {
    let began;
    const started = new Promise((resolve) => {
      began = resolve;
    });
    let extractions = 0;
    list = create({
      getFilterText(value) {
        extractions++;
        began();
        return value;
      },
    });
    const old = list.setQuery("zolc");
    await started;
    const latest = list.setQuery("sample");
    await Promise.all([old, latest]);
    assert.equal(list.getMatchCount(), values.length);
    assert.equal(extractions, values.length);
    assert.equal(list.workerPreparation.next, values.length);
  });
  it("cancels when the query clears or the list is destroyed", async () => {
    list = create();
    const pending = list.setQuery("sample");
    await list.setQuery("");
    await pending;
    assert.equal(list.getMatchCount(), values.length);
    const later = list.setQuery("sample");
    await list.destroy();
    await later;
    assert.equal(list.queryWork, null);
  });
  it("keeps the current search alive when a replacement transaction is rejected", async () => {
    list = create();
    const pending = list.setQuery("sample");
    assert.throws(() => list.update({ items: ["duplicate", "duplicate"] }));
    await pending;
    assert.equal(list.getMatchCount(), values.length);
    assert.equal(list.getQuery(), "sample");
  });
  it("keeps custom matcher callbacks synchronous", async (testContext) => {
    const matcher = testContext.mock.fn((rows) => rows);
    list = create({ matcher });
    const pending = list.setQuery("sample");
    assert.ok(matcher.mock.callCount() > 0);
    assert.equal(list.getMatchCount(), values.length);
    await pending;
  });
  it("does not materialize complete item snapshots to count or move selection", async (testContext) => {
    list = create();
    testContext.mock.method(list.model, "getItems");
    testContext.mock.method(list.model, "getFilteredItems");
    assert.equal(list.getItemCount(), values.length);
    assert.equal(list.getMatchCount(), values.length);
    await list.selectIndex(1);
    assert.ok(!(list.model.getItems.mock.callCount() > 0));
    assert.ok(!(list.model.getFilteredItems.mock.callCount() > 0));
  });

  it("copies a published source only when an item observer needs a snapshot", async (t) => {
    list = create();
    const items = Object.freeze(values.slice());
    const read = t.mock.method(list.model, "getItems");
    await list.setItems(items);
    assert.equal(read.mock.callCount(), 0);
    const snapshots = [];
    const subscription = list.onDidChangeItems((event) => snapshots.push(event.items));
    await list.setItems(items);
    snapshots[0].pop();
    await list.setItems(items);
    assert.deepEqual(snapshots[1], items);
    subscription.dispose();
    await list.setItems(items);
    assert.equal(read.mock.callCount(), 2);
    assert.equal(list.getItemCount(), items.length);
  });

  it("captures action items lazily from the original source with frozen snapshot semantics", async (testContext) => {
    list = create();
    const context = list.getActionContext();
    Object.freeze(context);
    const records = list.model._records;
    // mock.method does not accept an array as its receiver.
    const map = testContext.mock.fn(records.map);
    records.map = map;
    testContext.after(() => {
      delete records.map;
    });
    const snapshot = list.dialogActions.snapshot(context);
    assert.equal(map.mock.callCount(), 0);
    await list.update({ items: ["replacement"] });
    const captured = snapshot.items;
    assert.deepEqual(captured, values);
    assert.equal(Object.isFrozen(captured), true);
    assert.equal(snapshot.items, captured);
    assert.equal(map.mock.callCount(), 1);

    const modified = list.getActionContext();
    modified.items.push("extra");
    assert.deepEqual(list.dialogActions.snapshot(modified).items, ["replacement", "extra"]);
    modified.items = ["override"];
    assert.deepEqual(list.dialogActions.snapshot(modified).items, ["override"]);
    assert.deepEqual(list.getItems(), ["replacement"]);
  });
});
