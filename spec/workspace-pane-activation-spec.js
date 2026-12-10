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
