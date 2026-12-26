const { describe, it, beforeEach } = require("node:test");
const assert = require("node:assert/strict");
const dedent = require("dedent");
const {
  useGrammars,
  attachLanguageMode,
  openEditor,
  HTML_TEMPLATE_LITERAL_INJECTION_POINT,
  SCRIPT_TAG_INJECTION_POINT,
  javascript,
  html,
} = require("../../../helpers/tree-sitter-language-mode");

const createGrammar = useGrammars();
describe(".suggestedIndentForBufferRow", () => {
  let editor;

  describe("javascript", () => {
    beforeEach(async () => {
      editor = await lumine.workspace.open("sample.js", { autoIndent: false });
      await lumine.packages.activatePackage("language-javascript");
      await editor.getBuffer().getLanguageMode().ready;
    });

    for (const [title, showInvisibles] of [
      ["bases indentation off of the previous non-blank line", false],
      ["does not take invisibles into account", true],
    ]) {
      it(title, () => {
        if (showInvisibles) editor.update({ showInvisibles });
        for (const [row, indent] of [
          [0, 0],
          [1, 1],
          [2, 2],
          [5, 3],
          [7, 2],
          [9, 1],
          [11, 1],
        ]) {
          assert.equal(editor.suggestedIndentForBufferRow(row), indent, `row ${row}`);
        }
      });
    }
  });

  describe("css", () => {
    beforeEach(async () => {
      editor = await lumine.workspace.open("css.css", { autoIndent: true });
      await lumine.packages.activatePackage("language-source");
      await lumine.packages.activatePackage("language-css");
      await editor.getBuffer().getLanguageMode().ready;
    });

    it("does not return negative values (regression)", async () => {
      editor.setText(".test {\npadding: 0;\n}");
      await editor.getBuffer().getLanguageMode().atTransactionEnd();
      assert.equal(editor.suggestedIndentForBufferRow(2), 0);

      editor.setText("@media screen {\n  .test {\n    padding: 0;\n  }\n}");
      await editor.getBuffer().getLanguageMode().atTransactionEnd();
      assert.equal(editor.suggestedIndentForBufferRow(3), 1);
    });
  });
});

describe(".suggestedIndentForBufferRows", () => {
  // A script starts in the HTML grammar. Its closing tag needs the initial
  // JavaScript indentation followed by HTML dedentation.
  for (const [title, text, expected] of [
    [
      "works correctly when straddling an injection boundary",
      dedent`
      <script>
        let foo;
        if (foo) {
          debug(true);
        }
      </script>
    `,
      [0, 1, 1, 2, 1, 0],
    ],
    [
      "works correctly when straddling an injection boundary, even in the presence of whitespace",
      dedent`
      <html>
        <head>
          <script>
            let foo;
            if (foo) {
              debug(true);
            }
          </script>
        </head>
      </html>
    `,
      [0, 1, 2, 3, 3, 4, 3, 2, 1, 0],
    ],
  ]) {
    it(title, async () => {
      const editor = await openEditor();
      const buffer = editor.getBuffer();
      await lumine.packages.activatePackage("language-javascript");
      const jsGrammar = createGrammar(javascript);
      jsGrammar.addInjectionPoint(HTML_TEMPLATE_LITERAL_INJECTION_POINT);
      const htmlGrammar = createGrammar(html);
      htmlGrammar.addInjectionPoint(SCRIPT_TAG_INJECTION_POINT);
      lumine.grammars.addGrammar(jsGrammar);
      lumine.grammars.addGrammar(htmlGrammar);
      buffer.setText(text);
      const languageMode = attachLanguageMode(buffer, htmlGrammar);
      await languageMode.ready;
      const map = languageMode.suggestedIndentForBufferRows(
        0,
        expected.length - 1,
        editor.getTabLength(),
      );
      assert.deepEqual([...map.values()], expected);
    });
  }
});
