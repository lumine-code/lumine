const { describe, it, beforeEach } = require("node:test");
const assert = require("node:assert/strict");
const TreeSitterLanguageMode = require("../../../../src/syntax/tree-sitter/language-mode");
const ScopeResolver = require("../../../../src/syntax/scope-resolver");
const {
  useGrammars,
  attachLanguageMode,
  openEditor,
  expectTokensToEqual,
  scm,
  javascript,
} = require("../../../helpers/tree-sitter-language-mode");

const createGrammar = useGrammars();
let editor, buffer;
beforeEach(async () => {
  editor = await openEditor();
  buffer = editor.getBuffer();
});
describe("when a highlighting query changes after load", () => {
  it("updates the highlighting to reflect the new content", async () => {
    const grammar = createGrammar(javascript);

    await grammar.setQueryForTest(
      "highlightsQuery",
      scm`
          (identifier) @variable
        `,
    );

    buffer.setText("abc;");

    const languageMode = attachLanguageMode(buffer, grammar);
    await languageMode.ready;
    await languageMode.atGrammarSettlement();

    expectTokensToEqual(editor, [
      [
        { text: "abc", scopes: ["variable"] },
        { text: ";", scopes: [] },
      ],
    ]);

    // Set up a promise that resolves when highlighting updates after a
    // query change.
    let highlightingDidUpdate = new Promise((resolve) => {
      let disposable = languageMode.onDidChangeHighlighting(() => {
        disposable.dispose();
        resolve();
      });
    });

    // Change the highlighting query.
    await grammar.setQueryForTest(
      "highlightsQuery",
      scm`
          (identifier) @constant
        `,
    );
    await highlightingDidUpdate;

    // The language mode should automatically reload the query.
    expectTokensToEqual(editor, [
      [
        { text: "abc", scopes: ["constant"] },
        { text: ";", scopes: [] },
      ],
    ]);
  });
});

describe("initial parsing budgets and immutable snapshots", () => {
  async function buildMode(source, options = {}) {
    const grammar = createGrammar(javascript);
    buffer.setText(source);
    const mode = attachLanguageMode(buffer, grammar, options);
    await mode.ready;
    return mode;
  }

  it("passes an immutable piece snapshot and retains text for large nodes", async (t) => {
    const contents = "x".repeat(20000);
    const source = "const value = \u0060" + contents + "\u0060;";
    const mode = await buildMode(source);
    const parser = mode.getRootParser();
    t.mock.method(parser, "parseSync");
    const tree = mode.parse(mode.rootLanguage, null, null);
    assert.equal(parser.parseSync.mock.calls.at(-1).arguments[0], buffer.getTextSnapshot());
    const template = tree.rootNode.descendantsOfType("template_string")[0];
    t.mock.method(buffer, "getText");
    assert.equal(template.text, "\u0060" + contents + "\u0060");
    assert.equal(buffer.getText.mock.callCount(), 0);
  });

  it("keeps the preceding tree, nodes and cursors valid after incremental parsing", async () => {
    const mode = await buildMode("const value = 1;");
    const before = mode.tree;
    const root = before.rootNode;
    const cursor = root.walk();
    buffer.append("\nvalue++;");
    assert.notEqual(mode.tree, before);
    assert.equal(root.text, "const value = 1;");
    assert.equal(cursor.nodeText, root.text);
    assert.equal(before.rootNode.hasChanges, false);
    assert.equal(mode.tree.rootNode.text, "const value = 1;\nvalue++;");
  });

  it("publishes the newest revision after a reentrant edit during highlighting publication", async () => {
    const source = "const payload = \u0060" + "x".repeat(1024 * 1024) + "\u0060;";
    const mode = await buildMode(source);
    const before = mode.tree;
    let inserted = false;
    const subscription = mode.onDidChangeHighlighting(() => {
      if (inserted) return;
      inserted = true;
      buffer.append("\nconst gamma = 2;");
    });
    try {
      buffer.append("\nconst beta = 1;");
      await mode.atGrammarSettlement();
      assert.equal(mode.tree.revision, buffer.getTextRevision());
      assert.equal(mode.tree.rootNode.hasError, false);
      assert.deepEqual(
        mode.tree.rootNode.descendantsOfType("identifier").map((node) => node.text),
        ["payload", "beta", "gamma"],
      );
      assert.equal(before.rootNode.text, source);
    } finally {
      subscription.dispose();
    }
  });

  it("uses asynchronous slices for initial loading but synchronous edits with a zero load budget", async (t) => {
    const grammar = createGrammar(javascript);
    buffer.setText("function f(a, b) { return a + b; }\n".repeat(100));
    const mode = new TreeSitterLanguageMode({
      grammars: lumine.grammars,
      grammar,
      buffer,
      syncTimeoutMicros: 0,
    });
    t.mock.method(mode, "parseAsync");
    buffer.setLanguageMode(mode);
    await mode.ready;
    assert.notEqual(mode.parseAsync.mock.callCount(), 0);
    assert.equal(typeof mode.parseAsync.mock.calls.at(-1).result.then, "function");
    mode.parseAsync.mock.resetCalls();
    t.mock.method(mode, "parse");
    buffer.insert([0, 0], ";");
    assert.equal(mode.parseAsync.mock.callCount(), 0);
    assert.notEqual(mode.parse.mock.callCount(), 0);
    assert.equal(mode.publicationPending, false);
    assert.equal(mode.tree.revision, buffer.getTextRevision());
    assert.equal(mode.tree.rootNode.hasError, false);
  });
});

