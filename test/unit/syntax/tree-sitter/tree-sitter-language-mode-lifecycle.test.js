const test = require("node:test");
const assert = require("node:assert/strict");
const Host = require("../../../../src/syntax/worker/host");
const { configuration } = require("../../../../src/syntax/worker/environment");
const ParserPool = require("../../../../src/syntax/tree-sitter/parser-pool");

async function fixture(t) {
  const host = new Host();
  t.after(() => host.close());
  for (const [key, schema] of Object.entries(require("../../../../src/config/schema")))
    host.config.setSchema(key, schema);
  const file = require.resolve("language-javascript/grammars/javascript.json");
  const definition = require("@lumine-code/season").readFileSync(file);
  await host.dispatch("environment", {
    version: 1,
    configuration: configuration(host.config),
    grammars: [{ file, definition }],
    modules: [],
    specMode: true,
  });
  const data = { session: 1, revision: 0, scopeName: definition.scopeName, path: "example.js" };
  await host.dispatch("open", data);
  await host.dispatch("append", { session: 1, text: "const answer = 42;\n" });
  return { host, data, grammar: host.grammars.grammarForScopeName(definition.scopeName) };
}

function observe(mode) {
  return [
    mode.onDidTokenize(() => {}),
    mode.onDidChangeHighlighting(() => {}),
    mode.onDidUseInjectionGrammar(() => {}),
  ];
}

test("the pool retires unfinished jobs and closes every parser when one close fails", (t) => {
  const pool = new ParserPool(() => ({ close: t.mock.fn() }));
  const language = {};
  const interrupted = pool.acquire(language);
  interrupted.pending = {};
  pool.release(language, interrupted, 2);
  const active = pool.acquire(language);
  assert.notEqual(active, interrupted);
  assert.equal(interrupted.close.mock.callCount(), 1);
  const idle = pool.peek(language);
  const failure = new Error("failed close");
  active.close.mock.mockImplementation(() => {
    throw failure;
  });
  assert.throws(
    () => pool.close(),
    (error) => error === failure,
  );
  assert.equal(idle.close.mock.callCount(), 1);
  pool.release(language, active, 2);
  assert.equal(pool.byLanguage.size, 0);
  assert.equal(active.close.mock.callCount(), 1);
});

test("closing a parsed syntax document releases external event subscriptions and owned resources", async (t) => {
  const { host, data } = await fixture(t);
  await host.dispatch("initialize", data);
  await host.dispatch("settle", data);
  const mode = host.sessions.get(1).mode;
  const layer = mode.rootLanguageLayer;
  const subscriptions = observe(mode);
  assert.ok(layer.tree);
  assert.ok(mode.document.textSnapshot);

  host.closeSession(1);

  assert.ok(subscriptions.every((subscription) => subscription.disposed));
  assert.equal(mode.document.textSnapshot, null);
  assert.equal(layer.destroyed, true);
  assert.equal(layer.tree, null);
  assert.equal(mode.rootLanguageLayer, null);
  assert.equal(mode.parsersByLanguage.size, 0);
  assert.doesNotThrow(() => mode.destroy());
});

test("a failing layer disposer cannot strand the mode or other parsers", async (t) => {
  const { host, data, grammar } = await fixture(t);
  await host.dispatch("initialize", data);
  await host.dispatch("settle", data);
  const mode = host.sessions.get(1).mode;
  const layer = mode.rootLanguageLayer;
  const language = grammar.getLanguageSync();
  const active = mode.acquireParserForLanguage(language);
  const idle = mode.getOrCreateParserForLanguage(language);
  const activeClose = t.mock.method(active, "close");
  const idleClose = t.mock.method(idle, "close");
  const failure = new Error("layer cleanup failed");
  layer.subscriptions.add({
    dispose() {
      throw failure;
    },
  });
  const subscriptions = observe(mode);
  assert.throws(
    () => mode.destroy(),
    (error) => error === failure,
  );
  assert.ok(mode.rootLanguageLayer === null, "the failed layer must detach");
  assert.ok(subscriptions.every((subscription) => subscription.disposed));
  assert.equal(activeClose.mock.callCount(), 1);
  assert.equal(idleClose.mock.callCount(), 1);
  mode.releaseParserForLanguage(language, active);
  assert.equal(mode.parsersByLanguage.size, 0);
  assert.doesNotThrow(() => mode.destroy());
});

test("closing during grammar loading releases subscribers before readiness and creates no parser", async (t) => {
  const { host, data, grammar } = await fixture(t);
  const language = await grammar.getLanguage();
  let release;
  const loading = new Promise((resolve) => (release = resolve));
  t.mock.method(grammar, "getLanguage", () => loading);
  await host.dispatch("initialize", data);
  const mode = host.sessions.get(1).mode;
  const subscriptions = observe(mode);
  const createParser = t.mock.method(mode, "createParserForLanguage");
  try {
    host.closeSession(1);
    assert.ok(subscriptions.every((subscription) => subscription.disposed));
  } finally {
    release(language);
    await mode.ready;
  }
  assert.equal(createParser.mock.callCount(), 0);
  assert.equal(mode.rootLanguageLayer, null);
  assert.equal(mode.parsersByLanguage.size, 0);
});
