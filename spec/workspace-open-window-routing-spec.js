const path = require("node:path");
const { CompositeDisposable } = require("@lumine-code/event-kit");

describe("Workspace window-local opening", () => {
  const file = path.join(__dirname, "fixtures", "sample.js");
  const otherFile = path.join(__dirname, "fixtures", "sample.txt");
  let workspace, mainPane, auxiliary, anchor, registrations;

  function local(options = {}) {
    return { pane: anchor, searchAllPanes: "window", ...options };
  }

  function viewer(uri, singletonKey) {
    return {
      element: document.createElement("div"),
      getURI: () => uri,
      getTitle: () => "Window viewer",
      getSingletonKey: () => singletonKey,
      destroy: jasmine.createSpy("destroy viewer"),
    };
  }

  function register(open, handlesItem = () => true) {
    registrations.add(
      workspace.addPathOpener({
        id: "window-route-viewer",
        label: "Window Viewer",
        canOpen: (uri) => uri === file,
        handlesItem,
        open,
      }),
    );
  }

  beforeEach(async () => {
    jasmine.useRealClock();
    workspace = lumine.workspace;
    jasmine.attachToDOM(workspace.getElement());
    registrations = new CompositeDisposable();
    mainPane = workspace.getMainWindow().getEditorContainer().getActivePane();
    auxiliary = await workspace.openEditorWindow({ show: false });
    anchor = auxiliary.getEditorContainer().getActivePane();
  });

  afterEach(async () => {
    registrations?.dispose();
    await workspace.discardEditorWindows();
  });

  it("reuses only in the requested window and leaves boolean search global", async () => {
    const main = await workspace.open(file, { pane: mainPane, opener: "text-editor" });
    const item = await workspace.open(file, local({ opener: "text-editor" }));
    expect(item).not.toBe(main);
    expect(workspace.paneForItem(item)).toBe(anchor);
    const beside = anchor.splitRight({ activate: false });

    expect(await workspace.open(file, local({ pane: beside, opener: "text-editor" }))).toBe(item);
    const mainOnly = await workspace.open(otherFile, { pane: mainPane, opener: "text-editor" });
    expect(
      await workspace.open(otherFile, {
        pane: beside,
        searchAllPanes: true,
        opener: "text-editor",
      }),
    ).toBe(mainOnly);
    expect(beside.getItems()).toEqual([]);
  });

  it("matches the requested opener in the window before routing a sibling split", async () => {
    const main = viewer(file);
    const localViewer = viewer(file);
    const open = jasmine.createSpy("window opener").and.returnValues(main, localViewer);
    register(open, (item) => item === main || item === localViewer);
    const opener = "window-route-viewer";
    await workspace.open(file, { pane: mainPane, opener });
    const incompatible = await workspace.open(file, local({ opener: "text-editor" }));

    const options = local({ split: "right", reuseSplitSibling: true, opener });
    expect(await workspace.open(file, options)).toBe(localViewer);
    const sibling = anchor.findRightmostSibling();
    expect(sibling).not.toBe(anchor);
    expect(workspace.paneForItem(localViewer)).toBe(sibling);
    expect(anchor.getItems()).toContain(incompatible);
    expect(await workspace.open(file, options)).toBe(localViewer);
    expect(open).toHaveBeenCalledTimes(2);
    expect(auxiliary.getEditorContainer().getPanes()).toEqual([anchor, sibling]);
  });

  for (const [direction, splitMethod, findSibling, opposite, findOpposite] of [
    ["right", "splitRight", "findRightmostSibling", "left", "findLeftmostSibling"],
    ["down", "splitDown", "findBottommostSibling", "up", "findTopmostSibling"],
  ]) {
    it(`reuses an existing ${direction} sibling and otherwise splits beside the same anchor`, async () => {
      const sibling = anchor[splitMethod]({ activate: false });
      mainPane.activate();
      const item = await workspace.open(file, local({ split: direction, reuseSplitSibling: true }));
      expect(workspace.paneForItem(item)).toBe(sibling);
      expect(anchor[findSibling]()).toBe(sibling);
      expect(auxiliary.getEditorContainer().getPanes()).toEqual([anchor, sibling]);

      const split = await workspace.open(
        otherFile,
        local({ split: opposite, reuseSplitSibling: true }),
      );
      expect(workspace.paneForItem(split)).toBe(anchor[findOpposite]());
      expect(workspace.paneForItem(split)).not.toBe(anchor);
      expect(auxiliary.getEditorContainer().getPanes()).toHaveSize(3);
      expect(workspace.getMainWindow().getEditorContainer().getPanes()).toEqual([mainPane]);
    });
  }

  it("preserves explicit force-new splits with either window-local or boolean search", async () => {
    const original = await workspace.open(file, local());
    const next = await workspace.open(file, local({ split: "right" }));
    const legacy = await workspace.open(file, local({ searchAllPanes: true, split: "right" }));

    expect(new Set([original, next, legacy]).size).toBe(3);
    expect(auxiliary.getEditorContainer().getPanes()).toHaveSize(3);
    expect(workspace.paneForItem(original)).toBe(anchor);
    expect(workspace.paneForItem(next)).not.toBe(anchor);
    expect(workspace.paneForItem(legacy)).not.toBe(workspace.paneForItem(next));
  });

  it("refuses an item or singleton already owned by another window", async () => {
    const existing = viewer(file, "window-route-singleton");
    await workspace.open(existing, { pane: mainPane });
    const selected = await workspace.open(otherFile, { pane: mainPane });
    const candidate = viewer(file, "window-route-singleton");
    const open = jasmine.createSpy("window opener").and.returnValues(existing, candidate);
    register(open);
    const activate = spyOn(mainPane, "activate").and.callThrough();

    expect(await workspace.open(existing, local())).toBeUndefined();
    expect(await workspace.open(file, local({ opener: "window-route-viewer" }))).toBeUndefined();
    expect(await workspace.open(file, local({ opener: "window-route-viewer" }))).toBeUndefined();
    expect(open).toHaveBeenCalledTimes(2);
    expect(candidate.destroy).toHaveBeenCalledTimes(1);
    expect(existing.destroy).not.toHaveBeenCalled();
    expect(workspace.paneForItem(existing)).toBe(mainPane);
    expect(mainPane.getActiveItem()).toBe(selected);
    expect(activate).not.toHaveBeenCalled();
    expect(anchor.getItems()).toEqual([]);
  });

  it("cancels activation if the item is moved to another window during publication", async () => {
    const item = viewer(file);
    await workspace.open(item, local());
    const selected = await workspace.open(otherFile, { pane: mainPane });
    spyOn(workspace, "itemOpened").and.callFake(() => {
      anchor.removeItem(item, true, { preservePane: true });
      mainPane.addItem(item);
    });

    expect(await workspace.open(item, local())).toBeUndefined();
    expect(workspace.paneForItem(item)).toBe(mainPane);
    expect(mainPane.getActiveItem()).toBe(selected);
    expect(anchor.isDestroyed()).toBeFalse();
    expect(item.destroy).not.toHaveBeenCalled();
  });

  it("does not return a result that a did-open subscriber moves out of the window", async () => {
    const item = viewer(file);
    registrations.add(
      workspace.onDidOpen(({ item: opened }) => {
        if (opened !== item) return;
        anchor.removeItem(item, true, { preservePane: true });
        mainPane.addItem(item);
      }),
    );

    expect(await workspace.open(item, local())).toBeUndefined();
    expect(workspace.paneForItem(item)).toBe(mainPane);
    expect(item.destroy).not.toHaveBeenCalled();
  });

  it("requires an explicit pane and cancels an open whose requested pane closes", async () => {
    await expectAsync(workspace.open(file, { searchAllPanes: "window" })).toBeRejectedWithError(
      TypeError,
      /requires an explicit pane/,
    );
    const neighbor = anchor.splitRight({ activate: false });
    const lateViewer = viewer(file);
    const gate = Promise.withResolvers();
    const open = jasmine.createSpy("delayed opener").and.returnValue(gate.promise);
    register(open);
    const pending = workspace.open(file, local({ opener: "window-route-viewer" }));
    try {
      await conditionPromise(() => open.calls.any(), "the scoped opener to start");
      await anchor.destroy();
      expect(await workspace.open(file, local())).toBeUndefined();
    } finally {
      gate.resolve(lateViewer);
    }
    expect(await pending).toBeUndefined();
    await conditionPromise(() => lateViewer.destroy.calls.any(), "the late viewer to be discarded");
    expect(neighbor.getItems()).toEqual([]);
    expect(mainPane.getItems()).toEqual([]);
  });
});
