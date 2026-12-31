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
  const batches = [7, 8, 127, 128].map((count) => {
    const rows = Array.from({ length: count }, (_, i) => 2 * i);
    return {
      name: count + " independent cursors across CRLF lines",
      text: rows.map((row) => `value_${row} = ${row}\r\nprint("next")\r\n`).join(""),
      rows,
      order: [...rows.flatMap((row) => [row, row, row + 1]), rows.length * 2],
      batchSize: count >= 8 ? count : 0,
    };
  });
  for (const scenario of [
    ...batches,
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
    it(`retains copied colors immediately for ${scenario.name} and replaces them with verified syntax`, async (t) => {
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
      const compareFresh = async (phase) => {
        await settle();
        const fresh = lumine.workspace.buildTextEditor();
        try {
          fresh.setText(editor.getText());
          const reference = new InlineMode({
            buffer: fresh.getBuffer(),
            grammar,
            grammars: lumine.grammars,
            config: lumine.config,
            // A runner pause must not turn a reference tile into plain text.
            // The worker under test keeps its real query deadlines.
            queryBudget: { now: () => 0 },
          });
          fresh.getBuffer().setLanguageMode(reference);
          assert.ok(await fresh.whenGrammarSettled(), "reference grammar settled");
          reference.requestHighlighting(fresh, [[0, fresh.getLastBufferRow()]]);
          await reference.presentation.flush();
          for (const tile of reference.highlightCache.snapshots)
            assert.equal(tile.quality, "exact", `reference row ${tile.start.row}: ${tile.reason}`);
          const actual = paint(editor);
          const expected = paint(fresh);
          assert.equal(actual.length, expected.length, phase);
          for (let row = 0; row < expected.length; row++)
            assert.deepEqual(actual[row], expected[row], `${phase} at row ${row}`);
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
        const batch = t.mock.method(mode, "bufferDidChangeBatch");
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
        if (scenario.batchSize !== undefined) {
          assert.deepEqual(
            batch.mock.calls.map(({ arguments: args }) => args[1]),
            scenario.batchSize ? Array(3).fill(scenario.batchSize) : [],
          );
        }
        await compareFresh("duplicate");
        editor.undo();
        await compareFresh("undo");
        assert.equal(editor.getText(), scenario.text);
        editor.redo();
        await compareFresh("redo");
      } finally {
        editor.destroy();
        await service.dispose();
      }
    });
  }
});
