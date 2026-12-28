const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const { copyableElement } = require("../../../spec/helpers/pane-item-fixtures");
const path = require("node:path");
const dedent = require("dedent");
const TextEditor = require("../../../src/editor/text-editor");
const fs = require("@lumine-code/fs-plus");
const Environment = require("../../../src/app/renderer/environment");
const { timeoutPromise } = require("../../../spec/helpers/async-spec-helpers");
const { Disposable } = require("@lumine-code/event-kit");
const { openFixtureDirectory } = require("../../helpers/workspace");

describe("Workspace", () => {
  beforeEach(openFixtureDirectory);
  let workspace;
  beforeEach(() => {
    workspace = lumine.workspace;
  });

  describe("Text Editor launcher provider", () => {
    let environment, providers, revoked, subscription;

    beforeEach(() => {
      environment = new Environment({ applicationDelegate: lumine.applicationDelegate });
      providers = [];
      revoked = [];
      subscription = environment.packages.serviceHub.consume(
        "launcher.provider",
        "^1.0.0",
        (provider) => {
          providers.push(provider);
          return new Disposable(() => revoked.push(provider));
        },
      );
    });

    afterEach(() => {
      environment.destroy();
      subscription.dispose();
    });

    it("creates a new document without opening it or changing the active center pane", (t) => {
      assert.equal(providers.length, 1);
      const provider = providers[0];
      assert.equal(provider.id, "text-editor");
      assert.equal(provider.label, "Text Editor");
      const current = environment.workspace;
      const pane = current.getCenter().getActivePane();
      const before = current.getPaneItems();
      const editor = provider.create({ pane, window: current.getMainWindow() });
      t.after(() => editor.destroy());
      assert.ok(editor instanceof TextEditor);
      assert.equal(editor.getPath(), undefined);
      assert.equal(editor.getText(), "");
      assert.equal(current.paneForItem(editor), undefined);
      assert.deepEqual(current.getPaneItems(), before);
      assert.equal(current.getCenter().getActivePane(), pane);
    });

    it("rejects cancellation before building a text editor", (t) => {
      const controller = new AbortController();
      controller.abort();
      const build = t.mock.method(environment.workspace, "buildTextEditor");
      assert.throws(() => providers[0].create({ signal: controller.signal }));
      assert.equal(build.mock.callCount(), 0);
    });

    it("replaces and invalidates the previous provider when the workspace resets", () => {
      const previous = providers[0];
      environment.workspace.reset(environment.packages);
      assert.equal(providers.length, 2);
      assert.equal(revoked.length, 1);
      assert.equal(revoked[0], previous);
      assert.throws(() => previous.create(), { message: /no longer active/ });
      const editor = providers[1].create();
      assert.equal(editor.isDestroyed(), false);
      editor.destroy();
    });

    it("retires both service registrations when a launcher consumer rejects a reset", (t) => {
      const current = environment.workspace;
      const hub = environment.packages.serviceHub;
      const failure = new Error("Cannot display the new launcher");
      let reject = false;
      const observer = hub.consume("launcher.provider", "^1", () => {
        if (reject) throw failure;
      });
      reject = true;
      assert.throws(
        () => current.reset(environment.packages),
        (error) => error === failure,
      );
      observer.dispose();
      const stale = providers.at(-1);
      const create = t.mock.method(current, "buildTextEditor", () => {});
      assert.throws(() => stale.create(), /no longer active/);
      assert.equal(create.mock.callCount(), 0);
      assert.equal(hub.hasProvider("launcher.provider", "^1"), false);
      assert.equal(hub.consumersByKeyPath.has("workspace.search-provider"), false);
      current.reset(environment.packages);
      assert.equal(hub.hasProvider("launcher.provider", "^1"), true);
      assert.equal(hub.consumersByKeyPath.get("workspace.search-provider").size, 1);
      providers.at(-1).create();
      assert.equal(create.mock.callCount(), 1);
    });

    it("does not reconnect a superseded hub after reentrant launcher delivery", () => {
      const current = environment.workspace;
      const hub = environment.packages.serviceHub;
      const temporary = new hub.constructor();
      const removed = [];
      const nested = temporary.consume("launcher.provider", "^1", (provider) => {
        current.consumeServices(environment.packages);
        return new Disposable(() => removed.push(provider.id));
      });
      try {
        current.consumeServices({ serviceHub: temporary });
        assert.deepEqual(removed, ["text-editor"]);
        assert.equal(temporary.hasProvider("launcher.provider", "^1"), false);
        assert.equal(temporary.consumersByKeyPath.has("workspace.search-provider"), false);
        assert.equal(hub.providersByKeyPath.get("launcher.provider").size, 1);
        assert.equal(hub.consumersByKeyPath.get("workspace.search-provider").size, 1);
      } finally {
        nested.dispose();
        temporary.clear();
      }
    });

    it("retires the old item's file-state subscription and debounce when resetting", async (t) => {
      const current = environment.workspace;
      const release = t.mock.fn();
      const item = copyableElement("div");
      item.onDidChangeFileState = () => new Disposable(release);
      current.getCenter().getActivePane().addItem(item);
      current.reset(environment.packages);
      assert.equal(release.mock.callCount(), 1);
      const stopped = t.mock.fn();
      current.onDidStopChangingActivePaneItem(stopped);
      await timeoutPromise(125);
      assert.equal(stopped.mock.callCount(), 0);
    });

    it("ignores a queued file state callback from the previous workspace", (t) => {
      const current = environment.workspace;
      const item = copyableElement("div");
      let notify;
      item.onDidChangeFileState = (callback) => {
        notify = callback;
        return new Disposable();
      };
      current.getCenter().getActivePane().addItem(item);
      current.reset(environment.packages);
      const edited = t.mock.method(
        current.applicationDelegate,
        "setWindowDocumentEdited",
        () => {},
      );
      notify();
      assert.equal(edited.mock.callCount(), 0);
    });

    it("keeps the new item's edited state when the outgoing getter switches tabs", (t) => {
      const current = environment.workspace;
      const pane = current.getCenter().getActivePane();
      const item = copyableElement("div");
      const next = copyableElement("div");
      let notify;
      item.save = () => {};
      item.getFileState = () => "unmodified";
      item.onDidChangeFileState = (callback) => {
        notify = callback;
        return new Disposable();
      };
      pane.activateItem(item);
      const changes = [];
      t.mock.method(current.applicationDelegate, "setWindowDocumentEdited", (dirty) =>
        changes.push(dirty),
      );
      item.getFileState = () => {
        pane.activateItem(next);
        return "modified";
      };
      notify();
      assert.ok(pane.getActiveItem() === next);
      assert.deepEqual(changes, [false]);
    });

    it("ignores a notebook notification triggered while releasing file state on reset", (t) => {
      const current = environment.workspace;
      const item = copyableElement("div");
      const read = t.mock.fn();
      let notify;
      item.getFileTextEditor = read;
      item.onDidChangeActiveTextEditors = (callback) => {
        notify = callback;
        return new Disposable();
      };
      item.onDidChangeFileState = () => new Disposable(() => notify());
      current.getCenter().getActivePane().addItem(item);
      assert.equal(typeof notify, "function");
      read.mock.resetCalls();
      current.reset(environment.packages);
      assert.equal(read.mock.callCount(), 0);
    });

    it("unregisters and invalidates its provider when the workspace is destroyed", () => {
      const provider = providers[0];
      environment.workspace.destroy();
      assert.equal(revoked.length, 1);
      assert.equal(revoked[0], provider);
      assert.throws(() => provider.create(), { message: /no longer active/ });
      environment.workspace.destroy();
      assert.equal(revoked.length, 1);
      assert.equal(revoked[0], provider);
    });

    it("releases an embedded editor registration when its workspace is destroyed", (t) => {
      const release = t.mock.fn();
      const item = copyableElement("div");
      item.onDidChangeActiveTextEditors = () => new Disposable(release);
      const current = environment.workspace;
      current.getCenter().getActivePane().addItem(item);
      current.destroy();
      assert.equal(release.mock.callCount(), 1);
    });
  });

  describe("::onDidStopChangingActivePaneItem()", () => {
    it("keeps the editor chosen by a reentrant active-item callback", () => {
      const pane = workspace.getCenter().getActivePane();
      const editor = workspace.buildTextEditor();
      const middle = copyableElement("div");
      const observed = [];
      pane.addItem(editor);
      pane.addItem(middle);
      pane.activateItem(editor);
      workspace.onDidChangeActiveTextEditor((item) => observed.push(item));
      workspace.onDidChangeActivePaneItem((item) => {
        if (item === middle) pane.activateItem(editor);
      });
      pane.activateItem(middle);
      assert.equal(pane.getActiveItem(), editor);
      assert.equal(observed.length, 1);
      assert.equal(observed[0], editor);
      pane.activateItem(copyableElement("div"));
      assert.equal(observed.length, 2);
      assert.equal(observed[1], undefined);
    });

    it("publishes the final editor once when an item observer switches away and back", () => {
      const pane = workspace.getCenter().getActivePane();
      const editor = workspace.buildTextEditor();
      const middle = copyableElement("div");
      pane.activateItem(middle);
      const seen = [];
      workspace.onDidChangeActiveTextEditor((value) => seen.push(value));
      const once = workspace.onDidChangeActivePaneItem((item) => {
        if (item !== editor) return;
        once.dispose();
        pane.activateItem(middle);
        pane.activateItem(editor);
      });
      pane.activateItem(editor);
      assert.ok(pane.getActiveItem() === editor);
      assert.equal(seen.length, 1);
      assert.ok(seen[0] === editor);
    });

    it("invokes observers when the active item of the active pane stops changing", async () => {
      const pane1 = lumine.workspace.getCenter().getActivePane();
      const pane2 = pane1.splitRight({
        items: [copyableElement("div"), copyableElement("div")],
      });
      lumine.workspace
        .getLeftDock()
        .getActivePane()
        .addItem(copyableElement("div", ["left"]));

      const emittedItems = [];
      lumine.workspace.onDidStopChangingActivePaneItem((item) => emittedItems.push(item));

      pane2.activateNextItem();
      pane2.activateNextItem();
      pane1.activate();
      lumine.workspace.getLeftDock().activate();

      await timeoutPromise(100);
      assert.equal(emittedItems.length, 1);
      assert.equal(emittedItems[0], lumine.workspace.getLeftDock().getActivePaneItem());
    });
  });

  describe("the pane-item-used and text-editor-used hooks", () => {
    it("emits the pane-item hook for a non-text pane item", (t) => {
      const paneItemUsed = t.mock.fn();
      const textEditorUsed = t.mock.fn();
      lumine.hooks.on("core:pane-item-used", paneItemUsed);
      lumine.hooks.on("core:text-editor-used", textEditorUsed);

      lumine.workspace.getActivePane().addItem(copyableElement("div"));

      assert.equal(paneItemUsed.mock.callCount(), 1);
      assert.equal(textEditorUsed.mock.callCount(), 0);
    });

    it("emits both hooks for NullGrammar without calling it a real grammar", async (t) => {
      const paneItemUsed = t.mock.fn();
      const textEditorUsed = t.mock.fn();
      const grammarUsed = t.mock.fn();
      lumine.hooks.on("core:pane-item-used", paneItemUsed);
      lumine.hooks.on("core:text-editor-used", textEditorUsed);
      lumine.hooks.on("core:grammar-used", grammarUsed);

      await lumine.workspace.open(null, { autoIndent: false });

      assert.equal(paneItemUsed.mock.callCount(), 1);
      assert.equal(textEditorUsed.mock.callCount(), 1);
      assert.equal(grammarUsed.mock.callCount(), 0);
    });

    it("does not treat a mini editor registered with a document role as a text surface", (t) => {
      const textEditorUsed = t.mock.fn();
      lumine.hooks.on("core:text-editor-used", textEditorUsed);
      const mini = lumine.workspace.buildTextEditor({ mini: true });

      const registration = lumine.textEditors.add(mini, { role: "viewer" });

      assert.equal(textEditorUsed.mock.callCount(), 0);
      registration.dispose();
      mini.destroy();
    });
  });

  describe("the grammar-used hook", () => {
    it("reconnects a surviving viewer once after reset and releases it on destroy", (t) => {
      const env = new Environment({ applicationDelegate: lumine.applicationDelegate });
      t.after(() => env.destroy());
      const editor = workspace.buildTextEditor();
      t.after(() => editor.destroy());
      const observe = t.mock.method(editor, "observeGrammar");
      const options = { configDirPath: lumine.getConfigDirPath() };
      const registration = env.textEditors.add(editor, { role: "viewer" });
      env.workspace.initialize(options);
      assert.equal(observe.mock.callCount(), 1);
      env.workspace.reset(env.packages);
      assert.equal(observe.mock.calls[0].result.disposed, true);
      env.workspace.initialize(options);
      assert.equal(observe.mock.callCount(), 2);
      assert.equal(observe.mock.calls[1].result.disposed, false);
      env.workspace.destroy();
      assert.equal(observe.mock.calls[1].result.disposed, true);
      registration.dispose();
    });

    it("honors unregistration during the initial replay of registered editors", async (t) => {
      await lumine.packages.activatePackage("language-javascript");
      const env = new Environment({ applicationDelegate: lumine.applicationDelegate });
      t.after(() => env.destroy());
      const editor = workspace.buildTextEditor();
      t.after(() => editor.destroy());
      const registration = env.textEditors.add(editor, { role: "viewer" });
      const used = t.mock.fn();
      env.hooks.on("language-javascript:grammar-used", used);
      env.hooks.on("core:text-editor-used", () => registration.dispose());
      env.workspace.initialize({ configDirPath: lumine.getConfigDirPath() });
      assert.equal(env.textEditors.roleFor(editor), null);
      lumine.grammars.assignLanguageMode(editor, "source.js");
      assert.equal(used.mock.callCount(), 0);

      const replacement = env.textEditors.add(editor, { role: "viewer" });
      assert.equal(used.mock.callCount(), 1);
      replacement.dispose();
    });

    it("emits the core, root-scope, and package hooks in order and only once", async () => {
      await lumine.packages.activatePackage("language-javascript");

      const hooks = [];
      lumine.hooks.on("core:grammar-used", () => hooks.push("core"));
      lumine.hooks.on("source.js:root-scope-used", () => hooks.push("root"));
      lumine.hooks.on("language-javascript:grammar-used", () => hooks.push("package"));

      const editor = await lumine.workspace.open("sample.js", { autoIndent: false });
      assert.deepEqual(hooks, ["core", "root", "package"]);

      lumine.grammars.assignLanguageMode(editor, "source.js");
      assert.deepEqual(hooks, ["core", "root", "package"]);
    });

    it("does not emit grammar hooks for NullGrammar", async (t) => {
      const coreGrammarUsed = t.mock.fn();
      const nullRootScopeUsed = t.mock.fn();
      const missingPackageUsed = t.mock.fn();
      lumine.hooks.on("core:grammar-used", coreGrammarUsed);
      lumine.hooks.on("text.plain.null-grammar:root-scope-used", nullRootScopeUsed);
      lumine.hooks.on("undefined:grammar-used", missingPackageUsed);

      await lumine.workspace.open(null, { autoIndent: false });

      assert.equal(coreGrammarUsed.mock.callCount(), 0);
      assert.equal(nullRootScopeUsed.mock.callCount(), 0);
      assert.equal(missingPackageUsed.mock.callCount(), 0);
    });

    it("fires when opening a file or changing the grammar of an open file", async (t) => {
      await lumine.packages.activatePackage("language-javascript");
      await lumine.packages.activatePackage("language-python");

      const observeTextEditorsSpy = t.mock.fn();
      const javascriptGrammarUsed = t.mock.fn();
      const pythonGrammarUsed = t.mock.fn();

      lumine.hooks.on("language-javascript:grammar-used", () => {
        lumine.workspace.observeTextEditors(observeTextEditorsSpy);
        javascriptGrammarUsed();
      });
      lumine.hooks.on("language-python:grammar-used", pythonGrammarUsed);

      assert.equal(javascriptGrammarUsed.mock.callCount(), 0);
      assert.equal(observeTextEditorsSpy.mock.callCount(), 0);
      const editor = await lumine.workspace.open("sample.js", {
        autoIndent: false,
      });
      assert.notEqual(javascriptGrammarUsed.mock.callCount(), 0);
      assert.equal(observeTextEditorsSpy.mock.callCount(), 1);

      assert.equal(pythonGrammarUsed.mock.callCount(), 0);
      lumine.grammars.assignLanguageMode(editor, "source.python");
      assert.notEqual(pythonGrammarUsed.mock.callCount(), 0);
    });

    it("observes document, fragment, and viewer editors but not input editors", async (t) => {
      await Promise.all([
        lumine.packages.activatePackage("language-javascript"),
        lumine.packages.activatePackage("language-python"),
        lumine.packages.activatePackage("language-c"),
        lumine.packages.activatePackage("language-css"),
      ]);

      const documentGrammarUsed = t.mock.fn();
      const fragmentGrammarUsed = t.mock.fn();
      const viewerGrammarUsed = t.mock.fn();
      const inputGrammarUsed = t.mock.fn();
      lumine.hooks.on("language-c:grammar-used", documentGrammarUsed);
      lumine.hooks.on("language-javascript:grammar-used", fragmentGrammarUsed);
      lumine.hooks.on("language-python:grammar-used", viewerGrammarUsed);
      lumine.hooks.on("language-css:grammar-used", inputGrammarUsed);

      const documentEditor = workspace.buildTextEditor();
      const fragment = workspace.buildTextEditor();
      const viewer = workspace.buildTextEditor();
      const input = workspace.buildTextEditor({ mini: true });
      lumine.grammars.assignLanguageMode(documentEditor, "source.c");
      lumine.grammars.assignLanguageMode(fragment, "source.js");
      lumine.grammars.assignLanguageMode(viewer, "source.python");
      lumine.grammars.assignLanguageMode(input, "source.css");

      const documentRegistration = lumine.textEditors.add(documentEditor, { role: "document" });
      const fragmentRegistration = lumine.textEditors.add(fragment, { role: "fragment" });
      const viewerRegistration = lumine.textEditors.add(viewer, { role: "viewer" });
      const inputRegistration = lumine.textEditors.add(input, { role: "input" });

      assert.equal(documentGrammarUsed.mock.callCount(), 1);
      assert.equal(fragmentGrammarUsed.mock.callCount(), 1);
      assert.equal(viewerGrammarUsed.mock.callCount(), 1);
      assert.equal(inputGrammarUsed.mock.callCount(), 0);

      documentRegistration.dispose();
      fragmentRegistration.dispose();
      viewerRegistration.dispose();
      inputRegistration.dispose();
      documentEditor.destroy();
      fragment.destroy();
      viewer.destroy();
      input.destroy();
    });

    it("emits package hooks for real injection layers without root-scope hooks", async (t) => {
      await Promise.all([
        lumine.packages.activatePackage("language-html"),
        lumine.packages.activatePackage("language-javascript"),
      ]);

      const javascriptGrammarUsed = t.mock.fn();
      const javascriptRootScopeUsed = t.mock.fn();
      let editor;
      const usedGrammars = () => {
        const mode = editor.getBuffer().getLanguageMode();
        return mode.getUsedGrammars
          ? mode.getUsedGrammars()
          : mode.getAllInjectionLayers().map((layer) => layer.grammar);
      };
      lumine.hooks.on("language-javascript:grammar-used", () => {
        javascriptGrammarUsed();
        assert.equal(
          usedGrammars().some((grammar) => grammar.packageName === "language-javascript"),
          false,
        );
      });
      lumine.hooks.on("source.js:root-scope-used", javascriptRootScopeUsed);

      editor = await lumine.workspace.open(null, { autoIndent: false });
      editor.setText("<script>const answer = 42;</script>");
      lumine.grammars.assignLanguageMode(editor, "text.html.basic");
      await editor.getBuffer().getLanguageMode().ready;

      assert.equal(javascriptGrammarUsed.mock.callCount(), 1);
      assert.equal(javascriptRootScopeUsed.mock.callCount(), 0);
      assert.equal(
        usedGrammars().some((grammar) => grammar.packageName === "language-javascript"),
        true,
      );
    });
  });

  describe("the root-scope-used hook", () => {
    it("fires when opening a file or changing the grammar of an open file", async (t) => {
      await lumine.packages.activatePackage("language-javascript");
      await lumine.packages.activatePackage("language-python");

      const observeTextEditorsSpy = t.mock.fn();
      const javascriptGrammarUsed = t.mock.fn();
      const pythonGrammarUsed = t.mock.fn();

      lumine.hooks.on("source.js:root-scope-used", () => {
        lumine.workspace.observeTextEditors(observeTextEditorsSpy);
        javascriptGrammarUsed();
      });
      lumine.hooks.on("source.python:root-scope-used", pythonGrammarUsed);

      assert.equal(javascriptGrammarUsed.mock.callCount(), 0);
      assert.equal(observeTextEditorsSpy.mock.callCount(), 0);
      const editor = await lumine.workspace.open("sample.js", {
        autoIndent: false,
      });
      assert.notEqual(javascriptGrammarUsed.mock.callCount(), 0);
      assert.equal(observeTextEditorsSpy.mock.callCount(), 1);

      assert.equal(pythonGrammarUsed.mock.callCount(), 0);
      lumine.grammars.assignLanguageMode(editor, "source.python");
      assert.notEqual(pythonGrammarUsed.mock.callCount(), 0);
    });
  });

  describe("the file opened hook", () => {
    it("fires when opening a file", async (t) => {
      const packageUsed = t.mock.fn();

      lumine.hooks.on("sample.js:file-name-opened", packageUsed);

      assert.equal(packageUsed.mock.callCount(), 0);
      await lumine.workspace.open("sample.js", {
        autoIndent: false,
      });
      assert.notEqual(packageUsed.mock.callCount(), 0);
    });
  });

  describe("::reopenItem()", () => {
    it("opens the uri associated with the last closed pane that isn't currently open", async () => {
      const pane = workspace.getActivePane();

      await workspace.open("a");
      await workspace.open("b");
      await workspace.open("file1");
      await workspace.open();

      // does not reopen items with no uri
      assert.equal(workspace.getActivePaneItem().getURI(), undefined);
      pane.destroyActiveItem();

      await workspace.reopenItem();

      const firstDirectory = lumine.project.getDirectories()[0];
      assert.notEqual(firstDirectory, undefined);

      assert.notEqual(workspace.getActivePaneItem().getURI(), undefined);

      // destroy all items
      assert.equal(workspace.getActivePaneItem().getURI(), firstDirectory.resolve("file1"));
      pane.destroyActiveItem();
      assert.equal(workspace.getActivePaneItem().getURI(), firstDirectory.resolve("b"));
      pane.destroyActiveItem();
      assert.equal(workspace.getActivePaneItem().getURI(), firstDirectory.resolve("a"));
      pane.destroyActiveItem();

      // reopens items with uris
      assert.equal(workspace.getActivePaneItem(), undefined);

      await workspace.reopenItem();

      assert.equal(workspace.getActivePaneItem().getURI(), firstDirectory.resolve("a"));

      // does not reopen items that are already open
      await workspace.open("b");

      assert.equal(workspace.getActivePaneItem().getURI(), firstDirectory.resolve("b"));

      await workspace.reopenItem();

      assert.equal(workspace.getActivePaneItem().getURI(), firstDirectory.resolve("file1"));
    });
  });

  it("stores the active grammars used by all the open editors", async (t) => {
    const workspaceTodo = path.resolve(__dirname, "../../../../language-todo");
    const todoPackage = fs.existsSync(workspaceTodo) ? workspaceTodo : "language-todo";
    await Promise.all([
      lumine.packages.activatePackage("language-javascript"),
      lumine.packages.activatePackage("language-python"),
      lumine.packages.activatePackage(todoPackage),
    ]);

    const sourceEditor = await lumine.workspace.open("sample.py");

    sourceEditor.setText(dedent`
      i = /test/; #FIXME\
    `);
    await sourceEditor.getBuffer().getLanguageMode().atTransactionEnd();

    const lumine2 = new Environment({
      applicationDelegate: lumine.applicationDelegate,
    });
    t.after(() => lumine2.destroy());
    lumine2.initialize({
      window: document.createElement("div"),
      document: Object.assign(document.createElement("div"), {
        body: document.createElement("div"),
        head: document.createElement("div"),
      }),
    });

    lumine2.packages.loadPackage("language-javascript");
    lumine2.packages.loadPackage("language-python");
    lumine2.packages.loadPackage(todoPackage);
    await lumine2.project.deserialize(lumine.project.serialize());
    lumine2.workspace.deserialize(lumine.workspace.serialize(), lumine2.deserializers);

    let grammars = lumine2.grammars.getGrammars();

    let grammarScopes = grammars.map((grammar) => grammar.scopeName).sort();

    // The grammars a restored environment registers are the root and injected
    // Tree-sitter grammars its deserialized editors actually use, not everything
    // its loaded packages could provide. JavaScript contributes nothing here
    // because no open editor references source.js; the FIXME comment activates
    // the TODO injection.
    assert.deepEqual(grammarScopes, ["source.python", "text.todo"]);
  });

  describe("grammar activation", () => {
    it("notifies the workspace of which grammar is used", async (t) => {
      const javascriptGrammarUsed = t.mock.fn();
      const pythonGrammarUsed = t.mock.fn();
      const cGrammarUsed = t.mock.fn();

      lumine.hooks.on("language-javascript:grammar-used", javascriptGrammarUsed);
      lumine.hooks.on("language-python:grammar-used", pythonGrammarUsed);
      lumine.hooks.on("language-c:grammar-used", cGrammarUsed);

      await lumine.packages.activatePackage("language-python");
      await lumine.packages.activatePackage("language-javascript");
      await lumine.packages.activatePackage("language-c");
      await lumine.workspace.open("sample-with-comments.js");

      // Hooks are triggered when opening new editors
      assert.notEqual(javascriptGrammarUsed.mock.callCount(), 0);

      // Hooks are triggered when changing existing editors grammars
      lumine.grammars.assignLanguageMode(lumine.workspace.getActiveTextEditor(), "source.c");
      assert.notEqual(cGrammarUsed.mock.callCount(), 0);

      // Hooks are triggered when editors are added in other ways.
      await workspace.copyPaneItem(workspace.getActivePaneItem(), { splitDirection: "right" });
      lumine.grammars.assignLanguageMode(lumine.workspace.getActiveTextEditor(), "source.python");
      assert.notEqual(pythonGrammarUsed.mock.callCount(), 0);
    });
  });
});
