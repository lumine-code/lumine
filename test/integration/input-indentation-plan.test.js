const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const Service = require("../../src/syntax-worker-service");
const WorkerMode = require("../../src/tree-sitter-worker-language-mode");

describe("Input indentation plans", () => {
  let editor, service;

  beforeEach(async () => {
    await lumine.packages.activatePackage("language-python");
    service = new Service(lumine.grammars);
    editor = lumine.workspace.buildTextEditor({ autoIndent: true, tabLength: 4, softTabs: true });
  });

  afterEach(async () => {
    editor.destroy();
    await service.dispose();
  });

  async function start(text, scope = "source.python") {
    editor.setText(text);
    const mode = new WorkerMode({
      buffer: editor.getBuffer(),
      grammar: lumine.grammars.grammarForScopeName(scope),
      service,
    });
    editor.getBuffer().setLanguageMode(mode);
    await editor.whenGrammarSettled();
    editor.update({ autoIndent: true, tabLength: 4, softTabs: true });
    editor.getBuffer().clearUndoStack();
    return mode;
  }

  it("plans every cursor together and publishes final input in one history step", async (t) => {
    const original = "class First:\n    field = 1\nclass Second:\n    field = 2";
    const mode = await start(original);
    editor.setSelectedBufferRanges([
      [
        [0, 12],
        [0, 12],
      ],
      [
        [2, 13],
        [2, 13],
      ],
    ]);
    const before = editor.getSelectedBufferRanges();
    const plan = t.mock.method(mode, "prepareInputIndentation");
    const stream = t.mock.method(mode, "scanPreparedIndentation");
    const publications = [];
    editor.getBuffer().onDidApplyChanges(() => publications.push(editor.getText()));
    await editor.insertNewline();
    const expected = "class First:\n    \n    field = 1\nclass Second:\n    \n    field = 2";
    assert.equal(plan.mock.callCount(), 1);
    assert.ok(!(stream.mock.callCount() > 0));
    assert.deepEqual(publications, [expected]);
    assert.deepEqual(
      editor.getCursorBufferPositions().map((point) => point.serialize()),
      [
        [1, 4],
        [4, 4],
      ],
    );
    const request = plan.mock.calls.at(-1).arguments[0];
    assert.deepEqual(request.ranges, [
      [1, 1],
      [4, 4],
    ]);
    assert.equal(request.changes.length, 2);
    assert.equal(request.options.rowOptions instanceof Map, true);
    assert.equal(request.options.isPastedText, false);
    assert.equal(typeof request.signal.aborted, "boolean");
    assert.equal(typeof request.isCurrent, "function");
    assert.equal(request.options.signal, undefined);
    assert.equal(request.options.isCurrent, undefined);
    editor.undo();
    assert.equal(editor.getText(), original);
    assert.deepEqual(editor.getSelectedBufferRanges(), before);
    editor.redo();
    assert.equal(editor.getText(), expected);
  });

  it("keeps automatic dedent on the bounded input API", async (t) => {
    const original = "if ready:\n    work()\n    els";
    const mode = await start(original);
    editor.setCursorBufferPosition([2, Infinity]);
    const plan = t.mock.method(mode, "prepareInputIndentation");
    const stream = t.mock.method(mode, "scanPreparedIndentation");
    const publications = [];
    editor.getBuffer().onDidApplyChanges(() => publications.push(editor.getText()));
    await editor.insertText("e");
    assert.equal(plan.mock.callCount(), 1);
    assert.equal(plan.mock.calls.at(-1).arguments[0].options.rowOptions.get(2).edited, true);
    assert.ok(!(stream.mock.callCount() > 0));
    assert.deepEqual(publications, ["if ready:\n    work()\nelse"]);
    editor.undo();
    assert.equal(editor.getText(), original);
  });

  for (const [language, scope, newline] of [
    ["Python", "source.python", "\n"],
    ["IPython", "source.python.ipy", "\r\n"],
  ])
    it(`indents both inline ${language} branch bodies when split by multiple cursors`, async (t) => {
      if (scope === "source.python.ipy") await lumine.packages.activatePackage("language-ipython");
      const original = ["if s.l<=50e-3: s.Δσ_C = 80e6", "elif s.l<=80e-3: s.Δσ_C = 71e6"].join(
        newline,
      );
      const mode = await start(original, scope);
      const plan = t.mock.method(mode, "prepareInputIndentation");
      editor.setSelectedBufferRanges([
        [
          [0, 15],
          [0, 15],
        ],
        [
          [1, 17],
          [1, 17],
        ],
      ]);
      const before = editor.getSelectedBufferRanges();
      const publications = [];
      editor.getBuffer().onDidApplyChanges(() => publications.push(editor.getText()));
      await editor.insertNewline();
      const expected = [
        "if s.l<=50e-3: ",
        "    s.Δσ_C = 80e6",
        "elif s.l<=80e-3: ",
        "    s.Δσ_C = 71e6",
      ].join(newline);
      assert.equal(plan.mock.callCount(), 1);
      assert.equal(editor.getText(), expected);
      assert.deepEqual(publications, [expected]);
      assert.deepEqual(
        editor.getCursorBufferPositions().map((point) => point.serialize()),
        [
          [1, 4],
          [3, 4],
        ],
      );
      editor.undo();
      assert.equal(editor.getText(), original);
      assert.deepEqual(editor.getSelectedBufferRanges(), before);
      editor.redo();
      assert.equal(editor.getText(), expected);
    });

  it("keeps mutations beyond the input row bound on the cooperative stream", async (t) => {
    const original = "value = 1\n".repeat(129);
    const mode = await start(original);
    editor.setSelectedBufferRanges(
      Array.from({ length: 129 }, (_, row) => [
        [row, 9],
        [row, 9],
      ]),
    );
    const before = editor.getSelectedBufferRanges();
    const plan = t.mock.method(mode, "prepareInputIndentation");
    const stream = t.mock.method(mode, "scanPreparedIndentation");
    await editor.insertNewline();
    assert.ok(!(plan.mock.callCount() > 0));
    assert.equal(stream.mock.callCount(), 1);
    assert.equal(editor.getText(), "value = 1\n\n".repeat(129));
    editor.undo();
    assert.equal(editor.getText(), original);
    assert.deepEqual(editor.getSelectedBufferRanges(), before);
  });

  it("keeps multiline paste on the range API even when its result is small", async (t) => {
    const original = "class Record:\n    \n";
    const mode = await start(original);
    editor.setCursorBufferPosition([1, 4]);
    const plan = t.mock.method(mode, "prepareInputIndentation");
    const stream = t.mock.method(mode, "scanPreparedIndentation");
    await editor.pasteText({
      autoIndent: true,
      clipboard: { readWithMetadata: () => ({ text: "first = 1\nsecond = 2" }) },
    });
    assert.ok(!(plan.mock.callCount() > 0));
    assert.equal(stream.mock.callCount(), 1);
    assert.equal(editor.getText(), "class Record:\n    first = 1\n    second = 2\n");
    editor.undo();
    assert.equal(editor.getText(), original);
  });

  it("uses the range API when a language mode does not provide input planning", async (t) => {
    const mode = await start("class Record:");
    mode.prepareInputIndentation = undefined;
    editor.setCursorBufferPosition([0, Infinity]);
    const stream = t.mock.method(mode, "scanPreparedIndentation");
    await editor.insertNewline();
    assert.equal(stream.mock.callCount(), 1);
    assert.equal(editor.getText(), "class Record:\n    ");
    editor.undo();
    assert.equal(editor.getText(), "class Record:");
  });

  for (const [name, result] of [
    ["unknown result kind", { kind: "partial", levels: [[1, 1]] }],
    ["missing levels", { kind: "ready" }],
    ["missing row", { kind: "ready", levels: [] }],
    ["wrong row", { kind: "ready", levels: [[2, 1]] }],
    [
      "duplicate row",
      {
        kind: "ready",
        levels: [
          [1, 1],
          [1, 1],
        ],
      },
    ],
    ["negative level", { kind: "ready", levels: [[1, -1]] }],
  ])
    it(`rejects a ${name} without publishing input or history`, async (t) => {
      const original = "class Record:";
      const mode = await start(original);
      editor.setCursorBufferPosition([0, Infinity]);
      const before = editor.getSelectedBufferRanges();
      t.mock.method(
        mode,
        "prepareInputIndentation",
        ((value) => () => {
          return Promise.resolve(value);
        })(result),
      );
      const stream = t.mock.method(mode, "scanPreparedIndentation");
      const publications = [];
      editor.getBuffer().onDidApplyChanges(() => publications.push(editor.getText()));
      await assert.rejects(editor.insertNewline(), Error);
      assert.ok(!(stream.mock.callCount() > 0));
      assert.deepEqual(publications, []);
      assert.equal(editor.getText(), original);
      assert.deepEqual(editor.getSelectedBufferRanges(), before);
      assert.equal(editor.hasPendingIndentation(), false);
      editor.undo();
      assert.equal(editor.getText(), original);
    });
});
