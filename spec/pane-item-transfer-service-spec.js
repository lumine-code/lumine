const path = require("path");
const fs = require("node:fs");
const { pathToFileURL } = require("node:url");
const { Disposable } = require("@lumine-code/event-kit");
const temp = require("@lumine-code/fs-temp").track();
const PaneItemTransferService = require("../src/pane-item-transfer-service");
const WorkspaceDropManager = require("../src/workspace-drop-manager");
const { conditionPromise } = require("./helpers/async-spec-helpers");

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
      resolvePane: jasmine.createSpy("resolvePane").and.returnValue(destination),
      ...overrides,
    };
  }

  beforeEach(async () => {
    delegate = { invokeApp: jasmine.createSpy("invokeApp").and.resolveTo(22) };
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
    spyOn(lumine.window, "focus").and.resolveTo();
  });

  afterEach(() => service.destroy());

  it("captures and moves a large local draft without calling its full text getter", () => {
    editor.setText("x".repeat(65537));
    spyOn(editor, "getText").and.throwError("must not flatten a transfer");
    const descriptor = scope.createTransfer(pane, editor);
    expect(descriptor.items[0].modifiedText).toBeUndefined();
    expect(descriptor.items[0].textTransfer).toEqual({ version: 1, length: 65537 });
    const record = lumine.workspaceDrops.getSession(descriptor.token);
    expect(scope.sourceIsCurrent(record)).toBeTrue();
    scope.moveLocalItem(context(), scope.prepareDrop(descriptor, targetPane));
    expect(lumine.workspace.paneForItem(editor)).toBe(targetPane);
  });

  it("receives a remote draft through bounded acknowledged chunks before source commit", async () => {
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
    const reads = spyOn(lumine.workspaceDrops, "readSessionData").and.callFake(
      async (_token, { offset }) => {
        expect(pending).toBeFalse();
        pending = true;
        await new Promise(setImmediate);
        pending = false;
        return { offset, text: text.slice(offset, offset + 65536), length: text.length };
      },
    );
    const commit = spyOn(lumine.workspaceDrops, "commit").and.callFake(async () => {
      expect(targetPane.getItems()[0].getText()).toBe(text);
      return true;
    });

    const result = await scope.performDrop(context(), scope.prepareDrop(descriptor, targetPane));

    expect(result.item.getText()).toBe(text);
    expect(reads.calls.count()).toBe(3);
    expect(commit).toHaveBeenCalledTimes(1);
  });

  it("rolls back an incomplete chunk transfer without committing the source", async () => {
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
    spyOn(lumine.workspaceDrops, "readSessionData").and.resolveTo({
      offset: 0,
      text: "",
      length: 70000,
    });
    const commit = spyOn(lumine.workspaceDrops, "commit");
    spyOn(lumine.workspaceDrops, "rollback").and.resolveTo(true);
    await expectAsync(
      scope.performDrop(context(), scope.prepareDrop(descriptor, targetPane)),
    ).toBeRejectedWithError(/incomplete/);
    expect(targetPane.getItems().length).toBe(0);
    expect(commit).not.toHaveBeenCalled();
  });

  it("preserves edits made at the target while remote text is arriving", async () => {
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
    spyOn(lumine.workspaceDrops, "readSessionData").and.callFake(async () => {
      targetPane.getItems()[0].setText("target user edit");
      return { offset: 0, text: "x", length: 1 };
    });
    const commit = spyOn(lumine.workspaceDrops, "commit");
    spyOn(lumine.workspaceDrops, "rollback").and.resolveTo(true);
    await expectAsync(
      scope.performDrop(context(), scope.prepareDrop(descriptor, targetPane)),
    ).toBeRejectedWithError(/target item changed/);
    expect(targetPane.getItems()[0].getText()).toBe("target user edit");
    expect(commit).not.toHaveBeenCalled();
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

    expect(descriptor).toEqual(
      jasmine.objectContaining({
        kind: "pane-item",
        effect: "move",
        allowedLocations: ["center"],
        source: { windowId: lumine.window.getId(), paneId: pane.id, onlyItem: true },
      }),
    );
    expect(descriptor.items[0]).toEqual(
      jasmine.objectContaining({
        uri: "",
        modifiedText: "unsaved source",
        textEditorState: editor.serializeViewState(),
      }),
    );
    expect(lumine.workspaceDrops.getSession(descriptor.token).item).toBe(editor);
  });

  it("moves the exact local item and publishes only the final destination activation", () => {
    const other = lumine.workspace.buildTextEditor();
    pane.addItem(other);
    const descriptor = scope.createTransfer(pane, editor);
    pane.moveItem(editor, 1);
    const activations = [];
    const subscription = lumine.workspace.onDidChangeActivePaneItem((item) =>
      activations.push(item),
    );
    const added = jasmine.createSpy("added");
    const addedSubscription = targetPane.onDidAddItem(added);
    const prepared = scope.prepareDrop(descriptor, targetPane);
    const result = scope.moveLocalItem(context(), prepared);

    expect(result).toEqual({ pane: targetPane, item: editor });
    expect(lumine.workspace.paneForItem(editor)).toBe(targetPane);
    expect(activations).toEqual([editor]);
    expect(added.calls.mostRecent().args[0].moved).toBe(true);
    expect(lumine.workspaceDrops.getSession(descriptor.token)).toBeUndefined();
    subscription.dispose();
    addedSubscription.dispose();
  });

  it("keeps current local content if the user edited after drag capture", () => {
    const descriptor = scope.createTransfer(pane, editor);
    editor.setText("new local content");
    const prepared = scope.prepareDrop(descriptor, targetPane);
    scope.moveLocalItem(context(), prepared);
    expect(editor.getText()).toBe("new local content");
    expect(lumine.workspace.paneForItem(editor)).toBe(targetPane);
  });

  it("does not reorder an item dropped on the center of its current pane", () => {
    const descriptor = scope.createTransfer(pane, editor);
    const dropContext = context(pane, { surface: "pane", candidateSplit: null });
    const prepared = scope.prepareDrop(descriptor, pane);
    expect(prepared.allowSplit).toBe(false);
    scope.moveLocalItem(dropContext, prepared);
    expect(dropContext.resolvePane).not.toHaveBeenCalled();
  });

  it("rejects a malformed or expired descriptor before a drop starts", () => {
    expect(scope.prepareDrop(remoteDescriptor({ token: "" }), pane)).toBeNull();
    expect(scope.prepareDrop(remoteDescriptor({ items: [] }), pane)).toBeNull();
    const descriptor = scope.createTransfer(pane, editor);
    scope.release(descriptor.token);
    expect(scope.prepareDrop(descriptor, pane)).toBeNull();
  });

  it("stages remote content and selections before committing and focuses afterwards", async () => {
    const state = editor.serializeViewState();
    const descriptor = remoteDescriptor({
      items: [{ type: "pane-item", uri: "", modifiedText: "remote text", textEditorState: state }],
    });
    let stagedItem;
    const commit = spyOn(lumine.workspaceDrops, "commit").and.callFake(async () => {
      stagedItem = targetPane.getItems()[0];
      expect(stagedItem.getText()).toBe("remote text");
      expect(stagedItem.serializeViewState().selections).toEqual(state.selections);
      expect(lumine.window.focus).not.toHaveBeenCalled();
      return true;
    });
    const added = jasmine.createSpy("added");
    const subscription = targetPane.onDidAddItem(added);
    const result = await scope.performDrop(context(), scope.prepareDrop(descriptor, targetPane));

    expect(result).toEqual({ pane: targetPane, item: stagedItem });
    expect(commit).toHaveBeenCalledOnceWith(descriptor.token, {
      sourceWindowId: descriptor.source.windowId,
    });
    expect(added.calls.mostRecent().args[0].transferred).toBe(true);
    expect(lumine.window.focus).toHaveBeenCalled();
    subscription.dispose();
  });

  it("rejects a dirty target URI before opening or overwriting it", async () => {
    const file = path.join(__dirname, "fixtures", "sample.js");
    const target = await lumine.workspace.open(file, { pane: targetPane });
    target.setText("independent target changes");
    const open = spyOn(lumine.workspace, "open").and.callThrough();
    const commit = spyOn(lumine.workspaceDrops, "commit").and.resolveTo(true);
    const descriptor = remoteDescriptor({
      items: [{ type: "pane-item", uri: file, modifiedText: "source changes" }],
    });

    await expectAsync(
      scope.performDrop(context(), scope.prepareDrop(descriptor, targetPane)),
    ).toBeRejectedWithError("The target window already has unsaved changes for this file");
    expect(target.getText()).toBe("independent target changes");
    expect(open).not.toHaveBeenCalled();
    expect(commit).not.toHaveBeenCalled();
  });

  it("finds a dirty file URL alias before enumerating or serializing other views", async () => {
    const file = path.join(__dirname, "fixtures", "sample.js");
    const target = await lumine.workspace.open(file, { pane: targetPane });
    target.setText("independent target changes");
    const scan = spyOn(lumine.workspace, "getPaneItems").and.callThrough();
    const serialize = spyOn(editor, "serializeViewState").and.callThrough();
    const state = spyOn(target, "getFileState").and.callThrough();
    const descriptor = remoteDescriptor({
      items: [{ type: "pane-item", uri: pathToFileURL(file).href, modifiedText: "incoming" }],
    });
    await expectAsync(
      scope.performDrop(context(), scope.prepareDrop(descriptor, targetPane)),
    ).toBeRejectedWithError(/already has unsaved changes/);
    expect(scan).not.toHaveBeenCalled();
    expect(serialize).not.toHaveBeenCalled();
    expect(state).toHaveBeenCalledTimes(1);
    expect(target.getText()).toBe("independent target changes");
  });

  it("protects the dirty item returned by an opener under a different URI", async () => {
    const uri = "lumine://staging-alias";
    editor.setText("keep local changes");
    const opener = lumine.workspace.addOpener((requested) =>
      requested === uri ? editor : undefined,
    );
    const commit = spyOn(lumine.workspaceDrops, "commit");
    const descriptor = remoteDescriptor({
      items: [{ type: "pane-item", uri, modifiedText: "incoming" }],
    });
    try {
      await expectAsync(
        scope.performDrop(context(), scope.prepareDrop(descriptor, targetPane)),
      ).toBeRejectedWithError(/already has unsaved changes/);
      expect(commit).not.toHaveBeenCalled();
      expect(editor.getText()).toBe("keep local changes");
      expect(lumine.workspace.paneForItem(editor)).toBe(pane);
    } finally {
      opener.dispose();
    }
  });

  it("keeps a new editor edited during the open notification", async () => {
    let opened;
    const listener = lumine.workspace.onDidOpen(({ item }) => {
      opened = item;
      item.setText("target user edit");
    });
    const commit = spyOn(lumine.workspaceDrops, "commit");
    const descriptor = remoteDescriptor();
    try {
      await expectAsync(
        scope.performDrop(context(), scope.prepareDrop(descriptor, targetPane)),
      ).toBeRejectedWithError(/already has unsaved changes/);
      expect(lumine.workspace.paneForItem(opened)).toBe(targetPane);
      expect(opened.getText()).toBe("target user edit");
      expect(commit).not.toHaveBeenCalled();
    } finally {
      listener.dispose();
    }
  });

  it("rolls back a split sharing a buffer introduced while the opener was pending", async () => {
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
    spyOn(lumine.workspaceDrops, "commit").and.callFake(async () => {
      expect(other.getText()).toBe("incoming");
      return false;
    });
    try {
      await expectAsync(
        scope.performDrop(context(), scope.prepareDrop(descriptor, targetPane)),
      ).toBeRejectedWithError(/source window rejected/);
      expect(other.isDestroyed()).toBeFalse();
      expect(other.getText()).toBe("");
      expect(other.getFileState()).toBe("unmodified");
      expect(targetPane.getItems()).toEqual([]);
    } finally {
      opener.dispose();
    }
  });

  it("keeps a concurrently mounted view returned by an opener after source rejection", async () => {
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
    spyOn(lumine.workspaceDrops, "commit").and.resolveTo(false);
    try {
      await expectAsync(
        scope.performDrop(context(), scope.prepareDrop(descriptor, targetPane)),
      ).toBeRejectedWithError(/source window rejected/);
      expect(lumine.workspace.paneForItem(other)).toBe(targetPane);
      expect(other.getText()).toBe("");
    } finally {
      opener.dispose();
    }
  });

  it("rejects a target moved away and back while chunks arrive", async () => {
    const file = path.join(__dirname, "fixtures", "sample.js");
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
    spyOn(lumine.workspaceDrops, "readSessionData").and.callFake(async () => {
      target.getBuffer().setPath(file + ".moved");
      target.getBuffer().setPath(file);
      return { offset: 0, text: "x", length: 1 };
    });
    const commit = spyOn(lumine.workspaceDrops, "commit");
    await expectAsync(
      scope.performDrop(context(), scope.prepareDrop(descriptor, targetPane)),
    ).toBeRejectedWithError(/target item changed/);
    expect(target.getText()).toBe(original);
    expect(lumine.workspace.paneForItem(target)).toBe(targetPane);
    expect(commit).not.toHaveBeenCalled();
  });

  it("restores an existing clean target after source rejection", async () => {
    const file = path.join(__dirname, "fixtures", "sample.js");
    const target = await lumine.workspace.open(file, { pane: targetPane });
    const originalText = target.getText();
    target.setSelectedBufferRange([
      [0, 1],
      [0, 3],
    ]);
    const originalState = target.serializeViewState();
    spyOn(lumine.workspaceDrops, "commit").and.resolveTo(false);
    const descriptor = remoteDescriptor({
      items: [{ type: "pane-item", uri: file, modifiedText: "source changes" }],
    });

    await expectAsync(
      scope.performDrop(context(), scope.prepareDrop(descriptor, targetPane)),
    ).toBeRejectedWithError("The source window rejected the pane item transfer");
    expect(target.getText()).toBe(originalText);
    expect(target.serializeViewState().selections).toEqual(originalState.selections);
    expect(lumine.workspace.paneForItem(target)).toBe(targetPane);
    target.undo();
    expect(target.getText()).toBe(originalText);
    expect(target.getFileState()).toBe("unmodified");
  });

  for (const action of [
    "without further navigation",
    "after a pixel scroll",
    "with a queued reveal",
  ]) {
    it(`restores the viewport after a rejected transfer ${action}`, async () => {
      jasmine.useRealClock();
      jasmine.attachToDOM(lumine.workspace.getElement());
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
      spyOn(lumine.workspaceDrops, "commit").and.callFake(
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
      const rejected = expectAsync(drop).toBeRejectedWithError(
        "The source window rejected the pane item transfer",
      );
      await conditionPromise(() => rejectTransfer);
      component.updateSync();
      expect(target.getFirstVisibleScreenRow()).toBe(130);
      let userTop;
      if (action === "after a pixel scroll") {
        userTop = element.getScrollTop() + 1.5;
        element.setScrollTop(userTop);
        component.updateSync();
        expect(target.getFirstVisibleScreenRow()).toBe(130);
      } else if (action === "with a queued reveal") {
        target.scrollToBufferPosition([180, 0], { mode: "center" });
      }

      rejectTransfer();
      await rejected;
      component.updateSync();
      expect(target.getText()).toBe(text);
      if (action === "with a queued reveal") {
        expect(component.getFirstVisibleRow()).toBeGreaterThan(165);
        expect(component.getLastVisibleRow()).toBeGreaterThan(180);
      } else {
        expect(element.getScrollTop()).toBeCloseTo(userTop ?? initialTop, 5);
      }
    });
  }

  it("removes a newly staged item after source rejection", async () => {
    spyOn(lumine.workspaceDrops, "commit").and.resolveTo(false);
    const descriptor = remoteDescriptor();
    await expectAsync(
      scope.performDrop(context(), scope.prepareDrop(descriptor, targetPane)),
    ).toBeRejectedWithError("The source window rejected the pane item transfer");
    expect(lumine.workspace.getTextEditors()).toEqual([editor]);
    expect(lumine.window.focus).not.toHaveBeenCalled();
  });

  it("restores the pre-transfer selection when reopening a reused target changes its cursor", async () => {
    const file = path.join(__dirname, "fixtures", "sample.js");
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
    spyOn(lumine.workspaceDrops, "commit").and.resolveTo(false);
    const descriptor = remoteDescriptor({
      items: [{ type: "pane-item", uri: file, modifiedText: "source changes" }],
    });
    try {
      await expectAsync(
        scope.performDrop(context(), scope.prepareDrop(descriptor, targetPane)),
      ).toBeRejectedWithError("The source window rejected the pane item transfer");
      expect(target.serializeViewState().selections).toEqual(originalState.selections);
    } finally {
      subscription.dispose();
    }
  });

  it("restores a clean buffer shared with an existing editor in another pane", async () => {
    const file = path.join(__dirname, "fixtures", "sample.js");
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
    expect(existing.getFileState()).toBe("unmodified");
    spyOn(lumine.workspaceDrops, "commit").and.callFake(async () => {
      expect(existing.getText()).toBe("remote source draft");
      return false;
    });
    const descriptor = remoteDescriptor({
      items: [{ type: "pane-item", uri: file, modifiedText: "remote source draft" }],
    });

    await expectAsync(
      scope.performDrop(context(), scope.prepareDrop(descriptor, targetPane)),
    ).toBeRejectedWithError("The source window rejected the pane item transfer");
    expect(existing.getText()).toBe(originalText);
    expect(existing.getFileState()).toBe("unmodified");
    expect(existing.isDestroyed()).toBe(false);
    expect(existing.serializeViewState().selections).toEqual(originalState.selections);
    expect(lumine.workspace.getTextEditors()).toEqual([editor, existing]);
    existing.undo();
    expect(existing.getText()).toBe(originalText);
    expect(existing.getFileState()).toBe("unmodified");
  });

  it("restores shared text when the staging view closes before source rejection", async () => {
    const file = path.join(__dirname, "fixtures", "sample.js");
    const existing = await lumine.workspace.open(file, { pane });
    const original = existing.getText();
    const descriptor = remoteDescriptor({
      items: [{ type: "pane-item", uri: file, modifiedText: "incoming" }],
    });
    spyOn(lumine.workspaceDrops, "commit").and.callFake(async () => {
      expect(existing.getText()).toBe("incoming");
      targetPane.itemAtIndex(0).destroy();
      return false;
    });
    await expectAsync(
      scope.performDrop(context(), scope.prepareDrop(descriptor, targetPane)),
    ).toBeRejectedWithError(/source window rejected/);
    expect(existing.getText()).toBe(original);
    expect(existing.getFileState()).toBe("unmodified");
  });

  it("rolls back a staged edit if restoring the incoming view throws", async () => {
    const file = path.join(__dirname, "fixtures", "sample.js");
    const target = await lumine.workspace.open(file, { pane: targetPane });
    const original = target.getText();
    const restore = target.restoreViewState.bind(target);
    const state = target.serializeViewState();
    spyOn(target, "restoreViewState").and.callFake((incoming) => {
      if (incoming === state) throw new Error("view failed");
      return restore(incoming);
    });
    const commit = spyOn(lumine.workspaceDrops, "commit");
    const descriptor = remoteDescriptor({
      items: [{ type: "pane-item", uri: file, modifiedText: "incoming", textEditorState: state }],
    });
    await expectAsync(
      scope.performDrop(context(), scope.prepareDrop(descriptor, targetPane)),
    ).toBeRejectedWithError("view failed");
    expect(commit).not.toHaveBeenCalled();
    expect(target.getText()).toBe(original);
    expect(target.getFileState()).toBe("unmodified");
  });

  for (const shared of [false, true]) {
    it(`restores unchanged selections despite layout anchor drift in a ${shared ? "shared" : "reused"} target`, async () => {
      const file = path.join(__dirname, "fixtures", "sample.js");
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
      spyOn(existing, "serializeViewState").and.callFake(() => {
        const state = serialize();
        if (layoutChanged) {
          // A component's first layout can change its anchor representation
          // without any cursor movement or change to the logical scroll row.
          state.scrollAnchor = { type: "row", bufferPosition: [0, 0], offset: 17 };
        }
        return state;
      });
      let resolveCommit;
      spyOn(lumine.workspaceDrops, "commit").and.returnValue(
        new Promise((resolve) => {
          resolveCommit = resolve;
        }),
      );
      const descriptor = remoteDescriptor({
        items: [{ type: "pane-item", uri: file, modifiedText: "remote source draft" }],
      });
      const result = scope.performDrop(context(), scope.prepareDrop(descriptor, targetPane));
      await conditionPromise(() => lumine.workspaceDrops.commit.calls.any());
      const staged = serialize();
      layoutChanged = true;
      expect(existing.serializeViewState().selections).toEqual(staged.selections);
      expect(existing.serializeViewState().scrollAnchor).not.toEqual(staged.scrollAnchor);
      resolveCommit(false);
      await expectAsync(result).toBeRejectedWithError(
        "The source window rejected the pane item transfer",
      );
      expect(serialize().selections).toEqual(originalState.selections);
      expect(serialize().scrollTopRow).toBe(originalState.scrollTopRow);
    });

    it(`preserves cursor changes made while a ${shared ? "shared" : "reused"} target awaits a rejected commit`, async () => {
      const file = path.join(__dirname, "fixtures", "sample.js");
      const existing = await lumine.workspace.open(file, { pane: shared ? pane : targetPane });
      const originalText = existing.getText();
      existing.setSelectedBufferRange([
        [1, 1],
        [2, 2],
      ]);
      let resolveCommit;
      spyOn(lumine.workspaceDrops, "commit").and.returnValue(
        new Promise((resolve) => {
          resolveCommit = resolve;
        }),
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
      await conditionPromise(() => lumine.workspaceDrops.commit.calls.any());
      existing.setSelectedBufferRange(
        [
          [0, 1],
          [0, 3],
        ],
        { reversed: true },
      );
      const userState = existing.serializeViewState();
      resolveCommit(false);
      await expectAsync(result).toBeRejectedWithError(
        "The source window rejected the pane item transfer",
      );
      expect(existing.getText()).toBe(originalText);
      expect(existing.serializeViewState().selections).toEqual(userState.selections);
      existing.undo();
      expect(existing.getText()).toBe(originalText);
    });
  }

  it("discards a late open when the target scope was disposed before commit", async () => {
    let resolveOpen;
    let opened;
    const originalOpen = lumine.workspace.open.bind(lumine.workspace);
    spyOn(lumine.workspace, "open").and.callFake(async (...args) => {
      opened = await originalOpen(...args);
      await new Promise((resolve) => {
        resolveOpen = resolve;
      });
      return opened;
    });
    const commit = spyOn(lumine.workspaceDrops, "commit").and.resolveTo(true);
    const descriptor = remoteDescriptor();
    const result = scope.performDrop(context(), scope.prepareDrop(descriptor, targetPane));
    await conditionPromise(() => resolveOpen);
    scope.dispose();
    resolveOpen();
    await expectAsync(result).toBeRejectedWithError("The pane item transfer was cancelled");
    expect(opened.isDestroyed()).toBe(true);
    expect(commit).not.toHaveBeenCalled();
  });

  it("rejects a destination destroyed while its opener is pending", async () => {
    let resolveOpen;
    const created = lumine.workspace.buildTextEditor();
    pane.addItem(created);
    spyOn(lumine.workspace, "open").and.returnValue(
      new Promise((resolve) => {
        resolveOpen = resolve;
      }),
    );
    const commit = spyOn(lumine.workspaceDrops, "commit").and.resolveTo(true);
    const descriptor = remoteDescriptor();
    const result = scope.performDrop(context(), scope.prepareDrop(descriptor, targetPane));
    targetPane.destroy();
    resolveOpen(created);
    await expectAsync(result).toBeRejectedWithError("The destination pane is no longer available");
    expect(commit).not.toHaveBeenCalled();
    // This was an existing item before the opener, so cancellation preserves it.
    expect(created.isDestroyed()).toBe(false);
  });

  it("retains an accepted destination after disposal during commit, without focusing it", async () => {
    let resolveCommit;
    spyOn(lumine.workspaceDrops, "commit").and.returnValue(
      new Promise((resolve) => {
        resolveCommit = resolve;
      }),
    );
    const descriptor = remoteDescriptor();
    const result = scope.performDrop(context(), scope.prepareDrop(descriptor, targetPane));
    await conditionPromise(() => lumine.workspaceDrops.commit.calls.any());
    const staged = targetPane.getItems()[0];
    scope.dispose();
    resolveCommit(true);
    expect((await result).item).toBe(staged);
    expect(staged.isDestroyed()).toBe(false);
    expect(staged.getText()).toBe("source text");
    expect(lumine.window.focus).not.toHaveBeenCalled();
  });

  it("does not destroy a source edited after its content was captured", async () => {
    editor.setText("captured");
    const descriptor = scope.createTransfer(pane, editor);
    editor.setText("new source edits");
    expect(await lumine.workspaceDrops.commit(descriptor.token)).toBe(false);
    expect(editor.isDestroyed()).toBe(false);
    expect(editor.getText()).toBe("new source edits");
  });

  it("keeps the source after a rename round trip during remote commit", async () => {
    const file = path.join(__dirname, "fixtures", "sample.js");
    const source = await lumine.workspace.open(file, { pane });
    const descriptor = scope.createTransfer(pane, source);
    source.getBuffer().setPath(file + ".moved");
    source.getBuffer().setPath(file);
    expect(await lumine.workspaceDrops.commit(descriptor.token)).toBeFalse();
    expect(lumine.workspace.paneForItem(source)).toBe(pane);
  });

  it("rejects remote commit when a clean source file was removed without changing its text", async () => {
    const descriptor = scope.createTransfer(pane, editor);
    const originalText = editor.getText();
    spyOn(editor, "getFileState").and.returnValue("removed");

    expect(await lumine.workspaceDrops.commit(descriptor.token)).toBe(false);
    expect(editor.isDestroyed()).toBe(false);
    expect(editor.getText()).toBe(originalText);
    // A local move retains the live object, so its changed state remains safe.
    const localDescriptor = scope.createTransfer(pane, editor);
    editor.getFileState.and.returnValue("conflicted");
    scope.moveLocalItem(context(), scope.prepareDrop(localDescriptor, targetPane));
    expect(lumine.workspace.paneForItem(editor)).toBe(targetPane);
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
    expect(await result).toBe(false);
    expect(editor.isDestroyed()).toBe(false);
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
      expect(pane.isDestroyed()).toBe(!preserveSourcePane);
      resumeClose();

      expect(await result).toBe(false);
      expect(editor.isDestroyed()).toBe(false);
      expect(lumine.workspace.paneForItem(editor)).toBe(targetPane);
      expect(targetPane.getItems()).toEqual([editor]);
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

    expect(await result).toBe(true);
    expect(editor.isDestroyed()).toBe(true);
    expect(pane.getItems()).toEqual([other]);
    subscription.dispose();
  });

  it("keeps the source until a new window commits its staged copy", async () => {
    const result = scope.openInNewWindow(pane, editor);
    const descriptor = delegate.invokeApp.calls.mostRecent().args[1];
    expect(editor.isDestroyed()).toBe(false);
    expect(delegate.invokeApp).toHaveBeenCalledWith("openPaneItemInNewWindow", descriptor);
    expect(await lumine.workspaceDrops.commit(descriptor.token)).toBe(true);
    expect(await result).toEqual({ windowId: 22 });
    expect(editor.isDestroyed()).toBe(true);
  });

  it("keeps the source if creating the new window fails", async () => {
    delegate.invokeApp.and.rejectWith(new Error("window failed"));
    await expectAsync(scope.openInNewWindow(pane, editor)).toBeRejectedWithError("window failed");
    expect(editor.isDestroyed()).toBe(false);
    expect(scope.sessions.size).toBe(0);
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
      await expectAsync(sourceScope.openInNewWindow(pane, editor)).toBeRejectedWithError(
        "The source window rejected the pane item transfer",
      );
      expect(editor.isDestroyed()).toBe(false);
      expect(lumine.workspace.getTextEditors()).toEqual([editor]);
    } finally {
      veto.dispose();
      sourceService.destroy();
      targetService.destroy();
      sourceDrops.destroy();
      targetDrops.destroy();
    }
  });
});
