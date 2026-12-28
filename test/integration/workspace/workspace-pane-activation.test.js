const { describe, beforeEach, it } = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const Environment = require("../../../src/app/renderer/environment");

describe("Workspace pane activation captures", () => {
  let workspace, pane, source;

  beforeEach(() => {
    workspace = lumine.workspace;
    pane = workspace.getCenter().getActivePane();
    source = workspace.buildTextEditor();
    pane.activateItem(source);
  });

  it("rejects a pane from another workspace without subscribing to it", (t) => {
    const other = new Environment({ applicationDelegate: lumine.applicationDelegate });
    t.after(() => other.destroy());
    const foreign = other.workspace.getCenter().getActivePane();
    const observe = t.mock.method(foreign, "onWillDestroy");
    const capture = workspace.capturePaneActivation(foreign);
    try {
      assert.equal(capture.isCurrent(), false);
      assert.equal(capture.signal.aborted, true);
      assert.equal(observe.mock.callCount(), 0);
    } finally {
      capture.dispose();
    }
  });

  it("does not approve activation when the acceptance callback revokes the capture", () => {
    const expected = workspace.buildTextEditor();
    let revoke = false;
    const capture = workspace.capturePaneActivation(pane, {
      acceptsItem(item) {
        if (revoke) capture.dispose();
        return item === expected;
      },
    });
    try {
      pane.activateItem(expected);
      assert.equal(capture.isCurrent(), true);
      revoke = true;
      assert.equal(capture.isCurrent(), false);
      assert.equal(capture.signal.aborted, true);
    } finally {
      capture.dispose();
    }
  });

  it("releases earlier listeners if a window cannot subscribe to blur", (t) => {
    const window = pane.getContainer().getWindow();
    const observePane = t.mock.method(pane, "onWillDestroy");
    const observeWindow = t.mock.method(window, "onWillDestroy");
    const failure = new Error("Cannot observe window focus");
    t.mock.method(workspace, "getFocusedWindow", () => window);
    t.mock.method(window, "onDidBlur", () => {
      throw failure;
    });
    assert.throws(
      () => workspace.capturePaneActivation(pane),
      (error) => error === failure,
    );
    assert.equal(observePane.mock.calls[0].result.disposed, true);
    assert.equal(observeWindow.mock.calls[0].result.disposed, true);
  });

  it("aborts pending work even when a focus listener fails to unsubscribe", (t) => {
    const window = pane.getContainer().getWindow();
    const failure = new Error("Cannot release focus listener");
    t.mock.method(workspace, "getFocusedWindow", () => window);
    t.mock.method(window, "onDidBlur", () => ({
      dispose() {
        throw failure;
      },
    }));
    const capture = workspace.capturePaneActivation(pane);
    assert.throws(capture.dispose, (error) => error === failure);
    assert.equal(capture.signal.aborted, true);
    assert.equal(capture.isCurrent(), false);
    capture.dispose();
  });

  it("allows an expected result and expires after selecting a different tab", () => {
    const expected = workspace.buildTextEditor();
    const unrelated = workspace.buildTextEditor();
    const activation = workspace.capturePaneActivation(pane, {
      acceptsItem: (item) => item === expected,
    });
    try {
      assert.equal(activation.isCurrent(), true);
      pane.activateItem(expected);
      assert.equal(activation.isCurrent(), true);
      pane.activateItem(unrelated);
      pane.activateItem(source);
      assert.equal(activation.isCurrent(), false);
      assert.equal(activation.signal.aborted, true);
    } finally {
      activation.dispose();
    }
  });

  it("expires after a pane switch even if the source is selected again", () => {
    const sibling = pane.splitRight({ activate: false });
    const activation = workspace.capturePaneActivation(pane);
    try {
      assert.equal(activation.isCurrent(), true);
      sibling.activate();
      pane.activate();
      assert.equal(activation.isCurrent(), false);
    } finally {
      activation.dispose();
    }
  });

  it("detects a change in the focused window and expires on disposal", (t) => {
    const initialWindow = pane.getContainer().getWindow();
    const focus = t.mock.method(workspace, "getFocusedWindow", () => initialWindow);
    const activation = workspace.capturePaneActivation(pane);
    try {
      assert.equal(activation.isCurrent(), true);
      focus.mock.mockImplementation(() => null);
      assert.equal(activation.isCurrent(), false);
      focus.mock.mockImplementation(() => initialWindow);
    } finally {
      activation.dispose();
    }
    assert.equal(activation.isCurrent(), false);
  });

  it("stays expired when DOM focus moves away and then back", () => {
    const controls = document.createElement("div");
    const first = document.createElement("button");
    const second = document.createElement("button");
    controls.append(first, second);
    globalThis.attachToDOM(controls);
    first.focus();
    const activation = workspace.capturePaneActivation(pane);
    try {
      assert.equal(activation.isCurrent(), true);
      second.focus();
      first.focus();
      assert.equal(activation.signal.aborted, true);
      assert.equal(activation.isCurrent(), false);
    } finally {
      activation.dispose();
    }
  });

  it("returns an accepted result even though its own activation expires the capture", async () => {
    const target = workspace.buildTextEditor();
    const sibling = pane.splitRight({ activate: false });
    const activation = workspace.capturePaneActivation(pane);
    try {
      assert.equal(await workspace.open(target, { pane: sibling, activation }), target);
      assert.equal(sibling.getActiveItem(), target);
      assert.equal(sibling.getContainer().getActivePane(), sibling);
      assert.equal(activation.signal.aborted, true);
    } finally {
      activation.dispose();
    }
  });

  it("disposes a fresh opener result after navigation revokes the capture", async () => {
    const uri = "lumine-test://activation-gate";
    const started = Promise.withResolvers();
    const gate = Promise.withResolvers();
    const target = workspace.buildTextEditor();
    const sibling = pane.splitRight({ activate: false });
    const activation = workspace.capturePaneActivation(pane);
    const opener = workspace.addOpener((requestedURI) => {
      if (requestedURI !== uri) return;
      started.resolve();
      return gate.promise;
    });
    const opening = workspace.open(uri, { pane, activation });
    try {
      await started.promise;
      sibling.activate();
      gate.resolve(target);

      assert.equal(await opening, undefined);
      assert.equal(target.isDestroyed(), true);
      assert.equal(pane.getActiveItem(), source);
      assert.equal(pane.getContainer().getActivePane(), sibling);
    } finally {
      activation.dispose();
      gate.resolve(target);
      await opening;
      opener.dispose();
    }
  });

  it("opens the same URI again before an obsolete opener finishes", async () => {
    const uri = "lumine-test://activation-retry";
    const started = Promise.withResolvers();
    const gate = Promise.withResolvers();
    const obsolete = workspace.buildTextEditor();
    const target = workspace.buildTextEditor();
    const sibling = pane.splitRight({ activate: false });
    const activation = workspace.capturePaneActivation(pane);
    let attempts = 0;
    const opener = workspace.addOpener((requestedURI) => {
      if (requestedURI !== uri) return;
      if (++attempts !== 1) return target;
      started.resolve();
      return gate.promise;
    });
    const opening = workspace.open(uri, { pane, activation });
    let retry;
    try {
      await started.promise;
      sibling.activate();
      retry = workspace.open(uri, { pane: sibling });
      await conditionPromise(() => attempts === 2, "the retry to reach the opener");
      assert.equal(await retry, target);
      assert.equal(workspace.paneForItem(target), sibling);

      gate.resolve(obsolete);
      assert.equal(await opening, undefined);
      await conditionPromise(() => obsolete.isDestroyed(), "the obsolete item to be disposed");
      assert.equal(target.isDestroyed(), false);
    } finally {
      activation.dispose();
      gate.resolve(obsolete);
      await Promise.all([opening, retry]);
      opener.dispose();
    }
  });

  it("releases the request and its pane observer while the cancelled opener is still pending", async (t) => {
    const uri = "lumine-test://activation-release";
    const entered = Promise.withResolvers();
    const gate = Promise.withResolvers();
    const target = workspace.buildTextEditor();
    const controller = new AbortController();
    const observe = pane.onWillDestroy.bind(pane);
    const disposals = [];
    t.mock.method(pane, "onWillDestroy", (callback) => {
      const subscription = observe(callback);
      disposals.push(t.mock.method(subscription, "dispose"));
      return subscription;
    });
    const opener = workspace.addOpener((requestedURI) => {
      if (requestedURI !== uri) return;
      entered.resolve();
      return gate.promise;
    });
    let settled = false;
    const opening = workspace.open(uri, { pane, signal: controller.signal }).then((result) => {
      settled = true;
      return result;
    });
    try {
      await entered.promise;
      controller.abort();
      await conditionPromise(() => settled, "the cancelled opener's caller to finish");
      assert.equal(await opening, undefined);
      assert.equal(workspace.incoming.size, 0);
      assert.ok(disposals.length > 0);
      for (const dispose of disposals) assert.equal(dispose.mock.callCount(), 1);
      assert.equal(target.isDestroyed(), false);

      gate.resolve(target);
      await conditionPromise(() => target.isDestroyed(), "the retired result to be disposed");
    } finally {
      gate.resolve(target);
      await opening;
      opener.dispose();
    }
  });

  it("keeps a shared opener result that the retry still needs", async () => {
    const uri = "lumine-test://activation-retry-shared";
    const entered = Promise.withResolvers();
    const gate = Promise.withResolvers();
    const target = workspace.buildTextEditor();
    const controller = new AbortController();
    let attempts = 0;
    const opener = workspace.addOpener((requestedURI) => {
      if (requestedURI !== uri) return;
      if (++attempts === 1) entered.resolve();
      return gate.promise;
    });
    const opening = workspace.open(uri, { pane, signal: controller.signal });
    let retry;
    try {
      await entered.promise;
      controller.abort();
      retry = workspace.open(uri, { pane });
      await conditionPromise(() => attempts === 2, "the retry to join the shared opener");
      gate.resolve(target);

      assert.equal(await opening, undefined);
      assert.equal(await retry, target);
      assert.equal(workspace.paneForItem(target), pane);
      assert.equal(target.isDestroyed(), false);
    } finally {
      gate.resolve(target);
      await Promise.all([opening, retry]);
      opener.dispose();
    }
  });

  it("stops a cancelled request waiting for an active same-URI opening", async (t) => {
    const uri = "lumine-test://cancel-queued-open";
    const entered = Promise.withResolvers();
    const gate = Promise.withResolvers();
    const target = workspace.buildTextEditor();
    const controller = new AbortController();
    const opener = t.mock.fn((requestedURI) => {
      if (requestedURI !== uri) return;
      entered.resolve();
      return gate.promise;
    });
    const registration = workspace.addOpener(opener);
    const opening = workspace.open(uri, { pane });
    let queued;
    try {
      await entered.promise;
      let settled = false;
      queued = workspace.open(uri, { pane, signal: controller.signal }).then((result) => {
        settled = true;
        return result;
      });
      controller.abort();
      await conditionPromise(() => settled, "the cancelled queue wait to finish");
      assert.equal(await queued, undefined);
      assert.equal(opener.mock.callCount(), 1);
      assert.equal(workspace.incoming.size, 1);

      gate.resolve(target);
      assert.equal(await opening, target);
    } finally {
      gate.resolve(target);
      await Promise.all([opening, queued]);
      registration.dispose();
    }
  });

  it("aborts a pending item's async reuse before its provider replaces the document", async (t) => {
    lumine.config.set("core.allowPendingPaneItems", true);
    pane.setPendingItem(source);
    const file = path.join(
      require("node:path").resolve(__dirname, "../../../spec"),
      "fixtures",
      "sample.txt",
    );
    const started = Promise.withResolvers();
    const gate = Promise.withResolvers();
    const sibling = pane.splitRight({ activate: false });
    const activation = workspace.capturePaneActivation(pane);
    const publish = t.mock.fn();
    const freshOpen = t.mock.fn();
    const opener = workspace.addPathOpener({
      id: "preview-activation-gate",
      label: "Activation Guard Preview",
      canOpen: (uri) => uri === file,
      handlesItem: (item) => item === source,
      open: freshOpen,
      canReusePendingItem: (item) => item === source,
      async reusePendingItem(_item, _uri, _options, { signal }) {
        started.resolve(signal);
        await gate.promise;
        signal.throwIfAborted();
        publish();
      },
    });
    const opening = workspace.open(file, {
      activation,
      pane,
      pending: true,
      opener: "preview-activation-gate",
    });
    try {
      const reuseSignal = await started.promise;
      sibling.activate();
      assert.equal(reuseSignal.aborted, true);
      gate.resolve();

      assert.equal(await opening, undefined);
      assert.equal(publish.mock.callCount(), 0);
      assert.equal(freshOpen.mock.callCount(), 0);
      assert.equal(pane.getPendingItem(), source);
      assert.equal(source.isDestroyed(), false);
    } finally {
      activation.dispose();
      gate.resolve();
      await opening;
      opener.dispose();
    }
  });
});
