"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");

const parseQuery = (query) => {
  const [text, destination] = query.split(":");
  return { text, data: { destination } };
};

async function picker(t) {
  globalThis.attachToDOM(lumine.workspace.getElement());
  const items = Object.freeze(Array.from({ length: 4096 }, (_, index) => "sample" + index));
  const host = lumine.workspace.addSelectList(
    { items, search: { parseQuery } },
    { crumb: "Files" },
  );
  t.after(() => host.destroy());
  await host.show();
  return host.getModel();
}

for (const mode of ["the query editor", "setQuery"]) {
  test(
    "retains the selection and scroll offset when editing a destination via " + mode,
    async (t) => {
      const list = await picker(t);
      await list.setQuery("sample");
      await list.selectItemById("sample3700");
      await globalThis.waitForFrames(() => list.getScrollTop() > 0, {
        description: "the selected row to scroll into view",
      });
      list.setScrollTop(240);
      await globalThis.waitForFrames(() => true);
      const viewport = list.getScrollTop();
      const rank = t.mock.method(list, "matchInWorker");
      const edits = [];
      list.onDidChangeQuery(({ query }) => edits.push(query));
      for (const suffix of [":", ":4", ":42", ":42x"]) {
        const query = "sample" + suffix;
        const completion =
          mode === "setQuery" ? list.setQuery(query) : list.getQueryEditor().setText(query);
        const selected = list.getSelectedItem();
        await completion;
        await list.queryWork?.promise;
        await globalThis.waitForFrames(() => true);
        const context = list.getActionContext("command");
        assert.equal(selected, "sample3700");
        assert.equal(context.item, "sample3700");
        assert.equal(context.parsedQuery.data.destination, suffix.slice(1));
        assert.equal(list.getScrollTop(), viewport);
      }
      assert.equal(rank.mock.callCount(), 0);
      assert.deepEqual(edits, ["sample:", "sample:4", "sample:42", "sample:42x"]);
      await list.setQuery("sample1234:42");
      assert.equal(rank.mock.callCount(), 1);
      assert.equal(list.getSelectedItem(), "sample1234");
    },
  );
}

test("keeps an in-flight ranking when only the destination changes", async (t) => {
  const list = await picker(t);
  const started = Promise.withResolvers();
  const reply = Promise.withResolvers();
  t.after(() => reply.resolve({ order: [42] }));
  const rank = t.mock.method(list, "matchInWorker", () => {
    started.resolve();
    return reply.promise;
  });
  const pending = list.setQuery("sample");
  await started.promise;
  const work = list.queryWork;
  list.getQueryEditor().setText("sample:12");
  const same = work === list.queryWork;
  reply.resolve({ order: [42] });
  await pending;
  await list.queryWork?.promise;
  assert.ok(same, "The destination change restarted an unfinished match");
  assert.equal(rank.mock.callCount(), 1);
  assert.equal(list.getSelectedItem(), "sample42");
  assert.equal(list.getActionContext("command").parsedQuery.data.destination, "12");
});

test("a query provider sees each destination", async (t) => {
  const list = await picker(t);
  const destinations = [];
  await list.setSource({
    mode: "query",
    debounceMs: 0,
    load({ parsedQuery }) {
      destinations.push(parsedQuery.data.destination);
      return ["now"];
    },
  });
  await list.setQuery("sample:1");
  await globalThis.conditionPromise(() => destinations.includes("1"), "first destination");
  await list.setQuery("sample:2");
  await globalThis.conditionPromise(() => destinations.includes("2"), "second destination");
  assert.deepEqual(destinations.slice(-2), ["1", "2"]);
});

test("resumes local matching after an oversized destination is shortened", async (t) => {
  const list = await picker(t);
  await list.update({ maxQueryLength: 10 });
  await list.setQuery("sample:1");
  await list.setQuery("sample:123456789");
  assert.equal(list.getQueryStatus().available, false);
  await list.setQuery("sample:2");
  assert.equal(list.getMatchCount(), 4096);
  assert.equal(list.getActionContext("command").parsedQuery.data.destination, "2");
});

test("retries a failed query even when only the destination changes", async (t) => {
  const list = await picker(t);
  const original = list.matchInWorker;
  const rank = t.mock.method(list, "matchInWorker", function (...args) {
    if (rank.mock.callCount() === 0) return Promise.reject(new Error("ranking failed"));
    return original.apply(this, args);
  });
  await assert.rejects(list.setQuery("sample:1"), { message: "ranking failed" });
  await list.setQuery("sample:2");
  assert.equal(rank.mock.callCount(), 2);
  assert.equal(list.getStatus(), null);
  assert.equal(list.getMatchCount(), 4096);
});
