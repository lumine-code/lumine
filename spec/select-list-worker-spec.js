describe("SelectList worker search", () => {
  it("keeps required long-input highlights across the Chromium worker boundary", async () => {
    const Client = require("../src/fuzzy-search-worker-client");
    const client = new Client({ ignoreDiacritics: false });
    try {
      await client.ready;
      await client.request("add", { offset: 0, values: ["a".repeat(43000)] });
      const result = await client.request("rank", {
        query: "-" + "a".repeat(100),
        options: { algorithm: "fuzzaldrin" },
        highlightCount: 1,
      });
      expect(Array.from(result.order)).toEqual([0]);
      expect(result.highlights[0].indexes).toEqual(Array.from({ length: 100 }, (_, i) => i));
    } finally {
      client.close();
    }
  });

  it("uses corrected long-input scoring across worker requests", async () => {
    const Client = require("../src/fuzzy-search-worker-client");
    const client = new Client({ ignoreDiacritics: false });
    try {
      await client.ready;
      await client.request("add", { offset: 0, values: ["A".repeat(20) + "b" + "a".repeat(500)] });
      const options = { algorithm: "command-t", smartCase: true };
      expect(
        Array.from(
          (await client.request("rank", { query: "A".repeat(20), options, highlightCount: 1 }))
            .order,
        ),
      ).toEqual([]);
      const result = await client.request("rank", {
        query: "A".repeat(20) + "b",
        options,
        highlightCount: 1,
      });
      expect(Array.from(result.order)).toEqual([0]);
      expect(result.highlights[0].indexes).toEqual(Array.from({ length: 21 }, (_, i) => i));
    } finally {
      client.close();
    }
  });
  it("retires the Chromium worker and rejects all waiting requests on messageerror", async () => {
    const Client = require("../src/fuzzy-search-worker-client");
    const client = new Client({ ignoreDiacritics: false });
    const { worker, url } = client;
    try {
      await client.ready;
      const terminate = spyOn(worker, "terminate").and.callThrough();
      const revoke = spyOn(URL, "revokeObjectURL").and.callThrough();
      const send = spyOn(worker, "postMessage").and.callThrough();
      const controller = new AbortController();
      const requests = [
        client.request("add", { offset: 0, values: ["first"] }, { signal: controller.signal }),
        client.request("add", { offset: 1, values: ["second"] }),
      ];
      const rejected = requests.map((promise) =>
        expectAsync(promise).toBeRejectedWithError(
          "Unable to decode the fuzzy search worker result",
        ),
      );
      worker.dispatchEvent(new MessageEvent("messageerror"));
      await Promise.all(rejected);

      controller.abort();
      worker.dispatchEvent(new MessageEvent("messageerror"));
      client.close();
      expect(send).toHaveBeenCalledTimes(2);
      expect(terminate).toHaveBeenCalledTimes(1);
      expect(revoke).toHaveBeenCalledOnceWith(url);
      expect(client.closed).toBe(true);
      expect(client.pending.size).toBe(0);
    } finally {
      client.close();
    }
  });

  it("settles cancellation and retires other requests if sending the cancel message throws", async () => {
    const Client = require("../src/fuzzy-search-worker-client");
    const client = new Client({ ignoreDiacritics: false });
    try {
      await client.ready;
      const controller = new AbortController();
      const cancellation = new Error("Cancelled ranking");
      const failure = new Error("Worker connection lost");
      const send = client.worker.postMessage.bind(client.worker);
      spyOn(client.worker, "postMessage").and.callFake((message, transfer) => {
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
      expect(await cancelled).toBe(cancellation);
      expect(await other).toBe(failure);
      expect(client.closed).toBe(true);
      expect(client.pending.size).toBe(0);
    } finally {
      client.close();
    }
  });

  let list;
  let host;
  const values = Array.from({ length: 4097 }, (_, i) => `src/Żółć-${i % 17}/sample-${i}.js`);
  beforeEach(() => jasmine.useRealClock());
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
    spyOn(list, "matchInWorker").and.callFake(async function (...args) {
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
      expect(list.getMatchCount()).toBe(0);
      descriptions = true;
      await list.refresh();
      expect(list.getFilteredItems()).toEqual(items);
      descriptions = false;
      await list.refresh();
      expect(list.getMatchCount()).toBe(0);
    });
  }
  it("uses a worker by default even for a small list without search options", async () => {
    list = lumine.workspace.buildSelectList({
      items: ["alpha", "beta"],
    });
    expect(list.workerPreparation).toBeNull();
    const small = list.setQuery("a");
    expect(list.isFiltering()).toBe(true);
    await small;
    expect(list.getMatchCount()).toBe(2);
    expect(list.workerPreparation.next).toBe(2);
    const preparation = list.workerPreparation;
    await list.setQuery("al");
    expect(list.getFilteredItems()).toEqual(["alpha"]);
    expect(list.workerPreparation).toBe(preparation);
  });

  it("shares opted-in text while keeping the same query's scores and failures local", async () => {
    const items = Object.freeze([
      Object.freeze({ id: "alpha", text: "pattern alpha" }),
      Object.freeze({ id: "beta", text: "pattern beta" }),
    ]);
    const projection = (item) => item.text;
    let fail = false;
    const search = (preferred) => ({
      sharedCandidateProjection: projection,
      getFilterText: () => "unrelated text",
      scoreModifier: (score, item) => {
        if (preferred === "alpha" && fail) throw new Error("local score failed");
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
      expect(peer.workerPreparation.client).toBe(client);
      expect(ordinary.workerPreparation.client).not.toBe(client);
      expect(list.getFilteredItems()).toEqual(items);
      expect(peer.getFilteredItems()).toEqual([items[1], items[0]]);
      expect(list.getMatchIndices(items[0])).toEqual([0, 1, 2, 3, 4, 5, 6]);
      expect(peer.getMatchIndices(items[1])).toEqual([0, 1, 2, 3, 4, 5, 6]);

      fail = true;
      await Promise.all([
        expectAsync(list.setQuery("patt")).toBeRejectedWithError("local score failed"),
        peer.setQuery("patt"),
      ]);
      expect(client.closed).toBe(false);
      expect(peer.getFilteredItems()).toEqual([items[1], items[0]]);

      fail = false;
      await list.setQuery("pat");
      expect(list.workerPreparation.client).toBe(client);
      expect(list.getFilteredItems()).toEqual(items);
    } finally {
      await Promise.all([peer.destroy(), ordinary.destroy()]);
    }
  });

  it("keeps a shared upload after one list retires and ends it after the last list closes", async () => {
    const items = Object.freeze(["path alpha", "path beta"]);
    const search = { sharedCandidateProjection: (item) => item, prepareOnIdle: true };
    const entered = Promise.withResolvers();
    const released = Promise.withResolvers();
    list = lumine.workspace.buildSelectList({ items, search });
    const peer = lumine.workspace.buildSelectList({ items, search });
    try {
      const { client, promise } = list.workerPreparation;
      expect(peer.workerPreparation.client).toBe(client);
      const request = client.request.bind(client);
      spyOn(client, "request").and.callFake(async (type, ...args) => {
        const result = await request(type, ...args);
        if (type === "add") {
          entered.resolve();
          await released.promise;
        }
        return result;
      });
      const upload = expectAsync(promise).toBeRejected();
      await entered.promise;
      await list.destroy();
      expect(client.closed).toBe(false);
      const ranking = expectAsync(peer.setQuery("beta")).toBeResolved();
      await peer.destroy();
      expect(client.closed).toBe(true);
      released.resolve();
      await Promise.all([upload, ranking]);

      list = lumine.workspace.buildSelectList({ items, search });
      await list.setQuery("beta");
      expect(list.getFilteredItems()).toEqual(["path beta"]);
      expect(list.workerPreparation.client).not.toBe(client);
    } finally {
      released.resolve();
      await peer.destroy();
    }
  });

  it("shares prepared default-ID records while keeping caller cancellation and custom IDs local", async () => {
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
    spyOn(list.model, "prepareItemRecords").and.callFake(async (...args) => {
      started.resolve();
      await release.promise;
      return build(...args);
    });
    const duplicateBuild = spyOn(peer.model, "prepareItemRecords").and.callThrough();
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
      expect(failure?.name).toBe("AbortError");
      release.resolve();
      await preparing;
      await peer.update({ items });

      await list.prepareItems(items);
      await custom.prepareItems(items);
      await Promise.all([list.update({ items }), custom.update({ items })]);
      expect(duplicateBuild).not.toHaveBeenCalled();
      expect(list.model._records).toBe(peer.model._records);
      expect(Object.isFrozen(list.model._records)).toBe(true);
      expect(custom.model._records).not.toBe(list.model._records);
      expect(custom.getItemId(items[0])).toBe("custom-alpha");

      await Promise.all([list.setQuery("alpha"), peer.setQuery("beta")]);
      expect(list.getFilteredItems()).toEqual([items[0]]);
      expect(peer.getFilteredItems()).toEqual([items[1]]);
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
    expect(list.getMatchCount()).toBe(2);
    expect(list.queryWork).toBeNull();
    expect(list.workerPreparation).toBeNull();
    await ordinary;
  });
  it("does not create a worker for an empty source", async () => {
    list = lumine.workspace.buildSelectList({ items: [], query: "a" });
    expect(list.queryWork).toBeNull();
    expect(list.workerPreparation).toBeNull();
    await list.update({ items: ["alpha"] });
    expect(list.getFilteredItems()).toEqual(["alpha"]);
    expect(list.workerPreparation.next).toBe(1);
  });
  it("keeps a custom sort and its context after worker ranking", async () => {
    const items = [
      { id: "a", text: "alpha" },
      { id: "b", text: "alpine" },
    ];
    const sort = (left, right, context) => {
      expect(context.getItemId(left)).toBe(left.id);
      expect(context.getFilterText(right)).toBe(right.text);
      return context.query ? right.id.localeCompare(left.id) : 0;
    };
    list = lumine.workspace.buildSelectList({
      items,
      search: { getFilterText: (item) => item.text, sort },
    });
    await list.setQuery("al");
    expect(list.workerPreparation.next).toBe(2);
    expect(list.getFilteredItems()).toEqual([items[1], items[0]]);
    expect(list.getSelectedItem()).toBe(items[1]);
  });
  it("closes the worker when explicitly disabled and can enable it again", async () => {
    list = lumine.workspace.buildSelectList({ items: ["alpha", "beta"] });
    await list.setQuery("a");
    const client = list.workerPreparation.client;
    const expected = list.getFilteredItems();
    await list.update({ search: { worker: false } });
    expect(client.closed).toBe(true);
    expect(list.workerPreparation).toBeNull();
    expect(list.getFilteredItems()).toEqual(expected);
    await list.update({ search: {} });
    expect(list.workerPreparation.client).not.toBe(client);
    expect(list.getFilteredItems()).toEqual(expected);
  });
  it("keeps filtered selection and pending ranking when another window updates recents", async () => {
    list = lumine.workspace.buildSelectList({ items: ["alpha", "alpine"] });
    await list.setQuery("al");
    await list.selectItem("alpine");
    const results = list.model._filteredRecords;
    const changed = list.setRecentItemIds(["alpha"]);
    expect(list.isFiltering()).toBe(false);
    expect(list.getSelectedItem()).toBe("alpine");
    expect(list.model._filteredRecords).toBe(results);
    await changed;
    const pending = list.setQuery("a");
    const work = list.queryWork;
    const recent = list.setRecentItemIds(["alpine"]);
    expect(list.queryWork).toBe(work);
    await Promise.all([pending, recent]);
    expect(list.getMatchCount()).toBe(2);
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
        expect(list.getFilteredItems()).toEqual(expected.map((match) => match.value));
        expect(list.filterMatcher).toBeNull();
        expect(list.workerPreparation.next).toBe(values.length);
        for (const match of expected.slice(0, 3))
          expect(list.getMatchIndices(match.value)).toEqual(
            reference.getMatchIndexes(match.id, query, { algorithm }),
          );
      }
    });
  }

  it("keeps a deep published list scrollable while the replacement query waits", async () => {
    list = lumine.workspace.buildSelectList(options());
    jasmine.attachToDOM(list.getElement());
    await list.selectItemById(values[3500]);
    const port = list.itemViewport;
    const pending = pauseNextMatch();
    const query = list.setQuery("sample");
    try {
      await pending.started;
      expect(list.isFiltering()).toBeTrue();
      port.scrollTop = 30000;
      port.dispatchEvent(new Event("scroll"));
      const center = port.scrollTop + port.clientHeight / 2;
      expect(
        Array.from(port.querySelectorAll('[role="option"]')).some(
          (row) => row.offsetTop <= center && row.offsetTop + row.offsetHeight > center,
        ),
      ).toBeTrue();
      expect(port.querySelectorAll("li").length).toBeLessThan(160);
    } finally {
      pending.release();
      await query;
    }
    expect(port.isConnected).toBeFalse();
    expect(list.getMatchCount()).toBe(0);
  });

  it("retains the rendered rows and replaces only the action affordance while filtering", async () => {
    const workspace = lumine.workspace.getElement();
    jasmine.attachToDOM(workspace);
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
    spyOn(list, "matchInWorker").and.callFake(async function (...args) {
      await gate;
      return match.apply(this, args);
    });
    const pending = list.setQuery("sample42");
    expect(list.shouldShowFilteringProgress()).toBe(false);
    await list.updateComponent();
    expect(list.isFiltering()).toBe(true);
    expect(list.component.refs.items).toBe(viewport);
    expect(Array.from(viewport.children).every((child, index) => child === children[index])).toBe(
      true,
    );
    expect(viewport.textContent).toBe(text);
    expect(viewport.getAttribute("aria-busy")).toBe("true");
    const button = list.component.refs.itemActionsIndicator;
    expect(button.hidden).toBe(false);
    expect(button.disabled).toBe(true);
    expect(button.getAttribute("aria-busy")).toBe("true");
    expect(list.getElement().textContent).toContain("Reading source data");
    expect(list.getSelectedItem()).toBeNull();
    await list.selectIndex(1);
    expect(list.getSelectedItem()).toBeNull();
    const confirm = jasmine.createSpy("confirm");
    const actions = jasmine.createSpy("actions");
    list.emitter.on("did-confirm-empty-selection", confirm);
    list.emitter.on("did-request-actions", actions);
    list.confirmSelection();
    list.requestActions();
    expect(list.canConfirm()).toBe(false);
    expect(list.hasAvailableActions()).toBe(false);
    expect(confirm).not.toHaveBeenCalled();
    expect(actions).not.toHaveBeenCalled();
    await new Promise((resolve) => setTimeout(resolve, 275));
    await list.updateComponent();
    expect(button.querySelector(".loading-spinner-tiny")).not.toBeNull();
    const continued = list.setQuery("sample42");
    expect(list.shouldShowFilteringProgress()).toBe(true);
    release();
    await Promise.all([pending, continued]);
    expect(list.isFiltering()).toBe(false);
    expect(button.disabled).toBe(false);
    expect(button.querySelector(".loading-spinner-tiny")).toBeNull();
    expect(list.getElement().textContent).toContain("Reading source data");
    expect(list.getMatchCount()).toBeGreaterThan(0);
    expect(list.getMatchCount()).toBeLessThan(values.length);
  });

  it("delays the filtering indicator for 250 ms and preserves it across superseded queries", () => {
    list = lumine.workspace.buildSelectList(options());
    spyOn(list, "updateComponent").and.returnValue(Promise.resolve());
    const clock = require("sinon").useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const pending = () => ({ controller: new AbortController(), promise: Promise.resolve() });
    try {
      list.queryWork = pending();
      list.startFilteringProgress();
      clock.tick(249);
      expect(list.shouldShowFilteringProgress()).toBe(false);
      clock.tick(1);
      expect(list.shouldShowFilteringProgress()).toBe(true);
      list.cancelQueryWork(true);
      list.queryWork = pending();
      list.startFilteringProgress();
      expect(list.shouldShowFilteringProgress()).toBe(true);
      list.cancelQueryWork();
      expect(list.shouldShowFilteringProgress()).toBe(false);
      list.queryWork = pending();
      list.startFilteringProgress();
      clock.tick(100);
      list.cancelQueryWork();
      clock.tick(1000);
      expect(list.shouldShowFilteringProgress()).toBe(false);
      expect(list.updateComponent.calls.count()).toBe(1);
    } finally {
      clock.restore();
      list.cancelQueryWork();
    }
  });
  it("discards superseded results, replaces the worker with its source and terminates it", async () => {
    list = lumine.workspace.buildSelectList(options());
    await list.setQuery("s");
    const client = list.workerPreparation.client;
    const old = list.setQuery("sample42");
    const current = list.setQuery("zolc");
    await Promise.all([old, current]);
    expect(list.getQuery()).toBe("zolc");
    expect(list.getMatchCount()).toBe(values.length);
    const replacement = values.map((_, i) => `other-${i}`);
    await list.update({ items: replacement });
    expect(client.closed).toBe(true);
    expect(list.getMatchCount()).toBe(0);
    await list.setQuery("other");
    const currentClient = list.workerPreparation.client;
    expect(list.getMatchCount()).toBe(values.length);
    const pending = list.setQuery("oth");
    await list.destroy();
    await pending;
    expect(currentClient.closed).toBe(true);
    expect(currentClient.pending.size).toBe(0);
  });

  it("reuses prepared candidate text while ranking and selecting reordered records", async () => {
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
    expect(list.getFilteredItems()).toEqual(items);
    const { client } = list.workerPreparation;
    const requests = spyOn(client, "request").and.callThrough();
    const replacement = [
      { ...items[1], weight: 0.25 },
      { ...items[0], weight: 2 },
    ];

    const refresh = list.setItems(replacement);
    expect(list.workerPreparation.records).toBeNull();
    await refresh;

    expect(list.workerPreparation.client).toBe(client);
    expect(requests.calls.allArgs().map(([type]) => type)).toEqual(["scan", "rank"]);
    expect(list.getFilteredItems()).toEqual([replacement[1], replacement[0]]);
    expect(list.getSelectedItem()).toBe(replacement[1]);
    expect(list.getMatchIndices(replacement[1])).toEqual([7, 8, 9, 10, 11]);

    await list.setItems([{ ...replacement[0], description: "Beta service" }, replacement[1]]);
    expect(client.closed).toBe(true);
    expect(list.getFilteredItems()).toEqual([replacement[1]]);
  });

  it("lets a reentrant source replacement supersede candidate text comparison", async () => {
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
    const requests = spyOn(client, "request").and.callThrough();

    replaceOnRead = true;
    await list.setItems([{ ...initial }]);
    await redirected;

    expect(requests).not.toHaveBeenCalled();
    expect(client.closed).toBe(true);
    expect(list.getFilteredItems()).toEqual([final]);
    expect(list.getMatchIndices(final)).toEqual([0, 1, 2, 3, 4]);
  });

  it("reuses multiple identical batches and replaces only the changed suffix", async () => {
    const items = values.slice(0, 2049).map((text, id) => ({ id, text, enabled: true }));
    list = lumine.workspace.buildSelectList({ ...options(), items, getItemId: (item) => item.id });
    await list.setQuery("zolc");
    await list.selectItemById(2048);
    const order = list.getFilteredItems().map(({ id }) => id);
    const indexes = list.getMatchIndices(items[2048]);
    const { client } = list.workerPreparation;
    const requests = spyOn(client, "request").and.callThrough();
    const replacement = items.map((item) => ({ ...item, enabled: false }));

    await list.setItems(replacement);

    expect(list.workerPreparation.client).toBe(client);
    expect(requests.calls.allArgs().map(([type]) => type)).toEqual([
      "compare",
      "compare",
      "compare",
      "rank",
    ]);
    expect(
      requests.calls
        .allArgs()
        .slice(0, 3)
        .map(([, data]) => [data.offset, data.values.length]),
    ).toEqual([
      [0, 1024],
      [1024, 1024],
      [2048, 1],
    ]);
    expect(list.getFilteredItems().map(({ id }) => id)).toEqual(order);
    expect(list.getSelectedItem()).toBe(replacement[2048]);
    expect(list.getMatchIndices(replacement[2048])).toEqual(indexes);
    expect(indexes.length).toBeGreaterThan(0);

    requests.calls.reset();
    const changed = [...replacement];
    changed[2048] = { ...changed[2048], text: "different" };
    await list.setItems(changed);

    expect(requests.calls.allArgs().map(([type]) => type)).toEqual([
      "compare",
      "compare",
      "compare",
      "truncate",
      "add",
      "rank",
    ]);
    expect(requests.calls.argsFor(3)[1]).toEqual({ offset: 2048 });
    expect(requests.calls.argsFor(4)[1]).toEqual({ offset: 2048, values: ["different"] });
    expect(list.workerPreparation.client).toBe(client);
    expect(list.getFilteredItems().map(({ id }) => id)).toEqual(order.filter((id) => id !== 2048));
  });

  it("retires the worker after a same-text replacement with oversized candidate text", async () => {
    const labels = [`alpha ${"x".repeat(64 * 1024)}`];
    list = lumine.workspace.buildSelectList({ items: labels });
    await list.setQuery("a");
    const { client } = list.workerPreparation;

    await list.setItems([...labels]);

    expect(client.closed).toBe(true);
    expect(list.getFilteredItems().length).toBe(labels.length);
  });

  for (const phase of ["add", "compare", "truncate"]) {
    it(`stops sending candidate batches when the query is superseded during ${phase}`, async () => {
      const Client = require("../src/fuzzy-search-worker-client");
      list = lumine.workspace.buildSelectList(options({ prepareOnIdle: phase !== "add" }));
      if (phase !== "add") await list.setQuery("sample");
      const started = Promise.withResolvers();
      const release = Promise.withResolvers();
      const request = Client.prototype.request;
      const requests = spyOn(Client.prototype, "request").and.callFake(function (...args) {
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

      expect(client.closed).toBe(true);
      expect(client.pending.size).toBe(0);
      expect(requests.calls.allArgs().filter(([type]) => type === phase).length).toBe(1);
      expect(list.getFilteredItems()).toEqual(phase === "truncate" ? ["different"] : replacement);
    });
  }

  it("prepares idle data once and ignores a cancelled transport response", async () => {
    const extract = jasmine.createSpy("extract").and.callFake((value) => value);
    list = lumine.workspace.buildSelectList(
      options({ prepareOnIdle: true, getFilterText: extract }),
    );
    const preparation = list.workerPreparation;
    expect(list.isFiltering()).toBe(false);
    expect(list.getMatchCount()).toBe(values.length);
    await preparation.promise;
    expect(extract.calls.count()).toBe(values.length);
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
    await expectAsync(pending).toBeRejected();
    expect(preparation.client.pending.size).toBe(0);
    await list.setQuery("sample42");
    expect(list.getMatchCount()).toBeGreaterThan(0);
    expect(list.workerPreparation).toBe(preparation);
    expect(extract.calls.count()).toBe(values.length);
  });

  it("keeps session opening with a query on the worker path", async () => {
    host = lumine.workspace.addSelectList(options());
    list = host.getModel();
    spyOn(list, "matchCandidates").and.callThrough();
    await host.show({ query: "sample" });
    expect(list.getMatchCount()).toBe(values.length);
    expect(list.matchCandidates).not.toHaveBeenCalled();
  });

  it("replaces an unfinished idle preparation when the source changes", async () => {
    list = lumine.workspace.buildSelectList(options({ prepareOnIdle: true }));
    const previous = list.workerPreparation;
    const replacement = values.map((_, index) => `beta-${index}`);
    await list.setItems(replacement);
    expect(previous.client.closed).toBe(true);
    await list.workerPreparation.promise;
    await list.setQuery("zolc");
    expect(list.getFilteredItems()).toEqual([]);
    await list.setQuery("beta");
    expect(list.getMatchCount()).toBe(replacement.length);
  });

  it("terminates idle preparation without extracting text after destruction", async () => {
    const extract = jasmine.createSpy("extract").and.callFake((value) => value);
    list = lumine.workspace.buildSelectList(
      options({ prepareOnIdle: true, getFilterText: extract }),
    );
    const preparation = list.workerPreparation;
    await list.destroy();
    await expectAsync(preparation.promise).toBeRejected();
    expect(extract).not.toHaveBeenCalled();
    expect(preparation.client.closed).toBe(true);
    expect(preparation.client.pending.size).toBe(0);
  });

  it("retries a failed idle extraction when a query needs the data", async () => {
    let fail = true;
    list = lumine.workspace.buildSelectList(
      options({
        prepareOnIdle: true,
        getFilterText(value) {
          if (fail && value === values[1024]) throw new Error("extraction failed");
          return value;
        },
      }),
    );
    const preparation = list.workerPreparation;
    await expectAsync(preparation.promise).toBeRejectedWithError("extraction failed");
    expect(list.getQuery()).toBe("");
    expect(list.isFiltering()).toBe(false);
    fail = false;
    await list.setQuery("sample");
    expect(list.getMatchCount()).toBe(values.length);
    expect(list.workerPreparation).not.toBe(preparation);
  });

  it("leaves idle work to custom matching callbacks and query sources", async () => {
    const extract = jasmine.createSpy("extract").and.callFake((value) => value);
    for (const custom of [{ matcher: (rows) => rows }, { filter: (items) => items }]) {
      list = lumine.workspace.buildSelectList(
        options({ prepareOnIdle: true, getFilterText: extract, ...custom }),
      );
      await new Promise((resolve) => setImmediate(resolve));
      expect(extract).not.toHaveBeenCalled();
      expect(list.workerPreparation).toBeNull();
      await list.destroy();
    }
    list = lumine.workspace.buildSelectList({
      ...options({ prepareOnIdle: true, getFilterText: extract }),
      source: { mode: "query", load: () => values },
    });
    await new Promise((resolve) => setImmediate(resolve));
    expect(extract).not.toHaveBeenCalled();
    expect(list.workerPreparation).toBeNull();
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
    expect(list.getFilteredItems()).toEqual(["alpha", "alpine"]);
    expect(list.workerPreparation.next).toBe(3);
    expect(list.model._getDisplayedRecords().map((row) => row.sectionId)).toEqual([null, null]);
    expect(list.model._getDisplayedRecords().map((row) => row.sourceSectionId)).toEqual([
      "first",
      "second",
    ]);
    await list.setQuery("");
    expect(list.model._getDisplayedRecords().map((row) => row.sectionId)).toEqual([
      "first",
      "first",
      "second",
    ]);
  });

  it("does not run a constructor query synchronously or show a premature empty result", async () => {
    const SelectList = require("../src/select-list");
    spyOn(SelectList.prototype, "matchCandidates").and.callThrough();
    list = lumine.workspace.buildSelectList({
      ...options(),
      query: "sample",
      emptyMessage: "No matches found",
    });
    expect(list.isFiltering()).toBe(true);
    expect(list.getElement().textContent).not.toContain("No matches found");
    await list.queryWork.promise;
    expect(list.getMatchCount()).toBe(values.length);
    expect(list.matchCandidates).not.toHaveBeenCalled();
  });

  it("retains selection across source refreshes and honors explicit selection policies", async () => {
    list = lumine.workspace.buildSelectList(options());
    await list.setQuery("sample");
    const chosen = list.getDisplayedItems()[5];
    await list.selectItem(chosen);
    await list.update({ items: values.slice() });
    expect(list.getSelectedItem()).toBe(chosen);
    await list.update({ selection: { initial: { mode: "none" } } });
    expect(list.getSelectedItem()).toBeNull();
    await list.update({ selection: { initial: { id: chosen } } });
    expect(list.getSelectedItem()).toBe(chosen);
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

      expect(selections).toEqual([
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
      expect(list.canConfirm()).toBe(false);
      expect(selections).toEqual([]);
      await list.setItems(["match-a", "match-c"], options);
      expect(list.getSelectedItem()).toBe("match-c");
    } finally {
      release();
      await older;
    }
    expect(list.getFilteredItems()).toEqual(["match-a", "match-c"]);
    expect(selections).toEqual(["match-c"]);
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

    expect(list.getSelectedItem()).toBe("match-a");
  });

  it("keeps expanded pages and the latest scroll through overlapping passive refreshes", async () => {
    jasmine.attachToDOM(lumine.views.getView(lumine.workspace));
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
      expect(top).toBeGreaterThan(200);
      await list.setItems(items.slice(2), options);
      expect(list.getSelectedItem()).toBe(items[2]);
      expect(list.getDisplayedItems().length).toBe(138);
      expect(list.getScrollTop()).toBe(top);
    } finally {
      release();
      await pending;
    }
    const refresh = list.refresh(options);
    await Promise.all([refresh, list.setQuery("mat")]);
    expect(list.getDisplayedItems().length).toBe(99);
    expect(list.getScrollTop()).toBe(0);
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
      expect(list.getMatchCount()).toBe(0);
      expect(selections).toEqual([["match-b", null]]);
    } finally {
      release();
      await pending;
    }
    expect(selections).toEqual([["match-b", null]]);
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

    expect(list.getQuery()).toBe("different");
    expect(list.getMatchCount()).toBe(0);
    expect(selections).toEqual([["match-b", null]]);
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
        expect(list.getSelectedItem()).toBe(selected);
      } finally {
        release();
        await pending;
      }
      expect(selections).toEqual(changes);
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
      expect(list.getSelectedItem()).toBe("match-c");
    } finally {
      release();
      await pending;
    }
    expect(selections).toEqual(["match-c"]);
  });

  it("publishes a cleared selection when the current position-preserving match fails", async () => {
    list = lumine.workspace.buildSelectList({ items: ["match-a", "match-b", "match-c"] });
    await list.setQuery("match");
    await list.selectItem("match-b");
    const selections = [];
    list.onDidChangeSelection(({ item, previousItem }) => selections.push([previousItem, item]));
    spyOn(list, "matchInWorker").and.rejectWith(new Error("ranking failed"));

    await expectAsync(
      list.setItems(["match-a", "match-c"], { selection: { mode: "preserve-position" } }),
    ).toBeRejectedWithError("ranking failed");

    expect(list.getSelectedItem()).toBeNull();
    expect(selections).toEqual([["match-b", null]]);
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
      expect(list.getSelectedItem()).toBe("match-a");
    } finally {
      release();
      await older;
    }
    expect(list.getSelectedItem()).toBe("match-a");
  });

  it("cancels local filtering when a query source takes ownership", async () => {
    list = lumine.workspace.buildSelectList(options());
    await list.setQuery("s");
    const client = list.workerPreparation.client;
    const pending = list.setQuery("sample");
    await list.setSource({ mode: "query", load: () => ["external result"] });
    await pending;
    expect(list.model.getQuery()).toBe("");
    expect(client.closed).toBe(true);
    await list.reload();
    expect(list.getFilteredItems()).toEqual(["external result"]);
  });

  it("recovers after a main-thread modifier fails without publishing stale worker results", async () => {
    let fail = true;
    list = lumine.workspace.buildSelectList(
      options({
        scoreModifier(score) {
          if (fail) throw new Error("modifier failed");
          return score;
        },
      }),
    );
    await expectAsync(list.setQuery("s")).toBeRejectedWithError("modifier failed");
    expect(list.isFiltering()).toBe(false);
    expect(list.workerPreparation).toBeNull();
    fail = false;
    await list.setQuery("s");
    expect(list.getMatchCount()).toBe(values.length);
  });
});
