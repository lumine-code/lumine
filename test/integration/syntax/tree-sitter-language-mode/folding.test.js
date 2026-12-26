const { it, beforeEach } = require("node:test");
const assert = require("node:assert/strict");
const dedent = require("dedent");
const { Point, Range } = require("../../../../src/buffer/text-buffer");
const {
  useGrammars,
  attachLanguageMode,
  openEditor,
  scm,
  javascript,
  html,
} = require("../../../helpers/tree-sitter-language-mode");

const createGrammar = useGrammars();
let editor, buffer;
beforeEach(async () => {
  editor = await openEditor();
  buffer = editor.getBuffer();
});
it("bounds eager fold queries after a whole replacement and refreshes distant folds on demand", async (t) => {
  const grammar = createGrammar(javascript);
  await grammar.setQueryForTest("foldsQuery", "(statement_block) @fold");
  const prefix = Array.from({ length: 1200 }, (_, index) => `const x${index} = ${index};`).join(
    "\n",
  );
  buffer.setText(`${prefix}\nif (ready) {\n  run();\n}\n`);
  const languageMode = attachLanguageMode(buffer, grammar);
  await languageMode.ready;
  assert.notEqual(languageMode.getFoldRangeForRow(1200), null);
  assert.equal(languageMode.isFoldableAtRow(1200), true);

  const captures = t.mock.method(languageMode.rootLanguageLayer.queries.foldsQuery, "captures");
  buffer.setText(`${prefix}\nconst ready = false;\nrun();\n// done\n`);
  await languageMode.atTransactionEnd();
  // Eager warming may yield its budget to visible highlighting. A gutter
  // request still resolves a bounded local fold window immediately.
  languageMode.isFoldableAtRowForRendering(0);
  assert.notEqual(captures.mock.callCount(), 0);
  for (const [, options] of globalThis.callArgs(captures)) {
    assert.ok(options.endPosition.row - options.startPosition.row <= 400);
  }
  assert.equal(languageMode.getFoldRangeForRow(1200), null);
  assert.equal(languageMode.isFoldableAtRow(1200), false);

  buffer.setText(`${prefix}\nif (next) {\n  run();\n}\n`);
  await languageMode.atTransactionEnd();
  const distant = languageMode.getFoldRangeForRow(1200);
  assert.notEqual(distant, null);
  assert.equal(distant.start.row, 1200);
  assert.equal(languageMode.isFoldableAtRow(1200), true);
});

it("reuses an empty fold boundary cache until the syntax tree is replaced", async (t) => {
  const grammar = createGrammar(javascript);
  await grammar.setQueryForTest("foldsQuery", "(statement_block) @fold");
  buffer.setText("const first = 1;\nconst second = 2;");
  const languageMode = attachLanguageMode(buffer, grammar);
  await languageMode.ready;

  const layer = languageMode.rootLanguageLayer;
  const foldResolver = layer.foldResolver;
  const captures = t.mock.method(layer.queries.foldsQuery, "captures");
  const range = new Range([0, 0], [1, 0]);
  foldResolver.reset();

  foldResolver.prefillFoldCache(range);
  foldResolver.prefillFoldCache(range);

  assert.equal(captures.mock.callCount(), 1);
  assert.equal(foldResolver.boundaries.begin.key, undefined);
  assert.equal(foldResolver.boundariesTree, layer.tree);

  const originalTree = layer.tree;
  const replacementTree = languageMode.parse(languageMode.rootLanguage, null, null);
  try {
    layer.tree = replacementTree;
    foldResolver.prefillFoldCache(range);

    assert.equal(captures.mock.callCount(), 2);
    assert.equal(foldResolver.boundariesTree, replacementTree);
  } finally {
    foldResolver.reset();
    layer.tree = originalTree;
    assert.equal(replacementTree.rootNode.text, originalTree.rootNode.text);
  }
});

it("continues reusing a nonempty fold boundary cache for the same tree", async (t) => {
  const grammar = createGrammar(javascript);
  await grammar.setQueryForTest("foldsQuery", "(statement_block) @fold");
  buffer.setText("if (ready) {\n  run();\n}");
  const languageMode = attachLanguageMode(buffer, grammar);
  await languageMode.ready;

  const layer = languageMode.rootLanguageLayer;
  const foldResolver = layer.foldResolver;
  const captures = t.mock.method(layer.queries.foldsQuery, "captures");
  const range = new Range([0, 0], [1, 0]);
  foldResolver.reset();

  foldResolver.prefillFoldCache(range);
  foldResolver.prefillFoldCache(range);

  assert.equal(captures.mock.callCount(), 1);
  assert.notEqual(foldResolver.boundaries.begin.key, undefined);
  assert.equal(foldResolver.boundariesTree, layer.tree);
});

