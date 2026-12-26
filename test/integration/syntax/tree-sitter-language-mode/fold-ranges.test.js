const { it, beforeEach } = require("node:test");
const assert = require("node:assert/strict");
const dedent = require("dedent");
const {
  useGrammars,
  attachLanguageMode,
  openEditor,
  javascript,
  html,
  python,
  cLanguage,
} = require("../../../helpers/tree-sitter-language-mode");

const createGrammar = useGrammars();
let editor, buffer;
beforeEach(async () => {
  editor = await openEditor();
  buffer = editor.getBuffer();
});
it("folds between arbitrary points in the buffer with @fold.start and @fold.end markers", async () => {
  const grammar = createGrammar(cLanguage);

  await grammar.setQueryForTest(
    "foldsQuery",
    `
      ["#ifndef" "#ifdef" "#elif" "#else"] @fold.start
      ["#elif" "#else" "#endif"] @fold.end
      `,
  );

  buffer.setText(dedent`
        #ifndef FOO_H_
        #define FOO_H_

        #ifdef _WIN32

        #include <windows.h>
        const char *path_separator = "\\";

        #elif defined MACOS

        #include <carbon.h>
        const char *path_separator = "/";

        #else

        #include <dirent.h>
        const char *path_separator = "/";

        #endif

        #endif
      `);

  const languageMode = attachLanguageMode(buffer, grammar);
  await languageMode.ready;

  assert.equal(editor.isFoldableAtBufferRow(0), true);

  editor.foldBufferRow(3);
  assert.equal(
    editor.displayLayer.getText(),
    dedent`
        #ifndef FOO_H_
        #define FOO_H_

        #ifdef _WIN32…
        #elif defined MACOS

        #include <carbon.h>
        const char *path_separator = "/";

        #else

        #include <dirent.h>
        const char *path_separator = "/";

        #endif

        #endif
      `,
  );

  editor.foldBufferRow(8);
  assert.equal(
    editor.displayLayer.getText(),
    dedent`
        #ifndef FOO_H_
        #define FOO_H_

        #ifdef _WIN32…
        #elif defined MACOS…
        #else

        #include <dirent.h>
        const char *path_separator = "/";

        #endif

        #endif
      `,
  );

  editor.foldBufferRow(0);
  assert.equal(
    editor.displayLayer.getText(),
    dedent`
        #ifndef FOO_H_…
        #endif
      `,
  );

  console.time("folding all");
  editor.foldAllAtIndentLevel(1);
  console.timeEnd("folding all");
  assert.equal(
    editor.displayLayer.getText(),
    dedent`
        #ifndef FOO_H_
        #define FOO_H_

        #ifdef _WIN32…
        #elif defined MACOS…
        #else…
        #endif

        #endif
      `,
  );
});

it("allows fold adjustments to be applied to @fold.end markers", async () => {
  const grammar = createGrammar(cLanguage);

  // In addition to nudging the fold ending position forward one character,
  // it also precludes the automatic “adjust to end of previous line”
  // behavior. So the fold will expand by one row and one column.
  await grammar.setQueryForTest(
    "foldsQuery",
    `
      ["#ifndef" "#ifdef" "#elif" "#else"] @fold.start
      (["#elif" "#else" "#endif"] @fold.end
       (#set! fold.offsetEnd 1))
      `,
  );

  buffer.setText(dedent`
        #ifndef FOO_H_
        #define FOO_H_

        #ifdef _WIN32

        #include <windows.h>
        const char *path_separator = "\\";

        #elif defined MACOS

        #include <carbon.h>
        const char *path_separator = "/";

        #else

        #include <dirent.h>
        const char *path_separator = "/";

        #endif

        #endif
      `);

  const languageMode = attachLanguageMode(buffer, grammar);
  await languageMode.ready;

  assert.equal(editor.isFoldableAtBufferRow(0), true);

  editor.foldBufferRow(3);
  assert.equal(
    editor.displayLayer.getText(),
    dedent`
        #ifndef FOO_H_
        #define FOO_H_

        #ifdef _WIN32…elif defined MACOS

        #include <carbon.h>
        const char *path_separator = "/";

        #else

        #include <dirent.h>
        const char *path_separator = "/";

        #endif

        #endif
      `,
  );
});

