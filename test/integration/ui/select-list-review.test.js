const { describe, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
describe("SelectList query recovery and reentrant observers", () => {
  let list;

  afterEach(async () => {
    await list?.destroy();
  });

  it("blocks confirmation and action requests inside a worker query notification", async () => {
    list = lumine.workspace.buildSelectList({ items: ["old", "new"] });
    globalThis.attachToDOM(list.getElement());
    const target = list.getQueryEditor().getElement();
    const events = [];
    let earlyConfirm;
    list.onDidConfirmSelection(({ item }) => events.push(item));
    list.onDidConfirmEmptySelection(() => events.push("empty"));
    list.onDidRequestActions(() => events.push("actions"));
    list.onDidChangeQuery(() => {
      events.push([list.isFiltering(), list.canConfirm(), list.shouldShowFilteringProgress()]);
      earlyConfirm = lumine.commands.dispatch(target, "core:confirm");
      list.confirm();
      list.requestActions();
    });
    await list.setQuery("new");
    await earlyConfirm;
    await lumine.commands.dispatch(target, "core:confirm");
    assert.deepEqual(events, [[true, false, false], "new"]);
  });

  for (const worker of [false, true]) {
    it(`honors an editor rewrite inside a query observer with worker=${worker}`, async () => {
      list = lumine.workspace.buildSelectList({
        items: ["first", "second", "third"],
        search: { worker },
      });
      const confirmed = [];
      list.onDidConfirmSelection(({ item }) => confirmed.push(item));
      list.onDidChangeQuery(({ query }) => {
        if (query === "second") list.getQueryEditor().setText("third");
      });
      await list.setQuery("second");
      assert.equal(list.getQuery(), "third");
      assert.deepEqual(list.getFilteredItems(), ["third"]);
      list.confirm();
      assert.deepEqual(confirmed, ["third"]);
    });
  }

  it("ranks the retained draft when the query length limit is raised", async () => {
    list = lumine.workspace.buildSelectList({ items: ["old", "new"], maxQueryLength: 2 });
    await list.setQuery("new");
    assert.equal(list.canConfirm(), false);
    await list.update({ maxQueryLength: 3 });
    assert.equal(list.getQuery(), "new");
    assert.equal(list.isFiltering(), false);
    assert.equal(list.getSelectedItem(), "new");
    const change = list.update({ maxQueryLength: 10 });
    assert.equal(list.isFiltering(), false);
    assert.equal(list.getSelectedItem(), "new");
    await change;
  });

  it("blocks confirmation of an old row while replacing the provider and query", async () => {
    list = lumine.workspace.buildSelectList({ items: ["old"] });
    const confirmed = [];
    list.onDidConfirmSelection(({ item }) => confirmed.push(item));
    list.onDidChangeQuery(() => list.confirm());
    await list.update({ query: "next", source: { mode: "query", load: () => ["new"] } });
    assert.equal(list.canConfirm(), false);
    await list.reload();
    list.confirm();
    assert.deepEqual(confirmed, ["new"]);
  });

  it("keeps core matcher scoring independent of old caller option objects", () => {
    const values = ["src/main.js", "main.js"];
    const { Matcher } = require("@lumine-code/fuzzy-search");
    // Exercise both the installed library and the public wrapper, which already
    // copies options and therefore masks this regression in older library pins.
    for (const create of [
      () => new Matcher([0, 1], values),
      () => lumine.tools.fuzzyMatcher.setCandidates(values),
    ]) {
      const matcher = create();
      const options = { algorithm: "fuzzaldrin", usePathScoring: true };
      matcher.getMatchIndexes(0, "ma", options);
      options.usePathScoring = false;
      const requested = { algorithm: "fuzzaldrin", usePathScoring: true };
      assert.deepEqual(matcher.match("ma", requested), create().match("ma", requested));
    }
  });

  it("removes its filtering error after refreshing the same query", async () => {
    let fail = true;
    list = lumine.workspace.buildSelectList({
      items: ["alpha", "beta"],
      search: {
        scoreModifier(score) {
          if (fail) throw new Error("temporary ranking failure");
          return score;
        },
      },
    });
    await assert.rejects(
      list.setQuery("alpha"),
      (error) => error instanceof Error && error.message === "temporary ranking failure",
    );
    assert.equal(list.getStatus()?.type, "error");
    fail = false;
    await list.refresh();
    assert.deepEqual(list.getFilteredItems(), ["alpha"]);
    assert.equal(list.getStatus(), null);
  });

  it("clears a recovered filtering error when switching to synchronous search", async () => {
    let fail = true;
    const scoreModifier = (score) => {
      if (fail) throw new Error("temporary ranking failure");
      return score;
    };
    list = lumine.workspace.buildSelectList({ items: ["alpha"], search: { scoreModifier } });
    await assert.rejects(list.setQuery("alpha"));
    fail = false;
    await list.update({ search: { worker: false, scoreModifier } });
    assert.deepEqual(list.getFilteredItems(), ["alpha"]);
    assert.equal(list.getStatus(), null);
    assert.equal(list.workerPreparation, null);
  });

  it("preserves a package status replacing the matcher's error during recovery", async () => {
    let fail = true;
    list = lumine.workspace.buildSelectList({
      items: ["alpha"],
      search: {
        scoreModifier: (score) => {
          if (fail) throw new Error("temporary ranking failure");
          return score;
        },
      },
    });
    await assert.rejects(list.setQuery("alpha"));
    const status = { type: "warning", message: "The project is read-only", sticky: true };
    await list.setStatus(status);
    fail = false;
    await list.refresh();
    assert.deepEqual(list.getFilteredItems(), ["alpha"]);
    assert.equal(list.getStatus(), status);
  });

  it("clears a local filtering failure when a query source takes over", async () => {
    list = lumine.workspace.buildSelectList({
      items: ["alpha"],
      search: {
        scoreModifier: () => {
          throw new Error("ranking failed");
        },
      },
    });
    await assert.rejects(
      list.setQuery("alpha"),
      (error) => error instanceof Error && error.message === "ranking failed",
    );
    await list.setSource({ mode: "query", load: () => ["external result"] });
    assert.equal(list.model.getQuery(), "");
    assert.deepEqual(list.getFilteredItems(), ["alpha"]);
    assert.equal(list.getStatus(), null);
  });

  it("keeps a query chosen by a query-change observer instead of restarting the outer selection", async () => {
    list = lumine.workspace.buildSelectList({ items: ["alpha", "beta"] });
    let redirected = Promise.resolve();
    list.onDidChangeQuery(() => {
      if (list.getQuery() === "alpha") {
        redirected = list.setQuery("beta");
        void redirected.catch(() => {});
      }
    });
    await assert.doesNotReject(
      list.update({ query: "alpha", selection: { initial: { id: "alpha" } } }),
    );
    await assert.doesNotReject(redirected);
    assert.equal(list.getQuery(), "beta");
    assert.deepEqual(list.getFilteredItems(), ["beta"]);
    assert.equal(list.getSelectedItem(), "beta");
    assert.equal(list.getStatus(), null);
  });

  it("lets an item-change observer supersede the pending source selection", async () => {
    list = lumine.workspace.buildSelectList({ items: ["alpha", "beta"] });
    await list.setQuery("alpha");
    let redirected = Promise.resolve();
    list.onDidChangeSelection(({ reason }) => {
      if (reason === "items") {
        redirected = list.setQuery("beta");
        void redirected.catch(() => {});
      }
    });
    await assert.doesNotReject(
      list.update({
        items: ["alpha2", "beta2"],
        selection: { initial: { id: "alpha2" } },
      }),
    );
    await assert.doesNotReject(redirected);
    assert.deepEqual(list.getFilteredItems(), ["beta2"]);
    assert.equal(list.getSelectedItem(), "beta2");
    assert.equal(list.getStatus(), null);
  });

  it("keeps synchronous search and selection installed by an observer", async () => {
    list = lumine.workspace.buildSelectList({ items: ["alpha", "alpine"] });
    let redirected = Promise.resolve();
    list.onDidChangeQuery(() => {
      if (list.getQuery() === "al") {
        redirected = list.update({
          search: { worker: false },
          selection: { initial: { id: "alpine" } },
        });
      }
    });
    await list.update({ query: "al", selection: { initial: { id: "alpha" } } });
    await redirected;
    assert.equal(list.getSelectedItem(), "alpine");
    assert.equal(list.workerPreparation, null);
    assert.equal(list.isFiltering(), false);
  });

  it("does not restart a query cleared by an observer", async () => {
    list = lumine.workspace.buildSelectList({ items: ["alpha", "beta"] });
    let redirected = Promise.resolve();
    list.onDidChangeQuery(() => {
      if (list.getQuery() === "alpha") redirected = list.clearQuery();
    });
    await list.update({ query: "alpha", selection: { initial: { id: "alpha" } } });
    await redirected;
    assert.equal(list.getQuery(), "");
    assert.equal(list.model.getQuery(), "");
    assert.deepEqual(list.getFilteredItems(), ["alpha", "beta"]);
    assert.equal(list.isFiltering(), false);
  });
});
