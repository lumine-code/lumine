const { describe, it, beforeEach } = require("node:test");
const assert = require("node:assert/strict");
const GrammarRegistry = require("../../../../src/syntax/grammar-registry");
const {
  useGrammars,
  attachLanguageMode,
  openEditor,
  javascript,
  regex,
  html,
} = require("../../../helpers/tree-sitter-language-mode");

const createGrammar = useGrammars();
let editor, buffer;
beforeEach(async () => {
  editor = await openEditor();
  buffer = editor.getBuffer();
});
describe("atGrammarSettlement", () => {
  async function buildLanguageMode() {
    const grammar = createGrammar(javascript);
    const languageMode = attachLanguageMode(buffer, grammar);
    await languageMode.ready;
    return languageMode;
  }

  it("rescans new layers and work created while an earlier batch settles", async (t) => {
    const languageMode = await buildLanguageMode();
    const rootLayer = languageMode.rootLanguageLayer;
    const rootQuery = Promise.withResolvers();
    const rootDrain = Promise.withResolvers();
    const lateQuery = Promise.withResolvers();
    const lateDrain = Promise.withResolvers();
    const lateLayer = {
      grammar: { queryPaths: { tagsQuery: "late-tags.scm" } },
      queryReloadPromise: lateQuery.promise,
      injectionPopulationDrainPromise: lateDrain.promise,
      destroy() {},
    };
    const layers = [rootLayer];
    rootLayer.queryReloadPromise = rootQuery.promise;
    rootLayer.injectionPopulationDrainPromise = rootDrain.promise;
    const getLayers = t.mock.method(languageMode, "getAllLanguageLayers", () => layers);
    let settled = false;

    const settlement = languageMode.atGrammarSettlement().then((transaction) => {
      settled = true;
      return transaction;
    });
    await conditionPromise(() => getLayers.mock.callCount() >= 1);
    assert.equal(settled, false);

    rootLayer.queryReloadPromise = null;
    rootLayer.injectionPopulationDrainPromise = null;
    layers.push(lateLayer);
    rootQuery.resolve();
    rootDrain.resolve();
    await conditionPromise(() => getLayers.mock.callCount() >= 2);
    assert.equal(settled, false);

    lateLayer.queryReloadPromise = null;
    lateLayer.injectionPopulationDrainPromise = null;
    lateQuery.resolve();
    lateDrain.resolve();

    const transaction = await settlement;
    assert.equal(transaction.parseError, null);
    assert.equal(languageMode.hasQuery("tagsQuery"), true);
  });

  it("publishes late injections synchronously when their grammar is already loaded", async () => {
    const rootConfig = { treeSitter: { ...javascript.config.treeSitter } };
    delete rootConfig.treeSitter.tagsQuery;
    const rootGrammar = createGrammar(javascript, rootConfig);
    const injectedGrammar = createGrammar(html, {
      injectionNames: ["late-capture-html"],
    });

    await injectedGrammar.setQueryForTest("tagsQuery", "(text) @name");
    rootGrammar.addInjectionPoint({
      type: "identifier",
      language: () => "late-capture-html",
      content: (node) => node,
      includeChildren: true,
      languageScope: null,
    });
    buffer.setText("const alpha = one;\nconst beta = two;\nconst gamma = three;");
    const languageMode = attachLanguageMode(buffer, rootGrammar, {
      injectionCandidateChunkRows: 1,
      injectionCandidateChunkCodeUnits: 16,
    });
    await languageMode.ready;
    assert.equal(languageMode.hasQuery("tagsQuery"), false);
    languageMode.syncTimeoutMicros = 1000000;
    await new Promise((resolve) => setImmediate(resolve));

    const registration = lumine.grammars.addGrammar(injectedGrammar);

    try {
      assert.equal(languageMode.publicationPending, false);
      assert.equal(languageMode.hasQuery("tagsQuery"), true);
      const groups = await editor.getGrammarQueryCaptureGroups("tagsQuery");
      assert.equal(
        groups.some(({ grammar: groupGrammar }) => groupGrammar === injectedGrammar),
        true,
      );
    } finally {
      buffer.setLanguageMode(null);
      registration.dispose();
      injectedGrammar.deactivate();
    }
  });

  it("propagates a layer settlement failure", async () => {
    const languageMode = await buildLanguageMode();
    languageMode.rootLanguageLayer.queryReloadPromise = Promise.reject(
      new Error("query reload failed"),
    );

    await assert.rejects(languageMode.atGrammarSettlement(), { message: "query reload failed" });
    languageMode.rootLanguageLayer.queryReloadPromise = null;
  });
});