describe("predicate robustness", () => {
  let grammar, languageMode;

  beforeEach((t) => {
    ScopeResolver._clearPredicateWarnings();
    t.mock.method(lumine.window, "isDevMode", () => true);
    t.mock.method(console, "warn", () => {});
    grammar = createGrammar(javascript);
  });

  async function useHighlightsQuery(query) {
    await grammar.setQueryForTest("highlightsQuery", query);
    languageMode = attachLanguageMode(buffer, grammar);
    await languageMode.ready;
  }

  function resolverWarnings() {
    return globalThis
      .callArgs(console.warn)
      .filter((args) => String(args[0]).includes("ScopeResolver"));
  }

  it("warns once about unknown test/capture/adjustment keys without affecting rendering", async () => {
    buffer.setText("abc;");
    await useHighlightsQuery(scm`
          ((identifier) @variable
            (#set! test.bogusThing true))
        `);

    expectTokensToEqual(editor, [
      [
        { text: "abc", scopes: ["variable"] },
        { text: ";", scopes: [] },
      ],
    ]);
    assert.equal(resolverWarnings().length, 1);
    assert.ok(resolverWarnings()[0][0].includes('unknown scope test "test.bogusThing"'));

    // A re-highlight does not warn again.
    buffer.append(" def;");
    await languageMode.atTransactionEnd();
    assert.equal(resolverWarnings().length, 1);
  });

  it("warns about unknown un-namespaced #is? tests and keeps the capture", async () => {
    buffer.setText("abc;");
    await useHighlightsQuery(scm`
          ((identifier) @variable
            (#is? test.bogusThing))
        `);

    expectTokensToEqual(editor, [
      [
        { text: "abc", scopes: ["variable"] },
        { text: ";", scopes: [] },
      ],
    ]);
    assert.equal(resolverWarnings().length, 1);
    assert.ok(resolverWarnings()[0][0].includes("#is? predicate"));
  });

  it("drops only the captures of an invalid adjustment regex", async () => {
    buffer.setText("abc; 123;");
    await useHighlightsQuery(scm`
          ((identifier) @variable
            (#set! adjust.startAndEndAroundFirstMatchOf "(?"))
          ((number) @constant)
        `);

    expectTokensToEqual(editor, [
      [
        { text: "abc; ", scopes: [] },
        { text: "123", scopes: ["constant"] },
        { text: ";", scopes: [] },
      ],
    ]);
    assert.equal(resolverWarnings().length, 1);
    assert.ok(resolverWarnings()[0][0].includes("invalid regular expression"));
  });

  it("treats a valueless test predicate as a failed test instead of crashing", async () => {
    buffer.setText("abc;");
    await useHighlightsQuery(scm`
          ((identifier) @variable
            (#is? test.type))
        `);

    expectTokensToEqual(editor, [[{ text: "abc;", scopes: [] }]]);
    assert.equal(resolverWarnings().length, 1);
    assert.ok(resolverWarnings()[0][0].includes('scope test "test.type" threw'));
  });

  it("drops the capture of a valueless adjustment instead of crashing", async () => {
    buffer.setText("abc;");
    await useHighlightsQuery(scm`
          ((identifier) @variable
            (#set! adjust.startAt))
        `);

    expectTokensToEqual(editor, [[{ text: "abc;", scopes: [] }]]);
    assert.equal(resolverWarnings().length, 1);
    assert.ok(resolverWarnings()[0][0].includes('adjustment "adjust.startAt" threw'));
  });

  it("warns about (and honors) a range that exceeds its capture, even in dev mode", async () => {
    buffer.setText("abc;");
    await useHighlightsQuery(scm`
          ((identifier) @variable
            (#set! adjust.offsetEnd 1))
        `);

    // Dev mode used to throw from inside the highlight pass here; now it
    // warns and proceeds exactly like production.
    expectTokensToEqual(editor, [[{ text: "abc;", scopes: ["variable"] }]]);
    let exceededWarnings = globalThis
      .callArgs(console.warn)
      .filter((args) => String(args[0]).includes("Cannot extend past original range"));
    assert.ok(exceededWarnings.length > 0);
  });

  it("drops captures whose adjusted range degenerates to invalid", async () => {
    buffer.setText("abc;");
    await useHighlightsQuery(scm`
          ((identifier) @variable
            (#set! adjust.offsetEnd -9999))
        `);

    expectTokensToEqual(editor, [[{ text: "abc;", scopes: [] }]]);
  });
});

