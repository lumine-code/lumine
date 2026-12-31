const { describe, afterEach, beforeEach, it } = require("node:test");
const assert = require("node:assert/strict");
const mockResults = require("../../../spec/helpers/mock-results");
const dedent = require("dedent");
const path = require("path");
const fs = require("@lumine-code/fs-plus");
const CSON = require("@lumine-code/season");
const TextBuffer = require("../../../src/buffer/text-buffer");
const GrammarRegistry = require("../../../src/syntax/grammar-registry");
const TreeSitterGrammar = require("../../../src/syntax/tree-sitter/grammar");

describe("GrammarRegistry", () => {
  let grammarRegistry;
  const buffers = [];
  function createBuffer(...args) {
    const buffer = new TextBuffer(...args);
    buffers.push(buffer);
    return buffer;
  }
  afterEach(() => {
    for (const buffer of buffers.splice(0)) buffer.destroy();
  });

  beforeEach(() => {
    grammarRegistry = new GrammarRegistry({ config: lumine.config });
    assert.equal(subscriptionCount(grammarRegistry), 0);
  });

  describe("window unload maintenance", () => {
    it("releases grammar registrations without replacing or rebuilding existing language modes", async (testContext) => {
      const buffer = createBuffer();
      buffer.setPath("unloading.js");
      const grammarPath = require.resolve("language-javascript/grammars/javascript.json");
      const grammar = grammarRegistry.loadGrammarSync(grammarPath);
      const other = grammarRegistry.loadGrammarSync(
        require.resolve("language-python/grammars/python.json"),
      );
      grammarRegistry.maintainLanguageMode(buffer);
      const mode = buffer.getLanguageMode();
      await mode.ready;
      const rebuild = testContext.mock.method(mode, "repopulateInjections");
      const replace = testContext.mock.method(buffer, "setLanguageMode");
      const removed = testContext.mock.fn();
      const added = testContext.mock.fn();
      grammarRegistry.onDidRemoveGrammar(removed);
      grammarRegistry.onDidAddGrammar(added);

      grammarRegistry.beginWindowUnload();
      grammarRegistry.removeGrammar(other);
      grammarRegistry.removeGrammar(grammar);
      assert.equal(grammarRegistry.grammarForId(other.scopeName), undefined);
      assert.equal(grammarRegistry.grammarForId(grammar.scopeName), undefined);
      for (const name of grammar.injectionNames)
        assert.equal(grammarRegistry.treeSitterGrammarForLanguageString(name), null);
      const replacement = grammarRegistry.loadGrammarSync(grammarPath);

      assert.equal(grammarRegistry.grammarForId(grammar.scopeName), replacement);
      assert.deepEqual(globalThis.callArgs(removed), [[other], [grammar]]);
      assert.deepEqual(globalThis.callArgs(added), [[replacement]]);
      assert.equal(buffer.getLanguageMode(), mode);
      assert.equal(replace.mock.callCount(), 0);
      assert.equal(rebuild.mock.callCount(), 0);
    });

    it("restores normal language mode maintenance after the registry is cleared", () => {
      grammarRegistry.beginWindowUnload();
      grammarRegistry.clear();
      const buffer = createBuffer();
      buffer.setPath("restored.js");
      grammarRegistry.maintainLanguageMode(buffer);
      const grammar = grammarRegistry.loadGrammarSync(
        require.resolve("language-javascript/grammars/javascript.json"),
      );

      assert.equal(buffer.getLanguageMode().grammar, grammar);
      grammarRegistry.removeGrammar(grammar);
      assert.equal(buffer.getLanguageMode().grammar, grammarRegistry.nullGrammar);
    });
  });

  describe(".readGrammar(grammarPath, callback)", () => {
    let finishRead;

    beforeEach((testContext) => {
      testContext.mock.method(CSON, "readFile", (_grammarPath, callback) => {
        finishRead = callback;
      });
    });

    it("does not invoke a throwing consumer callback a second time", (testContext) => {
      const grammarPath = require.resolve("../../../spec/fixtures/grammars/plain-text.json");
      const params = CSON.readFileSync(grammarPath);
      const consumerError = new Error("Consumer callback failed");
      const callback = testContext.mock.fn(() => {
        throw consumerError;
      });

      grammarRegistry.readGrammar(grammarPath, callback);
      assert.equal(callback.mock.callCount(), 0);

      assert.throws(
        () => finishRead(null, params),
        (thrown) => require("node:util").isDeepStrictEqual(thrown, consumerError),
      );
      assert.equal(callback.mock.callCount(), 1);
      const args = callback.mock.calls.at(-1).arguments;
      assert.equal(args.length, 2);
      assert.equal(args[0], null);
      assert.equal(args[1] instanceof TreeSitterGrammar, true);
    });

    it("delivers grammar creation errors once through the callback", (testContext) => {
      const callback = testContext.mock.fn();

      grammarRegistry.readGrammar("legacy.json", callback);
      assert.equal(callback.mock.callCount(), 0);

      assert.doesNotThrow(() => finishRead(null, {}));
      assert.equal(callback.mock.callCount(), 1);
      assert.equal(callback.mock.calls.at(-1).arguments.length, 1);
      assert.match(
        callback.mock.calls.at(-1).arguments[0].message,
        /must declare type 'tree-sitter'/,
      );
    });
  });

  describe(".assignLanguageMode(buffer, languageId)", () => {
    it("assigns to the buffer a language mode with the given language id", () => {
      grammarRegistry.loadGrammarSync(
        require.resolve("language-javascript/grammars/javascript.json"),
      );
      grammarRegistry.loadGrammarSync(require.resolve("language-css/grammars/css.json"));

      const buffer = createBuffer();
      assert.equal(grammarRegistry.assignLanguageMode(buffer, "source.js"), true);
      assert.equal(buffer.getLanguageMode().getLanguageId(), "source.js");
      assert.equal(grammarRegistry.getAssignedLanguageId(buffer), "source.js");

      // Returns true if we found the grammar, even if it didn't change
      assert.equal(grammarRegistry.assignLanguageMode(buffer, "source.js"), true);

      // Language names are not case-sensitive
      assert.equal(grammarRegistry.assignLanguageMode(buffer, "source.css"), true);
      assert.equal(buffer.getLanguageMode().getLanguageId(), "source.css");

      // Returns false if no language is found
      assert.equal(grammarRegistry.assignLanguageMode(buffer, "blub"), false);
      assert.equal(buffer.getLanguageMode().getLanguageId(), "source.css");
    });

    it("stops retaining a buffer once it is destroyed", () => {
      grammarRegistry.loadGrammarSync(require.resolve("language-css/grammars/css.json"));

      // `applySyntaxHighlighting` assigns a language mode to a throwaway
      // editor for every fenced code block it renders. Retaining those for the
      // lifetime of the window leaked one buffer per rendered block.
      const buffer = createBuffer();
      grammarRegistry.assignLanguageMode(buffer, "source.css");
      assert.equal(grammarRegistry.grammarScoresByBuffer.has(buffer), true);
      assert.equal(grammarRegistry.languageOverridesByBufferId.has(buffer.id), true);

      buffer.destroy();
      assert.equal(grammarRegistry.grammarScoresByBuffer.has(buffer), false);
      assert.equal(grammarRegistry.languageOverridesByBufferId.has(buffer.id), false);
    });

    it("stops retaining a buffer assigned a grammar directly", () => {
      const grammar = grammarRegistry.loadGrammarSync(
        require.resolve("language-css/grammars/css.json"),
      );

      const buffer = createBuffer();
      grammarRegistry.assignGrammar(buffer, grammar);
      assert.equal(grammarRegistry.grammarScoresByBuffer.has(buffer), true);

      buffer.destroy();
      assert.equal(grammarRegistry.grammarScoresByBuffer.has(buffer), false);
      assert.equal(grammarRegistry.languageOverridesByBufferId.has(buffer.id), false);
    });

    it("registers only one release for a maintained buffer", () => {
      grammarRegistry.loadGrammarSync(require.resolve("language-css/grammars/css.json"));

      const buffer = createBuffer();
      grammarRegistry.assignLanguageMode(buffer, "source.css");
      const before = grammarRegistry.subscriptions.disposables.size;
      // Maintenance adds path observation to the existing document policy.
      const disposable = grammarRegistry.maintainLanguageMode(buffer);
      assert.equal(grammarRegistry.subscriptions.disposables.size, before + 1);

      // Once it stops maintaining, a later assignment may claim the buffer again.
      disposable.dispose();
      grammarRegistry.assignLanguageMode(buffer, "source.css");
      buffer.destroy();
      assert.equal(grammarRegistry.grammarScoresByBuffer.has(buffer), false);
      assert.equal(grammarRegistry.languageOverridesByBufferId.has(buffer.id), false);
    });

    it("does not stack subscriptions when a buffer is reassigned", () => {
      grammarRegistry.loadGrammarSync(
        require.resolve("language-javascript/grammars/javascript.json"),
      );
      grammarRegistry.loadGrammarSync(require.resolve("language-css/grammars/css.json"));

      const buffer = createBuffer();
      const before = grammarRegistry.subscriptions.disposables.size;
      grammarRegistry.assignLanguageMode(buffer, "source.js");
      grammarRegistry.assignLanguageMode(buffer, "source.css");
      grammarRegistry.assignLanguageMode(buffer, "source.js");
      assert.equal(grammarRegistry.subscriptions.disposables.size, before + 1);
    });

    describe("when no languageId is passed", () => {
      it("removes the override and restores automatic plain-text selection", () => {
        grammarRegistry.loadGrammarSync(require.resolve("language-css/grammars/css.json"));
        grammarRegistry.loadGrammarSync(
          require.resolve("../../../spec/fixtures/grammars/plain-text.json"),
        );

        const buffer = createBuffer();
        assert.equal(grammarRegistry.assignLanguageMode(buffer, "source.css"), true);
        assert.equal(buffer.getLanguageMode().getLanguageId(), "source.css");

        assert.equal(grammarRegistry.assignLanguageMode(buffer, null), true);
        assert.equal(buffer.getLanguageMode().getLanguageId(), "text.plain");
        assert.equal(grammarRegistry.getAssignedLanguageId(buffer), undefined);
      });
    });
  });

  describe(".assignGrammar(buffer, grammar)", () => {
    it("assigns a Tree-sitter grammar directly", () => {
      const grammar = grammarRegistry.loadGrammarSync(
        require.resolve("language-javascript/grammars/javascript.json"),
      );

      const buffer = createBuffer();
      assert.equal(grammarRegistry.assignGrammar(buffer, grammar), true);
      assert.equal(buffer.getLanguageMode().getGrammar(), grammar);
    });
  });

  describe(".grammarForId(languageId)", () => {
    it("returns a Tree-sitter grammar by scope name", () => {
      const loadedGrammar = grammarRegistry.loadGrammarSync(
        require.resolve("language-javascript/grammars/javascript.json"),
      );

      const grammar = grammarRegistry.grammarForId("source.js");
      assert.equal(grammar, loadedGrammar);
      assert.equal(grammar instanceof TreeSitterGrammar, true);
      assert.equal(grammar.scopeName, "source.js");

      grammarRegistry.removeGrammar(grammar);
      assert.equal(grammarRegistry.grammarForId("source.js"), undefined);
    });

    it("never returns a stub object before a grammar has loaded", () => {
      grammarRegistry.addInjectionPoint("source.js", {
        type: "some_node_type",
        language() {
          return "some_language_name";
        },
        content(node) {
          return node;
        },
      });

      assert.equal(grammarRegistry.grammarForId("source.js"), undefined);
    });
  });

  describe("Tree-sitter-only registration", () => {
    it("rejects descriptors that do not declare the Tree-sitter type", () => {
      assert.throws(
        () =>
          grammarRegistry.createGrammar("legacy.json", {
            name: "Legacy",
            scopeName: "source.legacy",
          }),
        /must declare type 'tree-sitter'/,
      );
      assert.throws(
        () =>
          grammarRegistry.createGrammar("legacy.json", {
            name: "Legacy",
            scopeName: "source.legacy",
            type: "textmate",
          }),
        /must declare type 'tree-sitter'/,
      );
    });

    it("rejects grammar objects not created by the Tree-sitter loader", () => {
      assert.throws(
        () =>
          grammarRegistry.addGrammar({
            name: "Legacy",
            scopeName: "source.legacy",
          }),
        (error) => error instanceof TypeError && /Only Tree-sitter grammars/.test(error.message),
      );
    });
  });

  describe(".autoAssignLanguageMode(buffer)", () => {
    it("assigns to the buffer a language mode based on the best available grammar", () => {
      grammarRegistry.loadGrammarSync(
        require.resolve("language-javascript/grammars/javascript.json"),
      );
      grammarRegistry.loadGrammarSync(require.resolve("language-css/grammars/css.json"));

      const buffer = createBuffer();
      buffer.setPath("foo.js");
      assert.equal(grammarRegistry.assignLanguageMode(buffer, "source.css"), true);
      assert.equal(buffer.getLanguageMode().getLanguageId(), "source.css");

      grammarRegistry.autoAssignLanguageMode(buffer);
      assert.equal(buffer.getLanguageMode().getLanguageId(), "source.js");
    });
  });

  describe(".maintainLanguageMode(buffer)", () => {
    it("assigns a grammar to the buffer based on its path", () => {
      const buffer = createBuffer();

      grammarRegistry.loadGrammarSync(
        require.resolve("language-javascript/grammars/javascript.json"),
      );
      grammarRegistry.loadGrammarSync(require.resolve("language-c/grammars/c.json"));

      buffer.setPath("test.js");
      grammarRegistry.maintainLanguageMode(buffer);
      assert.equal(buffer.getLanguageMode().getLanguageId(), "source.js");

      buffer.setPath("test.c");
      assert.equal(buffer.getLanguageMode().getLanguageId(), "source.c");
    });

    it("updates the buffer when a matching Tree-sitter grammar is added or replaced", () => {
      const buffer = createBuffer();
      buffer.setPath("test.js");
      grammarRegistry.maintainLanguageMode(buffer);
      assert.equal(buffer.getLanguageMode().getLanguageId(), "text.plain.null-grammar");

      const firstGrammar = grammarRegistry.loadGrammarSync(
        require.resolve("language-javascript/grammars/javascript.json"),
      );
      assert.equal(buffer.getLanguageMode().grammar, firstGrammar);

      const replacementGrammar = grammarRegistry.loadGrammarSync(
        require.resolve("language-javascript/grammars/javascript.json"),
      );
      assert.equal(buffer.getLanguageMode().grammar, replacementGrammar);
    });

    it("uses plain text for an unmatched buffer when that grammar becomes available", () => {
      const buffer = createBuffer();
      grammarRegistry.maintainLanguageMode(buffer);
      assert.equal(buffer.getLanguageMode().getLanguageId(), "text.plain.null-grammar");

      const plainText = grammarRegistry.loadGrammarSync(
        require.resolve("../../../spec/fixtures/grammars/plain-text.json"),
      );
      assert.equal(buffer.getLanguageMode().grammar, plainText);

      grammarRegistry.removeGrammar(plainText);
      assert.equal(buffer.getLanguageMode().getLanguageId(), "text.plain.null-grammar");
    });

    it("upgrades an automatically assigned null fallback when plain text is added", () => {
      const buffer = createBuffer();
      grammarRegistry.assignLanguageMode(buffer, null);
      assert.equal(buffer.getLanguageMode().getLanguageId(), "text.plain.null-grammar");

      const plainText = grammarRegistry.loadGrammarSync(
        require.resolve("../../../spec/fixtures/grammars/plain-text.json"),
      );
      assert.equal(buffer.getLanguageMode().grammar, plainText);
      assert.equal(grammarRegistry.getAssignedLanguageId(buffer), undefined);
    });

    it("keeps the null grammar available for an explicit emergency assignment", () => {
      const buffer = createBuffer();
      grammarRegistry.assignLanguageMode(buffer, "text.plain.null-grammar");
      grammarRegistry.loadGrammarSync(
        require.resolve("../../../spec/fixtures/grammars/plain-text.json"),
      );
      assert.equal(buffer.getLanguageMode().getLanguageId(), "text.plain.null-grammar");
    });

    it("uses plain text while a restored override is unavailable and restores it when added", () => {
      const buffer = createBuffer();
      grammarRegistry.deserialize({
        languageOverridesByBufferId: { [buffer.id]: "source.css" },
      });

      grammarRegistry.maintainLanguageMode(buffer);
      assert.equal(buffer.getLanguageMode().getLanguageId(), "text.plain.null-grammar");

      const plainText = grammarRegistry.loadGrammarSync(
        require.resolve("../../../spec/fixtures/grammars/plain-text.json"),
      );
      assert.equal(buffer.getLanguageMode().grammar, plainText);
      assert.equal(grammarRegistry.getAssignedLanguageId(buffer), "source.css");

      const css = grammarRegistry.loadGrammarSync(
        require.resolve("language-css/grammars/css.json"),
      );
      assert.equal(buffer.getLanguageMode().grammar, css);
    });

    it("can be overridden by calling .assignLanguageMode", () => {
      const buffer = createBuffer();

      buffer.setPath("test.js");
      grammarRegistry.maintainLanguageMode(buffer);

      grammarRegistry.loadGrammarSync(require.resolve("language-css/grammars/css.json"));
      assert.equal(grammarRegistry.assignLanguageMode(buffer, "source.css"), true);
      assert.equal(buffer.getLanguageMode().getLanguageId(), "source.css");

      grammarRegistry.loadGrammarSync(
        require.resolve("language-javascript/grammars/javascript.json"),
      );
      assert.equal(buffer.getLanguageMode().getLanguageId(), "source.css");
    });

    it("returns a disposable that can be used to stop the registry from updating the buffer", () => {
      const buffer = createBuffer();
      grammarRegistry.loadGrammarSync(
        require.resolve("language-javascript/grammars/javascript.json"),
      );

      const previousSubscriptionCount = buffer.emitter.getTotalListenerCount();
      const disposable = grammarRegistry.maintainLanguageMode(buffer);
      assert.ok(buffer.emitter.getTotalListenerCount() > previousSubscriptionCount);
      assert.equal(retainedBufferCount(grammarRegistry), 1);

      buffer.setPath("test.js");
      assert.equal(buffer.getLanguageMode().getLanguageId(), "source.js");

      buffer.setPath("test.txt");
      assert.equal(buffer.getLanguageMode().getLanguageId(), "text.plain.null-grammar");

      disposable.dispose();
      assert.equal(buffer.emitter.getTotalListenerCount(), previousSubscriptionCount);
      assert.equal(retainedBufferCount(grammarRegistry), 0);

      buffer.setPath("test.js");
      assert.equal(buffer.getLanguageMode().getLanguageId(), "text.plain.null-grammar");
      assert.equal(retainedBufferCount(grammarRegistry), 0);
    });

    it("doesn't do anything when called a second time with the same buffer", () => {
      const buffer = createBuffer();
      grammarRegistry.loadGrammarSync(
        require.resolve("language-javascript/grammars/javascript.json"),
      );
      const disposable1 = grammarRegistry.maintainLanguageMode(buffer);
      const registrySubscriptionCount = subscriptionCount(grammarRegistry);
      const bufferListenerCount = buffer.emitter.getTotalListenerCount();
      const disposable2 = grammarRegistry.maintainLanguageMode(buffer);
      assert.equal(subscriptionCount(grammarRegistry), registrySubscriptionCount);
      assert.equal(buffer.emitter.getTotalListenerCount(), bufferListenerCount);

      buffer.setPath("test.js");
      assert.equal(buffer.getLanguageMode().getLanguageId(), "source.js");

      disposable2.dispose();
      assert.equal(subscriptionCount(grammarRegistry), registrySubscriptionCount);
      buffer.setPath("test.txt");
      assert.equal(buffer.getLanguageMode().getLanguageId(), "text.plain.null-grammar");

      disposable1.dispose();
      assert.equal(subscriptionCount(grammarRegistry), 0);
      buffer.setPath("test.js");
      assert.equal(buffer.getLanguageMode().getLanguageId(), "text.plain.null-grammar");
    });

    it("does not retain the buffer after the buffer is destroyed", () => {
      const buffer = createBuffer();
      grammarRegistry.loadGrammarSync(
        require.resolve("language-javascript/grammars/javascript.json"),
      );

      const disposable = grammarRegistry.maintainLanguageMode(buffer);
      assert.equal(retainedBufferCount(grammarRegistry), 1);
      assert.equal(subscriptionCount(grammarRegistry), 2);

      buffer.destroy();
      assert.equal(retainedBufferCount(grammarRegistry), 0);
      assert.equal(subscriptionCount(grammarRegistry), 0);
      assert.equal(buffer.emitter.getTotalListenerCount(), 0);

      disposable.dispose();
      assert.equal(retainedBufferCount(grammarRegistry), 0);
      assert.equal(subscriptionCount(grammarRegistry), 0);
    });

    it("does not retain the buffer when the grammar registry is destroyed", () => {
      const buffer = createBuffer();
      grammarRegistry.loadGrammarSync(
        require.resolve("language-javascript/grammars/javascript.json"),
      );

      grammarRegistry.maintainLanguageMode(buffer);
      assert.equal(retainedBufferCount(grammarRegistry), 1);
      assert.equal(subscriptionCount(grammarRegistry), 2);

      grammarRegistry.clear();

      assert.equal(retainedBufferCount(grammarRegistry), 0);
      assert.equal(subscriptionCount(grammarRegistry), 0);
      assert.equal(buffer.emitter.getTotalListenerCount(), 0);
    });
  });

  describe(".selectGrammar(filePath)", () => {
    it("always returns a grammar", () => {
      const registry = new GrammarRegistry({ config: lumine.config });
      assert.equal(registry.selectGrammar().scopeName, "text.plain.null-grammar");
      assert.equal(new GrammarRegistry().selectGrammar().scopeName, "text.plain.null-grammar");
    });

    it("selects the text.plain grammar over the null grammar once it is available", () => {
      grammarRegistry.loadGrammarSync(
        require.resolve("../../../spec/fixtures/grammars/plain-text.json"),
      );
      assert.equal(grammarRegistry.selectGrammar("test.txt").scopeName, "text.plain");
      assert.equal(grammarRegistry.selectGrammar("notes.unknown").scopeName, "text.plain");
      assert.equal(grammarRegistry.selectGrammar().scopeName, "text.plain");

      grammarRegistry.loadGrammarSync(
        require.resolve("language-javascript/grammars/javascript.json"),
      );
      assert.equal(grammarRegistry.selectGrammar("test.js").scopeName, "source.js");
    });

    it("selects a grammar based on the file path case insensitively", async () => {
      await lumine.packages.activatePackage("language-python");
      assert.equal(lumine.grammars.selectGrammar("/tmp/source.py").scopeName, "source.python");
      assert.equal(lumine.grammars.selectGrammar("/tmp/source.PY").scopeName, "source.python");
    });

    describe("on Windows", () => {
      let originalPlatform;

      beforeEach(() => {
        originalPlatform = process.platform;
        Object.defineProperty(process, "platform", { value: "win32" });
      });

      afterEach(() => {
        Object.defineProperty(process, "platform", { value: originalPlatform });
      });

      it("normalizes back slashes to forward slashes when matching the fileTypes", async () => {
        await lumine.packages.activatePackage("language-git");
        assert.equal(
          lumine.grammars.selectGrammar("something\\.git\\config").scopeName,
          "source.git-config",
        );
      });
    });

    it("can use the filePath to load the correct grammar based on the grammar's filetype", async () => {
      await lumine.packages.activatePackage("language-git");
      await lumine.packages.activatePackage("language-javascript");
      await lumine.packages.activatePackage("language-python");

      assert.equal(lumine.grammars.selectGrammar("file.js").name, "JavaScript"); // based on extension (.js)
      assert.equal(
        lumine.grammars.selectGrammar(path.resolve("example", ".git", "config")).name,
        "Git Config",
      ); // based on end of the path (.git/config)
      assert.equal(lumine.grammars.selectGrammar("Snakefile").name, "None");
      assert.equal(lumine.grammars.selectGrammar("curb").name, "None");
      assert.equal(lumine.grammars.selectGrammar("/hu.git/config").name, "None");
    });

    it("uses the filePath's shebang line if the grammar cannot be determined by the extension or basename", async () => {
      await lumine.packages.activatePackage("language-javascript");
      await lumine.packages.activatePackage("language-python");

      const filePath = require.resolve("../../../spec/fixtures/shebang");
      assert.equal(lumine.grammars.selectGrammar(filePath).name, "Python");
    });

    it("uses the number of newlines in the first line regex to determine the number of lines to test against", () => {
      // Fixtures rather than a real language: the property under test is a
      // `firstLineRegex` that spans a line break, which almost no grammar has,
      // so borrowing one meant the test's precondition lived in someone else's
      // repository and was invisible here.
      lumine.grammars.loadGrammarSync(
        require.resolve("../../../spec/fixtures/grammars/one-line-prefix.json"),
      );
      lumine.grammars.loadGrammarSync(
        require.resolve("../../../spec/fixtures/grammars/two-line-prefix.json"),
      );

      // A single-line pattern is matched against the first line alone, so
      // anything after it is irrelevant.
      assert.equal(
        lumine.grammars.selectGrammar("unknown.ext", "ONE-LINE-SENTINEL\nnoise").name,
        "One Line Prefix",
      );

      // A pattern containing a newline needs that many lines before it can
      // match — one line is not enough.
      assert.equal(lumine.grammars.selectGrammar("unknown.ext", "TWO-LINE-SENTINEL").name, "None");
      assert.equal(
        lumine.grammars.selectGrammar("unknown.ext", "TWO-LINE-SENTINEL\nSECOND-LINE").name,
        "Two Line Prefix",
      );
    });

    it("scores a grammar with a content regex when there are no contents to match", () => {
      // This needs no contents and a path that is not a file on disk, or the
      // fallback read hides the case under test.
      lumine.grammars.loadGrammarSync(
        require.resolve("../../../spec/fixtures/grammars/content-regex.json"),
      );

      assert.doesNotThrow(() =>
        lumine.grammars.selectGrammar("/no/such/file.content-regex-sentinel"),
      );
      assert.equal(
        lumine.grammars.selectGrammar("/no/such/file.content-regex-sentinel").name,
        "Content Regex",
      );

      // Matching contents still win it the bonus.
      assert.ok(
        lumine.grammars.getGrammarScore(
          lumine.grammars.grammarForScopeName("source.content-regex"),
          "/no/such/file.content-regex-sentinel",
          "CONTENT-REGEX-SENTINEL",
        ) >
          lumine.grammars.getGrammarScore(
            lumine.grammars.grammarForScopeName("source.content-regex"),
            "/no/such/file.content-regex-sentinel",
            undefined,
          ),
      );
    });

    it("doesn't read the file when the file contents are specified", async (testContext) => {
      await lumine.packages.activatePackage("language-python");

      const filePath = require.resolve("../../../spec/fixtures/shebang");
      const filePathContents = fs.readFileSync(filePath, "utf8");
      testContext.mock.method(fs, "readFileSync");
      assert.equal(lumine.grammars.selectGrammar(filePath, filePathContents).name, "Python");
      assert.equal(fs.readFileSync.mock.callCount(), 0);
    });

    it("reads omitted contents only once for all candidate grammars", (testContext) => {
      grammarRegistry.loadGrammarSync(require.resolve("language-c/grammars/c.json"));
      grammarRegistry.loadGrammarSync(require.resolve("language-c/grammars/cpp.json"));
      grammarRegistry.loadGrammarSync(require.resolve("language-python/grammars/python.json"));
      const filePath = require.resolve("../../../spec/fixtures/shebang");
      const read = testContext.mock.method(fs, "readFileSync");
      const stat = testContext.mock.method(fs, "isFileSync");

      assert.equal(grammarRegistry.selectGrammar(filePath).scopeName, "source.python");
      assert.equal(read.mock.callCount(), 1);
      assert.equal(stat.mock.callCount(), 1);
    });

    it("keeps explicitly empty contents without reading the file", (testContext) => {
      const grammar = grammarRegistry.loadGrammarSync(
        require.resolve("../../../spec/fixtures/grammars/content-regex.json"),
      );
      grammar.contentRegex = /^$/;
      const read = testContext.mock.method(fs, "readFileSync");
      const stat = testContext.mock.method(fs, "isFileSync");
      const existingPath = require.resolve("../../../spec/fixtures/shebang");

      assert.equal(
        grammarRegistry.selectGrammar(existingPath, "").scopeName,
        "text.plain.null-grammar",
      );
      const emptyScore = grammarRegistry.getGrammarScore(
        grammar,
        "test.content-regex-sentinel",
        "",
      );
      const missingScore = grammarRegistry.getGrammarScore(
        grammar,
        "/no/such/file.content-regex-sentinel",
      );
      assert.ok(emptyScore > missingScore);
      assert.equal(read.mock.callCount(), 0);
      assert.equal(stat.mock.callCount(), 1);
    });

    it("preserves standalone grammar scoring with omitted disk contents", (testContext) => {
      const grammar = grammarRegistry.loadGrammarSync(
        require.resolve("language-python/grammars/python.json"),
      );
      const filePath = require.resolve("../../../spec/fixtures/shebang");
      const contents = fs.readFileSync(filePath, "utf8");
      const score = grammarRegistry.getGrammarScore(grammar, filePath, contents);
      const read = testContext.mock.method(fs, "readFileSync");

      assert.equal(grammarRegistry.getGrammarScore(grammar, filePath), score);
      assert.equal(read.mock.callCount(), 1);
    });

    it("falls back to path scoring if the file disappears between stat and read", (testContext) => {
      grammarRegistry.loadGrammarSync(require.resolve("language-python/grammars/python.json"));
      testContext.mock.method(fs, "isFileSync", () => true);
      testContext.mock.method(fs, "readFileSync", () => {
        throw Object.assign(new Error("File was removed"), { code: "ENOENT" });
      });

      assert.equal(grammarRegistry.selectGrammar("removed.py").scopeName, "source.python");
    });

    describe("when multiple grammars have matching fileTypes", () => {
      it("selects the grammar with the longest fileType match", () => {
        const grammarPath = require.resolve("language-javascript/grammars/javascript.json");
        const params = CSON.readFileSync(grammarPath);
        const grammar1 = new TreeSitterGrammar(grammarRegistry, grammarPath, {
          ...params,
          name: "test1",
          scopeName: "source1",
          fileTypes: ["test"],
          injectionNames: [],
        });
        grammarRegistry.addGrammar(grammar1);
        assert.equal(grammarRegistry.selectGrammar("more.test", ""), grammar1);

        const grammar2 = new TreeSitterGrammar(grammarRegistry, grammarPath, {
          ...params,
          name: "test2",
          scopeName: "source2",
          fileTypes: ["test", "more.test"],
          injectionNames: [],
        });
        grammarRegistry.addGrammar(grammar2);
        assert.equal(grammarRegistry.selectGrammar("more.test", ""), grammar2);
      });
    });

    it("favors non-bundled packages when breaking scoring ties", async () => {
      await lumine.packages.activatePackage("language-python");
      await lumine.packages.activatePackage(
        path.join(__dirname, "../../../spec", "fixtures", "packages", "package-with-py-filetype"),
      );

      lumine.grammars.grammarForScopeName("source.python").bundledPackage = true;
      lumine.grammars.grammarForScopeName("test.py").bundledPackage = false;

      assert.equal(
        lumine.grammars.selectGrammar("test.py", "#!/usr/bin/env python").scopeName,
        "source.python",
      );
      assert.equal(
        lumine.grammars.selectGrammar("test.py", "#!/usr/bin/env testpython").scopeName,
        "test.py",
      );
      assert.equal(lumine.grammars.selectGrammar("test.py").scopeName, "test.py");
    });

    describe("when there is no file path", () => {
      it("does not throw an exception (regression)", () => {
        assert.doesNotThrow(() => lumine.grammars.selectGrammar(null, "#!/usr/bin/ruby"));
        assert.doesNotThrow(() => lumine.grammars.selectGrammar(null, ""));
        assert.doesNotThrow(() => lumine.grammars.selectGrammar(null, null));
      });
    });

    describe("when the user has custom grammar file types", () => {
      it("considers the custom file types as well as those defined in the grammar", async () => {
        await lumine.packages.activatePackage("language-python");
        lumine.config.set("core.customFileTypes", {
          "source.python": ["Cheffile"],
        });
        assert.equal(
          lumine.grammars.selectGrammar("build/Cheffile", 'cookbook "postgres"').scopeName,
          "source.python",
        );
      });

      it("favors user-defined file types over built-in ones of equal length", async () => {
        await lumine.packages.activatePackage("language-python");
        await lumine.packages.activatePackage("language-shellscript");

        lumine.config.set("core.customFileTypes", {
          "source.shell": ["Snakefile"],
          "source.python": ["zsh-theme"],
        });
        assert.equal(lumine.grammars.selectGrammar("Snakefile", "").scopeName, "source.shell");
        assert.equal(lumine.grammars.selectGrammar("zsh-theme", "").scopeName, "source.python");
      });

      it("favors user-defined file types over grammars with matching first-line-regexps", async () => {
        await lumine.packages.activatePackage("language-python");
        await lumine.packages.activatePackage("language-javascript");

        lumine.config.set("core.customFileTypes", {
          "source.python": ["bootstrap"],
        });
        assert.equal(
          lumine.grammars.selectGrammar("bootstrap", "#!/usr/bin/env node").scopeName,
          "source.python",
        );
      });

      it("allows a custom file type to select None over the plain-text fallback", () => {
        grammarRegistry.loadGrammarSync(
          require.resolve("../../../spec/fixtures/grammars/plain-text.json"),
        );
        lumine.config.set("core.customFileTypes", {
          "text.plain.null-grammar": ["emergency"],
        });

        assert.equal(
          grammarRegistry.selectGrammar("example.emergency").scopeName,
          "text.plain.null-grammar",
        );
      });
    });

    it("favors a grammar with a matching file type over one with m matching first line pattern", async () => {
      await lumine.packages.activatePackage("language-python");
      await lumine.packages.activatePackage("language-javascript");
      assert.equal(
        lumine.grammars.selectGrammar("foo.py", "#!/usr/bin/env node").scopeName,
        "source.python",
      );
    });

    it("keeps the null grammar when no Tree-sitter grammar matches", () => {
      grammarRegistry.loadGrammarSync(
        require.resolve("language-javascript/grammars/javascript.json"),
      );

      assert.equal(grammarRegistry.selectGrammar("test", "").name, "None");
    });

    describe("tree-sitter grammars with content regexes", () => {
      it("recognizes C++ header files", () => {
        grammarRegistry.loadGrammarSync(require.resolve("language-c/grammars/c.json"));
        grammarRegistry.loadGrammarSync(require.resolve("language-c/grammars/cpp.json"));
        grammarRegistry.loadGrammarSync(require.resolve("language-python/grammars/python.json"));

        let grammar = grammarRegistry.selectGrammar(
          "test.h",
          dedent`
          #include <string.h>

          typedef struct {
            void verb();
          } Noun;
        `,
        );
        assert.equal(grammar.name, "C");

        grammar = grammarRegistry.selectGrammar(
          "test.h",
          dedent`
          #include <string>

          class Noun {
           public:
            void verb();
          };
        `,
        );
        assert.equal(grammar.name, "C++");

        // The word `class` only indicates C++ in `.h` files, not in all files.
        grammar = grammarRegistry.selectGrammar(
          "test.py",
          dedent`
          class Noun:
            def verb(self):
              return True
        `,
        );
        assert.equal(grammar.name, "Python");
      });

      it("recognizes C++ files that do not match the content regex (regression)", () => {
        grammarRegistry.loadGrammarSync(require.resolve("language-c/grammars/c.json"));
        grammarRegistry.loadGrammarSync(require.resolve("language-c/grammars/cpp.json"));
        grammarRegistry.loadGrammarSync(require.resolve("language-c/grammars/cpp.json"));

        let grammar = grammarRegistry.selectGrammar(
          "test.cc",
          dedent`
          int a();
        `,
        );
        assert.equal(grammar.name, "C++");
      });

      it("does not apply content regexes from grammars without filetype or first line matches", () => {
        grammarRegistry.loadGrammarSync(require.resolve("language-c/grammars/cpp.json"));

        let grammar = grammarRegistry.selectGrammar(
          "",
          dedent`
          class Foo
            # this is ruby, not C++
          end
        `,
        );

        assert.equal(grammar.name, "None");
      });

      it("recognizes shell scripts with shebang lines", () => {
        grammarRegistry.loadGrammarSync(require.resolve("language-shellscript/grammars/bash.json"));

        let grammar = grammarRegistry.selectGrammar(
          "test.h",
          dedent`
          #!/bin/bash

          echo "hi"
        `,
        );
        assert.equal(grammar.name, "Shell Script");
        assert.ok(grammar instanceof TreeSitterGrammar);

        grammar = grammarRegistry.selectGrammar(
          "test.h",
          dedent`
          # vim: set ft=bash

          echo "hi"
        `,
        );
        assert.equal(grammar.name, "Shell Script");
        assert.ok(grammar instanceof TreeSitterGrammar);
      });
    });
  });

  describe(".selectGrammarAsync(filePath, options)", () => {
    it("reads once asynchronously and uses the same scorer without synchronous filesystem calls", async (testContext) => {
      grammarRegistry.loadGrammarSync(require.resolve("language-c/grammars/c.json"));
      grammarRegistry.loadGrammarSync(require.resolve("language-c/grammars/cpp.json"));
      grammarRegistry.loadGrammarSync(require.resolve("language-python/grammars/python.json"));
      const filePath = require.resolve("../../../spec/fixtures/shebang");
      const read = testContext.mock.method(fs.promises, "readFile");
      const syncRead = testContext.mock.method(fs, "readFileSync");
      const syncStat = testContext.mock.method(fs, "isFileSync");

      assert.equal((await grammarRegistry.selectGrammarAsync(filePath)).scopeName, "source.python");
      assert.equal(
        globalThis.callArgs(read).filter(([readPath]) => readPath === filePath).length,
        1,
      );
      assert.equal(syncRead.mock.callCount(), 0);
      assert.equal(syncStat.mock.callCount(), 0);
    });

    it("matches multiline prefixes, whole-document content, custom types and installed preference", async (testContext) => {
      grammarRegistry.loadGrammarSync(
        require.resolve("../../../spec/fixtures/grammars/plain-text.json"),
      );
      grammarRegistry.loadGrammarSync(
        require.resolve("../../../spec/fixtures/grammars/two-line-prefix.json"),
      );
      const contentGrammar = grammarRegistry.loadGrammarSync(
        require.resolve("../../../spec/fixtures/grammars/content-regex.json"),
      );
      const fallbackGrammar = grammarRegistry.createGrammar(contentGrammar.grammarFilePath, {
        ...CSON.readFileSync(contentGrammar.grammarFilePath),
        name: "Fallback",
        scopeName: "source.content-fallback",
        contentRegex: undefined,
        fileTypes: ["content-regex-sentinel"],
      });
      grammarRegistry.addGrammar(fallbackGrammar);
      lumine.config.set("core.customFileTypes", {
        [contentGrammar.scopeName]: ["custom-sentinel"],
      });
      contentGrammar.bundledPackage = true;
      fallbackGrammar.bundledPackage = false;
      const read = testContext.mock.method(fs.promises, "readFile", () => {});
      const cases = [
        ["prefix.unknown", "TWO-LINE-SENTINEL\nSECOND-LINE\nignored"],
        ["content.content-regex-sentinel", "first line\nCONTENT-REGEX-SENTINEL"],
        ["content.custom-sentinel", "no matching content"],
        ["content.content-regex-sentinel", "no matching content"],
        ["unmatched.unknown", ""],
      ];
      for (const [filePath, contents] of cases) {
        read.mock.mockImplementation(mockResults.resolves(contents));
        assert.equal(
          await grammarRegistry.selectGrammarAsync(filePath),
          grammarRegistry.selectGrammar(filePath, contents),
        );
      }
    });

    it("scores missing files and directories by path and preserves the plain-text fallback", async () => {
      grammarRegistry.loadGrammarSync(require.resolve("language-python/grammars/python.json"));
      const plainText = grammarRegistry.loadGrammarSync(
        require.resolve("../../../spec/fixtures/grammars/plain-text.json"),
      );

      assert.equal(
        (await grammarRegistry.selectGrammarAsync("/no/such/file.py")).scopeName,
        "source.python",
      );
      assert.equal(
        await grammarRegistry.selectGrammarAsync(
          globalThis.createTempDirectory("grammar-selection"),
        ),
        plainText,
      );
      assert.equal(await grammarRegistry.selectGrammarAsync(), plainText);
    });

    it("keeps empty file contents distinct from missing contents", async (testContext) => {
      const grammar = grammarRegistry.loadGrammarSync(
        require.resolve("../../../spec/fixtures/grammars/content-regex.json"),
      );
      grammar.contentRegex = /^$/;
      const contents = [];
      const score = grammarRegistry.grammarSelection.scoreGrammarWithContents.bind(
        grammarRegistry.grammarSelection,
      );
      testContext.mock.method(
        grammarRegistry.grammarSelection,
        "scoreGrammarWithContents",
        (candidate, filePath, text) => {
          if (candidate === grammar) contents.push(text);
          return score(candidate, filePath, text);
        },
      );
      const filePath = path.join(
        globalThis.createTempDirectory("empty-grammar-file"),
        "empty.content-regex-sentinel",
      );
      fs.writeFileSync(filePath, "");

      assert.equal(await grammarRegistry.selectGrammarAsync(filePath), grammar);
      assert.equal(
        await grammarRegistry.selectGrammarAsync(
          path.join(path.dirname(filePath), "missing", "empty.content-regex-sentinel"),
        ),
        grammar,
      );
      assert.deepEqual(contents, ["", undefined]);
    });

    it("propagates read errors other than missing or non-file paths", async (testContext) => {
      const error = Object.assign(new Error("Access denied"), { code: "EACCES" });
      testContext.mock.method(fs.promises, "readFile", mockResults.rejects(error));
      await assert.rejects(grammarRegistry.selectGrammarAsync("restricted.py"), (thrown) =>
        require("node:util").isDeepStrictEqual(thrown, error),
      );
    });

    it("rejects an already aborted selection before reading", async (testContext) => {
      const controller = new AbortController();
      controller.abort();
      const read = testContext.mock.method(fs.promises, "readFile");

      await assert.rejects(
        grammarRegistry.selectGrammarAsync("unused.py", { signal: controller.signal }),
        (thrown) => require("node:util").isDeepStrictEqual(thrown, controller.signal.reason),
      );
      assert.equal(read.mock.callCount(), 0);
    });

    it("does not score a file when aborted during its pending read", async (testContext) => {
      const controller = new AbortController();
      let finishRead;
      testContext.mock.method(
        fs.promises,
        "readFile",
        mockResults.returns(
          new Promise((resolve) => {
            finishRead = resolve;
          }),
        ),
      );
      const score = testContext.mock.method(
        grammarRegistry.grammarSelection,
        "scoreGrammarWithContents",
      );
      const selection = grammarRegistry.selectGrammarAsync("pending.py", {
        signal: controller.signal,
      });
      controller.abort();
      finishRead("#!/usr/bin/env python");

      await assert.rejects(selection, (thrown) =>
        require("node:util").isDeepStrictEqual(thrown, controller.signal.reason),
      );
      assert.equal(score.mock.callCount(), 0);
    });

    it("yields and observes cancellation between scoring slices", async (testContext) => {
      const grammar = grammarRegistry.loadGrammarSync(
        require.resolve("language-python/grammars/python.json"),
      );
      testContext.mock.method(
        grammarRegistry,
        "getGrammars",
        mockResults.returns(new Array(20).fill(grammar)),
      );
      testContext.mock.method(fs.promises, "readFile", mockResults.resolves(""));
      const controller = new AbortController();
      const originalScore = grammarRegistry.grammarSelection.scoreGrammarWithContents.bind(
        grammarRegistry.grammarSelection,
      );
      let scored = 0;
      testContext.mock.method(
        grammarRegistry.grammarSelection,
        "scoreGrammarWithContents",
        (...args) => {
          if (args[0] === grammar) {
            scored++;
            if (scored === 1) setImmediate(() => controller.abort());
            const start = performance.now();
            while (performance.now() - start < 6) {
              // Ensure this individual score exceeds the slice budget.
            }
          }
          return originalScore(...args);
        },
      );

      const selection = grammarRegistry.selectGrammarAsync("many.py", {
        signal: controller.signal,
      });
      assert.equal(await selection.catch((error) => error), controller.signal.reason);
      assert.equal(scored, 1);
    });

    it("rescans current grammars after a package unloads during a scoring slice without rereading", async (testContext) => {
      const grammar = grammarRegistry.loadGrammarSync(
        require.resolve("language-python/grammars/python.json"),
      );
      const plainText = grammarRegistry.loadGrammarSync(
        require.resolve("../../../spec/fixtures/grammars/plain-text.json"),
      );
      const read = testContext.mock.method(fs.promises, "readFile", mockResults.resolves(""));
      const originalScore = grammarRegistry.grammarSelection.scoreGrammarWithContents.bind(
        grammarRegistry.grammarSelection,
      );
      let scored = false;
      testContext.mock.method(
        grammarRegistry.grammarSelection,
        "scoreGrammarWithContents",
        (...args) => {
          if (args[0] === grammar && !scored) {
            scored = true;
            setImmediate(() => grammarRegistry.removeGrammar(grammar));
            const start = performance.now();
            while (performance.now() - start < 6) {
              // Let the scheduled unload run before selection finishes.
            }
          }
          return originalScore(...args);
        },
      );

      assert.equal(await grammarRegistry.selectGrammarAsync("removed.py"), plainText);
      assert.equal(
        globalThis.callArgs(read).filter(([filePath]) => filePath === "removed.py").length,
        1,
      );
    });

    it("restarts scoring if custom file types change during a slice", async (testContext) => {
      const python = grammarRegistry.loadGrammarSync(
        require.resolve("language-python/grammars/python.json"),
      );
      const javascript = grammarRegistry.loadGrammarSync(
        require.resolve("language-javascript/grammars/javascript.json"),
      );
      lumine.config.set("core.customFileTypes", { "source.python": ["custom-change"] });
      const read = testContext.mock.method(fs.promises, "readFile", mockResults.resolves(""));
      const originalScore = grammarRegistry.grammarSelection.scoreGrammarWithContents.bind(
        grammarRegistry.grammarSelection,
      );
      let changed = false;
      testContext.mock.method(
        grammarRegistry.grammarSelection,
        "scoreGrammarWithContents",
        (...args) => {
          if (args[0] === python && !changed) {
            changed = true;
            setImmediate(() =>
              lumine.config.set("core.customFileTypes", { "source.js": ["custom-change"] }),
            );
            const start = performance.now();
            while (performance.now() - start < 6) {
              // Let the configuration change run after Python already scored.
            }
          }
          return originalScore(...args);
        },
      );

      assert.equal(await grammarRegistry.selectGrammarAsync("test.custom-change"), javascript);
      assert.equal(
        globalThis.callArgs(read).filter(([filePath]) => filePath === "test.custom-change").length,
        1,
      );
    });
  });

  describe(".removeGrammar(grammar)", () => {
    it("removes the grammar, so it won't be returned by selectGrammar", async () => {
      await lumine.packages.activatePackage("language-css");
      const grammar = lumine.grammars.selectGrammar("foo.css");
      lumine.grammars.removeGrammar(grammar);
      let newGrammar = lumine.grammars.selectGrammar("foo.css");
      assert.equal(
        grammar.name === newGrammar.name &&
          grammar.constructor.name === newGrammar.constructor.name,
        false,
      );
    });

    it("notifies onDidRemoveGrammar subscribers for every grammar a deactivating package removes", async () => {
      await lumine.packages.activatePackage("language-css");
      const removed = [];
      const disposable = lumine.grammars.onDidRemoveGrammar((grammar) =>
        removed.push(grammar.scopeName),
      );
      await lumine.packages.deactivatePackage("language-css");
      disposable.dispose();
      assert.ok(removed.includes("source.css"));
    });

    it("falls back safely and restores an explicit assignment when the grammar returns", () => {
      const plainText = grammarRegistry.loadGrammarSync(
        require.resolve("../../../spec/fixtures/grammars/plain-text.json"),
      );
      const grammarPath = require.resolve("language-css/grammars/css.json");
      const grammar = grammarRegistry.loadGrammarSync(grammarPath);
      const buffer = createBuffer();
      assert.equal(grammarRegistry.assignLanguageMode(buffer, "source.css"), true);

      grammarRegistry.removeGrammar(grammar);
      assert.equal(buffer.getLanguageMode().grammar, plainText);
      assert.equal(grammarRegistry.getAssignedLanguageId(buffer), "source.css");

      const replacement = grammarRegistry.loadGrammarSync(grammarPath);
      assert.equal(buffer.getLanguageMode().grammar, replacement);
    });
  });

  describe(".treeSitterGrammarForLanguageString(languageString)", () => {
    const grammarPath = require.resolve("language-javascript/grammars/javascript.json");

    function makeInjectionGrammar(scopeName, injectionNames, overrides = {}) {
      const params = CSON.readFileSync(grammarPath);
      return new TreeSitterGrammar(grammarRegistry, grammarPath, {
        ...params,
        name: scopeName,
        scopeName,
        injectionNames,
        ...overrides,
      });
    }

    it("resolves explicit aliases exactly after normalizing case and whitespace", () => {
      const grammar = makeInjectionGrammar("source.test-html", [" HTML ", "html", "Web-HTML"]);
      grammarRegistry.addGrammar(grammar);

      assert.deepEqual(grammar.injectionNames, ["html", "web-html"]);
      assert.equal(grammarRegistry.treeSitterGrammarForLanguageString("html"), grammar);
      assert.equal(grammarRegistry.treeSitterGrammarForLanguageString(" HTML "), grammar);
      assert.equal(grammarRegistry.treeSitterGrammarForLanguageString("web-HTML"), grammar);
      assert.equal(grammarRegistry.treeSitterGrammarForLanguageString("xhtml"), null);
      assert.equal(grammarRegistry.treeSitterGrammarForLanguageString("myhtml"), null);
      assert.equal(grammarRegistry.treeSitterGrammarForLanguageString(""), null);
      assert.equal(grammarRegistry.treeSitterGrammarForLanguageString(null), null);
    });

    it("rejects alias collisions without partially registering the second grammar", () => {
      const htmlGrammar = makeInjectionGrammar("source.test-html", ["html"]);
      const otherGrammar = makeInjectionGrammar("source.test-other", ["other", " HTML "]);
      grammarRegistry.addGrammar(htmlGrammar);

      assert.throws(
        () => grammarRegistry.addGrammar(otherGrammar),
        /injection name 'html'.*source\.test-html.*source\.test-other/,
      );
      assert.equal(grammarRegistry.treeSitterGrammarForLanguageString("html"), htmlGrammar);
      assert.equal(grammarRegistry.treeSitterGrammarForLanguageString("other"), null);
      assert.equal(grammarRegistry.grammarForId("source.test-other"), undefined);
    });

    it("releases aliases on removal so another grammar can claim them", () => {
      const firstGrammar = makeInjectionGrammar("source.test-first", ["shared"]);
      const secondGrammar = makeInjectionGrammar("source.test-second", ["shared"]);
      const registration = grammarRegistry.addGrammar(firstGrammar);

      assert.equal(grammarRegistry.treeSitterGrammarForLanguageString("shared"), firstGrammar);
      registration.dispose();
      assert.equal(grammarRegistry.treeSitterGrammarForLanguageString("shared"), null);

      grammarRegistry.addGrammar(secondGrammar);
      assert.equal(grammarRegistry.treeSitterGrammarForLanguageString("shared"), secondGrammar);
    });
  });

  describe("grammar registration and rollback", () => {
    const grammarPath = require.resolve("language-javascript/grammars/javascript.json");

    function makeGrammar(scopeName, injectionNames = []) {
      return new TreeSitterGrammar(grammarRegistry, grammarPath, {
        ...CSON.readFileSync(grammarPath),
        scopeName,
        injectionNames,
      });
    }

    function activateFailure(grammar) {
      try {
        grammar.activate();
      } catch (error) {
        return error;
      }
      throw new Error("Expected grammar activation to fail");
    }

    it("lists grammars once for many cards without sharing a mutable array with callers", (t) => {
      const first = makeGrammar("source.first-list");
      const second = makeGrammar("source.second-list");
      let scans = 0;
      grammarRegistry.treeSitterGrammarsById = new Proxy(grammarRegistry.treeSitterGrammarsById, {
        ownKeys(table) {
          scans++;
          return Reflect.ownKeys(table);
        },
      });
      first.activate();
      second.activate();
      t.after(() => {
        first.deactivate();
        second.deactivate();
      });
      scans = 0;
      for (let i = 0; i < 300; i++) {
        const list = grammarRegistry.getGrammars();
        assert.ok(list.length === 2 && list[0] === first && list[1] === second, "ordered list");
        list.pop();
      }
      assert.ok(scans <= 1, "the table is stable across the entire inventory");
      first.deactivate();
      assert.ok(grammarRegistry.getGrammars()[0] === second, "removal took effect");
      grammarRegistry.clear();
      assert.equal(grammarRegistry.getGrammars().length, 0);
    });

    it("exposes the new grammar inside an injection transfer and removes it on rollback", (t) => {
      const scopeName = "source.list-transfer";
      const pending = grammarRegistry.addInjectionPoint(scopeName, {
        type: "identifier",
        language: () => null,
        content: (node) => node,
      });
      t.after(() => pending.dispose());
      assert.equal(grammarRegistry.getGrammars().length, 0);
      const incoming = makeGrammar(scopeName);
      const error = new Error("Reject the incoming grammar");
      let transferred;
      const observer = incoming.onDidAddInjectionPoint(() => {
        transferred = grammarRegistry.getGrammars()[0];
        throw error;
      });
      t.after(() => observer.dispose());
      assert.ok(activateFailure(incoming) === error, "original transfer failure");
      assert.ok(transferred === incoming, "the transfer sees its current grammar");
      assert.equal(grammarRegistry.getGrammars().length, 0);
    });

    it("withdraws the second grammar when its did-add observer throws", () => {
      const first = makeGrammar("source.test-first", ["first"]);
      const second = makeGrammar("source.test-second", ["second"]);
      const primary = Object.freeze(new Error("Second grammar observer failed"));
      const observer = grammarRegistry.onDidAddGrammar((grammar) => {
        if (grammar === second) throw primary;
      });
      first.activate();

      assert.equal(activateFailure(second), primary);
      assert.equal(grammarRegistry.grammarForId(first.scopeName), first);
      assert.equal(grammarRegistry.grammarForId(second.scopeName), undefined);
      assert.equal(grammarRegistry.treeSitterGrammarForLanguageString("second"), null);
      assert.equal(second.subscriptions, null);

      observer.dispose();
      first.deactivate();
      second.deactivate();
      assert.equal(grammarRegistry.grammarForId(first.scopeName), undefined);
      assert.equal(grammarRegistry.grammarForId(second.scopeName), undefined);
      assert.equal(grammarRegistry.treeSitterGrammarForLanguageString("first"), null);
    });

    it("restores the replaced grammar and its aliases when registration fails", () => {
      const previous = makeGrammar("source.test-replaced", ["previous", "shared"]);
      const failed = makeGrammar(previous.scopeName, ["failed", "shared"]);
      previous.activate();
      assert.ok(grammarRegistry.getGrammars()[0] === previous, "initial registration");
      const primary = new Error("Replacement observer failed");
      const observer = grammarRegistry.onDidAddGrammar((grammar) => {
        if (grammar === failed) {
          assert.ok(grammarRegistry.getGrammars()[0] === failed, "observer sees the replacement");
          throw primary;
        }
      });

      assert.equal(activateFailure(failed), primary);
      assert.ok(grammarRegistry.getGrammars()[0] === previous, "rollback restored the original");
      assert.equal(grammarRegistry.grammarForId(previous.scopeName), previous);
      assert.equal(grammarRegistry.treeSitterGrammarForLanguageString("previous"), previous);
      assert.equal(grammarRegistry.treeSitterGrammarForLanguageString("shared"), previous);
      assert.equal(grammarRegistry.treeSitterGrammarForLanguageString("failed"), null);

      observer.dispose();
      previous.deactivate();
      failed.deactivate();
      assert.equal(grammarRegistry.grammarForId(previous.scopeName), undefined);
      assert.equal(grammarRegistry.treeSitterGrammarForLanguageString("shared"), null);
    });

    it("restores an overridden buffer to the previous grammar after a failed replacement", async () => {
      const previous = makeGrammar("source.test-buffer-replaced");
      const failed = makeGrammar(previous.scopeName);
      await previous.getLanguage();
      await failed.getLanguage();
      previous.activate();
      const buffer = createBuffer({ text: "const value = 1;" });
      grammarRegistry.assignGrammar(buffer, previous);
      const primary = new Error("Replacement observer failed");
      const observer = grammarRegistry.onDidAddGrammar((grammar) => {
        if (grammar === failed) {
          assert.equal(buffer.getLanguageMode().grammar, failed);
          throw primary;
        }
      });

      assert.equal(activateFailure(failed), primary);
      assert.equal(buffer.getLanguageMode().grammar, previous);
      assert.equal(grammarRegistry.getAssignedLanguageId(buffer), previous.scopeName);
      assert.equal(grammarRegistry.languageOverridesByBufferId.get(buffer.id), previous.scopeName);

      observer.dispose();
      buffer.destroy();
      previous.deactivate();
    });

    it("preserves a replacement installed by the failing observer", () => {
      const failed = makeGrammar("source.test-reentrant-replacement", ["failed", "shared"]);
      const replacement = makeGrammar(failed.scopeName, ["replacement", "shared"]);
      const primary = new Error("Outer registration observer failed");
      const observer = grammarRegistry.onDidAddGrammar((grammar) => {
        if (grammar === failed) {
          replacement.activate();
          throw primary;
        }
      });

      assert.equal(activateFailure(failed), primary);
      assert.equal(grammarRegistry.grammarForId(replacement.scopeName), replacement);
      assert.equal(grammarRegistry.treeSitterGrammarForLanguageString("shared"), replacement);
      assert.equal(grammarRegistry.treeSitterGrammarForLanguageString("failed"), null);
      assert.notEqual(replacement.subscriptions, null);
      failed.deactivate();
      assert.equal(grammarRegistry.grammarForId(replacement.scopeName), replacement);

      observer.dispose();
      replacement.deactivate();
      assert.equal(grammarRegistry.treeSitterGrammarForLanguageString("shared"), null);
    });

    it("preserves a new activation of the same grammar from the failing observer", () => {
      const grammar = makeGrammar("source.test-reentrant-generation", ["generation"]);
      const primary = new Error("Outer generation observer failed");
      let reentered = false;
      const observer = grammarRegistry.onDidAddGrammar(() => {
        if (reentered) return;
        reentered = true;
        grammar.deactivate();
        grammar.activate();
        throw primary;
      });

      assert.equal(activateFailure(grammar), primary);
      assert.equal(grammarRegistry.grammarForId(grammar.scopeName), grammar);
      assert.equal(grammarRegistry.treeSitterGrammarForLanguageString("generation"), grammar);
      assert.notEqual(grammar.registration, null);
      assert.notEqual(grammar.subscriptions, null);

      observer.dispose();
      grammar.deactivate();
      assert.equal(grammarRegistry.grammarForId(grammar.scopeName), undefined);
      assert.equal(grammarRegistry.treeSitterGrammarForLanguageString("generation"), null);
    });

    it("does not restore an activation retired by the failing observer", () => {
      const grammar = makeGrammar("source.test-retired-generation", ["retired"]);
      grammar.activate();
      const primary = new Error("Repeated activation observer failed");
      const observer = grammarRegistry.onDidAddGrammar(() => {
        grammar.deactivate();
        throw primary;
      });

      assert.equal(activateFailure(grammar), primary);
      assert.equal(grammarRegistry.grammarForId(grammar.scopeName), undefined);
      assert.equal(grammarRegistry.treeSitterGrammarForLanguageString("retired"), null);
      assert.equal(grammar.registration, null);
      assert.equal(grammar.subscriptions, null);

      observer.dispose();
      grammar.activate();
      assert.equal(grammarRegistry.grammarForId(grammar.scopeName), grammar);
      grammar.deactivate();
      assert.equal(grammarRegistry.treeSitterGrammarForLanguageString("retired"), null);
    });

    it("stops publishing after an injection callback replaces the registry generation", async () => {
      const scopeName = "source.test-injection-replacement";
      const point = { type: "identifier", language: () => null, content: (node) => node };
      const injection = grammarRegistry.addInjectionPoint(scopeName, point);
      const stale = makeGrammar(scopeName);
      const replacement = makeGrammar(scopeName);
      await replacement.getLanguage();
      let buffer;
      const observed = [];
      const added = grammarRegistry.onDidAddGrammar((grammar) => observed.push(grammar));
      const transferred = stale.onDidAddInjectionPoint(() => {
        grammarRegistry.clear();
        replacement.activate();
        buffer = createBuffer({ text: "const value = 1;" });
        grammarRegistry.assignGrammar(buffer, replacement);
      });

      stale.activate();

      assert.equal(grammarRegistry.grammarForId(scopeName), replacement);
      assert.equal(buffer.getLanguageMode().grammar, replacement);
      assert.deepEqual(observed, [replacement]);
      assert.equal(stale.registration, null);
      assert.equal(stale.subscriptions, null);
      assert.notEqual(replacement.subscriptions, null);

      transferred.dispose();
      added.dispose();
      injection.dispose();
      buffer.destroy();
      replacement.deactivate();
    });

    it("copies a transferred injection point only once across a failed registration and retry", () => {
      const scopeName = "source.test-injection-retry";
      const point = { type: "identifier", language: () => null, content: (node) => node };
      const injection = grammarRegistry.addInjectionPoint(scopeName, point);
      const grammar = makeGrammar(scopeName);
      const primary = new Error("Transferred grammar observer failed");
      const observer = grammarRegistry.onDidAddGrammar(() => {
        throw primary;
      });

      assert.equal(activateFailure(grammar), primary);
      assert.equal(grammar.injectionPointsByType.identifier, undefined);
      observer.dispose();
      grammar.activate();
      assert.deepEqual(grammar.injectionPointsByType.identifier, [point]);

      injection.dispose();
      assert.equal(grammar.injectionPointsByType.identifier, undefined);
      grammar.deactivate();
    });

    it("withdraws an early transfer before its provider is removed and activation retried", () => {
      const scopeName = "source.test-early-injection-failure";
      const point = { type: "identifier", language: () => null, content: (node) => node };
      const provider = grammarRegistry.addInjectionPoint(scopeName, point);
      const grammar = makeGrammar(scopeName);
      const primary = new Error("Early injection observer failed");
      const observer = grammar.onDidAddInjectionPoint(() => {
        throw primary;
      });

      assert.equal(activateFailure(grammar), primary);
      assert.equal(grammar.injectionPointsByType.identifier, undefined);
      provider.dispose();
      observer.dispose();
      grammar.activate();
      assert.equal(grammarRegistry.grammarForId(scopeName), grammar);
      assert.equal(grammar.injectionPointsByType.identifier, undefined);
      grammar.deactivate();
    });

    it("withdraws every owned transfer while preserving existing points and cleanup errors", () => {
      const scopeName = "source.test-injection-cleanup-failure";
      const existing = { type: "identifier", language: () => null, content: (node) => node };
      const first = { type: "identifier", language: () => null, content: (node) => node };
      const second = { type: "number", language: () => null, content: (node) => node };
      const firstProvider = grammarRegistry.addInjectionPoint(scopeName, first);
      const secondProvider = grammarRegistry.addInjectionPoint(scopeName, second);
      const grammar = makeGrammar(scopeName);
      grammar.addInjectionPoint(existing);
      const primary = new Error("Second transfer observer failed");
      const cleanup = new Error("Transfer removal observer failed");
      const added = grammar.onDidAddInjectionPoint((point) => {
        if (point === second) throw primary;
      });
      const removed = [];
      const removal = grammar.onDidRemoveInjectionPoint((point) => {
        removed.push(point);
        assert.deepEqual(grammar.injectionPointsByType.identifier, [existing]);
        assert.equal(grammar.injectionPointsByType.number, undefined);
        if (point === first) throw cleanup;
      });

      const failure = activateFailure(grammar);
      assert.deepEqual(failure.errors, [primary, cleanup]);
      assert.equal(failure.cause, primary);
      assert.deepEqual(removed, [first, second]);
      assert.deepEqual(grammar.injectionPointsByType.identifier, [existing]);
      assert.equal(grammar.injectionPointsByType.number, undefined);

      added.dispose();
      removal.dispose();
      firstProvider.dispose();
      secondProvider.dispose();
      grammar.activate();
      assert.deepEqual(grammar.injectionPointsByType.identifier, [existing]);
      assert.equal(grammar.injectionPointsByType.number, undefined);
      grammar.deactivate();
    });

    it("preserves a transferred point adopted by a reentrant activation", () => {
      const scopeName = "source.test-reentrant-injection-transfer";
      const point = { type: "identifier", language: () => null, content: (node) => node };
      const provider = grammarRegistry.addInjectionPoint(scopeName, point);
      const grammar = makeGrammar(scopeName);
      const primary = new Error("Outer transfer observer failed");
      let reentered = false;
      const observer = grammar.onDidAddInjectionPoint(() => {
        if (reentered) return;
        reentered = true;
        grammar.activate();
        throw primary;
      });

      assert.equal(activateFailure(grammar), primary);
      assert.equal(grammarRegistry.grammarForId(scopeName), grammar);
      assert.deepEqual(grammar.injectionPointsByType.identifier, [point]);
      assert.notEqual(grammar.registration, null);
      assert.notEqual(grammar.subscriptions, null);

      observer.dispose();
      provider.dispose();
      assert.equal(grammar.injectionPointsByType.identifier, undefined);
      grammar.deactivate();
    });

    it("does not restore retired maps after the observer clears the registry", () => {
      const failed = makeGrammar("source.test-registry-cleared", ["shared"]);
      const replacement = makeGrammar(failed.scopeName, ["shared"]);
      const primary = new Error("Retired registry observer failed");
      const observer = grammarRegistry.onDidAddGrammar((grammar) => {
        if (grammar === failed) {
          grammarRegistry.clear();
          replacement.activate();
          throw primary;
        }
      });

      assert.equal(activateFailure(failed), primary);
      assert.equal(grammarRegistry.grammarForId(replacement.scopeName), replacement);
      assert.equal(grammarRegistry.treeSitterGrammarForLanguageString("shared"), replacement);
      failed.deactivate();
      assert.equal(grammarRegistry.grammarForId(replacement.scopeName), replacement);

      observer.dispose();
      replacement.deactivate();
    });

    it("retains the registration failure when rollback notification also throws", () => {
      const grammar = makeGrammar("source.test-rollback-notification", ["rollback"]);
      const primary = new Error("Registration observer failed");
      const cleanup = new Error("Rollback observer failed");
      const added = grammarRegistry.onDidAddGrammar(() => {
        throw primary;
      });
      const removed = grammarRegistry.onDidRemoveGrammar(() => {
        throw cleanup;
      });

      const failure = activateFailure(grammar);
      assert.deepEqual(failure.errors, [primary, cleanup]);
      assert.equal(failure.cause, primary);
      assert.equal(grammarRegistry.grammarForId(grammar.scopeName), undefined);
      assert.equal(grammarRegistry.treeSitterGrammarForLanguageString("rollback"), null);
      assert.equal(grammar.subscriptions, null);
      assert.equal(grammar.registration, null);

      added.dispose();
      removed.dispose();
    });
  });

  describe(".addInjectionPoint(languageId, {type, language, content})", () => {
    const injectionPoint = {
      type: "some_node_type",
      language() {
        return "some_language_name";
      },
      content(node) {
        return node;
      },
    };

    let addCallbackFired;
    let updateCallbackFired;
    let addCallbackDisposable;
    let updateCallbackDisposable;

    beforeEach(() => {
      addCallbackFired = false;
      updateCallbackFired = false;
    });

    afterEach(() => {
      addCallbackDisposable?.dispose();
      updateCallbackDisposable?.dispose();
    });

    it("adds an injection point to the grammar with the given id", async () => {
      await lumine.packages.activatePackage("language-javascript");
      lumine.grammars.addInjectionPoint("source.js", injectionPoint);
      const grammar = lumine.grammars.grammarForId("source.js");
      assert.ok(grammar.injectionPointsByType["some_node_type"].includes(injectionPoint));
    });

    it("removes an injection point from an already loaded grammar when disposed", async () => {
      await lumine.packages.activatePackage("language-javascript");
      const registration = lumine.grammars.addInjectionPoint("source.js", injectionPoint);
      const grammar = lumine.grammars.grammarForId("source.js");

      registration.dispose();

      assert.equal(grammar.injectionPointsByType["some_node_type"], undefined);
    });

    it("fires the onDidUpdateGrammar callback", async () => {
      await lumine.packages.activatePackage("language-javascript");
      lumine.grammars.onDidUpdateGrammar((grammar) => {
        if (grammar.scopeName === "source.js") {
          updateCallbackFired = true;
        }
      });
      lumine.grammars.addInjectionPoint("source.js", injectionPoint);
      assert.equal(updateCallbackFired, true);
    });

    describe("when called before a grammar with the given id is loaded", () => {
      it("adds the injection point once the grammar is loaded", async () => {
        // Adding an injection point before a grammar loads should not trigger
        // onDidUpdateGrammar at any point.
        updateCallbackDisposable = lumine.grammars.onDidUpdateGrammar((grammar) => {
          if (!grammar.scopeName) {
            updateCallbackFired = true;
          }
        });

        // But onDidAddGrammar should be triggered when the grammar eventually
        // loads.
        addCallbackDisposable = lumine.grammars.onDidAddGrammar((grammar) => {
          if (grammar.scopeName === "source.js") addCallbackFired = true;
        });
        lumine.grammars.addInjectionPoint("source.js", injectionPoint);
        await lumine.packages.activatePackage("language-javascript");
        const grammar = lumine.grammars.grammarForId("source.js");
        assert.ok(grammar.injectionPointsByType["some_node_type"].includes(injectionPoint));
        assert.equal(updateCallbackFired, false);
        assert.equal(addCallbackFired, true);
      });

      it("does not add an injection point disposed before the grammar loads", async () => {
        const registration = lumine.grammars.addInjectionPoint("source.js", injectionPoint);
        registration.dispose();

        await lumine.packages.activatePackage("language-javascript");
        const grammar = lumine.grammars.grammarForId("source.js");

        assert.equal(grammar.injectionPointsByType["some_node_type"], undefined);
      });
    });
  });

  describe("serialization", () => {
    it("persists editors' grammar overrides", async () => {
      const buffer1 = createBuffer();
      const buffer2 = createBuffer();

      grammarRegistry.loadGrammarSync(require.resolve("language-c/grammars/c.json"));
      grammarRegistry.loadGrammarSync(require.resolve("language-html/grammars/html.json"));
      grammarRegistry.loadGrammarSync(
        require.resolve("language-javascript/grammars/javascript.json"),
      );

      grammarRegistry.maintainLanguageMode(buffer1);
      grammarRegistry.maintainLanguageMode(buffer2);
      grammarRegistry.assignLanguageMode(buffer1, "source.c");
      grammarRegistry.assignLanguageMode(buffer2, "source.js");

      const buffer1Copy = await TextBuffer.deserialize(buffer1.serialize());
      const buffer2Copy = await TextBuffer.deserialize(buffer2.serialize());

      const grammarRegistryCopy = new GrammarRegistry({ config: lumine.config });
      grammarRegistryCopy.deserialize(JSON.parse(JSON.stringify(grammarRegistry.serialize())));

      grammarRegistryCopy.loadGrammarSync(require.resolve("language-c/grammars/c.json"));
      grammarRegistryCopy.loadGrammarSync(require.resolve("language-html/grammars/html.json"));

      assert.equal(buffer1Copy.getLanguageMode().getLanguageId(), "text.plain.null-grammar");
      assert.equal(buffer2Copy.getLanguageMode().getLanguageId(), "text.plain.null-grammar");

      grammarRegistryCopy.maintainLanguageMode(buffer1Copy);
      grammarRegistryCopy.maintainLanguageMode(buffer2Copy);
      assert.equal(buffer1Copy.getLanguageMode().getLanguageId(), "source.c");
      assert.equal(buffer2Copy.getLanguageMode().getLanguageId(), "text.plain.null-grammar");

      grammarRegistryCopy.loadGrammarSync(
        require.resolve("language-javascript/grammars/javascript.json"),
      );
      assert.equal(buffer1Copy.getLanguageMode().getLanguageId(), "source.c");
      assert.equal(buffer2Copy.getLanguageMode().getLanguageId(), "source.js");
    });

    it("persists the explicit None override", () => {
      const buffer = createBuffer();
      assert.equal(grammarRegistry.assignLanguageMode(buffer, "text.plain.null-grammar"), true);

      assert.equal(
        grammarRegistry.serialize().languageOverridesByBufferId[buffer.id],
        "text.plain.null-grammar",
      );

      const copy = new GrammarRegistry({ config: lumine.config });
      copy.deserialize({
        languageOverridesByBufferId: {
          [buffer.id]: "text.plain.null-grammar",
        },
      });
      assert.equal(copy.getAssignedLanguageId(buffer), "text.plain.null-grammar");
    });
  });

  describe("when working with grammars", () => {
    beforeEach(async () => {
      await lumine.packages.activatePackage("language-javascript");
    });

    it("returns only registered Tree-sitter grammars", () => {
      const grammars = lumine.grammars.getGrammars();
      assert.equal(
        grammars.some((grammar) => grammar.scopeName === "source.js"),
        true,
      );
      assert.ok(!grammars.includes(lumine.grammars.nullGrammar));
      assert.equal(
        grammars.every((grammar) => grammar instanceof TreeSitterGrammar),
        true,
      );
    });

    it("executes the foreach callback for every registered grammar", () => {
      const grammarCount = lumine.grammars.getGrammars().length;
      let i = 0;
      lumine.grammars.forEachGrammar(() => i++);
      assert.equal(i, grammarCount);
    });
  });
});

function retainedBufferCount(grammarRegistry) {
  return grammarRegistry.grammarScoresByBuffer.size;
}

function subscriptionCount(grammarRegistry) {
  return grammarRegistry.subscriptions.disposables.size;
}
