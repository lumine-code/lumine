const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { Disposable } = require("@lumine-code/event-kit");
const TreeSitterGrammar = require("../../src/syntax/tree-sitter/grammar");

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}

describe("TreeSitterGrammar lazy query lifecycle", () => {
  let directory;
  let grammar;
  let changed;

  beforeEach((t) => {
    directory = fs.mkdtempSync(path.join(os.tmpdir(), "lumine-lazy-query-"));
    const handle = {
      ready: new Promise(() => {}),
      dispose() {},
      onDidChange(callback) {
        changed = callback;
        return new Disposable();
      },
      onDidInvalidate() {
        return new Disposable();
      },
      onDidError() {
        return new Disposable();
      },
    };
    grammar = new TreeSitterGrammar(
      { fileWatchClient: { watchFile: () => handle } },
      path.join(directory, "grammar.json"),
      { name: "Lazy Test", scopeName: "source.lazy-test", treeSitter: { grammar: "unused.wasm" } },
    );
    const languageReady = Promise.resolve({});
    t.mock.method(grammar, "getLanguage", () => languageReady);
    t.mock.method(grammar, "_createQuery", (_language, source) => Object.freeze({ source }));
  });

  afterEach(() => {
    grammar.deactivate();
    fs.rmSync(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });

  function watch(queryType, initial = "(identifier) @old") {
    const file = path.join(directory, "query.scm");
    fs.writeFileSync(file, initial);
    grammar[queryType] = initial;
    grammar.observeQueryFile([file], queryType);
    return file;
  }

  function nextChange() {
    return new Promise((resolve) => {
      const subscription = grammar.onDidChangeQuery((event) => {
        subscription.dispose();
        resolve(event);
      });
    });
  }

  it("loads changed cold tags and locals source without compiling it", async () => {
    for (const queryType of ["tagsQuery", "localsQuery"]) {
      const file = watch(queryType);
      fs.writeFileSync(file, "(identifier) @new");
      const event = nextChange();
      changed();
      assert.equal((await event).queryType, queryType);
      assert.ok(grammar[queryType].includes("@new"));
      assert.equal(grammar._createQuery.mock.callCount(), 0);
      assert.equal(grammar.queryCache.has(queryType), false);
    }
  });

  it("continues validating changed requested optional queries", async () => {
    const file = watch("tagsQuery");
    const original = await grammar.getQuery("tagsQuery");
    fs.writeFileSync(file, "(identifier) @new");
    const event = nextChange();
    changed();
    await event;
    assert.equal(grammar._createQuery.mock.callCount(), 2);
    assert.notEqual(grammar.queryCache.get("tagsQuery"), original);
    assert.equal(original.source, "(identifier) @old");
  });

  it("treats an explicit synchronous optional query as requested", async (t) => {
    const syncLanguage = {};
    t.mock.method(grammar, "getLanguageSync", () => syncLanguage);
    const file = watch("localsQuery");
    const original = grammar.getQuerySync("localsQuery");
    fs.writeFileSync(file, "(identifier) @new");
    const event = nextChange();
    changed();
    await event;
    assert.equal(grammar._createQuery.mock.callCount(), 2);
    assert.notEqual(grammar.queryCache.get("localsQuery"), original);
    assert.equal(original.source, "(identifier) @old");
  });

  it("preserves eager validation for mandatory query files", async () => {
    const file = watch("highlightsQuery");
    fs.writeFileSync(file, "(identifier) @new");
    const event = nextChange();
    changed();
    await event;
    assert.equal(grammar._createQuery.mock.callCount(), 1);
    assert.equal(grammar.queryCache.has("highlightsQuery"), true);
  });

  function syntaxFailure(source) {
    const error = new Error("Unknown node type");
    Object.assign(error, {
      name: "QueryError",
      kind: 2,
      index: source.indexOf("unknown_node"),
      info: { word: "unknown_node" },
    });
    return error;
  }

  it("maps an unrequested optional error when the query is first requested", async () => {
    const file = watch("tagsQuery");
    grammar._createQuery.mock.mockImplementation((_language, source) => {
      throw syntaxFailure(source);
    });
    fs.writeFileSync(file, "; changed header\n(unknown_node) @name\n");
    const event = nextChange();
    changed();
    await event;
    assert.equal(grammar._createQuery.mock.callCount(), 0);
    let error;
    try {
      await grammar.getQuery("tagsQuery");
    } catch (rejected) {
      error = rejected;
    }
    assert.equal(error.queryDescriptor.filePath, file);
    assert.equal(error.queryDescriptor.line, 2);
    assert.equal(error.queryDescriptor.word, "unknown_node");
  });

  it("restores the previous source map after a requested query fails validation", async (t) => {
    const initial = "(identifier) @old";
    const file = watch("tagsQuery", initial);
    const previousMap = [{ filePath: file, start: 0, end: initial.length }];
    grammar.querySourceMaps.set("tagsQuery", previousMap);
    await grammar.getQuery("tagsQuery");
    const reported = deferred();
    t.mock.method(grammar, "reportQueryError", (error) => reported.resolve(error));
    grammar._createQuery.mock.mockImplementation((_language, source) => {
      throw syntaxFailure(source);
    });
    fs.writeFileSync(file, "; changed header\n(unknown_node) @name\n");
    changed();
    const error = await reported.promise;
    assert.equal(error.queryDescriptor.filePath, file);
    assert.equal(error.queryDescriptor.line, 2);
    assert.equal(grammar.tagsQuery, initial);
    assert.equal(grammar.querySourceMaps.get("tagsQuery"), previousMap);
  });

  it("rejects an invalidated pending load without resurrecting the cache", async () => {
    const language = deferred();
    grammar.getLanguage.mock.mockImplementation(() => language.promise);
    const query = grammar.getQuery("tagsQuery");
    grammar.deactivate();
    language.resolve({});
    let error;
    try {
      await query;
    } catch (rejected) {
      error = rejected;
    }
    assert.equal(error.name, "AbortError");
    assert.ok(error.message.includes("tagsQuery"));
    assert.equal(grammar._createQuery.mock.callCount(), 0);
    assert.equal(grammar.queryCache.size, 0);
    assert.equal(grammar.requestedQueryTypes.size, 0);
  });

  it("keeps a newer in-flight slot when an older generation settles", async () => {
    const firstLanguage = deferred();
    const secondLanguage = deferred();
    grammar.getLanguage.mock.mockImplementation(
      globalThis.mockResult.sequence([firstLanguage.promise, secondLanguage.promise]),
    );
    const first = grammar.getQuery("tagsQuery");
    const firstSettled = first.catch((error) => error);
    grammar.deactivate();
    const second = grammar.getQuery("tagsQuery");
    firstLanguage.resolve({});
    assert.equal((await firstSettled).name, "AbortError");
    assert.equal(grammar.promisesForQueries.get("tagsQuery"), second);
    secondLanguage.resolve({});
    assert.equal(await second, grammar.queryCache.get("tagsQuery"));
    assert.equal(grammar._createQuery.mock.callCount(), 1);
  });

  it("reuses a query cached synchronously while an asynchronous request waits", async (t) => {
    const language = deferred();
    grammar.getLanguage.mock.mockImplementation(() => language.promise);
    const syncLanguage = {};
    t.mock.method(grammar, "getLanguageSync", () => syncLanguage);
    const pending = grammar.getQuery("tagsQuery");
    const synchronous = grammar.getQuerySync("tagsQuery");
    language.resolve({});
    assert.equal(await pending, synchronous);
    assert.equal(grammar._createQuery.mock.callCount(), 1);
    assert.equal(grammar.queryCache.get("tagsQuery"), synchronous);
  });

  it("does not cache a query if activation ends during construction", async () => {
    const created = Object.freeze({ source: "(identifier) @name" });
    grammar._createQuery.mock.mockImplementation(() => {
      grammar.deactivate();
      return created;
    });
    const query = grammar.getQuery("tagsQuery");
    let error;
    try {
      await query;
    } catch (rejected) {
      error = rejected;
    }
    assert.equal(error.name, "AbortError");
    assert.equal(grammar.queryCache.size, 0);
  });
});