describe("when the buffer changes during a parse", () => {
  // `syncTimeoutMicros: 10` forces every parse past the synchronous budget,
  // so the second edit below lands while the parse the first started is
  // still in flight. What has to hold is that the layer re-parses once that
  // parse completes rather than settling on the text it was parsing.
  it("re-parses against the final text when an edit lands mid-parse", async () => {
    const grammar = createGrammar(javascript);

    await grammar.setQueryForTest(
      "highlightsQuery",
      `
          (identifier) @variable
        `,
    );

    buffer.setText("abc;");

    const languageMode = attachLanguageMode(buffer, grammar, { syncTimeoutMicros: 10 });
    await languageMode.atTransactionEnd();

    expectTokensToEqual(editor, [
      [
        { text: "abc", scopes: ["variable"] },
        { text: ";", scopes: [] },
      ],
    ]);

    // No await between the two edits: the second is the one that has to
    // survive the in-flight parse.
    buffer.setTextInRange(
      [
        [0, 3],
        [0, 3],
      ],
      "()",
    );
    buffer.setTextInRange(
      [
        [0, 0],
        [0, 0],
      ],
      "new ",
    );

    await languageMode.atTransactionEnd();

    assert.equal(buffer.getText(), "new abc();");
    expectTokensToEqual(editor, [
      [
        { text: "new ", scopes: [] },
        { text: "abc", scopes: ["variable"] },
        { text: "();", scopes: [] },
      ],
    ]);
  });
});

describe("when changes are small enough to be re-parsed synchronously", () => {
  it("can incorporate multiple consecutive synchronous updates", async () => {
    const grammar = createGrammar(javascript);

    await grammar.setQueryForTest(
      "highlightsQuery",
      `
          (call_expression
            (member_expression
              (property_identifier) @method)
              (#set! capture.final true))

          ((property_identifier) @property
            (#set! capture.final true))

          (call_expression (identifier) @function)
        `,
    );

    const languageMode = attachLanguageMode(buffer, grammar);
    await languageMode.ready;
    await languageMode.atGrammarSettlement();

    buffer.setText("a");
    expectTokensToEqual(editor, [[{ text: "a", scopes: [] }]]);

    buffer.append(".");
    expectTokensToEqual(editor, [[{ text: "a.", scopes: [] }]]);

    buffer.append("b");

    // TODO: The need to defer injection layer highlighting while we load
    // those layers' language modules means that we can't actually do
    // synchronous highlighting in 100% of cases and sometimes have to
    // settle for incredibly-fast-but-technically-async highlighting.
    await languageMode.atTransactionEnd();
    expectTokensToEqual(editor, [
      [
        { text: "a.", scopes: [] },
        { text: "b", scopes: ["property"] },
      ],
    ]);

    buffer.append("()");
    await languageMode.atTransactionEnd();

    expectTokensToEqual(editor, [
      [
        { text: "a.", scopes: [] },
        { text: "b", scopes: ["method"] },
        { text: "()", scopes: [] },
      ],
    ]);

    buffer.delete([
      [0, 1],
      [0, 2],
    ]);
    await languageMode.atTransactionEnd();
    expectTokensToEqual(editor, [
      [
        { text: "ab", scopes: ["function"] },
        { text: "()", scopes: [] },
      ],
    ]);
  });
});
