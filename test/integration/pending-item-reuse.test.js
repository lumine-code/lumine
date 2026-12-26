const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const { isDeepStrictEqual } = require("node:util");
const { Emitter } = require("@lumine-code/event-kit");
const Environment = require("../../src/environment");
const { flushMicrotasks } = require("../../spec/helpers/async-spec-helpers");

describe("Pending pane item reuse", () => {
  let workspace, pane, opener, registration, requests, created, originalPersistence;
  let reusePendingItem;

  const deferred = () => {
    let resolve, reject;
    const promise = new Promise((resolvePromise, rejectPromise) => {
      resolve = resolvePromise;
      reject = rejectPromise;
    });
    return { promise, resolve, reject };
  };

  function makeItem(uri) {
    const emitter = new Emitter();
    return {
      uri,
      canCopy: () => false,
      element: document.createElement("div"),
      getURI() {
        return this.uri;
      },
      getTitle() {
        return this.uri;
      },
      getAllowedLocations: () => ["center", "right"],
      onDidChangeURI: (callback) => emitter.on("did-change-uri", callback),
      onDidDestroy: (callback) => emitter.on("did-destroy", callback),
      setURI(uri) {
        this.uri = uri;
        emitter.emit("did-change-uri");
      },
      destroy() {
        this.destroyed = true;
        emitter.emit("did-destroy");
        emitter.dispose();
      },
      isDestroyed() {
        return !!this.destroyed;
      },
    };
  }

  function registerPreviewOpener() {
    registration = workspace.addOpener(opener, {
      canReusePendingItem: (item, uri) => created.includes(item) && uri.startsWith("preview://"),
      reusePendingItem: (...args) => reusePendingItem(...args),
    });
  }

  function resetWorkspace() {
    registration.dispose();
    workspace.reset(lumine.packages);
    workspace.initialize({ configDirPath: lumine.getConfigDirPath() });
    workspace.enablePersistence = false;
    pane = workspace.getCenter().getActivePane();
    registerPreviewOpener();
  }

  beforeEach((t) => {
    workspace = lumine.workspace;
    originalPersistence = workspace.enablePersistence;
    workspace.enablePersistence = false;
    pane = workspace.getCenter().getActivePane();
    lumine.config.set("core.allowPendingPaneItems", true);
    requests = [];
    created = [];
    reusePendingItem = async (item, uri, options, { signal }) => {
      const gate = deferred();
      requests.push({ item, uri, options, signal, gate });
      await gate.promise;
      if (signal.aborted) return false;
      item.setURI(uri);
    };
    opener = t.mock.fn((uri) => {
      if (!uri.startsWith("preview://")) return;
      const item = makeItem(uri);
      created.push(item);
      return item;
    });
    registerPreviewOpener();
  });

  afterEach(() => {
    registration.dispose();
    workspace.enablePersistence = originalPersistence;
  });

  async function startReuse(uri, options = {}) {
    const opened = workspace.open(uri, { pending: true, ...options });
    // open() may read the persisted location before reaching the opener.
    while (!requests.some((request) => request.uri === uri)) await Promise.resolve();
    return { opened, request: requests.findLast((request) => request.uri === uri) };
  }

  it("retains the preview identity, tab position, open events and closed URI history", async (t) => {
    const item = await workspace.open("preview://a", { pending: true });
    const permanentItem = makeItem("other://permanent");
    pane.addItem(permanentItem, { moved: true });
    pane.activateItem(permanentItem);
    const originalIndex = pane.getItems().indexOf(item);
    const opened = t.mock.fn();
    const uriChanged = t.mock.fn();
    const subscription = workspace.onDidOpen(opened);
    const uriSubscription = workspace.onDidChangePaneItemURI(uriChanged);
    const hook = t.mock.method(lumine.packages.hooks, "trigger");

    const next = await startReuse("preview://b");
    next.request.gate.resolve();
    assert.equal(await next.opened, item);

    assert.equal(opener.mock.callCount(), 1);
    assert.equal(pane.getItems().indexOf(item), originalIndex);
    assert.equal(pane.getPendingItem(), item);
    assert.equal(pane.getActiveItem(), item);
    assert.equal(item.isDestroyed(), false);
    assert.ok(
      opened.mock.calls.some((call) =>
        isDeepStrictEqual(call.arguments, [
          { uri: "preview://b", pane, item, index: originalIndex },
        ]),
      ),
    );
    assert.ok(
      uriChanged.mock.calls.some((call) =>
        isDeepStrictEqual(call.arguments, [
          {
            item,
            pane,
            oldURI: "preview://a",
            newURI: "preview://b",
          },
        ]),
      ),
    );
    assert.ok(
      hook.mock.calls.some((call) => isDeepStrictEqual(call.arguments, ["preview://b:uri-opened"])),
    );
    assert.ok(workspace.destroyedItemURIs.includes("preview://a"));
    assert.ok(!workspace.destroyedItemURIs.includes("preview://b"));
    assert.equal(workspace.incoming.size, 0);
    subscription.dispose();
    uriSubscription.dispose();
  });

  it("lets the newest preview win when earlier loads finish later", async (t) => {
    const item = await workspace.open("preview://a", { pending: true });
    const opened = t.mock.fn();
    const subscription = workspace.onDidOpen(opened);
    const b = await startReuse("preview://b");
    const c = await startReuse("preview://c");
    assert.equal(b.request.signal.aborted, true);
    c.request.gate.resolve();
    assert.equal(await c.opened, item);
    b.request.gate.resolve();
    assert.equal(await b.opened, undefined);
    assert.equal(item.getURI(), "preview://c");
    assert.equal(opened.mock.callCount(), 1);
    assert.ok(workspace.destroyedItemURIs.includes("preview://a"));
    assert.ok(!workspace.destroyedItemURIs.includes("preview://b"));
    subscription.dispose();
  });

  it("preserves replaced URI history when a URI observer immediately opens the next document", async () => {
    const item = await workspace.open("preview://a", { pending: true });
    let chainedOpen;
    const subscription = workspace.onDidChangePaneItemURI(({ newURI }) => {
      if (newURI === "preview://b") {
        chainedOpen = workspace.open("preview://c", { pending: true, pane });
      }
    });
    const next = await startReuse("preview://b");
    next.request.gate.resolve();
    assert.equal(await next.opened, undefined);
    requests.find((request) => request.uri === "preview://c").gate.resolve();
    assert.equal(await chainedOpen, item);
    assert.equal(item.getURI(), "preview://c");
    assert.ok(workspace.destroyedItemURIs.includes("preview://a"));
    assert.ok(workspace.destroyedItemURIs.includes("preview://b"));
    assert.ok(!workspace.destroyedItemURIs.includes("preview://c"));
    subscription.dispose();
  });

  it("settles duplicate URI requests after cancelling the earlier reuse", async () => {
    const item = await workspace.open("preview://a", { pending: true });
    const first = await startReuse("preview://b");
    const second = workspace.open("preview://b", { pending: true });
    assert.equal(first.request.signal.aborted, true);
    first.request.gate.resolve();
    assert.equal(await first.opened, undefined);
    while (requests.length < 2) await Promise.resolve();
    requests[1].gate.resolve();
    assert.equal(await second, item);
    assert.equal(item.getURI(), "preview://b");
    assert.equal(workspace.incoming.size, 0);
  });

  it("cancels the swap when the preview is promoted", async () => {
    const item = await workspace.open("preview://a", { pending: true });
    const next = await startReuse("preview://b");
    assert.equal(await workspace.open("preview://a"), item);
    assert.equal(next.request.signal.aborted, true);
    next.request.gate.resolve();
    assert.equal(await next.opened, undefined);
    assert.equal(item.getURI(), "preview://a");
    assert.equal(pane.getPendingItem(), null);
  });

  it("cancels when the pending item is cleared directly", async () => {
    const item = await workspace.open("preview://a", { pending: true });
    const next = await startReuse("preview://b");
    pane.clearPendingItem();
    next.request.gate.resolve();
    assert.equal(await next.opened, undefined);
    assert.equal(item.getURI(), "preview://a");
  });

  it("cancels when the item leaves its pane", async () => {
    const item = await workspace.open("preview://a", { pending: true });
    const next = await startReuse("preview://b");
    const destination = pane.splitRight();
    pane.moveItemToPane(item, destination);
    next.request.gate.resolve();
    assert.equal(await next.opened, undefined);
    assert.ok(destination.getItems().includes(item));
    assert.equal(item.getURI(), "preview://a");
  });

  it("cancels when the item is closed", async () => {
    const item = await workspace.open("preview://a", { pending: true });
    const next = await startReuse("preview://b");
    await pane.destroyItem(item);
    next.request.gate.resolve();
    assert.equal(await next.opened, undefined);
    assert.equal(item.isDestroyed(), true);
    assert.ok(!workspace.getPaneItems().includes(item));
  });

  it("cancels before asynchronous close observers finish", async () => {
    const item = await workspace.open("preview://a", { pending: true });
    const next = await startReuse("preview://b");
    const closingGate = deferred();
    const subscription = pane.onWillDestroyItem(() => closingGate.promise);
    const closing = pane.destroyItem(item);
    assert.equal(next.request.signal.aborted, true);
    next.request.gate.resolve();
    assert.equal(await next.opened, undefined);
    assert.equal(item.getURI(), "preview://a");
    closingGate.resolve();
    await closing;
    subscription.dispose();
  });

  it("allows reuse to decline and uses the ordinary constructor", async () => {
    const item = await workspace.open("preview://a", { pending: true });
    reusePendingItem = async () => false;
    const next = await workspace.open("preview://b", { pending: true });
    assert.notEqual(next, item);
    assert.equal(next.getURI(), "preview://b");
    assert.equal(item.isDestroyed(), true);
    assert.equal(opener.mock.callCount(), 2);
  });

  it("preserves the old document and pending state when replacement fails", async () => {
    const item = await workspace.open("preview://a", { pending: true });
    reusePendingItem = async () => {
      throw new Error("invalid document");
    };
    let failure;
    try {
      await workspace.open("preview://b", { pending: true });
    } catch (error) {
      failure = error;
    }
    assert.equal(failure.message, "invalid document");
    assert.equal(pane.getPendingItem(), item);
    assert.equal(item.getURI(), "preview://a");
    assert.equal(item.isDestroyed(), false);
    assert.ok(!workspace.destroyedItemURIs.includes("preview://a"));
    assert.equal(workspace.incoming.size, 0);
  });

  it("settles package-owned cancellation without constructing or opening another item", async (t) => {
    const item = await workspace.open("preview://a", { pending: true });
    const opened = t.mock.fn();
    const subscription = workspace.onDidOpen(opened);
    reusePendingItem = async (_item, _uri, _options, { signal }) => {
      assert.equal(signal.aborted, false);
      const error = new Error("Explicit navigation superseded the preview");
      error.name = "AbortError";
      throw error;
    };

    assert.equal(await workspace.open("preview://b", { pending: true }), undefined);
    assert.equal(opener.mock.callCount(), 1);
    assert.equal(opened.mock.callCount(), 0);
    assert.equal(pane.getPendingItem(), item);
    assert.equal(item.getURI(), "preview://a");
    assert.equal(item.isDestroyed(), false);
    assert.ok(!workspace.destroyedItemURIs.includes("preview://a"));
    assert.equal(workspace.incoming.size, 0);
    reusePendingItem = async (pendingItem, uri) => {
      pendingItem.setURI(uri);
    };
    assert.equal(await workspace.open("preview://c", { pending: true }), item);
    assert.equal(item.getURI(), "preview://c");
    assert.equal(opener.mock.callCount(), 1);
    assert.equal(opened.mock.callCount(), 1);
    subscription.dispose();
  });

  it("honors earlier openers before offering reuse to a later opener", async () => {
    const item = await workspace.open("preview://a", { pending: true });
    const earlierItem = makeItem("preview://b");
    const earlier = (uri) => (uri === "preview://b" ? earlierItem : undefined);
    registration.dispose();
    const earlierRegistration = workspace.addOpener(earlier);
    try {
      registerPreviewOpener();
      assert.equal(await workspace.open("preview://b", { pending: true }), earlierItem);
      assert.equal(requests.length, 0);
      assert.equal(item.isDestroyed(), true);
    } finally {
      earlierRegistration.dispose();
    }
  });

  it("activates an existing URI before considering reuse", async () => {
    const existingPane = pane.splitRight();
    const existing = await workspace.open("preview://b", { pane: existingPane });
    const item = await workspace.open("preview://a", { pane, pending: true });
    assert.equal(
      await workspace.open("preview://b", { pending: true, searchAllPanes: true }),
      existing,
    );
    assert.equal(requests.length, 0);
    assert.equal(item.getURI(), "preview://a");
  });

  it("does not reuse when splitting, adding in the background, or opening permanently", async () => {
    const item = await workspace.open("preview://a", { pending: true });
    const split = await workspace.open("preview://b", { pending: true, pane, split: "right" });
    assert.notEqual(split, item);
    assert.equal(item.isDestroyed(), false);
    const background = await workspace.open("preview://c", {
      pending: true,
      pane,
      activateItem: false,
    });
    assert.notEqual(background, item);
    const permanent = await workspace.open("preview://d", { pane });
    assert.notEqual(permanent, background);
    assert.equal(requests.length, 0);
  });

  it("does not reuse a modified document", async () => {
    const item = await workspace.open("preview://a", { pending: true });
    item.isModified = () => true;
    assert.notEqual(await workspace.open("preview://b", { pending: true }), item);
    assert.equal(requests.length, 0);
  });

  for (const state of ["modified", "conflicted", "removed"]) {
    it(`does not reuse a document with ${state} file state`, async () => {
      const item = await workspace.open("preview://a", { pending: true });
      item.getFileState = () => state;
      // This fixture has no save operation; closing it can therefore proceed.
      assert.notEqual(await workspace.open("preview://b", { pending: true }), item);
      assert.equal(requests.length, 0);
    });
  }

  it("keeps location lookup order from cancelling a newer request or an unrelated pane", async (t) => {
    const destination = workspace.getRightDock().getActivePane();
    const dockItem = await workspace.open("preview://dock", { pane: destination, pending: true });
    const centerItem = await workspace.open("preview://center", { pane, pending: true });
    workspace.enablePersistence = true;
    const locationGate = deferred();
    t.mock.method(workspace.itemLocationStore, "load", (uri) =>
      uri === "preview://b" ? locationGate.promise : Promise.resolve("right"),
    );
    const b = workspace.open("preview://b", { pending: true });
    const c = await startReuse("preview://c");
    locationGate.resolve("right");
    assert.equal(await b, undefined);
    assert.equal(c.request.signal.aborted, false);
    c.request.gate.resolve();
    assert.equal(await c.opened, dockItem);
    assert.equal(centerItem.getURI(), "preview://center");
    assert.equal(centerItem.isDestroyed(), false);
    assert.equal(requests.length, 1);
  });

  for (const asynchronous of [false, true]) {
    it(`does not cancel a center preview when an ${asynchronous ? "asynchronous" : "ordinary"} opener defaults to a dock`, async () => {
      const item = await workspace.open("preview://a", { pending: true });
      const next = await startReuse("preview://b");
      const dockItem = makeItem("dock://content");
      dockItem.getDefaultLocation = () => "right";
      const openerGate = deferred();
      const dockOpener = workspace.addOpener((uri) =>
        uri === "dock://content" ? (asynchronous ? openerGate.promise : dockItem) : undefined,
      );
      const dockOpening = workspace.open("dock://content", { pending: true });
      if (asynchronous) {
        assert.equal(next.request.signal.aborted, false);
        openerGate.resolve(dockItem);
      }
      assert.equal(await dockOpening, dockItem);
      assert.equal(workspace.paneForItem(dockItem).getContainer().getLocation(), "right");
      assert.equal(next.request.signal.aborted, false);
      next.request.gate.resolve();
      assert.equal(await next.opened, item);
      assert.equal(item.getURI(), "preview://b");
      dockOpener.dispose();
    });
  }

  it("cancels preview reuse when the text editor fallback takes its place", async () => {
    const item = await workspace.open("preview://a", { pending: true });
    const next = await startReuse("preview://b");
    const textEditor = await workspace.open("sample.js", { pending: true, pane });
    assert.equal(next.request.signal.aborted, true);
    next.request.gate.resolve();
    assert.equal(await next.opened, undefined);
    assert.equal(item.isDestroyed(), true);
    assert.equal(pane.getPendingItem(), textEditor);
  });

  it("does not destroy a caller-provided item when a newer request supersedes its presentation", async () => {
    const existing = await workspace.open("preview://a", { pane });
    const provided = makeItem("supplied://content");
    const earlier = workspace.open(provided, { pending: true, pane });
    assert.equal(await workspace.open(existing, { pane }), existing);
    assert.equal(await earlier, undefined);
    assert.equal(provided.isDestroyed(), false);
    assert.ok(!pane.getItems().includes(provided));
  });

  it("disposes a limit-refused item once and preserves a throwing destroy without isDestroyed", async (t) => {
    const uri = "opening://refused-limit";
    const item = makeItem(uri);
    delete item.isDestroyed;
    const cleanupError = Object.freeze(new Error("Refused item cleanup failed"));
    const destroy = t.mock.method(item, "destroy", () => {
      throw cleanupError;
    });
    const custom = workspace.addOpener((requested) => (requested === uri ? item : undefined));
    t.mock.method(workspace, "textEditorLimitReached", () => true);
    t.mock.method(workspace, "reportTextEditorLimit", () => {});
    const opened = t.mock.fn();
    const subscription = workspace.onDidOpen(opened);

    const failure = await workspace.open(uri, { pending: false, pane }).catch((error) => error);

    assert.equal(failure, cleanupError);
    assert.equal(destroy.mock.callCount(), 1);
    assert.ok(!workspace.getPaneItems().includes(item));
    assert.equal(opened.mock.callCount(), 0);
    subscription.dispose();
    custom.dispose();
  });

  it("preserves an open observer's synchronous error when that observer also resets the workspace", async (t) => {
    const uri = "preview://observer-reset";
    const observerError = Object.freeze(new Error("Open observer failed after reset"));
    const hook = t.mock.method(lumine.packages.hooks, "trigger");
    const subscription = workspace.onDidOpen((event) => {
      if (event.uri !== uri) return;
      subscription.dispose();
      resetWorkspace();
      throw observerError;
    });

    const failure = await workspace.open(uri, { pending: false, pane }).catch((error) => error);

    assert.equal(failure, observerError);
    assert.deepEqual(workspace.getPaneItems(), []);
    assert.equal(created[0].isDestroyed(), true);
    assert.ok(
      !hook.mock.calls
        .map((call) => call.arguments)
        .map(([name]) => name)
        .includes(`${uri}:uri-opened`),
    );
  });

  it("preserves a supplied URI provider's synchronous error after it resets the workspace", async (t) => {
    const provided = makeItem("supplied://uri-provider-reset");
    const providerError = Object.freeze(new Error("URI provider failed after reset"));
    t.mock.method(provided, "getURI", () => {
      resetWorkspace();
      throw providerError;
    });

    const failure = await workspace
      .open(provided, { pending: false, pane })
      .catch((error) => error);

    assert.equal(failure, providerError);
    assert.equal(provided.isDestroyed(), false);
    assert.deepEqual(workspace.getPaneItems(), []);
    provided.destroy();
  });

  it("quietly cancels an ordinary opener's deferred rejection after workspace reset", async (t) => {
    const uri = "opening://late-rejection";
    const entered = deferred();
    const result = deferred();
    const custom = workspace.addOpener((requested) => {
      if (requested !== uri) return;
      entered.resolve();
      return result.promise;
    });
    const opening = workspace.open(uri, { pending: false, pane });
    await entered.promise;
    resetWorkspace();
    const opened = t.mock.fn();
    const subscription = workspace.onDidOpen(opened);
    result.reject(Object.freeze(new Error("Obsolete asynchronous opener failed")));

    assert.equal(await opening, undefined);
    assert.deepEqual(workspace.getPaneItems(), []);
    assert.equal(opened.mock.callCount(), 0);
    assert.ok(!workspace.destroyedItemURIs.includes(uri));
    subscription.dispose();
    custom.dispose();
  });

  for (const split of [false, true]) {
    it(`disposes a late ${split ? "split" : "permanent"} opener result after workspace reset without presenting it`, async (t) => {
      const uri = "opening://late-reset";
      const item = makeItem(uri);
      const destroy = t.mock.method(item, "destroy");
      const entered = deferred();
      const result = deferred();
      const custom = workspace.addOpener((requested) => {
        if (requested !== uri) return;
        entered.resolve();
        return result.promise;
      });
      const opening = workspace.open(uri, {
        pane,
        pending: split,
        ...(split ? { split: "right" } : {}),
      });
      await entered.promise;
      resetWorkspace();
      const opened = t.mock.fn();
      const subscription = workspace.onDidOpen(opened);
      const hook = t.mock.method(lumine.packages.hooks, "trigger");
      const panes = workspace.getCenter().getPanes().slice();
      result.resolve(item);

      assert.equal(await opening, undefined);
      assert.equal(destroy.mock.callCount(), 1);
      assert.ok(!workspace.getPaneItems().includes(item));
      assert.deepEqual(workspace.getCenter().getPanes(), panes);
      assert.equal(opened.mock.callCount(), 0);
      assert.equal(hook.mock.callCount(), 0);
      assert.ok(!workspace.destroyedItemURIs.includes(uri));
      subscription.dispose();
      custom.dispose();
    });
  }

  it("does not destroy a provided item when reset cancels its deferred presentation", async () => {
    const provided = makeItem("supplied://reset");
    const opening = workspace.open(provided, { pane, pending: false });
    resetWorkspace();

    assert.equal(await opening, undefined);
    assert.equal(provided.isDestroyed(), false);
    assert.ok(!workspace.getPaneItems().includes(provided));
    provided.destroy();
  });

  it("preserves a late owned result already adopted by the new generation", async (t) => {
    const uri = "opening://adopted";
    const item = makeItem(uri);
    const destroy = t.mock.method(item, "destroy");
    const entered = deferred();
    const result = deferred();
    const custom = workspace.addOpener((requested) => {
      if (requested !== uri) return;
      entered.resolve();
      return result.promise;
    });
    const previous = workspace.open(uri, { pending: false, pane });
    await entered.promise;
    resetWorkspace();
    assert.equal(await workspace.open(item, { pending: false, pane }), item);
    result.resolve(item);

    assert.equal(await previous, undefined);
    assert.equal(destroy.mock.callCount(), 0);
    assert.equal(workspace.paneForItem(item), pane);
    assert.equal(pane.getActiveItem(), item);
    custom.dispose();
  });

  it("cancels an ordinary opener when its explicit destination pane is destroyed", async (t) => {
    const destination = pane.splitRight();
    const uri = "opening://closed-pane";
    const item = makeItem(uri);
    const entered = deferred();
    const result = deferred();
    const custom = workspace.addOpener((requested) => {
      if (requested !== uri) return;
      entered.resolve();
      return result.promise;
    });
    const opened = t.mock.fn();
    const subscription = workspace.onDidOpen(opened);
    const opening = workspace.open(uri, { pending: false, pane: destination });
    await entered.promise;
    destination.destroy();
    result.resolve(item);

    assert.equal(await opening, undefined);
    assert.equal(item.isDestroyed(), true);
    assert.ok(!workspace.getPaneItems().includes(item));
    assert.equal(opened.mock.callCount(), 0);
    assert.ok(!workspace.destroyedItemURIs.includes(uri));
    subscription.dispose();
    custom.dispose();
  });

  it("does not start an opener after reset while the persisted location lookup is pending", async (t) => {
    workspace.enablePersistence = true;
    const location = deferred();
    t.mock.method(workspace.itemLocationStore, "load", () => location.promise);
    const opening = workspace.open("preview://located", { pending: true });
    assert.notEqual(workspace.itemLocationStore.load.mock.callCount(), 0);
    resetWorkspace();
    const opened = t.mock.fn();
    const subscription = workspace.onDidOpen(opened);
    location.resolve("right");

    assert.equal(await opening, undefined);
    assert.equal(opener.mock.callCount(), 0);
    assert.deepEqual(workspace.getPaneItems(), []);
    assert.equal(opened.mock.callCount(), 0);
    assert.ok(!workspace.destroyedItemURIs.includes("preview://located"));
    subscription.dispose();
  });

  it("opens the same URI in a new generation without waiting for or being detached by the old one", async (t) => {
    const uri = "opening://same-uri";
    const entered = deferred();
    const oldResult = deferred();
    const currentResult = deferred();
    const oldItem = makeItem(uri);
    const currentItem = makeItem(uri);
    const customOpener = t.mock.fn((requested) => {
      if (requested !== uri) return;
      entered.resolve();
      return customOpener.mock.callCount() === 0 ? oldResult.promise : currentResult.promise;
    });
    let custom = workspace.addOpener(customOpener);
    const previous = workspace.open(uri, { pending: false, pane });
    await entered.promise;
    resetWorkspace();
    custom.dispose();
    custom = workspace.addOpener(customOpener);
    const current = workspace.open(uri, { pending: false, pane });
    await flushMicrotasks();
    assert.equal(customOpener.mock.callCount(), 2);
    oldResult.resolve(oldItem);
    assert.equal(await previous, undefined);
    await conditionPromise(() => oldItem.isDestroyed(), "the old generation's item to be disposed");
    const duplicate = workspace.open(uri, { pending: false, pane });
    await flushMicrotasks();
    assert.equal(customOpener.mock.callCount(), 2);
    currentResult.resolve(currentItem);

    assert.equal(await current, currentItem);
    assert.equal(await duplicate, currentItem);
    assert.equal(currentItem.isDestroyed(), false);
    assert.deepEqual(pane.getItems(), [currentItem]);
    custom.dispose();
  });

  it("serializes duplicate URI retries after their first opener rejects", async (t) => {
    const uri = "opening://retry";
    const entered = deferred();
    const failedResult = deferred();
    const retryResult = deferred();
    const failure = new Error("First opener failed");
    const replacement = makeItem(uri);
    const customOpener = t.mock.fn((requested) => {
      if (requested !== uri) return;
      entered.resolve();
      return customOpener.mock.callCount() === 0 ? failedResult.promise : retryResult.promise;
    });
    const custom = workspace.addOpener(customOpener);
    const failed = workspace.open(uri, { pending: false, pane }).catch((error) => error);
    await entered.promise;
    const firstWaiter = workspace.open(uri, { pending: false, pane });
    const secondWaiter = workspace.open(uri, { pending: false, pane });
    failedResult.reject(failure);
    assert.equal(await failed, failure);
    await flushMicrotasks();
    assert.equal(customOpener.mock.callCount(), 2);
    retryResult.resolve(replacement);

    assert.equal(await firstWaiter, replacement);
    assert.equal(await secondWaiter, replacement);
    assert.equal(customOpener.mock.callCount(), 2);
    assert.deepEqual(pane.getItems(), [replacement]);
    custom.dispose();
  });

  it("disposes an ordinary opener's late result after its environment is destroyed", async (t) => {
    const environment = new Environment({ applicationDelegate: lumine.applicationDelegate });
    const localWorkspace = environment.workspace;
    localWorkspace.enablePersistence = false;
    const uri = "opening://destroyed-environment";
    const item = makeItem(uri);
    const entered = deferred();
    const result = deferred();
    const emit = t.mock.method(localWorkspace.emitter, "emit");
    const hook = t.mock.method(environment.packages.hooks, "trigger");
    localWorkspace.addOpener((requested) => {
      if (requested !== uri) return;
      entered.resolve();
      return result.promise;
    });
    try {
      const opening = localWorkspace.open(uri, { pending: false });
      await entered.promise;
      environment.destroy();
      result.resolve(item);

      assert.equal(await opening, undefined);
      assert.equal(item.isDestroyed(), true);
      assert.equal(
        emit.mock.calls
          .map((call) => call.arguments)
          .some(([name, detail]) => name === "did-open" && detail != null),
        false,
      );
      assert.equal(hook.mock.callCount(), 0);
      assert.ok(!localWorkspace.destroyedItemURIs.includes(uri));
    } finally {
      environment.destroy();
    }
  });

  it("uses the explicit destination and updates persisted URI location", async (t) => {
    const destination = workspace.getRightDock().getActivePane();
    const item = await workspace.open("preview://a", { pane: destination, pending: true });
    workspace.enablePersistence = true;
    const save = t.mock.method(workspace.itemLocationStore, "save", () => {});
    const next = await startReuse("preview://b", { pane: destination, activatePane: false });
    next.request.gate.resolve();
    assert.equal(await next.opened, item);
    assert.ok(destination.getItems().includes(item));
    assert.ok(
      save.mock.calls.some((call) => isDeepStrictEqual(call.arguments, ["preview://b", "right"])),
    );
  });

  it("publishes item navigation and follows subscriptions across pane moves", async (t) => {
    const item = await workspace.open("preview://a", { pending: true });
    const uriChanged = t.mock.fn();
    const subscription = workspace.onDidChangePaneItemURI(uriChanged);
    item.setURI("preview://b");
    assert.ok(
      uriChanged.mock.calls.some((call) =>
        isDeepStrictEqual(call.arguments, [
          {
            item,
            pane,
            oldURI: "preview://a",
            newURI: "preview://b",
          },
        ]),
      ),
    );
    const destination = pane.splitRight();
    pane.moveItemToPane(item, destination);
    item.setURI("preview://c");
    assert.equal(uriChanged.mock.callCount(), 2);
    assert.deepEqual(uriChanged.mock.calls.at(-1).arguments[0], {
      item,
      pane: destination,
      oldURI: "preview://b",
      newURI: "preview://c",
    });
    subscription.dispose();
  });
});
