const { describe, beforeEach, it } = require("node:test");
const assert = require("node:assert/strict");
const Service = require("../../../src/syntax/worker/service");
const WorkerMode = require("../../../src/syntax/tree-sitter/worker-language-mode");
const InlineMode = require("../../../src/syntax/tree-sitter/language-mode");

describe("Worker newline presentation", () => {
  beforeEach(async () => {
    await lumine.packages.activatePackage("language-python");
    await lumine.packages.activatePackage("language-javascript");
  });

  const scenarios = [
    {
      name: "a Python class header followed by a comment",
      text: "class Example(Structure):  # record description\n   _fields_ = []\n",
      rows: [0],
      column: Infinity,
    },
    {
      name: "a Python multiline string",
      text: 'def work():\n    value = """abc\n    xyz\n    """',
      rows: [1],
      column: Infinity,
      immediate: 4,
    },
    {
      name: "a JavaScript template",
      text: "if (ok) {\n    const value = `abc\n    xyz`;\n}",
      rows: [1],
      column: Infinity,
      immediate: 4,
      scope: "source.js",
    },
    {
      name: "a JavaScript block comment",
      text: "if (ok) {\n    /* comment\n    more */\n}",
      rows: [1],
      column: Infinity,
      immediate: 4,
      scope: "source.js",
    },
    {
      name: "Python spaces",
      text: "def work():\n    value = 1",
      rows: [1],
      column: Infinity,
      immediate: 4,
    },
    {
      name: "Python tabs",
      text: "def work():\n\tvalue = 1",
      rows: [1],
      column: Infinity,
      immediate: 1,
      softTabs: false,
    },
    {
      name: "mixed tabs and spaces",
      text: "def work():\n\t  value = 1",
      rows: [1],
      column: Infinity,
      immediate: 3,
      softTabs: false,
    },
    {
      name: "a blank indented line",
      text: "def work():\n    ",
      rows: [1],
      column: Infinity,
      immediate: 4,
      inheritsBlankPrefix: true,
    },
    {
      name: "a split inside indentation",
      text: "def work():\n    value = 1",
      rows: [1],
      column: 2,
      immediate: 2,
    },
    {
      name: "CRLF",
      text: "def work():\r\n    value = 1",
      rows: [1],
      column: Infinity,
      immediate: 4,
      newline: "\r\n",
    },
    {
      name: "multiple cursors",
      text: "def first():\n    value = 1\ndef second():\n    value = 2",
      rows: [1, 3],
      column: Infinity,
      immediate: 4,
    },
    {
      name: "retained suffix whitespace",
      text: "if (ok) {\n    one();   two();\n}",
      rows: [1],
      column: 10,
      immediate: 4,
      scope: "source.js",
    },
    {
      name: "a closing delimiter that requires dedent",
      text: "if (ok) {\n    one();}",
      rows: [1],
      column: 10,
      immediate: 4,
      scope: "source.js",
    },
    {
      name: "a Python return that requires dedent",
      text: "def work():\n    return 1",
      rows: [1],
      column: Infinity,
      immediate: 4,
    },
  ];

  for (const scenario of scenarios) {
    it(`publishes final indentation atomically for ${scenario.name} and matches the inline result`, async (t) => {
      const service = new Service(lumine.grammars);
      const editors = [];
      let release;
      const gate = new Promise((resolve) => (release = resolve));
      try {
        for (const Mode of [WorkerMode, InlineMode]) {
          const editor = lumine.workspace.buildTextEditor({
            autoIndent: true,
            tabLength: 4,
            softTabs: scenario.softTabs ?? true,
          });
          editors.push(editor);
          editor.setText(scenario.text);
          editor.getBuffer().setLanguageMode(
            new Mode({
              buffer: editor.getBuffer(),
              grammar: lumine.grammars.grammarForScopeName(scenario.scope ?? "source.python"),
              service,
              grammars: lumine.grammars,
              config: lumine.config,
            }),
          );
          await editor.whenGrammarSettled();
          editor.update({ autoIndent: true, tabLength: 4, softTabs: scenario.softTabs ?? true });
          editor.setSelectedBufferRanges(
            scenario.rows.map((row) => [
              [row, scenario.column],
              [row, scenario.column],
            ]),
          );
          editor.getBuffer().clearUndoStack();
        }
        const [worker, inline] = editors;
        const request = service.client.request.bind(service.client);
        t.mock.method(service.client, "request", async (operation, ...args) => {
          const result = request(operation, ...args);
          if (operation === "prepared-indent" || operation === "input-indent") await gate;
          return result;
        });
        const beforePositions = worker.getCursorBufferPositions();
        const publications = [];
        const subscription = worker
          .getBuffer()
          .onDidApplyChanges(() => publications.push(worker.getText()));
        let insertion;
        try {
          insertion = worker.insertText(scenario.newline ?? "\n");
          if (scenario.inheritsBlankPrefix) await insertion;
          for (let frame = 0; frame < 5; frame++) {
            await new Promise(requestAnimationFrame);
            if (scenario.inheritsBlankPrefix) {
              assert.equal(worker.getText(), scenario.text + "\n    ");
              assert.deepEqual(publications, [scenario.text + "\n    "]);
            } else {
              assert.equal(worker.getText(), scenario.text);
              assert.deepEqual(worker.getCursorBufferPositions(), beforePositions);
              assert.deepEqual(publications, []);
            }
          }
        } finally {
          release();
        }
        await insertion;
        subscription.dispose();
        inline.insertText(scenario.newline ?? "\n");
        await Promise.all(editors.map((editor) => editor.whenGrammarSettled()));
        assert.equal(worker.getText(), inline.getText());
        assert.deepEqual(publications, [inline.getText()]);
        assert.deepEqual(worker.getCursorBufferPositions(), inline.getCursorBufferPositions());
        worker.undo();
        assert.equal(worker.getText(), scenario.text);
      } finally {
        release();
        for (const editor of editors) editor.destroy();
        await service.dispose();
      }
    });
  }
});
