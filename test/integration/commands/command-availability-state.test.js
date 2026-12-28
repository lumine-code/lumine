const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const mockResults = require("../../../spec/helpers/mock-results");
describe("command availability follows model state", () => {
  let registrations;
  beforeEach(() => {
    attachToDOM(lumine.workspace.getElement());
    registrations = [];
  });
  afterEach(() => registrations.forEach((entry) => entry.dispose()));

  const documentCommands = [
    "editor:copy-path",
    "editor:copy-project-path",
    "editor:checkout-head-revision",
    "editor:validate-grammar-queries",
    "editor:toggle-soft-wrap",
  ];

  function documentMenu() {
    registrations.push(
      lumine.menu.add([
        {
          label: "Document State",
          submenu: documentCommands.map((command) => ({ label: command, command })),
        },
      ]),
    );
    return (target) => {
      const menu = lumine.menu.prepareNativeTemplate(target);
      const rows = menu.find((item) => item.label === "Document State").submenu;
      return Object.fromEntries(rows.map((item) => [item.command, item]));
    };
  }

  it("does not recreate a saved native menu target during or after editor destruction", async (t) => {
    await lumine.packages.activatePackage("language-text");
    const snapshot = documentMenu();
    const editor = lumine.workspace.buildTextEditor();
    const element = editor.getElement();
    attachToDOM(element);
    const target = element.getComponent().getHiddenInput();
    t.after(() => element.getModelIfCreated()?.destroy());
    const file = require("node:path").join(process.cwd(), "availability.txt");
    editor.getBuffer().setPath(file);
    await editor.whenGrammarSettled();
    editor.setSoftWrapped(true);
    const repository = { getStatusSnapshot: () => ({ initialized: true, head: { oid: "abc" } }) };
    t.mock.method(lumine.repositories, "getForPath", (path) => (path === file ? repository : null));
    const live = snapshot(target);
    for (const command of documentCommands) assert.equal(live[command].enabled, true, command);
    assert.equal(live["editor:toggle-soft-wrap"].checked, true);

    const build = t.mock.method(lumine.workspace, "buildTextEditor");
    let during;
    editor.onDidDestroy(() => {
      during = snapshot(target);
    });
    editor.destroy();
    assert.equal(target.closest("lumine-text-editor"), element);
    const retired = snapshot(target);
    assert.equal(build.mock.callCount(), 0);
    assert.equal(element.component, null);
    for (const items of [during, retired]) {
      for (const command of documentCommands) assert.equal(items[command].enabled, false, command);
      assert.equal(items["editor:toggle-soft-wrap"].checked, false);
    }
  });

  it("reads command availability and choice state without starting a dormant editor", (t) => {
    const element = document.createElement("lumine-text-editor");
    const target = document.createElement("span");
    element.append(target);
    t.after(() => element.getModelIfCreated()?.destroy());
    const build = t.mock.method(lumine.workspace, "buildTextEditor");
    const enabled = documentCommands.map((command) => lumine.commands.canDispatch(target, command));
    const choice = lumine.commands.getCommandState("editor:toggle-soft-wrap", { target });
    assert.equal(build.mock.callCount(), 0);
    assert.equal(element.component, undefined);
    assert.deepEqual(
      enabled,
      documentCommands.map(() => false),
    );
    assert.deepEqual(choice, { type: "checkbox", checked: false });
  });

  it("keeps package predicates and actions off stale editor inputs", async (t) => {
    const command = "sample:show-document";
    const available = t.mock.fn(function () {
      return this.getModel().isAlive();
    });
    const checked = t.mock.fn(({ target }) => {
      return target.closest("lumine-text-editor").getModel().isAlive();
    });
    const run = t.mock.fn();
    registrations.push(
      lumine.commands.add("lumine-text-editor", command, {
        isAvailable: available,
        checked,
        didDispatch: run,
      }),
      lumine.menu.add([
        {
          label: "Package State",
          submenu: [
            { label: "Inherited", command },
            { label: "Explicit", command, checked },
          ],
        },
      ]),
    );
    const editor = lumine.workspace.buildTextEditor();
    const element = editor.getElement();
    const target = element.getComponent().getHiddenInput();
    const dormant = document.createElement("lumine-text-editor");
    dormant.append(document.createElement("span"));
    t.after(() => {
      for (const host of [element, dormant]) host.getModelIfCreated()?.destroy();
    });
    const menu = (target) =>
      lumine.menu.prepareNativeTemplate(target).find((item) => item.label === "Package State")
        .submenu;
    // A detached editor with a live model still accepts commands.
    assert.ok(menu(target).every((item) => item.enabled && item.checked));
    await lumine.commands.dispatch(target, command);
    assert.equal(run.mock.callCount(), 1);
    editor.destroy();
    available.mock.resetCalls();
    checked.mock.resetCalls();
    const created = t.mock.method(lumine.workspace, "buildTextEditor");
    for (const saved of [target, dormant.firstChild]) {
      const rows = menu(saved);
      assert.equal(created.mock.callCount(), 0);
      assert.ok(rows.every((item) => !item.enabled && item.checked === false));
      const state = lumine.commands.getCommandPresentation(command, { target: saved });
      assert.equal(state.name, command);
      assert.equal(state.enabled, false);
      assert.equal(state.checked, false);
      assert.equal(lumine.commands.canDispatch(saved, command), false);
      assert.equal(lumine.commands.dispatch(saved, command), null);
    }
    assert.equal(available.mock.callCount(), 0);
    assert.equal(checked.mock.callCount(), 0);
    assert.equal(run.mock.callCount(), 1);
    assert.equal(created.mock.callCount(), 0);
  });

  for (const phase of ["before dispatch", "in another handler", "after replacement"]) {
    it(`stops a command whose editor retired ${phase}`, async (t) => {
      const command = "sample:act-on-document";
      const editor = lumine.workspace.buildTextEditor();
      const replacement = lumine.workspace.buildTextEditor();
      const element = editor.getElement();
      const input = element.getComponent().getHiddenInput();
      const stale = t.mock.fn(() => element.getModel());
      const retire = () => {
        if (phase === "after replacement") element.setModel(replacement);
        else editor.destroy();
      };
      t.after(() => {
        element.getModelIfCreated()?.destroy();
        editor.destroy();
        replacement.destroy();
      });
      registrations.push(lumine.commands.add(element, command, stale));
      if (phase === "before dispatch") {
        registrations.push(
          lumine.commands.onWillDispatch((e) => {
            if (e.type === command) retire();
          }),
        );
      } else {
        registrations.push(lumine.commands.add(element, command, retire));
      }
      const build = t.mock.method(lumine.workspace, "buildTextEditor");
      const result = await lumine.commands.dispatch(input, command);
      assert.equal(stale.mock.callCount(), 0);
      assert.equal(build.mock.callCount(), 0);
      if (phase === "before dispatch") assert.equal(result, null);
      else assert.equal(result.length, 1);
      if (phase === "after replacement") assert.equal(element.getModelIfCreated(), replacement);
    });
  }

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
      mockResults.resolves(0),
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
    assert.equal(confirm.mock.callCount(), 0);
    assert.equal(write.mock.callCount(), 0);
    fileState = "conflicted";
    pendingEdit.resolve();
    await assert.doesNotReject(saving);
    assert.equal(confirm.mock.callCount(), 1);
    assert.equal(write.mock.callCount(), 1);
    assert.equal(item.save.mock.callCount(), 0);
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
    assert.notEqual(changes.mock.callCount(), 0);
    assert.equal(text.mock.callCount(), 0);
    changes.mock.resetCalls();
    editor.getBuffer().setPath(require("path").join(process.cwd(), "different-path.txt"));
    await globalThis.flushMicrotasks();
    assert.notEqual(changes.mock.callCount(), 0);
  });

  it("keeps local changes targeted and leaves registration changes global", (t) => {
    const changes = t.mock.fn();
    registrations.push(lumine.commands.onDidChange(changes));
    const target = document.createElement("div");
    lumine.commands.invalidateAvailability({ target });
    globalThis.assertCalledWith(changes, { target });
    changes.mock.resetCalls();
    lumine.commands.invalidateAvailability();
    globalThis.assertCalledWith(changes, undefined);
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
    assert.equal(scan.mock.callCount(), 0);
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
    assert.notEqual(changes.mock.callCount(), 0);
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
        mockResults.resolves(overwrite ? 0 : 1),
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
      assert.equal(confirm.mock.callCount(), 0);
      assert.equal(write.mock.callCount(), 0);
      fileState = "conflicted";
      pending = false;
      pendingEdit.resolve();
      await assert.doesNotReject(saving);
      assert.equal(confirm.mock.callCount(), 1);
      assert.equal(write.mock.callCount(), overwrite ? 1 : 0);
      assert.equal(item.save.mock.callCount(), 0);
      assert.equal(reportError.mock.callCount(), 0);
    });
  }

  it("selects pending items only when their save route is available", async (t) => {
    const pane = lumine.workspace.getActivePane();
    const owner = pane.getContainer().getWindow();
    const showSaveDialog = t.mock.method(
      owner,
      "showSaveDialog",
      mockResults.resolves({ filePath: "chosen.txt" }),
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
    assert.equal(save.mock.callCount(), 0);
    assert.equal(saveAs.mock.callCount(), 0);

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
    assert.deepEqual(globalThis.callArgs(saveAs), [["chosen.txt"]]);
    assert.equal(pendingItem.savePendingChanges.mock.callCount(), 0);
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
    const NullLanguageMode = require("../../../src/syntax/null-language-mode");
    editor.getBuffer().setLanguageMode(
      new NullLanguageMode({
        buffer: editor.getBuffer(),
        grammar: {
          ...require("../../../src/syntax/null-grammar"),
          scopeName: "source.availability",
        },
      }),
    );
    assert.equal(lumine.commands.canDispatch(target, "state-spec:grammar"), true);
  });
});