it("finds a containing fold without querying every preceding row", async (t) => {
  const grammar = createGrammar(javascript);
  await grammar.setQueryForTest("foldsQuery", "(statement_block) @fold");
  buffer.setText(
    Array.from({ length: 2000 }, (_, index) => `const x${index} = ${index};`).join("\n"),
  );
  const languageMode = attachLanguageMode(buffer, grammar);
  await languageMode.ready;
  t.mock.method(languageMode, "getFoldRangeForRow");

  assert.equal(languageMode.getFoldableRangeContainingPoint(new Point(1999, 0)), null);
  assert.equal(languageMode.getFoldRangeForRow.mock.callCount(), 0);
});

it("can fold nodes that start and end with specified tokens", async () => {
  const grammar = createGrammar(javascript);

  await grammar.setQueryForTest(
    "foldsQuery",
    `
      [
        (statement_block)
        (switch_body)
        (class_body)
        (object)
        (formal_parameters)
      ] @fold
      `,
  );

  buffer.setText(dedent`
        module.exports =
        class A {
          getB (c,
                d,
                e) {
            return this.f(g)
          }
        }
      `);

  const languageMode = attachLanguageMode(buffer, grammar);
  await languageMode.ready;

  assert.equal(editor.isFoldableAtBufferRow(0), false);
  assert.equal(editor.isFoldableAtBufferRow(1), true);
  assert.equal(editor.isFoldableAtBufferRow(2), true);
  assert.equal(editor.isFoldableAtBufferRow(3), false);
  assert.equal(editor.isFoldableAtBufferRow(4), true);
  assert.equal(editor.isFoldableAtBufferRow(5), false);

  editor.foldBufferRow(2);
  assert.equal(
    editor.displayLayer.getText(),
    dedent`
        module.exports =
        class A {
          getB (c,…) {
            return this.f(g)
          }
        }
      `,
  );

  editor.foldBufferRow(4);
  assert.equal(
    editor.displayLayer.getText(),
    dedent`
        module.exports =
        class A {
          getB (c,…) {…}
        }
      `,
  );
});

it("folds entire buffer rows when necessary to keep words on separate lines", async () => {
  const grammar = createGrammar(javascript);

  await grammar.setQueryForTest(
    "foldsQuery",
    `
      [
        (switch_body)
        (class_body)
        (object)
        (formal_parameters)
      ] @fold

      ((if_statement
        consequence: (statement_block) @fold)
        (#set! fold.offsetEnd -1))

      (else_clause (statement_block) @fold)

      (statement_block) @fold
      `,
  );

  buffer.setText(dedent`
        if (a) {
          b
        } else if (c) {
          d
        } else {
          e
        }
      `);

  const languageMode = attachLanguageMode(buffer, grammar);
  await languageMode.ready;

  // NOTE: I had to decrement all the line numbers to get this test to
  // pass, but that matches up with my expectations just from experimenting
  // in the editor. I have no idea how the `TreeSitterLanguageMode` specs
  // get this to pass with the wrong line numbers.

  // Avoid bringing the `else if...` up onto the same screen line as the
  // preceding `if`.
  editor.foldBufferRow(0);
  editor.foldBufferRow(2);
  assert.equal(
    editor.displayLayer.getText(),
    dedent`
        if (a) {…
        } else if (c) {…
        } else {
          e
        }
      `,
  );

  // It's ok to bring the final `}` onto the same screen line as the
  // preceding `else`.
  editor.foldBufferRow(4);
  assert.equal(
    editor.displayLayer.getText(),
    dedent`
        if (a) {…
        } else if (c) {…
        } else {…}
      `,
  );
});

it("can fold nodes of specified types", async () => {
  const grammar = createGrammar(javascript);

  await grammar.setQueryForTest(
    "foldsQuery",
    `
      (jsx_element
        (jsx_opening_element ">" @fold)
        (#set! fold.endAt parent.parent.lastChild.startPosition)
        (#set! fold.offsetEnd -1)
      )

      (jsx_element
        (jsx_opening_element) @fold
        (#set! fold.endAt lastChild.previousSibling.endPosition))

      ((jsx_self_closing_element) @fold
        (#set! fold.endAt lastChild.startPosition))
      `,
  );

  buffer.setText(dedent`
        const element1 = <Element
          className='submit'
          id='something' />

        const element2 = <Element>
          <span>hello</span>
          <span>world</span>
        </Element>
      `);

  const languageMode = attachLanguageMode(buffer, grammar);
  await languageMode.ready;

  assert.equal(editor.isFoldableAtBufferRow(0), true);
  assert.equal(editor.isFoldableAtBufferRow(1), false);
  assert.equal(editor.isFoldableAtBufferRow(2), false);
  assert.equal(editor.isFoldableAtBufferRow(3), false);
  assert.equal(editor.isFoldableAtBufferRow(4), true);
  assert.equal(editor.isFoldableAtBufferRow(5), false);

  editor.foldBufferRow(0);
  assert.equal(
    editor.displayLayer.getText(),
    dedent`
        const element1 = <Element…/>

        const element2 = <Element>
          <span>hello</span>
          <span>world</span>
        </Element>
      `,
  );

  editor.foldBufferRow(4);
  assert.equal(
    editor.displayLayer.getText(),
    dedent`
        const element1 = <Element…/>

        const element2 = <Element>…
        </Element>
      `,
  );
});

