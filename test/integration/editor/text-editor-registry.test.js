const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const TextEditorRegistry = require("../../../src/editor/text-editor-registry");
const TextEditorFactory = require("../../../src/editor/text-editor-factory");
const TextEditor = require("../../../src/editor/text-editor");
const TextBuffer = require("../../../src/buffer/text-buffer");
const { Point, Range } = TextBuffer;
const dedent = require("dedent");
const NullGrammar = require("../../../src/syntax/null-grammar");

function setupLanguageMode(editor) {
  let languageMode = editor.getBuffer().getLanguageMode();
  languageMode.useAsyncParsing = false;
  languageMode.useAsyncIndent = false;
  return languageMode;
}

describe("TextEditorRegistry", function () {
  let registry, factory, editor, initialPackageActivation;

  beforeEach(function () {
    initialPackageActivation = Promise.resolve();

    registry = new TextEditorRegistry();
    factory = new TextEditorFactory({
      assert: lumine.assert,
      config: lumine.config,
      packageManager: {
        getActivatePromise() {
          return initialPackageActivation;
        },
      },
    });

    editor = new TextEditor({ autoHeight: false });
    assert.equal(lumine.grammars.assignLanguageMode(editor, "text.plain.null-grammar"), true);
  });

  afterEach(function () {
    registry.destroy();
    factory.destroy();
  });

  describe(".add", function () {
    it("adds an editor with an explicit role", function () {
      registry.add(editor, { role: "document" });
      assert.equal(registry.roleFor(editor), "document");
      assert.equal(registry.editors.size, 1);
      assert.equal(registry.editors.has(editor), true);
    });

    it("registers an editor with an explicit role", function () {
      registry.add(editor, { role: "fragment" });
      assert.equal(registry.roleFor(editor), "fragment");
    });

    it("rejects missing and unknown roles", function () {
      assert.throws(() => registry.add(editor), TypeError);
      assert.throws(() => registry.add(editor, { role: "sidekick" }), TypeError);
    });

    it("rejects values that are not live TextEditors", function () {
      assert.throws(() => registry.add({}, { role: "document" }), TypeError);
      const destroyed = new TextEditor();
      destroyed.destroy();
      assert.throws(() => registry.add(destroyed, { role: "document" }), TypeError);
    });

    it("returns a Disposable that can unregister the editor", function () {
      const disposable = registry.add(editor, { role: "document" });
      assert.equal(registry.editors.size, 1);
      disposable.dispose();
      assert.equal(registry.editors.size, 0);
      assert.equal(registry.roleFor(editor), null);
    });

    it("emits did-remove-editor when an editor is unregistered", function (t) {
      const spy = t.mock.fn();
      registry.onDidRemoveEditor(spy);
      const disposable = registry.add(editor, { role: "document" });
      disposable.dispose();
      assert.equal(spy.mock.callCount(), 1);
      assert.equal(spy.mock.calls[0].arguments[0], editor);
      disposable.dispose();
      assert.equal(spy.mock.callCount(), 1);
    });

    it("leases one logical registration to multiple owners", function (t) {
      const added = t.mock.fn();
      const removed = t.mock.fn();
      registry.observe(added);
      registry.onDidRemoveEditor(removed);

      const first = registry.add(editor, { role: "fragment" });
      const second = registry.add(editor, { role: "fragment" });
      assert.equal(added.mock.callCount(), 1);
      assert.deepEqual(registry.getEditors(), [editor]);

      first.dispose();
      assert.equal(registry.roleFor(editor), "fragment");
      assert.equal(removed.mock.callCount(), 0);
      second.dispose();
      assert.equal(registry.roleFor(editor), null);
      assert.equal(removed.mock.callCount(), 1);
    });

    it("rejects conflicting roles for the same editor", function () {
      registry.add(editor, { role: "document" });
      assert.throws(() => registry.add(editor, { role: "viewer" }), {
        message: /already registered/,
      });
      assert.equal(registry.roleFor(editor), "document");
    });

    it("unregisters an editor destroyed synchronously by an observer", function (t) {
      const removed = t.mock.fn();
      registry.onDidRemoveEditor(removed);
      registry.observe((added) => added.destroy());

      const lease = registry.add(editor, { role: "viewer" });

      assert.deepEqual(registry.getEditors(), []);
      globalThis.assertCalledWith(removed, editor);
      assert.doesNotThrow(() => lease.dispose());
    });

    it("makes leases from before clear harmless to later registrations", function () {
      const stale = registry.add(editor, { role: "input" });
      registry.clear();
      const current = registry.add(editor, { role: "fragment" });

      stale.dispose();
      assert.equal(registry.roleFor(editor), "fragment");
      current.dispose();
    });

    it("releases entries and refuses new registrations after destroy", function () {
      const lease = registry.add(editor, { role: "document" });
      registry.destroy();

      assert.deepEqual(registry.getEditors(), []);
      assert.doesNotThrow(() => lease.dispose());
      assert.throws(() => registry.add(editor, { role: "document" }), { message: /destroyed/ });
    });
  });

  describe(".getEditors", function () {
    it("returns all registered editors", function () {
      const other = new TextEditor({ autoHeight: false });
      registry.add(editor, { role: "document" });
      registry.add(other, { role: "fragment" });
      assert.deepEqual(registry.getEditors(), [editor, other]);
      other.destroy();
    });
  });

  describe(".observe", function () {
    it("calls the callback for current and future editors until unsubscribed", function (t) {
      const spy = t.mock.fn();
      const [editor1, editor2, editor3] = [new TextEditor(), new TextEditor(), new TextEditor()];
      registry.add(editor1, { role: "document" });
      const subscription = registry.observe(spy);
      assert.equal(spy.mock.callCount(), 1);

      registry.add(editor2, { role: "viewer" });
      assert.equal(spy.mock.callCount(), 2);
      assert.equal(spy.mock.calls[0].arguments[0], editor1);
      assert.equal(spy.mock.calls[1].arguments[0], editor2);
      subscription.dispose();

      registry.add(editor3, { role: "input" });
      assert.equal(spy.mock.callCount(), 2);
      editor1.destroy();
      editor2.destroy();
      editor3.destroy();
    });
  });

  describe("TextEditorFactory.build", function () {
    it("constructs a TextEditor with the right parameters based on its path and text", function (t) {
      lumine.config.set("editor.tabLength", 8);

      const languageMode = {
        grammar: NullGrammar,
        onDidChangeHighlighting: t.mock.fn(),
      };

      const buffer = new TextBuffer({ filePath: "test.js" });
      buffer.setLanguageMode(languageMode);

      const editor = factory.build({
        buffer,
      });

      assert.equal(editor.getTabLength(), 8);
      assert.deepEqual(editor.getGrammar(), NullGrammar);
      assert.equal(languageMode.onDidChangeHighlighting.mock.callCount(), 1);
      editor.destroy();
    });
  });

  describe("TextEditorFactory.maintainConfig(editor)", function () {
    const configObservers = () => lumine.config.emitter.listenerCountForEventName("did-change");

    it("observes rejected editor render completions while configuring settings", async (t) => {
      const failure = new Error("Editor rendering failed");
      t.mock.method(editor, "update", () => Promise.reject(failure));
      const diagnostic = t.mock.method(console, "error", () => {});
      factory.maintainConfig(editor);
      await initialPackageActivation;
      await Promise.resolve();
      globalThis.assertCalledWith(
        diagnostic,
        "Unable to finish an editor settings update.",
        failure,
      );
    });

    it("rejects values that are not live TextEditors", function () {
      assert.throws(() => factory.maintainConfig({}), TypeError);
      const destroyed = new TextEditor();
      destroyed.destroy();
      assert.throws(() => factory.maintainConfig(destroyed), TypeError);
    });

    it("makes leases from before clear harmless to later maintenance", function () {
      const stale = factory.maintainConfig(editor);
      factory.clear();
      const current = factory.maintainConfig(editor);

      stale.dispose();
      assert.equal(factory.managedEditors.has(editor), true);
      current.dispose();
    });

    it("keeps a scope observed through its active editors and reacquires it after retirement", async () => {
      const before = configObservers();
      const firstLease = factory.maintainConfig(editor);
      const secondLease = factory.maintainConfig(editor);
      await initialPackageActivation;
      const shared = configObservers();
      assert.ok(shared > before);

      const other = new TextEditor();
      assert.equal(lumine.grammars.assignLanguageMode(other, "text.plain.null-grammar"), true);
      factory.maintainConfig(other);
      await initialPackageActivation;
      assert.equal(configObservers(), shared);

      other.destroy();
      firstLease.dispose();
      assert.equal(configObservers(), shared);
      secondLease.dispose();
      assert.equal(configObservers(), before);

      lumine.config.set("editor.preferredLineLength", 101);
      const reopened = factory.maintainConfig(editor);
      await initialPackageActivation;
      assert.equal(configObservers(), shared);
      assert.equal(editor.getPreferredLineLength(), 101);
      lumine.config.set("editor.preferredLineLength", 103);
      assert.equal(editor.getPreferredLineLength(), 103);
      reopened.dispose();
      assert.equal(configObservers(), before);
    });

    it("releases the previous scope when the editor changes grammar", async () => {
      await lumine.packages.activatePackage("language-javascript");
      const before = configObservers();
      const lease = factory.maintainConfig(editor);
      await initialPackageActivation;
      const oneScope = configObservers();
      assert.ok(oneScope > before);

      lumine.grammars.assignLanguageMode(editor, "source.js");
      await initialPackageActivation;
      assert.equal(configObservers(), oneScope);
      lumine.config.set("editor.preferredLineLength", 105, { scopeSelector: ".source.js" });
      assert.equal(editor.getPreferredLineLength(), 105);

      lumine.grammars.assignLanguageMode(editor, "text.plain.null-grammar");
      await initialPackageActivation;
      assert.equal(configObservers(), oneScope);
      lumine.config.set("editor.preferredLineLength", 107);
      assert.equal(editor.getPreferredLineLength(), 107);
      lease.dispose();
      assert.equal(configObservers(), before);
    });

    it("does not subscribe a scope after editor settings synchronously retire its owner", async (t) => {
      const before = configObservers();
      t.mock.method(editor, "update", () => editor.destroy());
      factory.maintainConfig(editor);
      await initialPackageActivation;
      assert.equal(editor.isDestroyed(), true);
      assert.equal(configObservers(), before);
    });

    it("does not update the editor when config settings change for unrelated scope selectors", async function () {
      await lumine.packages.activatePackage("language-javascript");

      const editor2 = new TextEditor();

      lumine.grammars.assignLanguageMode(editor2, "source.js");

      factory.maintainConfig(editor);
      factory.maintainConfig(editor2);
      await initialPackageActivation;

      assert.deepEqual(editor.getRootScopeDescriptor().getScopesArray(), [
        "text.plain.null-grammar",
      ]);
      assert.deepEqual(editor2.getRootScopeDescriptor().getScopesArray(), ["source.js"]);

      assert.equal(editor.getEncoding(), "utf8");
      assert.equal(editor2.getEncoding(), "utf8");

      lumine.config.set("editor.fileEncoding", "utf16le", {
        scopeSelector: ".text.plain.null-grammar",
      });
      lumine.config.set("editor.fileEncoding", "utf16be", {
        scopeSelector: ".source.js",
      });

      assert.equal(editor.getEncoding(), "utf16le");
      assert.equal(editor2.getEncoding(), "utf16be");
    });

    it("does not update the editor before the initial packages have loaded", async function () {
      let resolveActivatePromise;
      initialPackageActivation = new Promise((resolve) => {
        resolveActivatePromise = resolve;
      });

      lumine.config.set("editor.fileEncoding", "utf16le");

      factory.maintainConfig(editor);
      await Promise.resolve();
      assert.equal(editor.getEncoding(), "utf8");

      lumine.config.set("editor.fileEncoding", "utf16be");
      await Promise.resolve();
      assert.equal(editor.getEncoding(), "utf8");

      resolveActivatePromise();
      await initialPackageActivation;
      assert.equal(editor.getEncoding(), "utf16be");
    });

    it("updates the editor's settings when its grammar changes", async function () {
      await lumine.packages.activatePackage("language-javascript");

      factory.maintainConfig(editor);
      await initialPackageActivation;

      lumine.config.set("editor.fileEncoding", "utf16be", {
        scopeSelector: ".source.js",
      });
      assert.equal(editor.getEncoding(), "utf8");

      lumine.config.set("editor.fileEncoding", "utf16le", {
        scopeSelector: ".source.js",
      });
      assert.equal(editor.getEncoding(), "utf8");

      lumine.grammars.assignLanguageMode(editor, "source.js");
      await initialPackageActivation;
      assert.equal(editor.getEncoding(), "utf16le");

      lumine.config.set("editor.fileEncoding", "utf16be", {
        scopeSelector: ".source.js",
      });
      assert.equal(editor.getEncoding(), "utf16be");

      lumine.grammars.assignLanguageMode(editor, "text.plain.null-grammar");
      await initialPackageActivation;
      assert.equal(editor.getEncoding(), "utf8");
    });

    it("preserves editor settings that haven't changed between previous and current language modes", async function () {
      await lumine.packages.activatePackage("language-javascript");

      factory.maintainConfig(editor);
      await initialPackageActivation;

      assert.equal(editor.getEncoding(), "utf8");
      editor.setEncoding("utf16le");
      assert.equal(editor.getEncoding(), "utf16le");

      assert.equal(editor.isSoftWrapped(), true);
      editor.setSoftWrapped(false);
      assert.equal(editor.isSoftWrapped(), false);

      lumine.grammars.assignLanguageMode(editor, "source.js");
      await initialPackageActivation;
      assert.equal(editor.getEncoding(), "utf16le");
      assert.equal(editor.isSoftWrapped(), false);
    });

    it("updates editor settings that have changed between previous and current language modes", async function () {
      await lumine.packages.activatePackage("language-javascript");

      factory.maintainConfig(editor);
      await initialPackageActivation;

      assert.equal(editor.getEncoding(), "utf8");
      lumine.config.set("editor.fileEncoding", "utf16be", {
        scopeSelector: ".text.plain.null-grammar",
      });
      lumine.config.set("editor.fileEncoding", "utf16le", {
        scopeSelector: ".source.js",
      });
      assert.equal(editor.getEncoding(), "utf16be");

      editor.setEncoding("utf8");
      assert.equal(editor.getEncoding(), "utf8");

      lumine.grammars.assignLanguageMode(editor, "source.js");
      await initialPackageActivation;
      assert.equal(editor.getEncoding(), "utf16le");
    });

    it("returns a disposable that can be used to stop the registry from updating the editor's config", async function () {
      await lumine.packages.activatePackage("language-javascript");

      const previousSubscriptionCount = getSubscriptionCount(editor);
      const disposable = factory.maintainConfig(editor);
      await initialPackageActivation;
      assert.ok(getSubscriptionCount(editor) > previousSubscriptionCount);
      assert.equal(factory.managedEditors.size, 1);

      lumine.config.set("editor.fileEncoding", "utf16be");
      assert.equal(editor.getEncoding(), "utf16be");
      lumine.config.set("editor.fileEncoding", "utf8");
      assert.equal(editor.getEncoding(), "utf8");

      disposable.dispose();

      lumine.config.set("editor.fileEncoding", "utf16be");
      assert.equal(editor.getEncoding(), "utf8");
      assert.equal(getSubscriptionCount(editor), previousSubscriptionCount);
      assert.equal(retainedEditorCount(factory), 0);
    });

    it("sets the encoding based on the config", async function () {
      editor.update({ encoding: "utf8" });
      assert.equal(editor.getEncoding(), "utf8");

      lumine.config.set("editor.fileEncoding", "utf16le");
      factory.maintainConfig(editor);
      await initialPackageActivation;
      assert.equal(editor.getEncoding(), "utf16le");

      lumine.config.set("editor.fileEncoding", "utf8");
      assert.equal(editor.getEncoding(), "utf8");
    });

    it("sets the tab length based on the config", async function () {
      editor.update({ tabLength: 4 });
      assert.equal(editor.getTabLength(), 4);

      lumine.config.set("editor.tabLength", 8);
      factory.maintainConfig(editor);
      await initialPackageActivation;
      assert.equal(editor.getTabLength(), 8);

      lumine.config.set("editor.tabLength", 4);
      assert.equal(editor.getTabLength(), 4);
    });

    it('enables soft tabs when the tabType config setting is "soft"', async function () {
      lumine.config.set("editor.tabType", "soft");
      factory.maintainConfig(editor);
      await initialPackageActivation;
      assert.equal(editor.getSoftTabs(), true);
    });

    it('disables soft tabs when the tabType config setting is "hard"', async function () {
      lumine.config.set("editor.tabType", "hard");
      factory.maintainConfig(editor);
      await initialPackageActivation;
      assert.equal(editor.getSoftTabs(), false);
    });

    describe('when "tabType" is "auto" and content determines indentation', function () {
      it("enables or disables soft tabs based on the editor's content", async function () {
        await initialPackageActivation;
        await lumine.packages.activatePackage("language-javascript");
        lumine.grammars.assignLanguageMode(editor, "source.js");
        let languageMode = setupLanguageMode(editor);
        lumine.config.set("editor.tabType", "auto");
        await initialPackageActivation;
        await languageMode.ready;

        editor.setText(dedent`
          {
            hello;
          }
        `);
        let disposable = factory.maintainConfig(editor);
        assert.equal(editor.getSoftTabs(), true);

        editor.setText(dedent`
          {
          	hello;
          }
        `);

        disposable.dispose();
        disposable = factory.maintainConfig(editor);
        assert.equal(editor.getSoftTabs(), false);

        editor.setTextInBufferRange(
          new Range(Point.ZERO, Point.ZERO),
          dedent`
          /*
           * Comment with a leading space.
           */
        ` + "\n",
        );
        disposable.dispose();
        disposable = factory.maintainConfig(editor);
        assert.equal(editor.getSoftTabs(), false);

        editor.setText(dedent`
          /*
           * Comment with a leading space.
           */

          {
          	hello;
          }
        `);

        disposable.dispose();
        disposable = factory.maintainConfig(editor);
        assert.equal(editor.getSoftTabs(), false);

        editor.setText(dedent`
          /*
           * Comment with a leading space.
           */

          {
            hello;
          }
        `);
        disposable.dispose();
        factory.maintainConfig(editor);
        assert.equal(editor.getSoftTabs(), true);
      });
    });

    describe('when "tabType" is "auto" and "softTabs" supplies the fallback', function () {
      it('enables or disables soft tabs based on the "softTabs" config setting', async function () {
        factory.maintainConfig(editor);
        await initialPackageActivation;

        editor.setText("abc\ndef");
        lumine.config.set("editor.softTabs", true);
        lumine.config.set("editor.tabType", "auto");
        assert.equal(editor.getSoftTabs(), true);

        lumine.config.set("editor.softTabs", false);
        assert.equal(editor.getSoftTabs(), false);
      });
    });

    it("enables or disables soft tabs based on the config", async function () {
      editor.update({ softTabs: true });
      assert.equal(editor.getSoftTabs(), true);

      lumine.config.set("editor.tabType", "hard");
      factory.maintainConfig(editor);
      await initialPackageActivation;
      assert.equal(editor.getSoftTabs(), false);

      lumine.config.set("editor.tabType", "soft");
      assert.equal(editor.getSoftTabs(), true);

      lumine.config.set("editor.tabType", "auto");
      lumine.config.set("editor.softTabs", true);
      assert.equal(editor.getSoftTabs(), true);
    });

    it("enables or disables atomic soft tabs based on the config", async function () {
      editor.update({ atomicSoftTabs: true });
      assert.equal(editor.hasAtomicSoftTabs(), true);

      lumine.config.set("editor.atomicSoftTabs", false);
      factory.maintainConfig(editor);
      await initialPackageActivation;
      assert.equal(editor.hasAtomicSoftTabs(), false);

      lumine.config.set("editor.atomicSoftTabs", true);
      assert.equal(editor.hasAtomicSoftTabs(), true);
    });

    it("enables or disables line numbers based on the config", async function () {
      editor.update({ showLineNumbers: true });
      assert.equal(editor.showLineNumbers, true);

      lumine.config.set("editor.showLineNumbers", false);
      factory.maintainConfig(editor);
      await initialPackageActivation;
      assert.equal(editor.showLineNumbers, false);

      lumine.config.set("editor.showLineNumbers", true);
      assert.equal(editor.showLineNumbers, true);
    });

    it("sets the invisibles based on the config", async function () {
      const invisibles1 = { tab: "a", cr: false, eol: false, space: false };
      const invisibles2 = { tab: "b", cr: false, eol: false, space: false };

      editor.update({
        showInvisibles: true,
        invisibles: invisibles1,
      });
      assert.deepEqual(editor.getInvisibles(), invisibles1);

      lumine.config.set("editor.showInvisibles", true);
      lumine.config.set("editor.invisibles", invisibles2);
      factory.maintainConfig(editor);
      await initialPackageActivation;
      assert.deepEqual(editor.getInvisibles(), invisibles2);

      lumine.config.set("editor.invisibles", invisibles1);
      assert.deepEqual(editor.getInvisibles(), invisibles1);

      lumine.config.set("editor.showInvisibles", false);
      assert.deepEqual(editor.getInvisibles(), {});
    });

    it("enables or disables soft wrap based on the config", async function () {
      editor.update({ softWrapped: true });
      assert.equal(editor.isSoftWrapped(), true);

      lumine.config.set("editor.softWrap", false);
      factory.maintainConfig(editor);
      await initialPackageActivation;
      assert.equal(editor.isSoftWrapped(), false);

      lumine.config.set("editor.softWrap", true);
      assert.equal(editor.isSoftWrapped(), true);
    });

    it("sets the soft wrap indent length based on the config", async function () {
      editor.update({ softWrapHangingIndentLength: 4 });
      assert.equal(editor.getSoftWrapHangingIndentLength(), 4);

      lumine.config.set("editor.softWrapHangingIndent", 2);
      factory.maintainConfig(editor);
      await initialPackageActivation;
      assert.equal(editor.getSoftWrapHangingIndentLength(), 2);

      lumine.config.set("editor.softWrapHangingIndent", 4);
      assert.equal(editor.getSoftWrapHangingIndentLength(), 4);
    });

    it("applies scoped soft-wrap limits independently of formatting preferences", async function () {
      editor.update({
        softWrapped: true,
        editorWidthInChars: 120,
        softWrapMinColumn: 20,
        softWrapMaxColumn: 80,
      });

      assert.equal(editor.getSoftWrapColumn(), 80);

      lumine.config.set("editor.softWrap", true);
      lumine.config.set("editor.softWrapMinColumn", 20);
      lumine.config.set("editor.softWrapMaxColumn", 0);
      factory.maintainConfig(editor);
      await initialPackageActivation;
      assert.equal(editor.getSoftWrapColumn(), 120);

      lumine.config.set("editor.softWrapMaxColumn", 80);
      assert.equal(editor.getSoftWrapColumn(), 80);

      editor.update({ editorWidthInChars: 10 });
      assert.equal(editor.getSoftWrapColumn(), 20);
      lumine.config.set("editor.softWrapMinColumn", 30);
      assert.equal(editor.getSoftWrapColumn(), 30);
      lumine.config.set("editor.preferredLineLength", 60);
      assert.equal(editor.getSoftWrapColumn(), 30);
    });

    it("allows for custom definition of maximum soft wrap based on config", async function () {
      editor.update({
        softWrapped: false,
        unwrappedLineLengthLimit: 1500,
      });

      assert.equal(editor.getSoftWrapColumn(), 1500);

      lumine.config.set("editor.softWrap", false);
      lumine.config.set("editor.unwrappedLineLengthLimit", 500);
      factory.maintainConfig(editor);
      await initialPackageActivation;
      assert.equal(editor.getSoftWrapColumn(), 500);
    });

    it("sets the preferred line length based on the config", async function () {
      editor.update({ preferredLineLength: 80 });
      assert.equal(editor.getPreferredLineLength(), 80);
      const columns = [];
      const subscription = editor.onDidChangePreferredLineLength((column) => columns.push(column));

      lumine.config.set("editor.preferredLineLength", 110);
      factory.maintainConfig(editor);
      await initialPackageActivation;
      assert.equal(editor.getPreferredLineLength(), 110);

      lumine.config.set("editor.preferredLineLength", 80);
      assert.equal(editor.getPreferredLineLength(), 80);
      assert.deepEqual(columns, [110, 80]);
      subscription.dispose();
    });

    it("enables or disables auto-indent based on the config", async function () {
      editor.update({ autoIndent: true });
      assert.equal(editor.shouldAutoIndent(), true);

      lumine.config.set("editor.autoIndent", false);
      factory.maintainConfig(editor);
      await initialPackageActivation;
      assert.equal(editor.shouldAutoIndent(), false);

      lumine.config.set("editor.autoIndent", true);
      assert.equal(editor.shouldAutoIndent(), true);
    });

    it("enables or disables auto-indent-on-paste based on the config", async function () {
      editor.update({ autoIndentOnPaste: true });
      assert.equal(editor.shouldAutoIndentOnPaste(), true);

      lumine.config.set("editor.autoIndentOnPaste", false);
      factory.maintainConfig(editor);
      await initialPackageActivation;
      assert.equal(editor.shouldAutoIndentOnPaste(), false);

      lumine.config.set("editor.autoIndentOnPaste", true);
      assert.equal(editor.shouldAutoIndentOnPaste(), true);
    });

    it("enables or disables scrolling past the end of the buffer based on the config", async function () {
      editor.update({ scrollPastEnd: true });
      assert.equal(editor.getScrollPastEnd(), true);

      lumine.config.set("editor.scrollPastEnd", false);
      factory.maintainConfig(editor);
      await initialPackageActivation;
      assert.equal(editor.getScrollPastEnd(), false);

      lumine.config.set("editor.scrollPastEnd", true);
      assert.equal(editor.getScrollPastEnd(), true);
    });

    it("sets the undo grouping interval based on the config", async function () {
      editor.update({ undoGroupingInterval: 300 });
      assert.equal(editor.getUndoGroupingInterval(), 300);

      lumine.config.set("editor.undoGroupingInterval", 600);
      factory.maintainConfig(editor);
      await initialPackageActivation;
      assert.equal(editor.getUndoGroupingInterval(), 600);

      lumine.config.set("editor.undoGroupingInterval", 300);
      assert.equal(editor.getUndoGroupingInterval(), 300);
    });

    it("updates inherited scroll settings in an open editor and respects overrides", async function () {
      factory.maintainConfig(editor);
      await initialPackageActivation;
      for (const [name, getter, initial, changed] of [
        ["smoothScrolling", "getSmoothScrolling", true, false],
        ["wheelScrollMultiplier", "getWheelScrollMultiplier", 1, 1.5],
        ["wheelScrollDuration", "getWheelScrollDuration", 120, 0],
        ["altWheelScrollMultiplier", "getAltWheelScrollMultiplier", 8, 3],
        ["commandScrollDuration", "getCommandScrollDuration", 150, 0],
        ["commandScrollDistance", "getCommandScrollDistance", 0.25, 0.75],
      ]) {
        assert.equal(editor[getter](), initial, name);
        lumine.config.set(`core.${name}`, changed);
        assert.equal(editor[getter](), changed, name);
        lumine.config.set(`editor.${name}`, changed);
        lumine.config.set(`core.${name}`, initial);
        assert.equal(editor[getter](), changed, name);
        lumine.config.set(`editor.${name}`, undefined);
        assert.equal(editor[getter](), initial, name);
      }
    });

    it("sets the wheel distance multiplier based on the config", async function () {
      editor.update({ wheelScrollMultiplier: 0.5 });
      assert.equal(editor.getWheelScrollMultiplier(), 0.5);

      lumine.config.set("editor.wheelScrollMultiplier", 0.6);
      factory.maintainConfig(editor);
      await initialPackageActivation;
      assert.equal(editor.getWheelScrollMultiplier(), 0.6);

      lumine.config.set("editor.wheelScrollMultiplier", 0.7);
      assert.equal(editor.getWheelScrollMultiplier(), 0.7);
    });

    it("keeps scroll durations and command and Alt distances synchronized with the config", async function () {
      factory.maintainConfig(editor);
      await initialPackageActivation;
      for (const [setting, getter, initial, next] of [
        ["wheelScrollDuration", "getWheelScrollDuration", 150, 240],
        ["commandScrollDuration", "getCommandScrollDuration", 240, 300],
        ["altWheelScrollMultiplier", "getAltWheelScrollMultiplier", 4, 8],
        ["commandScrollDistance", "getCommandScrollDistance", 0.5, 2],
      ]) {
        lumine.config.set(`editor.${setting}`, initial);
        assert.equal(editor[getter](), initial);
        lumine.config.set(`editor.${setting}`, next);
        assert.equal(editor[getter](), next);
      }
    });

    describe("when called twice with a given editor", function () {
      it("does nothing the second time", async function () {
        editor.update({ wheelScrollMultiplier: 0.5 });

        const disposable1 = factory.maintainConfig(editor);
        const disposable2 = factory.maintainConfig(editor);
        await initialPackageActivation;

        lumine.config.set("editor.wheelScrollMultiplier", 0.6);
        assert.equal(editor.getWheelScrollMultiplier(), 0.6);

        disposable2.dispose();
        lumine.config.set("editor.wheelScrollMultiplier", 0.7);
        assert.equal(editor.getWheelScrollMultiplier(), 0.7);

        disposable1.dispose();
        lumine.config.set("editor.wheelScrollMultiplier", 0.8);
        assert.equal(editor.getWheelScrollMultiplier(), 0.7);
      });
    });
  });
});

function getSubscriptionCount(editor) {
  return (
    editor.emitter.getTotalListenerCount() +
    editor.languageMode.emitter.getTotalListenerCount() +
    editor.buffer.emitter.getTotalListenerCount() +
    editor.displayLayer.emitter.getTotalListenerCount()
  );
}

function retainedEditorCount(factory) {
  return factory.managedEditors.size;
}
