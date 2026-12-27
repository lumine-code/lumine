const { describe, beforeEach, it } = require("node:test");
const assert = require("node:assert/strict");
const Service = require("../../../src/syntax/worker/service");
const WorkerMode = require("../../../src/syntax/tree-sitter/worker-language-mode");
const InlineMode = require("../../../src/syntax/tree-sitter/language-mode");

describe("Duplicated line presentation with worker syntax", () => {
  beforeEach(async () => {
    await lumine.packages.activatePackage("language-python");
  });

  const source = 'def calculate(value):\n    result = value + 42\n    return "hello"\n';
  const many = Array.from({ length: 128 }, (_, i) => 2 * i);
  for (const scenario of [
    {
      name: "independent cursors across a batch of CRLF lines",
      text: many.map((row) => `value_${row} = ${row}\r\nprint("next")\r\n`).join(""),
      rows: many,
      order: [...many.flatMap((row) => [row, row, row + 1]), many.length * 2],
    },
    { name: "an indented line", text: source, rows: [1], order: [0, 1, 1, 2, 3] },
    { name: "the first line", text: source, rows: [0], order: [0, 0, 1, 2, 3] },
    {
      name: "the last line without a newline",
      text: source.trimEnd(),
      rows: [2],
      order: [0, 1, 2, 2],
    },
    {
      name: "CRLF lines",
      text: source.replaceAll("\n", "\r\n"),
      rows: [1],
      order: [0, 1, 1, 2, 3],
    },
    { name: "multiple cursors", text: source, rows: [0, 2], order: [0, 0, 1, 2, 2, 3] },
    {
      name: "a selected block",
      text: source,
      selection: [
        [1, 0],
        [3, 0],
      ],
      order: [0, 1, 2, 1, 2, 3],
    },
    {
      name: "a delimiter that changes the following context",
      text: 'value = """\ntext\n"""\nprint(42)\n',
      rows: [2],
      order: [0, 1, 2, 2, 3, 4],
    },
  ]) {
    it(`retains copied colors immediately for ${scenario.name} and replaces them with verified syntax`, async () => {
      const service = new Service(lumine.grammars);
      const editor = lumine.workspace.buildTextEditor();
      const grammar = lumine.grammars.grammarForScopeName("source.python");
      editor.setText(scenario.text);
      const mode = new WorkerMode({ buffer: editor.getBuffer(), grammar, service });
      editor.getBuffer().setLanguageMode(mode);
      const paint = (view) =>
        Array.from({ length: view.getLineCount() }, (_, row) =>
          view.tokensForScreenRow(row, { highlightingOwner: view }),
        );
      const settle = async () => {
        await editor.whenGrammarSettled();
        mode.requestHighlighting(editor, [[0, editor.getLastBufferRow()]]);
        await mode.refresh();
      };
      const compareFresh = async () => {
        await settle();
        const fresh = lumine.workspace.buildTextEditor();
        try {
          fresh.setText(editor.getText());
          fresh.getBuffer().setLanguageMode(
            new InlineMode({
              buffer: fresh.getBuffer(),
              grammar,
              grammars: lumine.grammars,
              config: lumine.config,
            }),
          );
          fresh
            .getBuffer()
            .getLanguageMode()
            .requestHighlighting(fresh, [[0, fresh.getLastBufferRow()]]);
          await fresh.whenGrammarSettled();
          assert.deepEqual(paint(editor), paint(fresh));
        } finally {
          fresh.destroy();
        }
      };
      try {
        await settle();
        const before = paint(editor);
        if (scenario.selection) editor.setSelectedBufferRange(scenario.selection);
        else
          editor.setSelectedBufferRanges(
            scenario.rows.map((row) => [
              [row, 0],
              [row, 0],
            ]),
          );
        editor.duplicateLines();
        // No await: a fast worker cannot hide an uncolored intermediate frame.
        const immediate = paint(editor);
        assert.deepEqual(
          immediate,
          scenario.order.map((row) => before[row]),
        );
        editor.undo();
        assert.deepEqual(paint(editor), before);
        editor.redo();
        assert.deepEqual(paint(editor), immediate);
        await compareFresh();
        editor.undo();
        await compareFresh();
        assert.equal(editor.getText(), scenario.text);
        editor.redo();
        await compareFresh();
      } finally {
        editor.destroy();
        await service.dispose();
      }
    });
  }
});
