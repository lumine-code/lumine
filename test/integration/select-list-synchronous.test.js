const { describe, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
describe("SelectList synchronous search", () => {
  let list;

  afterEach(async () => {
    await list?.destroy();
    list = null;
  });

  it("prepares text only on demand even when idle preparation is requested", async (testContext) => {
    const values = Array.from({ length: 4097 }, (_, i) => `Żółć-${i}`);
    const extract = testContext.mock.fn((value) => value);
    list = lumine.workspace.buildSelectList({
      items: values,
      search: {
        worker: false,
        prepareOnIdle: true,
        ignoreDiacritics: true,
        getFilterText: extract,
      },
    });
    await new Promise((resolve) => setImmediate(resolve));
    assert.ok(!(extract.mock.callCount() > 0));
    assert.equal(list.filterMatcher, null);
    assert.equal(list.workerPreparation, null);
    const pending = list.setQuery("zolc");
    assert.equal(list.getMatchCount(), values.length);
    assert.equal(list.isFiltering(), false);
    assert.equal(list.workerPreparation, null);
    await pending;
    await list.setQuery("zolc42");
    assert.equal(extract.mock.callCount(), values.length);
    assert.deepEqual(list.getMatchIndices("Żółć-42"), [0, 1, 2, 3, 5, 6]);
  });

  for (const algorithm of ["command-t", "fuzzaldrin"]) {
    it(`reuses text but reevaluates scores and Unicode highlights with ${algorithm}`, async (testContext) => {
      const values = ["Straße", "ss", "Żółć/alpha.js", "Zolc/beta.js"];
      let factor = 1;
      const modifier = (score, item) => score * (item.includes("alpha") ? factor : 1);
      const extract = testContext.mock.fn((value) => value);
      list = lumine.workspace.buildSelectList({
        items: values,
        search: {
          worker: false,
          algorithm,
          ignoreDiacritics: true,
          getFilterText: extract,
          scoreModifier: modifier,
        },
      });
      const reference = lumine.tools.fuzzyMatcher.setCandidates(values, { ignoreDiacritics: true });
      for (const query of ["s", "ss", "zolc", "zolc"]) {
        factor++;
        await list.refreshScores();
        const pending = list.setQuery(query);
        const expected = reference.match(query, {
          algorithm,
          scoreModifier: (score, id) => modifier(score, values[id]),
        });
        assert.deepEqual(
          list.getFilteredItems(),
          expected.map((row) => row.value),
        );
        assert.equal(list.isFiltering(), false);
        await pending;
        for (const row of expected)
          assert.deepEqual(
            list.getMatchIndices(row.value),
            reference.getMatchIndexes(row.id, query, { algorithm }),
          );
      }
      assert.equal(extract.mock.callCount(), values.length);
      await list.setItems(["new alpha"]);
      await list.setQuery("alpha");
      assert.deepEqual(list.getFilteredItems(), ["new alpha"]);
    });
  }

  it("recovers prepared candidates after a rejected source transaction", async () => {
    let fail = false;
    list = lumine.workspace.buildSelectList({
      items: ["alpha", "beta"],
      search: {
        worker: false,
        scoreModifier(score) {
          if (fail) throw new Error("score failed");
          return score;
        },
      },
    });
    await list.setQuery("a");
    const original = list.getFilteredItems();
    fail = true;
    assert.throws(
      () => list.setItems(["alpine", "other"]),
      (error) => error instanceof Error && error.message === "score failed",
    );
    assert.deepEqual(list.getItems(), ["alpha", "beta"]);
    assert.deepEqual(list.getFilteredItems(), original);
    fail = false;
    // The next transaction reuses the rejected generation number with new records.
    await list.setItems(["alpine", "last"]);
    await list.setQuery("last");
    assert.deepEqual(list.getFilteredItems(), ["last"]);
    assert.deepEqual(list.getMatchIndices("last"), [0, 1, 2, 3]);
  });

  it("does not reuse a rejected source when its first record is unchanged", async () => {
    list = lumine.workspace.buildSelectList({
      items: ["alpha", "beta"],
      search: { worker: false },
    });
    await list.setQuery("a");
    assert.throws(
      () => list.update({ items: ["alpha", "gamma"], selection: { initial: { id: "missing" } } }),
      (error) => error instanceof Error && error.message === "No filtered item has ID missing",
    );
    assert.deepEqual(list.getItems(), ["alpha", "beta"]);
    await list.setItems(["alpha", "delta"]);
    await list.setQuery("g");
    assert.deepEqual(list.getFilteredItems(), []);
    await list.setQuery("delta");
    assert.deepEqual(list.getFilteredItems(), ["delta"]);
    assert.deepEqual(list.getMatchIndices("delta"), [0, 1, 2, 3, 4]);
  });

  it("does not reuse rejected search text when source records stay unchanged", async () => {
    const item = { id: "one" };
    list = lumine.workspace.buildSelectList({
      items: [item],
      search: { worker: false, getFilterText: () => "alpha" },
    });
    await list.setQuery("a");
    assert.throws(
      () =>
        list.update({
          search: { worker: false, getFilterText: () => "gamma" },
          selection: { initial: { id: "missing" } },
        }),
      (error) => error instanceof Error && error.message === "No filtered item has ID missing",
    );
    await list.update({ search: { worker: false, getFilterText: () => "delta" } });
    await list.setQuery("g");
    assert.deepEqual(list.getFilteredItems(), []);
    await list.setQuery("delta");
    assert.deepEqual(list.getFilteredItems(), [item]);
    assert.deepEqual(list.getMatchIndices(item), [0, 1, 2, 3, 4]);
  });
});
