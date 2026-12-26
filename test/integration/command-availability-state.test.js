const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
describe("command availability follows model state", () => {
  let registrations;
  beforeEach(() => {
    attachToDOM(lumine.workspace.getElement());
    registrations = [];
  });
  afterEach(() => registrations.forEach((entry) => entry.dispose()));

  it("keeps Save and Save As disabled without a saveable center item", async () => {
    const workspace = lumine.workspace.getElement();
    assert.equal(lumine.commands.canDispatch(workspace, "core:save"), false);
    assert.equal(lumine.commands.canDispatch(workspace, "core:save-as"), false);
    const editor = await lumine.workspace.open();
    editor.setReadOnly(true);
    assert.equal(lumine.commands.canDispatch(editor.getElement(), "core:paste"), false);
    assert.equal(lumine.commands.canDispatch(workspace, "core:save"), true);
    assert.equal(lumine.commands.canDispatch(workspace, "core:save-as"), true);
  });

  it("checks the file conflict when a deferred core:save is ready to write", async (t) => {
    lumine.config.set("core.promptOnSaveConflictedFile", true);
    const pane = lumine.workspace.getActivePane();
    const confirm = t.mock.method(
      pane.getContainer().getWindow(),
      "confirm",
      ((value) => () => {
        return Promise.resolve(value);
      })(0),
    );
    const pendingEdit = Promise.withResolvers();
    let fileState = "unmodified";
    const write = t.mock.fn();
    const item = {
      element: document.createElement("div"),
      getTitle: () => "Queued document",
      getURI: () => "custom://pending",
      getFileState: () => fileState,
      save: t.mock.fn(),
      saveWithPreflight: t.mock.fn(async (beforeSave) => {
        await pendingEdit.promise;
        await beforeSave();
        write();
      }),
    };
    pane.addItem(item);

    const saving = lumine.commands.dispatch(lumine.workspace.element, "core:save");
    assert.equal(item.saveWithPreflight.mock.callCount(), 1);
    assert.ok(!(confirm.mock.callCount() > 0));
    assert.ok(!(write.mock.callCount() > 0));
    fileState = "conflicted";
    pendingEdit.resolve();
    await assert.doesNotReject(saving);
    assert.equal(confirm.mock.callCount(), 1);
    assert.equal(write.mock.callCount(), 1);
    assert.ok(!(item.save.mock.callCount() > 0));
  });

  it("requires a path for copying and a known repository for Checkout HEAD", async () => {
    const editor = await lumine.workspace.open();
    assert.equal(lumine.commands.canDispatch(editor.getElement(), "editor:copy-path"), false);
    assert.equal(
      lumine.commands.canDispatch(editor.getElement(), "editor:checkout-head-revision"),
      false,
    );
    editor
      .getBuffer()
      .setPath(
        require("path").join(lumine.project.getPaths()[0] || process.cwd(), "availability.txt"),
      );
    assert.equal(lumine.commands.canDispatch(editor.getElement(), "editor:copy-path"), true);
  });

  it("publishes path, grammar, readonly and selection state without reading text", async (t) => {
    const editor = await lumine.workspace.open();
    await globalThis.flushMicrotasks();
    const changes = t.mock.fn();
    registrations.push(lumine.commands.onDidChange(changes));
    const text = t.mock.method(editor, "getText");
    editor.setReadOnly(true);
    await globalThis.flushMicrotasks();
    assert.ok(changes.mock.callCount() > 0);
    assert.ok(!(text.mock.callCount() > 0));
    changes.mock.resetCalls();
    editor.getBuffer().setPath(require("path").join(process.cwd(), "different-path.txt"));
    await globalThis.flushMicrotasks();
    assert.ok(changes.mock.callCount() > 0);
  });

  it("keeps local changes targeted and leaves registration changes global", (t) => {
    const changes = t.mock.fn();
    registrations.push(lumine.commands.onDidChange(changes));
    const target = document.createElement("div");
    lumine.commands.invalidateAvailability({ target });
    assert.ok(
      changes.mock.calls.some((call) =>
        require("node:util").isDeepStrictEqual(call.arguments, [{ target }]),
      ),
    );
    changes.mock.resetCalls();
    lumine.commands.invalidateAvailability();
    assert.ok(
      changes.mock.calls.some((call) =>
        require("node:util").isDeepStrictEqual(call.arguments, [undefined]),
      ),
    );
  });

  it("disables Save All in a native menu snapshot without listing empty panes", (t) => {
    registrations.push(lumine.menu.loadPlatformItems());
    const workspace = lumine.workspace;
    const container = workspace.getMainWindow().getEditorContainer();
    const scan = t.mock.method(container, "getPanes");
    const menu = lumine.menu.prepareNativeTemplate(workspace.getElement());
    const saveAll = menu
      .flatMap((row) => row.submenu ?? [])
      .find((row) => row.command === "window:save-all");
    assert.equal(saveAll.enabled, false);
    assert.ok(!(scan.mock.callCount() > 0));
  });

  it("invalidates Save All when a non-active custom pane item is added", async (t) => {
    const pane = lumine.workspace.getActivePane();
    await lumine.workspace.open();
    await globalThis.flushMicrotasks();
    const changes = t.mock.fn();
    registrations.push(lumine.commands.onDidChange(changes));
    const item = {
      element: document.createElement("div"),
      getTitle: () => "Custom modified document",
      getURI: () => "custom://modified",
      getFileState: () => "modified",
      save() {},
    };
    pane.addItem(item, { activateItem: false });
    await globalThis.flushMicrotasks();
    assert.ok(changes.mock.callCount() > 0);
    assert.equal(lumine.commands.canDispatch(lumine.workspace.element, "window:save-all"), true);
  });

  for (const command of ["window:save-all", "pane:save-items"]) {
    it(`honors delayed file conflict checks for pending changes through ${command}`, async (t) => {
      lumine.config.set("core.promptOnSaveConflictedFile", true);
      const pane = lumine.workspace.getActivePane();
      const target = command === "pane:save-items" ? pane.getElement() : lumine.workspace.element;
      const overwrite = command === "pane:save-items";
      const confirm = t.mock.method(
        pane.getContainer().getWindow(),
        "confirm",
        ((value) => () => {
          return Promise.resolve(value);
        })(overwrite ? 0 : 1),
      );
      const reportError = t.mock.method(pane, "handleSaveError", () => {});
      const pendingEdit = Promise.withResolvers();
      let fileState = "unmodified";
      let pending = true;
      const write = t.mock.fn();
      const item = {
        element: document.createElement("div"),
        getTitle: () => "Queued document",
        getURI: () => "custom://pending",
        getFileState: () => fileState,
        hasPendingChanges: () => pending,
        save: t.mock.fn(),
        savePendingChanges: t.mock.fn(async (beforeSave) => {
          await pendingEdit.promise;
          await beforeSave();
          write();
          fileState = "unmodified";
        }),
      };
      pane.addItem(item, { activateItem: false });

      assert.equal(lumine.commands.canDispatch(target, command), true);
      const saving = lumine.commands.dispatch(target, command);
      assert.equal(item.savePendingChanges.mock.callCount(), 1);
      assert.ok(!(confirm.mock.callCount() > 0));
      assert.ok(!(write.mock.callCount() > 0));
      fileState = "conflicted";
      pending = false;
      pendingEdit.resolve();
      await assert.doesNotReject(saving);
      assert.equal(confirm.mock.callCount(), 1);
      assert.equal(write.mock.callCount(), overwrite ? 1 : 0);
      assert.ok(!(item.save.mock.callCount() > 0));
      assert.ok(!(reportError.mock.callCount() > 0));
    });
  }

  it("selects pending items only when their save route is available", async (t) => {
    const pane = lumine.workspace.getActivePane();
    const owner = pane.getContainer().getWindow();
    const showSaveDialog = t.mock.method(
      owner,
      "showSaveDialog",
      ((value) => () => {
        return Promise.resolve(value);
      })({ filePath: "chosen.txt" }),
    );
    const pendingItem = {
      getFileState: () => "unmodified",
      hasPendingChanges: () => true,
      savePendingChanges: t.mock.fn(),
    };
    const saveAs = t.mock.fn();
    const save = t.mock.fn();
    pane.addItem({
      ...pendingItem,
      element: document.createElement("div"),
      getURI: () => "custom://save-as-only",
      saveAs,
    });
    pane.addItem({
      ...pendingItem,
      element: document.createElement("div"),
      getURI: () => null,
      save,
    });
    assert.equal(lumine.commands.canDispatch(pane.getElement(), "pane:save-items"), false);
    assert.equal(lumine.commands.canDispatch(lumine.workspace.element, "window:save-all"), false);
    await assert.deepEqual(await pane.saveItems(), []);
    assert.ok(!(save.mock.callCount() > 0));
    assert.ok(!(saveAs.mock.callCount() > 0));

    pane.addItem({
      ...pendingItem,
      element: document.createElement("div"),
      getURI: () => null,
      getPath: () => null,
      saveAs,
    });
    assert.equal(lumine.commands.canDispatch(pane.getElement(), "pane:save-items"), true);
    assert.equal(lumine.commands.canDispatch(lumine.workspace.element, "window:save-all"), true);
    await pane.saveItems();
    assert.equal(showSaveDialog.mock.callCount(), 1);
    assert.deepEqual(
      saveAs.mock.calls.map((call) => call.arguments),
      [["chosen.txt"]],
    );
    assert.ok(!(pendingItem.savePendingChanges.mock.callCount() > 0));
  });

  it("tolerates custom pane items whose optional subscription methods return nothing", () => {
    const item = {
      element: document.createElement("div"),
      getTitle: () => "Custom pane item",
      onDidChangeFileState() {},
      onDidChangeURI() {},
      onDidDestroy() {},
    };
    assert.doesNotThrow(() => lumine.workspace.commandAvailabilityObserver.observeItem(item));
  });

  it("matches the new grammar scope before the next view render", async () => {
    const editor = await lumine.workspace.open();
    const target = editor.getElement();
    registrations.push(
      lumine.commands.add("lumine-text-editor[data-grammar~='availability']", {
        "state-spec:grammar": () => {},
      }),
    );
    assert.equal(lumine.commands.canDispatch(target, "state-spec:grammar"), false);
    const NullLanguageMode = require("../../src/null-language-mode");
    editor.getBuffer().setLanguageMode(
      new NullLanguageMode({
        buffer: editor.getBuffer(),
        grammar: { ...require("../../src/null-grammar"), scopeName: "source.availability" },
      }),
    );
    assert.equal(lumine.commands.canDispatch(target, "state-spec:grammar"), true);
  });
});
