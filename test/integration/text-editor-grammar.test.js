const { describe, it, beforeEach, afterEach } = require("node:test");
const assert = require("node:assert/strict");
const { isEqual } = require("@lumine-code/underscore-plus");
const { conditionPromise } = require("../../spec/helpers/async-spec-helpers");
const _ = require("@lumine-code/underscore-plus");
const TextEditor = require("../../src/editor/text-editor");
const TextBuffer = require("../../src/buffer/text-buffer");
const TreeSitterLanguageMode = require("../../src/syntax/tree-sitter/language-mode");

describe("TextEditor advanced behavior", () => {
  let editor;
  afterEach(() => editor?.destroy());
  describe(".scopeDescriptorForBufferPosition(position)", () => {
    it("returns the null grammar scope before a language package is active", () => {
      editor = new TextEditor({ buffer: new TextBuffer() });
      const scopeDescriptor = editor.scopeDescriptorForBufferPosition([0, 0]);
      assert.ok(isEqual(scopeDescriptor.getScopesArray(), ["text.plain.null-grammar"]));
    });
  });

  describe(".getNonWordCharacters(position)", () => {
    it("reads the scoped setting in the null language mode", () => {
      editor = new TextEditor({ buffer: new TextBuffer() });
      lumine.config.set("editor.nonWordCharacters", "");

      assert.equal(editor.getNonWordCharacters([0, 0]), "");
    });
  });

  describe(".getCommentDelimitersForBufferPosition", () => {
    it("returns comment delimiters on a Tree-sitter grammar", async () => {
      editor = await lumine.workspace.open("sample.js", { autoIndent: false });
      await lumine.packages.activatePackage("language-javascript");

      let buffer = editor.getBuffer();

      let languageMode = new TreeSitterLanguageMode({
        buffer,
        grammar: lumine.grammars.grammarForScopeName("source.js"),
        grammars: lumine.grammars,
      });

      languageMode.useAsyncParsing = false;
      languageMode.useAsyncIndent = false;

      buffer.setLanguageMode(languageMode);
      await languageMode.ready;

      let delimiters = editor.getCommentDelimitersForBufferPosition([8, 0]);
      assert.ok(
        isEqual(delimiters, {
          line: "//",
          block: ["/*", "*/"],
        }),
      );
    });
  });

  describe(".syntaxTreeScopeDescriptorForBufferPosition(position)", () => {
    it("returns the Tree-sitter syntax path", async () => {
      editor = await lumine.workspace.open("sample.js", { autoIndent: false });
      await lumine.packages.activatePackage("language-javascript");

      let buffer = editor.getBuffer();

      let languageMode = new TreeSitterLanguageMode({
        buffer,
        grammar: lumine.grammars.grammarForScopeName("source.js"),
        grammars: lumine.grammars,
      });

      languageMode.useAsyncParsing = false;
      languageMode.useAsyncIndent = false;

      buffer.setLanguageMode(languageMode);
      await languageMode.ready;

      const syntaxTreeeScopeDescriptor = editor.syntaxTreeScopeDescriptorForBufferPosition([4, 17]);
      assert.ok(
        isEqual(syntaxTreeeScopeDescriptor.getScopesArray(), [
          "source.js",
          "program",
          "variable_declaration",
          "variable_declarator",
          "function_expression",
          "statement_block",
          "variable_declaration",
          "variable_declarator",
          "function_expression",
          "statement_block",
          "while_statement",
          "parenthesized_expression",
          "binary_expression",
          "member_expression",
          "property_identifier",
        ]),
      );
    });
  });

  describe(".whenGrammarSettled(options)", () => {
    let buffer, languageMode;

    beforeEach(async () => {
      editor = await lumine.workspace.open("sample.js", { autoIndent: false });
      await lumine.packages.activatePackage("language-javascript");
      buffer = editor.getBuffer();
      languageMode = buffer.getLanguageMode();
      await languageMode.ready;
    });

    function defer() {
      let resolve;
      let reject;
      const promise = new Promise((resolvePromise, rejectPromise) => {
        resolve = resolvePromise;
        reject = rejectPromise;
      });
      return { promise, resolve, reject };
    }

    it("resolves true for ready and null language modes", async () => {
      assert.equal(await editor.whenGrammarSettled(), true);

      buffer.setLanguageMode(null);
      assert.equal(await editor.whenGrammarSettled(), true);
    });

    it("waits for a real cold Tree-sitter parse", async () => {
      const coldBuffer = new TextBuffer({ text: "const cold = true;" });
      const coldLanguageMode = new TreeSitterLanguageMode({
        buffer: coldBuffer,
        grammar: lumine.grammars.grammarForScopeName("source.js"),
        grammars: lumine.grammars,
      });
      coldBuffer.setLanguageMode(coldLanguageMode);
      const coldEditor = new TextEditor({ buffer: coldBuffer });
      let settled = false;

      const result = coldEditor.whenGrammarSettled().then((value) => {
        settled = true;
        return value;
      });
      assert.equal(settled, false);
      assert.equal(await result, true);
      assert.notEqual(coldLanguageMode.rootLanguageLayer.tree, null);

      coldEditor.destroy();
      coldBuffer.destroy();
    });

    it("prefers the complete grammar-settlement hook", async (t) => {
      const grammarSettlement = defer();
      const atGrammarSettlement = t.mock.method(
        languageMode,
        "atGrammarSettlement",
        () => grammarSettlement.promise,
      );
      const atTransactionEnd = t.mock.method(languageMode, "atTransactionEnd", () => {
        throw new Error("must use complete grammar settlement");
      });

      const settled = editor.whenGrammarSettled();
      grammarSettlement.resolve({ parseError: null });

      assert.equal(await settled, true);
      assert.equal(atGrammarSettlement.mock.callCount(), 1);
      assert.equal(atTransactionEnd.mock.callCount(), 0);
    });

    it("falls back to ready and the current transaction without a settlement hook", async (t) => {
      const ready = defer();
      const transaction = defer();
      languageMode.atGrammarSettlement = undefined;
      languageMode.ready = ready.promise;
      const atTransactionEnd = t.mock.method(
        languageMode,
        "atTransactionEnd",
        () => transaction.promise,
      );

      const settled = editor.whenGrammarSettled();
      assert.equal(atTransactionEnd.mock.callCount(), 0);

      ready.resolve();
      await conditionPromise(() => atTransactionEnd.mock.callCount() === 1);
      transaction.resolve({ parseError: null });
      assert.equal(await settled, true);
    });

    it("resolves false when the grammar changes while waiting", async () => {
      const ready = defer();
      languageMode.ready = ready.promise;

      const settled = editor.whenGrammarSettled();
      buffer.setLanguageMode(null);

      assert.equal(await settled, false);
      ready.resolve();
      await ready.promise;
    });

    it("resolves false when destroyed while waiting", async () => {
      const readyForDestroy = defer();
      languageMode.ready = readyForDestroy.promise;
      const destroyedResult = editor.whenGrammarSettled();
      editor.destroy();
      assert.equal(await destroyedResult, false);
      readyForDestroy.resolve();
      await readyForDestroy.promise;
    });

    it("resolves false when aborted while waiting", async (t) => {
      const readyForAbort = defer();
      const settlement = t.mock.method(
        languageMode,
        "atGrammarSettlement",
        () => readyForAbort.promise,
      );
      const controller = new AbortController();
      const abortedResult = editor.whenGrammarSettled({ signal: controller.signal });
      controller.abort();
      assert.equal(await abortedResult, false);
      assert.equal(settlement.mock.calls.at(-1).arguments[0].aborted, true);
      readyForAbort.resolve();
      await readyForAbort.promise;
    });

    it("keeps a completed transaction when the caller aborts in the next microtask", async (t) => {
      const transaction = defer();
      const settlement = t.mock.method(
        languageMode,
        "atGrammarSettlement",
        () => transaction.promise,
      );
      const controller = new AbortController();
      const result = editor.whenGrammarSettled({ signal: controller.signal });
      transaction.resolve({});
      await transaction.promise;
      controller.abort();
      assert.equal(await result, true);
      assert.equal(settlement.mock.calls.at(-1).arguments[0].aborted, false);
    });

    it("cancels a settlement hook that replaces its mode before returning", async (t) => {
      const pending = defer();
      const settlement = t.mock.method(languageMode, "atGrammarSettlement", () => {
        buffer.setLanguageMode(null);
        return pending.promise;
      });

      assert.equal(await editor.whenGrammarSettled(), false);
      assert.equal(settlement.mock.calls.at(-1).arguments[0].aborted, true);
      pending.reject(new Error("Retired grammar"));
    });

    it("resolves false for a transaction parse error", async (t) => {
      t.mock.method(languageMode, "atTransactionEnd", async () => ({
        parseError: new Error("broken incremental parse"),
      }));

      assert.equal(await editor.whenGrammarSettled(), false);
    });

    it("rejects a parser-loading failure while the grammar remains current", async () => {
      languageMode.ready = Promise.reject(new Error("parser load failed"));

      await assert.rejects(editor.whenGrammarSettled(), { message: "parser load failed" });
    });
  });

  describe(".getSyntaxNodeAtBufferPosition(bufferPosition, where)", () => {
    it("returns null in the null language mode", () => {
      editor = new TextEditor({ buffer: new TextBuffer({ text: "plain text" }) });

      assert.equal(editor.getSyntaxNodeAtBufferPosition([0, 2]), null);
    });

    it("returns null before the first parse is ready", async () => {
      await lumine.packages.activatePackage("language-javascript");
      const buffer = new TextBuffer({ text: "const value = 1;" });
      const languageMode = new TreeSitterLanguageMode({
        buffer,
        grammar: lumine.grammars.grammarForScopeName("source.js"),
        grammars: lumine.grammars,
      });
      buffer.setLanguageMode(languageMode);
      editor = new TextEditor({ buffer });

      assert.equal(editor.getSyntaxNodeAtBufferPosition([0, 6]), null);
      assert.equal(
        editor.getSyntaxNodeContainingBufferRange([
          [0, 6],
          [0, 7],
        ]),
        null,
      );

      await languageMode.ready;
      assert.equal(editor.getSyntaxNodeAtBufferPosition([0, 6]).type, "identifier");
      assert.equal(
        editor.getSyntaxNodeContainingBufferRange([
          [0, 6],
          [0, 7],
        ]).type,
        "identifier",
      );
    });

    it("chooses the smallest node across layers, using depth only as a tie-breaker", async () => {
      await lumine.packages.activatePackage("language-html");
      await lumine.packages.activatePackage("language-javascript");
      editor = await lumine.workspace.open();
      const text = "const view = html`<section>Body</section>`;\nconst tied = html`plain`;";
      editor.setGrammar(lumine.grammars.grammarForScopeName("source.js"));
      editor.setText(text);
      await editor.getBuffer().getLanguageMode().atTransactionEnd();

      const nodeBreadth = (node) => node.endIndex - node.startIndex;
      const sectionPosition = editor
        .getBuffer()
        .positionForCharacterIndex(text.indexOf("section") + 1);
      const smallest = editor.getSyntaxNodeAtBufferPosition(sectionPosition);
      const sectionHtmlNode = editor.getSyntaxNodeAtBufferPosition(
        sectionPosition,
        (_node, grammar) => grammar.scopeName === "text.html.basic",
      );
      const sectionJavascriptNode = editor.getSyntaxNodeAtBufferPosition(
        sectionPosition,
        (_node, grammar) => grammar.scopeName === "source.js",
      );

      assert.equal(smallest.id, sectionHtmlNode.id);
      assert.equal(sectionHtmlNode.type, "tag_name");
      assert.equal(sectionHtmlNode.text, "section");
      assert.equal(sectionJavascriptNode.type, "string_fragment");
      assert.ok(nodeBreadth(sectionHtmlNode) < nodeBreadth(sectionJavascriptNode));

      const tiedPosition = editor
        .getBuffer()
        .positionForCharacterIndex(text.lastIndexOf("plain") + 1);
      const tiedSmallest = editor.getSyntaxNodeAtBufferPosition(tiedPosition);
      const tiedHtmlNode = editor.getSyntaxNodeAtBufferPosition(
        tiedPosition,
        (_node, grammar) => grammar.scopeName === "text.html.basic",
      );
      const tiedJavascriptNode = editor.getSyntaxNodeAtBufferPosition(
        tiedPosition,
        (_node, grammar) => grammar.scopeName === "source.js",
      );

      assert.equal(nodeBreadth(tiedHtmlNode), nodeBreadth(tiedJavascriptNode));
      assert.equal(tiedSmallest.id, tiedHtmlNode.id);
      assert.equal(tiedHtmlNode.type, "text");
      assert.equal(tiedJavascriptNode.type, "string_fragment");
    });
  });

  describe(".getSyntaxNodeContainingBufferRange(bufferRange, where)", () => {
    it("returns null in the null language mode", () => {
      editor = new TextEditor({ buffer: new TextBuffer({ text: "plain text" }) });

      assert.equal(
        editor.getSyntaxNodeContainingBufferRange([
          [0, 1],
          [0, 3],
        ]),
        null,
      );
    });

    it("uses only layers shared by both endpoints and passes their grammar to the predicate", async () => {
      await lumine.packages.activatePackage("language-html");
      await lumine.packages.activatePackage("language-javascript");
      editor = await lumine.workspace.open();
      const text = "const view = html`<section>Body</section>`;";
      editor.setGrammar(lumine.grammars.grammarForScopeName("source.js"));
      editor.setText(text);
      assert.equal(await editor.whenGrammarSettled(), true);

      const sectionIndex = text.indexOf("section");
      const sectionRange = [
        editor.getBuffer().positionForCharacterIndex(sectionIndex + 1),
        editor.getBuffer().positionForCharacterIndex(sectionIndex + 2),
      ];
      const htmlNode = editor.getSyntaxNodeContainingBufferRange(
        sectionRange,
        (_node, grammar) => grammar.scopeName === "text.html.basic",
      );
      assert.equal(htmlNode.type, "tag_name");

      const crossLayerRange = [
        editor.getBuffer().positionForCharacterIndex(text.indexOf("html")),
        sectionRange[1],
      ];
      const sharedNode = editor.getSyntaxNodeContainingBufferRange(crossLayerRange);
      const javascriptNode = editor.getSyntaxNodeContainingBufferRange(
        crossLayerRange,
        (_node, grammar) => grammar.scopeName === "source.js",
      );
      const injectedNode = editor.getSyntaxNodeContainingBufferRange(
        crossLayerRange,
        (_node, grammar) => grammar.scopeName === "text.html.basic",
      );
      assert.equal(sharedNode.id, javascriptNode.id);
      assert.ok(javascriptNode.startIndex <= text.indexOf("html"));
      assert.ok(javascriptNode.endIndex > sectionIndex + 2);
      assert.equal(injectedNode, null);
    });
  });

  describe("grammar query access", () => {
    let buffer, languageMode;

    function defer() {
      let resolve;
      const promise = new Promise((resolvePromise) => (resolve = resolvePromise));
      return { promise, resolve };
    }

    beforeEach(async () => {
      editor = await lumine.workspace.open("sample.js", { autoIndent: false });
      await lumine.packages.activatePackage("language-javascript");
      buffer = editor.getBuffer();
      languageMode = buffer.getLanguageMode();
      await languageMode.ready;
    });

    let testMocks;
    beforeEach((t) => {
      testMocks = t.mock;
    });

    async function startHangingCaptureRequest(options) {
      const getGroups = testMocks.method(
        languageMode,
        "getQueryCaptureGroups",
        _.constant(new Promise(() => {})),
      );
      const request = editor.getGrammarQueryCaptureGroups("tagsQuery", options);
      await conditionPromise(() => getGroups.mock.callCount() === 1);
      return { request };
    }

    it("reports declarations and returns resolved capture groups", async () => {
      editor.setText("function alpha() { return alpha; }");
      await editor.getBuffer().getLanguageMode().atTransactionEnd();

      assert.equal(editor.hasGrammarQuery("tagsQuery"), true);
      assert.equal(editor.hasGrammarQuery("missingQuery"), false);

      const groups = await editor.getGrammarQueryCaptureGroups("tagsQuery");
      const javascriptGroup = groups.find(({ grammar }) => grammar.scopeName === "source.js");
      assert.notEqual(javascriptGroup, undefined);
      assert.ok(javascriptGroup.captures.length > 0);
    });

    it("waits for topology work scheduled between public settlement and capture", async (t) => {
      const firstDrain = defer();
      const secondDrain = defer();
      const rootLayer = languageMode.rootLanguageLayer;
      const originalSettlement = languageMode.atGrammarSettlement.bind(languageMode);
      let settlementCount = 0;
      const atGrammarSettlement = t.mock.method(languageMode, "atGrammarSettlement", async () => {
        const transaction = await originalSettlement();
        settlementCount++;
        if (settlementCount === 1) {
          rootLayer.injectionPopulationDrainPromise = firstDrain.promise;
        } else if (settlementCount === 2) {
          rootLayer.injectionPopulationDrainPromise = secondDrain.promise;
        } else if (settlementCount === 3) {
          languageMode.refreshNextTransactionPromise();
        }
        return transaction;
      });
      let resolved = false;

      const request = editor.getGrammarQueryCaptureGroups("tagsQuery").then((groups) => {
        resolved = true;
        return groups;
      });
      await conditionPromise(() => atGrammarSettlement.mock.callCount() >= 2);
      assert.equal(resolved, false);

      rootLayer.injectionPopulationDrainPromise = null;
      firstDrain.resolve();
      await conditionPromise(() => atGrammarSettlement.mock.callCount() >= 3);
      assert.equal(resolved, false);

      rootLayer.injectionPopulationDrainPromise = null;
      secondDrain.resolve();
      await conditionPromise(() => atGrammarSettlement.mock.callCount() >= 4);
      assert.equal(resolved, false);

      languageMode.resolveNextTransactionPromise();
      const groups = await request;
      assert.ok(groups.length > 0);
    });

    it("returns safe empty results for null and already-aborted requests", async () => {
      const controller = new AbortController();
      controller.abort();
      assert.ok(
        isEqual(
          await editor.getGrammarQueryCaptureGroups("tagsQuery", { signal: controller.signal }),
          [],
        ),
      );

      buffer.setLanguageMode(null);
      assert.equal(editor.hasGrammarQuery("tagsQuery"), false);
      assert.ok(isEqual(await editor.getGrammarQueryCaptureGroups("tagsQuery"), []));
    });

    it("cancels capture collection when the language mode changes", async () => {
      const { request } = await startHangingCaptureRequest();
      buffer.setLanguageMode(null);

      assert.ok(isEqual(await request, []));
    });

    it("cancels capture collection when its signal is aborted", async () => {
      const controller = new AbortController();
      const { request } = await startHangingCaptureRequest({ signal: controller.signal });
      controller.abort();

      assert.ok(isEqual(await request, []));
    });

    it("cancels capture collection when the editor is destroyed", async () => {
      const { request } = await startHangingCaptureRequest();
      editor.destroy();

      assert.ok(isEqual(await request, []));
    });

    it("rejects a query failure while the grammar remains current", async (t) => {
      t.mock.method(languageMode, "getQueryCaptureGroups", async () => {
        throw new Error("capture query failed");
      });

      await assert.rejects(editor.getGrammarQueryCaptureGroups("tagsQuery"), {
        message: "capture query failed",
      });
    });
  });
});
