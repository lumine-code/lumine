const { describe, it, beforeEach } = require("node:test");
const assert = require("node:assert/strict");
const dedent = require("dedent");
const { Point, Range } = require("../../../../src/buffer/text-buffer");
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
describe(".bufferRangeForScopeAtPosition(selector?, position)", () => {
  describe("when selector = null", () => {
    it("returns the range of the smallest node at position", async () => {
      const grammar = createGrammar(javascript);

      buffer.setText("foo({bar: baz});");

      let languageMode = attachLanguageMode(buffer, grammar);
      await languageMode.ready;

      assert.deepEqual(editor.bufferRangeForScopeAtPosition(null, [0, 6])?.serialize(), [
        [0, 5],
        [0, 8],
      ]);
      assert.deepEqual(editor.bufferRangeForScopeAtPosition(null, [0, 8])?.serialize(), [
        [0, 8],
        [0, 9],
      ]);
    });

    it("includes nodes in injected syntax trees", async () => {
      const jsGrammar = createGrammar(javascript);

      jsGrammar.addInjectionPoint(HTML_TEMPLATE_LITERAL_INJECTION_POINT);

      await jsGrammar.setQueryForTest(
        "highlightsQuery",
        `
          (property_identifier) @property
        `,
      );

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

      const nameProperty = Range.fromObject(buffer.findSync("name"));
      const { start } = nameProperty;
      const position = {
        ...start,
        column: start.column + 2,
      };
      assert.deepEqual(languageMode.bufferRangeForScopeAtPosition(null, position), nameProperty);
    });
  });

  describe("with a selector", () => {
    it("returns the range of the smallest matching node at position", async () => {
      const grammar = createGrammar(javascript);

      await grammar.setQueryForTest(
        "highlightsQuery",
        `
          (property_identifier) @variable.other.object.property
          (template_string) @string.quoted.template
        `,
      );

      buffer.setText("a(`${b({ccc: ddd})} eee`);");

      let languageMode = attachLanguageMode(buffer, grammar);
      await languageMode.ready;

      assert.deepEqual(
        editor.bufferRangeForScopeAtPosition(".variable.property", [0, 9])?.serialize(),
        [
          [0, 8],
          [0, 11],
        ],
      );
      assert.deepEqual(
        editor.bufferRangeForScopeAtPosition(".string.quoted", [0, 6])?.serialize(),
        [
          [0, 2],
          [0, 24],
        ],
      );
    });

    it("includes nodes in injected syntax trees", async () => {
      const jsGrammar = createGrammar(javascript);
      jsGrammar.addInjectionPoint(HTML_TEMPLATE_LITERAL_INJECTION_POINT);
      await jsGrammar.setQueryForTest(
        "highlightsQuery",
        `
          (property_identifier) @variable.other.object.property
        `,
      );

      const htmlGrammar = createGrammar(html);

      htmlGrammar.addInjectionPoint(SCRIPT_TAG_INJECTION_POINT);
      await htmlGrammar.setQueryForTest(
        "highlightsQuery",
        `
          (element) @meta.element.html
        `,
      );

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

      const nameProperty = Range.fromObject(buffer.findSync("name"));
      const { start } = nameProperty;
      const position = Object.assign({}, start, { column: start.column + 2 });
      assert.deepEqual(
        languageMode.bufferRangeForScopeAtPosition(".object.property", position),
        nameProperty,
      );
      assert.deepEqual(
        languageMode.bufferRangeForScopeAtPosition(".meta.element.html", position),
        Range.fromObject(buffer.findSync("<span>\\${person\\.name}</span>")),
      );
    });

    it("reports results correctly when scope ranges have been adjusted", async () => {
      const jsGrammar = createGrammar(javascript);

      await jsGrammar.setQueryForTest(
        "highlightsQuery",
        `
          ((regex) @keyword.operator.optional
            (#set! adjust.startAndEndAroundFirstMatchOf "\\\\?"))
          (regex) @string.regexp.js
          ((comment) @comment.block.js)
          ((comment) @punctuation.definition.comment.begin.js
            (#set! adjust.endAfterFirstMatchOf "^/\\\\*"))
        `,
      );

      lumine.grammars.addGrammar(jsGrammar);

      buffer.setText(dedent`
          let foo = /patt?ern/;
          /* this is a block comment */
        `);

      const languageMode = attachLanguageMode(buffer, jsGrammar);
      await languageMode.ready;

      let range = languageMode.bufferRangeForScopeAtPosition("keyword", new Point(0, 15));
      assert.equal(range.toString(), `[(0, 15) - (0, 16)]`);

      range = languageMode.bufferRangeForScopeAtPosition("punctuation", new Point(1, 0));
      assert.equal(range.toString(), `[(1, 0) - (1, 2)]`);

      range = languageMode.bufferRangeForScopeAtPosition("comment.block", new Point(1, 0));
      assert.equal(range.toString(), `[(1, 0) - (1, 29)]`);
    });

    it("ignores scopes that are not present because they are covered by a deeper layer", async () => {
      // A similar test to the one above, except now we expect not to see the
      // scope because it's being covered by the injection layer.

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
        languageScope: null,
        coverShallowerScopes: true,
      });

      await jsGrammar.setQueryForTest(
        "highlightsQuery",
        `
          ((regex) @keyword.operator.optional
            (#set! adjust.startAndEndAroundFirstMatchOf "\\\\?"))
          ((regex_pattern) @string.regexp.js)
        `,
      );

      lumine.grammars.addGrammar(regexGrammar);
      lumine.grammars.addGrammar(jsGrammar);

      buffer.setText(dedent`
          let foo = /patt?ern/;
        `);

      const languageMode = attachLanguageMode(buffer, jsGrammar);

      await languageMode.ready;
      await languageMode.atGrammarSettlement();

      let point = new Point(0, 15);
      let range = languageMode.bufferRangeForScopeAtPosition("keyword", point);
      assert.equal(range, undefined);
    });

    it("accepts node-matching functions as selectors", async () => {
      const jsGrammar = createGrammar(javascript);

      jsGrammar.addInjectionPoint(HTML_TEMPLATE_LITERAL_INJECTION_POINT);

      await jsGrammar.setQueryForTest("highlightsQuery", ";");

      const htmlGrammar = createGrammar(html);

      htmlGrammar.addInjectionPoint(SCRIPT_TAG_INJECTION_POINT);
      await htmlGrammar.setQueryForTest("highlightsQuery", ";");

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

      const nameProperty = buffer.findSync("name");
      const { start } = nameProperty;
      const position = Object.assign({}, start, { column: start.column + 2 });
      const templateStringInCallExpression = (node) =>
        node.type === "template_string" && node.parent.type === "call_expression";
      assert.deepEqual(
        languageMode
          .bufferRangeForScopeAtPosition(templateStringInCallExpression, position)
          ?.serialize(),
        [
          [3, 19],
          [5, 15],
        ],
      );
    });
  });
});

describe(".getSyntaxNodeAtPosition(position, where?)", () => {
  it("returns the range of the smallest matching node at position", async () => {
    const grammar = createGrammar(javascript);

    buffer.setText("foo(bar({x: 2}));");
    const languageMode = attachLanguageMode(buffer, grammar);
    await languageMode.ready;

    assert.deepEqual(
      languageMode.getSyntaxNodeAtPosition([0, 6]).range,
      Range.fromObject(buffer.findSync("bar")),
    );

    const findFoo = (node) => node.type === "call_expression" && node.firstChild.text === "foo";

    assert.deepEqual(languageMode.getSyntaxNodeAtPosition([0, 6], findFoo).range?.serialize(), [
      [0, 0],
      [0, buffer.getText().length - 1],
    ]);
  });
});
