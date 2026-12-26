const { describe, it, beforeEach } = require("node:test");
const assert = require("node:assert/strict");
const dedent = require("dedent");
const TreeSitterLanguageMode = require("../../../../src/syntax/tree-sitter/language-mode");
const { Point } = require("../../../../src/buffer/text-buffer");
const {
  useGrammars,
  attachLanguageMode,
  openEditor,
  HTML_TEMPLATE_LITERAL_INJECTION_POINT,
  SCRIPT_TAG_INJECTION_POINT,
  javascript,
  regex,
  html,
} = require("../../../helpers/tree-sitter-language-mode");

const createGrammar = useGrammars();
let editor, buffer;
beforeEach(async () => {
  editor = await openEditor();
  buffer = editor.getBuffer();
});
describe(".scopeDescriptorForPosition", () => {
  it("preserves a parent scope opening exactly where a covering injection ends", async () => {
    const jsGrammar = createGrammar(javascript);
    const grammar = createGrammar(html);
    await grammar.setQueryForTest("highlightsQuery", "(end_tag) @meta.closing.tag");
    await jsGrammar.setQueryForTest("highlightsQuery", "(identifier) @variable.other");
    grammar.addInjectionPoint({
      ...SCRIPT_TAG_INJECTION_POINT,
      includeChildren: true,
      coverShallowerScopes: true,
    });
    lumine.grammars.addGrammar(jsGrammar);
    lumine.grammars.addGrammar(grammar);
    const source = "<script>const value = 1;</script>";
    buffer.setText(source);
    const languageMode = attachLanguageMode(buffer, grammar);
    await languageMode.ready;
    await languageMode.atGrammarSettlement();
    const closingStart = source.indexOf("</script>");
    const injected = languageMode.getAllInjectionLayers()[0];
    assert.deepEqual(injected.getCurrentRanges().at(-1).end, new Point(0, closingStart));
    for (const column of [closingStart, closingStart + 2, closingStart + 5]) {
      assert.ok(
        languageMode
          .scopeDescriptorForPosition(new Point(0, column))
          .getScopesArray()
          .includes("meta.closing.tag"),
      );
    }
  });

  it("returns a scope descriptor representing the given position in the syntax tree", async () => {
    const grammar = createGrammar(javascript);

    await grammar.setQueryForTest(
      "highlightsQuery",
      `
        (property_identifier) @property.name
        (comment) @comment.block
      `,
    );

    buffer.setText("foo({bar: baz});");

    let languageMode = attachLanguageMode(buffer, grammar);
    await languageMode.ready;

    assert.deepEqual(
      editor.scopeDescriptorForBufferPosition([0, "foo({b".length]).getScopesArray(),
      ["source.js", "property.name"],
    );
    assert.deepEqual(
      editor.scopeDescriptorForBufferPosition([0, "foo({".length]).getScopesArray(),
      ["source.js", "property.name"],
    );

    // Drive-by test for .tokenForPosition()
    const token = editor.tokenForBufferPosition([0, "foo({b".length]);
    assert.equal(token.value, "bar");
    assert.deepEqual(token.scopes, ["source.js", "property.name"]);

    buffer.setText("// baz\n");

    // Adjust position when at end of line

    languageMode = attachLanguageMode(buffer, grammar);
    await languageMode.ready;

    assert.deepEqual(
      editor.scopeDescriptorForBufferPosition([0, "// baz".length]).getScopesArray(),
      ["source.js", "comment.block"],
    );
  });

  it("includes nodes in injected syntax trees", async () => {
    const jsGrammar = createGrammar(javascript);

    await jsGrammar.setQueryForTest(
      "highlightsQuery",
      `
        (template_string) @string.quoted
        (property_identifier) @property.name
      `,
    );

    jsGrammar.addInjectionPoint(HTML_TEMPLATE_LITERAL_INJECTION_POINT);

    const htmlGrammar = createGrammar(html);

    await htmlGrammar.setQueryForTest(
      "highlightsQuery",
      `
        (script_element) @script.tag
      `,
    );
    htmlGrammar.addInjectionPoint(SCRIPT_TAG_INJECTION_POINT);

    lumine.grammars.addGrammar(jsGrammar);
    lumine.grammars.addGrammar(htmlGrammar);

    buffer.setText(`
        <div>
          <script>
            html \`
              <span>\${person.name}</span>
            \`
          </script>
        </div>
      `);

    const languageMode = attachLanguageMode(buffer, htmlGrammar);
    await languageMode.ready;

    const position = buffer.findSync("name").start;
    assert.deepEqual(languageMode.scopeDescriptorForPosition(position).getScopesArray(), [
      "text.html.basic",
      "script.tag",
      "source.js",
      "string.quoted",
      "property.name",
    ]);
  });

  it("reports scopes correctly at boundaries where more than one layer adds a scope", async () => {
    const jsGrammar = createGrammar(javascript);

    await jsGrammar.setQueryForTest(
      "highlightsQuery",
      `
        (template_string) @string.quoted
        ((template_string) @string-insides
          (#set! adjust.startAfterFirstMatchOf "^\`")
          (#set! adjust.endBeforeFirstMatchOf "\`$"))
        "\`" @punctuation
        (property_identifier) @property.name
      `,
    );

    jsGrammar.addInjectionPoint(HTML_TEMPLATE_LITERAL_INJECTION_POINT);

    const htmlGrammar = createGrammar(html);

    await htmlGrammar.setQueryForTest(
      "highlightsQuery",
      `
        (start_tag) @tag
      `,
    );
    htmlGrammar.addInjectionPoint(SCRIPT_TAG_INJECTION_POINT);

    lumine.grammars.addGrammar(jsGrammar);
    lumine.grammars.addGrammar(htmlGrammar);

    buffer.setText(dedent`
        html\`<span>\${person.name}</span>\`
      `);

    const languageMode = attachLanguageMode(buffer, jsGrammar);
    await languageMode.ready;

    const position = buffer.findSync("html`").end;
    assert.deepEqual(languageMode.scopeDescriptorForPosition(position).getScopesArray(), [
      "source.js",
      "string.quoted",
      "string-insides",
      "text.html.basic",
      "tag",
    ]);
  });

  it("includes the root scope name even when the given position is in trailing whitespace at EOF", async () => {
    const grammar = createGrammar(javascript);

    await grammar.setQueryForTest(
      "highlightsQuery",
      `
        (property_identifier) @property.name
      `,
    );

    buffer.setText("a; ");

    let languageMode = attachLanguageMode(buffer, grammar);
    await languageMode.ready;

    assert.deepEqual(editor.scopeDescriptorForBufferPosition([0, 3]).getScopesArray(), [
      "source.js",
    ]);
  });

  it("works when the given position is between tokens", async () => {
    const grammar = createGrammar(javascript);

    await grammar.setQueryForTest(
      "highlightsQuery",
      `
        (comment) @comment.block
      `,
    );

    buffer.setText("a  // b");

    let languageMode = attachLanguageMode(buffer, grammar);
    await languageMode.ready;

    assert.deepEqual(editor.scopeDescriptorForBufferPosition([0, 2]).getScopesArray(), [
      "source.js",
    ]);
    assert.deepEqual(editor.scopeDescriptorForBufferPosition([0, 3]).getScopesArray(), [
      "source.js",
      "comment.block",
    ]);
  });

  it("works when a scope range has been adjusted", async () => {
    const grammar = createGrammar(javascript);

    await grammar.setQueryForTest(
      "highlightsQuery",
      `
        (comment) @comment.block
        ((comment) @punctuation.definition.comment.begin
          (#set! adjust.startAndEndAroundFirstMatchOf "^/\\\\*"))
      `,
    );

    buffer.setText("\n/* lorem ipsum dolor sit amet */");

    let languageMode = attachLanguageMode(buffer, grammar);
    await languageMode.ready;

    assert.deepEqual(editor.scopeDescriptorForBufferPosition([1, 0]).getScopesArray(), [
      "source.js",
      "comment.block",
      "punctuation.definition.comment.begin",
    ]);
    assert.deepEqual(editor.scopeDescriptorForBufferPosition([1, 1]).getScopesArray(), [
      "source.js",
      "comment.block",
      "punctuation.definition.comment.begin",
    ]);
    assert.deepEqual(editor.scopeDescriptorForBufferPosition([1, 2]).getScopesArray(), [
      "source.js",
      "comment.block",
    ]);
  });

  it("ignores a parent's scopes if an injection layer sets `coverShallowerScopes`", async () => {
    const jsGrammar = createGrammar(javascript);

    const regexGrammar = createGrammar(regex, { injectionNames: ["js-regex-for-test"] });

    await regexGrammar.setQueryForTest(
      "highlightsQuery",
      `
        (pattern) @string.regexp
        (optional "?" @keyword.operator.optional)
      `,
    );

    jsGrammar.addInjectionPoint({
      type: "regex_pattern",
      language(_regex) {
        return "js-regex-for-test";
      },
      content(regex) {
        return regex;
      },
      includeChildren: true,
      languageScope: null,
      coverShallowerScopes: true,
    });

    await jsGrammar.setQueryForTest(
      "highlightsQuery",
      `
        ((regex) @gadfly
          (#set! adjust.startAndEndAroundFirstMatchOf "lor\\\\?em"))
        (regex) @regex-outer
        (regex_pattern) @regex-inner
      `,
    );

    lumine.grammars.addGrammar(regexGrammar);
    lumine.grammars.addGrammar(jsGrammar);

    buffer.setText(dedent`
        let foo = /patt.lor?em.ern/;
      `);

    const languageMode = attachLanguageMode(buffer, jsGrammar);
    await languageMode.ready;
    // Wait for injections.
    await languageMode.atGrammarSettlement();

    let injectionLayers = languageMode.getAllInjectionLayers();
    assert.equal(injectionLayers.length, 1);

    const rootLayer = languageMode.rootLanguageLayer;
    const rootTree = rootLayer.tree;
    try {
      rootLayer.tree = null;
      languageMode.scopeDescriptorCache = null;
      const pendingRoot = rootLayer.buildHighlightIterator();
      assert.equal(pendingRoot.languageLayer, rootLayer);
      assert.equal(pendingRoot.depth, 0);
      assert.equal(pendingRoot.coverShallowerScopes, false);
      assert.doesNotThrow(() => languageMode.scopeDescriptorForPosition(new Point(0, 19)));
      assert.ok(
        languageMode
          .scopeDescriptorForPosition(new Point(0, 19))
          .getScopesArray()
          .includes("string.regexp"),
      );
    } finally {
      rootLayer.tree = rootTree;
      languageMode.scopeDescriptorCache = null;
    }

    const injectedLayer = injectionLayers[0];
    const injectedTree = injectedLayer.tree;
    try {
      injectedLayer.tree = null;
      languageMode.scopeDescriptorCache = null;
      const pendingChild = injectedLayer.buildHighlightIterator();
      assert.equal(pendingChild.languageLayer, injectedLayer);
      assert.equal(pendingChild.depth, 1);
      assert.equal(pendingChild.coverShallowerScopes, false);
      assert.ok(
        languageMode
          .scopeDescriptorForPosition(new Point(0, 19))
          .getScopesArray()
          .includes("regex-inner"),
      );
    } finally {
      injectedLayer.tree = injectedTree;
      languageMode.scopeDescriptorCache = null;
    }

    let descriptor = languageMode.scopeDescriptorForPosition(new Point(0, 19));
    let scopes = descriptor.getScopesArray();
    assert.equal(scopes.includes("gadfly"), false);
    assert.equal(scopes.includes("regex-outer"), true);
    assert.equal(scopes.includes("regex-inner"), false);
  });

  it("arranges scopes in the proper order when scopes from several layers were already open at a given point", async () => {
    const jsGrammar = createGrammar(javascript);

    const regexGrammar = createGrammar(regex, { injectionNames: ["js-regex-for-test"] });

    await regexGrammar.setQueryForTest(
      "highlightsQuery",
      `
        (pattern) @string.regexp
      `,
    );

    jsGrammar.addInjectionPoint({
      type: "regex_pattern",
      language(_regex) {
        return "js-regex-for-test";
      },
      content(regex) {
        return regex;
      },
      includeChildren: true,
      languageScope: null,
    });

    await jsGrammar.setQueryForTest(
      "highlightsQuery",
      `
        ((regex_pattern) @gadfly
          (#set! adjust.startAndEndAroundFirstMatchOf "lor\\\\?em"))
        (regex) @regex-outer
        (regex_pattern) @regex-inner
      `,
    );

    lumine.grammars.addGrammar(regexGrammar);
    lumine.grammars.addGrammar(jsGrammar);

    buffer.setText(dedent`
        let foo = /patt.lor?em.ern/;
      `);

    const languageMode = attachLanguageMode(buffer, jsGrammar);
    await languageMode.ready;
    // Wait for injections.
    await languageMode.atGrammarSettlement();

    let injectionLayers = languageMode.getAllInjectionLayers();
    assert.equal(injectionLayers.length, 1);

    let descriptor = languageMode.scopeDescriptorForPosition(new Point(0, 19));
    let scopes = descriptor.getScopesArray();
    assert.deepEqual(scopes, [
      "source.js",
      "regex-outer",
      "regex-inner",
      "string.regexp",
      "gadfly",
    ]);
  });
});

