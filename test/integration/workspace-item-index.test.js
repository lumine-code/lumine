const { describe, beforeEach, it } = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const { Disposable, Emitter } = require("@lumine-code/event-kit");

describe("Workspace pane item lookup", () => {
  let workspace, pane;

  beforeEach(() => {
    workspace = lumine.workspace;
    pane = workspace.getCenter().getActivePane();
  });

  function view(uri, key) {
    const emitter = new Emitter();
    return {
      uri,
      key,
      element: document.createElement("div"),
      getTitle: () => "View",
      canCopy: () => false,
      emitter,
      getURI() {
        return this.uri;
      },
      getSingletonKey() {
        return this.key;
      },
      getPath() {
        return this.filePath;
      },
      onDidChangeURI: (fn) => emitter.on("uri", fn),
      onDidChangePath: (fn) => emitter.on("path", fn),
      onDidDestroy: (fn) => emitter.on("destroy", fn),
      destroy() {
        emitter.emit("destroy");
        emitter.dispose();
      },
    };
  }

  it("finds attached items and misses by URI or key without walking panes or other tabs", (t) => {
    const other = view("tool://other");
    const target = view("tool://target", "tool:main");
    pane.addItem(other);
    pane.addItem(target);
    const paths = t.mock.method(other, "getPath");
    const uris = t.mock.method(other, "getURI");
    const tabs = t.mock.method(pane, "getItems");
    const panes = t.mock.method(workspace, "getPanes");
    const items = t.mock.method(workspace, "getPaneItems");
    for (let i = 0; i < 50; i++) {
      assert.equal(workspace.getPaneItemForURI(target.uri), target);
      assert.equal(workspace.getPaneItemForSingletonKey(target.key), target);
      assert.equal(workspace.paneForURI(target.uri), pane);
      assert.equal(workspace.paneContainerForURI(target.uri), workspace.getCenter());
      assert.equal(workspace.getPaneItemForURI("tool://missing"), undefined);
      assert.deepEqual(workspace.getPaneItemsForURI(target.uri.toUpperCase()), []);
    }
    for (const spy of [paths, uris, tabs, panes, items]) assert.equal(spy.mock.callCount(), 0);
  });

  it("combines editors and custom views in live tab order and returns independent snapshots", () => {
    const file = path.join(lumine.getConfigDirPath(), "shared.txt");
    const editor = workspace.buildTextEditor();
    editor.getBuffer().setPath(file);
    const preview = view(file);
    const alias = view("preview://other");
    alias.filePath = file;
    pane.addItem(editor);
    pane.addItem(preview);
    pane.addItem(alias);
    const split = editor.copy();
    const right = pane.splitRight({ items: [split] });
    const lookup = () => workspace.getPaneItemsForURI(file);
    assert.deepEqual(lookup(), [editor, preview, split]);
    lookup().splice(0);
    pane.moveItem(preview, 0);
    assert.equal(workspace.getPaneItemForURI(file), preview);
    pane.moveItemToPane(preview, right, 1);
    assert.deepEqual(lookup(), [editor, split, preview]);
    editor.getBuffer().setPath(file + ".moved");
    assert.deepEqual(lookup(), [preview]);
    assert.deepEqual(workspace.getPaneItemsForURI(file + ".moved"), [editor, split]);
    preview.destroy();
    assert.deepEqual(lookup(), []);
    assert.equal(workspace.getPaneItemForURI(alias.uri), alias);
  });

  it("updates singleton and URI membership before delivery and ignores retired observers", () => {
    const item = view("tool://first", "tool:first");
    pane.addItem(item);
    const listener = workspace.onDidChangePaneItemURI(({ oldURI, newURI }) => {
      assert.equal(oldURI, "tool://first");
      assert.equal(newURI, "tool://second");
      assert.equal(workspace.getPaneItemForURI(oldURI), undefined);
      assert.equal(workspace.getPaneItemForURI(newURI), item);
      assert.equal(workspace.getPaneItemForSingletonKey("tool:first"), undefined);
      assert.equal(workspace.getPaneItemForSingletonKey("tool:second"), item);
    });
    try {
      item.uri = "tool://second";
      item.key = "tool:second";
      item.emitter.emit("uri");
      pane.removeItem(item, false);
      item.uri = "tool://third";
      item.emitter.emit("uri");
      assert.equal(workspace.getPaneItemForSingletonKey(item.key), undefined);
      assert.equal(workspace.getPaneItemForURI(item.uri), undefined);
      pane.addItem(item);
      assert.equal(workspace.getPaneItemForURI(item.uri), item);
    } finally {
      listener.dispose();
    }
  });

  it("updates every split by the first notification and reads shared views only linearly", () => {
    const doc = { path: "tool://old" };
    const views = Array.from({ length: 16 }, () => view(null));
    let reads = 0;
    for (const item of views) {
      item.getPaneItemDocument = () => doc;
      item.getURI = () => {
        reads++;
        return doc.path;
      };
      pane.addItem(item);
    }
    const layout = pane.getItems();
    const calls = [];
    const listener = workspace.onDidChangePaneItemURI(({ item }) => {
      if (!calls.length) {
        assert.deepEqual(workspace.getPaneItemsForURI("tool://old"), []);
        assert.deepEqual(workspace.getPaneItemsForURI(doc.path), layout);
      }
      calls.push(item);
    });
    try {
      reads = 0;
      doc.path = "tool://new";
      for (const item of views) {
        item.emitter.emit("uri");
        item.emitter.emit("path");
      }
      assert.ok(reads <= 6 * views.length);
      assert.deepEqual(calls, views);
    } finally {
      listener.dispose();
    }
  });

  it("releases valid observers when an optional hook returns no subscription", (t) => {
    const item = view("tool://optional");
    delete item.getSingletonKey;
    const dispose = t.mock.fn();
    item.onDidChangeURI = () => undefined;
    item.onDidChangePath = () => new Disposable(dispose);
    pane.addItem(item);
    pane.removeItem(item, false);
    assert.equal(dispose.mock.callCount(), 1);
    assert.deepEqual(workspace.getPaneItemsForURI(item.uri), []);
  });

  it("rejects an invalid subscription at registration and releases previous observers", (t) => {
    const item = view("tool://invalid");
    delete item.getSingletonKey;
    const dispose = t.mock.fn();
    item.onDidChangeURI = () => new Disposable(dispose);
    item.onDidChangePath = () => ({});
    assert.throws(
      () => pane.addItem(item),
      (error) => error instanceof TypeError && error.message === "Expected a pane item disposable.",
    );
    assert.equal(dispose.mock.callCount(), 1);
    assert.equal(workspace.paneForItem(item), undefined);
    assert.deepEqual(workspace.getPaneItemsForURI(item.uri), []);
  });

  it("releases a partially registered view when its path subscription fails", (t) => {
    const item = view("tool://broken");
    const dispose = t.mock.fn();
    item.onDidChangeURI = () => new Disposable(dispose);
    delete item.getSingletonKey;
    item.onDidChangePath = () => {
      throw new Error("failed path subscription");
    };
    assert.throws(() => pane.addItem(item), { message: "failed path subscription" });
    assert.equal(dispose.mock.callCount(), 1);
    assert.equal(workspace.paneForItem(item), undefined);
    assert.deepEqual(workspace.getPaneItemsForURI(item.uri), []);
    delete item.onDidChangePath;
    pane.addItem(item);
    assert.deepEqual(workspace.getPaneItemsForURI(item.uri), [item]);
  });
});
