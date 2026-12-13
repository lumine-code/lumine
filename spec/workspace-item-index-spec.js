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

  it("finds attached items and misses by URI or key without walking panes or other tabs", () => {
    const other = view("tool://other");
    const target = view("tool://target", "tool:main");
    pane.addItem(other);
    pane.addItem(target);
    const paths = spyOn(other, "getPath").and.callThrough();
    const uris = spyOn(other, "getURI").and.callThrough();
    const tabs = spyOn(pane, "getItems").and.callThrough();
    const panes = spyOn(workspace, "getPanes").and.callThrough();
    const items = spyOn(workspace, "getPaneItems").and.callThrough();
    for (let i = 0; i < 50; i++) {
      expect(workspace.getPaneItemForURI(target.uri)).toBe(target);
      expect(workspace.getPaneItemForSingletonKey(target.key)).toBe(target);
      expect(workspace.paneForURI(target.uri)).toBe(pane);
      expect(workspace.paneContainerForURI(target.uri)).toBe(workspace.getCenter());
      expect(workspace.getPaneItemForURI("tool://missing")).toBeUndefined();
      expect(workspace.getPaneItemsForURI(target.uri.toUpperCase())).toEqual([]);
    }
    for (const spy of [paths, uris, tabs, panes, items]) expect(spy).not.toHaveBeenCalled();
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
    expect(lookup()).toEqual([editor, preview, split]);
    lookup().splice(0);
    pane.moveItem(preview, 0);
    expect(workspace.getPaneItemForURI(file)).toBe(preview);
    pane.moveItemToPane(preview, right, 1);
    expect(lookup()).toEqual([editor, split, preview]);
    editor.getBuffer().setPath(file + ".moved");
    expect(lookup()).toEqual([preview]);
    expect(workspace.getPaneItemsForURI(file + ".moved")).toEqual([editor, split]);
    preview.destroy();
    expect(lookup()).toEqual([]);
    expect(workspace.getPaneItemForURI(alias.uri)).toBe(alias);
  });

  it("updates singleton and URI membership before delivery and ignores retired observers", () => {
    const item = view("tool://first", "tool:first");
    pane.addItem(item);
    const listener = workspace.onDidChangePaneItemURI(({ oldURI, newURI }) => {
      expect(oldURI).toBe("tool://first");
      expect(newURI).toBe("tool://second");
      expect(workspace.getPaneItemForURI(oldURI)).toBeUndefined();
      expect(workspace.getPaneItemForURI(newURI)).toBe(item);
      expect(workspace.getPaneItemForSingletonKey("tool:first")).toBeUndefined();
      expect(workspace.getPaneItemForSingletonKey("tool:second")).toBe(item);
    });
    try {
      item.uri = "tool://second";
      item.key = "tool:second";
      item.emitter.emit("uri");
      pane.removeItem(item, false);
      item.uri = "tool://third";
      item.emitter.emit("uri");
      expect(workspace.getPaneItemForSingletonKey(item.key)).toBeUndefined();
      expect(workspace.getPaneItemForURI(item.uri)).toBeUndefined();
      pane.addItem(item);
      expect(workspace.getPaneItemForURI(item.uri)).toBe(item);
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
        expect(workspace.getPaneItemsForURI("tool://old")).toEqual([]);
        expect(workspace.getPaneItemsForURI(doc.path)).toEqual(layout);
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
      expect(reads).toBeLessThanOrEqual(6 * views.length);
      expect(calls).toEqual(views);
    } finally {
      listener.dispose();
    }
  });

  it("releases valid observers when an optional hook returns no subscription", () => {
    const item = view("tool://optional");
    delete item.getSingletonKey;
    const dispose = jasmine.createSpy("dispose");
    item.onDidChangeURI = () => undefined;
    item.onDidChangePath = () => new Disposable(dispose);
    pane.addItem(item);
    pane.removeItem(item, false);
    expect(dispose).toHaveBeenCalledTimes(1);
    expect(workspace.getPaneItemsForURI(item.uri)).toEqual([]);
  });

  it("rejects an invalid subscription at registration and releases previous observers", () => {
    const item = view("tool://invalid");
    delete item.getSingletonKey;
    const dispose = jasmine.createSpy("dispose");
    item.onDidChangeURI = () => new Disposable(dispose);
    item.onDidChangePath = () => ({});
    expect(() => pane.addItem(item)).toThrowError(TypeError, "Expected a pane item disposable.");
    expect(dispose).toHaveBeenCalledTimes(1);
    expect(workspace.paneForItem(item)).toBeUndefined();
    expect(workspace.getPaneItemsForURI(item.uri)).toEqual([]);
  });

  it("releases a partially registered view when its path subscription fails", () => {
    const item = view("tool://broken");
    const dispose = jasmine.createSpy("dispose");
    item.onDidChangeURI = () => new Disposable(dispose);
    delete item.getSingletonKey;
    item.onDidChangePath = () => {
      throw new Error("failed path subscription");
    };
    expect(() => pane.addItem(item)).toThrowError("failed path subscription");
    expect(dispose).toHaveBeenCalledTimes(1);
    expect(workspace.paneForItem(item)).toBeUndefined();
    expect(workspace.getPaneItemsForURI(item.uri)).toEqual([]);
    delete item.onDidChangePath;
    pane.addItem(item);
    expect(workspace.getPaneItemsForURI(item.uri)).toEqual([item]);
  });
});
