const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const Config = require("../../../../src/config/config");
const ScopeResolver = require("../../../../src/syntax/scope-resolver");
const TreeSitterGrammar = require("../../../../src/syntax/tree-sitter/grammar");
const TreeSitterLanguageMode = require("../../../../src/syntax/tree-sitter/language-mode");
const CSON = require("@lumine-code/season");

const grammarPath = require.resolve("language-javascript/grammars/javascript.json");
const grammarConfig = CSON.readFileSync(grammarPath);

describe("Tree-sitter configuration-dependent highlighting", () => {
  let config, editors, grammars;

  beforeEach(() => {
    editors = [];
    grammars = [];
    config = new Config({ mainSource: "highlight-test.json", saveCallback() {} });
    config.setSchema("syntax", {
      type: "object",
      properties: {
        enabled: { type: "boolean", default: true },
        unrelated: { type: "boolean", default: false },
      },
    });
    config.resetUserSettings({ "*": {} });
  });

  afterEach(() => {
    for (const editor of editors) editor.destroy();
    for (const grammar of grammars) grammar.deactivate();
    ScopeResolver.clearConfigCache();
  });

  async function setUp(predicate = '(#is? test.config "syntax.enabled true")') {
    const editor = await lumine.workspace.open("");
    editors.push(editor);
    const buffer = editor.getBuffer();
    buffer.setText("VALUE");
    const grammar = new TreeSitterGrammar(lumine.grammars, grammarPath, {
      ...grammarConfig,
      treeSitter: { ...grammarConfig.treeSitter, injectionsQuery: [] },
    });
    grammars.push(grammar);
    await grammar.setQueryForTest(
      "highlightsQuery",
      `((identifier) @constant.other.test
         ${predicate}
         (#set! capture.final true))
       ((identifier) @variable.other.test
         (#set! capture.shy true))`,
    );
    const mode = new TreeSitterLanguageMode({
      buffer,
      grammar,
      config,
      grammars: lumine.grammars,
    });
    buffer.setLanguageMode(mode);
    await mode.ready;
    return { editor, buffer, grammar, mode };
  }

  function scopesAt(mode) {
    return mode.scopeDescriptorForPosition([0, 2]).getScopesArray();
  }

  function iteratorScopes(mode) {
    const iterator = mode.buildHighlightIterator();
    return iterator
      .seek({ row: 0, column: 2 }, 0)
      .map((id) => mode.grammar.scopeNameForScopeId(id));
  }

  it("defers global grammar observation until construction has returned", async (t) => {
    const editor = await lumine.workspace.open("");
    editors.push(editor);
    const buffer = editor.getBuffer();
    buffer.setText("VALUE");
    const grammar = new TreeSitterGrammar(lumine.grammars, grammarPath, {
      ...grammarConfig,
      treeSitter: { ...grammarConfig.treeSitter, injectionsQuery: [] },
    });
    grammars.push(grammar);
    await grammar.setQueryForTest(
      "highlightsQuery",
      "((identifier) @constant.other.test (#is? test.config syntax.enabled))",
    );
    t.mock.method(lumine.grammars, "onDidAddGrammar");
    const mode = new TreeSitterLanguageMode({
      buffer,
      grammar,
      config,
      grammars: lumine.grammars,
    });
    assert.equal(lumine.grammars.onDidAddGrammar.mock.callCount(), 0);
    buffer.setLanguageMode(mode);
    await mode.ready;
    assert.notEqual(lumine.grammars.onDidAddGrammar.mock.callCount(), 0);
    assert.ok(scopesAt(mode).includes("constant.other.test"));
    config.set("syntax.enabled", false);
    assert.ok(!scopesAt(mode).includes("constant.other.test"));
    config.set("syntax.enabled", true);
    assert.ok(scopesAt(mode).includes("constant.other.test"));
  });

  it("updates cached descriptors, iterators and rendered lines synchronously without parsing", async (t) => {
    const { editor, buffer, mode } = await setUp();
    mode.useAsyncParsing = false;
    const tree = mode.rootLanguageLayer.tree;
    const firstDescriptor = mode.scopeDescriptorForPosition([0, 2]);
    const firstLine = editor.displayLayer.getScreenLines(0, 1)[0];
    assert.ok(firstDescriptor.getScopesArray().includes("constant.other.test"));
    assert.ok(iteratorScopes(mode).includes("constant.other.test"));
    const observedScopes = [];
    const subscription = mode.onDidChangeHighlighting((range) => {
      assert.deepEqual(range, buffer.getRange());
      observedScopes.push(scopesAt(mode));
    });
    t.mock.method(mode.rootLanguageLayer, "update");
    t.mock.method(mode, "emitFoldUpdate");

    config.set("syntax.enabled", false);
    assert.ok(scopesAt(mode).includes("variable.other.test"));
    assert.ok(!scopesAt(mode).includes("constant.other.test"));
    assert.ok(iteratorScopes(mode).includes("variable.other.test"));
    assert.notEqual(mode.scopeDescriptorForPosition([0, 2]), firstDescriptor);
    const disabledLine = editor.displayLayer.getScreenLines(0, 1)[0];
    assert.notEqual(disabledLine, firstLine);
    assert.notDeepEqual(disabledLine.tags, firstLine.tags);

    config.set("syntax.enabled", true);
    assert.ok(scopesAt(mode).includes("constant.other.test"));
    assert.ok(iteratorScopes(mode).includes("constant.other.test"));
    assert.deepEqual(editor.displayLayer.getScreenLines(0, 1)[0].tags, firstLine.tags);
    assert.deepEqual(
      observedScopes.map((scopes) => scopes.at(-1)),
      ["variable.other.test", "constant.other.test"],
    );
    assert.equal(mode.rootLanguageLayer.tree, tree);
    assert.equal(mode.rootLanguageLayer.update.mock.callCount(), 0);
    assert.equal(mode.emitFoldUpdate.mock.callCount(), 0);
    subscription.dispose();
  });

  it("invalidates semantic snapshot tokens when query configuration changes without parsing", async () => {
    const { buffer, mode } = await setUp();
    const token = buffer.getSyntaxSnapshotToken();
    const tree = mode.tree;
    const revision = buffer.getTextRevision();

    config.set("syntax.enabled", false);

    assert.equal(buffer.getTextRevision(), revision);
    assert.equal(mode.tree, tree);
    assert.notEqual(buffer.getSyntaxSnapshotToken(), token);
  });

  it("discards prepared scopes from a superseded configuration without reparsing", async (t) => {
    const { editor, mode } = await setUp();
    const original = editor.displayLayer.getScreenLines(0, 1)[0].tags;
    const tree = mode.tree;
    mode.syncTimeoutMicros = 0;
    t.mock.method(mode, "shouldParseSynchronously", () => false);
    config.set("syntax.enabled", false);
    const pending = mode.presentation.promise;
    assert.notEqual(pending, null);
    config.set("syntax.enabled", true);
    await pending;
    await mode.atGrammarSettlement();
    assert.equal(mode.tree, tree);
    assert.deepEqual(editor.displayLayer.getScreenLines(0, 1)[0].tags, original);
    assert.equal(
      mode.highlightCache.snapshots.at(-1).stamp.generation,
      mode.presentation.generation,
    );
  });

  for (const [description, predicate, initiallyEnabled] of [
    ["refuted", "(#is-not? test.config syntax.enabled)", false],
    ["set", "(#set! test.config syntax.enabled)", true],
  ]) {
    it(`refreshes ${description} configuration predicates`, async () => {
      const { mode } = await setUp(predicate);
      assert.equal(scopesAt(mode).includes("constant.other.test"), initiallyEnabled);
      config.set("syntax.enabled", false);
      assert.equal(scopesAt(mode).includes("constant.other.test"), !initiallyEnabled);
      config.set("syntax.enabled", true);
      assert.equal(scopesAt(mode).includes("constant.other.test"), initiallyEnabled);
    });
  }

  it("keeps highlight caches when unrelated settings change", async (t) => {
    const { editor, mode } = await setUp();
    const descriptor = mode.scopeDescriptorForPosition([0, 2]);
    const line = editor.displayLayer.getScreenLines(0, 1)[0];
    const changed = t.mock.fn();
    const subscription = mode.onDidChangeHighlighting(changed);
    config.set("syntax.unrelated", true);
    assert.equal(mode.scopeDescriptorForPosition([0, 2]), descriptor);
    assert.equal(editor.displayLayer.getScreenLines(0, 1)[0], line);
    assert.equal(changed.mock.callCount(), 0);
    subscription.dispose();
  });

  it("refreshes scoped settings and broader configuration resets", async () => {
    const { mode } = await setUp();
    assert.ok(scopesAt(mode).includes("constant.other.test"));
    config.set("syntax.enabled", false, { scopeSelector: ".source.js" });
    assert.ok(scopesAt(mode).includes("variable.other.test"));
    config.resetUserSettings({ "*": {} });
    assert.equal(config.get("syntax.enabled", { scope: ["source.js"] }), true);
    assert.ok(scopesAt(mode).includes("constant.other.test"));
  });

  it("disposes a destroyed mode's listener while another mode stays subscribed", async (t) => {
    const { mode } = await setUp();
    const { mode: remainingMode } = await setUp();
    const changed = t.mock.method(mode, "configurationChanged");
    config.set("syntax.enabled", false);
    assert.equal(changed.mock.callCount(), 1);
    assert.ok(scopesAt(remainingMode).includes("variable.other.test"));
    mode.destroy();
    config.set("syntax.enabled", true);
    assert.equal(changed.mock.callCount(), 1);
    assert.ok(scopesAt(remainingMode).includes("constant.other.test"));
  });

  it("subscribes to the current emitter after the same configuration object is reset", async () => {
    const { mode } = await setUp();
    assert.ok(scopesAt(mode).includes("constant.other.test"));
    mode.destroy();
    config.clear();
    config.setSchema("syntax", {
      type: "object",
      properties: { enabled: { type: "boolean", default: true } },
    });
    config.resetUserSettings({ "*": {} });
    const { mode: replacementMode } = await setUp();
    assert.ok(scopesAt(replacementMode).includes("constant.other.test"));
    config.set("syntax.enabled", false);
    assert.ok(scopesAt(replacementMode).includes("variable.other.test"));
    config.set("syntax.enabled", true);
    assert.ok(scopesAt(replacementMode).includes("constant.other.test"));
  });
});
