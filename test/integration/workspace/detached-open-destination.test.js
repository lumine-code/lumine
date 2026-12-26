const { describe, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
describe("Asynchronous document opening across windows", () => {
  afterEach(async () => {
    await lumine.workspace.discardEditorWindows();
  });

  it("keeps the original document window when focus changes during an opener", async () => {
    const workspace = lumine.workspace;
    attachToDOM(workspace.getElement());
    const originalPane = workspace.getMainWindow().getEditorContainer().getActivePane();
    const extra = await workspace.openEditorWindow({ show: false });
    originalPane.activate();
    let complete;
    let started;
    const openingStarted = new Promise((resolve) => {
      started = resolve;
    });
    const lease = workspace.addOpener((uri) => {
      if (uri !== "scan4://delayed-document") return;
      started();
      return new Promise((resolve) => {
        complete = resolve;
      });
    });
    const item = {
      element: document.createElement("div"),
      getTitle: () => "Delayed document",
      getURI: () => "scan4://delayed-document",
    };
    try {
      const opening = workspace.open("scan4://delayed-document");
      await openingStarted;
      extra.getEditorContainer().getActivePane().activate();
      complete(item);
      await opening;
      assert.equal(workspace.paneForItem(item), originalPane);
      assert.deepEqual(extra.getEditorContainer().getPaneItems(), []);
    } finally {
      lease.dispose();
    }
  });

  async function deferredOpening(options, during, itemOptions = {}) {
    const workspace = lumine.workspace;
    let complete;
    const lease = workspace.addOpener((uri) => {
      if (uri === "scan4://deferred") return new Promise((resolve) => (complete = resolve));
    });
    const item = {
      element: document.createElement("div"),
      getTitle: () => "Deferred item",
      ...itemOptions,
    };
    try {
      const opening = workspace.open("scan4://deferred", options);
      await conditionPromise(() => Boolean(complete));
      await during();
      complete(item);
      return { item, result: await opening };
    } finally {
      lease.dispose();
    }
  }

  it("keeps a split next to its original pane while an opener is pending", async () => {
    const workspace = lumine.workspace;
    const main = workspace.getMainWindow().getEditorContainer();
    const originalPane = main.getActivePane();
    const extra = await workspace.openEditorWindow({ show: false });
    originalPane.activate();
    const { item } = await deferredOpening({ split: "right" }, () =>
      extra.getEditorContainer().getActivePane().activate(),
    );
    assert.equal(workspace.paneForItem(item).getContainer(), main);
    assert.equal(main.getPanes().length, 2);
    assert.deepEqual(extra.getEditorContainer().getPaneItems(), []);
  });

  it("cancels and disposes the late result when its original window closes", async (t) => {
    const workspace = lumine.workspace;
    const extra = await workspace.openEditorWindow({ show: false });
    extra.getEditorContainer().getActivePane().activate();
    const destroy = t.mock.fn();
    const { item, result } = await deferredOpening({}, () => workspace.closeEditorWindow(extra), {
      destroy,
    });
    assert.equal(result, undefined);
    assert.equal(destroy.mock.callCount(), 1);
    assert.equal(workspace.paneForItem(item), undefined);
  });

  it("retains the target while waiting for persisted location preferences", async (t) => {
    const workspace = lumine.workspace;
    const originalPane = workspace.getCenter().getActivePane();
    const extra = await workspace.openEditorWindow({ show: false });
    originalPane.activate();
    let complete;
    const previous = workspace.enablePersistence;
    workspace.enablePersistence = true;
    t.mock.method(
      workspace.itemLocationStore,
      "load",
      () => new Promise((resolve) => (complete = resolve)),
    );
    const item = { element: document.createElement("div"), getTitle: () => "Preferences" };
    const lease = workspace.addOpener((uri) => {
      if (uri === "scan4://preferences") return item;
    });
    try {
      const opening = workspace.open("scan4://preferences");
      await conditionPromise(() => Boolean(complete));
      extra.getEditorContainer().getActivePane().activate();
      complete(undefined);
      await opening;
      assert.equal(workspace.paneForItem(item), originalPane);
    } finally {
      workspace.enablePersistence = previous;
      lease.dispose();
    }
  });

  it("honors an opener's dock location after the provisional center pane closes", async () => {
    const workspace = lumine.workspace;
    const originalPane = workspace.getCenter().getActivePane();
    originalPane.splitRight();
    originalPane.activate();
    const { item, result } = await deferredOpening({}, () => originalPane.destroy(), {
      getDefaultLocation: () => "right",
      getAllowedLocations: () => ["right"],
    });
    assert.equal(result, item);
    assert.equal(workspace.paneForItem(item), workspace.getRightDock().getActivePane());
  });
});
