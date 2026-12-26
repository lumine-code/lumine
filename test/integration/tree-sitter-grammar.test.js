const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const CSON = require("@lumine-code/season");
const WebTreeSitter = require("web-tree-sitter");
const { createPackage } = require("@electron/asar");
const { Disposable } = require("@lumine-code/event-kit");
const { runNativeFixture } = require("../../script/native-process-fixture");
const TreeSitterGrammar = require("../../src/tree-sitter-grammar");
const TreeSitterLanguageMode = require("../../src/tree-sitter-language-mode");

// Language packages live in their own repositories and arrive through
// node_modules, so resolve by name rather than by a path into packages/.
const jsGrammarPath = require.resolve("language-javascript/grammars/javascript.json");

function wait(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function conditionPromise(predicate, timeoutMs = 4000) {
  let start = Date.now();
  while (!predicate()) {
    if (Date.now() - start > timeoutMs) {
      throw new Error("Timed out waiting for condition");
    }
    await wait(10);
  }
}

async function checkArchivedQuery(grammarModule, archive, editableQuery) {
  const assert = require("node:assert/strict");
  const fs = require("node:fs");
  const path = require("node:path");
  const Grammar = require(grammarModule);
  globalThis.lumine = { window: { isDevMode: () => true, isSpecMode: () => false } };
  const watched = new Map();
  const disposable = { dispose() {} };
  const fileWatchClient = {
    watchFile(file) {
      return {
        ...disposable,
        ready: new Promise(() => {}),
        onDidChange(callback) {
          watched.set(file, callback);
          return disposable;
        },
        onDidInvalidate: () => disposable,
        onDidError: () => disposable,
      };
    },
  };
  const grammar = new Grammar({ fileWatchClient }, path.join(archive, "grammar.json"), {
    name: "ASAR query test",
    scopeName: "source.asar-query-test",
    treeSitter: {
      grammar: "grammar.wasm",
      highlightsQuery: ["packaged.scm", path.relative(archive, editableQuery)],
    },
  });
  try {
    assert.deepEqual((await grammar.getQuery("highlightsQuery")).captureNames, [
      "packaged",
      "disk",
    ]);
    assert.deepEqual([...watched.keys()], [editableQuery]);
    const changed = new Promise((resolve) => grammar.onDidChangeQuery(resolve));
    fs.writeFileSync(editableQuery, "(identifier) @edited");
    watched.get(editableQuery)();
    assert.equal((await changed).filePath, editableQuery);
    assert.deepEqual((await grammar.getQuery("highlightsQuery")).captureNames, [
      "packaged",
      "edited",
    ]);
    console.log("ASAR_QUERY_OBSERVATION_PASSED");
  } finally {
    grammar.deactivate();
  }
}

describe("TreeSitterGrammar", () => {
  let tempDir, wasmPath;

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "lumine-grammar-spec-"));
    // Copy the real JavaScript grammar wasm beside the temp query files. A
    // copy (rather than a relative path to the original) keeps the config
    // valid even when the temp dir sits on a different drive than the repo.
    let jsConfig = CSON.readFileSync(jsGrammarPath);
    let originalWasm = path.join(path.dirname(jsGrammarPath), jsConfig.treeSitter.grammar);
    wasmPath = path.join(tempDir, "grammar.wasm");
    fs.copyFileSync(originalWasm, wasmPath);
  });

  afterEach(() => {
    // Retries because Windows keeps a directory non-empty until the last handle on a child
    // closes, and `force` swallows only ENOENT.
    fs.rmSync(tempDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });

  function writeQueryFile(name, contents) {
    let filePath = path.join(tempDir, name);
    fs.writeFileSync(filePath, contents);
    return filePath;
  }

  function makeGrammar(treeSitterOverrides = {}) {
    return new TreeSitterGrammar(lumine.grammars, path.join(tempDir, "grammar.json"), {
      name: "Test JavaScript",
      scopeName: "source.test-js",
      type: "tree-sitter",
      parser: "tree-sitter-javascript",
      treeSitter: {
        grammar: "grammar.wasm",
        ...treeSitterOverrides,
      },
    });
  }

  describe("WASM runtime", () => {
    it(
      "only watches editable query files when a grammar also loads from ASAR",
      { timeout: 10000 },
      async () => {
        const source = path.join(tempDir, "archive-source");
        const archive = path.join(tempDir, "grammar.asar");
        const editable = path.join(tempDir, "editable.asar");
        fs.mkdirSync(source);
        fs.mkdirSync(editable);
        fs.copyFileSync(wasmPath, path.join(source, "grammar.wasm"));
        fs.writeFileSync(path.join(source, "packaged.scm"), "(identifier) @packaged");
        const editableQuery = path.join(editable, "query.scm");
        fs.writeFileSync(editableQuery, "(identifier) @disk");
        await createPackage(source, archive);

        // Electron caches open ASAR handles. Let the child exit before Windows removes the fixture.
        const result = await runNativeFixture(
          process.execPath,
          [
            "-e",
            `(${checkArchivedQuery})(...process.argv.slice(1)).catch(error => { console.error(error); process.exitCode = 1; });`,
            require.resolve("../../src/tree-sitter-grammar"),
            archive,
            editableQuery,
          ],
          { env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" }, timeout: 8000 },
        );
        assert.equal(result.status, 0, result.stderr);
        assert.ok(result.stdout.includes("ASAR_QUERY_OBSERVATION_PASSED"));
      },
    );

    it("finishes subscriptions and query cleanup when a removal observer throws", async (t) => {
      const queryPath = writeQueryFile("highlights.scm", "(identifier) @variable");
      const grammar = makeGrammar({ highlightsQuery: path.basename(queryPath) });
      grammar.activate();
      const query = await grammar.getQuery("highlightsQuery");
      const internalQuery = grammar._getOrCreateInternalQuerySync("(identifier) @internal");
      const retainedTree = new WebTreeSitter.Parser()
        .setLanguage(grammar.getLanguageSync())
        .parse("value;");
      const subscriptions = grammar.subscriptions;
      const subscriptionCleanup = t.mock.fn();
      subscriptions.add(new Disposable(subscriptionCleanup));
      const generation = grammar.queryLoadGeneration;
      const primary = new Error("Grammar removal observer failed");
      const observer = lumine.grammars.onDidRemoveGrammar((removed) => {
        if (removed !== grammar) return;
        assert.equal(grammar.registration, null);
        assert.equal(grammar.subscriptions, null);
        assert.equal(grammar.queryLoadGeneration, generation + 1);
        assert.equal(grammar.queryCache.size, 0);
        assert.equal(grammar.internalQueryCache.size, 0);
        throw primary;
      });

      let failure;
      try {
        grammar.deactivate();
      } catch (error) {
        failure = error;
      }

      assert.equal(failure, primary);
      assert.equal(subscriptionCleanup.mock.callCount(), 1);
      assert.equal(subscriptions.disposed, true);
      assert.equal(query.captures(retainedTree.rootNode)[0].name, "variable");
      assert.equal(internalQuery.captures(retainedTree.rootNode)[0].name, "internal");
      assert.equal(grammar.queryCache.size, 0);
      assert.equal(grammar.getLanguageSync(), null);
      assert.equal(lumine.grammars.grammarForId(grammar.scopeName), undefined);
      observer.dispose();
      assert.doesNotThrow(() => grammar.deactivate());
    });

    it("keeps cleanup errors in order and releases cached query references", async (t) => {
      const grammar = makeGrammar();
      grammar.activate();
      await grammar.getLanguage();
      const first = grammar._getOrCreateInternalQuerySync("(identifier) @first");
      const later = grammar._getOrCreateInternalQuerySync("(identifier) @later");
      const primary = new Error("Grammar removal observer failed");
      const subscriptionError = new Error("Grammar subscription cleanup failed");
      const laterError = new Error("Later subscription cleanup failed");
      const retainedTree = new WebTreeSitter.Parser()
        .setLanguage(grammar.getLanguageSync())
        .parse("value;");
      const laterCleanup = t.mock.fn(() => {
        throw laterError;
      });
      grammar.subscriptions.add(
        new Disposable(() => {
          throw subscriptionError;
        }),
        new Disposable(laterCleanup),
      );
      const observer = lumine.grammars.onDidRemoveGrammar((removed) => {
        if (removed === grammar) throw primary;
      });

      let failure;
      try {
        grammar.deactivate();
      } catch (error) {
        failure = error;
      }

      assert.equal(failure.errors[0], primary);
      assert.deepEqual(failure.errors[1].errors, [subscriptionError, laterError]);
      assert.equal(failure.cause, primary);
      assert.equal(laterCleanup.mock.callCount(), 1);
      assert.equal(first.captures(retainedTree.rootNode)[0].name, "first");
      assert.equal(later.captures(retainedTree.rootNode)[0].name, "later");
      assert.equal(grammar.internalQueryCache.size, 0);
      assert.equal(grammar.subscriptions, null);
      observer.dispose();
      assert.doesNotThrow(() => grammar.deactivate());
    });

    it("preserves a reentrant activation and its subscriptions during old teardown", async (t) => {
      const grammar = makeGrammar();
      grammar.activate();
      await grammar.getLanguage();
      const oldQuery = grammar._getOrCreateInternalQuerySync("(identifier) @old");
      const retainedTree = new WebTreeSitter.Parser()
        .setLanguage(grammar.getLanguageSync())
        .parse("value;");
      const oldSubscriptions = grammar.subscriptions;
      const oldCleanup = t.mock.fn();
      const currentCleanup = t.mock.fn();
      oldSubscriptions.add(new Disposable(oldCleanup));
      const primary = new Error("Old grammar removal observer failed");
      const observer = lumine.grammars.onDidRemoveGrammar((removed) => {
        if (removed !== grammar) return;
        grammar.activate();
        grammar.subscriptions.add(new Disposable(currentCleanup));
        throw primary;
      });

      let failure;
      try {
        grammar.deactivate();
      } catch (error) {
        failure = error;
      }

      assert.equal(failure, primary);
      assert.equal(lumine.grammars.grammarForId(grammar.scopeName), grammar);
      assert.notEqual(grammar.registration, null);
      assert.notEqual(grammar.subscriptions, oldSubscriptions);
      assert.equal(grammar.subscriptions.disposed, false);
      assert.equal(oldCleanup.mock.callCount(), 1);
      assert.equal(currentCleanup.mock.callCount(), 0);
      assert.equal(oldQuery.captures(retainedTree.rootNode)[0].name, "old");
      await grammar.getLanguage();
      const current = grammar._getOrCreateInternalQuerySync("(identifier) @current");

      observer.dispose();
      grammar.deactivate();
      assert.equal(currentCleanup.mock.callCount(), 1);
      assert.equal(current.captures(retainedTree.rootNode)[0].name, "current");
      assert.equal(grammar.internalQueryCache.size, 0);
      assert.equal(lumine.grammars.grammarForId(grammar.scopeName), undefined);
    });

    it("requires a grammar asset path", () => {
      assert.throws(() => makeGrammar({ grammar: undefined }), { message: /treeSitter.grammar/ });
    });

    it("keeps a registered grammar lazy until its language is requested", async (t) => {
      const load = t.mock.method(WebTreeSitter.Language, "load");
      const grammar = makeGrammar();

      await Promise.resolve();
      assert.equal(load.mock.callCount(), 0);

      await grammar.getLanguage();
      assert.equal(load.mock.callCount(), 1);
      grammar.deactivate();
    });

    it("shares one in-flight language load between grammars using the same Wasm", async (t) => {
      const originalLoad = WebTreeSitter.Language.load;
      const load = t.mock.method(WebTreeSitter.Language, "load", async (...args) => {
        await wait(10);
        return originalLoad(...args);
      });
      const first = makeGrammar();
      const second = makeGrammar();

      await Promise.all([first.getLanguage(), second.getLanguage()]);

      assert.equal(load.mock.callCount(), 1);
    });

    it("coalesces the WASM file read before a large injection population loads it", async (t) => {
      const read = t.mock.method(fs.promises, "readFile");
      const results = await Promise.all(
        Array.from({ length: 2000 }, () => TreeSitterGrammar.loadLanguage(wasmPath)),
      );
      assert.equal(
        read.mock.calls.map((call) => call.arguments).filter(([file]) => file === wasmPath).length,
        1,
      );
      assert.equal(
        results.every((language) => language === results[0]),
        true,
      );
      assert.equal(TreeSitterGrammar.LANGUAGE_LOADS.has(wasmPath), false);
    });

    it("allows retrying a failed shared WASM file read", async () => {
      const file = path.join(tempDir, "later.wasm");
      await assert.rejects(
        Promise.all(Array.from({ length: 20 }, () => TreeSitterGrammar.loadLanguage(file))),
      );
      fs.copyFileSync(wasmPath, file);
      await assert.doesNotReject(TreeSitterGrammar.loadLanguage(file));
    });

    it("does not give a replacement grammar the bytes of an outstanding old read", async (t) => {
      const oldBytes = fs.readFileSync(wasmPath);
      const readFile = fs.promises.readFile;
      let release,
        reads = 0;
      t.mock.method(fs.promises, "readFile", (file, ...args) => {
        if (file === wasmPath && reads++ === 0)
          return new Promise((resolve) => {
            release = () => resolve(oldBytes);
          });
        return readFile.call(fs.promises, file, ...args);
      });
      const grammar = makeGrammar();
      grammar.activate();
      const old = grammar.getLanguage();
      const rejected = assert.rejects(old, { message: /invalidated/ });
      await conditionPromise(() => Boolean(release));
      grammar.deactivate();
      const pythonPath = require.resolve("language-python/grammars/python.json");
      const config = CSON.readFileSync(pythonPath);
      fs.copyFileSync(path.join(path.dirname(pythonPath), config.treeSitter.grammar), wasmPath);
      grammar.activate();
      const loading = grammar.getLanguage();
      await wait(10);
      release();
      const language = await loading;
      await rejected;
      const parser = new WebTreeSitter.Parser().setLanguage(language);
      const tree = parser.parse("value = 1\n");
      assert.equal(tree.rootNode.type, "module");
      assert.equal(await TreeSitterGrammar.loadLanguage(wasmPath), language);
      tree.delete();
      parser.delete();
      grammar.deactivate();
    });

    it("does not revive a grammar disabled during its language load", async (t) => {
      let resolveLanguage;
      const pending = new Promise((resolve) => (resolveLanguage = resolve));
      const load = t.mock.method(TreeSitterGrammar, "loadLanguage", () => pending);
      const grammar = makeGrammar({ highlightsQuery: "unused.scm" });
      const queries = t.mock.method(grammar, "loadQueryFiles");
      const loading = grammar.getLanguage();
      const rejected = assert.rejects(loading, { message: /invalidated/ });
      await conditionPromise(() => load.mock.callCount() > 0);

      grammar.deactivate();
      resolveLanguage({});
      await rejected;

      assert.equal(grammar.getLanguageSync(), null);
      assert.equal(queries.mock.callCount(), 0);
      assert.equal(grammar.subscriptions, null);
    });

    it("keeps a reactivated grammar when an old query-file read finishes", async (t) => {
      const queryPath = writeQueryFile("highlights.scm", "(identifier) @current");
      const originalRead = fs.promises.readFile;
      let resolveOldRead;
      const oldRead = new Promise((resolve) => (resolveOldRead = resolve));
      let reads = 0;
      t.mock.method(fs.promises, "readFile", (file, ...args) => {
        if (file === queryPath && reads++ === 0) return oldRead;
        return originalRead.call(fs.promises, file, ...args);
      });
      const grammar = makeGrammar({ highlightsQuery: "highlights.scm" });
      grammar.activate();
      const loaded = t.mock.method(grammar.emitter, "emit");
      const loading = grammar.getLanguage();
      const rejected = assert.rejects(loading, { message: /invalidated/ });
      await conditionPromise(() => reads === 1);

      grammar.deactivate();
      grammar.activate();
      const currentLanguage = await grammar.getLanguage();
      resolveOldRead("(identifier) @discarded");
      await rejected;

      assert.equal(grammar.getLanguageSync(), currentLanguage);
      assert.ok(grammar.highlightsQuery.includes("@current"));
      assert.ok(!grammar.highlightsQuery.includes("@discarded"));
      assert.equal(
        loaded.mock.calls
          .map((call) => call.arguments)
          .filter(([name]) => name === "did-load-query-files").length,
        1,
      );
      grammar.deactivate();
    });

    it("invalidates a pending query-file read even when the removal observer throws", async (t) => {
      const queryPath = writeQueryFile("highlights.scm", "(identifier) @current");
      const originalRead = fs.promises.readFile;
      let resolveOldRead;
      const oldRead = new Promise((resolve) => (resolveOldRead = resolve));
      let reads = 0;
      t.mock.method(fs.promises, "readFile", (file, ...args) => {
        if (file === queryPath && reads++ === 0) return oldRead;
        return originalRead.call(fs.promises, file, ...args);
      });
      const grammar = makeGrammar({ highlightsQuery: "highlights.scm" });
      grammar.activate();
      const loading = grammar.getLanguage();
      const rejected = assert.rejects(loading, { message: /invalidated/ });
      await conditionPromise(() => reads === 1);
      const primary = new Error("Pending grammar removal observer failed");
      const observer = lumine.grammars.onDidRemoveGrammar((removed) => {
        if (removed === grammar) throw primary;
      });

      let failure;
      try {
        grammar.deactivate();
      } catch (error) {
        failure = error;
      }
      assert.equal(failure, primary);
      observer.dispose();
      grammar.activate();
      const currentLanguage = await grammar.getLanguage();
      resolveOldRead("(identifier) @discarded");
      await rejected;

      assert.equal(grammar.getLanguageSync(), currentLanguage);
      assert.ok(grammar.highlightsQuery.includes("@current"));
      assert.ok(!grammar.highlightsQuery.includes("@discarded"));
      assert.equal(grammar.subscriptions.disposed, false);
      grammar.deactivate();
    });

    it("rejects a missing query file and allows the load to be retried", async () => {
      const grammar = makeGrammar({ highlightsQuery: "missing.scm" });

      await assert.rejects(grammar.getLanguage(), { message: /ENOENT/ });

      writeQueryFile("missing.scm", "(identifier) @variable");
      await assert.doesNotReject(grammar.getLanguage());
      await assert.doesNotReject(grammar.getQuery("highlightsQuery"));

      grammar.deactivate();
    });

    it("shares internal queries and releases its references when deactivated", async (t) => {
      const grammar = makeGrammar();
      await grammar.getLanguage();
      t.mock.method(grammar, "createQuerySync");
      const query = grammar._getOrCreateInternalQuerySync("(identifier) @candidate");
      const retainedTree = new WebTreeSitter.Parser()
        .setLanguage(grammar.getLanguageSync())
        .parse("value;");

      assert.equal(grammar._getOrCreateInternalQuerySync("(identifier) @candidate"), query);
      assert.equal(grammar._getOrCreateInternalQuerySync("(identifier) @candidate"), query);
      assert.equal(grammar.createQuerySync.mock.callCount(), 1);

      grammar.deactivate();

      assert.equal(query.captures(retainedTree.rootNode)[0].name, "candidate");
      assert.equal(grammar.internalQueryCache.size, 0);
    });

    it("reloads replaced Wasm content while retaining the preceding language", async () => {
      const grammar = makeGrammar();
      grammar.activate();
      const previous = await grammar.getLanguage();
      grammar.deactivate();
      const pythonPath = require.resolve("language-python/grammars/python.json");
      const pythonConfig = CSON.readFileSync(pythonPath);
      fs.copyFileSync(
        path.join(path.dirname(pythonPath), pythonConfig.treeSitter.grammar),
        wasmPath,
      );
      grammar.activate();
      const current = await grammar.getLanguage();
      assert.notEqual(current, previous);
      assert.equal(
        new WebTreeSitter.Parser().setLanguage(current).parse("value = 1\n").rootNode.type,
        "module",
      );
      assert.equal(
        new WebTreeSitter.Parser().setLanguage(previous).parse("value;\n").rootNode.type,
        "program",
      );
      grammar.deactivate();
    });

    it("re-reads query files after the same grammar object is reactivated", async () => {
      const queryPath = writeQueryFile("highlights.scm", "(identifier) @variable");
      const grammar = makeGrammar({ highlightsQuery: path.basename(queryPath) });
      grammar.activate();
      await grammar.getLanguage();
      const firstSubscriptions = grammar.subscriptions;
      assert.ok(grammar.highlightsQuery.includes("@variable"));

      grammar.deactivate();
      fs.writeFileSync(queryPath, "(identifier) @constant");
      grammar.activate();
      await grammar.getLanguage();

      assert.notEqual(grammar.subscriptions, firstSubscriptions);
      assert.ok(grammar.highlightsQuery.includes("@constant"));
      grammar.deactivate();
    });
  });

  describe("query error descriptors", () => {
    it("maps an unknown node type to the offending file and line in a multi-file query", async () => {
      writeQueryFile("first.scm", "; first file\n(identifier) @variable\n");
      writeQueryFile(
        "second.scm",
        "; second file\n(identifier) @constant\n(bogus_node_type) @oops\n",
      );
      let grammar = makeGrammar({ highlightsQuery: ["first.scm", "second.scm"] });

      let error = null;
      try {
        await grammar.getQuery("highlightsQuery");
      } catch (err) {
        error = err;
      }

      assert.notEqual(error, null);
      // The original error object is rethrown, not wrapped.
      assert.equal(error instanceof Error, true);
      assert.equal(Number.isInteger(error.index), true);
      let descriptor = error.queryDescriptor;
      assert.notEqual(descriptor, undefined);
      assert.equal(descriptor.scopeName, "source.test-js");
      assert.equal(descriptor.queryType, "highlightsQuery");
      assert.equal(path.basename(descriptor.filePath), "second.scm");
      assert.equal(descriptor.line, 3);
      assert.equal(descriptor.kindLabel, "unknown node type");
      assert.equal(descriptor.word, "bogus_node_type");
      assert.ok(descriptor.lineText.includes("bogus_node_type"));

      let formatted = TreeSitterGrammar.formatQueryErrorDescriptor(descriptor);
      assert.ok(formatted.includes("second.scm:3"));
      assert.ok(formatted.includes("unknown node type: 'bogus_node_type'"));
    });

    it("reports exact line numbers in files that use ._LANG_ substitution", async () => {
      writeQueryFile(
        "langy.scm",
        "((identifier) @variable._LANG_)\n((identifier) @support._LANG_)\n(not_a_node) @bad\n",
      );
      let grammar = makeGrammar({
        highlightsQuery: "langy.scm",
        languageSegment: "js",
      });

      let error = null;
      try {
        await grammar.getQuery("highlightsQuery");
      } catch (err) {
        error = err;
      }

      assert.notEqual(error, null);
      assert.equal(error.queryDescriptor.line, 3);
      assert.equal(error.queryDescriptor.word, "not_a_node");
      assert.equal(path.basename(error.queryDescriptor.filePath), "langy.scm");
    });

    it("describes predicate errors without offsets by listing candidate files", async () => {
      writeQueryFile("predicate.scm", '((identifier) @v\n  (#match? @v "(?"))\n');
      let grammar = makeGrammar({ highlightsQuery: "predicate.scm" });

      let error = null;
      try {
        await grammar.getQuery("highlightsQuery");
      } catch (err) {
        error = err;
      }

      assert.notEqual(error, null);
      let descriptor = error.queryDescriptor;
      assert.notEqual(descriptor, undefined);
      assert.equal(descriptor.filePath, null);
      assert.equal(descriptor.candidateFiles.length, 1);
      assert.equal(path.basename(descriptor.candidateFiles[0]), "predicate.scm");
      assert.ok(descriptor.message);

      let formatted = TreeSitterGrammar.formatQueryErrorDescriptor(descriptor);
      assert.ok(formatted.includes("predicate.scm"));
      assert.ok(formatted.includes(descriptor.message));
    });

    it("attaches descriptors on the synchronous compilation path too", async () => {
      writeQueryFile("sync.scm", "(mystery_node) @x\n");
      let grammar = makeGrammar({ highlightsQuery: "sync.scm" });
      await grammar.getLanguage();

      let error = null;
      try {
        grammar.getQuerySync("highlightsQuery");
      } catch (err) {
        error = err;
      }

      assert.notEqual(error, null);
      assert.equal(error instanceof Error, true);
      assert.equal(Number.isInteger(error.index), true);
      assert.equal(error.queryDescriptor.word, "mystery_node");
      assert.equal(path.basename(error.queryDescriptor.filePath), "sync.scm");
    });
  });

  describe("reportQueryError", () => {
    it("reports a given error once, and re-arms when the query source changes", async (t) => {
      t.mock.method(console, "error", () => {});
      writeQueryFile("broken.scm", "(never_heard_of_it) @x\n");
      let grammar = makeGrammar({ highlightsQuery: "broken.scm" });

      let error = null;
      try {
        await grammar.getQuery("highlightsQuery");
      } catch (err) {
        error = err;
      }

      grammar.reportQueryError(error, "highlightsQuery");
      grammar.reportQueryError(error, "highlightsQuery");
      assert.equal(console.error.mock.callCount(), 1);

      // A change to the query source re-arms reporting for that query type.
      writeQueryFile("broken.scm", "; different now\n(never_heard_of_it) @x\n");
      await grammar.loadQueryFile([path.join(tempDir, "broken.scm")], "highlightsQuery");
      grammar.reportQueryError(error, "highlightsQuery");
      assert.equal(console.error.mock.callCount(), 2);
    });
  });

  describe("validateGrammarQueries", () => {
    it("recompiles queries freshly and reports failures per query type", async (t) => {
      writeQueryFile("ok.scm", "(identifier) @variable\n");
      let grammar = makeGrammar({ highlightsQuery: "ok.scm" });

      let editor = await lumine.workspace.open("");
      let buffer = editor.getBuffer();
      let languageMode = new TreeSitterLanguageMode({ buffer, grammar });
      buffer.setLanguageMode(languageMode);
      await languageMode.ready;

      t.mock.method(lumine.notifications, "addSuccess", () => {});
      t.mock.method(lumine.notifications, "addError", () => {});

      assert.deepEqual(languageMode.validateGrammarQueries(), []);
      assert.notEqual(lumine.notifications.addSuccess.mock.callCount(), 0);
      assert.equal(lumine.notifications.addError.mock.callCount(), 0);

      // Simulate a query source that broke after initial load; validation
      // compiles from the current source, not from the query cache.
      grammar.highlightsQuery = "(bad_node_name) @x";
      let failures = languageMode.validateGrammarQueries();
      assert.equal(failures.length, 1);
      assert.equal(failures[0].queryType, "highlightsQuery");
      assert.equal(failures[0].word, "bad_node_name");
      assert.notEqual(lumine.notifications.addError.mock.callCount(), 0);

      languageMode.destroy();
    });
  });

  describe("language layer degradation", () => {
    it("reports every broken query, still activates, and keeps working queries", async (t) => {
      t.mock.method(console, "error", () => {});
      writeQueryFile("broken-highlights.scm", "(no_such_node) @variable\n");
      writeQueryFile("broken-folds.scm", "(also_missing) @fold\n");
      writeQueryFile("good-indents.scm", '("{" @indent)\n("}" @dedent)\n');
      let grammar = makeGrammar({
        highlightsQuery: "broken-highlights.scm",
        foldsQuery: "broken-folds.scm",
        indentsQuery: "good-indents.scm",
      });
      t.mock.method(grammar, "reportQueryError");

      let editor = await lumine.workspace.open("");
      let buffer = editor.getBuffer();
      buffer.setText("function f() { return 1; }\n");
      let languageMode = new TreeSitterLanguageMode({ buffer, grammar });
      buffer.setLanguageMode(languageMode);
      await languageMode.ready;

      // Folding and indentation are prepared after first highlighting, or
      // immediately when requested. Exercise their independent failure paths.
      let layer = languageMode.rootLanguageLayer;
      await Promise.all([layer.ensureQuery("foldsQuery"), layer.ensureQuery("indentsQuery")]);

      // Both failures were reported — not just the first.
      let reportedTypes = grammar.reportQueryError.mock.calls
        .map((call) => call.arguments)
        .map(([, queryType]) => queryType)
        .sort();
      assert.deepEqual(reportedTypes, ["foldsQuery", "highlightsQuery"]);

      // The layer still activated, recovered highlighting with a placeholder,
      // and compiled the valid indents query.
      assert.equal(layer.ready, true);
      await conditionPromise(() => grammar.highlightsQuery === "; (placeholder)");
      assert.ok(layer.queries.indentsQuery);
      assert.equal(layer.queries.foldsQuery, undefined);

      // Parsing itself is unaffected.
      assert.ok(languageMode.tree);
      assert.equal(languageMode.tree.rootNode.hasError, false);

      languageMode.destroy();
    });
  });
});