it("does not fold when the start and end parameters match the same child", async () => {
  const grammar = createGrammar(html);

  await grammar.setQueryForTest(
    "foldsQuery",
    `
        (element) @fold
      `,
  );

  buffer.setText(dedent`
        <head>
        <meta name='key-1' content='value-1'>
        <meta name='key-2' content='value-2'>
        </head>
      `);

  const languageMode = attachLanguageMode(buffer, grammar);
  await languageMode.ready;

  // Void elements have only one child
  assert.equal(editor.isFoldableAtBufferRow(1), false);
  assert.equal(editor.isFoldableAtBufferRow(2), false);

  editor.foldBufferRow(0);
  assert.equal(
    editor.displayLayer.getText(),
    dedent`
        <head>…</head>
      `,
  );
});

it("does not enumerate redundant folds", async () => {
  const grammar = createGrammar(javascript);

  await grammar.setQueryForTest(
    "foldsQuery",
    `
        (statement_block) @fold
        (object) @fold
      `,
  );

  // This odd way of formatting code produces a scenario where two folds
  // would start on the same line. The second of the two folds would never
  // be seen when toggling the fold on that line, so we shouldn't treat it
  // as a valid fold for any other purpose.
  buffer.setText(dedent`
        if (foo) {results.push({
          bar: 'baz'
        })}
      `);

  const languageMode = attachLanguageMode(buffer, grammar);
  await languageMode.ready;

  let ranges = languageMode.getFoldableRanges();
  assert.equal(ranges.length, 1);
});

it("is not flummoxed by redundant folds when performing foldAllAtIndentLevel", async () => {
  const grammar = createGrammar(javascript);

  await grammar.setQueryForTest(
    "foldsQuery",
    `
        (statement_block) @fold
        (object) @fold
      `,
  );

  buffer.setText(dedent`
        function foo() {
          if (true) {
            if (foo) {results.push({
              bar: 'baz'
            })}
          }
        }

        function bar() {
          if (false) {
            // TODO
          }
        }
      `);

  const languageMode = attachLanguageMode(buffer, grammar);
  await languageMode.ready;

  editor.foldAllAtIndentLevel(1);
  assert.equal(
    editor.displayLayer.getText(),
    dedent`
        function foo() {
          if (true) {…}
        }

        function bar() {
          if (false) {…}
        }
      `,
  );

  buffer.setText(dedent`
        function foo() {
          if (true) {
            if (foo) {
            results.push({
              bar: 'baz'
            })}
          }
        }

        function bar() {
          if (false) {
            // TODO
          }
        }
      `);
  await languageMode.atTransactionEnd();

  editor.foldAllAtIndentLevel(1);
  assert.equal(
    editor.displayLayer.getText(),
    dedent`
        function foo() {
          if (true) {…}
        }

        function bar() {
          if (false) {…}
        }
      `,
  );
});

it("can handle folds that share boundaries with other folds", async () => {
  const grammar = createGrammar(python);
  const languageMode = attachLanguageMode(buffer, grammar);

  buffer.setText(dedent`
        class Example:
            def get_dimension_values(self):
                while True:
                    do_something()

            def wont_fold(self):
                pass
      `);
  await languageMode.ready;

  editor.foldAllAtIndentLevel(1);

  assert.equal(
    editor.displayLayer.getText(),
    dedent`
        class Example:
            def get_dimension_values(self):…

            def wont_fold(self):…
      `,
  );
});

it("can target named vs anonymous nodes as fold boundaries", async () => {
  const grammar = createGrammar(python, { injectionNames: ["py", "python"] });

  await grammar.setQueryForTest(
    "foldsQuery",
    `
        ((if_statement
          alternative: [(elif_clause) (else_clause)]) @fold
          (#set! fold.endAt firstNamedChild.nextNamedSibling.nextNamedSibling.startPosition)
          (#set! fold.offsetEnd -1))

        ((elif_clause
          consequence: (block)) @fold
          (#set! fold.endAt endPosition))

        ((else_clause) @fold
          (#set! fold.endAt endPosition))

        (if_statement) @fold
      `,
  );

  buffer.setText(dedent`
        if a:
          b
        elif c:
          d
        else:
          e
      `);

  const languageMode = attachLanguageMode(buffer, grammar);
  await languageMode.ready;

  assert.equal(
    languageMode.tree.rootNode.toString(),
    "(module (if_statement condition: (identifier) consequence: (block " +
      "(identifier)) " +
      "alternative: (elif_clause condition: (identifier) consequence: (block " +
      "(identifier))) " +
      "alternative: (else_clause body: (block " +
      "(identifier)))))",
  );

  editor.foldBufferRow(2);
  assert.equal(
    editor.displayLayer.getText(),
    dedent`
        if a:
          b
        elif c:…
        else:
          e
      `,
  );

  editor.foldBufferRow(4);
  assert.equal(
    editor.displayLayer.getText(),
    dedent`
        if a:
          b
        elif c:…
        else:…
      `,
  );
});
