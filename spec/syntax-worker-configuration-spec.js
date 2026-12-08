const path = require("node:path");
const injection = require.resolve("./fixtures/configurable-syntax-injection");
const timeout = 30000;

describe("Configuration changes with worker syntax", () => {
  let execution, editors, service;

  beforeEach(async () => {
    jasmine.useRealClock();
    const { grammars, packages, workspace } = lumine;
    editors = [];
    execution = grammars.syntaxExecution;
    grammars.syntaxExecution = "worker";
    await packages.activatePackage("language-javascript");
    await packages.activatePackage("language-json");
    jasmine.attachToDOM(workspace.getElement());

    for (const [file, text, scope] of [
      ["example.js", "const value = 1;\n", "source.js"],
      ["example.json", '// sample\n{"value": 1}\n', "source.json"],
    ]) {
      const editor = await workspace.open(path.join(lumine.getConfigDirPath(), file));
      editors.push(editor);
      editor.setText(text);
      expect(editor.getGrammar().scopeName).toBe(scope);
      expect(editor.getBuffer().getLanguageMode().asynchronousSyntax).toBeTrue();
      expect(await editor.whenGrammarSettled()).toBeTrue();
    }
    service = grammars.syntaxWorkerService;
  }, timeout);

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
    request.calls
      .allArgs()
      .filter(([operation]) => operation === "configure")
      .map(([, payload]) => payload);

  it(
    "keeps both syntax snapshots current after changing the editor font size",
    async () => {
      const before = editors.map(token);
      for (const snapshot of before) expect(snapshot).not.toBeNull();
      const request = spyOn(service.client, "request").and.callThrough();
      const receive = spyOn(service, "receive").and.callThrough();

      const { config } = lumine;
      config.set("editor.fontSize", config.get("editor.fontSize") + 1);
      const during = editors.map(token);
      await service.ensureEnvironment();
      for (const editor of editors) expect(await editor.whenGrammarSettled()).toBeTrue();

      expect(configurePayloads(request).length).withContext("configuration RPCs").toBe(1);
      expect(receive.calls.allArgs().filter(([event]) => event.event === "invalidate").length)
        .withContext("worker invalidations")
        .toBe(0);
      for (const [index, editor] of editors.entries()) {
        expect(during[index]).toBe(before[index]);
        expect(token(editor)).toBe(before[index]);
      }
    },
    timeout,
  );

  it(
    "invalidates only the JSON document when a batch changes its comment query",
    async () => {
      const [javascript, json] = editors;
      const scopes = async () =>
        (await json.getScopeDescriptorsForBufferPositions([[0, 3]]))[0].getScopesArray();
      const setting = "language-json.allowCommentsInJsonFiles";
      const invalidComment = "invalid.illegal.comment.json";
      const before = editors.map(token);
      expect(await scopes()).not.toContain(invalidComment);
      const request = spyOn(service.client, "request").and.callThrough();
      const receive = spyOn(service, "receive").and.callThrough();
      const invalidated = () =>
        receive.calls
          .allArgs()
          .filter(([event]) => event.event === "invalidate")
          .map(([event]) => event.session);

      const { config } = lumine;
      config.set(setting, false, { scopeSelector: ".source.js", save: false });
      await service.ensureEnvironment();
      expect(await scopes()).not.toContain(invalidComment);
      expect(invalidated()).toEqual([]);
      expect(token(javascript)).toBe(before[0]);
      expect(token(json)).toBe(before[1]);
      request.calls.reset();

      config.transact(() => {
        config.set("editor.fontSize", config.get("editor.fontSize") + 1, { save: false });
        config.set(setting, false, { scopeSelector: ".source.json", local: true });
      });
      await service.ensureEnvironment();
      expect(await json.whenGrammarSettled()).toBeTrue();
      expect(await scopes()).toContain(invalidComment);

      const payloads = configurePayloads(request);
      expect(payloads.length).withContext("configuration RPCs").toBe(1);
      expect(payloads[0]?.changes).toEqual([
        { keyPath: "editor.fontSize", scopeSelector: null, source: config.mainSource },
        {
          keyPath: setting,
          scopeSelector: ".source.json",
          source: config.mainSource,
          local: true,
        },
      ]);
      expect(invalidated()).toEqual([sessionId(json)]);
      expect(token(javascript)).toBe(before[0]);
      expect(token(json)).not.toBe(before[1]);
    },
    timeout,
  );

  for (const [method, reader, invalidatesOnlyJavaScript] of [
    ["registerDynamicInjection", "an injection callback reads the setting", true],
    ["registerBroadConfigInjection", "an injection callback reads the full configuration", true],
    ["registerConditionalInjection", "the module factory reads the setting", false],
  ]) {
    it(
      `refreshes a live injection when ${reader}`,
      async () => {
        const { config, grammars } = lumine;
        const [javascript, json] = editors;
        const setting = "editor.showInvisibles";
        javascript.setText(jsonTemplate);
        config.set(setting, true);

        const registration = grammars.registerSyntaxModule(injection, { method });
        try {
          await service.ensureEnvironment();
          expect(await hasJsonInjection(javascript)).toBeTrue();
          expect(await json.whenGrammarSettled()).toBeTrue();
          const before = token(json);

          config.set(setting, false);
          await service.ensureEnvironment();
          expect(await hasJsonInjection(javascript)).toBeFalse();
          if (invalidatesOnlyJavaScript) expect(token(json)).toBe(before);

          config.set(setting, true);
          await service.ensureEnvironment();
          expect(await hasJsonInjection(javascript)).toBeTrue();
        } finally {
          registration.dispose();
          await service.ensureEnvironment();
        }
        expect(await hasJsonInjection(javascript)).toBeFalse();
      },
      timeout,
    );
  }

  const scopeSelector = ".source.syntax-inventory-test";
  const source = "syntax-inventory-test";
  for (const [method, reader, target] of [
    ["registerSourceInjection", "an injection callback reads its configuration sources", source],
    ["registerSelectorInjection", "the module factory reads its scope selectors", scopeSelector],
  ]) {
    it(
      `refreshes a live injection when ${reader}`,
      async () => {
        const { config, grammars } = lumine;
        const [javascript] = editors;
        const setting = "editor.showInvisibles";
        const options = { scopeSelector, source };
        javascript.setText(jsonTemplate);

        const registration = grammars.registerSyntaxModule(injection, { method, args: [target] });
        try {
          await service.ensureEnvironment();
          expect(await hasJsonInjection(javascript)).toBeFalse();

          config.set(setting, true, options);
          await service.ensureEnvironment();
          expect(await hasJsonInjection(javascript)).toBeTrue();

          config.unset(setting, options);
          await service.ensureEnvironment();
          expect(await hasJsonInjection(javascript)).toBeFalse();
        } finally {
          config.unset(setting, options);
          registration.dispose();
          await service.ensureEnvironment();
        }
      },
      timeout,
    );
  }
});
