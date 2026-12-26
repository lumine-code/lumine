const { describe, mock, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const { CompositeDisposable } = require("@lumine-code/event-kit");

describe("Workspace window-local opening", () => {
  const file = path.join(
    require("node:path").resolve(__dirname, "../../spec"),
    "fixtures",
    "sample.js",
  );
  const otherFile = path.join(
    require("node:path").resolve(__dirname, "../../spec"),
    "fixtures",
    "sample.txt",
  );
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
      destroy: mock.fn(),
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
    workspace = lumine.workspace;
    globalThis.attachToDOM(workspace.getElement());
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
    assert.notEqual(item, main);
    assert.equal(workspace.paneForItem(item), anchor);
    const beside = anchor.splitRight({ activate: false });

    assert.equal(await workspace.open(file, local({ pane: beside, opener: "text-editor" })), item);
    const mainOnly = await workspace.open(otherFile, { pane: mainPane, opener: "text-editor" });
    assert.equal(
      await workspace.open(otherFile, {
        pane: beside,
        searchAllPanes: true,
        opener: "text-editor",
      }),
      mainOnly,
    );
    assert.deepEqual(beside.getItems(), []);
  });

  it("matches the requested opener in the window before routing a sibling split", async (t) => {
    const main = viewer(file);
    const localViewer = viewer(file);
    const open = t.mock.fn(
      (
        (values) => () =>
          values.shift()
      )([main, localViewer]),
    );
    register(open, (item) => item === main || item === localViewer);
    const opener = "window-route-viewer";
    await workspace.open(file, { pane: mainPane, opener });
    const incompatible = await workspace.open(file, local({ opener: "text-editor" }));

    const options = local({ split: "right", reuseSplitSibling: true, opener });
    assert.equal(await workspace.open(file, options), localViewer);
    const sibling = anchor.findRightmostSibling();
    assert.notEqual(sibling, anchor);
    assert.equal(workspace.paneForItem(localViewer), sibling);
    assert.ok(anchor.getItems().includes(incompatible));
    assert.equal(await workspace.open(file, options), localViewer);
    assert.equal(open.mock.callCount(), 2);
    assert.deepEqual(auxiliary.getEditorContainer().getPanes(), [anchor, sibling]);
  });

  for (const [direction, splitMethod, findSibling, opposite, findOpposite] of [
    ["right", "splitRight", "findRightmostSibling", "left", "findLeftmostSibling"],
    ["down", "splitDown", "findBottommostSibling", "up", "findTopmostSibling"],
  ]) {
    it(`reuses an existing ${direction} sibling and otherwise splits beside the same anchor`, async () => {
      const sibling = anchor[splitMethod]({ activate: false });
      mainPane.activate();
      const item = await workspace.open(file, local({ split: direction, reuseSplitSibling: true }));
      assert.equal(workspace.paneForItem(item), sibling);
      assert.equal(anchor[findSibling](), sibling);
      assert.deepEqual(auxiliary.getEditorContainer().getPanes(), [anchor, sibling]);

      const split = await workspace.open(
        otherFile,
        local({ split: opposite, reuseSplitSibling: true }),
      );
      assert.equal(workspace.paneForItem(split), anchor[findOpposite]());
      assert.notEqual(workspace.paneForItem(split), anchor);
      assert.equal(auxiliary.getEditorContainer().getPanes().length, 3);
      assert.deepEqual(workspace.getMainWindow().getEditorContainer().getPanes(), [mainPane]);
    });
  }

  it("preserves explicit force-new splits with either window-local or boolean search", async () => {
    const original = await workspace.open(file, local());
    const next = await workspace.open(file, local({ split: "right" }));
    const legacy = await workspace.open(file, local({ searchAllPanes: true, split: "right" }));

    assert.equal(new Set([original, next, legacy]).size, 3);
    assert.equal(auxiliary.getEditorContainer().getPanes().length, 3);
    assert.equal(workspace.paneForItem(original), anchor);
    assert.notEqual(workspace.paneForItem(next), anchor);
    assert.notEqual(workspace.paneForItem(legacy), workspace.paneForItem(next));
  });

  it("refuses an item or singleton already owned by another window", async (t) => {
    const existing = viewer(file, "window-route-singleton");
    await workspace.open(existing, { pane: mainPane });
    const selected = await workspace.open(otherFile, { pane: mainPane });
    const candidate = viewer(file, "window-route-singleton");
    const open = t.mock.fn(
      (
        (values) => () =>
          values.shift()
      )([existing, candidate]),
    );
    register(open);
    const activate = t.mock.method(mainPane, "activate");

    assert.equal(await workspace.open(existing, local()), undefined);
    assert.equal(await workspace.open(file, local({ opener: "window-route-viewer" })), undefined);
    assert.equal(await workspace.open(file, local({ opener: "window-route-viewer" })), undefined);
    assert.equal(open.mock.callCount(), 2);
    assert.equal(candidate.destroy.mock.callCount(), 1);
    assert.equal(existing.destroy.mock.callCount(), 0);
    assert.equal(workspace.paneForItem(existing), mainPane);
    assert.equal(mainPane.getActiveItem(), selected);
    assert.equal(activate.mock.callCount(), 0);
    assert.deepEqual(anchor.getItems(), []);
  });

  it("cancels activation if the item is moved to another window during publication", async (t) => {
    const item = viewer(file);
    await workspace.open(item, local());
    const selected = await workspace.open(otherFile, { pane: mainPane });
    t.mock.method(workspace, "itemOpened", () => {
      anchor.removeItem(item, true, { preservePane: true });
      mainPane.addItem(item);
    });

    assert.equal(await workspace.open(item, local()), undefined);
    assert.equal(workspace.paneForItem(item), mainPane);
    assert.equal(mainPane.getActiveItem(), selected);
    assert.equal(anchor.isDestroyed(), false);
    assert.equal(item.destroy.mock.callCount(), 0);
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

    assert.equal(await workspace.open(item, local()), undefined);
    assert.equal(workspace.paneForItem(item), mainPane);
    assert.equal(item.destroy.mock.callCount(), 0);
  });

  it("requires an explicit pane and cancels an open whose requested pane closes", async (t) => {
    await assert.rejects(
      workspace.open(file, { searchAllPanes: "window" }),
      (error) => error instanceof TypeError && /requires an explicit pane/.test(error.message),
    );
    const neighbor = anchor.splitRight({ activate: false });
    const lateViewer = viewer(file);
    const gate = Promise.withResolvers();
    const open = t.mock.fn(() => gate.promise);
    register(open);
    const pending = workspace.open(file, local({ opener: "window-route-viewer" }));
    try {
      await conditionPromise(() => open.mock.callCount() > 0, "the scoped opener to start");
      await anchor.destroy();
      assert.equal(await workspace.open(file, local()), undefined);
    } finally {
      gate.resolve(lateViewer);
    }
    assert.equal(await pending, undefined);
    await conditionPromise(
      () => lateViewer.destroy.mock.callCount() > 0,
      "the late viewer to be discarded",
    );
    assert.deepEqual(neighbor.getItems(), []);
    assert.deepEqual(mainPane.getItems(), []);
  });
});
