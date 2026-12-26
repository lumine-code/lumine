const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const { constant } = require("@lumine-code/underscore-plus");
const CSON = require("@lumine-code/season");
const GrammarRegistry = require("../../src/syntax/grammar-registry");
const TreeSitterGrammar = require("../../src/syntax/tree-sitter/grammar");
const TextBuffer = require("../../src/buffer/text-buffer");
const os = require("node:os");
const path = require("node:path");

describe("Inline syntax request epochs", () => {
  let registry, buffer, mode, grammar, grammars, registrations;
  const scope = "source.test.request-epoch";

  function addGrammar(scopeName = scope) {
    const file = require.resolve("language-javascript/grammars/javascript.json");
    const config = CSON.readFileSync(file);
    const entry = new TreeSitterGrammar(registry, file, {
      ...config,
      scopeName,
      injectionNames: [scopeName],
    });
    grammars.push(entry);
    registrations.push(registry.addGrammar(entry));
    return entry;
  }

  beforeEach(async () => {
    registry = new GrammarRegistry({ config: lumine.config, syntaxExecution: "inline" });
    grammars = [];
    registrations = [];
    grammar = addGrammar();
    buffer = new TextBuffer({ text: "const value = 1;\n" });
    registry.assignLanguageMode(buffer, scope);
    mode = buffer.getLanguageMode();
    await mode.ready;
    await mode.atGrammarSettlement();
  });

  afterEach(() => {
    buffer.destroy();
    for (const registration of registrations) registration.dispose();
    for (const entry of grammars) entry.deactivate();
    registry.clear();
  });

  it("retains request ownership through an unchanged-text parser update", async () => {
    const revision = buffer.getTextRevision();
    const generation = mode.getSyntaxGeneration();
    const epoch = mode.getSyntaxRequestEpoch();
    mode.requestDocumentUpdate();
    await mode.atGrammarSettlement();
    assert.equal(buffer.getTextRevision(), revision);
    assert.ok(mode.getSyntaxGeneration() > generation);
    assert.equal(mode.getSyntaxRequestEpoch(), epoch);
  });

  it("keeps content generations separate from configuration during an edit", async () => {
    const epoch = mode.getSyntaxRequestEpoch();
    const generation = mode.getSyntaxGeneration();
    buffer.insert([0, 0], " ");
    await mode.atGrammarSettlement();
    assert.ok(mode.getSyntaxGeneration() > generation);
    assert.equal(mode.getSyntaxRequestEpoch(), epoch);
  });

  it("invalidates requests when root-range policy is installed or removed", () => {
    const before = mode.getSyntaxRequestEpoch();
    const registration = registry.setRootLanguageRanges(buffer, () => null);
    const installed = mode.getSyntaxRequestEpoch();
    assert.ok(installed > before);
    registration.dispose();
    assert.ok(mode.getSyntaxRequestEpoch() > installed);
  });

  it("invalidates root-range policy changes while the parser is still cold", async (t) => {
    const language = await grammar.getLanguage();
    let release;
    t.mock.method(grammar, "getLanguage", constant(new Promise((resolve) => (release = resolve))));
    const coldBuffer = new TextBuffer({ text: "const cold = 1;" });
    registry.assignLanguageMode(coldBuffer, scope);
    const coldMode = coldBuffer.getLanguageMode();
    try {
      assert.equal(coldMode.rootLanguageLayer, null);
      const before = coldMode.getSyntaxRequestEpoch();
      const policy = registry.setRootLanguageRanges(coldBuffer, () => null);
      assert.ok(coldMode.getSyntaxRequestEpoch() > before);
      policy.dispose();
      release(language);
      await coldMode.ready;
    } finally {
      release(language);
      coldBuffer.destroy();
    }
  });

  it("invalidates requests when its buffer path changes", () => {
    const before = mode.getSyntaxRequestEpoch();
    buffer.setPath(path.join(os.tmpdir(), "request-epoch.js"));
    assert.ok(mode.getSyntaxRequestEpoch() > before);
  });

  it("invalidates requests when a highlight predicate's configuration changes", async () => {
    const setting = "editor.showInvisibles";
    await grammar.setQueryForTest(
      "highlightsQuery",
      `((identifier) @variable.test (#is? test.config "${setting}"))`,
    );
    await mode.atGrammarSettlement();
    const before = mode.getSyntaxRequestEpoch();
    const { config } = registry;
    const options = { local: true, scopeSelector: `.${scope}` };
    try {
      config.set(setting, !config.get(setting, { scope: [scope] }), options);
      assert.ok(mode.getSyntaxRequestEpoch() > before);
    } finally {
      config.unset(setting, options);
    }
  });

  it("invalidates requests when a query is replaced", async () => {
    const before = mode.getSyntaxRequestEpoch();
    await grammar.setQueryForTest("highlightsQuery", "(identifier) @variable.test");
    await mode.atGrammarSettlement();
    assert.ok(mode.getSyntaxRequestEpoch() > before);
  });

  it("retains request ownership while an existing query reload is processed", async () => {
    const before = mode.getSyntaxRequestEpoch();
    await mode.rootLanguageLayer.scheduleQueryReload("highlightsQuery");
    assert.equal(mode.getSyntaxRequestEpoch(), before);
  });

  it("invalidates requests when injection points are added or removed", () => {
    const before = mode.getSyntaxRequestEpoch();
    const registration = registry.addInjectionPoint(scope, {
      type: "comment",
      language: () => null,
      content: (node) => node,
    });
    const installed = mode.getSyntaxRequestEpoch();
    assert.ok(installed > before);
    registration.dispose();
    assert.ok(mode.getSyntaxRequestEpoch() > installed);
  });

  it("invalidates requests when an injection grammar is added or removed", () => {
    const before = mode.getSyntaxRequestEpoch();
    addGrammar("source.test.request-epoch-injection");
    const added = mode.getSyntaxRequestEpoch();
    assert.ok(added > before);
    registrations.pop().dispose();
    assert.ok(mode.getSyntaxRequestEpoch() > added);
  });

  it("invalidates requests when its language mode is destroyed", () => {
    const before = mode.getSyntaxRequestEpoch();
    buffer.destroy();
    assert.ok(mode.getSyntaxRequestEpoch() > before);
  });
});
