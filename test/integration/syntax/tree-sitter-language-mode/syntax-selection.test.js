const { describe, it, beforeEach } = require("node:test");
const assert = require("node:assert/strict");
const dedent = require("dedent");
const {
  useGrammars,
  attachLanguageMode,
  openEditor,
  HTML_TEMPLATE_LITERAL_INJECTION_POINT,
  javascript,
  html,
} = require("../../../helpers/tree-sitter-language-mode");

const createGrammar = useGrammars();
let editor, buffer;
beforeEach(async () => {
  editor = await openEditor();
  buffer = editor.getBuffer();
});
describe("TextEditor.selectLargerSyntaxNode and .selectSmallerSyntaxNode", () => {
  it("expands and contracts the selection based on the syntax tree", async () => {
    const grammar = createGrammar(javascript);

    await grammar.setQueryForTest(
      "highlightsQuery",
      `
        (program) @source
      `,
    );

    buffer.setText(dedent`
        function a (b, c, d) {
          eee.f()
          g()
        }
      `);

    let languageMode = attachLanguageMode(buffer, grammar);
    await languageMode.ready;

    editor.setCursorBufferPosition([1, 3]);
    editor.selectLargerSyntaxNode();
    assert.equal(editor.getSelectedText(), "eee");
    editor.selectLargerSyntaxNode();
    assert.equal(editor.getSelectedText(), "eee.f");
    editor.selectLargerSyntaxNode();
    assert.equal(editor.getSelectedText(), "eee.f()");
    editor.selectLargerSyntaxNode();
    assert.equal(editor.getSelectedText(), "{\n  eee.f()\n  g()\n}");
    editor.selectLargerSyntaxNode();
    assert.equal(editor.getSelectedText(), "function a (b, c, d) {\n  eee.f()\n  g()\n}");

    editor.selectSmallerSyntaxNode();
    assert.equal(editor.getSelectedText(), "{\n  eee.f()\n  g()\n}");
    editor.selectSmallerSyntaxNode();
    assert.equal(editor.getSelectedText(), "eee.f()");
    editor.selectSmallerSyntaxNode();
    assert.equal(editor.getSelectedText(), "eee.f");
    editor.selectSmallerSyntaxNode();
    assert.equal(editor.getSelectedText(), "eee");
    editor.selectSmallerSyntaxNode();
    assert.deepEqual(editor.getSelectedBufferRange()?.serialize(), [
      [1, 3],
      [1, 3],
    ]);
  });

  it("handles injected languages", async () => {
    const jsGrammar = createGrammar(javascript);

    await jsGrammar.setQueryForTest(
      "highlightsQuery",
      `
        (property_identifier) @property
        (call_expression (identifier) @function)
        (template_string) @string
        (template_substitution
          ["\${" "}"] @interpolation)
      `,
    );

    jsGrammar.addInjectionPoint(HTML_TEMPLATE_LITERAL_INJECTION_POINT);

    const htmlGrammar = createGrammar(html);
    await htmlGrammar.setQueryForTest(
      "highlightsQuery",
      `
        (document) @html
        (tag_name) @tag
        (attribute_name) @attr
      `,
    );

    lumine.grammars.addGrammar(htmlGrammar);

    buffer.setText("a = html ` <b>c${def()}e${f}g</b> `");
    const languageMode = attachLanguageMode(buffer, jsGrammar);
    await languageMode.ready;

    editor.setCursorBufferPosition({
      row: 0,
      column: buffer.getText().indexOf("ef()"),
    });
    editor.selectLargerSyntaxNode();
    assert.equal(editor.getSelectedText(), "def");
    editor.selectLargerSyntaxNode();
    assert.equal(editor.getSelectedText(), "def()");
    editor.selectLargerSyntaxNode();
    assert.equal(editor.getSelectedText(), "${def()}");
    editor.selectLargerSyntaxNode();
    assert.equal(editor.getSelectedText(), "c${def()}e${f}g");
    editor.selectLargerSyntaxNode();
    assert.equal(editor.getSelectedText(), "<b>c${def()}e${f}g</b>");
    editor.selectLargerSyntaxNode();
    assert.equal(editor.getSelectedText(), "<b>c${def()}e${f}g</b> ");
    editor.selectLargerSyntaxNode();
    assert.equal(editor.getSelectedText(), "` <b>c${def()}e${f}g</b> `");
    editor.selectLargerSyntaxNode();
    assert.equal(editor.getSelectedText(), "html ` <b>c${def()}e${f}g</b> `");
  });
});
