const fs = require("fs");
const os = require("os");
const path = require("path");
const CSON = require("@lumine-code/season");
const WebTreeSitter = require("web-tree-sitter");
const { createPackage } = require("@electron/asar");
const { Disposable } = require("@lumine-code/event-kit");
const { runNativeFixture } = require("../script/native-process-fixture");
const TreeSitterGrammar = require("../src/tree-sitter-grammar");
const TreeSitterLanguageMode = require("../src/tree-sitter-language-mode");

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
    jasmine.useRealClock();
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
    it("only watches editable query files when a grammar also loads from ASAR", async () => {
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
          require.resolve("../src/tree-sitter-grammar"),
          archive,
          editableQuery,
        ],
        { env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" }, timeout: 8000 },
      );
      expect(result.status).withContext(result.stderr).toBe(0);
      expect(result.stdout).toContain("ASAR_QUERY_OBSERVATION_PASSED");
    }, 10000);

    it("finishes subscriptions and query cleanup when a removal observer throws", async () => {
      const queryPath = writeQueryFile("highlights.scm", "(identifier) @variable");
      const grammar = makeGrammar({ highlightsQuery: path.basename(queryPath) });
      grammar.activate();
      const query = await grammar.getQuery("highlightsQuery");
      const internalQuery = grammar._getOrCreateInternalQuerySync("(identifier) @internal");
      const retainedTree = new WebTreeSitter.Parser()
        .setLanguage(grammar.getLanguageSync())
        .parse("value;");
      const subscriptions = grammar.subscriptions;
      const subscriptionCleanup = jasmine.createSpy("subscriptionCleanup");
      subscriptions.add(new Disposable(subscriptionCleanup));
      const generation = grammar.queryLoadGeneration;
      const primary = new Error("Grammar removal observer failed");
      const observer = lumine.grammars.onDidRemoveGrammar((removed) => {
        if (removed !== grammar) return;
        expect(grammar.registration).toBeNull();
        expect(grammar.subscriptions).toBeNull();
        expect(grammar.queryLoadGeneration).toBe(generation + 1);
        expect(grammar.queryCache.size).toBe(0);
        expect(grammar.internalQueryCache.size).toBe(0);
        throw primary;
      });

      let failure;
      try {
        grammar.deactivate();
      } catch (error) {
        failure = error;
      }

      expect(failure).toBe(primary);
      expect(subscriptionCleanup).toHaveBeenCalledTimes(1);
      expect(subscriptions.disposed).toBe(true);
      expect(query.captures(retainedTree.rootNode)[0].name).toBe("variable");
      expect(internalQuery.captures(retainedTree.rootNode)[0].name).toBe("internal");
      expect(grammar.queryCache.size).toBe(0);
      expect(grammar.getLanguageSync()).toBeNull();
      expect(lumine.grammars.grammarForId(grammar.scopeName)).toBeUndefined();
      observer.dispose();
      expect(() => grammar.deactivate()).not.toThrow();
    });

    it("keeps cleanup errors in order and releases cached query references", async () => {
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
      const laterCleanup = jasmine.createSpy("laterCleanup").and.callFake(() => {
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

      expect(failure.errors[0]).toBe(primary);
      expect(failure.errors[1].errors).toEqual([subscriptionError, laterError]);
      expect(failure.cause).toBe(primary);
      expect(laterCleanup).toHaveBeenCalledTimes(1);
      expect(first.captures(retainedTree.rootNode)[0].name).toBe("first");
      expect(later.captures(retainedTree.rootNode)[0].name).toBe("later");
      expect(grammar.internalQueryCache.size).toBe(0);
      expect(grammar.subscriptions).toBeNull();
      observer.dispose();
      expect(() => grammar.deactivate()).not.toThrow();
    });

    it("preserves a reentrant activation and its subscriptions during old teardown", async () => {
      const grammar = makeGrammar();
      grammar.activate();
      await grammar.getLanguage();
      const oldQuery = grammar._getOrCreateInternalQuerySync("(identifier) @old");
      const retainedTree = new WebTreeSitter.Parser()
        .setLanguage(grammar.getLanguageSync())
        .parse("value;");
      const oldSubscriptions = grammar.subscriptions;
      const oldCleanup = jasmine.createSpy("oldCleanup");
      const currentCleanup = jasmine.createSpy("currentCleanup");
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

      expect(failure).toBe(primary);
      expect(lumine.grammars.grammarForId(grammar.scopeName)).toBe(grammar);
      expect(grammar.registration).not.toBeNull();
      expect(grammar.subscriptions).not.toBe(oldSubscriptions);
      expect(grammar.subscriptions.disposed).toBe(false);
      expect(oldCleanup).toHaveBeenCalledTimes(1);
      expect(currentCleanup).not.toHaveBeenCalled();
      expect(oldQuery.captures(retainedTree.rootNode)[0].name).toBe("old");
      await grammar.getLanguage();
      const current = grammar._getOrCreateInternalQuerySync("(identifier) @current");

      observer.dispose();
      grammar.deactivate();
      expect(currentCleanup).toHaveBeenCalledTimes(1);
      expect(current.captures(retainedTree.rootNode)[0].name).toBe("current");
      expect(grammar.internalQueryCache.size).toBe(0);
      expect(lumine.grammars.grammarForId(grammar.scopeName)).toBeUndefined();
    });

    it("requires a grammar asset path", () => {
      expect(() => makeGrammar({ grammar: undefined })).toThrowError(/treeSitter.grammar/);
    });

    it("keeps a registered grammar lazy until its language is requested", async () => {
      const load = spyOn(WebTreeSitter.Language, "load").and.callThrough();
      const grammar = makeGrammar();

      await Promise.resolve();
      expect(load).not.toHaveBeenCalled();

      await grammar.getLanguage();
      expect(load).toHaveBeenCalledTimes(1);
      grammar.deactivate();
    });

    it("shares one in-flight language load between grammars using the same Wasm", async () => {
      const originalLoad = WebTreeSitter.Language.load;
      const load = spyOn(WebTreeSitter.Language, "load").and.callFake(async (...args) => {
        await wait(10);
        return originalLoad(...args);
      });
      const first = makeGrammar();
      const second = makeGrammar();

      await Promise.all([first.getLanguage(), second.getLanguage()]);

      expect(load).toHaveBeenCalledTimes(1);
    });

    it("coalesces the WASM file read before a large injection population loads it", async () => {
      const read = spyOn(fs.promises, "readFile").and.callThrough();
      const results = await Promise.all(
        Array.from({ length: 2000 }, () => TreeSitterGrammar.loadLanguage(wasmPath)),
      );
      expect(read.calls.allArgs().filter(([file]) => file === wasmPath).length).toBe(1);
      expect(results.every((language) => language === results[0])).toBe(true);
      expect(TreeSitterGrammar.LANGUAGE_LOADS.has(wasmPath)).toBe(false);
    });

    it("allows retrying a failed shared WASM file read", async () => {
      const file = path.join(tempDir, "later.wasm");
      await expectAsync(
        Promise.all(Array.from({ length: 20 }, () => TreeSitterGrammar.loadLanguage(file))),
      ).toBeRejected();
      fs.copyFileSync(wasmPath, file);
      await expectAsync(TreeSitterGrammar.loadLanguage(file)).toBeResolved();
    });

    it("does not give a replacement grammar the bytes of an outstanding old read", async () => {
      const oldBytes = fs.readFileSync(wasmPath);
      const readFile = fs.promises.readFile;
      let release,
        reads = 0;
      spyOn(fs.promises, "readFile").and.callFake((file, ...args) => {
        if (file === wasmPath && reads++ === 0)
          return new Promise((resolve) => {
            release = () => resolve(oldBytes);
          });
        return readFile.call(fs.promises, file, ...args);
      });
      const grammar = makeGrammar();
      grammar.activate();
      const old = grammar.getLanguage();
      const rejected = expectAsync(old).toBeRejectedWithError(/invalidated/);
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
      expect(tree.rootNode.type).toBe("module");
      expect(await TreeSitterGrammar.loadLanguage(wasmPath)).toBe(language);
      tree.delete();
      parser.delete();
      grammar.deactivate();
    });

    it("does not revive a grammar disabled during its language load", async () => {
      let resolveLanguage;
      const pending = new Promise((resolve) => (resolveLanguage = resolve));
      const load = spyOn(TreeSitterGrammar, "loadLanguage").and.returnValue(pending);
      const grammar = makeGrammar({ highlightsQuery: "unused.scm" });
      const queries = spyOn(grammar, "loadQueryFiles").and.callThrough();
      const loading = grammar.getLanguage();
      const rejected = expectAsync(loading).toBeRejectedWithError(/invalidated/);
      await conditionPromise(() => load.calls.any());

      grammar.deactivate();
      resolveLanguage({});
      await rejected;

      expect(grammar.getLanguageSync()).toBeNull();
      expect(queries).not.toHaveBeenCalled();
      expect(grammar.subscriptions).toBeNull();
    });

    it("keeps a reactivated grammar when an old query-file read finishes", async () => {
      const queryPath = writeQueryFile("highlights.scm", "(identifier) @current");
      const originalRead = fs.promises.readFile;
      let resolveOldRead;
      const oldRead = new Promise((resolve) => (resolveOldRead = resolve));
      let reads = 0;
      spyOn(fs.promises, "readFile").and.callFake((file, ...args) => {
        if (file === queryPath && reads++ === 0) return oldRead;
        return originalRead.call(fs.promises, file, ...args);
      });
      const grammar = makeGrammar({ highlightsQuery: "highlights.scm" });
      grammar.activate();
      const loaded = spyOn(grammar.emitter, "emit").and.callThrough();
      const loading = grammar.getLanguage();
      const rejected = expectAsync(loading).toBeRejectedWithError(/invalidated/);
      await conditionPromise(() => reads === 1);

      grammar.deactivate();
      grammar.activate();
      const currentLanguage = await grammar.getLanguage();
      resolveOldRead("(identifier) @discarded");
      await rejected;

      expect(grammar.getLanguageSync()).toBe(currentLanguage);
      expect(grammar.highlightsQuery).toContain("@current");
      expect(grammar.highlightsQuery).not.toContain("@discarded");
      expect(
        loaded.calls.allArgs().filter(([name]) => name === "did-load-query-files").length,
      ).toBe(1);
      grammar.deactivate();
    });

    it("invalidates a pending query-file read even when the removal observer throws", async () => {
      const queryPath = writeQueryFile("highlights.scm", "(identifier) @current");
      const originalRead = fs.promises.readFile;
      let resolveOldRead;
      const oldRead = new Promise((resolve) => (resolveOldRead = resolve));
      let reads = 0;
      spyOn(fs.promises, "readFile").and.callFake((file, ...args) => {
        if (file === queryPath && reads++ === 0) return oldRead;
        return originalRead.call(fs.promises, file, ...args);
      });
      const grammar = makeGrammar({ highlightsQuery: "highlights.scm" });
      grammar.activate();
      const loading = grammar.getLanguage();
      const rejected = expectAsync(loading).toBeRejectedWithError(/invalidated/);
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
      expect(failure).toBe(primary);
      observer.dispose();
      grammar.activate();
      const currentLanguage = await grammar.getLanguage();
      resolveOldRead("(identifier) @discarded");
      await rejected;

      expect(grammar.getLanguageSync()).toBe(currentLanguage);
      expect(grammar.highlightsQuery).toContain("@current");
      expect(grammar.highlightsQuery).not.toContain("@discarded");
      expect(grammar.subscriptions.disposed).toBe(false);
      grammar.deactivate();
    });

    it("rejects a missing query file and allows the load to be retried", async () => {
      const grammar = makeGrammar({ highlightsQuery: "missing.scm" });

      await expectAsync(grammar.getLanguage()).toBeRejectedWithError(/ENOENT/);

      writeQueryFile("missing.scm", "(identifier) @variable");
      await expectAsync(grammar.getLanguage()).toBeResolved();
      await expectAsync(grammar.getQuery("highlightsQuery")).toBeResolved();

      grammar.deactivate();
    });

    it("shares internal queries and releases its references when deactivated", async () => {
      const grammar = makeGrammar();
      await grammar.getLanguage();
      spyOn(grammar, "createQuerySync").and.callThrough();
      const query = grammar._getOrCreateInternalQuerySync("(identifier) @candidate");
      const retainedTree = new WebTreeSitter.Parser()
        .setLanguage(grammar.getLanguageSync())
        .parse("value;");

      expect(grammar._getOrCreateInternalQuerySync("(identifier) @candidate")).toBe(query);
      expect(grammar._getOrCreateInternalQuerySync("(identifier) @candidate")).toBe(query);
      expect(grammar.createQuerySync).toHaveBeenCalledTimes(1);

      grammar.deactivate();

      expect(query.captures(retainedTree.rootNode)[0].name).toBe("candidate");
      expect(grammar.internalQueryCache.size).toBe(0);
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
      expect(current).not.toBe(previous);
      expect(
        new WebTreeSitter.Parser().setLanguage(current).parse("value = 1\n").rootNode.type,
      ).toBe("module");
      expect(new WebTreeSitter.Parser().setLanguage(previous).parse("value;\n").rootNode.type).toBe(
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
      expect(grammar.highlightsQuery).toContain("@variable");

      grammar.deactivate();
      fs.writeFileSync(queryPath, "(identifier) @constant");
      grammar.activate();
      await grammar.getLanguage();

      expect(grammar.subscriptions).not.toBe(firstSubscriptions);
      expect(grammar.highlightsQuery).toContain("@constant");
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

      expect(error).not.toBe(null);
      // The original error object is rethrown, not wrapped.
      expect(error instanceof Error).toBe(true);
      expect(Number.isInteger(error.index)).toBe(true);
      let descriptor = error.queryDescriptor;
      expect(descriptor).toBeDefined();
      expect(descriptor.scopeName).toBe("source.test-js");
      expect(descriptor.queryType).toBe("highlightsQuery");
      expect(path.basename(descriptor.filePath)).toBe("second.scm");
      expect(descriptor.line).toBe(3);
      expect(descriptor.kindLabel).toBe("unknown node type");
      expect(descriptor.word).toBe("bogus_node_type");
      expect(descriptor.lineText).toContain("bogus_node_type");

      let formatted = TreeSitterGrammar.formatQueryErrorDescriptor(descriptor);
      expect(formatted).toContain("second.scm:3");
      expect(formatted).toContain("unknown node type: 'bogus_node_type'");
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

      expect(error).not.toBe(null);
      expect(error.queryDescriptor.line).toBe(3);
      expect(error.queryDescriptor.word).toBe("not_a_node");
      expect(path.basename(error.queryDescriptor.filePath)).toBe("langy.scm");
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

      expect(error).not.toBe(null);
      let descriptor = error.queryDescriptor;
      expect(descriptor).toBeDefined();
      expect(descriptor.filePath).toBe(null);
      expect(descriptor.candidateFiles.length).toBe(1);
      expect(path.basename(descriptor.candidateFiles[0])).toBe("predicate.scm");
      expect(descriptor.message).toBeTruthy();

      let formatted = TreeSitterGrammar.formatQueryErrorDescriptor(descriptor);
      expect(formatted).toContain("predicate.scm");
      expect(formatted).toContain(descriptor.message);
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

      expect(error).not.toBe(null);
      expect(error instanceof Error).toBe(true);
      expect(Number.isInteger(error.index)).toBe(true);
      expect(error.queryDescriptor.word).toBe("mystery_node");
      expect(path.basename(error.queryDescriptor.filePath)).toBe("sync.scm");
    });
  });

  describe("reportQueryError", () => {
    it("reports a given error once, and re-arms when the query source changes", async () => {
      spyOn(console, "error");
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
      expect(console.error.calls.count()).toBe(1);

      // A change to the query source re-arms reporting for that query type.
      writeQueryFile("broken.scm", "; different now\n(never_heard_of_it) @x\n");
      await grammar.loadQueryFile([path.join(tempDir, "broken.scm")], "highlightsQuery");
      grammar.reportQueryError(error, "highlightsQuery");
      expect(console.error.calls.count()).toBe(2);
    });
  });

  describe("validateGrammarQueries", () => {
    it("recompiles queries freshly and reports failures per query type", async () => {
      writeQueryFile("ok.scm", "(identifier) @variable\n");
      let grammar = makeGrammar({ highlightsQuery: "ok.scm" });

      let editor = await lumine.workspace.open("");
      let buffer = editor.getBuffer();
      let languageMode = new TreeSitterLanguageMode({ buffer, grammar });
      buffer.setLanguageMode(languageMode);
      await languageMode.ready;

      spyOn(lumine.notifications, "addSuccess");
      spyOn(lumine.notifications, "addError");

      expect(languageMode.validateGrammarQueries()).toEqual([]);
      expect(lumine.notifications.addSuccess).toHaveBeenCalled();
      expect(lumine.notifications.addError).not.toHaveBeenCalled();

      // Simulate a query source that broke after initial load; validation
      // compiles from the current source, not from the query cache.
      grammar.highlightsQuery = "(bad_node_name) @x";
      let failures = languageMode.validateGrammarQueries();
      expect(failures.length).toBe(1);
      expect(failures[0].queryType).toBe("highlightsQuery");
      expect(failures[0].word).toBe("bad_node_name");
      expect(lumine.notifications.addError).toHaveBeenCalled();

      languageMode.destroy();
    });
  });

  describe("language layer degradation", () => {
    it("reports every broken query, still activates, and keeps working queries", async () => {
      spyOn(console, "error");
      writeQueryFile("broken-highlights.scm", "(no_such_node) @variable\n");
      writeQueryFile("broken-folds.scm", "(also_missing) @fold\n");
      writeQueryFile("good-indents.scm", '("{" @indent)\n("}" @dedent)\n');
      let grammar = makeGrammar({
        highlightsQuery: "broken-highlights.scm",
        foldsQuery: "broken-folds.scm",
        indentsQuery: "good-indents.scm",
      });
      spyOn(grammar, "reportQueryError").and.callThrough();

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
      let reportedTypes = grammar.reportQueryError.calls
        .allArgs()
        .map(([, queryType]) => queryType)
        .sort();
      expect(reportedTypes).toEqual(["foldsQuery", "highlightsQuery"]);

      // The layer still activated, recovered highlighting with a placeholder,
      // and compiled the valid indents query.
      expect(layer.ready).toBe(true);
      await conditionPromise(() => grammar.highlightsQuery === "; (placeholder)");
      expect(layer.queries.indentsQuery).toBeTruthy();
      expect(layer.queries.foldsQuery).toBeUndefined();

      // Parsing itself is unaffected.
      expect(languageMode.tree).toBeTruthy();
      expect(languageMode.tree.rootNode.hasError).toBe(false);

      languageMode.destroy();
    });
  });
});
