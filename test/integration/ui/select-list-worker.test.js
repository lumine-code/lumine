const { describe, it, afterEach } = require("node:test");
const assert = require("node:assert/strict");
const { beforeEach } = require("node:test");
describe("SelectList worker search", () => {
  let testMocks;
  beforeEach((t) => {
    testMocks = t.mock;
  });
  it("keeps required long-input highlights across the Chromium worker boundary", async () => {
    const Client = require("../../../src/tools/fuzzy-search-worker-client");
    const client = new Client({ ignoreDiacritics: false });
    try {
      await client.ready;
      await client.request("add", { offset: 0, values: ["a".repeat(43000)] });
      const result = await client.request("rank", {
        query: "-" + "a".repeat(100),
        options: { algorithm: "fuzzaldrin" },
        highlightCount: 1,
      });
      assert.deepEqual(Array.from(result.order), [0]);
      assert.deepEqual(
        result.highlights[0].indexes,
        Array.from({ length: 100 }, (_, i) => i),
      );
    } finally {
      client.close();
    }
  });

  it("uses corrected long-input scoring across worker requests", async () => {
    const Client = require("../../../src/tools/fuzzy-search-worker-client");
    const client = new Client({ ignoreDiacritics: false });
    try {
      await client.ready;
      await client.request("add", { offset: 0, values: ["A".repeat(20) + "b" + "a".repeat(500)] });
      const options = { algorithm: "command-t", smartCase: true };
      assert.deepEqual(
        Array.from(
          (await client.request("rank", { query: "A".repeat(20), options, highlightCount: 1 }))
            .order,
        ),
        [],
      );
      const result = await client.request("rank", {
        query: "A".repeat(20) + "b",
        options,
        highlightCount: 1,
      });
      assert.deepEqual(Array.from(result.order), [0]);
      assert.deepEqual(
        result.highlights[0].indexes,
        Array.from({ length: 21 }, (_, i) => i),
      );
    } finally {
      client.close();
    }
  });
  it("retires the Chromium worker and rejects all waiting requests on messageerror", async (t) => {
    const Client = require("../../../src/tools/fuzzy-search-worker-client");
    const client = new Client({ ignoreDiacritics: false });
    const { worker, url } = client;
    try {
      await client.ready;
      const terminate = t.mock.method(worker, "terminate");
      const revoke = t.mock.method(URL, "revokeObjectURL");
      const send = t.mock.method(worker, "postMessage");
      const controller = new AbortController();
      const requests = [
        client.request("add", { offset: 0, values: ["first"] }, { signal: controller.signal }),
        client.request("add", { offset: 1, values: ["second"] }),
      ];
      const rejected = requests.map((promise) =>
        assert.rejects(promise, { message: "Unable to decode the fuzzy search worker result" }),
      );
      worker.dispatchEvent(new MessageEvent("messageerror"));
      await Promise.all(rejected);

      controller.abort();
      worker.dispatchEvent(new MessageEvent("messageerror"));
      client.close();
      assert.equal(send.mock.callCount(), 2);
      assert.equal(terminate.mock.callCount(), 1);
      assert.deepEqual(globalThis.callArgs(revoke), [[url]]);
      assert.equal(client.closed, true);
      assert.equal(client.pending.size, 0);
    } finally {
      client.close();
    }
  });

  it("settles cancellation and retires other requests if sending the cancel message throws", async (t) => {
    const Client = require("../../../src/tools/fuzzy-search-worker-client");
    const client = new Client({ ignoreDiacritics: false });
    try {
      await client.ready;
      const controller = new AbortController();
      const cancellation = new Error("Cancelled ranking");
      const failure = new Error("Worker connection lost");
      const send = client.worker.postMessage.bind(client.worker);
      t.mock.method(client.worker, "postMessage", (message, transfer) => {
        if (message.type === "cancel") throw failure;
        return send(message, transfer);
      });
      const cancelled = client
        .request("add", { offset: 0, values: ["first"] }, { signal: controller.signal })
        .catch((error) => error);
      const other = client
        .request("add", { offset: 1, values: ["second"] })
        .catch((error) => error);

      controller.abort(cancellation);
      assert.equal(await cancelled, cancellation);
      assert.equal(await other, failure);
      assert.equal(client.closed, true);
      assert.equal(client.pending.size, 0);
    } finally {
      client.close();
    }
  });

  let list;
  let host;
  const values = Array.from({ length: 4097 }, (_, i) => `src/Żółć-${i % 17}/sample-${i}.js`);

  afterEach(async () => {
    if (host) await host.destroy();
    else await list?.destroy();
    host = list = null;
  });
  function options(search = {}) {
    return {
      items: values,
      search: {
        ignoreDiacritics: true,
        algorithm: "command-t",
        ...search,
      },
    };
  }

  function pauseNextMatch() {
    const started = Promise.withResolvers();
    const release = Promise.withResolvers();
    const match = list.matchInWorker;
    let paused = false;
    testMocks.method(list, "matchInWorker", async function (...args) {
      if (paused) return match.apply(this, args);
      paused = true;
      started.resolve();
      await release.promise;
      return { order: [] };
    });
    return { started: started.promise, release: release.resolve };
  }
  for (const worker of [true, false]) {
    it(`invalidates external filter text on explicit refresh with worker=${worker}`, async () => {
      let descriptions = false;
      const items = Object.freeze([Object.freeze({ id: "command", name: "Run" })]);
      list = lumine.workspace.buildSelectList({
        items,
        search: { worker, getFilterText: (item) => item.name + (descriptions ? " zzyzx" : "") },
      });
      await list.setQuery("zzyzx");
      assert.equal(list.getMatchCount(), 0);
      descriptions = true;
      await list.refresh();
      assert.deepEqual(list.getFilteredItems(), items);
      descriptions = false;
      await list.refresh();
      assert.equal(list.getMatchCount(), 0);
    });
  }
  it("uses a worker by default even for a small list without search options", async () => {
    list = lumine.workspace.buildSelectList({
      items: ["alpha", "beta"],
    });
    assert.equal(list.workerPreparation, null);
    const small = list.setQuery("a");
    assert.equal(list.isFiltering(), true);
    await small;
    assert.equal(list.getMatchCount(), 2);
    assert.equal(list.workerPreparation.next, 2);
    const preparation = list.workerPreparation;
    await list.setQuery("al");
    assert.deepEqual(list.getFilteredItems(), ["alpha"]);
    assert.equal(list.workerPreparation, preparation);
  });

  it("shares opted-in text while keeping the same query's scores and failures local", async () => {
    const items = Object.freeze([
      Object.freeze({ id: "alpha", text: "pattern alpha" }),
      Object.freeze({ id: "beta", text: "pattern beta" }),
    ]);
    const projection = (item) => item.text;
    let shouldFail = false;
    const search = (preferred) => ({
      sharedCandidateProjection: projection,
      getFilterText: () => "unrelated text",
      scoreModifier: (score, item) => {
        if (preferred === "alpha" && shouldFail) throw new Error("local score failed");
        return item.id === preferred ? 1000 : score;
      },
    });
    list = lumine.workspace.buildSelectList({ items, search: search("alpha") });
    const peer = lumine.workspace.buildSelectList({ items, search: search("beta") });
    const ordinary = lumine.workspace.buildSelectList({
      items,
      search: { getFilterText: projection },
    });
    try {
      await Promise.all([
        list.setQuery("pattern"),
        peer.setQuery("pattern"),
        ordinary.setQuery("pattern"),
      ]);
      const { client } = list.workerPreparation;
      assert.equal(peer.workerPreparation.client, client);
      assert.notEqual(ordinary.workerPreparation.client, client);
      assert.deepEqual(list.getFilteredItems(), items);
      assert.deepEqual(peer.getFilteredItems(), [items[1], items[0]]);
      assert.deepEqual(list.getMatchIndices(items[0]), [0, 1, 2, 3, 4, 5, 6]);
      assert.deepEqual(peer.getMatchIndices(items[1]), [0, 1, 2, 3, 4, 5, 6]);

      shouldFail = true;
      await Promise.all([
        assert.rejects(list.setQuery("patt"), { message: "local score failed" }),
        peer.setQuery("patt"),
      ]);
      assert.equal(client.closed, false);
      assert.deepEqual(peer.getFilteredItems(), [items[1], items[0]]);

      shouldFail = false;
      await list.setQuery("pat");
      assert.equal(list.workerPreparation.client, client);
      assert.deepEqual(list.getFilteredItems(), items);
    } finally {
      await Promise.all([peer.destroy(), ordinary.destroy()]);
    }
  });

  it("keeps a shared upload after one list retires and ends it after the last list closes", async (t) => {
    const items = Object.freeze(["path alpha", "path beta"]);
    const search = { sharedCandidateProjection: (item) => item, prepareOnIdle: true };
    const entered = Promise.withResolvers();
    const released = Promise.withResolvers();
    list = lumine.workspace.buildSelectList({ items, search });
    const peer = lumine.workspace.buildSelectList({ items, search });
    try {
      const { client, promise } = list.workerPreparation;
      assert.equal(peer.workerPreparation.client, client);
      const request = client.request.bind(client);
      t.mock.method(client, "request", async (type, ...args) => {
        const result = await request(type, ...args);
        if (type === "add") {
          entered.resolve();
          await released.promise;
        }
        return result;
      });
      const upload = assert.rejects(promise);
      await entered.promise;
      await list.destroy();
      assert.equal(client.closed, false);
      const ranking = assert.doesNotReject(peer.setQuery("beta"));
      await peer.destroy();
      assert.equal(client.closed, true);
      released.resolve();
      await Promise.all([upload, ranking]);

      list = lumine.workspace.buildSelectList({ items, search });
      await list.setQuery("beta");
      assert.deepEqual(list.getFilteredItems(), ["path beta"]);
      assert.notEqual(list.workerPreparation.client, client);
    } finally {
      released.resolve();
      await peer.destroy();
    }
  });

  it("shares prepared default-ID records while keeping caller cancellation and custom IDs local", async (t) => {
    const items = Object.freeze([
      Object.freeze({ id: "alpha", text: "path alpha" }),
      Object.freeze({ id: "beta", text: "path beta" }),
    ]);
    const search = { sharedCandidateProjection: (item) => item.text };
    const started = Promise.withResolvers();
    const release = Promise.withResolvers();
    const controller = new AbortController();
    list = lumine.workspace.buildSelectList({ search });
    const peer = lumine.workspace.buildSelectList({ search });
    const custom = lumine.workspace.buildSelectList({
      search,
      getItemId: (item) => `custom-${item.id}`,
    });
    const build = list.model.prepareItemRecords.bind(list.model);
    t.mock.method(list.model, "prepareItemRecords", async (...args) => {
      started.resolve();
      await release.promise;
      return build(...args);
    });
    const duplicateBuild = t.mock.method(peer.model, "prepareItemRecords");
    try {
      const abandoned = list
        .prepareItems(items, { signal: controller.signal })
        .catch((error) => error);
      const preparing = peer.prepareItems(items);
      await started.promise;
      controller.abort();
      const failure = await Promise.race([
        abandoned,
        new Promise((resolve) => setImmediate(resolve)),
      ]);
      assert.equal(failure?.name, "AbortError");
      release.resolve();
      await preparing;
      await peer.update({ items });

      await list.prepareItems(items);
      await custom.prepareItems(items);
      await Promise.all([list.update({ items }), custom.update({ items })]);
      assert.equal(duplicateBuild.mock.callCount(), 0);
      assert.equal(list.model._records, peer.model._records);
      assert.equal(Object.isFrozen(list.model._records), true);
      assert.notEqual(custom.model._records, list.model._records);
      assert.equal(custom.getItemId(items[0]), "custom-alpha");

      await Promise.all([list.setQuery("alpha"), peer.setQuery("beta")]);
      assert.deepEqual(list.getFilteredItems(), [items[0]]);
      assert.deepEqual(peer.getFilteredItems(), [items[1]]);
    } finally {
      release.resolve();
      await Promise.all([peer.destroy(), custom.destroy()]);
    }
  });
  it("lets a list explicitly disable the worker", async () => {
    list = lumine.workspace.buildSelectList({
      items: ["alpha", "beta"],
      search: { worker: false, prepareOnIdle: true },
    });
    const ordinary = list.setQuery("a");
    assert.equal(list.getMatchCount(), 2);
    assert.equal(list.queryWork, null);
    assert.equal(list.workerPreparation, null);
    await ordinary;
  });
  it("does not create a worker for an empty source", async () => {
    list = lumine.workspace.buildSelectList({ items: [], query: "a" });
    assert.equal(list.queryWork, null);
    assert.equal(list.workerPreparation, null);
    await list.update({ items: ["alpha"] });
    assert.deepEqual(list.getFilteredItems(), ["alpha"]);
    assert.equal(list.workerPreparation.next, 1);
  });
  it("keeps a custom sort and its context after worker ranking", async () => {
    const items = [
      { id: "a", text: "alpha" },
      { id: "b", text: "alpine" },
    ];
    const sort = (left, right, context) => {
      assert.equal(context.getItemId(left), left.id);
      assert.equal(context.getFilterText(right), right.text);
      return context.query ? right.id.localeCompare(left.id) : 0;
    };
    list = lumine.workspace.buildSelectList({
      items,
      search: { getFilterText: (item) => item.text, sort },
    });
    await list.setQuery("al");
    assert.equal(list.workerPreparation.next, 2);
    assert.deepEqual(list.getFilteredItems(), [items[1], items[0]]);
    assert.equal(list.getSelectedItem(), items[1]);
  });
  it("closes the worker when explicitly disabled and can enable it again", async () => {
    list = lumine.workspace.buildSelectList({ items: ["alpha", "beta"] });
    await list.setQuery("a");
    const client = list.workerPreparation.client;
    const expected = list.getFilteredItems();
    await list.update({ search: { worker: false } });
    assert.equal(client.closed, true);
    assert.equal(list.workerPreparation, null);
    assert.deepEqual(list.getFilteredItems(), expected);
    await list.update({ search: {} });
    assert.notEqual(list.workerPreparation.client, client);
    assert.deepEqual(list.getFilteredItems(), expected);
  });
  it("keeps filtered selection and pending ranking when another window updates recents", async () => {
    list = lumine.workspace.buildSelectList({ items: ["alpha", "alpine"] });
    await list.setQuery("al");
    await list.selectItem("alpine");
    const results = list.model._filteredRecords;
    const changed = list.setRecentItemIds(["alpha"]);
    assert.equal(list.isFiltering(), false);
    assert.equal(list.getSelectedItem(), "alpine");
    assert.equal(list.model._filteredRecords, results);
    await changed;
    const pending = list.setQuery("a");
    const work = list.queryWork;
    const recent = list.setRecentItemIds(["alpine"]);
    assert.equal(list.queryWork, work);
    await Promise.all([pending, recent]);
    assert.equal(list.getMatchCount(), 2);
  });
  for (const algorithm of ["command-t", "fuzzaldrin"]) {
    it(`keeps every adjusted result and visible highlight equivalent with ${algorithm}`, async () => {
      let factor = 1;
      const modifier = (score, item) => score * (item.includes("-42.") ? factor : 1);
      list = lumine.workspace.buildSelectList(options({ algorithm, scoreModifier: modifier }));
      const reference = lumine.tools.fuzzyMatcher.setCandidates(values, { ignoreDiacritics: true });
      for (const query of ["s", "sa", "sample42", "zolc", "s"]) {
        factor++;
        await list.refreshScores();
        await list.setQuery(query);
        const expected = reference.match(query, {
          algorithm,
          scoreModifier: (score, id) => modifier(score, values[id]),
        });
        assert.deepEqual(
          list.getFilteredItems(),
          expected.map((match) => match.value),
        );
        assert.equal(list.filterMatcher, null);
        assert.equal(list.workerPreparation.next, values.length);
        for (const match of expected.slice(0, 3))
          assert.deepEqual(
            list.getMatchIndices(match.value),
            reference.getMatchIndexes(match.id, query, { algorithm }),
          );
      }
    });
  }

  it("keeps a deep published list scrollable while the replacement query waits", async () => {
    list = lumine.workspace.buildSelectList(options());
    globalThis.attachToDOM(list.getElement());
    await list.selectItemById(values[3500]);
    const port = list.itemViewport;
    const pending = pauseNextMatch();
    const query = list.setQuery("sample");
    try {
      await pending.started;
      assert.equal(list.isFiltering(), true);
      port.scrollTop = 30000;
      port.dispatchEvent(new Event("scroll"));
      const center = port.scrollTop + port.clientHeight / 2;
      assert.equal(
        Array.from(port.querySelectorAll('[role="option"]')).some(
          (row) => row.offsetTop <= center && row.offsetTop + row.offsetHeight > center,
        ),
        true,
      );
      assert.ok(port.querySelectorAll("li").length < 160);
    } finally {
      pending.release();
      await query;
    }
    assert.equal(port.isConnected, false);
    assert.equal(list.getMatchCount(), 0);
  });

  it("retains the rendered rows and replaces only the action affordance while filtering", async (t) => {
    const workspace = lumine.workspace.getElement();
    globalThis.attachToDOM(workspace);
    host = lumine.workspace.addSelectList(options());
    list = host.getModel();
    await host.show();
    await list.setQuery("zolc");
    await list.update({ loadingMessage: "Reading source data" });
    const viewport = list.component.refs.items;
    const children = Array.from(viewport.children);
    const text = viewport.textContent;
    let release;
    const gate = new Promise((resolve) => {
      release = resolve;
    });
    const match = list.matchInWorker;
    t.mock.method(list, "matchInWorker", async function (...args) {
      await gate;
      return match.apply(this, args);
    });
    const pending = list.setQuery("sample42");
    assert.equal(list.shouldShowFilteringProgress(), false);
    await list.updateComponent();
    assert.equal(list.isFiltering(), true);
    assert.equal(list.component.refs.items, viewport);
    assert.equal(
      Array.from(viewport.children).every((child, index) => child === children[index]),
      true,
    );
    assert.equal(viewport.textContent, text);
    assert.equal(viewport.getAttribute("aria-busy"), "true");
    const button = list.component.refs.itemActionsIndicator;
    assert.equal(button.hidden, false);
    assert.equal(button.disabled, true);
    assert.equal(button.getAttribute("aria-busy"), "true");
    assert.ok(list.getElement().textContent.includes("Reading source data"));
    assert.equal(list.getSelectedItem(), null);
    await list.selectIndex(1);
    assert.equal(list.getSelectedItem(), null);
    const confirm = t.mock.fn();
    const actions = t.mock.fn();
    list.emitter.on("did-confirm-empty-selection", confirm);
    list.emitter.on("did-request-actions", actions);
    list.confirmSelection();
    list.requestActions();
    assert.equal(list.canConfirm(), false);
    assert.equal(list.hasAvailableActions(), false);
    assert.equal(confirm.mock.callCount(), 0);
    assert.equal(actions.mock.callCount(), 0);
    await new Promise((resolve) => setTimeout(resolve, 275));
    await list.updateComponent();
    assert.notEqual(button.querySelector(".loading-spinner-tiny"), null);
    assert.ok(button.querySelector(".loading-spinner-tiny").hasAttribute("data-loading-ready"));
    const continued = list.setQuery("sample42");
    assert.equal(list.shouldShowFilteringProgress(), true);
    release();
    await Promise.all([pending, continued]);
    assert.equal(list.isFiltering(), false);
    assert.equal(button.disabled, false);
    assert.equal(button.querySelector(".loading-spinner-tiny"), null);
    assert.ok(list.getElement().textContent.includes("Reading source data"));
    assert.ok(list.getMatchCount() > 0);
    assert.ok(list.getMatchCount() < values.length);
  });

  it("delays the filtering indicator for 250 ms and preserves it across superseded queries", async (t) => {
    list = lumine.workspace.buildSelectList(options());
    const componentUpdate = Promise.resolve();
    t.mock.method(list, "updateComponent", () => componentUpdate);
    const clock = t.mock.timers;
    clock.enable({ apis: ["setTimeout"] });
    const pending = [];
    try {
      pending.push(list.setQuery("sample"));
      clock.tick(125);
      pending.push(list.setQuery("sample4"));
      list.updateComponent.mock.resetCalls();
      clock.tick(124);
      assert.equal(list.shouldShowFilteringProgress(), false);
      assert.equal(list.updateComponent.mock.callCount(), 0);
      clock.tick(1);
      assert.equal(list.shouldShowFilteringProgress(), true);
      assert.equal(list.updateComponent.mock.callCount(), 1);
      pending.push(list.setQuery("sample42"));
      assert.equal(list.shouldShowFilteringProgress(), true);
      pending.push(list.setQuery(""));
      assert.equal(list.shouldShowFilteringProgress(), false);
      pending.push(list.setQuery("again"));
      clock.tick(100);
      pending.push(list.setQuery(""));
      list.updateComponent.mock.resetCalls();
      clock.tick(1000);
      assert.equal(list.shouldShowFilteringProgress(), false);
      assert.equal(list.updateComponent.mock.callCount(), 0);
    } finally {
      clock.reset();
      await Promise.all(pending);
    }
  });

  it("keeps a later query and package status when an earlier render fails", async (t) => {
    list = lumine.workspace.buildSelectList({ items: ["alpha", "beta"] });
    const started = Promise.withResolvers();
    const render = Promise.withResolvers();
    t.mock.method(list, "updateComponent", () => {
      if (list.getQuery() === "alpha" && !list.isFiltering()) {
        started.resolve();
        return render.promise;
      }
      return Promise.resolve();
    });
    const first = list.setQuery("alpha");
    await started.promise;
    await list.setQuery("beta");
    const prepared = list.workerPreparation;
    assert.ok(prepared);
    const status = { type: "info", message: "Ready" };
    await list.setStatus(status);
    const failure = new Error("Old render failed");
    render.reject(failure);
    await assert.rejects(first, failure);
    assert.deepEqual(list.getFilteredItems(), ["beta"]);
    assert.strictEqual(list.getStatus(), status);
    assert.strictEqual(list.workerPreparation, prepared);
  });

  it("discards superseded results, replaces the worker with its source and terminates it", async () => {
    list = lumine.workspace.buildSelectList(options());
    await list.setQuery("s");
    const client = list.workerPreparation.client;
    const old = list.setQuery("sample42");
    const current = list.setQuery("zolc");
    await Promise.all([old, current]);
    assert.equal(list.getQuery(), "zolc");
    assert.equal(list.getMatchCount(), values.length);
    const replacement = values.map((_, i) => `other-${i}`);
    await list.update({ items: replacement });
    assert.equal(client.closed, true);
    assert.equal(list.getMatchCount(), 0);
    await list.setQuery("other");
    const currentClient = list.workerPreparation.client;
    assert.equal(list.getMatchCount(), values.length);
    const pending = list.setQuery("oth");
    await list.destroy();
    await pending;
    assert.equal(currentClient.closed, true);
    assert.equal(currentClient.pending.size, 0);
  });

  it("reuses prepared candidate text while ranking and selecting reordered records", async (t) => {
    const items = [
      { id: "server", name: "Server", description: "Alpha service", weight: 1 },
      { id: "settings", name: "Server", description: "Alpha service", weight: 0.5 },
    ];
    list = lumine.workspace.buildSelectList({
      items,
      getItemId: (item) => item.id,
      search: {
        getFilterText: (item) => `${item.name} ${item.description}`,
        scoreModifier: (_score, item) => item.weight,
      },
    });
    await list.setQuery("alpha");
    await list.selectItemById("server");
    assert.deepEqual(list.getFilteredItems(), items);
    const { client } = list.workerPreparation;
    const requests = t.mock.method(client, "request");
    const replacement = [
      { ...items[1], weight: 0.25 },
      { ...items[0], weight: 2 },
    ];

    const refresh = list.setItems(replacement);
    assert.equal(list.workerPreparation.records, null);
    await refresh;

    assert.equal(list.workerPreparation.client, client);
    assert.deepEqual(
      globalThis.callArgs(requests).map(([type]) => type),
      ["scan", "rank"],
    );
    assert.deepEqual(list.getFilteredItems(), [replacement[1], replacement[0]]);
    assert.equal(list.getSelectedItem(), replacement[1]);
    assert.deepEqual(list.getMatchIndices(replacement[1]), [7, 8, 9, 10, 11]);

    await list.setItems([{ ...replacement[0], description: "Beta service" }, replacement[1]]);
    assert.equal(client.closed, true);
    assert.deepEqual(list.getFilteredItems(), [replacement[1]]);
  });

  it("lets a reentrant source replacement supersede candidate text comparison", async (t) => {
    const initial = { id: "initial", label: "Alpha original" };
    const final = { id: "final", label: "Alpha final" };
    let replaceOnRead = false;
    let redirected;
    list = lumine.workspace.buildSelectList({
      items: [initial],
      getItemId: (item) => item.id,
      search: {
        getFilterText(item) {
          if (replaceOnRead) {
            replaceOnRead = false;
            redirected = list.setItems([final]);
          }
          return item.label;
        },
      },
    });
    await list.setQuery("alpha");
    const { client } = list.workerPreparation;
    const requests = t.mock.method(client, "request");

    replaceOnRead = true;
    await list.setItems([{ ...initial }]);
    await redirected;

    assert.equal(requests.mock.callCount(), 0);
    assert.equal(client.closed, true);
    assert.deepEqual(list.getFilteredItems(), [final]);
    assert.deepEqual(list.getMatchIndices(final), [0, 1, 2, 3, 4]);
  });

  it("reuses multiple identical batches and replaces only the changed suffix", async (t) => {
    const items = values.slice(0, 2049).map((text, id) => ({ id, text, enabled: true }));
    list = lumine.workspace.buildSelectList({ ...options(), items, getItemId: (item) => item.id });
    await list.setQuery("zolc");
    await list.selectItemById(2048);
    const order = list.getFilteredItems().map(({ id }) => id);
    const indexes = list.getMatchIndices(items[2048]);
    const { client } = list.workerPreparation;
    const requests = t.mock.method(client, "request");
    const replacement = items.map((item) => ({ ...item, enabled: false }));

    await list.setItems(replacement);

    assert.equal(list.workerPreparation.client, client);
    assert.deepEqual(
      globalThis.callArgs(requests).map(([type]) => type),
      ["compare", "compare", "compare", "rank"],
    );
    assert.deepEqual(
      globalThis
        .callArgs(requests)
        .slice(0, 3)
        .map(([, data]) => [data.offset, data.values.length]),
      [
        [0, 1024],
        [1024, 1024],
        [2048, 1],
      ],
    );
    assert.deepEqual(
      list.getFilteredItems().map(({ id }) => id),
      order,
    );
    assert.equal(list.getSelectedItem(), replacement[2048]);
    assert.deepEqual(list.getMatchIndices(replacement[2048]), indexes);
    assert.ok(indexes.length > 0);

    requests.mock.resetCalls();
    const changed = [...replacement];
    changed[2048] = { ...changed[2048], text: "different" };
    await list.setItems(changed);

    assert.deepEqual(
      globalThis.callArgs(requests).map(([type]) => type),
      ["compare", "compare", "compare", "truncate", "add", "rank"],
    );
    assert.deepEqual(requests.mock.calls[3].arguments[1], { offset: 2048 });
    assert.deepEqual(requests.mock.calls[4].arguments[1], { offset: 2048, values: ["different"] });
    assert.equal(list.workerPreparation.client, client);
    assert.deepEqual(
      list.getFilteredItems().map(({ id }) => id),
      order.filter((id) => id !== 2048),
    );
  });

  it("retires the worker after a same-text replacement with oversized candidate text", async () => {
    const labels = [`alpha ${"x".repeat(64 * 1024)}`];
    list = lumine.workspace.buildSelectList({ items: labels });
    await list.setQuery("a");
    const { client } = list.workerPreparation;

    await list.setItems([...labels]);

    assert.equal(client.closed, true);
    assert.equal(list.getFilteredItems().length, labels.length);
  });

  for (const phase of ["add", "compare", "truncate"]) {
    it(`stops sending candidate batches when the query is superseded during ${phase}`, async (t) => {
      const Client = require("../../../src/tools/fuzzy-search-worker-client");
      list = lumine.workspace.buildSelectList(options({ prepareOnIdle: phase !== "add" }));
      if (phase !== "add") await list.setQuery("sample");
      const started = Promise.withResolvers();
      const release = Promise.withResolvers();
      const request = Client.prototype.request;
      const requests = t.mock.method(Client.prototype, "request", function (...args) {
        const result = request.apply(this, args);
        if (args[0] !== phase) return result;
        started.resolve();
        return result.then(async (value) => {
          await release.promise;
          return value;
        });
      });

      const replacement = [...values];
      if (phase === "truncate") replacement[replacement.length - 1] = "different";
      const pending = phase === "add" ? list.setQuery("sample") : list.setItems(replacement);
      await started.promise;
      const { client } = list.workerPreparation;
      const next = list.setQuery(phase === "truncate" ? "different" : "");
      release.resolve();
      await Promise.all([pending, next]);

      assert.equal(client.closed, true);
      assert.equal(client.pending.size, 0);
      assert.equal(globalThis.callArgs(requests).filter(([type]) => type === phase).length, 1);
      assert.deepEqual(list.getFilteredItems(), phase === "truncate" ? ["different"] : replacement);
    });
  }

  it("prepares idle data once and ignores a cancelled transport response", async (t) => {
    const extract = t.mock.fn((value) => value);
    list = lumine.workspace.buildSelectList(
      options({ prepareOnIdle: true, getFilterText: extract }),
    );
    const preparation = list.workerPreparation;
    assert.equal(list.isFiltering(), false);
    assert.equal(list.getMatchCount(), values.length);
    await preparation.promise;
    assert.equal(extract.mock.callCount(), values.length);
    const controller = new AbortController();
    const pending = preparation.client.request(
      "rank",
      {
        query: "s",
        options: { algorithm: "command-t" },
        highlightCount: 0,
      },
      { signal: controller.signal },
    );
    controller.abort();
    await assert.rejects(pending);
    assert.equal(preparation.client.pending.size, 0);
    await list.setQuery("sample42");
    assert.ok(list.getMatchCount() > 0);
    assert.equal(list.workerPreparation, preparation);
    assert.equal(extract.mock.callCount(), values.length);
  });

  it("keeps session opening with a query on the worker path", async (t) => {
    host = lumine.workspace.addSelectList(options());
    list = host.getModel();
    t.mock.method(list, "matchCandidates");
    await host.show({ query: "sample" });
    assert.equal(list.getMatchCount(), values.length);
    assert.equal(list.matchCandidates.mock.callCount(), 0);
  });

  it("replaces an unfinished idle preparation when the source changes", async () => {
    list = lumine.workspace.buildSelectList(options({ prepareOnIdle: true }));
    const previous = list.workerPreparation;
    const replacement = values.map((_, index) => `beta-${index}`);
    await list.setItems(replacement);
    assert.equal(previous.client.closed, true);
    await list.workerPreparation.promise;
    await list.setQuery("zolc");
    assert.deepEqual(list.getFilteredItems(), []);
    await list.setQuery("beta");
    assert.equal(list.getMatchCount(), replacement.length);
  });

  it("terminates idle preparation without extracting text after destruction", async (t) => {
    const extract = t.mock.fn((value) => value);
    list = lumine.workspace.buildSelectList(
      options({ prepareOnIdle: true, getFilterText: extract }),
    );
    const preparation = list.workerPreparation;
    await list.destroy();
    await assert.rejects(preparation.promise);
    assert.equal(extract.mock.callCount(), 0);
    assert.equal(preparation.client.closed, true);
    assert.equal(preparation.client.pending.size, 0);
  });

  it("retries a failed idle extraction when a query needs the data", async () => {
    let shouldFail = true;
    list = lumine.workspace.buildSelectList(
      options({
        prepareOnIdle: true,
        getFilterText(value) {
          if (shouldFail && value === values[1024]) throw new Error("extraction failed");
          return value;
        },
      }),
    );
    const preparation = list.workerPreparation;
    await assert.rejects(preparation.promise, { message: "extraction failed" });
    assert.equal(list.getQuery(), "");
    assert.equal(list.isFiltering(), false);
    shouldFail = false;
    await list.setQuery("sample");
    assert.equal(list.getMatchCount(), values.length);
    assert.notEqual(list.workerPreparation, preparation);
  });

  it("leaves idle work to custom matching callbacks and query sources", async (t) => {
    const extract = t.mock.fn((value) => value);
    for (const custom of [{ matcher: (rows) => rows }, { filter: (items) => items }]) {
      list = lumine.workspace.buildSelectList(
        options({ prepareOnIdle: true, getFilterText: extract, ...custom }),
      );
      await new Promise((resolve) => setImmediate(resolve));
      assert.equal(extract.mock.callCount(), 0);
      assert.equal(list.workerPreparation, null);
      await list.destroy();
    }
    list = lumine.workspace.buildSelectList({
      ...options({ prepareOnIdle: true, getFilterText: extract }),
      source: { mode: "query", load: () => values },
    });
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(extract.mock.callCount(), 0);
    assert.equal(list.workerPreparation, null);
  });

  it("flattens sectioned matches in a worker and restores sections when cleared", async () => {
    list = lumine.workspace.buildSelectList({
      sections: [
        { id: "first", items: ["alpha", "beta"] },
        { id: "second", items: ["alpine"] },
      ],
      query: "al",
    });
    await list.queryWork.promise;
    assert.deepEqual(list.getFilteredItems(), ["alpha", "alpine"]);
    assert.equal(list.workerPreparation.next, 3);
    assert.deepEqual(
      list.model._getDisplayedRecords().map((row) => row.sectionId),
      [null, null],
    );
    assert.deepEqual(
      list.model._getDisplayedRecords().map((row) => row.sourceSectionId),
      ["first", "second"],
    );
    await list.setQuery("");
    assert.deepEqual(
      list.model._getDisplayedRecords().map((row) => row.sectionId),
      ["first", "first", "second"],
    );
  });

  it("does not run a constructor query synchronously or show a premature empty result", async (t) => {
    const SelectList = require("../../../src/ui/lists/select-list/select-list");
    t.mock.method(SelectList.prototype, "matchCandidates");
    list = lumine.workspace.buildSelectList({
      ...options(),
      query: "sample",
      emptyMessage: "No matches found",
    });
    assert.equal(list.isFiltering(), true);
    assert.ok(!list.getElement().textContent.includes("No matches found"));
    await list.queryWork.promise;
    assert.equal(list.getMatchCount(), values.length);
    assert.equal(list.matchCandidates.mock.callCount(), 0);
  });

  it("retains selection across source refreshes and honors explicit selection policies", async () => {
    list = lumine.workspace.buildSelectList(options());
    await list.setQuery("sample");
    const chosen = list.getDisplayedItems()[5];
    await list.selectItem(chosen);
    await list.update({ items: values.slice() });
    assert.equal(list.getSelectedItem(), chosen);
    await list.update({ selection: { initial: { mode: "none" } } });
    assert.equal(list.getSelectedItem(), null);
    await list.update({ selection: { initial: { id: chosen } } });
    assert.equal(list.getSelectedItem(), chosen);
  });

  for (const worker of [true, false]) {
    it(`publishes the replacement row and its selection together with worker=${worker}`, async () => {
      const items = ["match-a", "match-b", "match-c"];
      list = lumine.workspace.buildSelectList({ items, search: { worker } });
      await list.setQuery("match");
      await list.selectItem("match-b");
      const selections = [];
      list.onDidChangeSelection(({ item, previousItem }) => {
        selections.push({ item, previousItem, results: list.getFilteredItems() });
      });

      await list.setItems(["match-a", "match-c"], { selection: { mode: "preserve-position" } });

      assert.deepEqual(selections, [
        { item: "match-c", previousItem: "match-b", results: ["match-a", "match-c"] },
      ]);
    });
  }

  it("retains the published position when the same query receives overlapping refreshes", async () => {
    list = lumine.workspace.buildSelectList({ items: ["match-a", "match-b", "match-c"] });
    await list.setQuery("match");
    await list.selectItem("match-b");
    const selections = [];
    list.onDidChangeSelection(({ item }) => selections.push(item));
    const { started, release } = pauseNextMatch();
    const options = { selection: { mode: "preserve-position" } };
    const older = list.setItems(["match-a", "match-x"], options);
    try {
      await started;
      assert.equal(list.canConfirm(), false);
      assert.deepEqual(selections, []);
      await list.setItems(["match-a", "match-c"], options);
      assert.equal(list.getSelectedItem(), "match-c");
    } finally {
      release();
      await older;
    }
    assert.deepEqual(list.getFilteredItems(), ["match-a", "match-c"]);
    assert.deepEqual(selections, ["match-c"]);
  });

  it("discards position preservation when the query changes and returns to the same text", async () => {
    list = lumine.workspace.buildSelectList({ items: ["match-a", "match-b", "match-c"] });
    await list.setQuery("match");
    await list.selectItem("match-b");

    const refresh = list.setItems(["match-a", "match-c"], {
      selection: { mode: "preserve-position" },
    });
    const changed = list.setQuery("different");
    await Promise.all([refresh, changed, list.setQuery("match")]);

    assert.equal(list.getSelectedItem(), "match-a");
  });

  it("keeps expanded pages and the latest scroll through overlapping passive refreshes", async () => {
    globalThis.attachToDOM(lumine.views.getView(lumine.workspace));
    const items = Array.from({ length: 140 }, (_, i) => `match-${100 + i}`);
    host = lumine.workspace.addSelectList({ items });
    list = host.getModel();
    await host.show();
    await list.setQuery("match");
    await list.showMore();
    await list.selectFirst();
    const scroller = list.getElement().querySelector("ol.list-group");
    scroller.style.cssText = "max-height:100px; overflow-y:auto";
    scroller.scrollTop = 200;
    const { started, release } = pauseNextMatch();
    const options = { selection: { mode: "preserve-position" }, preserveViewport: true };
    const pending = list.setItems(items.slice(1), options);
    try {
      await started;
      scroller.scrollTop = 490;
      const top = scroller.scrollTop;
      assert.ok(top > 200);
      await list.setItems(items.slice(2), options);
      assert.equal(list.getSelectedItem(), items[2]);
      assert.equal(list.getDisplayedItems().length, 138);
      assert.equal(list.getScrollTop(), top);
    } finally {
      release();
      await pending;
    }
    const refresh = list.refresh(options);
    await Promise.all([refresh, list.setQuery("mat")]);
    assert.equal(list.getDisplayedItems().length, 99);
    assert.equal(list.getScrollTop(), 0);
  });

  it("publishes a cleared selection when a query with no matches supersedes a refresh", async () => {
    list = lumine.workspace.buildSelectList({ items: ["match-a", "match-b", "match-c"] });
    await list.setQuery("match");
    await list.selectItem("match-b");
    const selections = [];
    list.onDidChangeSelection(({ item, previousItem }) => selections.push([previousItem, item]));
    const { started, release } = pauseNextMatch();
    const pending = list.setItems(["match-a", "match-c"], {
      selection: { mode: "preserve-position" },
    });
    try {
      await started;
      await list.setQuery("different");
      assert.equal(list.getMatchCount(), 0);
      assert.deepEqual(selections, [["match-b", null]]);
    } finally {
      release();
      await pending;
    }
    assert.deepEqual(selections, [["match-b", null]]);
  });

  it("keeps the selection notification when a query observer redirects a pending refresh", async () => {
    list = lumine.workspace.buildSelectList({ items: ["match-a", "match-b", "match-c"] });
    await list.setQuery("match");
    await list.selectItem("match-b");
    const selections = [];
    list.onDidChangeSelection(({ item, previousItem }) => selections.push([previousItem, item]));
    let redirected;
    list.onDidChangeQuery(({ query }) => {
      if (query === "intermediate") redirected = list.setQuery("different");
    });

    const pending = list.setItems(["match-a", "match-c"], {
      selection: { mode: "preserve-position" },
    });
    await list.setQuery("intermediate");
    await Promise.all([pending, redirected]);

    assert.equal(list.getQuery(), "different");
    assert.equal(list.getMatchCount(), 0);
    assert.deepEqual(selections, [["match-b", null]]);
  });

  for (const { items, selection, selected, changes } of [
    { items: ["match-b", "match-c"], selected: "match-b", changes: [] },
    { items: ["match-a", "match-c"], selected: "match-a", changes: [["match-b", "match-a"]] },
    {
      items: ["match-b", "match-c"],
      selection: { initial: { mode: "none" } },
      selected: null,
      changes: [["match-b", null]],
    },
  ]) {
    it(`publishes ${selected} after switching an unfinished refresh to synchronous search`, async () => {
      list = lumine.workspace.buildSelectList({ items: ["match-a", "match-b", "match-c"] });
      await list.setQuery("match");
      await list.selectItem("match-b");
      const selections = [];
      list.onDidChangeSelection(({ item, previousItem }) => selections.push([previousItem, item]));
      const { started, release } = pauseNextMatch();
      const pending = list.setItems(items, { selection: { mode: "preserve-position" } });
      try {
        await started;
        await list.update({ search: { worker: false }, ...(selection ? { selection } : {}) });
        assert.equal(list.getSelectedItem(), selected);
      } finally {
        release();
        await pending;
      }
      assert.deepEqual(selections, changes);
    });
  }

  it("preserves the position when the same source is reranked during a refresh", async () => {
    list = lumine.workspace.buildSelectList({ items: ["match-a", "match-b", "match-c"] });
    await list.setQuery("match");
    await list.selectItem("match-b");
    const selections = [];
    list.onDidChangeSelection(({ item }) => selections.push(item));
    const { started, release } = pauseNextMatch();
    const pending = list.setItems(["match-a", "match-c"], {
      selection: { mode: "preserve-position" },
    });
    try {
      await started;
      await list.refreshScores();
      assert.equal(list.getSelectedItem(), "match-c");
    } finally {
      release();
      await pending;
    }
    assert.deepEqual(selections, ["match-c"]);
  });

  it("publishes a cleared selection when the current position-preserving match fails", async (t) => {
    list = lumine.workspace.buildSelectList({ items: ["match-a", "match-b", "match-c"] });
    await list.setQuery("match");
    await list.selectItem("match-b");
    const selections = [];
    list.onDidChangeSelection(({ item, previousItem }) => selections.push([previousItem, item]));
    t.mock.method(list, "matchInWorker", async () => {
      throw new Error("ranking failed");
    });

    await assert.rejects(
      list.setItems(["match-a", "match-c"], { selection: { mode: "preserve-position" } }),
      { message: "ranking failed" },
    );

    assert.equal(list.getSelectedItem(), null);
    assert.deepEqual(selections, [["match-b", null]]);
  });

  it("retires an unfinished position update when the host reopens with the same query", async () => {
    host = lumine.workspace.addSelectList({ items: ["match-a", "match-b", "match-c"] });
    list = host.getModel();
    await host.show({ query: "match" });
    await list.selectItem("match-b");
    const { started, release } = pauseNextMatch();
    const older = list.setItems(["match-a", "match-c"], {
      selection: { mode: "preserve-position" },
    });
    try {
      await started;
      host.hide();
      await host.show({ query: "match" });
      assert.equal(list.getSelectedItem(), "match-a");
    } finally {
      release();
      await older;
    }
    assert.equal(list.getSelectedItem(), "match-a");
  });

  it("cancels local filtering when a query source takes ownership", async () => {
    list = lumine.workspace.buildSelectList(options());
    await list.setQuery("s");
    const client = list.workerPreparation.client;
    const pending = list.setQuery("sample");
    await list.setSource({ mode: "query", load: () => ["external result"] });
    await pending;
    assert.equal(list.model.getQuery(), "");
    assert.equal(client.closed, true);
    await list.reload();
    assert.deepEqual(list.getFilteredItems(), ["external result"]);
  });

  it("recovers after a main-thread modifier fails without publishing stale worker results", async () => {
    let shouldFail = true;
    list = lumine.workspace.buildSelectList(
      options({
        scoreModifier(score) {
          if (shouldFail) throw new Error("modifier failed");
          return score;
        },
      }),
    );
    await assert.rejects(list.setQuery("s"), { message: "modifier failed" });
    assert.equal(list.isFiltering(), false);
    assert.equal(list.workerPreparation, null);
    shouldFail = false;
    await list.setQuery("s");
    assert.equal(list.getMatchCount(), values.length);
  });
});
