const { describe, mock, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");
const fs = require("node:fs");
const { pathToFileURL } = require("node:url");
const { Disposable } = require("@lumine-code/event-kit");
const temp = require("@lumine-code/fs-temp").track();
const PaneItemTransferService = require("../../src/pane-item-transfer-service");
const WorkspaceDropManager = require("../../src/workspace-drop-manager");
const { conditionPromise } = require("../../spec/helpers/async-spec-helpers");

describe("PaneItemTransferService", () => {
  let service, scope, pane, targetPane, editor, delegate;

  function remoteDescriptor(overrides = {}) {
    return {
      kind: "pane-item",
      token: "remote-token",
      allowedLocations: ["center"],
      defaultLocation: "center",
      source: { windowId: lumine.window.getId() + 100, paneId: 8, onlyItem: true },
      items: [{ type: "pane-item", uri: "", fileState: "modified", modifiedText: "source text" }],
      ...overrides,
    };
  }

  function context(destination = targetPane, overrides = {}) {
    return {
      pane: destination,
      index: 0,
      surface: "tab-bar",
      resolvePane: mock.fn(() => destination),
      ...overrides,
    };
  }

  beforeEach(async (t) => {
    delegate = { invokeApp: t.mock.fn(async () => 22) };
    service = new PaneItemTransferService({
      workspace: lumine.workspace,
      workspaceDrops: lumine.workspaceDrops,
      windowService: lumine.window,
      applicationDelegate: delegate,
    });
    scope = service.createScope();
    pane = lumine.workspace.getActivePane();
    editor = await lumine.workspace.open("", { pane });
    targetPane = pane.splitRight({ activate: false });
    t.mock.method(lumine.window, "focus", async () => undefined);
  });

  afterEach(() => {
    return service.destroy();
  });

  it("captures and moves a large local draft without calling its full text getter", (t) => {
    editor.setText("x".repeat(65537));
    t.mock.method(editor, "getText", () => {
      throw new Error("must not flatten a transfer");
    });
    const descriptor = scope.createTransfer(pane, editor);
    assert.equal(descriptor.items[0].modifiedText, undefined);
    assert.deepEqual(descriptor.items[0].textTransfer, { version: 1, length: 65537 });
    const record = lumine.workspaceDrops.getSession(descriptor.token);
    assert.equal(scope.sourceIsCurrent(record), true);
    scope.moveLocalItem(context(), scope.prepareDrop(descriptor, targetPane));
    assert.equal(lumine.workspace.paneForItem(editor), targetPane);
  });

  it("receives a remote draft through bounded acknowledged chunks before source commit", async (t) => {
    const text = "😀\r\n" + "x".repeat(150000) + "\ud800";
    const descriptor = remoteDescriptor({
      items: [
        {
          type: "pane-item",
          uri: "",
          fileState: "modified",
          textTransfer: { version: 1, length: text.length },
        },
      ],
    });
    let pending = false;
    const reads = t.mock.method(
      lumine.workspaceDrops,
      "readSessionData",
      async (_token, { offset }) => {
        assert.equal(pending, false);
        pending = true;
        await new Promise(setImmediate);
        pending = false;
        return { offset, text: text.slice(offset, offset + 65536), length: text.length };
      },
    );
    const commit = t.mock.method(lumine.workspaceDrops, "commit", async () => {
      assert.equal(targetPane.getItems()[0].getText(), text);
      return true;
    });

    const result = await scope.performDrop(context(), scope.prepareDrop(descriptor, targetPane));

    assert.equal(result.item.getText(), text);
    assert.equal(reads.mock.callCount(), 3);
    assert.equal(commit.mock.callCount(), 1);
  });

  it("rolls back an incomplete chunk transfer without committing the source", async (t) => {
    const descriptor = remoteDescriptor({
      items: [
        {
          type: "pane-item",
          uri: "",
          fileState: "modified",
          textTransfer: { version: 1, length: 70000 },
        },
      ],
    });
    t.mock.method(lumine.workspaceDrops, "readSessionData", async () => ({
      offset: 0,
      text: "",
      length: 70000,
    }));
    const commit = t.mock.method(lumine.workspaceDrops, "commit", () => {});
    t.mock.method(lumine.workspaceDrops, "rollback", async () => true);
    await assert.rejects(scope.performDrop(context(), scope.prepareDrop(descriptor, targetPane)), {
      message: /incomplete/,
    });
    assert.equal(targetPane.getItems().length, 0);
    assert.equal(commit.mock.callCount(), 0);
  });

  it("preserves edits made at the target while remote text is arriving", async (t) => {
    const descriptor = remoteDescriptor({
      items: [
        {
          type: "pane-item",
          uri: "",
          fileState: "modified",
          textTransfer: { version: 1, length: 1 },
        },
      ],
    });
    t.mock.method(lumine.workspaceDrops, "readSessionData", async () => {
      targetPane.getItems()[0].setText("target user edit");
      return { offset: 0, text: "x", length: 1 };
    });
    const commit = t.mock.method(lumine.workspaceDrops, "commit", () => {});
    t.mock.method(lumine.workspaceDrops, "rollback", async () => true);
    await assert.rejects(scope.performDrop(context(), scope.prepareDrop(descriptor, targetPane)), {
      message: /target item changed/,
    });
    assert.equal(targetPane.getItems()[0].getText(), "target user edit");
    assert.equal(commit.mock.callCount(), 0);
  });

  it("captures an exact source item, content and view state in one descriptor", () => {
    editor.setText("unsaved source");
    editor.setSelectedBufferRange(
      [
        [0, 1],
        [0, 4],
      ],
      { reversed: true },
    );
    const descriptor = scope.createTransfer(pane, editor);

    assert.partialDeepStrictEqual(descriptor, {
      kind: "pane-item",
      effect: "move",
      allowedLocations: ["center"],
      source: { windowId: lumine.window.getId(), paneId: pane.id, onlyItem: true },
    });
    assert.partialDeepStrictEqual(descriptor.items[0], {
      uri: "",
      modifiedText: "unsaved source",
      textEditorState: editor.serializeViewState(),
    });
    assert.equal(lumine.workspaceDrops.getSession(descriptor.token).item, editor);
  });

  it("moves the exact local item and publishes only the final destination activation", (t) => {
    const other = lumine.workspace.buildTextEditor();
    pane.addItem(other);
    const descriptor = scope.createTransfer(pane, editor);
    pane.moveItem(editor, 1);
    const activations = [];
    const subscription = lumine.workspace.onDidChangeActivePaneItem((item) =>
      activations.push(item),
    );
    const added = t.mock.fn();
    const addedSubscription = targetPane.onDidAddItem(added);
    const prepared = scope.prepareDrop(descriptor, targetPane);
    const result = scope.moveLocalItem(context(), prepared);

    assert.deepEqual(result, { pane: targetPane, item: editor });
    assert.equal(lumine.workspace.paneForItem(editor), targetPane);
    assert.deepEqual(activations, [editor]);
    assert.equal(added.mock.calls.at(-1).arguments[0].moved, true);
    assert.equal(lumine.workspaceDrops.getSession(descriptor.token), undefined);
    subscription.dispose();
    addedSubscription.dispose();
  });

  it("keeps current local content if the user edited after drag capture", () => {
    const descriptor = scope.createTransfer(pane, editor);
    editor.setText("new local content");
    const prepared = scope.prepareDrop(descriptor, targetPane);
    scope.moveLocalItem(context(), prepared);
    assert.equal(editor.getText(), "new local content");
    assert.equal(lumine.workspace.paneForItem(editor), targetPane);
  });

  it("does not reorder an item dropped on the center of its current pane", () => {
    const descriptor = scope.createTransfer(pane, editor);
    const dropContext = context(pane, { surface: "pane", candidateSplit: null });
    const prepared = scope.prepareDrop(descriptor, pane);
    assert.equal(prepared.allowSplit, false);
    scope.moveLocalItem(dropContext, prepared);
    assert.equal(dropContext.resolvePane.mock.callCount(), 0);
  });

  it("rejects a malformed or expired descriptor before a drop starts", () => {
    assert.equal(scope.prepareDrop(remoteDescriptor({ token: "" }), pane), null);
    assert.equal(scope.prepareDrop(remoteDescriptor({ items: [] }), pane), null);
    const descriptor = scope.createTransfer(pane, editor);
    scope.release(descriptor.token);
    assert.equal(scope.prepareDrop(descriptor, pane), null);
  });

  it("stages remote content and selections before committing and focuses afterwards", async (t) => {
    const state = editor.serializeViewState();
    const descriptor = remoteDescriptor({
      items: [{ type: "pane-item", uri: "", modifiedText: "remote text", textEditorState: state }],
    });
    let stagedItem;
    const commit = t.mock.method(lumine.workspaceDrops, "commit", async () => {
      stagedItem = targetPane.getItems()[0];
      assert.equal(stagedItem.getText(), "remote text");
      assert.deepEqual(stagedItem.serializeViewState().selections, state.selections);
      assert.equal(lumine.window.focus.mock.callCount(), 0);
      return true;
    });
    const added = t.mock.fn();
    const subscription = targetPane.onDidAddItem(added);
    const result = await scope.performDrop(context(), scope.prepareDrop(descriptor, targetPane));

    assert.deepEqual(result, { pane: targetPane, item: stagedItem });
    assert.deepEqual(
      commit.mock.calls.map((call) => call.arguments),
      [
        [
          descriptor.token,
          {
            sourceWindowId: descriptor.source.windowId,
          },
        ],
      ],
    );
    assert.equal(added.mock.calls.at(-1).arguments[0].transferred, true);
    assert.notEqual(lumine.window.focus.mock.callCount(), 0);
    subscription.dispose();
  });

  it("rejects a dirty target URI before opening or overwriting it", async (t) => {
    const file = path.join(
      require("node:path").resolve(__dirname, "../../spec"),
      "fixtures",
      "sample.js",
    );
    const target = await lumine.workspace.open(file, { pane: targetPane });
    target.setText("independent target changes");
    const open = t.mock.method(lumine.workspace, "open");
    const commit = t.mock.method(lumine.workspaceDrops, "commit", async () => true);
    const descriptor = remoteDescriptor({
      items: [{ type: "pane-item", uri: file, modifiedText: "source changes" }],
    });

    await assert.rejects(scope.performDrop(context(), scope.prepareDrop(descriptor, targetPane)), {
      message: "The target window already has unsaved changes for this file",
    });
    assert.equal(target.getText(), "independent target changes");
    assert.equal(open.mock.callCount(), 0);
    assert.equal(commit.mock.callCount(), 0);
  });

  it("finds a dirty file URL alias before enumerating or serializing other views", async (t) => {
    const file = path.join(
      require("node:path").resolve(__dirname, "../../spec"),
      "fixtures",
      "sample.js",
    );
    const target = await lumine.workspace.open(file, { pane: targetPane });
    target.setText("independent target changes");
    const scan = t.mock.method(lumine.workspace, "getPaneItems");
    const serialize = t.mock.method(editor, "serializeViewState");
    const state = t.mock.method(target, "getFileState");
    const descriptor = remoteDescriptor({
      items: [{ type: "pane-item", uri: pathToFileURL(file).href, modifiedText: "incoming" }],
    });
    await assert.rejects(scope.performDrop(context(), scope.prepareDrop(descriptor, targetPane)), {
      message: /already has unsaved changes/,
    });
    assert.equal(scan.mock.callCount(), 0);
    assert.equal(serialize.mock.callCount(), 0);
    assert.equal(state.mock.callCount(), 1);
    assert.equal(target.getText(), "independent target changes");
  });

  it("protects the dirty item returned by an opener under a different URI", async (t) => {
    const uri = "lumine://staging-alias";
    editor.setText("keep local changes");
    const opener = lumine.workspace.addOpener((requested) =>
      requested === uri ? editor : undefined,
    );
    const commit = t.mock.method(lumine.workspaceDrops, "commit", () => {});
    const descriptor = remoteDescriptor({
      items: [{ type: "pane-item", uri, modifiedText: "incoming" }],
    });
    try {
      await assert.rejects(
        scope.performDrop(context(), scope.prepareDrop(descriptor, targetPane)),
        { message: /already has unsaved changes/ },
      );
      assert.equal(commit.mock.callCount(), 0);
      assert.equal(editor.getText(), "keep local changes");
      assert.equal(lumine.workspace.paneForItem(editor), pane);
    } finally {
      opener.dispose();
    }
  });

  it("keeps a new editor edited during the open notification", async (t) => {
    let opened;
    const listener = lumine.workspace.onDidOpen(({ item }) => {
      opened = item;
      item.setText("target user edit");
    });
    const commit = t.mock.method(lumine.workspaceDrops, "commit", () => {});
    const descriptor = remoteDescriptor();
    try {
      await assert.rejects(
        scope.performDrop(context(), scope.prepareDrop(descriptor, targetPane)),
        { message: /already has unsaved changes/ },
      );
      assert.equal(lumine.workspace.paneForItem(opened), targetPane);
      assert.equal(opened.getText(), "target user edit");
      assert.equal(commit.mock.callCount(), 0);
    } finally {
      listener.dispose();
    }
  });

  it("rolls back a split sharing a buffer introduced while the opener was pending", async (t) => {
    const uri = "lumine://staging-shared";
    const other = lumine.workspace.buildTextEditor();
    const opener = lumine.workspace.addOpener(async (requested) => {
      if (requested !== uri) return;
      await Promise.resolve();
      pane.addItem(other);
      return other.copy();
    });
    const descriptor = remoteDescriptor({
      items: [{ type: "pane-item", uri, modifiedText: "incoming" }],
    });
    t.mock.method(lumine.workspaceDrops, "commit", async () => {
      assert.equal(other.getText(), "incoming");
      return false;
    });
    try {
      await assert.rejects(
        scope.performDrop(context(), scope.prepareDrop(descriptor, targetPane)),
        { message: /source window rejected/ },
      );
      assert.equal(other.isDestroyed(), false);
      assert.equal(other.getText(), "");
      assert.equal(other.getFileState(), "unmodified");
      assert.deepEqual(targetPane.getItems(), []);
    } finally {
      opener.dispose();
    }
  });

  it("keeps a concurrently mounted view returned by an opener after source rejection", async (t) => {
    const uri = "lumine://staging-reuse";
    const other = lumine.workspace.buildTextEditor();
    const opener = lumine.workspace.addOpener((requested) => {
      if (requested !== uri) return;
      targetPane.addItem(other);
      return other;
    });
    const descriptor = remoteDescriptor({
      items: [{ type: "pane-item", uri, modifiedText: "incoming" }],
    });
    t.mock.method(lumine.workspaceDrops, "commit", async () => false);
    try {
      await assert.rejects(
        scope.performDrop(context(), scope.prepareDrop(descriptor, targetPane)),
        { message: /source window rejected/ },
      );
      assert.equal(lumine.workspace.paneForItem(other), targetPane);
      assert.equal(other.getText(), "");
    } finally {
      opener.dispose();
    }
  });

  it("rejects a target moved away and back while chunks arrive", async (t) => {
    const file = path.join(
      require("node:path").resolve(__dirname, "../../spec"),
      "fixtures",
      "sample.js",
    );
    const target = await lumine.workspace.open(file, { pane: targetPane });
    const original = target.getText();
    const descriptor = remoteDescriptor({
      items: [
        {
          type: "pane-item",
          uri: file,
          fileState: "modified",
          textTransfer: { version: 1, length: 1 },
        },
      ],
    });
    t.mock.method(lumine.workspaceDrops, "readSessionData", async () => {
      target.getBuffer().setPath(file + ".moved");
      target.getBuffer().setPath(file);
      return { offset: 0, text: "x", length: 1 };
    });
    const commit = t.mock.method(lumine.workspaceDrops, "commit", () => {});
    await assert.rejects(scope.performDrop(context(), scope.prepareDrop(descriptor, targetPane)), {
      message: /target item changed/,
    });
    assert.equal(target.getText(), original);
    assert.equal(lumine.workspace.paneForItem(target), targetPane);
    assert.equal(commit.mock.callCount(), 0);
  });

  it("restores an existing clean target after source rejection", async (t) => {
    const file = path.join(
      require("node:path").resolve(__dirname, "../../spec"),
      "fixtures",
      "sample.js",
    );
    const target = await lumine.workspace.open(file, { pane: targetPane });
    const originalText = target.getText();
    target.setSelectedBufferRange([
      [0, 1],
      [0, 3],
    ]);
    const originalState = target.serializeViewState();
    t.mock.method(lumine.workspaceDrops, "commit", async () => false);
    const descriptor = remoteDescriptor({
      items: [{ type: "pane-item", uri: file, modifiedText: "source changes" }],
    });

    await assert.rejects(scope.performDrop(context(), scope.prepareDrop(descriptor, targetPane)), {
      message: "The source window rejected the pane item transfer",
    });
    assert.equal(target.getText(), originalText);
    assert.deepEqual(target.serializeViewState().selections, originalState.selections);
    assert.equal(lumine.workspace.paneForItem(target), targetPane);
    target.undo();
    assert.equal(target.getText(), originalText);
    assert.equal(target.getFileState(), "unmodified");
  });

  for (const action of [
    "without further navigation",
    "after a pixel scroll",
    "with a queued reveal",
  ]) {
    it(`restores the viewport after a rejected transfer ${action}`, async (t) => {
      globalThis.attachToDOM(lumine.workspace.getElement());
      const file = path.join(temp.mkdirSync(), "long-file.txt");
      const text = Array.from({ length: 240 }, (_, row) => `source row-${row}`).join("\n");
      fs.writeFileSync(file, text);
      const target = await lumine.workspace.open(file, { pane: targetPane });
      targetPane.activateItem(target, { activatePane: true });
      const element = target.getElement();
      element.style.height = "300px";
      element.style.width = "620px";
      element.setUpdatedSynchronously(false);
      const component = element.getComponent();
      await new Promise((resolve) => requestAnimationFrame(resolve));
      component.didResize();
      component.updateSync();
      const initialTop = component.pixelPositionAfterBlocksForRow(45) + 1.25;
      element.setScrollTop(initialTop);
      component.updateSync();

      let rejectTransfer;
      t.mock.method(
        lumine.workspaceDrops,
        "commit",
        () =>
          new Promise((resolve) => {
            rejectTransfer = () => resolve(false);
          }),
      );
      const descriptor = remoteDescriptor({
        items: [
          {
            type: "pane-item",
            uri: file,
            modifiedText: text.replace("source", "modified"),
            textEditorState: {
              scrollTopRow: 130,
              scrollLeftColumn: 0,
              scrollAnchor: { type: "row", bufferPosition: [130, 0], offset: -1.25 },
            },
          },
        ],
      });
      const drop = scope.performDrop(context(), scope.prepareDrop(descriptor, targetPane));
      const rejected = assert.rejects(drop, {
        message: "The source window rejected the pane item transfer",
      });
      await conditionPromise(() => rejectTransfer);
      component.updateSync();
      assert.equal(target.getFirstVisibleScreenRow(), 130);
      let userTop;
      if (action === "after a pixel scroll") {
        userTop = element.getScrollTop() + 1.5;
        element.setScrollTop(userTop);
        component.updateSync();
        assert.equal(target.getFirstVisibleScreenRow(), 130);
      } else if (action === "with a queued reveal") {
        target.scrollToBufferPosition([180, 0], { mode: "center" });
      }

      rejectTransfer();
      await rejected;
      component.updateSync();
      assert.equal(target.getText(), text);
      if (action === "with a queued reveal") {
        assert.ok(component.getFirstVisibleRow() > 165);
        assert.ok(component.getLastVisibleRow() > 180);
      } else {
        assert.ok(Math.abs(element.getScrollTop() - (userTop ?? initialTop)) < 0.5 * 10 ** -5);
      }
    });
  }

  it("removes a newly staged item after source rejection", async (t) => {
    t.mock.method(lumine.workspaceDrops, "commit", async () => false);
    const descriptor = remoteDescriptor();
    await assert.rejects(scope.performDrop(context(), scope.prepareDrop(descriptor, targetPane)), {
      message: "The source window rejected the pane item transfer",
    });
    assert.deepEqual(lumine.workspace.getTextEditors(), [editor]);
    assert.equal(lumine.window.focus.mock.callCount(), 0);
  });

  it("restores the pre-transfer selection when reopening a reused target changes its cursor", async (t) => {
    const file = path.join(
      require("node:path").resolve(__dirname, "../../spec"),
      "fixtures",
      "sample.js",
    );
    const target = await lumine.workspace.open(file, { pane: targetPane });
    target.setSelectedBufferRange([
      [0, 1],
      [0, 3],
    ]);
    const originalState = target.serializeViewState();
    const subscription = lumine.workspace.onDidOpen(({ item }) => {
      if (item === target)
        item.setCursorBufferPosition(item.getBuffer().getEndPosition(), { autoscroll: false });
    });
    t.mock.method(lumine.workspaceDrops, "commit", async () => false);
    const descriptor = remoteDescriptor({
      items: [{ type: "pane-item", uri: file, modifiedText: "source changes" }],
    });
    try {
      await assert.rejects(
        scope.performDrop(context(), scope.prepareDrop(descriptor, targetPane)),
        { message: "The source window rejected the pane item transfer" },
      );
      assert.deepEqual(target.serializeViewState().selections, originalState.selections);
    } finally {
      subscription.dispose();
    }
  });

  it("restores a clean buffer shared with an existing editor in another pane", async (t) => {
    const file = path.join(
      require("node:path").resolve(__dirname, "../../spec"),
      "fixtures",
      "sample.js",
    );
    const existing = await lumine.workspace.open(file, { pane });
    const originalText = existing.getText();
    existing.setSelectedBufferRange(
      [
        [1, 1],
        [2, 2],
      ],
      { reversed: true },
    );
    const originalState = existing.serializeViewState();
    assert.equal(existing.getFileState(), "unmodified");
    t.mock.method(lumine.workspaceDrops, "commit", async () => {
      assert.equal(existing.getText(), "remote source draft");
      return false;
    });
    const descriptor = remoteDescriptor({
      items: [{ type: "pane-item", uri: file, modifiedText: "remote source draft" }],
    });

    await assert.rejects(scope.performDrop(context(), scope.prepareDrop(descriptor, targetPane)), {
      message: "The source window rejected the pane item transfer",
    });
    assert.equal(existing.getText(), originalText);
    assert.equal(existing.getFileState(), "unmodified");
    assert.equal(existing.isDestroyed(), false);
    assert.deepEqual(existing.serializeViewState().selections, originalState.selections);
    assert.deepEqual(lumine.workspace.getTextEditors(), [editor, existing]);
    existing.undo();
    assert.equal(existing.getText(), originalText);
    assert.equal(existing.getFileState(), "unmodified");
  });

  it("restores shared text when the staging view closes before source rejection", async (t) => {
    const file = path.join(
      require("node:path").resolve(__dirname, "../../spec"),
      "fixtures",
      "sample.js",
    );
    const existing = await lumine.workspace.open(file, { pane });
    const original = existing.getText();
    const descriptor = remoteDescriptor({
      items: [{ type: "pane-item", uri: file, modifiedText: "incoming" }],
    });
    t.mock.method(lumine.workspaceDrops, "commit", async () => {
      assert.equal(existing.getText(), "incoming");
      targetPane.itemAtIndex(0).destroy();
      return false;
    });
    await assert.rejects(scope.performDrop(context(), scope.prepareDrop(descriptor, targetPane)), {
      message: /source window rejected/,
    });
    assert.equal(existing.getText(), original);
    assert.equal(existing.getFileState(), "unmodified");
  });

  it("rolls back a staged edit if restoring the incoming view throws", async (t) => {
    const file = path.join(
      require("node:path").resolve(__dirname, "../../spec"),
      "fixtures",
      "sample.js",
    );
    const target = await lumine.workspace.open(file, { pane: targetPane });
    const original = target.getText();
    const restore = target.restoreViewState.bind(target);
    const state = target.serializeViewState();
    t.mock.method(target, "restoreViewState", (incoming) => {
      if (incoming === state) throw new Error("view failed");
      return restore(incoming);
    });
    const commit = t.mock.method(lumine.workspaceDrops, "commit", () => {});
    const descriptor = remoteDescriptor({
      items: [{ type: "pane-item", uri: file, modifiedText: "incoming", textEditorState: state }],
    });
    await assert.rejects(scope.performDrop(context(), scope.prepareDrop(descriptor, targetPane)), {
      message: "view failed",
    });
    assert.equal(commit.mock.callCount(), 0);
    assert.equal(target.getText(), original);
    assert.equal(target.getFileState(), "unmodified");
  });

  for (const shared of [false, true]) {
    it(`restores unchanged selections despite layout anchor drift in a ${shared ? "shared" : "reused"} target`, async (t) => {
      const file = path.join(
        require("node:path").resolve(__dirname, "../../spec"),
        "fixtures",
        "sample.js",
      );
      const existing = await lumine.workspace.open(file, { pane: shared ? pane : targetPane });
      existing.setSelectedBufferRange(
        [
          [1, 1],
          [2, 2],
        ],
        { reversed: true },
      );
      const originalState = existing.serializeViewState();
      const serialize = existing.serializeViewState.bind(existing);
      let layoutChanged = false;
      t.mock.method(existing, "serializeViewState", () => {
        const state = serialize();
        if (layoutChanged) {
          // A component's first layout can change its anchor representation
          // without any cursor movement or change to the logical scroll row.
          state.scrollAnchor = { type: "row", bufferPosition: [0, 0], offset: 17 };
        }
        return state;
      });
      let resolveCommit;
      t.mock.method(
        lumine.workspaceDrops,
        "commit",
        (
          (result) => () =>
            result
        )(
          new Promise((resolve) => {
            resolveCommit = resolve;
          }),
        ),
      );
      const descriptor = remoteDescriptor({
        items: [{ type: "pane-item", uri: file, modifiedText: "remote source draft" }],
      });
      const result = scope.performDrop(context(), scope.prepareDrop(descriptor, targetPane));
      await conditionPromise(() => lumine.workspaceDrops.commit.mock.callCount() > 0);
      const staged = serialize();
      layoutChanged = true;
      assert.deepEqual(existing.serializeViewState().selections, staged.selections);
      assert.notDeepEqual(existing.serializeViewState().scrollAnchor, staged.scrollAnchor);
      resolveCommit(false);
      await assert.rejects(result, {
        message: "The source window rejected the pane item transfer",
      });
      assert.deepEqual(serialize().selections, originalState.selections);
      assert.equal(serialize().scrollTopRow, originalState.scrollTopRow);
    });

    it(`preserves cursor changes made while a ${shared ? "shared" : "reused"} target awaits a rejected commit`, async (t) => {
      const file = path.join(
        require("node:path").resolve(__dirname, "../../spec"),
        "fixtures",
        "sample.js",
      );
      const existing = await lumine.workspace.open(file, { pane: shared ? pane : targetPane });
      const originalText = existing.getText();
      existing.setSelectedBufferRange([
        [1, 1],
        [2, 2],
      ]);
      let resolveCommit;
      t.mock.method(
        lumine.workspaceDrops,
        "commit",
        (
          (result) => () =>
            result
        )(
          new Promise((resolve) => {
            resolveCommit = resolve;
          }),
        ),
      );
      const descriptor = remoteDescriptor({
        items: [
          {
            type: "pane-item",
            uri: file,
            modifiedText: "remote draft with different lines\nsecond row",
          },
        ],
      });
      const result = scope.performDrop(context(), scope.prepareDrop(descriptor, targetPane));
      await conditionPromise(() => lumine.workspaceDrops.commit.mock.callCount() > 0);
      existing.setSelectedBufferRange(
        [
          [0, 1],
          [0, 3],
        ],
        { reversed: true },
      );
      const userState = existing.serializeViewState();
      resolveCommit(false);
      await assert.rejects(result, {
        message: "The source window rejected the pane item transfer",
      });
      assert.equal(existing.getText(), originalText);
      assert.deepEqual(existing.serializeViewState().selections, userState.selections);
      existing.undo();
      assert.equal(existing.getText(), originalText);
    });
  }

  it("discards a late open when the target scope was disposed before commit", async (t) => {
    let resolveOpen;
    let opened;
    const originalOpen = lumine.workspace.open.bind(lumine.workspace);
    t.mock.method(lumine.workspace, "open", async (...args) => {
      opened = await originalOpen(...args);
      await new Promise((resolve) => {
        resolveOpen = resolve;
      });
      return opened;
    });
    const commit = t.mock.method(lumine.workspaceDrops, "commit", async () => true);
    const descriptor = remoteDescriptor();
    const result = scope.performDrop(context(), scope.prepareDrop(descriptor, targetPane));
    await conditionPromise(() => resolveOpen);
    scope.dispose();
    resolveOpen();
    await assert.rejects(result, { message: "The pane item transfer was cancelled" });
    assert.equal(opened.isDestroyed(), true);
    assert.equal(commit.mock.callCount(), 0);
  });

  it("rejects a destination destroyed while its opener is pending", async (t) => {
    let resolveOpen;
    const created = lumine.workspace.buildTextEditor();
    pane.addItem(created);
    t.mock.method(
      lumine.workspace,
      "open",
      (
        (result) => () =>
          result
      )(
        new Promise((resolve) => {
          resolveOpen = resolve;
        }),
      ),
    );
    const commit = t.mock.method(lumine.workspaceDrops, "commit", async () => true);
    const descriptor = remoteDescriptor();
    const result = scope.performDrop(context(), scope.prepareDrop(descriptor, targetPane));
    targetPane.destroy();
    resolveOpen(created);
    await assert.rejects(result, { message: "The destination pane is no longer available" });
    assert.equal(commit.mock.callCount(), 0);
    // This was an existing item before the opener, so cancellation preserves it.
    assert.equal(created.isDestroyed(), false);
  });

  it("retains an accepted destination after disposal during commit, without focusing it", async (t) => {
    let resolveCommit;
    t.mock.method(
      lumine.workspaceDrops,
      "commit",
      (
        (result) => () =>
          result
      )(
        new Promise((resolve) => {
          resolveCommit = resolve;
        }),
      ),
    );
    const descriptor = remoteDescriptor();
    const result = scope.performDrop(context(), scope.prepareDrop(descriptor, targetPane));
    await conditionPromise(() => lumine.workspaceDrops.commit.mock.callCount() > 0);
    const staged = targetPane.getItems()[0];
    scope.dispose();
    resolveCommit(true);
    assert.equal((await result).item, staged);
    assert.equal(staged.isDestroyed(), false);
    assert.equal(staged.getText(), "source text");
    assert.equal(lumine.window.focus.mock.callCount(), 0);
  });

  it("does not destroy a source edited after its content was captured", async () => {
    editor.setText("captured");
    const descriptor = scope.createTransfer(pane, editor);
    editor.setText("new source edits");
    assert.equal(await lumine.workspaceDrops.commit(descriptor.token), false);
    assert.equal(editor.isDestroyed(), false);
    assert.equal(editor.getText(), "new source edits");
  });

  it("keeps the source after a rename round trip during remote commit", async () => {
    const file = path.join(
      require("node:path").resolve(__dirname, "../../spec"),
      "fixtures",
      "sample.js",
    );
    const source = await lumine.workspace.open(file, { pane });
    const descriptor = scope.createTransfer(pane, source);
    source.getBuffer().setPath(file + ".moved");
    source.getBuffer().setPath(file);
    assert.equal(await lumine.workspaceDrops.commit(descriptor.token), false);
    assert.equal(lumine.workspace.paneForItem(source), pane);
  });

  it("rejects remote commit when a clean source file was removed without changing its text", async (t) => {
    const descriptor = scope.createTransfer(pane, editor);
    const originalText = editor.getText();
    t.mock.method(editor, "getFileState", () => "removed");

    assert.equal(await lumine.workspaceDrops.commit(descriptor.token), false);
    assert.equal(editor.isDestroyed(), false);
    assert.equal(editor.getText(), originalText);
    // A local move retains the live object, so its changed state remains safe.
    const localDescriptor = scope.createTransfer(pane, editor);
    editor.getFileState.mock.mockImplementation(() => "conflicted");
    scope.moveLocalItem(context(), scope.prepareDrop(localDescriptor, targetPane));
    assert.equal(lumine.workspace.paneForItem(editor), targetPane);
  });

  it("checks source ownership after asynchronous close listeners", async () => {
    let resumeClose;
    const subscription = lumine.workspace.onWillDestroyPaneItem(
      () =>
        new Promise((resolve) => {
          resumeClose = resolve;
        }),
    );
    const descriptor = scope.createTransfer(pane, editor);
    const result = lumine.workspaceDrops.commit(descriptor.token);
    await conditionPromise(() => resumeClose);
    scope.dispose();
    resumeClose();
    assert.equal(await result, false);
    assert.equal(editor.isDestroyed(), false);
    subscription.dispose();
  });

  for (const preserveSourcePane of [false, true]) {
    it(`rejects remote commit after its item moves away from a ${preserveSourcePane ? "surviving" : "destroyed"} source pane`, async () => {
      lumine.config.set("core.destroyEmptyPanes", true);
      if (preserveSourcePane) pane.addItem(lumine.workspace.buildTextEditor());
      let resumeClose;
      const subscription = pane.onWillDestroyItem(
        () =>
          new Promise((resolve) => {
            resumeClose = resolve;
          }),
      );
      const descriptor = scope.createTransfer(pane, editor);
      const result = lumine.workspaceDrops.commit(descriptor.token);
      await conditionPromise(() => resumeClose);
      pane.moveItemToPane(editor, targetPane, 0);
      assert.equal(pane.isDestroyed(), !preserveSourcePane);
      resumeClose();

      assert.equal(await result, false);
      assert.equal(editor.isDestroyed(), false);
      assert.equal(lumine.workspace.paneForItem(editor), targetPane);
      assert.deepEqual(targetPane.getItems(), [editor]);
      subscription.dispose();
    });
  }

  it("allows remote commit after reordering the same source item within its pane", async () => {
    const other = lumine.workspace.buildTextEditor();
    pane.addItem(other);
    let resumeClose;
    const subscription = pane.onWillDestroyItem(
      () =>
        new Promise((resolve) => {
          resumeClose = resolve;
        }),
    );
    const descriptor = scope.createTransfer(pane, editor);
    const result = lumine.workspaceDrops.commit(descriptor.token);
    await conditionPromise(() => resumeClose);
    pane.moveItem(editor, 1);
    resumeClose();

    assert.equal(await result, true);
    assert.equal(editor.isDestroyed(), true);
    assert.deepEqual(pane.getItems(), [other]);
    subscription.dispose();
  });

  it("keeps the source until a new window commits its staged copy", async () => {
    const result = scope.openInNewWindow(pane, editor);
    const descriptor = delegate.invokeApp.mock.calls.at(-1).arguments[1];
    assert.equal(editor.isDestroyed(), false);
    assert.ok(
      delegate.invokeApp.mock.calls.some((call) =>
        require("node:util").isDeepStrictEqual(call.arguments, [
          "openPaneItemInNewWindow",
          descriptor,
        ]),
      ),
    );
    assert.equal(await lumine.workspaceDrops.commit(descriptor.token), true);
    assert.deepEqual(await result, { windowId: 22 });
    assert.equal(editor.isDestroyed(), true);
  });

  it("keeps the source if creating the new window fails", async () => {
    delegate.invokeApp.mock.mockImplementation(async () => {
      throw new Error("window failed");
    });
    await assert.rejects(scope.openInNewWindow(pane, editor), { message: "window failed" });
    assert.equal(editor.isDestroyed(), false);
    assert.equal(scope.sessions.size, 0);
  });

  it("uses core acknowledgement and source veto across two window transports", async () => {
    const listeners = new Map();
    const windowServiceFor = (id) => ({
      getId: () => id,
      onDidReceive(eventName, callback) {
        listeners.set(`${id}:${eventName}`, callback);
        return new Disposable(() => listeners.delete(`${id}:${eventName}`));
      },
      async broadcast(eventName, message) {
        for (const otherId of [1, 2]) {
          if (otherId !== id) await listeners.get(`${otherId}:${eventName}`)?.(message);
        }
      },
      focus: async () => {},
    });
    const sourceWindows = windowServiceFor(1);
    const targetWindows = windowServiceFor(2);
    const sourceDrops = new WorkspaceDropManager({ workspace: {}, windowService: sourceWindows });
    const targetDrops = new WorkspaceDropManager({ workspace: {}, windowService: targetWindows });
    sourceDrops.initialize();
    targetDrops.initialize();
    const sourceService = new PaneItemTransferService({
      workspace: lumine.workspace,
      workspaceDrops: sourceDrops,
      windowService: sourceWindows,
      applicationDelegate: {
        invokeApp: async (_action, descriptor) => {
          await targetService.acceptInitialTransfer(descriptor);
          return 2;
        },
      },
    });
    const targetService = new PaneItemTransferService({
      workspace: lumine.workspace,
      workspaceDrops: targetDrops,
      windowService: targetWindows,
    });
    const veto = lumine.workspace.onWillDestroyPaneItem(({ item, prevent }) => {
      if (item === editor) prevent();
    });
    const sourceScope = sourceService.createScope();
    try {
      await assert.rejects(sourceScope.openInNewWindow(pane, editor), {
        message: "The source window rejected the pane item transfer",
      });
      assert.equal(editor.isDestroyed(), false);
      assert.deepEqual(lumine.workspace.getTextEditors(), [editor]);
    } finally {
      veto.dispose();
      sourceService.destroy();
      targetService.destroy();
      sourceDrops.destroy();
      targetDrops.destroy();
    }
  });
});
