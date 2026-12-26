const { describe, it, beforeEach } = require("node:test");
const assert = require("node:assert/strict");
const dedent = require("dedent");
const { Range } = require("../../../../src/buffer/text-buffer");
const {
  useGrammars,
  attachLanguageMode,
  openEditor,
  HTML_TEMPLATE_LITERAL_INJECTION_POINT,
  javascript,
  html,
  python,
} = require("../../../helpers/tree-sitter-language-mode");

const createGrammar = useGrammars();
let editor, buffer;
beforeEach(async () => {
  editor = await openEditor();
  buffer = editor.getBuffer();
});
it("invalidates the fold cache for an edit confined to one row", async (t) => {
  const grammar = createGrammar(javascript);
  const languageMode = attachLanguageMode(buffer, grammar);
  await languageMode.ready;
  buffer.setText("const value = 1;\n");
  await languageMode.atTransactionEnd();
  languageMode.isFoldableCache.set(0, true);
  t.mock.method(languageMode, "prefillFoldCache", () => {});
  languageMode.emitFoldUpdate(new Range([0, 2], [0, 3]));
  assert.equal(languageMode.isFoldableCache.get(0), undefined);
  assert.equal(languageMode.isFoldableAtRow(0), false);
});

it("updates fold locations when the buffer changes", async () => {
  const grammar = createGrammar(javascript);

  await grammar.setQueryForTest(
    "foldsQuery",
    `
        [
          (switch_body)
          (class_body)
          (object)
          (formal_parameters)
          (statement_block) @fold
        ] @fold
      `,
  );

  buffer.setText(dedent`
        class A {
          // a
          constructor (b) {
            this.b = b
          }
        }
      `);

  const languageMode = attachLanguageMode(buffer, grammar);
  await languageMode.ready;
  languageMode.isFoldableCache = new Map();

  assert.equal(languageMode.isFoldableAtRow(0), true);
  assert.equal(languageMode.isFoldableAtRow(1), false);
  assert.equal(languageMode.isFoldableAtRow(2), true);
  assert.equal(languageMode.isFoldableAtRow(3), false);
  assert.equal(languageMode.isFoldableAtRow(4), false);

  buffer.insert([0, 0], "\n");

  assert.equal(languageMode.isFoldableAtRow(0), false);
  assert.equal(languageMode.isFoldableAtRow(1), true);
  assert.equal(languageMode.isFoldableAtRow(2), false);
  assert.equal(languageMode.isFoldableAtRow(3), true);
  assert.equal(languageMode.isFoldableAtRow(4), false);
});

describe("when folding a node that ends with a line break", () => {
  it("ends the fold at the end of the previous line", async () => {
    const grammar = createGrammar(python);

    await grammar.setQueryForTest(
      "foldsQuery",
      `
        ([
          (function_definition)
          (class_definition)

          (while_statement)
          (for_statement)
          (with_statement)
          (try_statement)
          (match_statement)

          (elif_clause)
          (else_clause)
          (case_clause)

          (import_from_statement)
          (parameters)
          (argument_list)

          (parenthesized_expression)
          (generator_expression)
          (list_comprehension)
          (set_comprehension)
          (dictionary_comprehension)

          (tuple)
          (list)
          (set)
          (dictionary)

          (string)
        ] @fold (#set! fold.endAt endPosition))

        `,
    );

    buffer.setText(dedent`
          def ab():
            print 'a'
            print 'b'

          def cd():
            print 'c'
            print 'd'
        `);

    let languageMode = attachLanguageMode(buffer, grammar);
    await languageMode.ready;

    editor.foldBufferRow(0);

    assert.equal(
      editor.displayLayer.getText(),
      dedent`
          def ab():…

          def cd():
            print 'c'
            print 'd'
        `,
    );
  });
});

it("folds code in injected languages", async () => {
  const htmlGrammar = createGrammar(html);

  await htmlGrammar.setQueryForTest(
    "foldsQuery",
    `
        [(element) (script_element)] @fold
      `,
  );

  const jsGrammar = createGrammar(javascript);

  await jsGrammar.setQueryForTest(
    "foldsQuery",
    `
        (template_string) @fold
        ((arguments) @fold
          (#set! fold.adjustEndColumn 0)
          (#set! fold.offsetEnd -1))
      `,
  );

  jsGrammar.addInjectionPoint(HTML_TEMPLATE_LITERAL_INJECTION_POINT);

  lumine.grammars.addGrammar(htmlGrammar);

  buffer.setText(
    `a = html \`
            <div>
              c\${def(
                1,
                2,
                3,
              )}e\${f}g
            </div>
          \`
        `,
  );
  const languageMode = attachLanguageMode(buffer, jsGrammar);
  await languageMode.ready;

  editor.foldBufferRow(2);
  assert.equal(
    editor.displayLayer.getText(),
    `a = html \`
            <div>
              c\${def(…
              )}e\${f}g
            </div>
          \`
        `,
  );

  editor.foldBufferRow(1);
  assert.equal(
    editor.displayLayer.getText(),
    `a = html \`
            <div>…</div>
          \`
        `,
  );

  editor.foldBufferRow(0);
  assert.equal(
    editor.displayLayer.getText(),
    `a = html \`…\`
        `,
  );
});
