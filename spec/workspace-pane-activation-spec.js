const path = require("node:path");

describe("Workspace pane activation captures", () => {
  let workspace, pane, source;

  beforeEach(() => {
    workspace = lumine.workspace;
    pane = workspace.getCenter().getActivePane();
    source = workspace.buildTextEditor();
    pane.activateItem(source);
  });

  it("allows an expected result and expires after selecting a different tab", () => {
    const expected = workspace.buildTextEditor();
    const unrelated = workspace.buildTextEditor();
    const activation = workspace.capturePaneActivation(pane, {
      acceptsItem: (item) => item === expected,
    });
    try {
      expect(activation.isCurrent()).toBeTrue();
      pane.activateItem(expected);
      expect(activation.isCurrent()).toBeTrue();
      pane.activateItem(unrelated);
      pane.activateItem(source);
      expect(activation.isCurrent()).toBeFalse();
      expect(activation.signal.aborted).toBeTrue();
    } finally {
      activation.dispose();
    }
  });

  it("expires after a pane switch even if the source is selected again", () => {
    const sibling = pane.splitRight({ activate: false });
    const activation = workspace.capturePaneActivation(pane);
    try {
      expect(activation.isCurrent()).toBeTrue();
      sibling.activate();
      pane.activate();
      expect(activation.isCurrent()).toBeFalse();
    } finally {
      activation.dispose();
    }
  });

  it("detects a change in the focused window and expires on disposal", () => {
    const initialWindow = pane.getContainer().getWindow();
    const focus = spyOn(workspace, "getFocusedWindow").and.returnValue(initialWindow);
    const activation = workspace.capturePaneActivation(pane);
    try {
      expect(activation.isCurrent()).toBeTrue();
      focus.and.returnValue(null);
      expect(activation.isCurrent()).toBeFalse();
      focus.and.returnValue(initialWindow);
    } finally {
      activation.dispose();
    }
    expect(activation.isCurrent()).toBeFalse();
  });

  it("stays expired when DOM focus moves away and then back", () => {
    const controls = document.createElement("div");
    const first = document.createElement("button");
    const second = document.createElement("button");
    controls.append(first, second);
    jasmine.attachToDOM(controls);
    first.focus();
    const activation = workspace.capturePaneActivation(pane);
    try {
      expect(activation.isCurrent()).toBeTrue();
      second.focus();
      first.focus();
      expect(activation.signal.aborted).toBeTrue();
      expect(activation.isCurrent()).toBeFalse();
    } finally {
      activation.dispose();
    }
  });

  it("returns an accepted result even though its own activation expires the capture", async () => {
    const target = workspace.buildTextEditor();
    const sibling = pane.splitRight({ activate: false });
    const activation = workspace.capturePaneActivation(pane);
    try {
      expect(await workspace.open(target, { pane: sibling, activation })).toBe(target);
      expect(sibling.getActiveItem()).toBe(target);
      expect(sibling.getContainer().getActivePane()).toBe(sibling);
      expect(activation.signal.aborted).toBeTrue();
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

      expect(await opening).toBeUndefined();
      expect(target.isDestroyed()).toBeTrue();
      expect(pane.getActiveItem()).toBe(source);
      expect(pane.getContainer().getActivePane()).toBe(sibling);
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
      expect(await retry).toBe(target);
      expect(workspace.paneForItem(target)).toBe(sibling);

      gate.resolve(obsolete);
      expect(await opening).toBeUndefined();
      await conditionPromise(() => obsolete.isDestroyed(), "the obsolete item to be disposed");
      expect(target.isDestroyed()).toBeFalse();
    } finally {
      activation.dispose();
      gate.resolve(obsolete);
      await Promise.all([opening, retry]);
      opener.dispose();
    }
  });

  it("releases the request and its pane observer while the cancelled opener is still pending", async () => {
    const uri = "lumine-test://activation-release";
    const entered = Promise.withResolvers();
    const gate = Promise.withResolvers();
    const target = workspace.buildTextEditor();
    const controller = new AbortController();
    const observe = pane.onWillDestroy.bind(pane);
    const disposals = [];
    spyOn(pane, "onWillDestroy").and.callFake((callback) => {
      const subscription = observe(callback);
      disposals.push(spyOn(subscription, "dispose").and.callThrough());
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
      expect(await opening).toBeUndefined();
      expect(workspace.incoming.size).toBe(0);
      expect(disposals.length).toBeGreaterThan(0);
      for (const dispose of disposals) expect(dispose).toHaveBeenCalledTimes(1);
      expect(target.isDestroyed()).toBeFalse();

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

      expect(await opening).toBeUndefined();
      expect(await retry).toBe(target);
      expect(workspace.paneForItem(target)).toBe(pane);
      expect(target.isDestroyed()).toBeFalse();
    } finally {
      gate.resolve(target);
      await Promise.all([opening, retry]);
      opener.dispose();
    }
  });

  it("stops a cancelled request waiting for an active same-URI opening", async () => {
    const uri = "lumine-test://cancel-queued-open";
    const entered = Promise.withResolvers();
    const gate = Promise.withResolvers();
    const target = workspace.buildTextEditor();
    const controller = new AbortController();
    const opener = jasmine.createSpy("open item").and.callFake((requestedURI) => {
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
      expect(await queued).toBeUndefined();
      expect(opener).toHaveBeenCalledTimes(1);
      expect(workspace.incoming.size).toBe(1);

      gate.resolve(target);
      expect(await opening).toBe(target);
    } finally {
      gate.resolve(target);
      await Promise.all([opening, queued]);
      registration.dispose();
    }
  });

  it("aborts a pending item's async reuse before its provider replaces the document", async () => {
    lumine.config.set("core.allowPendingPaneItems", true);
    pane.setPendingItem(source);
    const file = path.join(__dirname, "fixtures", "sample.txt");
    const started = Promise.withResolvers();
    const gate = Promise.withResolvers();
    const sibling = pane.splitRight({ activate: false });
    const activation = workspace.capturePaneActivation(pane);
    const publish = jasmine.createSpy("publish a new document");
    const freshOpen = jasmine.createSpy("open a fresh item");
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
      expect(reuseSignal.aborted).toBeTrue();
      gate.resolve();

      expect(await opening).toBeUndefined();
      expect(publish).not.toHaveBeenCalled();
      expect(freshOpen).not.toHaveBeenCalled();
      expect(pane.getPendingItem()).toBe(source);
      expect(source.isDestroyed()).toBeFalse();
    } finally {
      activation.dispose();
      gate.resolve();
      await opening;
      opener.dispose();
    }
  });
});
