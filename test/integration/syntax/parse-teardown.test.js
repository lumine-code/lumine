const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const CSON = require("@lumine-code/season");
const TextBuffer = require("../../../src/buffer/text-buffer");
const TreeSitterGrammar = require("../../../src/syntax/tree-sitter/grammar");
const TreeSitterLanguageMode = require("../../../src/syntax/tree-sitter/language-mode");

// Initial worker work may outlive the buffer. Closing a parser cancels work
// while the binding retains native resources until that work has settled.

const jsGrammarPath = require.resolve("language-javascript/grammars/javascript.json");

function buildSource(lines) {
  const parts = [];
  for (let i = 0; i < lines; i++) {
    parts.push(`function handler${i}(alpha, beta) { return alpha * ${i} + beta; }`);
  }
  return parts.join("\n");
}

describe("destroying a buffer during an async parse", () => {
  let buffer, languageMode, grammar;

  beforeEach(() => {
    grammar = new TreeSitterGrammar(
      lumine.grammars,
      jsGrammarPath,
      CSON.readFileSync(jsGrammarPath),
    );
  });

  afterEach(() => {
    buffer?.destroy();
    languageMode?.destroy();
    grammar.deactivate();
  });

  async function startLongParse() {
    buffer = new TextBuffer(buildSource(20000));
    languageMode = new TreeSitterLanguageMode({ buffer, grammar });
    buffer.setLanguageMode(languageMode);
    await grammar.getLanguage();
  }

  it("stops the parse loop instead of faulting on a freed parser", async () => {
    await startLongParse();

    const language = grammar.getLanguageSync();
    const result = languageMode.parseAsync(language, null, undefined, { scopeName: "source.js" });

    // A buffer this size cannot finish inside the initial budget, so this must
    // be the async path — otherwise the case under test never happens.
    assert.equal(typeof result.then, "function");

    languageMode.destroy();

    // The loop notices and abandons the parse rather than reading freed memory.
    await Promise.resolve(result).then((result) => assert.deepEqual(result, null));
  });

  it("does not create a root layer when destroyed before the grammar loads", async (t) => {
    const language = await grammar.getLanguage();
    let releaseLanguage;
    t.mock.method(
      grammar,
      "getLanguage",
      (
        (result) => () =>
          result
      )(
        new Promise((resolve) => {
          releaseLanguage = () => resolve(language);
        }),
      ),
    );
    buffer = new TextBuffer("const value = 1;");
    languageMode = new TreeSitterLanguageMode({ buffer, grammar });
    const didTokenize = t.mock.fn();
    languageMode.onDidTokenize(didTokenize);

    languageMode.destroy();
    releaseLanguage();
    await languageMode.ready;

    assert.equal(languageMode.rootLanguageLayer, null);
    assert.equal(languageMode.parsersByLanguage.size, 0);
    assert.equal(didTokenize.mock.callCount(), 0);
  });

  it("cancels active native work and releases the pool after settlement", async (t) => {
    buffer = new TextBuffer("const value = 1;");
    languageMode = new TreeSitterLanguageMode({ buffer, grammar });
    buffer.setLanguageMode(languageMode);
    await languageMode.ready;
    languageMode.syncTimeoutMicros = 0;
    t.mock.method(languageMode, "shouldParseSynchronously", () => false);
    const language = grammar.getLanguageSync();
    const parser = languageMode.getOrCreateParserForLanguage(language);
    const close = t.mock.method(parser, "close");
    let started;
    const entered = new Promise((resolve) => {
      started = resolve;
    });
    const parse = parser.parse.bind(parser);
    t.mock.method(parser, "parse", (...args) => {
      const result = parse(...args);
      started();
      return result;
    });
    const result = languageMode.parseAsync(language, null, undefined, { scopeName: "source.js" });
    await entered;
    languageMode.destroy();
    assert.notEqual(close.mock.callCount(), 0);
    await Promise.resolve(result).then((result) => assert.deepEqual(result, null));
    assert.equal(languageMode.parsersByLanguage.size, 0);
  });

  it("closes idle parsers immediately", async (t) => {
    await startLongParse();

    const language = grammar.getLanguageSync();
    const parser = languageMode.getOrCreateParserForLanguage(language);
    t.mock.method(parser, "close");

    languageMode.destroy();

    assert.notEqual(parser.close.mock.callCount(), 0);
  });

  it("keeps only a bounded number of idle parsers after a burst", async (t) => {
    buffer = new TextBuffer("const value = 1;");
    languageMode = new TreeSitterLanguageMode({
      buffer,
      grammar,
      maxIdleParsersPerLanguage: 2,
    });
    buffer.setLanguageMode(languageMode);
    await languageMode.ready;

    const language = grammar.getLanguageSync();
    const parsers = Array.from({ length: 6 }, () =>
      languageMode.acquireParserForLanguage(language),
    );
    for (const parser of parsers) t.mock.method(parser, "close");
    const pool = languageMode.getParserPoolForLanguage(language);
    assert.equal(pool.active.size, 6);
    assert.equal(pool.idle.length, 0);

    for (const parser of parsers) {
      languageMode.releaseParserForLanguage(language, parser);
    }

    assert.equal(pool.active.size, 0);
    assert.equal(pool.idle.length, 2);
    assert.equal(parsers.filter((parser) => parser.close.mock.callCount() === 1).length, 4);
  });

  it("lets an acquired parser release itself after the mode is destroyed", async (t) => {
    buffer = new TextBuffer("const value = 1;");
    languageMode = new TreeSitterLanguageMode({ buffer, grammar });
    buffer.setLanguageMode(languageMode);
    await languageMode.ready;
    const language = grammar.getLanguageSync();
    const parser = languageMode.acquireParserForLanguage(language);
    t.mock.method(parser, "close");
    languageMode.destroy();
    assert.notEqual(parser.close.mock.callCount(), 0);
    languageMode.releaseParserForLanguage(language, parser);
    languageMode.releaseParserForLanguage(language, parser);
    assert.equal(languageMode.parsersByLanguage.size, 0);
  });

  for (const asynchronous of [false, true]) {
    it(`reuses the parser after a failed ${asynchronous ? "background" : "synchronous"} parse`, async (t) => {
      buffer = new TextBuffer("const value = 1;");
      languageMode = new TreeSitterLanguageMode({ buffer, grammar });
      buffer.setLanguageMode(languageMode);
      await languageMode.ready;
      languageMode.syncTimeoutMicros = 0;
      t.mock.method(languageMode, "shouldParseSynchronously", () => false);
      const language = grammar.getLanguageSync();
      const parser = languageMode.getOrCreateParserForLanguage(language);
      const method = asynchronous ? "parse" : "parseSync";
      const parse = t.mock.method(parser, method, () => {
        throw new Error("parse failed");
      });
      const attempt = () =>
        languageMode[asynchronous ? "parseAsync" : "parse"](language, null, undefined, {
          scopeName: "source.js",
        });
      if (asynchronous) await assert.rejects(attempt(), { message: /parse failed/ });
      else assert.throws(attempt, { message: /parse failed/ });
      assert.equal(languageMode.getOrCreateParserForLanguage(language), parser);
      parse.mock.restore();
      const tree = await attempt();
      assert.equal(tree.rootNode.type, "program");
      assert.equal(tree.input, buffer.getText());
    });
  }

  it("retains published node and cursor text after the owning mode closes", async () => {
    buffer = new TextBuffer("const value = 1;");
    languageMode = new TreeSitterLanguageMode({ buffer, grammar });
    buffer.setLanguageMode(languageMode);
    await languageMode.ready;
    const node = languageMode.tree.rootNode;
    const cursor = node.walk();
    languageMode.destroy();
    assert.equal(node.text, "const value = 1;");
    assert.equal(cursor.nodeText, node.text);
    assert.equal(languageMode.parsersByLanguage.size, 0);
  });

  it("ignores an old tree from another language instance", async () => {
    buffer = new TextBuffer("const value = 1;");
    languageMode = new TreeSitterLanguageMode({ buffer, grammar });
    buffer.setLanguageMode(languageMode);
    await languageMode.ready;

    const language = grammar.getLanguageSync();
    const incompatibleOldTree = { language: {} };
    const synchronousTree = languageMode.parse(language, incompatibleOldTree, undefined, {
      scopeName: "source.js",
    });
    assert.equal(synchronousTree.rootNode.type, "program");

    const asynchronousTree = await languageMode.parseAsync(
      language,
      incompatibleOldTree,
      undefined,
      { scopeName: "source.js" },
    );
    assert.equal(asynchronousTree.rootNode.type, "program");
  });
});
