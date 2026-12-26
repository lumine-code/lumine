const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const { Disposable, Emitter } = require("@lumine-code/event-kit");
const ItemOpenRequestManager = require("../../src/item-open-request-manager");

describe("ItemOpenRequestManager", () => {
  function makePane() {
    const emitter = new Emitter();
    let destroyed = false;
    return {
      isDestroyed: () => destroyed,
      onWillDestroy: (callback) => emitter.on("will-destroy", callback),
      onItemDidTerminatePendingState: (callback) => emitter.on("terminate-pending", callback),
      onItemDidBecomePendingState: (callback) => emitter.on("become-pending", callback),
      onWillDestroyItem: (callback) => emitter.on("destroy-item", callback),
      onWillRemoveItem: (callback) => emitter.on("remove-item", callback),
      terminatePendingState: () => emitter.emit("terminate-pending"),
      destroy() {
        emitter.emit("will-destroy");
        destroyed = true;
        emitter.dispose();
      },
    };
  }

  function activatePreview(manager, pane, uri) {
    const request = manager.begin({ uri });
    manager.prepare(request, pane, true);
    manager.activate(request);
    return request;
  }

  it("does not supersede a preview until the new request claims its actual destination", () => {
    const manager = new ItemOpenRequestManager();
    const center = makePane();
    const dock = makePane();
    const existing = activatePreview(manager, center, "preview://center");
    const candidate = manager.begin({ uri: "preview://dock" });
    manager.prepare(candidate, center, true);

    assert.equal(existing.controller.signal.aborted, false);
    assert.equal(manager.getForPane(center), existing);
    manager.prepare(candidate, dock, true);
    manager.activate(candidate);

    assert.equal(manager.getForPane(center), existing);
    assert.equal(manager.getForPane(dock), candidate);
    assert.equal(manager.isCurrent(existing), true);
  });

  it("does not bind a provisional pane's lifetime before the destination is known", () => {
    const manager = new ItemOpenRequestManager();
    const provisional = makePane();
    const actual = makePane();
    const request = manager.begin({ uri: "preview://routed" });
    manager.prepare(request, provisional, true);
    provisional.destroy();

    assert.equal(manager.isCurrent(request), true);
    manager.prepare(request, actual, true);
    manager.activate(request);
    assert.equal(manager.getForPane(actual), request);
    actual.destroy();
    assert.equal(request.controller.signal.aborted, true);
    assert.equal(manager.isCurrent(request), false);
  });

  it("cancels an explicit anchor before activation, including permanent requests", () => {
    const manager = new ItemOpenRequestManager();
    const pane = makePane();
    const request = manager.begin({ uri: "permanent://anchored", pane });
    pane.destroy();

    assert.equal(request.controller.signal.aborted, true);
    assert.equal(manager.isCurrent(request), false);
  });

  it("rejects a delayed destination claim after a newer preview has claimed that pane", () => {
    const manager = new ItemOpenRequestManager();
    const pane = makePane();
    const delayed = manager.begin({ uri: "preview://delayed" });
    manager.prepare(delayed, pane, true);
    const current = activatePreview(manager, pane, "preview://current");
    manager.activate(delayed);

    assert.equal(delayed.controller.signal.aborted, true);
    assert.equal(manager.getForPane(pane), current);
    manager.finish(delayed);
    assert.equal(manager.isCurrent(current), true);
    assert.equal(manager.getForPane(pane), current);
  });

  it("keeps ownership after preview tracking stops and aborts every unfinished request on reset", () => {
    const manager = new ItemOpenRequestManager();
    const pane = makePane();
    const presenting = activatePreview(manager, pane, "preview://presenting");
    manager.stopTracking(presenting);
    pane.terminatePendingState();
    assert.equal(presenting.controller.signal.aborted, false);
    assert.equal(manager.isCurrent(presenting), true);
    assert.equal(manager.getForPane(pane), undefined);
    const permanent = manager.begin({ uri: "permanent://loading" });
    manager.prepare(permanent, pane, false);
    manager.activate(permanent);
    const unrouted = manager.begin({ uri: "split://loading" });
    manager.reset();

    for (const request of [presenting, permanent, unrouted]) {
      assert.equal(request.controller.signal.aborted, true);
      assert.equal(manager.isCurrent(request), false);
    }
    const current = activatePreview(manager, pane, "preview://new-generation");
    manager.finish(presenting);
    assert.equal(manager.getForPane(pane), current);
    assert.equal(manager.isCurrent(current), true);
  });

  it("preserves a newer activation started by the superseded request's abort observer", () => {
    const manager = new ItemOpenRequestManager();
    const pane = makePane();
    const first = activatePreview(manager, pane, "preview://first");
    let newest;
    first.controller.signal.addEventListener("abort", () => {
      newest = activatePreview(manager, pane, "preview://newest");
    });
    const superseded = activatePreview(manager, pane, "preview://middle");

    assert.equal(first.controller.signal.aborted, true);
    assert.equal(superseded.controller.signal.aborted, true);
    assert.equal(manager.getForPane(pane), newest);
    assert.equal(manager.isCurrent(newest), true);
    manager.finish(first);
    manager.finish(superseded);
    assert.equal(manager.getForPane(pane), newest);
  });

  it("does not clean up a new generation created while reset aborts the old one", () => {
    const manager = new ItemOpenRequestManager();
    const pane = makePane();
    const previous = activatePreview(manager, pane, "preview://previous");
    let current;
    previous.controller.signal.addEventListener("abort", () => {
      current = activatePreview(manager, pane, "preview://current");
    });
    manager.reset();

    assert.equal(manager.isCurrent(previous), false);
    assert.equal(manager.isCurrent(current), true);
    assert.equal(manager.getForPane(pane), current);
    manager.finish(previous);
    assert.equal(manager.getForPane(pane), current);
  });

  it("keeps destroy terminal even when abort observers or reset request a new generation", () => {
    const manager = new ItemOpenRequestManager();
    const pane = makePane();
    const previous = activatePreview(manager, pane, "preview://previous");
    let reentrant;
    previous.controller.signal.addEventListener("abort", () => {
      reentrant = manager.begin({ uri: "preview://reentrant", pane });
    });
    manager.destroy();
    manager.reset();
    const future = manager.begin({ uri: "preview://future", pane });

    for (const request of [previous, reentrant, future]) {
      assert.equal(request.controller.signal.aborted, true);
      assert.equal(manager.isCurrent(request), false);
    }
    assert.equal(manager.getForPane(pane), undefined);
  });

  it("aborts every old ticket even when an abort observer finishes another and cleanup throws", (t) => {
    const manager = new ItemOpenRequestManager();
    const pane = makePane();
    const cleanupError = new Error("Preview cleanup failed");
    const cleanup = t.mock.fn(
      ((value) => () => {
        throw typeof value === "string" ? new Error(value) : value;
      })(cleanupError),
    );
    pane.onItemDidTerminatePendingState = () => new Disposable(cleanup);
    const first = activatePreview(manager, pane, "preview://first");
    const second = manager.begin({ uri: "permanent://second" });
    first.controller.signal.addEventListener("abort", () => manager.finish(second));
    let failure;
    try {
      manager.reset();
    } catch (error) {
      failure = error;
    }

    assert.equal(failure, cleanupError);
    assert.equal(cleanup.mock.callCount(), 1);
    assert.equal(first.controller.signal.aborted, true);
    assert.equal(second.controller.signal.aborted, true);
    assert.equal(manager.isCurrent(first), false);
    assert.equal(manager.isCurrent(second), false);
    assert.equal(manager.isCurrent(manager.begin({ uri: "preview://fresh" })), true);
  });

  it("finishes preview, anchor, and destination subscriptions despite multiple cleanup failures", (t) => {
    const manager = new ItemOpenRequestManager();
    const anchor = makePane();
    const destination = makePane();
    const previewError = new Error("Preview cleanup failed");
    const anchorError = new Error("Anchor cleanup failed");
    const destinationError = new Error("Destination cleanup failed");
    const previewCleanup = t.mock.fn(
      ((value) => () => {
        throw typeof value === "string" ? new Error(value) : value;
      })(previewError),
    );
    const anchorCleanup = t.mock.fn(
      ((value) => () => {
        throw typeof value === "string" ? new Error(value) : value;
      })(anchorError),
    );
    const destinationCleanup = t.mock.fn(
      ((value) => () => {
        throw typeof value === "string" ? new Error(value) : value;
      })(destinationError),
    );
    anchor.onWillDestroy = () => new Disposable(anchorCleanup);
    destination.onWillDestroy = () => new Disposable(destinationCleanup);
    destination.onItemDidTerminatePendingState = () => new Disposable(previewCleanup);
    const request = manager.begin({ uri: "preview://owned", pane: anchor });
    manager.prepare(request, destination, true);
    manager.activate(request);
    let failure;
    try {
      manager.finish(request);
    } catch (error) {
      failure = error;
    }

    assert.equal(failure instanceof AggregateError, true);
    assert.deepEqual(failure.errors, [previewError, anchorError, destinationError]);
    assert.equal(previewCleanup.mock.callCount(), 1);
    assert.equal(anchorCleanup.mock.callCount(), 1);
    assert.equal(destinationCleanup.mock.callCount(), 1);
    assert.equal(manager.isCurrent(request), false);
    assert.equal(manager.getForPane(destination), undefined);
    manager.finish(request);
    assert.equal(destinationCleanup.mock.callCount(), 1);
  });

  it("disposes an observer returned after its registration re-enters reset", (t) => {
    const manager = new ItemOpenRequestManager();
    const pane = makePane();
    const cleanup = t.mock.fn();
    pane.onItemDidTerminatePendingState = () => {
      manager.reset();
      return new Disposable(cleanup);
    };
    const request = manager.begin({ uri: "preview://cancelled-during-registration" });
    manager.prepare(request, pane, true);
    manager.activate(request);

    assert.equal(cleanup.mock.callCount(), 1);
    assert.equal(request.controller.signal.aborted, true);
    assert.equal(manager.isCurrent(request), false);
    assert.equal(manager.getForPane(pane), undefined);
    manager.finish(request);
    assert.equal(cleanup.mock.callCount(), 1);
  });

  it("preserves a newer preview started while the previous request registers its observers", (t) => {
    const manager = new ItemOpenRequestManager();
    const pane = makePane();
    const subscribe = pane.onItemDidTerminatePendingState;
    const cleanup = t.mock.fn();
    let firstRegistration = true;
    let current;
    pane.onItemDidTerminatePendingState = (callback) => {
      const subscription = subscribe(callback);
      if (!firstRegistration) return subscription;
      firstRegistration = false;
      current = activatePreview(manager, pane, "preview://current");
      return new Disposable(() => {
        cleanup();
        subscription.dispose();
      });
    };
    const previous = activatePreview(manager, pane, "preview://previous");

    assert.equal(previous.controller.signal.aborted, true);
    assert.equal(cleanup.mock.callCount(), 1);
    assert.equal(manager.getForPane(pane), current);
    assert.equal(manager.isCurrent(current), true);
  });

  it("binds a split anchor's lifetime without superseding a preview or claiming its sequence", () => {
    const manager = new ItemOpenRequestManager();
    const pane = makePane();
    const preview = activatePreview(manager, pane, "preview://existing");
    const split = manager.begin({ uri: "split://loading" });
    manager.bindPane(split, pane);

    assert.equal(preview.controller.signal.aborted, false);
    assert.equal(manager.getForPane(pane), preview);
    assert.equal(manager.isCurrent(split), true);
    pane.destroy();
    assert.equal(split.controller.signal.aborted, true);
  });

  it("distinguishes normal completion from cancellation after a later reset", () => {
    const manager = new ItemOpenRequestManager();
    const pane = makePane();
    const request = activatePreview(manager, pane, "preview://finished");
    manager.finish(request);

    assert.equal(manager.isCurrent(request), false);
    assert.equal(manager.isCancelled(request), false);
    manager.reset();
    assert.equal(manager.isCancelled(request), true);
  });

  it("returns an aborted request while opening is unavailable and permits a later fresh request", () => {
    let available = false;
    const manager = new ItemOpenRequestManager({ isAvailable: () => available });
    const pane = makePane();
    const blocked = manager.begin({ uri: "preview://blocked", pane });
    assert.equal(blocked.controller.signal.aborted, true);
    assert.equal(manager.isCurrent(blocked), false);
    available = true;
    const current = activatePreview(manager, pane, "preview://current");
    assert.equal(manager.isCurrent(current), true);
    assert.equal(manager.isCurrent(blocked), false);
  });
});
