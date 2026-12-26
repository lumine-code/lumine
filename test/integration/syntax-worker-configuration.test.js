const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const injection = require.resolve("../../spec/fixtures/configurable-syntax-injection");
const timeout = 30000;

describe("Configuration changes with worker syntax", () => {
  let execution, editors, service;

  beforeEach(
    async () => {
      const { grammars, packages, workspace } = lumine;
      editors = [];
      execution = grammars.syntaxExecution;
      grammars.syntaxExecution = "worker";
      await packages.activatePackage("language-javascript");
      await packages.activatePackage("language-json");
      globalThis.attachToDOM(workspace.getElement());

      for (const [file, text, scope] of [
        ["example.js", "const value = 1;\n", "source.js"],
        ["example.json", '// sample\n{"value": 1}\n', "source.json"],
      ]) {
        const editor = await workspace.open(path.join(lumine.getConfigDirPath(), file));
        editors.push(editor);
        editor.setText(text);
        assert.equal(editor.getGrammar().scopeName, scope);
        assert.equal(editor.getBuffer().getLanguageMode().asynchronousSyntax, true);
        assert.equal(await editor.whenGrammarSettled(), true);
      }
      service = grammars.syntaxWorkerService;
    },
    { timeout },
  );

  afterEach(() => {
    for (const editor of editors ?? []) editor.destroy();
    lumine.grammars.syntaxWorkerService?.dispose();
    lumine.grammars.syntaxWorkerService = null;
    lumine.grammars.syntaxExecution = execution;
  });

  const token = (editor) => editor.getBuffer().getSyntaxSnapshotToken();
  const sessionId = (editor) => editor.getBuffer().getLanguageMode().session.id;
  const jsonTemplate = 'const data = `{"value": 1}`;\n';
  async function hasJsonInjection(editor) {
    const [scope] = await editor.getScopeDescriptorsForBufferPositions([[0, 17]]);
    return scope.getScopesArray().includes("source.json");
  }
  const configurePayloads = (request) =>
    request.mock.calls
      .map((call) => call.arguments)
      .filter(([operation]) => operation === "configure")
      .map(([, payload]) => payload);

  it(
    "keeps both syntax snapshots current after changing the editor font size",
    { timeout: timeout },
    async (t) => {
      const before = editors.map(token);
      for (const snapshot of before) assert.notEqual(snapshot, null);
      const request = t.mock.method(service.client, "request");
      const receive = t.mock.method(service, "receive");

      const { config } = lumine;
      config.set("editor.fontSize", config.get("editor.fontSize") + 1);
      const during = editors.map(token);
      await service.ensureEnvironment();
      for (const editor of editors) assert.equal(await editor.whenGrammarSettled(), true);

      assert.equal(configurePayloads(request).length, 1, "configuration RPCs");
      assert.equal(
        receive.mock.calls
          .map((call) => call.arguments)
          .filter(([event]) => event.event === "invalidate").length,
        0,
        "worker invalidations",
      );
      for (const [index, editor] of editors.entries()) {
        assert.equal(during[index], before[index]);
        assert.equal(token(editor), before[index]);
      }
    },
  );

  it(
    "invalidates only the JSON document when a batch changes its comment query",
    { timeout: timeout },
    async (t) => {
      const [javascript, json] = editors;
      const scopes = async () =>
        (await json.getScopeDescriptorsForBufferPositions([[0, 3]]))[0].getScopesArray();
      const setting = "language-json.allowCommentsInJsonFiles";
      const invalidComment = "invalid.illegal.comment.json";
      const before = editors.map(token);
      assert.ok(!(await scopes()).includes(invalidComment));
      const request = t.mock.method(service.client, "request");
      const receive = t.mock.method(service, "receive");
      const invalidated = () =>
        receive.mock.calls
          .map((call) => call.arguments)
          .filter(([event]) => event.event === "invalidate")
          .map(([event]) => event.session);

      const { config } = lumine;
      config.set(setting, false, { scopeSelector: ".source.js", save: false });
      await service.ensureEnvironment();
      assert.ok(!(await scopes()).includes(invalidComment));
      assert.deepEqual(invalidated(), []);
      assert.equal(token(javascript), before[0]);
      assert.equal(token(json), before[1]);
      request.mock.resetCalls();

      config.transact(() => {
        config.set("editor.fontSize", config.get("editor.fontSize") + 1, { save: false });
        config.set(setting, false, { scopeSelector: ".source.json", local: true });
      });
      await service.ensureEnvironment();
      assert.equal(await json.whenGrammarSettled(), true);
      assert.ok((await scopes()).includes(invalidComment));

      const payloads = configurePayloads(request);
      assert.equal(payloads.length, 1, "configuration RPCs");
      assert.deepEqual(payloads[0]?.changes, [
        { keyPath: "editor.fontSize", scopeSelector: null, source: config.mainSource },
        {
          keyPath: setting,
          scopeSelector: ".source.json",
          source: config.mainSource,
          local: true,
        },
      ]);
      assert.deepEqual(invalidated(), [sessionId(json)]);
      assert.equal(token(javascript), before[0]);
      assert.notEqual(token(json), before[1]);
    },
  );

  for (const [method, reader, invalidatesOnlyJavaScript] of [
    ["registerDynamicInjection", "an injection callback reads the setting", true],
    ["registerBroadConfigInjection", "an injection callback reads the full configuration", true],
    ["registerConditionalInjection", "the module factory reads the setting", false],
  ]) {
    it(`refreshes a live injection when ${reader}`, { timeout: timeout }, async () => {
      const { config, grammars } = lumine;
      const [javascript, json] = editors;
      const setting = "editor.showInvisibles";
      javascript.setText(jsonTemplate);
      config.set(setting, true);

      const registration = grammars.registerSyntaxModule(injection, { method });
      try {
        await service.ensureEnvironment();
        assert.equal(await hasJsonInjection(javascript), true);
        assert.equal(await json.whenGrammarSettled(), true);
        const before = token(json);

        config.set(setting, false);
        await service.ensureEnvironment();
        assert.equal(await hasJsonInjection(javascript), false);
        if (invalidatesOnlyJavaScript) assert.equal(token(json), before);

        config.set(setting, true);
        await service.ensureEnvironment();
        assert.equal(await hasJsonInjection(javascript), true);
      } finally {
        registration.dispose();
        await service.ensureEnvironment();
      }
      assert.equal(await hasJsonInjection(javascript), false);
    });
  }

  const scopeSelector = ".source.syntax-inventory-test";
  const source = "syntax-inventory-test";
  for (const [method, reader, target] of [
    ["registerSourceInjection", "an injection callback reads its configuration sources", source],
    ["registerSelectorInjection", "the module factory reads its scope selectors", scopeSelector],
  ]) {
    it(`refreshes a live injection when ${reader}`, { timeout: timeout }, async () => {
      const { config, grammars } = lumine;
      const [javascript] = editors;
      const setting = "editor.showInvisibles";
      const options = { scopeSelector, source };
      javascript.setText(jsonTemplate);

      const registration = grammars.registerSyntaxModule(injection, { method, args: [target] });
      try {
        await service.ensureEnvironment();
        assert.equal(await hasJsonInjection(javascript), false);

        config.set(setting, true, options);
        await service.ensureEnvironment();
        assert.equal(await hasJsonInjection(javascript), true);

        config.unset(setting, options);
        await service.ensureEnvironment();
        assert.equal(await hasJsonInjection(javascript), false);
      } finally {
        config.unset(setting, options);
        registration.dispose();
        await service.ensureEnvironment();
      }
    });
  }
});