it("updates its fold cache properly when `fold.invalidateOnChange` is specified", async () => {
  const grammar = createGrammar(html);

  await grammar.setQueryForTest(
    "foldsQuery",
    scm`
        (element
          (start_tag
            (tag_name) @_IGNORE_
             ">" @fold)
          (#set! fold.endAt parent.parent.lastNamedChild.startPosition)
          (#set! fold.adjustToEndOfPreviousRow true)
        )

        (element
          (start_tag
            (tag_name) @_IGNORE_) @fold
          (#set! fold.invalidateOnChange true)
          (#set! fold.endAt lastChild.startPosition)
          (#set! fold.adjustToEndOfPreviousRow true))
      `,
  );

  // This is almost the exact scenario that created the need for this
  // predicate. Since we use `adjustToEndOfPreviousRow`, this fold won't be
  // valid in the below scenario because it'd start and end on row 0.
  buffer.setText(dedent`
        <div
          foo="bar">
          <span>hello</span>
          <span>world</span>
        </div>
      `);

  const languageMode = attachLanguageMode(buffer, grammar);
  await languageMode.ready;

  assert.equal(editor.isFoldableAtBufferRow(0), false);
  assert.equal(editor.isFoldableAtBufferRow(1), true);
  assert.equal(editor.isFoldableAtBufferRow(2), false);
  assert.equal(editor.isFoldableAtBufferRow(3), false);
  assert.equal(editor.isFoldableAtBufferRow(4), false);

  editor.setCursorBufferPosition([1, 11]);
  editor.insertText("\n");
  await languageMode.atTransactionEnd();

  // It's only after we make this edit — and `start_tag` ends on row 2
  // instead of row 1 — that the fold becomes valid, since now the fold
  // range will start at row 0 and end at row 1. But without
  // `fold.invalidateOnChange`, we wouldn't know that the change on line 1
  // could have any effect on whether row 0 was foldable.
  assert.equal(
    editor.getText(),
    dedent`
        <div
          foo="bar"
        >
          <span>hello</span>
          <span>world</span>
        </div>
      `,
  );

  assert.equal(editor.isFoldableAtBufferRow(0), true);
  assert.equal(editor.isFoldableAtBufferRow(1), false);
  assert.equal(editor.isFoldableAtBufferRow(2), true);
  assert.equal(editor.isFoldableAtBufferRow(3), false);
  assert.equal(editor.isFoldableAtBufferRow(4), false);
});

it("understands custom predicates", async () => {
  const grammar = createGrammar(html);

  await grammar.setQueryForTest(
    "foldsQuery",
    scm`
        ((element
          (start_tag
            (tag_name) @_IGNORE_.tag)) @_IGNORE_.element
            (#eq? @_IGNORE_.tag "div")
            (#set! isDiv true))

        ; Make self-closing elements foldable only when they're ancestors of
        ; DIVs. This is a very silly thing to do.
        ((element
          (start_tag
            (tag_name) @_IGNORE_) @fold)
          (#match? @_IGNORE_ "^(area|base|br|col|embed|hr|img|input|keygen|link|meta|param|source|track|wbr)$")
          (#set! test.descendantOfNodeWithData "isDiv")
          (#set! capture.final)
        )

      `,
  );

  buffer.setText(dedent`
        <img
          foo="bar"
          baz="thud"
          troz="zort"
        >

        <div>
          <img
            foo="bar"
            baz="thud"
            troz="zort"
          >
        </div>
      `);

  const languageMode = attachLanguageMode(buffer, grammar);
  await languageMode.ready;

  assert.equal(editor.isFoldableAtBufferRow(0), false);
  assert.equal(editor.isFoldableAtBufferRow(7), true);
});

it("can fold entire nodes when no start or end parameters are specified", async () => {
  const grammar = createGrammar(javascript);

  await grammar.setQueryForTest(
    "foldsQuery",
    `
      ((comment) @fold
        (#set! fold.endAt endPosition)
        (#set! fold.adjustEndColumn 0))
      `,
  );

  buffer.setText(dedent`
        /**
         * Important
         */
        const x = 1 /*
          Also important
        */
      `);

  const languageMode = attachLanguageMode(buffer, grammar);
  await languageMode.ready;

  assert.equal(editor.isFoldableAtBufferRow(0), true);
  assert.equal(editor.isFoldableAtBufferRow(1), false);
  assert.equal(editor.isFoldableAtBufferRow(2), false);
  assert.equal(editor.isFoldableAtBufferRow(3), true);
  assert.equal(editor.isFoldableAtBufferRow(4), false);

  editor.foldBufferRow(0);
  assert.equal(
    editor.displayLayer.getText(),
    dedent`
        /**… */
        const x = 1 /*
          Also important
        */
      `,
  );

  editor.foldBufferRow(3);
  assert.equal(
    editor.displayLayer.getText(),
    dedent`
        /**… */
        const x = 1 /*…*/
      `,
  );
});
