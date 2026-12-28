const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const Service = require("../../../src/syntax/worker/service");
const WorkerMode = require("../../../src/syntax/tree-sitter/worker-language-mode");

async function open(t, source, scope) {
  await lumine.packages.activatePackage("language-python");
  if (scope === "source.python.ipy") {
    await lumine.packages.activatePackage("language-shellscript");
    await lumine.packages.activatePackage("language-ipython");
  }
  const editor = await lumine.workspace.open();
  const service = new Service(lumine.grammars);
  t.after(async () => {
    editor.destroy();
    await service.dispose();
  });
  editor.update({ autoIndent: true, tabLength: 4, softTabs: true });
  editor.setText(source);
  const buffer = editor.getBuffer();
  buffer.setLanguageMode(
    new WorkerMode({ buffer, grammar: lumine.grammars.grammarForScopeName(scope), service }),
  );
  await editor.whenGrammarSettled();
  buffer.clearUndoStack();
  return editor;
}

describe("Indentation of simultaneous edits", () => {
  for (const { name, scope, source, positions, key, expected, finalPositions } of [
    {
      name: "two insertions complete the same Python keyword",
      scope: "source.python",
      source: "if ready:\n    work()\n    ls",
      positions: [
        [2, 4],
        [2, 6],
      ],
      key: "e",
      expected: "if ready:\n    work()\nelse",
      finalPositions: [
        [2, 1],
        [2, 4],
      ],
    },
    {
      name: "an earlier edit exposes the other cursor's shell cell",
      scope: "source.python.ipy",
      source: 'x = """value"\n# %% Two\n%%bash\nif true; then\n    echo ok\n    f\n# """\n',
      positions: [
        [0, 5],
        [5, 5],
      ],
      key: "i",
      expected: 'x = "i""value"\n# %% Two\n%%bash\nif true; then\n    echo ok\nfi\n# """\n',
      finalPositions: [
        [0, 6],
        [5, 2],
      ],
    },
    {
      name: "the unindented edit exposing a shell cell comes last in selection order",
      scope: "source.python.ipy",
      source:
        '# %% First\r\nx = """value"\r\n# %% Two\r\n%%bash\r\nif true; then\r\n    echo ok\r\n    f\r\n# """\r\n',
      positions: [
        [6, 5],
        [1, 5],
      ],
      key: "i",
      expected:
        '# %% First\r\nx = "i""value"\r\n# %% Two\r\n%%bash\r\nif true; then\r\n    echo ok\r\nfi\r\n# """\r\n',
      finalPositions: [
        [6, 2],
        [1, 6],
      ],
    },
  ]) {
    it("uses the combined draft when " + name, async (t) => {
      const editor = await open(t, source, scope);
      editor.setSelectedBufferRanges(positions.map((point) => [point, point]));
      const cursors = () => editor.getCursorBufferPositions().map((point) => point.serialize());
      const assertFinal = () => {
        assert.equal(editor.getText(), expected);
        assert.deepEqual(cursors(), finalPositions);
      };
      const undo = () => {
        editor.undo();
        assert.equal(editor.getText(), source);
        assert.deepEqual(cursors(), positions);
      };

      // Compare an explicit request to resolve the final draft with the
      // normal typing path, which first tries to prove indentation is stable.
      await editor.transactWithAutoIndentation((draft) => draft.insertText(key));
      assertFinal();
      undo();
      await editor.whenGrammarSettled();
      const publications = [];
      const observer = editor
        .getBuffer()
        .onDidApplyChanges(() => publications.push(editor.getText()));
      await editor.insertText(key);
      observer.dispose();
      assertFinal();
      assert.deepEqual(publications, [expected]);
      undo();
      editor.redo();
      assertFinal();
    });
  }

  it("checks the final keyword when replacing two selections in reverse creation order", async (t) => {
    const source = "if ready:\r\n    work()\r\n    xlsy";
    const editor = await open(t, source, "source.python");
    const selected = [
      [
        [2, 7],
        [2, 8],
      ],
      [
        [2, 4],
        [2, 5],
      ],
    ];
    editor.setSelectedBufferRanges(selected);
    await editor.insertText("e");
    assert.equal(editor.getText(), "if ready:\r\n    work()\r\nelse");
    editor.undo();
    assert.equal(editor.getText(), source);
    assert.deepEqual(
      editor.getSelectedBufferRanges().map((range) => range.serialize()),
      selected,
    );
    editor.redo();
    assert.equal(editor.lineTextForBufferRow(2), "else");
  });

  it("keeps ordinary insertions sharing a Python line synchronous", async (t) => {
    const source = "if ready:\n    work(a, b)";
    const editor = await open(t, source, "source.python");
    editor.setSelectedBufferRanges([
      [
        [1, 13],
        [1, 13],
      ],
      [
        [1, 10],
        [1, 10],
      ],
    ]);
    const drafts = t.mock.method(editor, "createIndentationDraft");
    for (const key of "_x") assert.equal(Boolean(editor.insertText(key)?.then), false);
    assert.equal(drafts.mock.callCount(), 0);
    assert.equal(editor.lineTextForBufferRow(1), "    work(a_x, b_x)");
    editor.undo();
    editor.undo();
    assert.equal(editor.getText(), source);
  });
});