describe("grammar removal lifecycle", () => {
  it("abandons yielded and queued injection discovery when window unload begins", async (t) => {
    const registry = new GrammarRegistry({ config: lumine.config });
    const grammar = createGrammar(javascript, {}, registry);
    const rootRegistration = registry.addGrammar(grammar);
    const injectedGrammar = createGrammar(regex, {}, registry);
    const injectedRegistration = registry.addGrammar(injectedGrammar);
    const injection = registry.addInjectionPoint(grammar.scopeName, {
      type: "regex_pattern",
      language: () => "js-regex",
      content: (node) => node,
    });
    buffer.setText("const first = /a/;\nconst second = /b/;\n");
    registry.assignLanguageMode(buffer, grammar.scopeName);
    const mode = buffer.getLanguageMode();
    let resume;

    try {
      await mode.ready;
      await mode.atGrammarSettlement();
      mode.synchronousUpdates = false;
      mode.injectionCandidateChunkRows = 1;
      let yielded;
      const waiting = new Promise((resolve) => (yielded = resolve));
      t.mock.method(
        mode,
        "_yieldForInjectionCandidateScan",
        () =>
          new Promise((resolve) => {
            resume = resolve;
            yielded();
          }),
      );
      const layer = mode.rootLanguageLayer;
      const reconcile = t.mock.method(layer, "_reconcileInjections");
      const parse = t.mock.method(mode, "parse");
      const population = layer._populateInjections(buffer.getRange(), null);
      await waiting;
      layer._populateInjections(buffer.getRange(), null);

      registry.beginWindowUnload();
      resume();
      await population;

      assert.equal(reconcile.mock.callCount(), 0);
      assert.equal(parse.mock.callCount(), 0);
      assert.deepEqual(layer.pendingInjectionPopulationRequests, []);
      assert.equal(layer.injectionPopulationDrainPromise, null);
    } finally {
      resume?.();
      buffer.setLanguageMode(null);
      injection.dispose();
      injectedRegistration.dispose();
      rootRegistration.dispose();
      injectedGrammar.deactivate();
      registry.clear();
    }
  });

  it("releases injection and root-range registrations during window unload without parsing", async (t) => {
    const registry = new GrammarRegistry({ config: lumine.config });
    const grammar = createGrammar(javascript, {}, registry);
    const rootRegistration = registry.addGrammar(grammar);
    const injectedGrammar = createGrammar(regex, {}, registry);
    const injectedRegistration = registry.addGrammar(injectedGrammar);
    const injectionPoint = {
      type: "regex_pattern",
      language: () => "js-regex",
      content: (node) => node,
    };
    const injection = registry.addInjectionPoint(grammar.scopeName, injectionPoint);
    buffer.setText("const expression = /ab+/;");
    const rootRanges = registry.setRootLanguageRanges(buffer, () => [buffer.getRange()]);
    registry.assignLanguageMode(buffer, grammar.scopeName);
    const mode = buffer.getLanguageMode();

    try {
      await mode.ready;
      await mode.atGrammarSettlement();
      const [child] = mode.getAllInjectionLayers();
      assert.equal(child.grammar, injectedGrammar);
      const rootTree = mode.tree;
      const childTree = child.tree;
      const populate = t.mock.method(mode.rootLanguageLayer, "_performPopulateInjections");
      const parse = t.mock.method(mode, "parse");
      const updateChild = t.mock.method(child, "update");
      const removed = t.mock.fn();
      const subscription = grammar.onDidRemoveInjectionPoint(removed);

      registry.beginWindowUnload();
      injection.dispose();
      rootRanges.dispose();
      injectedRegistration.dispose();
      grammar.addInjectionPoint(injectionPoint);
      grammar.removeInjectionPoint(injectionPoint);

      assert.equal(grammar.injectionPointsByType.regex_pattern, undefined);
      assert.equal(registry.rootLanguageRangesByBuffer.has(buffer), false);
      assert.equal(registry.grammarForId(injectedGrammar.scopeName), undefined);
      assert.equal(removed.mock.callCount(), 2);
      assert.equal(mode.tree, rootTree);
      assert.equal(child.tree, childTree);
      assert.equal(populate.mock.callCount(), 0);
      assert.equal(parse.mock.callCount(), 0);
      assert.equal(updateChild.mock.callCount(), 0);
      buffer.setLanguageMode(null);
      assert.equal(child.destroyed, true);
      assert.equal(mode.rootLanguageLayer, null);
      subscription.dispose();
    } finally {
      buffer.setLanguageMode(null);
      injection.dispose();
      rootRanges.dispose();
      injectedRegistration.dispose();
      rootRegistration.dispose();
      injectedGrammar.deactivate();
      registry.clear();
    }
  });

  function registerInjectionGrammar() {
    const injectedGrammar = createGrammar(regex, {
      scopeName: "source.grammar-removal-lifecycle",
      injectionNames: ["grammar-removal-lifecycle"],
    });
    return {
      grammar: injectedGrammar,
      registration: lumine.grammars.addGrammar(injectedGrammar),
    };
  }

  function buildLanguageMode() {
    const grammar = createGrammar(javascript);
    const languageMode = attachLanguageMode(buffer, grammar);
    return languageMode;
  }

  it("allows an injection grammar to be removed before the root layer is ready", async () => {
    const injected = registerInjectionGrammar();
    try {
      const languageMode = buildLanguageMode();
      assert.equal(languageMode.rootLanguageLayer, null);

      assert.doesNotThrow(() => injected.registration.dispose());
      await languageMode.ready;
      assert.notEqual(languageMode.rootLanguageLayer, null);
    } finally {
      injected.registration.dispose();
      injected.grammar.subscriptions.dispose();
    }
  });

  it("allows an injection grammar to be removed after the buffer's mode is destroyed", async () => {
    const injected = registerInjectionGrammar();
    try {
      const languageMode = buildLanguageMode();
      await languageMode.ready;
      languageMode.destroy();
      assert.equal(buffer.getLanguageMode(), languageMode);
      assert.equal(languageMode.rootLanguageLayer, null);

      assert.doesNotThrow(() => injected.registration.dispose());
      assert.equal(lumine.grammars.grammarForId(injected.grammar.scopeName), undefined);
    } finally {
      injected.registration.dispose();
      injected.grammar.subscriptions.dispose();
    }
  });
});
