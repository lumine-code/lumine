const { describe, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
describe("SelectList score cache", () => {
  let list;

  afterEach(async () => {
    await list?.destroy();
  });

  for (const worker of [false, true]) {
    for (const algorithm of ["command-t", "fuzzaldrin"]) {
      it(`refreshes changed modifier state without rebuilding candidates (${worker}/${algorithm})`, async (testContext) => {
        let wanted = "alpha";
        const modifier = testContext.mock.fn((score, item) => (item === wanted ? score : 0));
        const text = testContext.mock.fn((item) => item);
        list = lumine.workspace.buildSelectList({
          items: Object.freeze(["alpha", "alpine"]),
          search: { worker, algorithm, getFilterText: text, scoreModifier: modifier },
        });
        await list.setQuery("al");
        assert.deepEqual(list.getFilteredItems(), ["alpha"]);
        const preparation = list.workerPreparation;
        const matcher = list.filterMatcher;
        if (worker) testContext.mock.method(preparation.client, "request");
        await list.setQuery("");
        await list.setQuery("al");
        assert.equal(modifier.mock.callCount(), 2);
        if (worker) assert.equal(preparation.client.request.mock.callCount(), 0);
        wanted = "alpine";
        await list.refreshScores();
        assert.deepEqual(list.getFilteredItems(), ["alpine"]);
        assert.equal(modifier.mock.callCount(), 4);
        assert.equal(text.mock.callCount(), 2);
        assert.equal(list.workerPreparation, preparation);
        assert.equal(list.filterMatcher, matcher);
        await list.setQuery("al");
        assert.equal(modifier.mock.callCount(), 4);
        await list.setItems(["alpha", "alpine", "all"]);
        assert.equal(modifier.mock.callCount(), 7);
        const replacement = testContext.mock.fn((score, item) => (item === "all" ? score : 0));
        await list.update({ search: { worker, algorithm, scoreModifier: replacement } });
        assert.deepEqual(list.getFilteredItems(), ["all"]);
        assert.equal(replacement.mock.callCount(), 3);
      });
    }

    it(`refresh invalidates both scores and extracted text with worker=${worker}`, async () => {
      let wanted = "alpha";
      const modifier = (score, item) => (item === wanted ? score : 0);
      list = lumine.workspace.buildSelectList({
        items: Object.freeze(["alpha", "alpine"]),
        search: { worker, scoreModifier: modifier },
      });
      await list.setQuery("al");
      wanted = "alpine";
      await list.refresh();
      assert.deepEqual(list.getFilteredItems(), ["alpine"]);
    });
  }

  it("does not publish or cache results cancelled during score invalidation", async () => {
    let wanted = "alpha",
      invalidation;
    let invalidate = true;
    list = lumine.workspace.buildSelectList({
      items: ["alpha", "alpine"],
      search: {
        scoreModifier: (score, item) => {
          if (invalidate) {
            invalidate = false;
            wanted = "alpine";
            invalidation = list.refreshScores();
          }
          return item === wanted ? score : 0;
        },
      },
    });
    await list.setQuery("al");
    await invalidation;
    assert.deepEqual(list.getFilteredItems(), ["alpine"]);
    await list.setQuery("al");
    assert.deepEqual(list.getFilteredItems(), ["alpine"]);
  });

  it("owns cached highlights and bounds retained worker rankings", async () => {
    const values = Array.from({ length: 120 }, (_, i) => `alpha-${i}`);
    list = lumine.workspace.buildSelectList({
      items: values,
      search: { scoreModifier: (score) => score },
    });
    await list.setQuery("al");
    list.getMatchIndices(values[0]).push(999);
    await list.setQuery("al");
    assert.ok(!list.getMatchIndices(values[0]).includes(999));
    for (const query of ["a", "alp", "alph", "alpha", "0", "1", "2", "3", "4", "5"])
      await list.setQuery(query);
    assert.ok(list.workerPreparation.rankings.size <= 8);
    assert.ok(list.workerPreparation.rankingBytes <= 8 * 1024 * 1024);
    await list.setQuery("al");
    assert.equal(list.getMatchCount(), values.length);
  });

  it("keeps a revisited prefix for one extra turn and eventually releases it", async (t) => {
    const items = Array.from({ length: 128 }, (_, i) => `alpha-${i}`);
    list = lumine.workspace.buildSelectList({ items, search: { scoreModifier: (score) => score } });
    for (const q of ["a", "al", "a", "alp", "alph", "alpha", "1", "2", "3", "4", "5"])
      await list.setQuery(q);
    const preparation = list.workerPreparation;
    const request = t.mock.method(preparation.client, "request");
    await list.setQuery("a");
    assert.equal(request.mock.callCount(), 0);
    assert.equal(list.getMatchCount(), items.length);
    for (let i = 10; i < 30; i++) await list.setQuery(String(i));
    assert.equal(preparation.rankings.has("a"), false);
    assert.equal(preparation.rankings.size, 8);
    assert.equal(
      preparation.rankingBytes,
      Array.from(preparation.rankings.values()).reduce((sum, entry) => sum + entry.bytes, 0),
    );
  });
});
