const { it, describe } = require("node:test");
const assert = require("node:assert/strict");
const WorkerClient = require("../../../src/tools/fuzzy-search-worker-client");

describe("Large SelectList rankings", () => {
  const items = Object.freeze(
    Array.from({ length: 17003 }, (_, id) =>
      Object.freeze({
        id,
        text: `${id % 6 === 0 ? "é" : ""}src/${"x".repeat(id % 5)}file-${id % 37}.js`,
      }),
    ),
  );
  const text = (item) => item.text;

  for (const algorithm of ["command-t", "fuzzaldrin"]) {
    for (const modified of [false, true]) {
      it(`agrees with the complete ${algorithm} order and highlights (modified=${modified})`, async (t) => {
        const score = (value, id) =>
          [
            NaN,
            0,
            Infinity,
            -1,
            0.5,
            0.5 + Number.EPSILON,
            Number.MIN_VALUE,
            value / (1 + (id % 17)),
            value * 1e100,
          ][id % 9];
        const list = lumine.workspace.buildSelectList({
          items,
          search: {
            algorithm,
            ignoreDiacritics: true,
            getFilterText: text,
            scoreModifier: modified ? (value, item) => score(value, item.id) : undefined,
          },
        });
        t.after(() => list.destroy());
        const matcher = lumine.tools.fuzzyMatcher.setCandidates(items.map(text), {
          ignoreDiacritics: true,
        });
        for (const query of ["s", "file-1", "ef", "never-found", "s"]) {
          await list.setQuery(query);
          const expected = matcher.matchIds(query, {
            algorithm,
            scoreModifier: modified ? score : undefined,
          });
          assert.deepEqual(
            list.getFilteredItems().map((item) => item.id),
            expected,
          );
          for (const id of expected.slice(0, 5))
            assert.deepEqual(
              list.getMatchIndices(items[id]),
              matcher.getMatchIndexes(id, query, { algorithm }),
            );
        }
      });
    }
  }

  it("drops a superseded ranking and preserves the selected ID through a score refresh", async (t) => {
    let preferred = 41;
    const list = lumine.workspace.buildSelectList({
      items,
      search: {
        getFilterText: text,
        algorithm: "command-t",
        scoreModifier: (score, item) => (item.id === preferred ? 10 : score),
      },
    });
    t.after(() => list.destroy());
    await list.setQuery("s");
    assert.equal(list.getFilteredItems()[0].id, preferred);
    await list.selectItemById(preferred);
    const selected = list.getSelectedItem();
    preferred = 103;
    await list.refreshScores();
    assert.equal(list.getFilteredItems()[0].id, preferred);
    assert.equal(list.getSelectedItem(), selected);

    const { client } = list.workerPreparation;
    const request = client.request.bind(client);
    const started = Promise.withResolvers();
    const release = Promise.withResolvers();
    t.mock.method(client, "request", async (type, data, options) => {
      const result = await request(type, data, options);
      if (type === "rank" && data.query === "src") {
        started.resolve(data.dense);
        await release.promise;
      }
      return result;
    });
    const previous = list.setQuery("src");
    try {
      assert.equal(await started.promise, true);
      await list.setQuery("file-13");
    } finally {
      release.resolve();
      await previous;
    }
    assert.equal(list.getQuery(), "file-13");
    assert.equal(list.workerPreparation.rankings.has("src"), false);
    assert.equal(list.workerPreparation.rankings.has("file-13"), true);
    assert.ok(list.getFilteredItems().every((item) => item.id % 37 === 13));
  });

  it("passes a pending immutable upload to the published source without starting a second worker", async (t) => {
    const list = lumine.workspace.buildSelectList({
      search: { sharedCandidateProjection: text, prepareOnIdle: true },
    });
    t.after(() => list.destroy());
    const started = Promise.withResolvers();
    const release = Promise.withResolvers();
    const prepare = list.model.prepareItemRecords.bind(list.model);
    t.mock.method(list.model, "prepareItemRecords", async (...args) => {
      await release.promise;
      return prepare(...args);
    });
    const request = WorkerClient.prototype.request;
    t.mock.method(WorkerClient.prototype, "request", function (type, ...args) {
      if (type === "add") started.resolve(this);
      return request.call(this, type, ...args);
    });
    const ready = list.prepareItems(items);
    const client = await started.promise;
    assert.equal(list.getItemCount(), 0);
    release.resolve();
    await ready;
    await list.setItems(items);
    assert.equal(list.workerPreparation.client, client);
    await list.workerPreparation.promise;
    assert.equal(list.workerPreparation.next, items.length);
  });

  it("releases an abandoned preparation and leaves the published list intact", async (t) => {
    const list = lumine.workspace.buildSelectList({
      items: Object.freeze(items.slice(0, 4)),
      search: { sharedCandidateProjection: text, prepareOnIdle: true },
    });
    t.after(() => list.destroy());
    const published = list.workerPreparation.client;
    const controller = new AbortController();
    const request = t.mock.method(WorkerClient.prototype, "request");
    const ready = list.prepareItems(items, { signal: controller.signal });
    const pending = request.mock.calls[0].this;
    controller.abort();
    await assert.rejects(ready, { name: "AbortError" });
    assert.equal(pending.closed, true);
    assert.equal(published.closed, false);
    assert.equal(list.getItemCount(), 4);
  });
});