describe(".syntaxTreeScopeDescriptorForPosition", () => {
  it("returns a scope descriptor representing the given position in the syntax tree", async () => {
    const grammar = createGrammar(javascript);

    buffer.setText("foo({bar: baz});");

    let languageMode = attachLanguageMode(buffer, grammar);
    await languageMode.ready;

    assert.deepEqual(editor.syntaxTreeScopeDescriptorForBufferPosition([0, 6]).getScopesArray(), [
      "source.js",
      "program",
      "expression_statement",
      "call_expression",
      "arguments",
      "object",
      "pair",
      "property_identifier",
    ]);

    languageMode = new TreeSitterLanguageMode({ grammars: lumine.grammars, grammar, buffer });
    buffer.setText("//bar\n");
    buffer.setLanguageMode(languageMode);
    await languageMode.ready;
    await languageMode.nextTransaction;

    assert.deepEqual(editor.syntaxTreeScopeDescriptorForBufferPosition([0, 5]).getScopesArray(), [
      "source.js",
      "program",
      "comment",
    ]);
  });

  it("includes nodes in injected syntax trees", async () => {
    const jsGrammar = createGrammar(javascript);

    jsGrammar.addInjectionPoint(HTML_TEMPLATE_LITERAL_INJECTION_POINT);

    const htmlGrammar = createGrammar(html);

    htmlGrammar.addInjectionPoint(SCRIPT_TAG_INJECTION_POINT);

    lumine.grammars.addGrammar(jsGrammar);
    lumine.grammars.addGrammar(htmlGrammar);

    buffer.setText(`
        <div>
          <script>
            html \`
              <span>\${person.name}</span>
            \`
          </script>
        </div>
      `);

    const languageMode = attachLanguageMode(buffer, htmlGrammar);
    await languageMode.ready;

    const position = buffer.findSync("name").start;
    assert.deepEqual(editor.syntaxTreeScopeDescriptorForBufferPosition(position).getScopesArray(), [
      "text.html.basic",
      "document",
      "element",
      "script_element",
      "raw_text",
      "program",
      "expression_statement",
      "call_expression",
      "template_string",
      "document",
      "element",
      "template_substitution",
      "member_expression",
      "property_identifier",
    ]);
  });
});
