const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const CSON = require("@lumine-code/season");
const TextBuffer = require("../../../src/buffer/text-buffer");
const TreeSitterGrammar = require("../../../src/syntax/tree-sitter/grammar");
const TreeSitterLanguageMode = require("../../../src/syntax/tree-sitter/language-mode");

// A fault inside a grammar's wasm arrives as a bare
// `RuntimeError: memory access out of bounds` whose stack stops at
// `Parser.parse`. It names neither the grammar nor what was being parsed, and
// because injection layers parse through the same path, the file's own grammar
// is not even a reliable guess. Everything here is about the message.

const jsGrammarPath = require.resolve("language-javascript/grammars/javascript.json");

describe("parse failure diagnostics", () => {
  let testMocks;
  beforeEach((t) => {
    testMocks = t.mock;
  });
  let buffer, languageMode, grammar;

  beforeEach(async () => {
    buffer = new TextBuffer("const answer = 42;\n");
    grammar = new TreeSitterGrammar(
      lumine.grammars,
      jsGrammarPath,
      CSON.readFileSync(jsGrammarPath),
    );
    languageMode = new TreeSitterLanguageMode({ buffer, grammar });
    buffer.setLanguageMode(languageMode);
    await languageMode.ready;
  });

  afterEach(() => {
    languageMode.destroy();
  });

  function breakTheParser() {
    const language = grammar.getLanguageSync();
    const parser = languageMode.getOrCreateParserForLanguage(language);
    languageMode.syncTimeoutMicros = 0;
    testMocks.method(parser, "parseSync", () => {
      throw new Error("memory access out of bounds");
    });
    testMocks.method(parser, "parse", () => {
      throw new Error("memory access out of bounds");
    });
    return language;
  }

  it("names the grammar and the buffer when a synchronous parse faults", () => {
    const language = breakTheParser();

    let error = null;
    try {
      languageMode.parse(language, null, undefined, { scopeName: "source.js" });
    } catch (err) {
      error = err;
    }

    assert.notEqual(error, null);
    assert.ok(error.message.includes("source.js"));
    assert.ok(error.message.includes("memory access out of bounds"));
    assert.ok(error.message.includes(`buffer length ${buffer.getLength()}`));
    assert.ok(error.cause);
  });

  it("names the grammar when an asynchronous parse faults", async () => {
    const language = breakTheParser();

    let error = null;
    try {
      await languageMode.parseAsync(language, null, undefined, { scopeName: "source.js" });
    } catch (err) {
      error = err;
    }

    assert.notEqual(error, null);
    assert.ok(error.message.includes("source.js"));
    assert.ok(error.message.includes("memory access out of bounds"));
  });

  it("reports the included range count, so an injection layer is recognisable", () => {
    const language = breakTheParser();
    const includedRanges = [
      {
        startIndex: 0,
        endIndex: 5,
        startPosition: { row: 0, column: 0 },
        endPosition: { row: 0, column: 5 },
      },
    ];

    let error = null;
    try {
      languageMode.parse(language, null, includedRanges, { scopeName: "source.js.regexp" });
    } catch (err) {
      error = err;
    }

    assert.ok(error.message.includes("source.js.regexp"));
    assert.ok(error.message.includes("1 included range(s)"));
  });

  it("releases the parser back to the pool when a parse faults", async () => {
    const language = breakTheParser();
    const parser = languageMode.getOrCreateParserForLanguage(language);

    try {
      await languageMode.parseAsync(language, null, undefined, { scopeName: "source.js" });
    } catch {
      // expected
    }

    // A parser left marked in-use is never handed out again, so every
    // subsequent parse builds a fresh one and the old one leaks.
    assert.equal(languageMode.getOrCreateParserForLanguage(language), parser);
  });

  it("settles a failed edit transaction and allows the next one to recover", async (t) => {
    languageMode.useAsyncParsing = false;
    const language = grammar.getLanguageSync();
    const parser = languageMode.getOrCreateParserForLanguage(language);
    const parse = t.mock.method(parser, "parseSync", () => {
      throw new Error("broken incremental parse");
    });
    t.mock.method(console, "error", () => {});

    buffer.append("const first = 1;\n");
    const failedTransaction = await languageMode.atTransactionEnd();

    assert.ok(failedTransaction.parseError.message.includes("broken incremental parse"));
    assert.equal(languageMode.rootLanguageLayer.currentParsePromise, null);
    assert.equal(languageMode.rootLanguageLayer.updating, false);

    parse.mock.restore();
    buffer.append("const second = 2;\n");
    const recoveredTransaction = await languageMode.atTransactionEnd();

    assert.equal(recoveredTransaction.parseError, null);
    assert.equal(languageMode.tree.rootNode.hasChanges, false);
  });
});
