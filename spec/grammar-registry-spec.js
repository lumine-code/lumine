const dedent = require("dedent");
const path = require("path");
const fs = require("@lumine-code/fs-plus");
const temp = require("@lumine-code/fs-temp").track();
const CSON = require("@lumine-code/season");
const TextBuffer = require("../src/text-buffer");
const GrammarRegistry = require("../src/grammar-registry");
const TreeSitterGrammar = require("../src/tree-sitter-grammar");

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
    expect(subscriptionCount(grammarRegistry)).toBe(0);
  });

  describe("window unload maintenance", () => {
    it("releases grammar registrations without replacing or rebuilding existing language modes", async () => {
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
      const rebuild = spyOn(mode, "repopulateInjections").and.callThrough();
      const replace = spyOn(buffer, "setLanguageMode").and.callThrough();
      const removed = jasmine.createSpy("removed grammar");
      const added = jasmine.createSpy("added grammar");
      grammarRegistry.onDidRemoveGrammar(removed);
      grammarRegistry.onDidAddGrammar(added);

      grammarRegistry.beginWindowUnload();
      grammarRegistry.removeGrammar(other);
      grammarRegistry.removeGrammar(grammar);
      expect(grammarRegistry.grammarForId(other.scopeName)).toBeUndefined();
      expect(grammarRegistry.grammarForId(grammar.scopeName)).toBeUndefined();
      for (const name of grammar.injectionNames)
        expect(grammarRegistry.treeSitterGrammarForLanguageString(name)).toBeNull();
      const replacement = grammarRegistry.loadGrammarSync(grammarPath);

      expect(grammarRegistry.grammarForId(grammar.scopeName)).toBe(replacement);
      expect(removed.calls.allArgs()).toEqual([[other], [grammar]]);
      expect(added).toHaveBeenCalledOnceWith(replacement);
      expect(buffer.getLanguageMode()).toBe(mode);
      expect(replace).not.toHaveBeenCalled();
      expect(rebuild).not.toHaveBeenCalled();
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

      expect(buffer.getLanguageMode().grammar).toBe(grammar);
      grammarRegistry.removeGrammar(grammar);
      expect(buffer.getLanguageMode().grammar).toBe(grammarRegistry.nullGrammar);
    });
  });

  describe(".readGrammar(grammarPath, callback)", () => {
    let finishRead;

    beforeEach(() => {
      spyOn(CSON, "readFile").and.callFake((_grammarPath, callback) => {
        finishRead = callback;
      });
    });

    it("does not invoke a throwing consumer callback a second time", () => {
      const grammarPath = require.resolve("./fixtures/grammars/plain-text.json");
      const params = CSON.readFileSync(grammarPath);
      const consumerError = new Error("Consumer callback failed");
      const callback = jasmine.createSpy("callback").and.callFake(() => {
        throw consumerError;
      });

      grammarRegistry.readGrammar(grammarPath, callback);
      expect(callback).not.toHaveBeenCalled();

      expect(() => finishRead(null, params)).toThrow(consumerError);
      expect(callback.calls.count()).toBe(1);
      const args = callback.calls.mostRecent().args;
      expect(args.length).toBe(2);
      expect(args[0]).toBeNull();
      expect(args[1] instanceof TreeSitterGrammar).toBe(true);
    });

    it("delivers grammar creation errors once through the callback", () => {
      const callback = jasmine.createSpy("callback");

      grammarRegistry.readGrammar("legacy.json", callback);
      expect(callback).not.toHaveBeenCalled();

      expect(() => finishRead(null, {})).not.toThrow();
      expect(callback.calls.count()).toBe(1);
      expect(callback.calls.mostRecent().args.length).toBe(1);
      expect(callback.calls.mostRecent().args[0].message).toMatch(
        /must declare type 'tree-sitter'/,
      );
    });
  });

  describe(".assignLanguageMode(buffer, languageId)", () => {
    it("assigns to the buffer a language mode with the given language id", async () => {
      grammarRegistry.loadGrammarSync(
        require.resolve("language-javascript/grammars/javascript.json"),
      );
      grammarRegistry.loadGrammarSync(require.resolve("language-css/grammars/css.json"));

      const buffer = createBuffer();
      expect(grammarRegistry.assignLanguageMode(buffer, "source.js")).toBe(true);
      expect(buffer.getLanguageMode().getLanguageId()).toBe("source.js");
      expect(grammarRegistry.getAssignedLanguageId(buffer)).toBe("source.js");

      // Returns true if we found the grammar, even if it didn't change
      expect(grammarRegistry.assignLanguageMode(buffer, "source.js")).toBe(true);

      // Language names are not case-sensitive
      expect(grammarRegistry.assignLanguageMode(buffer, "source.css")).toBe(true);
      expect(buffer.getLanguageMode().getLanguageId()).toBe("source.css");

      // Returns false if no language is found
      expect(grammarRegistry.assignLanguageMode(buffer, "blub")).toBe(false);
      expect(buffer.getLanguageMode().getLanguageId()).toBe("source.css");
    });

    it("stops retaining a buffer once it is destroyed", () => {
      grammarRegistry.loadGrammarSync(require.resolve("language-css/grammars/css.json"));

      // `applySyntaxHighlighting` assigns a language mode to a throwaway
      // editor for every fenced code block it renders. Retaining those for the
      // lifetime of the window leaked one buffer per rendered block.
      const buffer = createBuffer();
      grammarRegistry.assignLanguageMode(buffer, "source.css");
      expect(grammarRegistry.grammarScoresByBuffer.has(buffer)).toBe(true);
      expect(grammarRegistry.languageOverridesByBufferId.has(buffer.id)).toBe(true);

      buffer.destroy();
      expect(grammarRegistry.grammarScoresByBuffer.has(buffer)).toBe(false);
      expect(grammarRegistry.languageOverridesByBufferId.has(buffer.id)).toBe(false);
    });

    it("stops retaining a buffer assigned a grammar directly", () => {
      const grammar = grammarRegistry.loadGrammarSync(
        require.resolve("language-css/grammars/css.json"),
      );

      const buffer = createBuffer();
      grammarRegistry.assignGrammar(buffer, grammar);
      expect(grammarRegistry.grammarScoresByBuffer.has(buffer)).toBe(true);

      buffer.destroy();
      expect(grammarRegistry.grammarScoresByBuffer.has(buffer)).toBe(false);
      expect(grammarRegistry.languageOverridesByBufferId.has(buffer.id)).toBe(false);
    });

    it("registers only one release for a maintained buffer", () => {
      grammarRegistry.loadGrammarSync(require.resolve("language-css/grammars/css.json"));

      const buffer = createBuffer();
      grammarRegistry.assignLanguageMode(buffer, "source.css");
      const before = grammarRegistry.subscriptions.disposables.size;
      // maintainLanguageMode installs its own destroy handler and calls
      // assignLanguageMode on the way, so only its own pair should be added.
      const disposable = grammarRegistry.maintainLanguageMode(buffer);
      expect(grammarRegistry.subscriptions.disposables.size).toBe(before + 2);

      // Once it stops maintaining, a later assignment may claim the buffer again.
      disposable.dispose();
      grammarRegistry.assignLanguageMode(buffer, "source.css");
      buffer.destroy();
      expect(grammarRegistry.grammarScoresByBuffer.has(buffer)).toBe(false);
      expect(grammarRegistry.languageOverridesByBufferId.has(buffer.id)).toBe(false);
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
      expect(grammarRegistry.subscriptions.disposables.size).toBe(before + 1);
    });

    describe("when no languageId is passed", () => {
      it("removes the override and restores automatic plain-text selection", () => {
        grammarRegistry.loadGrammarSync(require.resolve("language-css/grammars/css.json"));
        grammarRegistry.loadGrammarSync(require.resolve("./fixtures/grammars/plain-text.json"));

        const buffer = createBuffer();
        expect(grammarRegistry.assignLanguageMode(buffer, "source.css")).toBe(true);
        expect(buffer.getLanguageMode().getLanguageId()).toBe("source.css");

        expect(grammarRegistry.assignLanguageMode(buffer, null)).toBe(true);
        expect(buffer.getLanguageMode().getLanguageId()).toBe("text.plain");
        expect(grammarRegistry.getAssignedLanguageId(buffer)).toBeUndefined();
      });
    });
  });

  describe(".assignGrammar(buffer, grammar)", () => {
    it("assigns a Tree-sitter grammar directly", () => {
      const grammar = grammarRegistry.loadGrammarSync(
        require.resolve("language-javascript/grammars/javascript.json"),
      );

      const buffer = createBuffer();
      expect(grammarRegistry.assignGrammar(buffer, grammar)).toBe(true);
      expect(buffer.getLanguageMode().getGrammar()).toBe(grammar);
    });
  });

  describe(".grammarForId(languageId)", () => {
    it("returns a Tree-sitter grammar by scope name", () => {
      const loadedGrammar = grammarRegistry.loadGrammarSync(
        require.resolve("language-javascript/grammars/javascript.json"),
      );

      const grammar = grammarRegistry.grammarForId("source.js");
      expect(grammar).toBe(loadedGrammar);
      expect(grammar instanceof TreeSitterGrammar).toBe(true);
      expect(grammar.scopeName).toBe("source.js");

      grammarRegistry.removeGrammar(grammar);
      expect(grammarRegistry.grammarForId("source.js")).toBeUndefined();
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

      expect(grammarRegistry.grammarForId("source.js")).toBe(undefined);
    });
  });

  describe("Tree-sitter-only registration", () => {
    it("rejects descriptors that do not declare the Tree-sitter type", () => {
      expect(() =>
        grammarRegistry.createGrammar("legacy.json", {
          name: "Legacy",
          scopeName: "source.legacy",
        }),
      ).toThrowError(/must declare type 'tree-sitter'/);
      expect(() =>
        grammarRegistry.createGrammar("legacy.json", {
          name: "Legacy",
          scopeName: "source.legacy",
          type: "textmate",
        }),
      ).toThrowError(/must declare type 'tree-sitter'/);
    });

    it("rejects grammar objects not created by the Tree-sitter loader", () => {
      expect(() =>
        grammarRegistry.addGrammar({
          name: "Legacy",
          scopeName: "source.legacy",
        }),
      ).toThrowError(TypeError, /Only Tree-sitter grammars/);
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
      expect(grammarRegistry.assignLanguageMode(buffer, "source.css")).toBe(true);
      expect(buffer.getLanguageMode().getLanguageId()).toBe("source.css");

      grammarRegistry.autoAssignLanguageMode(buffer);
      expect(buffer.getLanguageMode().getLanguageId()).toBe("source.js");
    });
  });

  describe(".maintainLanguageMode(buffer)", () => {
    it("assigns a grammar to the buffer based on its path", async () => {
      const buffer = createBuffer();

      grammarRegistry.loadGrammarSync(
        require.resolve("language-javascript/grammars/javascript.json"),
      );
      grammarRegistry.loadGrammarSync(require.resolve("language-c/grammars/c.json"));

      buffer.setPath("test.js");
      grammarRegistry.maintainLanguageMode(buffer);
      expect(buffer.getLanguageMode().getLanguageId()).toBe("source.js");

      buffer.setPath("test.c");
      expect(buffer.getLanguageMode().getLanguageId()).toBe("source.c");
    });

    it("updates the buffer when a matching Tree-sitter grammar is added or replaced", () => {
      const buffer = createBuffer();
      buffer.setPath("test.js");
      grammarRegistry.maintainLanguageMode(buffer);
      expect(buffer.getLanguageMode().getLanguageId()).toBe("text.plain.null-grammar");

      const firstGrammar = grammarRegistry.loadGrammarSync(
        require.resolve("language-javascript/grammars/javascript.json"),
      );
      expect(buffer.getLanguageMode().grammar).toBe(firstGrammar);

      const replacementGrammar = grammarRegistry.loadGrammarSync(
        require.resolve("language-javascript/grammars/javascript.json"),
      );
      expect(buffer.getLanguageMode().grammar).toBe(replacementGrammar);
    });

    it("uses plain text for an unmatched buffer when that grammar becomes available", () => {
      const buffer = createBuffer();
      grammarRegistry.maintainLanguageMode(buffer);
      expect(buffer.getLanguageMode().getLanguageId()).toBe("text.plain.null-grammar");

      const plainText = grammarRegistry.loadGrammarSync(
        require.resolve("./fixtures/grammars/plain-text.json"),
      );
      expect(buffer.getLanguageMode().grammar).toBe(plainText);

      grammarRegistry.removeGrammar(plainText);
      expect(buffer.getLanguageMode().getLanguageId()).toBe("text.plain.null-grammar");
    });

    it("upgrades an automatically assigned null fallback when plain text is added", () => {
      const buffer = createBuffer();
      grammarRegistry.assignLanguageMode(buffer, null);
      expect(buffer.getLanguageMode().getLanguageId()).toBe("text.plain.null-grammar");

      const plainText = grammarRegistry.loadGrammarSync(
        require.resolve("./fixtures/grammars/plain-text.json"),
      );
      expect(buffer.getLanguageMode().grammar).toBe(plainText);
      expect(grammarRegistry.getAssignedLanguageId(buffer)).toBeUndefined();
    });

    it("keeps the null grammar available for an explicit emergency assignment", () => {
      const buffer = createBuffer();
      grammarRegistry.assignLanguageMode(buffer, "text.plain.null-grammar");
      grammarRegistry.loadGrammarSync(require.resolve("./fixtures/grammars/plain-text.json"));
      expect(buffer.getLanguageMode().getLanguageId()).toBe("text.plain.null-grammar");
    });

    it("uses plain text while a restored override is unavailable and restores it when added", () => {
      const buffer = createBuffer();
      grammarRegistry.deserialize({
        languageOverridesByBufferId: { [buffer.id]: "source.css" },
      });

      grammarRegistry.maintainLanguageMode(buffer);
      expect(buffer.getLanguageMode().getLanguageId()).toBe("text.plain.null-grammar");

      const plainText = grammarRegistry.loadGrammarSync(
        require.resolve("./fixtures/grammars/plain-text.json"),
      );
      expect(buffer.getLanguageMode().grammar).toBe(plainText);
      expect(grammarRegistry.getAssignedLanguageId(buffer)).toBe("source.css");

      const css = grammarRegistry.loadGrammarSync(
        require.resolve("language-css/grammars/css.json"),
      );
      expect(buffer.getLanguageMode().grammar).toBe(css);
    });

    it("can be overridden by calling .assignLanguageMode", () => {
      const buffer = createBuffer();

      buffer.setPath("test.js");
      grammarRegistry.maintainLanguageMode(buffer);

      grammarRegistry.loadGrammarSync(require.resolve("language-css/grammars/css.json"));
      expect(grammarRegistry.assignLanguageMode(buffer, "source.css")).toBe(true);
      expect(buffer.getLanguageMode().getLanguageId()).toBe("source.css");

      grammarRegistry.loadGrammarSync(
        require.resolve("language-javascript/grammars/javascript.json"),
      );
      expect(buffer.getLanguageMode().getLanguageId()).toBe("source.css");
    });

    it("returns a disposable that can be used to stop the registry from updating the buffer", async () => {
      const buffer = createBuffer();
      grammarRegistry.loadGrammarSync(
        require.resolve("language-javascript/grammars/javascript.json"),
      );

      const previousSubscriptionCount = buffer.emitter.getTotalListenerCount();
      const disposable = grammarRegistry.maintainLanguageMode(buffer);
      expect(buffer.emitter.getTotalListenerCount()).toBeGreaterThan(previousSubscriptionCount);
      expect(retainedBufferCount(grammarRegistry)).toBe(1);

      buffer.setPath("test.js");
      expect(buffer.getLanguageMode().getLanguageId()).toBe("source.js");

      buffer.setPath("test.txt");
      expect(buffer.getLanguageMode().getLanguageId()).toBe("text.plain.null-grammar");

      disposable.dispose();
      expect(buffer.emitter.getTotalListenerCount()).toBe(previousSubscriptionCount);
      expect(retainedBufferCount(grammarRegistry)).toBe(0);

      buffer.setPath("test.js");
      expect(buffer.getLanguageMode().getLanguageId()).toBe("text.plain.null-grammar");
      expect(retainedBufferCount(grammarRegistry)).toBe(0);
    });

    it("doesn't do anything when called a second time with the same buffer", async () => {
      const buffer = createBuffer();
      grammarRegistry.loadGrammarSync(
        require.resolve("language-javascript/grammars/javascript.json"),
      );
      const disposable1 = grammarRegistry.maintainLanguageMode(buffer);
      const registrySubscriptionCount = subscriptionCount(grammarRegistry);
      const bufferListenerCount = buffer.emitter.getTotalListenerCount();
      const disposable2 = grammarRegistry.maintainLanguageMode(buffer);
      expect(subscriptionCount(grammarRegistry)).toBe(registrySubscriptionCount);
      expect(buffer.emitter.getTotalListenerCount()).toBe(bufferListenerCount);

      buffer.setPath("test.js");
      expect(buffer.getLanguageMode().getLanguageId()).toBe("source.js");

      disposable2.dispose();
      expect(subscriptionCount(grammarRegistry)).toBe(registrySubscriptionCount);
      buffer.setPath("test.txt");
      expect(buffer.getLanguageMode().getLanguageId()).toBe("text.plain.null-grammar");

      disposable1.dispose();
      expect(subscriptionCount(grammarRegistry)).toBe(0);
      buffer.setPath("test.js");
      expect(buffer.getLanguageMode().getLanguageId()).toBe("text.plain.null-grammar");
    });

    it("does not retain the buffer after the buffer is destroyed", () => {
      const buffer = createBuffer();
      grammarRegistry.loadGrammarSync(
        require.resolve("language-javascript/grammars/javascript.json"),
      );

      const disposable = grammarRegistry.maintainLanguageMode(buffer);
      expect(retainedBufferCount(grammarRegistry)).toBe(1);
      expect(subscriptionCount(grammarRegistry)).toBe(2);

      buffer.destroy();
      expect(retainedBufferCount(grammarRegistry)).toBe(0);
      expect(subscriptionCount(grammarRegistry)).toBe(0);
      expect(buffer.emitter.getTotalListenerCount()).toBe(0);

      disposable.dispose();
      expect(retainedBufferCount(grammarRegistry)).toBe(0);
      expect(subscriptionCount(grammarRegistry)).toBe(0);
    });

    it("does not retain the buffer when the grammar registry is destroyed", () => {
      const buffer = createBuffer();
      grammarRegistry.loadGrammarSync(
        require.resolve("language-javascript/grammars/javascript.json"),
      );

      grammarRegistry.maintainLanguageMode(buffer);
      expect(retainedBufferCount(grammarRegistry)).toBe(1);
      expect(subscriptionCount(grammarRegistry)).toBe(2);

      grammarRegistry.clear();

      expect(retainedBufferCount(grammarRegistry)).toBe(0);
      expect(subscriptionCount(grammarRegistry)).toBe(0);
      expect(buffer.emitter.getTotalListenerCount()).toBe(0);
    });
  });

  describe(".selectGrammar(filePath)", () => {
    it("always returns a grammar", () => {
      const registry = new GrammarRegistry({ config: lumine.config });
      expect(registry.selectGrammar().scopeName).toBe("text.plain.null-grammar");
      expect(new GrammarRegistry().selectGrammar().scopeName).toBe("text.plain.null-grammar");
    });

    it("selects the text.plain grammar over the null grammar once it is available", () => {
      grammarRegistry.loadGrammarSync(require.resolve("./fixtures/grammars/plain-text.json"));
      expect(grammarRegistry.selectGrammar("test.txt").scopeName).toBe("text.plain");
      expect(grammarRegistry.selectGrammar("notes.unknown").scopeName).toBe("text.plain");
      expect(grammarRegistry.selectGrammar().scopeName).toBe("text.plain");

      grammarRegistry.loadGrammarSync(
        require.resolve("language-javascript/grammars/javascript.json"),
      );
      expect(grammarRegistry.selectGrammar("test.js").scopeName).toBe("source.js");
    });

    it("selects a grammar based on the file path case insensitively", async () => {
      await lumine.packages.activatePackage("language-python");
      expect(lumine.grammars.selectGrammar("/tmp/source.py").scopeName).toBe("source.python");
      expect(lumine.grammars.selectGrammar("/tmp/source.PY").scopeName).toBe("source.python");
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
        expect(lumine.grammars.selectGrammar("something\\.git\\config").scopeName).toBe(
          "source.git-config",
        );
      });
    });

    it("can use the filePath to load the correct grammar based on the grammar's filetype", async () => {
      await lumine.packages.activatePackage("language-git");
      await lumine.packages.activatePackage("language-javascript");
      await lumine.packages.activatePackage("language-python");

      expect(lumine.grammars.selectGrammar("file.js").name).toBe("JavaScript"); // based on extension (.js)
      expect(lumine.grammars.selectGrammar(path.join(temp.dir, ".git", "config")).name).toBe(
        "Git Config",
      ); // based on end of the path (.git/config)
      expect(lumine.grammars.selectGrammar("Snakefile").name).toBe("None");
      expect(lumine.grammars.selectGrammar("curb").name).toBe("None");
      expect(lumine.grammars.selectGrammar("/hu.git/config").name).toBe("None");
    });

    it("uses the filePath's shebang line if the grammar cannot be determined by the extension or basename", async () => {
      await lumine.packages.activatePackage("language-javascript");
      await lumine.packages.activatePackage("language-python");

      const filePath = require.resolve("./fixtures/shebang");
      expect(lumine.grammars.selectGrammar(filePath).name).toBe("Python");
    });

    it("uses the number of newlines in the first line regex to determine the number of lines to test against", () => {
      // Fixtures rather than a real language: the property under test is a
      // `firstLineRegex` that spans a line break, which almost no grammar has,
      // so borrowing one meant the test's precondition lived in someone else's
      // repository and was invisible here.
      lumine.grammars.loadGrammarSync(require.resolve("./fixtures/grammars/one-line-prefix.json"));
      lumine.grammars.loadGrammarSync(require.resolve("./fixtures/grammars/two-line-prefix.json"));

      // A single-line pattern is matched against the first line alone, so
      // anything after it is irrelevant.
      expect(lumine.grammars.selectGrammar("unknown.ext", "ONE-LINE-SENTINEL\nnoise").name).toBe(
        "One Line Prefix",
      );

      // A pattern containing a newline needs that many lines before it can
      // match — one line is not enough.
      expect(lumine.grammars.selectGrammar("unknown.ext", "TWO-LINE-SENTINEL").name).toBe("None");
      expect(
        lumine.grammars.selectGrammar("unknown.ext", "TWO-LINE-SENTINEL\nSECOND-LINE").name,
      ).toBe("Two Line Prefix");
    });

    it("scores a grammar with a content regex when there are no contents to match", () => {
      // This needs no contents and a path that is not a file on disk, or the
      // fallback read hides the case under test.
      lumine.grammars.loadGrammarSync(require.resolve("./fixtures/grammars/content-regex.json"));

      expect(() =>
        lumine.grammars.selectGrammar("/no/such/file.content-regex-sentinel"),
      ).not.toThrow();
      expect(lumine.grammars.selectGrammar("/no/such/file.content-regex-sentinel").name).toBe(
        "Content Regex",
      );

      // Matching contents still win it the bonus.
      expect(
        lumine.grammars.getGrammarScore(
          lumine.grammars.grammarForScopeName("source.content-regex"),
          "/no/such/file.content-regex-sentinel",
          "CONTENT-REGEX-SENTINEL",
        ),
      ).toBeGreaterThan(
        lumine.grammars.getGrammarScore(
          lumine.grammars.grammarForScopeName("source.content-regex"),
          "/no/such/file.content-regex-sentinel",
          undefined,
        ),
      );
    });

    it("doesn't read the file when the file contents are specified", async () => {
      await lumine.packages.activatePackage("language-python");

      const filePath = require.resolve("./fixtures/shebang");
      const filePathContents = fs.readFileSync(filePath, "utf8");
      spyOn(fs, "readFileSync").and.callThrough();
      expect(lumine.grammars.selectGrammar(filePath, filePathContents).name).toBe("Python");
      expect(fs.readFileSync).not.toHaveBeenCalled();
    });

    it("reads omitted contents only once for all candidate grammars", () => {
      grammarRegistry.loadGrammarSync(require.resolve("language-c/grammars/c.json"));
      grammarRegistry.loadGrammarSync(require.resolve("language-c/grammars/cpp.json"));
      grammarRegistry.loadGrammarSync(require.resolve("language-python/grammars/python.json"));
      const filePath = require.resolve("./fixtures/shebang");
      const read = spyOn(fs, "readFileSync").and.callThrough();
      const stat = spyOn(fs, "isFileSync").and.callThrough();

      expect(grammarRegistry.selectGrammar(filePath).scopeName).toBe("source.python");
      expect(read.calls.count()).toBe(1);
      expect(stat.calls.count()).toBe(1);
    });

    it("keeps explicitly empty contents without reading the file", () => {
      const grammar = grammarRegistry.loadGrammarSync(
        require.resolve("./fixtures/grammars/content-regex.json"),
      );
      grammar.contentRegex = /^$/;
      const read = spyOn(fs, "readFileSync").and.callThrough();
      const stat = spyOn(fs, "isFileSync").and.callThrough();
      const existingPath = require.resolve("./fixtures/shebang");

      expect(grammarRegistry.selectGrammar(existingPath, "").scopeName).toBe(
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
      expect(emptyScore).toBeGreaterThan(missingScore);
      expect(read).not.toHaveBeenCalled();
      expect(stat.calls.count()).toBe(1);
    });

    it("preserves standalone grammar scoring with omitted disk contents", () => {
      const grammar = grammarRegistry.loadGrammarSync(
        require.resolve("language-python/grammars/python.json"),
      );
      const filePath = require.resolve("./fixtures/shebang");
      const contents = fs.readFileSync(filePath, "utf8");
      const score = grammarRegistry.getGrammarScore(grammar, filePath, contents);
      const read = spyOn(fs, "readFileSync").and.callThrough();

      expect(grammarRegistry.getGrammarScore(grammar, filePath)).toBe(score);
      expect(read.calls.count()).toBe(1);
    });

    it("falls back to path scoring if the file disappears between stat and read", () => {
      grammarRegistry.loadGrammarSync(require.resolve("language-python/grammars/python.json"));
      spyOn(fs, "isFileSync").and.returnValue(true);
      spyOn(fs, "readFileSync").and.callFake(() => {
        throw Object.assign(new Error("File was removed"), { code: "ENOENT" });
      });

      expect(grammarRegistry.selectGrammar("removed.py").scopeName).toBe("source.python");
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
        expect(grammarRegistry.selectGrammar("more.test", "")).toBe(grammar1);

        const grammar2 = new TreeSitterGrammar(grammarRegistry, grammarPath, {
          ...params,
          name: "test2",
          scopeName: "source2",
          fileTypes: ["test", "more.test"],
          injectionNames: [],
        });
        grammarRegistry.addGrammar(grammar2);
        expect(grammarRegistry.selectGrammar("more.test", "")).toBe(grammar2);
      });
    });

    it("favors non-bundled packages when breaking scoring ties", async () => {
      await lumine.packages.activatePackage("language-python");
      await lumine.packages.activatePackage(
        path.join(__dirname, "fixtures", "packages", "package-with-py-filetype"),
      );

      lumine.grammars.grammarForScopeName("source.python").bundledPackage = true;
      lumine.grammars.grammarForScopeName("test.py").bundledPackage = false;

      expect(lumine.grammars.selectGrammar("test.py", "#!/usr/bin/env python").scopeName).toBe(
        "source.python",
      );
      expect(lumine.grammars.selectGrammar("test.py", "#!/usr/bin/env testpython").scopeName).toBe(
        "test.py",
      );
      expect(lumine.grammars.selectGrammar("test.py").scopeName).toBe("test.py");
    });

    describe("when there is no file path", () => {
      it("does not throw an exception (regression)", () => {
        expect(() => lumine.grammars.selectGrammar(null, "#!/usr/bin/ruby")).not.toThrow();
        expect(() => lumine.grammars.selectGrammar(null, "")).not.toThrow();
        expect(() => lumine.grammars.selectGrammar(null, null)).not.toThrow();
      });
    });

    describe("when the user has custom grammar file types", () => {
      it("considers the custom file types as well as those defined in the grammar", async () => {
        await lumine.packages.activatePackage("language-python");
        lumine.config.set("core.customFileTypes", {
          "source.python": ["Cheffile"],
        });
        expect(
          lumine.grammars.selectGrammar("build/Cheffile", 'cookbook "postgres"').scopeName,
        ).toBe("source.python");
      });

      it("favors user-defined file types over built-in ones of equal length", async () => {
        await lumine.packages.activatePackage("language-python");
        await lumine.packages.activatePackage("language-shellscript");

        lumine.config.set("core.customFileTypes", {
          "source.shell": ["Snakefile"],
          "source.python": ["zsh-theme"],
        });
        expect(lumine.grammars.selectGrammar("Snakefile", "").scopeName).toBe("source.shell");
        expect(lumine.grammars.selectGrammar("zsh-theme", "").scopeName).toBe("source.python");
      });

      it("favors user-defined file types over grammars with matching first-line-regexps", async () => {
        await lumine.packages.activatePackage("language-python");
        await lumine.packages.activatePackage("language-javascript");

        lumine.config.set("core.customFileTypes", {
          "source.python": ["bootstrap"],
        });
        expect(lumine.grammars.selectGrammar("bootstrap", "#!/usr/bin/env node").scopeName).toBe(
          "source.python",
        );
      });

      it("allows a custom file type to select None over the plain-text fallback", () => {
        grammarRegistry.loadGrammarSync(require.resolve("./fixtures/grammars/plain-text.json"));
        lumine.config.set("core.customFileTypes", {
          "text.plain.null-grammar": ["emergency"],
        });

        expect(grammarRegistry.selectGrammar("example.emergency").scopeName).toBe(
          "text.plain.null-grammar",
        );
      });
    });

    it("favors a grammar with a matching file type over one with m matching first line pattern", async () => {
      await lumine.packages.activatePackage("language-python");
      await lumine.packages.activatePackage("language-javascript");
      expect(lumine.grammars.selectGrammar("foo.py", "#!/usr/bin/env node").scopeName).toBe(
        "source.python",
      );
    });

    it("keeps the null grammar when no Tree-sitter grammar matches", () => {
      grammarRegistry.loadGrammarSync(
        require.resolve("language-javascript/grammars/javascript.json"),
      );

      expect(grammarRegistry.selectGrammar("test", "").name).toBe("None");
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
        expect(grammar.name).toBe("C");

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
        expect(grammar.name).toBe("C++");

        // The word `class` only indicates C++ in `.h` files, not in all files.
        grammar = grammarRegistry.selectGrammar(
          "test.py",
          dedent`
          class Noun:
            def verb(self):
              return True
        `,
        );
        expect(grammar.name).toBe("Python");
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
        expect(grammar.name).toBe("C++");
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

        expect(grammar.name).toBe("None");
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
        expect(grammar.name).toBe("Shell Script");
        expect(grammar instanceof TreeSitterGrammar).toBeTruthy();

        grammar = grammarRegistry.selectGrammar(
          "test.h",
          dedent`
          # vim: set ft=bash

          echo "hi"
        `,
        );
        expect(grammar.name).toBe("Shell Script");
        expect(grammar instanceof TreeSitterGrammar).toBeTruthy();
      });
    });
  });

  describe(".selectGrammarAsync(filePath, options)", () => {
    it("reads once asynchronously and uses the same scorer without synchronous filesystem calls", async () => {
      grammarRegistry.loadGrammarSync(require.resolve("language-c/grammars/c.json"));
      grammarRegistry.loadGrammarSync(require.resolve("language-c/grammars/cpp.json"));
      grammarRegistry.loadGrammarSync(require.resolve("language-python/grammars/python.json"));
      const filePath = require.resolve("./fixtures/shebang");
      const read = spyOn(fs.promises, "readFile").and.callThrough();
      const syncRead = spyOn(fs, "readFileSync").and.callThrough();
      const syncStat = spyOn(fs, "isFileSync").and.callThrough();

      expect((await grammarRegistry.selectGrammarAsync(filePath)).scopeName).toBe("source.python");
      expect(read.calls.allArgs().filter(([readPath]) => readPath === filePath).length).toBe(1);
      expect(syncRead).not.toHaveBeenCalled();
      expect(syncStat).not.toHaveBeenCalled();
    });

    it("matches multiline prefixes, whole-document content, custom types and installed preference", async () => {
      grammarRegistry.loadGrammarSync(require.resolve("./fixtures/grammars/plain-text.json"));
      grammarRegistry.loadGrammarSync(require.resolve("./fixtures/grammars/two-line-prefix.json"));
      const contentGrammar = grammarRegistry.loadGrammarSync(
        require.resolve("./fixtures/grammars/content-regex.json"),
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
      const read = spyOn(fs.promises, "readFile");
      const cases = [
        ["prefix.unknown", "TWO-LINE-SENTINEL\nSECOND-LINE\nignored"],
        ["content.content-regex-sentinel", "first line\nCONTENT-REGEX-SENTINEL"],
        ["content.custom-sentinel", "no matching content"],
        ["content.content-regex-sentinel", "no matching content"],
        ["unmatched.unknown", ""],
      ];
      for (const [filePath, contents] of cases) {
        read.and.returnValue(Promise.resolve(contents));
        expect(await grammarRegistry.selectGrammarAsync(filePath)).toBe(
          grammarRegistry.selectGrammar(filePath, contents),
        );
      }
    });

    it("scores missing files and directories by path and preserves the plain-text fallback", async () => {
      grammarRegistry.loadGrammarSync(require.resolve("language-python/grammars/python.json"));
      const plainText = grammarRegistry.loadGrammarSync(
        require.resolve("./fixtures/grammars/plain-text.json"),
      );

      expect((await grammarRegistry.selectGrammarAsync("/no/such/file.py")).scopeName).toBe(
        "source.python",
      );
      expect(await grammarRegistry.selectGrammarAsync(temp.mkdirSync("grammar-selection"))).toBe(
        plainText,
      );
      expect(await grammarRegistry.selectGrammarAsync()).toBe(plainText);
    });

    it("keeps empty file contents distinct from missing contents", async () => {
      const grammar = grammarRegistry.loadGrammarSync(
        require.resolve("./fixtures/grammars/content-regex.json"),
      );
      grammar.contentRegex = /^$/;
      const contents = [];
      const score = grammarRegistry.grammarSelection.scoreGrammarWithContents.bind(
        grammarRegistry.grammarSelection,
      );
      spyOn(grammarRegistry.grammarSelection, "scoreGrammarWithContents").and.callFake(
        (candidate, filePath, text) => {
          if (candidate === grammar) contents.push(text);
          return score(candidate, filePath, text);
        },
      );
      const filePath = path.join(
        temp.mkdirSync("empty-grammar-file"),
        "empty.content-regex-sentinel",
      );
      fs.writeFileSync(filePath, "");

      expect(await grammarRegistry.selectGrammarAsync(filePath)).toBe(grammar);
      expect(
        await grammarRegistry.selectGrammarAsync(
          path.join(path.dirname(filePath), "missing", "empty.content-regex-sentinel"),
        ),
      ).toBe(grammar);
      expect(contents).toEqual(["", undefined]);
    });

    it("propagates read errors other than missing or non-file paths", async () => {
      const error = Object.assign(new Error("Access denied"), { code: "EACCES" });
      spyOn(fs.promises, "readFile").and.returnValue(Promise.reject(error));
      await expectAsync(grammarRegistry.selectGrammarAsync("restricted.py")).toBeRejectedWith(
        error,
      );
    });

    it("rejects an already aborted selection before reading", async () => {
      const controller = new AbortController();
      controller.abort();
      const read = spyOn(fs.promises, "readFile").and.callThrough();

      await expectAsync(
        grammarRegistry.selectGrammarAsync("unused.py", { signal: controller.signal }),
      ).toBeRejectedWith(controller.signal.reason);
      expect(read).not.toHaveBeenCalled();
    });

    it("does not score a file when aborted during its pending read", async () => {
      const controller = new AbortController();
      let finishRead;
      spyOn(fs.promises, "readFile").and.returnValue(
        new Promise((resolve) => {
          finishRead = resolve;
        }),
      );
      const score = spyOn(
        grammarRegistry.grammarSelection,
        "scoreGrammarWithContents",
      ).and.callThrough();
      const selection = grammarRegistry.selectGrammarAsync("pending.py", {
        signal: controller.signal,
      });
      controller.abort();
      finishRead("#!/usr/bin/env python");

      await expectAsync(selection).toBeRejectedWith(controller.signal.reason);
      expect(score).not.toHaveBeenCalled();
    });

    it("yields and observes cancellation between scoring slices", async () => {
      const grammar = grammarRegistry.loadGrammarSync(
        require.resolve("language-python/grammars/python.json"),
      );
      spyOn(grammarRegistry, "getGrammars").and.returnValue(new Array(20).fill(grammar));
      spyOn(fs.promises, "readFile").and.returnValue(Promise.resolve(""));
      const controller = new AbortController();
      const originalScore = grammarRegistry.grammarSelection.scoreGrammarWithContents.bind(
        grammarRegistry.grammarSelection,
      );
      let scored = 0;
      spyOn(grammarRegistry.grammarSelection, "scoreGrammarWithContents").and.callFake(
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
      expect(await selection.catch((error) => error)).toBe(controller.signal.reason);
      expect(scored).toBe(1);
    });

    it("rescans current grammars after a package unloads during a scoring slice without rereading", async () => {
      const grammar = grammarRegistry.loadGrammarSync(
        require.resolve("language-python/grammars/python.json"),
      );
      const plainText = grammarRegistry.loadGrammarSync(
        require.resolve("./fixtures/grammars/plain-text.json"),
      );
      const read = spyOn(fs.promises, "readFile").and.returnValue(Promise.resolve(""));
      const originalScore = grammarRegistry.grammarSelection.scoreGrammarWithContents.bind(
        grammarRegistry.grammarSelection,
      );
      let scored = false;
      spyOn(grammarRegistry.grammarSelection, "scoreGrammarWithContents").and.callFake(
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

      expect(await grammarRegistry.selectGrammarAsync("removed.py")).toBe(plainText);
      expect(read.calls.allArgs().filter(([filePath]) => filePath === "removed.py").length).toBe(1);
    });

    it("restarts scoring if custom file types change during a slice", async () => {
      const python = grammarRegistry.loadGrammarSync(
        require.resolve("language-python/grammars/python.json"),
      );
      const javascript = grammarRegistry.loadGrammarSync(
        require.resolve("language-javascript/grammars/javascript.json"),
      );
      lumine.config.set("core.customFileTypes", { "source.python": ["custom-change"] });
      const read = spyOn(fs.promises, "readFile").and.returnValue(Promise.resolve(""));
      const originalScore = grammarRegistry.grammarSelection.scoreGrammarWithContents.bind(
        grammarRegistry.grammarSelection,
      );
      let changed = false;
      spyOn(grammarRegistry.grammarSelection, "scoreGrammarWithContents").and.callFake(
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

      expect(await grammarRegistry.selectGrammarAsync("test.custom-change")).toBe(javascript);
      expect(
        read.calls.allArgs().filter(([filePath]) => filePath === "test.custom-change").length,
      ).toBe(1);
    });
  });

  describe(".removeGrammar(grammar)", () => {
    it("removes the grammar, so it won't be returned by selectGrammar", async () => {
      await lumine.packages.activatePackage("language-css");
      const grammar = lumine.grammars.selectGrammar("foo.css");
      lumine.grammars.removeGrammar(grammar);
      let newGrammar = lumine.grammars.selectGrammar("foo.css");
      expect(
        grammar.name === newGrammar.name &&
          grammar.constructor.name === newGrammar.constructor.name,
      ).toBe(false);
    });

    it("notifies onDidRemoveGrammar subscribers for every grammar a deactivating package removes", async () => {
      await lumine.packages.activatePackage("language-css");
      const removed = [];
      const disposable = lumine.grammars.onDidRemoveGrammar((grammar) =>
        removed.push(grammar.scopeName),
      );
      await lumine.packages.deactivatePackage("language-css");
      disposable.dispose();
      expect(removed).toContain("source.css");
    });

    it("falls back safely and restores an explicit assignment when the grammar returns", () => {
      const plainText = grammarRegistry.loadGrammarSync(
        require.resolve("./fixtures/grammars/plain-text.json"),
      );
      const grammarPath = require.resolve("language-css/grammars/css.json");
      const grammar = grammarRegistry.loadGrammarSync(grammarPath);
      const buffer = createBuffer();
      expect(grammarRegistry.assignLanguageMode(buffer, "source.css")).toBe(true);

      grammarRegistry.removeGrammar(grammar);
      expect(buffer.getLanguageMode().grammar).toBe(plainText);
      expect(grammarRegistry.getAssignedLanguageId(buffer)).toBe("source.css");

      const replacement = grammarRegistry.loadGrammarSync(grammarPath);
      expect(buffer.getLanguageMode().grammar).toBe(replacement);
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

      expect(grammar.injectionNames).toEqual(["html", "web-html"]);
      expect(grammarRegistry.treeSitterGrammarForLanguageString("html")).toBe(grammar);
      expect(grammarRegistry.treeSitterGrammarForLanguageString(" HTML ")).toBe(grammar);
      expect(grammarRegistry.treeSitterGrammarForLanguageString("web-HTML")).toBe(grammar);
      expect(grammarRegistry.treeSitterGrammarForLanguageString("xhtml")).toBeNull();
      expect(grammarRegistry.treeSitterGrammarForLanguageString("myhtml")).toBeNull();
      expect(grammarRegistry.treeSitterGrammarForLanguageString("")).toBeNull();
      expect(grammarRegistry.treeSitterGrammarForLanguageString(null)).toBeNull();
    });

    it("rejects alias collisions without partially registering the second grammar", () => {
      const htmlGrammar = makeInjectionGrammar("source.test-html", ["html"]);
      const otherGrammar = makeInjectionGrammar("source.test-other", ["other", " HTML "]);
      grammarRegistry.addGrammar(htmlGrammar);

      expect(() => grammarRegistry.addGrammar(otherGrammar)).toThrowError(
        /injection name 'html'.*source\.test-html.*source\.test-other/,
      );
      expect(grammarRegistry.treeSitterGrammarForLanguageString("html")).toBe(htmlGrammar);
      expect(grammarRegistry.treeSitterGrammarForLanguageString("other")).toBeNull();
      expect(grammarRegistry.grammarForId("source.test-other")).toBeUndefined();
    });

    it("releases aliases on removal so another grammar can claim them", () => {
      const firstGrammar = makeInjectionGrammar("source.test-first", ["shared"]);
      const secondGrammar = makeInjectionGrammar("source.test-second", ["shared"]);
      const registration = grammarRegistry.addGrammar(firstGrammar);

      expect(grammarRegistry.treeSitterGrammarForLanguageString("shared")).toBe(firstGrammar);
      registration.dispose();
      expect(grammarRegistry.treeSitterGrammarForLanguageString("shared")).toBeNull();

      grammarRegistry.addGrammar(secondGrammar);
      expect(grammarRegistry.treeSitterGrammarForLanguageString("shared")).toBe(secondGrammar);
    });
  });

  describe("grammar registration failures", () => {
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

    it("withdraws the second grammar when its did-add observer throws", () => {
      const first = makeGrammar("source.test-first", ["first"]);
      const second = makeGrammar("source.test-second", ["second"]);
      const primary = Object.freeze(new Error("Second grammar observer failed"));
      const observer = grammarRegistry.onDidAddGrammar((grammar) => {
        if (grammar === second) throw primary;
      });
      first.activate();

      expect(activateFailure(second)).toBe(primary);
      expect(grammarRegistry.grammarForId(first.scopeName)).toBe(first);
      expect(grammarRegistry.grammarForId(second.scopeName)).toBeUndefined();
      expect(grammarRegistry.treeSitterGrammarForLanguageString("second")).toBeNull();
      expect(second.subscriptions).toBeNull();

      observer.dispose();
      first.deactivate();
      second.deactivate();
      expect(grammarRegistry.grammarForId(first.scopeName)).toBeUndefined();
      expect(grammarRegistry.grammarForId(second.scopeName)).toBeUndefined();
      expect(grammarRegistry.treeSitterGrammarForLanguageString("first")).toBeNull();
    });

    it("restores the replaced grammar and its aliases when registration fails", () => {
      const previous = makeGrammar("source.test-replaced", ["previous", "shared"]);
      const failed = makeGrammar(previous.scopeName, ["failed", "shared"]);
      previous.activate();
      const primary = new Error("Replacement observer failed");
      const observer = grammarRegistry.onDidAddGrammar((grammar) => {
        if (grammar === failed) throw primary;
      });

      expect(activateFailure(failed)).toBe(primary);
      expect(grammarRegistry.grammarForId(previous.scopeName)).toBe(previous);
      expect(grammarRegistry.treeSitterGrammarForLanguageString("previous")).toBe(previous);
      expect(grammarRegistry.treeSitterGrammarForLanguageString("shared")).toBe(previous);
      expect(grammarRegistry.treeSitterGrammarForLanguageString("failed")).toBeNull();

      observer.dispose();
      previous.deactivate();
      failed.deactivate();
      expect(grammarRegistry.grammarForId(previous.scopeName)).toBeUndefined();
      expect(grammarRegistry.treeSitterGrammarForLanguageString("shared")).toBeNull();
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
          expect(buffer.getLanguageMode().grammar).toBe(failed);
          throw primary;
        }
      });

      expect(activateFailure(failed)).toBe(primary);
      expect(buffer.getLanguageMode().grammar).toBe(previous);
      expect(grammarRegistry.getAssignedLanguageId(buffer)).toBe(previous.scopeName);
      expect(grammarRegistry.languageOverridesByBufferId.get(buffer.id)).toBe(previous.scopeName);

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

      expect(activateFailure(failed)).toBe(primary);
      expect(grammarRegistry.grammarForId(replacement.scopeName)).toBe(replacement);
      expect(grammarRegistry.treeSitterGrammarForLanguageString("shared")).toBe(replacement);
      expect(grammarRegistry.treeSitterGrammarForLanguageString("failed")).toBeNull();
      expect(replacement.subscriptions).not.toBeNull();
      failed.deactivate();
      expect(grammarRegistry.grammarForId(replacement.scopeName)).toBe(replacement);

      observer.dispose();
      replacement.deactivate();
      expect(grammarRegistry.treeSitterGrammarForLanguageString("shared")).toBeNull();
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

      expect(activateFailure(grammar)).toBe(primary);
      expect(grammarRegistry.grammarForId(grammar.scopeName)).toBe(grammar);
      expect(grammarRegistry.treeSitterGrammarForLanguageString("generation")).toBe(grammar);
      expect(grammar.registration).not.toBeNull();
      expect(grammar.subscriptions).not.toBeNull();

      observer.dispose();
      grammar.deactivate();
      expect(grammarRegistry.grammarForId(grammar.scopeName)).toBeUndefined();
      expect(grammarRegistry.treeSitterGrammarForLanguageString("generation")).toBeNull();
    });

    it("does not restore an activation retired by the failing observer", () => {
      const grammar = makeGrammar("source.test-retired-generation", ["retired"]);
      grammar.activate();
      const primary = new Error("Repeated activation observer failed");
      const observer = grammarRegistry.onDidAddGrammar(() => {
        grammar.deactivate();
        throw primary;
      });

      expect(activateFailure(grammar)).toBe(primary);
      expect(grammarRegistry.grammarForId(grammar.scopeName)).toBeUndefined();
      expect(grammarRegistry.treeSitterGrammarForLanguageString("retired")).toBeNull();
      expect(grammar.registration).toBeNull();
      expect(grammar.subscriptions).toBeNull();

      observer.dispose();
      grammar.activate();
      expect(grammarRegistry.grammarForId(grammar.scopeName)).toBe(grammar);
      grammar.deactivate();
      expect(grammarRegistry.treeSitterGrammarForLanguageString("retired")).toBeNull();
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

      expect(grammarRegistry.grammarForId(scopeName)).toBe(replacement);
      expect(buffer.getLanguageMode().grammar).toBe(replacement);
      expect(observed).toEqual([replacement]);
      expect(stale.registration).toBeNull();
      expect(stale.subscriptions).toBeNull();
      expect(replacement.subscriptions).not.toBeNull();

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

      expect(activateFailure(grammar)).toBe(primary);
      expect(grammar.injectionPointsByType.identifier).toBeUndefined();
      observer.dispose();
      grammar.activate();
      expect(grammar.injectionPointsByType.identifier).toEqual([point]);

      injection.dispose();
      expect(grammar.injectionPointsByType.identifier).toBeUndefined();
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

      expect(activateFailure(grammar)).toBe(primary);
      expect(grammar.injectionPointsByType.identifier).toBeUndefined();
      provider.dispose();
      observer.dispose();
      grammar.activate();
      expect(grammarRegistry.grammarForId(scopeName)).toBe(grammar);
      expect(grammar.injectionPointsByType.identifier).toBeUndefined();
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
        expect(grammar.injectionPointsByType.identifier).toEqual([existing]);
        expect(grammar.injectionPointsByType.number).toBeUndefined();
        if (point === first) throw cleanup;
      });

      const failure = activateFailure(grammar);
      expect(failure.errors).toEqual([primary, cleanup]);
      expect(failure.cause).toBe(primary);
      expect(removed).toEqual([first, second]);
      expect(grammar.injectionPointsByType.identifier).toEqual([existing]);
      expect(grammar.injectionPointsByType.number).toBeUndefined();

      added.dispose();
      removal.dispose();
      firstProvider.dispose();
      secondProvider.dispose();
      grammar.activate();
      expect(grammar.injectionPointsByType.identifier).toEqual([existing]);
      expect(grammar.injectionPointsByType.number).toBeUndefined();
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

      expect(activateFailure(grammar)).toBe(primary);
      expect(grammarRegistry.grammarForId(scopeName)).toBe(grammar);
      expect(grammar.injectionPointsByType.identifier).toEqual([point]);
      expect(grammar.registration).not.toBeNull();
      expect(grammar.subscriptions).not.toBeNull();

      observer.dispose();
      provider.dispose();
      expect(grammar.injectionPointsByType.identifier).toBeUndefined();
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

      expect(activateFailure(failed)).toBe(primary);
      expect(grammarRegistry.grammarForId(replacement.scopeName)).toBe(replacement);
      expect(grammarRegistry.treeSitterGrammarForLanguageString("shared")).toBe(replacement);
      failed.deactivate();
      expect(grammarRegistry.grammarForId(replacement.scopeName)).toBe(replacement);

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
      expect(failure.errors).toEqual([primary, cleanup]);
      expect(failure.cause).toBe(primary);
      expect(grammarRegistry.grammarForId(grammar.scopeName)).toBeUndefined();
      expect(grammarRegistry.treeSitterGrammarForLanguageString("rollback")).toBeNull();
      expect(grammar.subscriptions).toBeNull();
      expect(grammar.registration).toBeNull();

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
      expect(grammar.injectionPointsByType["some_node_type"]).toContain(injectionPoint);
    });

    it("removes an injection point from an already loaded grammar when disposed", async () => {
      await lumine.packages.activatePackage("language-javascript");
      const registration = lumine.grammars.addInjectionPoint("source.js", injectionPoint);
      const grammar = lumine.grammars.grammarForId("source.js");

      registration.dispose();

      expect(grammar.injectionPointsByType["some_node_type"]).toBeUndefined();
    });

    it("fires the onDidUpdateGrammar callback", async () => {
      await lumine.packages.activatePackage("language-javascript");
      lumine.grammars.onDidUpdateGrammar((grammar) => {
        if (grammar.scopeName === "source.js") {
          updateCallbackFired = true;
        }
      });
      lumine.grammars.addInjectionPoint("source.js", injectionPoint);
      expect(updateCallbackFired).toBe(true);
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
        expect(grammar.injectionPointsByType["some_node_type"]).toContain(injectionPoint);
        expect(updateCallbackFired).toBe(false);
        expect(addCallbackFired).toBe(true);
      });

      it("does not add an injection point disposed before the grammar loads", async () => {
        const registration = lumine.grammars.addInjectionPoint("source.js", injectionPoint);
        registration.dispose();

        await lumine.packages.activatePackage("language-javascript");
        const grammar = lumine.grammars.grammarForId("source.js");

        expect(grammar.injectionPointsByType["some_node_type"]).toBeUndefined();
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

      expect(buffer1Copy.getLanguageMode().getLanguageId()).toBe("text.plain.null-grammar");
      expect(buffer2Copy.getLanguageMode().getLanguageId()).toBe("text.plain.null-grammar");

      grammarRegistryCopy.maintainLanguageMode(buffer1Copy);
      grammarRegistryCopy.maintainLanguageMode(buffer2Copy);
      expect(buffer1Copy.getLanguageMode().getLanguageId()).toBe("source.c");
      expect(buffer2Copy.getLanguageMode().getLanguageId()).toBe("text.plain.null-grammar");

      grammarRegistryCopy.loadGrammarSync(
        require.resolve("language-javascript/grammars/javascript.json"),
      );
      expect(buffer1Copy.getLanguageMode().getLanguageId()).toBe("source.c");
      expect(buffer2Copy.getLanguageMode().getLanguageId()).toBe("source.js");
    });

    it("persists the explicit None override", () => {
      const buffer = createBuffer();
      expect(grammarRegistry.assignLanguageMode(buffer, "text.plain.null-grammar")).toBe(true);

      expect(grammarRegistry.serialize().languageOverridesByBufferId[buffer.id]).toBe(
        "text.plain.null-grammar",
      );

      const copy = new GrammarRegistry({ config: lumine.config });
      copy.deserialize({
        languageOverridesByBufferId: {
          [buffer.id]: "text.plain.null-grammar",
        },
      });
      expect(copy.getAssignedLanguageId(buffer)).toBe("text.plain.null-grammar");
    });
  });

  describe("when working with grammars", () => {
    beforeEach(async () => {
      await lumine.packages.activatePackage("language-javascript");
    });

    it("returns only registered Tree-sitter grammars", () => {
      const grammars = lumine.grammars.getGrammars();
      expect(grammars.some((grammar) => grammar.scopeName === "source.js")).toBe(true);
      expect(grammars).not.toContain(lumine.grammars.nullGrammar);
      expect(grammars.every((grammar) => grammar instanceof TreeSitterGrammar)).toBe(true);
    });

    it("executes the foreach callback for every registered grammar", () => {
      const grammarCount = lumine.grammars.getGrammars().length;
      let i = 0;
      lumine.grammars.forEachGrammar(() => i++);
      expect(i).toBe(grammarCount);
    });
  });
});

function retainedBufferCount(grammarRegistry) {
  return grammarRegistry.grammarScoresByBuffer.size;
}

function subscriptionCount(grammarRegistry) {
  return grammarRegistry.subscriptions.disposables.size;
}
