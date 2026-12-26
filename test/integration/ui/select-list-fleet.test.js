const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
describe("SelectList updates from package event handlers", () => {
  let list;
  let host;
  let unhandled;
  const onRejection = (event) => unhandled.push(event.reason?.message);
  beforeEach(() => {
    unhandled = [];
    window.addEventListener("unhandledrejection", onRejection);
  });
  afterEach(async () => {
    window.removeEventListener("unhandledrejection", onRejection);
    if (host) await host.destroy();
    else await list?.destroy();
    host = list = null;
  });

  it("reports a detached worker update failure without an unhandled promise rejection", async () => {
    let fail = false;
    list = lumine.workspace.buildSelectList({
      items: ["alpha"],
      search: {
        scoreModifier(score) {
          if (fail) throw new Error("ranking unavailable");
          return score;
        },
      },
    });
    await list.setQuery("al");
    fail = true;
    // Package registry/configuration observers cannot await their subscribers.
    void list.setItems(["alpha", "alpine"]);
    await conditionPromise(() => list.getStatus()?.message === "ranking unavailable");
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.deepEqual(unhandled, []);
    assert.equal(list.isFiltering(), false);
    fail = false;
    await list.refresh();
    assert.equal(list.getMatchCount(), 2);
    assert.equal(list.getStatus(), null);
    fail = true;
    await assert.rejects(
      list.refresh(),
      (error) => error instanceof Error && error.message === "ranking unavailable",
    );
  });

  for (const input of ["api", "editor"]) {
    it(`does not confirm a previous query's result while a query source loads (${input})`, async () => {
      let publish, finish;
      host = lumine.workspace.addSelectList({
        source: {
          mode: "query",
          debounceMs: 0,
          load: ({ query, publish: next }) => {
            if (!query) return ["old result"];
            publish = next;
            return new Promise((resolve) => {
              finish = resolve;
            });
          },
        },
      });
      list = host.getModel();
      await host.show();
      assert.equal(list.getSelectedItem(), "old result");
      if (input === "api") await list.setQuery("new");
      else list.getQueryEditor().setText("new");
      assert.equal(list.isFiltering(), true);
      assert.equal(list.canConfirm(), false);
      await list.setRecentItemIds(["old result"]);
      await publish({ infoMessage: "Waiting for results" });
      assert.equal(list.isFiltering(), true);
      // Keep the query source alive until the progressive result is published.
      await publish(["new result"]);
      assert.deepEqual(list.getFilteredItems(), ["new result"]);
      assert.equal(list.isFiltering(), false);
      finish();
    });
  }

  for (const update of ["setSource", "update"]) {
    it(`owns failed filtering after replacing a query source through ${update}`, async () => {
      list = lumine.workspace.buildSelectList({
        items: ["alpha"],
        query: "al",
        source: { mode: "query", load: () => ["alpha"] },
        search: {
          scoreModifier() {
            throw new Error("replacement ranking failed");
          },
        },
      });
      const completion =
        update === "setSource" ? list.setSource(null) : list.update({ source: null });
      if (update === "update") {
        await assert.rejects(
          completion,
          (error) => error instanceof Error && error.message === "replacement ranking failed",
        );
      }
      await conditionPromise(() => list.getStatus()?.message === "replacement ranking failed");
      await new Promise((resolve) => setTimeout(resolve, 20));
      assert.deepEqual(unhandled, []);
      if (update === "setSource") {
        await assert.rejects(
          completion,
          (error) => error instanceof Error && error.message === "replacement ranking failed",
        );
      }
    });
  }

  it("blocks previous results when a different query source takes over at the same query", async () => {
    host = lumine.workspace.addSelectList({
      source: { mode: "query", load: () => ["first source"] },
    });
    list = host.getModel();
    await host.show();
    let finish;
    const switching = list.setSource({
      mode: "query",
      load: () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    });
    assert.equal(list.isFiltering(), true);
    assert.equal(list.canConfirm(), false);
    finish(["second source"]);
    await switching;
    assert.equal(list.isFiltering(), false);
    assert.equal(list.getSelectedItem(), "second source");
    await host.destroy();
    assert.equal(list.isFiltering(), false);
  });
});
