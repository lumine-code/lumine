const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const { isDeepStrictEqual } = require("node:util");
const { constant } = require("@lumine-code/underscore-plus");
const { copyableElement } = require("../../spec/helpers/pane-item-fixtures");
const path = require("path");
const { webUtils } = require("electron");
const { Disposable } = require("@lumine-code/event-kit");
const { MIME_PREFIX } = require("../../src/workspace-drop-manager");
const WorkspaceDropManager = require("../../src/workspace-drop-manager");

class TestDataTransfer {
  constructor() {
    this.data = new Map();
    this.files = [];
    this.items = [];
    this.dropEffect = "none";
    this.effectAllowed = "all";
    this.mode = "readwrite";
  }

  get types() {
    return [...this.data.keys()];
  }

  setData(type, value) {
    if (this.mode === "readwrite") this.data.set(type, value);
  }

  getData(type) {
    return this.mode === "protected" ? "" : this.data.get(type) || "";
  }

  clearData(type) {
    if (this.mode !== "readwrite") return;
    if (type == null) this.data.clear();
    else this.data.delete(type);
  }
}

function dragEvent(
  type,
  target,
  dataTransfer,
  { x = 50, y = 50, relatedTarget = null, dispatch = true } = {},
) {
  const event = new CustomEvent(type, { bubbles: true, cancelable: true });
  Object.defineProperties(event, {
    dataTransfer: { value: dataTransfer },
    clientX: { value: x },
    clientY: { value: y },
    relatedTarget: { value: relatedTarget },
  });
  if (dispatch) target.dispatchEvent(event);
  else {
    const eventPath = [];
    for (let element = target; element; element = element.parentElement) eventPath.push(element);
    Object.defineProperties(event, {
      target: { value: target },
      composedPath: { value: () => eventPath },
    });
  }
  return event;
}

describe("WorkspaceDropManager", () => {
  let manager, pane, paneElement, itemViews, disposables, nativePaths;

  beforeEach((t) => {
    manager = lumine.workspaceDrops;
    pane = lumine.workspace.getCenter().getActivePane();
    paneElement = pane.getElement();
    disposables = [];
    nativePaths = new WeakMap();
    t.mock.method(webUtils, "getPathForFile", (file) => nativePaths.get(file) ?? "");
    globalThis.attachToDOM(lumine.workspace.getElement());
    itemViews = paneElement.querySelector(":scope > .item-views");
    t.mock.method(
      itemViews,
      "getBoundingClientRect",
      constant({
        left: 0,
        top: 0,
        width: 120,
        height: 90,
      }),
    );
  });

  afterEach(() => {
    for (const disposable of disposables) disposable.dispose();
    manager.clearActiveClaim();
  });

  function nativeFile(filePath) {
    // Electron exposes dropped paths through webUtils rather than File.path.
    const file = {};
    nativePaths.set(file, filePath);
    return file;
  }

  it("writes one versioned offer that remains inspectable in protected mode", () => {
    const dataTransfer = new TestDataTransfer();
    dataTransfer.setData("text/plain", "/tmp/example.txt");
    const { token } = manager.createSession({ exact: "item" });

    const descriptor = manager.write(dataTransfer, {
      kind: "pane-item",
      token,
      effect: "move",
      allowedLocations: ["center"],
      source: { windowId: 42, paneId: 7, onlyItem: true },
      items: [{ uri: "/tmp/example.txt" }],
    });
    dataTransfer.mode = "protected";

    const customTypes = dataTransfer.types.filter((type) => type.startsWith(MIME_PREFIX));
    assert.equal(customTypes.length, 1);
    assert.partialDeepStrictEqual(manager.inspect(dataTransfer), {
      kind: "pane-item",
      effect: "move",
      token,
      allowedLocations: ["center"],
      source: { windowId: 42, paneId: 7, onlyItem: true },
    });
    assert.equal(manager.read(dataTransfer), null);
    assert.equal(dataTransfer.getData("text/plain"), "");

    dataTransfer.mode = "readonly";
    assert.deepEqual(manager.read(dataTransfer), descriptor);
    assert.equal(dataTransfer.getData("text/plain"), "/tmp/example.txt");
    void manager.rollback(token, "spec-cleanup");
  });

  it("ignores a malformed encoded offer instead of throwing during dragover", () => {
    const dataTransfer = new TestDataTransfer();
    dataTransfer.setData(`${MIME_PREFIX};v=1;k=%E0%A4%A`, "{}");
    dataTransfer.mode = "protected";

    assert.doesNotThrow(() => manager.inspect(dataTransfer));
    assert.equal(manager.inspect(dataTransfer), null);
  });

  it("returns the source callback result to a committing window", async (t) => {
    const listeners = new Map();
    const services = new Map();
    const serviceFor = (id) => {
      const service = {
        getId: () => id,
        onDidReceive(eventName, callback) {
          listeners.set(`${id}:${eventName}`, callback);
          return new Disposable(() => listeners.delete(`${id}:${eventName}`));
        },
        async broadcast(eventName, message) {
          for (const [otherId] of services) {
            if (otherId === id) continue;
            await listeners.get(`${otherId}:${eventName}`)?.(message);
          }
        },
      };
      services.set(id, service);
      return service;
    };
    const workspace = { element: null };
    const source = new WorkspaceDropManager({
      workspace,
      applicationDelegate: {},
      windowService: serviceFor(1),
    });
    const target = new WorkspaceDropManager({
      workspace,
      applicationDelegate: {},
      windowService: serviceFor(2),
    });
    source.initialize();
    target.initialize();
    const commit = t.mock.fn(() => false);
    const { token } = source.createSession({ exact: "item" }, { commit });

    assert.equal(await target.commit(token, { sourceWindowId: 1 }), false);
    assert.ok(
      commit.mock.calls.some((call) =>
        isDeepStrictEqual(call.arguments, [{ sourceWindowId: 1 }, { exact: "item" }]),
      ),
    );
    assert.equal(source.getSession(token), undefined);

    source.destroy();
    target.destroy();
  });

  it("reads acknowledged session data and releases aborted pending requests", async () => {
    const listeners = new Map();
    const serviceFor = (id) => ({
      getId: () => id,
      onDidReceive(name, callback) {
        listeners.set(`${id}:${name}`, callback);
        return new Disposable(() => listeners.delete(`${id}:${name}`));
      },
      async broadcast(name, message) {
        return listeners.get(`${id === 1 ? 2 : 1}:${name}`)?.(message);
      },
    });
    const source = new WorkspaceDropManager({
      workspace: {},
      applicationDelegate: {},
      windowService: serviceFor(1),
    });
    const target = new WorkspaceDropManager({
      workspace: {},
      applicationDelegate: {},
      windowService: serviceFor(2),
    });
    source.initialize();
    target.initialize();
    const { token } = source.createSession("retained", {
      read: ({ offset }, value) => ({ offset, value }),
    });
    try {
      assert.deepEqual(await target.readSessionData(token, { offset: 7 }, { sourceWindowId: 1 }), {
        offset: 7,
        value: "retained",
      });
      assert.equal(target.pendingSessionReads.size, 0);
      assert.equal(source.getSession(token), "retained");
      const controller = new AbortController();
      const pending = target.readSessionData(
        token,
        { offset: 8 },
        { sourceWindowId: 99, signal: controller.signal },
      );
      controller.abort(new Error("cancelled transfer"));
      await assert.rejects(pending, { message: "cancelled transfer" });
      assert.equal(target.pendingSessionReads.size, 0);
      assert.equal(source.getSession(token), "retained");
      await source.rollback(token, "done");
      await assert.rejects(target.readSessionData(token, {}, { sourceWindowId: 1 }), {
        message: /no longer available/,
      });
    } finally {
      source.destroy();
      target.destroy();
    }
  });

  it("commits a session against the exact object captured by its closure", async () => {
    const item = { id: "exact-item" };
    let committedItem;
    const { token } = manager.createSession(item, {
      commit: (_result, sessionItem) => (committedItem = sessionItem),
    });

    assert.equal(manager.getSession(token), item);
    assert.equal(await manager.commit(token, { targetWindowId: 2 }), true);
    assert.equal(committedItem, item);
    assert.equal(manager.getSession(token), undefined);
    assert.equal(await manager.commit(token), false);
  });

  it("continues destroying when a session rollback throws synchronously", () => {
    const isolatedManager = new WorkspaceDropManager({
      workspace: { element: null },
      applicationDelegate: {},
      windowService: {},
    });
    isolatedManager.createSession("item", {
      rollback: () => {
        throw new Error("synchronous rollback failure");
      },
    });

    assert.doesNotThrow(() => isolatedManager.destroy());
  });

  it("routes the complete event sequence and creates a split only during perform", async () => {
    pane.addItem(copyableElement("div"));
    const dataTransfer = new TestDataTransfer();
    manager.write(dataTransfer, {
      kind: "spec-item",
      effect: "move",
      allowedLocations: ["center"],
      source: { windowId: 999, paneId: 999 },
      items: [{ id: 1 }],
    });
    dataTransfer.mode = "protected";

    let perform;
    const performed = new Promise((resolve) => (perform = resolve));
    let createdPane;
    disposables.push(
      manager.addProvider(
        {
          propose: ({ offer }) => offer.kind === "spec-item" && { effect: "move" },
          prepareDrop: ({ descriptor }) => descriptor,
          perform: (context) => {
            createdPane = context.resolvePane();
            perform(context);
          },
        },
        { priority: 100 },
      ),
    );

    const enter = dragEvent("dragenter", itemViews, dataTransfer, { x: 110, y: 45 });
    const over = dragEvent("dragover", itemViews, dataTransfer, { x: 110, y: 45 });
    assert.equal(enter.defaultPrevented, true);
    assert.equal(over.defaultPrevented, true);
    assert.equal(dataTransfer.dropEffect, "move");
    assert.equal(manager.overlay.classList.contains("visible"), true);
    assert.equal(pane.getContainer().getPanes().length, 1);

    const ambiguousLeave = dragEvent("dragleave", itemViews, dataTransfer);
    assert.equal(ambiguousLeave.dataTransfer.dropEffect, "move");
    dragEvent("dragenter", itemViews, dataTransfer, { x: 110, y: 45 });

    dataTransfer.mode = "readonly";
    const drop = dragEvent("drop", itemViews, dataTransfer, { x: 110, y: 45 });
    const context = await performed;
    assert.equal(drop.defaultPrevented, true);
    assert.equal(context.candidateSplit, "right");
    assert.notEqual(createdPane, pane);
    assert.equal(pane.getContainer().getPanes().length, 2);
  });

  it("keeps the next drag preview through a retired leave frame and a late drop", async (t) => {
    const dataTransfer = new TestDataTransfer();
    manager.write(dataTransfer, { kind: "delayed-drop", items: [] });
    const completed = Promise.withResolvers();
    disposables.push(
      manager.addProvider({
        propose: ({ offer }) => offer.kind === "delayed-drop" && { effect: "copy" },
        perform: () => completed.promise,
      }),
    );
    const request = t.mock.method(window, "requestAnimationFrame");
    const pendingLeave = () => {
      manager.handleDragLeave(dragEvent("dragleave", itemViews, dataTransfer, { dispatch: false }));
      return request.mock.calls.at(-1).arguments[0];
    };
    dragEvent("dragover", itemViews, dataTransfer);
    const retired = pendingLeave();
    const dropping = manager.handleDrop(
      dragEvent("drop", itemViews, dataTransfer, { dispatch: false }),
    );

    dragEvent("dragenter", itemViews, dataTransfer);
    const next = manager.activeClaim;
    const leave = pendingLeave();
    retired(performance.now());
    assert.equal(manager.activeClaim, next);
    completed.resolve();
    await dropping;
    assert.equal(manager.activeClaim, next);
    assert.equal(manager.overlay.classList.contains("visible"), true);
    leave(performance.now());
    assert.equal(manager.activeClaim, null);
    assert.equal(manager.overlay.classList.contains("visible"), false);
  });

  it("creates a drop split without activating its empty context", async () => {
    const initialItem = copyableElement("div");
    const droppedItem = copyableElement("div");
    pane.addItem(initialItem);
    const observed = [];
    disposables.push(lumine.workspace.onDidChangeActivePaneItem((item) => observed.push(item)));
    const dataTransfer = new TestDataTransfer();
    manager.write(dataTransfer, {
      kind: "spec-item",
      effect: "copy",
      allowedLocations: ["center"],
      items: [{ id: 1 }],
    });
    let performed;
    const completion = new Promise((resolve) => (performed = resolve));
    disposables.push(
      manager.addProvider(
        {
          propose: ({ offer }) => offer.kind === "spec-item" && { effect: "copy" },
          perform: (context) => {
            const destination = context.resolvePane();
            assert.equal(lumine.workspace.getActivePane(), pane);
            assert.deepEqual(observed, []);
            destination.activateItem(droppedItem, { activatePane: true });
            performed(destination);
          },
        },
        { priority: 100 },
      ),
    );

    dragEvent("drop", itemViews, dataTransfer, { x: 110, y: 45 });
    const destination = await completion;
    assert.notEqual(destination, pane);
    assert.equal(lumine.workspace.getActivePane(), destination);
    assert.deepEqual(observed, [droppedItem]);
  });

  it("treats a registered target as a boundary when its providers reject the drag", () => {
    const target = document.createElement("div");
    paneElement.appendChild(target);
    disposables.push(manager.addTarget(target, { surface: "tab-bar" }, { priority: 100 }));
    const dataTransfer = new TestDataTransfer();
    manager.write(dataTransfer, {
      kind: "unsupported",
      allowedLocations: ["center"],
      items: [],
    });
    dataTransfer.mode = "protected";

    const event = dragEvent("dragover", target, dataTransfer);

    assert.equal(event.defaultPrevented, true);
    assert.equal(dataTransfer.dropEffect, "none");
    assert.equal(manager.overlay.classList.contains("visible"), false);
  });

  it("classifies native files asynchronously, opens files in a split and folders here", async (t) => {
    pane.addItem(copyableElement("div"));
    const filePath = path.join(
      require("node:path").resolve(__dirname, "../../spec"),
      "fixtures",
      "sample.js",
    );
    const directoryPath = path.join(
      require("node:path").resolve(__dirname, "../../spec"),
      "fixtures",
    );
    const dataTransfer = new TestDataTransfer();
    dataTransfer.files = [nativeFile(filePath), nativeFile(directoryPath)];
    dataTransfer.items = [
      { kind: "file", getAsEntry: () => ({ isFile: true }) },
      { kind: "file", getAsEntry: () => ({ isDirectory: true }) },
    ];
    let openedDirectories;
    const directoriesOpened = new Promise((resolve) => (openedDirectories = resolve));
    let finishOpeningFile;
    const openingFile = new Promise((resolve) => (finishOpeningFile = resolve));
    t.mock.method(lumine.workspace, "open", async (_filePath, { pane: targetPane }) => {
      await openingFile;
      const item = copyableElement("div");
      targetPane.addItem(item);
      return item;
    });
    t.mock.method(lumine.applicationDelegate, "open", (options) => {
      openedDirectories(options);
      return Promise.resolve();
    });

    dragEvent("dragover", itemViews, dataTransfer, { x: 110, y: 45 });
    assert.equal(manager.overlay.getBoundingClientRect().left, 60);
    assert.equal(pane.getContainer().getPanes().length, 1);
    dragEvent("drop", itemViews, dataTransfer, { x: 110, y: 45 });
    await conditionPromise(() => lumine.workspace.open.mock.callCount() === 1);
    assert.equal(pane.getContainer().getPanes().length, 1);

    finishOpeningFile();
    const directoryOptions = await directoriesOpened;

    assert.deepEqual(directoryOptions, { pathsToOpen: [directoryPath], here: true });
    const [openedPath, openOptions] = lumine.workspace.open.mock.calls.at(-1).arguments;
    assert.equal(openedPath, filePath);
    assert.equal(openOptions.split, "right");
    assert.equal(openOptions.activateItem, false);
    assert.equal(openOptions.activatePane, false);
    assert.equal(pane.getContainer().getPanes().length, 2);
  });

  it("opens a native folder in the current window without a drop preview", async (t) => {
    pane.addItem(copyableElement("div"));
    const directoryPath = path.join(
      require("node:path").resolve(__dirname, "../../spec"),
      "fixtures",
    );
    const fileDrag = new TestDataTransfer();
    fileDrag.items = [{ kind: "file", getAsEntry: () => ({ isFile: true }) }];
    dragEvent("dragover", itemViews, fileDrag, { x: 110, y: 45 });
    assert.equal(manager.overlay.classList.contains("visible"), true);
    assert.equal(manager.overlay.matches(":popover-open"), true);

    const dataTransfer = new TestDataTransfer();
    dataTransfer.files = [nativeFile(directoryPath)];
    dataTransfer.items = [{ kind: "file", getAsEntry: () => ({ isDirectory: true }) }];
    let openedDirectories;
    const directoriesOpened = new Promise((resolve) => (openedDirectories = resolve));
    t.mock.method(lumine.applicationDelegate, "open", (options) => {
      openedDirectories(options);
      return Promise.resolve();
    });

    dragEvent("dragover", itemViews, dataTransfer, { x: 110, y: 45 });
    assert.equal(manager.overlay.classList.contains("visible"), false);
    assert.equal(manager.overlay.matches(":popover-open"), false);
    dragEvent("drop", itemViews, dataTransfer, { x: 110, y: 45 });
    assert.deepEqual(await directoriesOpened, { pathsToOpen: [directoryPath], here: true });

    assert.equal(pane.getContainer().getPanes().length, 1);
  });

  it("opens a protected native folder here without a preview when entry details are hidden", async (t) => {
    pane.addItem(copyableElement("div"));
    const directoryPath = path.join(
      require("node:path").resolve(__dirname, "../../spec"),
      "fixtures",
    );
    const dataTransfer = new TestDataTransfer();
    dataTransfer.items = [{ kind: "file", webkitGetAsEntry: () => null }];
    dataTransfer.mode = "protected";
    t.mock.method(lumine.workspace, "open", () => {});
    t.mock.method(lumine.applicationDelegate, "open", async () => undefined);

    dragEvent("dragover", itemViews, dataTransfer, { x: 110, y: 45 });
    assert.equal(manager.overlay.classList.contains("visible"), false);
    assert.equal(manager.overlay.matches(":popover-open"), false);

    dataTransfer.mode = "readonly";
    dataTransfer.files = [nativeFile(directoryPath)];
    const dropping = manager.handleDrop(
      dragEvent("drop", itemViews, dataTransfer, { x: 110, y: 45, dispatch: false }),
    );
    dataTransfer.files = [];
    await dropping;

    assert.equal(lumine.workspace.open.mock.callCount(), 0);
    assert.deepEqual(
      lumine.applicationDelegate.open.mock.calls.map((call) => call.arguments),
      [
        [
          {
            pathsToOpen: [directoryPath],
            here: true,
          },
        ],
      ],
    );
    assert.deepEqual(pane.getContainer().getPanes(), [pane]);
    assert.equal(manager.overlay.matches(":popover-open"), false);
    assert.equal(manager.activeClaim, null);
  });

  it("snapshots protected native files before asynchronously opening them in a split", async (t) => {
    pane.addItem(copyableElement("div"));
    const filePath = path.join(
      require("node:path").resolve(__dirname, "../../spec"),
      "fixtures",
      "sample.js",
    );
    const dataTransfer = new TestDataTransfer();
    dataTransfer.items = [{ kind: "file", webkitGetAsEntry: () => null }];
    dataTransfer.mode = "protected";
    let finishOpeningFile;
    const openingFile = new Promise((resolve) => (finishOpeningFile = resolve));
    t.mock.method(lumine.workspace, "open", async (_filePath, { pane: targetPane }) => {
      await openingFile;
      const item = copyableElement("div");
      targetPane.addItem(item);
      return item;
    });
    t.mock.method(lumine.applicationDelegate, "open", () => {});

    dragEvent("dragover", itemViews, dataTransfer, { x: 110, y: 45 });
    assert.equal(manager.overlay.classList.contains("visible"), false);
    assert.equal(manager.overlay.matches(":popover-open"), false);
    dataTransfer.mode = "readonly";
    dataTransfer.files = [nativeFile(filePath)];
    const dropping = manager.handleDrop(
      dragEvent("drop", itemViews, dataTransfer, { x: 110, y: 45, dispatch: false }),
    );
    dataTransfer.files = [];
    await conditionPromise(() => lumine.workspace.open.mock.callCount() === 1);
    assert.deepEqual(pane.getContainer().getPanes(), [pane]);

    finishOpeningFile();
    await dropping;

    const [openedPath, openOptions] = lumine.workspace.open.mock.calls.at(-1).arguments;
    assert.equal(openedPath, filePath);
    assert.equal(openOptions.split, "right");
    assert.equal(pane.getContainer().getPanes().length, 2);
    assert.equal(lumine.applicationDelegate.open.mock.callCount(), 0);
    assert.equal(manager.activeClaim, null);
  });

  it("opens only file entries from a mixed tree-view descriptor", async (t) => {
    pane.addItem(copyableElement("div"));
    const filePath = path.join(
      require("node:path").resolve(__dirname, "../../spec"),
      "fixtures",
      "sample.js",
    );
    const directoryPath = path.join(
      require("node:path").resolve(__dirname, "../../spec"),
      "fixtures",
    );
    const dataTransfer = new TestDataTransfer();
    manager.write(dataTransfer, {
      kind: "tree-entries",
      effect: "copyMove",
      allowedLocations: ["center"],
      items: [
        { type: "file", path: filePath },
        { type: "directory", path: directoryPath },
      ],
    });
    dataTransfer.mode = "protected";
    t.mock.method(lumine.workspace, "open", async (_filePath, { pane: targetPane }) => {
      const item = copyableElement("div");
      targetPane.addItem(item);
      return item;
    });
    t.mock.method(lumine.applicationDelegate, "open", () => {});

    dragEvent("dragover", itemViews, dataTransfer, { x: 110, y: 45 });
    dataTransfer.mode = "readonly";
    dragEvent("drop", itemViews, dataTransfer, { x: 110, y: 45 });
    await conditionPromise(() => lumine.workspace.open.mock.callCount() === 1);

    assert.equal(lumine.workspace.open.mock.calls[0].arguments[0], filePath);
    assert.equal(lumine.applicationDelegate.open.mock.callCount(), 0);
  });

  it("materializes a tree-view split with its first opened item", async (t) => {
    pane.addItem(copyableElement("div"));
    const filePath = path.join(
      require("node:path").resolve(__dirname, "../../spec"),
      "fixtures",
      "sample.js",
    );
    const dataTransfer = new TestDataTransfer();
    manager.write(dataTransfer, {
      kind: "tree-entries",
      effect: "copyMove",
      allowedLocations: ["center"],
      items: [{ type: "file", path: filePath }],
    });
    dataTransfer.mode = "protected";
    const item = copyableElement("div");
    let finishOpeningFile;
    const openingFile = new Promise((resolve) => (finishOpeningFile = () => resolve(item)));
    const createItem = t.mock.method(lumine.workspace, "createItemForURI", () => openingFile);

    dragEvent("dragover", itemViews, dataTransfer, { x: 110, y: 45 });
    dataTransfer.mode = "readonly";
    dragEvent("drop", itemViews, dataTransfer, { x: 110, y: 45 });
    await conditionPromise(() => createItem.mock.callCount() === 1);

    assert.deepEqual(pane.getContainer().getPanes(), [pane]);

    finishOpeningFile();
    await conditionPromise(() => lumine.workspace.paneForItem(item) != null);

    const openedPane = lumine.workspace.paneForItem(item);
    assert.notEqual(openedPane, pane);
    assert.deepEqual(openedPane.getItems(), [item]);
    assert.equal(openedPane.getElement().querySelector(":scope > .item-views").children.length, 1);
  });

  it("keeps background opens in drop order in a new split", async (t) => {
    pane.addItem(copyableElement());
    const dataTransfer = new TestDataTransfer();
    const paths = ["one", "two", "three"].map((name) => `example://document/${name}`);
    manager.write(dataTransfer, {
      kind: "paths",
      items: paths.map((path) => ({ type: "file", path })),
    });
    const items = paths.map(() => copyableElement());
    t.mock.method(lumine.workspace, "createItemForURI", (uri) => items[paths.indexOf(uri)]);
    await manager.handleDrop(
      dragEvent("drop", itemViews, dataTransfer, { x: 110, y: 45, dispatch: false }),
    );
    const split = lumine.workspace.getCenter().getActivePane();
    assert.notEqual(split, pane);
    assert.deepEqual(split.getItems(), items);
    assert.equal(split.getActiveItem(), items[2]);
  });

  it("keeps the insertion slot when a drop reuses a tab before it", async (t) => {
    const [existing, first, last, added] = Array.from({ length: 4 }, () => copyableElement());
    pane.addItems([existing, first, last]);
    pane.activateItem(first);
    const dataTransfer = new TestDataTransfer();
    manager.write(dataTransfer, {
      kind: "tree-entries",
      items: ["existing.txt", "added.txt"].map((name) => ({
        type: "file",
        path: path.join(require("node:path").resolve(__dirname, "../../spec"), name),
      })),
    });
    t.mock.method(lumine.workspace, "open", (filePath) => {
      if (path.basename(filePath) === "existing.txt") return existing;
      pane.addItem(added);
      return added;
    });
    await manager.handleDrop(dragEvent("drop", itemViews, dataTransfer, { dispatch: false }));
    assert.deepEqual(pane.getItems(), [first, existing, added, last]);
  });

  it("rolls back a split when none of its dropped files can be opened", async (t) => {
    pane.addItem(copyableElement("div"));
    const filePath = path.join(
      require("node:path").resolve(__dirname, "../../spec"),
      "fixtures",
      "sample.js",
    );
    const dataTransfer = new TestDataTransfer();
    dataTransfer.files = [nativeFile(filePath)];
    dataTransfer.items = [{ kind: "file", getAsEntry: () => ({ isFile: true }) }];
    t.mock.method(lumine.workspace, "open", async () => null);
    t.mock.method(console, "error", () => {});

    dragEvent("dragover", itemViews, dataTransfer, { x: 110, y: 45 });
    dragEvent("drop", itemViews, dataTransfer, { x: 110, y: 45 });
    await conditionPromise(() => lumine.workspace.open.mock.callCount() === 1);
    await conditionPromise(() => pane.getContainer().getPanes().length === 1);

    assert.equal(pane.getContainer().getPanes().length, 1);
  });

  it("clears the active target even when session rollback fails", async (t) => {
    const dataTransfer = new TestDataTransfer();
    manager.write(dataTransfer, {
      kind: "rollback-failure",
      token: "remote-token",
      source: { windowId: lumine.window.getId() + 1 },
      items: [],
    });
    dataTransfer.mode = "protected";
    disposables.push(
      manager.addProvider(
        {
          propose: ({ offer }) => offer.kind === "rollback-failure" && { effect: "move" },
          prepareDrop: () => {
            throw new Error("drop failed");
          },
        },
        { priority: 100 },
      ),
    );
    t.mock.method(manager, "rollback", async () => {
      throw new Error("rollback failed");
    });
    t.mock.method(console, "error", () => {});

    dragEvent("dragover", itemViews, dataTransfer);
    dataTransfer.mode = "readonly";
    dragEvent("drop", itemViews, dataTransfer);
    await conditionPromise(() => manager.activeClaim == null);

    assert.equal(manager.overlay.classList.contains("visible"), false);
    assert.equal(
      console.error.mock.calls
        .map((call) => call.arguments)
        .some(([error]) => error.message === "rollback failed"),
      true,
    );
  });

  it("rebinds its capture lifecycle when the workspace element is reset", async () => {
    const previousElement = manager.element;

    await lumine.reset();

    const nextElement = lumine.workspace.getElement();
    globalThis.attachToDOM(nextElement);
    assert.equal(manager.element, nextElement);
    assert.notEqual(manager.element, previousElement);
    const nextPane = lumine.workspace.getCenter().getActivePane();
    const nextItemViews = nextPane.getElement().querySelector(":scope > .item-views");
    const dataTransfer = new TestDataTransfer();
    manager.write(dataTransfer, { kind: "after-reset", items: [] });
    dataTransfer.mode = "protected";
    disposables.push(
      manager.addProvider(
        { propose: ({ offer }) => offer.kind === "after-reset" && { effect: "copy" } },
        { priority: 100 },
      ),
    );

    const event = dragEvent("dragover", nextItemViews, dataTransfer);

    assert.equal(event.defaultPrevented, true);
    assert.equal(dataTransfer.dropEffect, "copy");
  });
});
