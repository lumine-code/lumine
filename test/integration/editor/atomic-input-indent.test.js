const { describe, beforeEach, afterEach, mock, it } = require("node:test");
afterEach(() => mock.restoreAll());
const assert = require("node:assert/strict");
const path = require("node:path");
const { ipcRenderer } = require("electron");
const Range = require("../../../src/text/range");
const Service = require("../../../src/syntax/worker/service");
const WorkerMode = require("../../../src/syntax/tree-sitter/worker-language-mode");
const dispatchInput = require("../../../src/editor/input/input-queue");

describe("Atomic input indentation", () => {
  let editor, service;
  beforeEach(async () => {
    await lumine.packages.activatePackage("language-python");
    await lumine.packages.activatePackage("language-javascript");
    service = new Service(lumine.grammars);
    editor = await lumine.workspace.open();
    editor.update({ autoIndent: true, tabLength: 4, softTabs: true });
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
    editor.getBuffer().clearUndoStack();
    return mode;
  }
  function hold() {
    let release, entered;
    const gate = new Promise((resolve) => (release = resolve));
    const ready = new Promise((resolve) => (entered = resolve));
    const request = service.client.request.bind(service.client);
    mock.method(service.client, "request", async (operation, ...args) => {
      const result = request(operation, ...args);
      if (operation === "prepared-indent" || operation === "input-indent") {
        entered();
        await gate;
      }
      return result;
    });
    return { release, ready };
  }

  it("prepares distant cursors without scanning the private editor's preceding rows", async (testContext) => {
    const source = "value = 1\n".repeat(12020);
    await start(source);
    editor.foldBufferRange([
      [2000, 0],
      [5000, 0],
    ]);
    const positions = [100, 6000, 12000].map((row) => [row, 9]);
    editor.setSelectedBufferRanges(positions.map((position) => [position, position]));
    const DisplayLayer = require("../../../src/buffer/display/display-layer");
    const update = DisplayLayer.prototype.updateSpatialIndex;
    const privateScans = [];
    testContext.mock.method(DisplayLayer.prototype, "updateSpatialIndex", function (...args) {
      if (this.buffer !== editor.getBuffer() && this.softWrapColumn !== Infinity)
        privateScans.push(args);
      return update.apply(this, args);
    });
    await editor.insertNewline();
    assert.deepEqual(privateScans, []);
    const expected = source.split("\n");
    for (const [row] of positions.slice().reverse()) expected.splice(row + 1, 0, "");
    assert.equal(editor.getText(), expected.join("\n"));
    assert.deepEqual(
      editor.getCursorBufferPositions().map((position) => position.serialize()),
      [
        [101, 0],
        [6002, 0],
        [12003, 0],
      ],
    );
    editor.undo();
    assert.equal(editor.getText(), source);
    assert.deepEqual(
      editor.getCursorBufferPositions().map((position) => position.serialize()),
      positions,
    );
    editor.redo();
    assert.equal(editor.getText(), expected.join("\n"));
  });

  it("moves a complete long buffer line without introducing private safety-wrap boundaries", async () => {
    const long = "# " + "x".repeat(1200) + "🦉";
    const source = "head = 1\n" + long + "\ntail = 2";
    await start(source);
    editor.setCursorBufferPosition([1, 700]);
    await editor.moveLineUp();
    assert.equal(editor.getText(), long + "\nhead = 1\ntail = 2");
    assert.deepEqual(editor.getCursorBufferPosition().serialize(), [0, 700]);
    editor.undo();
    assert.equal(editor.getText(), source);
    assert.deepEqual(editor.getCursorBufferPosition().serialize(), [1, 700]);
    editor.redo();
    assert.equal(editor.getText(), long + "\nhead = 1\ntail = 2");
  });

  it("keeps ordinary JavaScript words synchronous across a prepared newline", async (t) => {
    const mode = await start("function run() {\n    const value = 1;\n}", "source.js");
    const prepare = t.mock.method(mode, "prepareInputIndentation");
    editor.setCursorBufferPosition([1, 15]);
    for (const character of "_suffix")
      assert.equal(Boolean(editor.insertText(character)?.then), false);
    assert.equal(prepare.mock.callCount(), 0);
    assert.equal(editor.lineTextForBufferRow(1), "    const value_suffix = 1;");
    editor.moveToEndOfLine();
    await editor.insertNewline();
    assert.equal(prepare.mock.callCount(), 1);
    for (const character of "next_123")
      assert.equal(Boolean(editor.insertText(character)?.then), false);
    assert.equal(prepare.mock.callCount(), 1);
    assert.equal(editor.lineTextForBufferRow(2), "    next_123");
    assert.deepEqual(editor.getCursorBufferPosition().serialize(), [2, 12]);
  });

  for (const scope of ["source.js", "source.python.ipy"]) {
    it(`keeps 128 independent ${scope} word edits synchronous between syntax results`, async (t) => {
      const js = scope === "source.js";
      if (!js) await lumine.packages.activatePackage("language-ipython");
      const prefix = js ? "    const item" : "    item";
      const suffix = js ? " = 1;" : " = 1";
      const first = js ? "function run() {" : "def run():";
      const last = js ? "}" : "    return 0";
      const lines = Array.from({ length: 128 }, (_, i) => prefix + i + suffix);
      const original = [first, ...lines, last, ""].join("\r\n");
      const mode = await start(original, scope);
      const prepare = t.mock.method(editor, "createIndentationDraft");
      editor.setSelectedBufferRanges(
        lines.map((_, i) => {
          const point = [i + 1, prefix.length];
          return [point, point];
        }),
      );
      const input = "_next";
      for (const c of input) assert.equal(Boolean(editor.insertText(c)?.then), false, c);
      assert.equal(prepare.mock.callCount(), 0);
      assert.equal(editor.getCursorCount(), lines.length);
      assert.equal(editor.getText(), original.replaceAll(prefix, prefix + input));
      for (const range of editor.getSelectedBufferRanges())
        assert.equal(mode.mayIndentEditedText(range, "x"), false);
      for (let i = 0; i < input.length; i++) editor.undo();
      assert.equal(editor.getText(), original);
    });
  }

  it("types immediately after undoing independent insertions in a Python cell", async (t) => {
    await lumine.packages.activatePackage("language-ipython");
    const lines = Array(128).fill("    scale = abs(x * 2)");
    const original = ["def run(x):", ...lines, "    return x", ""].join("\r\n");
    const mode = await start(original, "source.python.ipy");
    const select = (from) =>
      editor.setSelectedBufferRanges(
        lines.map((_, i) => [
          [i + 1, from],
          [i + 1, 9],
        ]),
      );
    select(9);
    const checkpoint = editor.createCheckpoint();
    const prepare = t.mock.method(editor, "createIndentationDraft");
    for (const c of "_temp") assert.equal(Boolean(editor.insertText(c)?.then), false);
    editor.revertToCheckpoint(checkpoint);
    assert.equal(editor.getText(), original);
    select(4);
    for (const range of editor.getSelectedBufferRanges())
      assert.equal(mode.mayIndentEditedText(range, "x"), false);
    for (const c of "name") assert.equal(Boolean(editor.insertText(c)?.then), false);
    assert.equal(prepare.mock.callCount(), 0);
    assert.equal(editor.getText(), original.replaceAll("scale", "name"));
    assert.equal(editor.getCursorCount(), lines.length);
  });

  it("replaces selected JavaScript names without queuing a full indentation draft", async (t) => {
    const lines = Array.from({ length: 128 }, (_, i) => "  const scale" + i + " = 1;");
    const original = ["function run() {", ...lines, "}", ""].join("\n");
    const mode = await start(original, "source.js");
    const prepare = t.mock.method(editor, "createIndentationDraft");
    editor.setSelectedBufferRanges(
      lines.map((_, i) => [
        [i + 1, 8],
        [i + 1, 13],
      ]),
    );
    const input = "wynik";
    for (const c of input) assert.equal(Boolean(editor.insertText(c)?.then), false, c);
    assert.equal(prepare.mock.callCount(), 0);
    assert.equal(editor.getCursorCount(), lines.length);
    assert.equal(editor.getText(), original.replaceAll("scale", input));
    const selected = new Range([1, 8], [1, 13]);
    assert.equal(mode.mayIndentEditedText(selected, "`"), true);
    for (let i = 0; i < input.length; i++) editor.undo();
    assert.equal(editor.getText(), original);
    for (let i = 0; i < input.length; i++) editor.redo();
    assert.equal(editor.getText(), original.replaceAll("scale", input));
  });

  for (const count of [16, 63, 64, 128]) {
    it(`keeps typing synchronous after renaming ${count} leading IPython assignments`, async (t) => {
      await lumine.packages.activatePackage("language-ipython");
      const newline = count % 3 ? "\r\n" : "\n";
      const lines = Array(count).fill("    scale = abs(x * 2)");
      const original = ["def run(x):", ...lines, "    return x", ""].join(newline);
      const mode = await start(original, "source.python.ipy");
      editor.setSelectedBufferRanges(
        lines.map((_, i) => [
          [i + 1, 4],
          [i + 1, 9],
        ]),
      );
      const prepare = t.mock.method(editor, "createIndentationDraft");
      const input = "wielkość";
      for (const c of input) assert.equal(Boolean(editor.insertText(c)?.then), false, c);
      assert.equal(prepare.mock.callCount(), 0);
      assert.equal(editor.getCursorCount(), count);
      const updated = original.replaceAll("scale", input);
      assert.equal(editor.getText(), updated);
      for (const range of editor.getSelectedBufferRanges()) {
        assert.equal(mode.mayIndentEditedText(range, "x"), false);
        assert.equal(mode.mayIndentEditedText(range, "%"), true);
      }
      for (let i = 0; i < input.length; i++) editor.undo();
      assert.equal(editor.getText(), original);
      for (let i = 0; i < input.length; i++) editor.redo();
      assert.equal(editor.getText(), updated);
    });
  }

  for (const scope of ["source.js", "source.ts", "source.tsx"]) {
    it(`compares a multiline replacement with a full indentation draft in ${scope}`, async (t) => {
      if (scope !== "source.js") await lumine.packages.activatePackage("language-typescript");
      const lines = [
        "function render() {",
        "    const first = 41;",
        "    const second = 42;",
        "    const third = 43;",
        "    return third;",
        "}",
      ];
      const mode = await start(lines.join("\n"), scope);
      const prepare = t.mock.method(editor, "createIndentationDraft");
      const selection = [
        [1, 12],
        [3, 12],
      ];
      for (const eol of ["\n", "\r\n"]) {
        for (const reversed of [true, false]) {
          const source = lines.join(eol);
          editor.setText(source);
          await editor.whenGrammarSettled();
          editor.getBuffer().clearUndoStack();
          editor.setSelectedBufferRange(selection, { reversed });
          const text = reversed ? "x" : "Ł";
          const force = t.mock.method(mode, "mayIndentEditedText", () => true);
          await editor.insertText(text);
          force.mock.restore();
          const expected = editor.getText();
          const cursor = editor.getCursorBufferPosition().serialize();
          editor.undo();
          await editor.whenGrammarSettled();
          assert.equal(editor.getText(), source);
          assert.deepEqual(editor.getSelectedBufferRange().serialize(), selection);
          assert.equal(editor.getLastSelection().isReversed(), reversed);
          prepare.mock.resetCalls();
          assert.equal(mode.mayIndentEditedText(editor.getSelectedBufferRange(), text), false);
          assert.equal(Boolean(editor.insertText(text)?.then), false);
          assert.equal(prepare.mock.callCount(), 0);
          assert.equal(editor.getText(), expected);
          assert.deepEqual(editor.getCursorBufferPosition().serialize(), cursor);
          editor.undo();
          assert.equal(editor.getText(), source);
          assert.equal(editor.getLastSelection().isReversed(), reversed);
          editor.redo();
          assert.equal(editor.getText(), expected);
          await editor.whenGrammarSettled();
        }
      }
    });
  }

  it("keeps joins with uncertain indentation or template ownership on the worker", async () => {
    const source = ["function render() {", "    const a = 1;", "    const b = 2;", "}"].join("\n");
    const mode = await start(source, "source.js");
    const range = new Range([1, 11], [2, 11]);
    const needsDraft = (text = "x") => mode.mayIndentEditedText(range, text);
    assert.equal(needsDraft(), false);
    assert.equal(needsDraft("`"), true);
    assert.equal(needsDraft("}"), true);
    assert.equal(needsDraft("a\nb"), true);
    assert.equal(mode.mayIndentEditedText(new Range([1, 6], [2, 11]), "x"), true);
    const option = "language-javascript.indentation.indentAfterBracelessIf";
    try {
      lumine.config.set(option, true);
      assert.equal(needsDraft(), true);
    } finally {
      lumine.config.unset(option);
    }
    for (const input of [
      "switch (x) {\n    case x: value();\n    case y: other();\n}",
      "switch (x) {\n    default: value();\n    default: other();\n}",
      "switch (x) {\n    default : value();\n    case y: other();\n}",
      source + "\nconst template = `first\nsecond`;",
      "const s = `\n    const a = 1;\n    const b = 2;\n`;",
    ]) {
      editor.setText(input);
      await editor.whenGrammarSettled();
      assert.equal(needsDraft(), true, input);
    }
  });

  it("rechecks a redirected join before publishing a single insertion", async (t) => {
    const source = "switch (value) {\n    const a = 1;\n    const b = 2;\n        cas\n}";
    const mode = await start(source, "source.js");
    editor.setCursorBufferPosition([3, 11]);
    assert.equal(mode.mayIndentEditedText(editor.getSelectedBufferRange(), "e"), true);
    await editor.insertText("e");
    const expected = editor.getText();
    editor.undo();
    await editor.whenGrammarSettled();
    assert.equal(editor.getText(), source);
    editor.setSelectedBufferRange([
      [1, 11],
      [2, 11],
    ]);
    assert.equal(mode.mayIndentEditedText(editor.getSelectedBufferRange(), "e"), false);
    let count = 0;
    const sub = editor.onWillInsertText(() => {
      count++;
      editor.setCursorBufferPosition([3, 11]);
    });
    try {
      const prep = t.mock.method(editor, "createIndentationDraft");
      await editor.insertText("e");
      assert.equal(count, 1);
      assert.equal(editor.getText(), expected);
      assert.equal(prep.mock.callCount(), 1);
      editor.undo();
      assert.equal(editor.getText(), source);
    } finally {
      sub.dispose();
    }
  });

  for (const scope of ["source.ts", "source.tsx"]) {
    it(`types ordinary ${scope} names synchronously and preserves indentation triggers`, async (t) => {
      await lumine.packages.activatePackage("language-typescript");
      const source = [
        "type Route<K extends string> = `row-${K}`;",
        "const label = `x`;",
        "function render(name: string) {",
        "  let local = name.trim();",
        "  return local;",
        "}",
      ].join("\r\n");
      const mode = await start(source, scope);
      editor.update({ tabLength: 2 });
      const prepare = t.mock.method(editor, "createIndentationDraft");
      editor.setSelectedBufferRange(
        [
          [3, 6],
          [3, 11],
        ],
        { reversed: true },
      );
      for (const c of "value_1") assert.equal(Boolean(editor.insertText(c)?.then), false);
      assert.equal(prepare.mock.callCount(), 0);
      assert.equal(editor.getText(), source.replace("local", "value_1"));
      const check = (text) => mode.mayIndentEditedText(editor.getSelectedBufferRange(), text);
      assert.equal(check("`"), true);
      const pending = async (before, text) => {
        editor.setText(before);
        await editor.whenGrammarSettled();
        editor.setCursorBufferPosition([Infinity, Infinity]);
        assert.equal(check(text), true, before);
      };
      await pending("switch (x) {\n    cas", "e");
      await pending("switch (x) {\n    defaul", "t");
      await pending("type Box<\n  T,\n    ", ">");
      await pending("const sheet = css`\n    body", "x");
      await pending("type Key = `value\n    raw", "x");
      if (scope === "source.tsx") {
        await pending("const x = <Button\n    prop={1}\n    /", ">");
        await pending("const x = <div>\n    </div", ">");
      }
      editor.setText("if (ready)\n    run");
      await editor.whenGrammarSettled();
      editor.setCursorBufferPosition([1, Infinity]);
      assert.equal(check("s"), false);
      const key = "language-typescript.indentation.indentAfterBracelessIf";
      try {
        lumine.config.set(key, true);
        assert.equal(check("s"), true);
      } finally {
        lumine.config.unset(key);
      }
    });
  }

  it("retains JavaScript syntax checks for switch labels, JSX, templates and braceless if", async () => {
    const mode = await start("switch (value) {\n        cas\n}", "source.js");
    const check = (text) => mode.mayIndentEditedText(editor.getSelectedBufferRange(), text);
    editor.setCursorBufferPosition([1, Infinity]);
    assert.equal(check("t"), false);
    assert.equal(check("e"), true);
    await editor.insertText("e");
    assert.equal(editor.lineTextForBufferRow(1), "    case");
    assert.equal(check(">"), true);
    await editor.insertText("`");
    assert.equal(check("x"), true);
    await editor.whenGrammarSettled();
    assert.equal(check("x"), true);
    editor.setText("if (ready)\n    run");
    await editor.whenGrammarSettled();
    editor.setCursorBufferPosition([1, Infinity]);
    assert.equal(check("s"), false);
    const key = "language-javascript.indentation.indentAfterBracelessIf";
    try {
      lumine.config.set(key, true);
      assert.equal(check("s"), true);
    } finally {
      lumine.config.unset(key);
    }
  });

  it("types an expression outside verified template rows without preparing every key", async (t) => {
    const original = [
      "const label = `Δ ${1}`;",
      "function apply(input) {",
      "    const value = input",
      "    return value;",
      "}",
      "const text = `first",
      "    inside",
      "last`;",
    ].join("\r\n");
    const mode = await start(original, "source.js");
    const prepare = t.mock.method(mode, "prepareInputIndentation");
    const at = (row, column) => editor.setCursorBufferPosition([row, column]);
    at(6, Infinity);
    assert.ok(mode.mayIndentEditedText(editor.getSelectedBufferRange(), "x"));
    at(2, Infinity);
    const input = ".items[0] + call('ok');";
    for (const character of input) await editor.insertText(character);
    assert.equal(prepare.mock.callCount(), 0);
    assert.equal(editor.lineTextForBufferRow(2), "    const value = input" + input);
    await editor.whenGrammarSettled();
    at(6, Infinity);
    assert.ok(mode.mayIndentEditedText(editor.getSelectedBufferRange(), "x"));
    at(2, Infinity);
    await editor.insertNewline();
    for (const character of "const other = value + 1;") await editor.insertText(character);
    assert.equal(prepare.mock.callCount(), 1);
    assert.equal(editor.lineTextForBufferRow(3), "    const other = value + 1;");
    await editor.whenGrammarSettled();
    at(7, Infinity);
    assert.ok(mode.mayIndentEditedText(editor.getSelectedBufferRange(), "x"));
  });

  for (const action of ["replace", "backspace"]) {
    it(`retains only the edited JavaScript row after ${action} outside a template`, async (t) => {
      const original = [
        "const label = `Δ ${1}`;",
        "function render() {",
        "  const local = 1;",
        "  return local;",
        "}",
        "const other = `a",
        "  inside",
        "b`;",
      ].join("\r\n");
      const mode = await start(original, "source.js");
      const prepare = t.mock.method(editor, "createIndentationDraft");
      const replacement = "wynik";
      if (action === "replace") {
        editor.setSelectedBufferRange(
          [
            [2, 8],
            [2, 13],
          ],
          { reversed: true },
        );
      } else {
        editor.setCursorBufferPosition([2, 13]);
        for (let i = 0; i < 5; i++) editor.backspace();
        assert.equal(editor.lineTextForBufferRow(2), "  const  = 1;");
      }
      for (const c of replacement) assert.equal(Boolean(editor.insertText(c)?.then), false, c);
      assert.equal(prepare.mock.callCount(), 0);
      assert.equal(editor.getText(), original.replace("local", replacement));
      for (const row of [3, 6])
        assert.ok(mode.mayIndentEditedText(new Range([row, 7], [row, 7]), "x"));
      assert.equal(mode.mayIndentEditedText(editor.getSelectedBufferRange(), "`"), true);
    });
  }

  it("keeps incomplete templates and edits on delimiter rows on the syntax path", async () => {
    const mode = await start("const x = `first\n    value", "source.js");
    const check = () => mode.mayIndentEditedText(editor.getSelectedBufferRange(), "x");
    editor.setCursorBufferPosition([1, Infinity]);
    assert.ok(check());
    editor.setText("const x = 1;\n    const y = `second`;");
    await editor.whenGrammarSettled();
    editor.setCursorBufferPosition([1, 10]);
    assert.ok(check());
  });

  for (const scope of ["source.js", "source.ts", "source.tsx"]) {
    it(`bounds the word proof to verified rows around many literals in ${scope}`, async (t) => {
      if (scope !== "source.js") await lumine.packages.activatePackage("language-typescript");
      const source = [
        ...Array.from({ length: 360 }, (_, n) => "const v" + n + " = `value`;"),
        "const raw = `first",
        "    untyped",
        "    ${`nested`}",
        "final`;",
        "function render() {",
        "    const local = 1;",
        "    return local;",
        "}",
        scope === "source.js"
          ? "const next = `value`;"
          : "type Key<T extends string> = `key_${T}`;",
        "function later() {",
        "    const outside = 2;",
        "}",
      ].join("\r\n");
      const mode = await start(source, scope);
      mode.requestHighlighting(editor, [[361, 368]], true, { prefetch: false });
      await mode.refresh();
      const check = (row, column, text) =>
        mode.mayIndentEditedText(new Range([row, column], [row, column]), text);
      assert.equal(check(361, 8, "x"), true);
      assert.equal(check(362, 8, "x"), true);
      assert.equal(check(365, 15, "x"), false);
      assert.equal(check(365, 15, "`"), true);
      assert.equal(check(370, 15, "x"), true);
      editor.setCursorBufferPosition([365, 15]);
      const prepare = t.mock.method(mode, "prepareInputIndentation");
      await editor.insertText("x");
      assert.equal(prepare.mock.callCount(), 0);
      assert.equal(editor.getText(), source.replace("local", "localx"));
      editor.undo();
      assert.equal(editor.getText(), source);
      editor.redo();
      assert.equal(editor.getText(), source.replace("local", "localx"));
    });
  }

  it("keeps a backtick in documentation local to the checked JavaScript statements", async () => {
    const source = [
      "// See `help`.",
      ...Array.from({ length: 360 }, (_, n) => "const v" + n + " = 1;"),
      "function f() {",
      "    return value;",
      "}",
      "function g() {",
      "    // See `other`.",
      "    return other;",
      "}",
    ].join("\n");
    const mode = await start(source, "source.js");
    const check = async (row) => {
      mode.requestHighlighting(editor, [[row, row]], true, { prefetch: false });
      await mode.refresh();
      return mode.mayIndentEditedText(new Range([row, 16], [row, 16]), "x");
    };
    assert.equal(await check(362), false);
    // The second statement contains an unclassified delimiter above the
    // requested row. Its enclosing declaration still needs verification.
    assert.equal(await check(366), true);
  });

  it("uses only the delimiter-free prefix when an unrelated JavaScript statement is broken", async () => {
    const source = [
      "function f() {",
      "    const value = 1;",
      "    const label = `value`;",
      "    return value;",
      "}",
      "function unfinished() {",
    ].join("\n");
    const mode = await start(source, "source.js");
    mode.requestHighlighting(editor, [[0, 5]], true, { prefetch: false });
    await mode.refresh();
    const check = (row) => mode.mayIndentEditedText(new Range([row, 12], [row, 12]), "a");
    assert.equal(check(1), false);
    assert.equal(check(2), true);
    assert.equal(check(3), true);
  });

  it("types in a visible Python cell with more than 128 other cells without claiming distant owners", async (t) => {
    await lumine.packages.activatePackage("language-shellscript");
    await lumine.packages.activatePackage("language-ipython");
    const source = [
      ...Array.from({ length: 180 }, (_, n) => [
        "# %% Cell " + n,
        "def score" + n + "(x):",
        "    value = x * 2",
        "    return value",
      ]).flat(),
      "# %% End",
      "%%bash",
      "echo ok",
      "",
    ].join("\r\n");
    const mode = await start(source, "source.python.ipy");
    // A minimap can be the next paint owner after the original viewport
    // stream was interrupted. Settlement must work even before that paint.
    await mode.refresh();
    mode.requestHighlighting(editor, [[352, 390]], false, { prefetch: false });
    mode.requestHighlighting({}, [[0, 72]], false, { priority: 2, prefetch: false });
    await mode.atGrammarSettlement();
    const check = (row) => mode.mayIndentEditedText(new Range([row, 9], [row, 9]), "x");
    assert.equal(check(362), false);
    assert.equal(check(10), true);
    assert.equal(check(350), true);
    assert.equal(check(394), true);
    await mode.refresh();
    assert.equal(check(362), false);
    editor.setCursorBufferPosition([362, 9]);
    const prepare = t.mock.method(mode, "prepareInputIndentation");
    for (const text of "_długość") await editor.insertText(text);
    assert.equal(prepare.mock.callCount(), 0);
    assert.equal(editor.lineTextForBufferRow(362), "    value_długość = x * 2");
    const [tail] = await editor.getScopeDescriptorsForBufferPositions([[722, 1]]);
    assert.ok(tail.getScopesArray().includes("source.shell"));
    for (let n = 0; n < "_długość".length; n++) editor.undo();
    assert.equal(editor.getText(), source);
  });

  it("starts an ordinary word immediately after Enter in an interior IPython row", async (t) => {
    await lumine.packages.activatePackage("language-ipython");
    const original =
      "# %% First\r\ndef run():\r\n    value = 'Δ'\r\n    return value\r\n\r\n# %% Second\r\nother = 1";
    const mode = await start(original, "source.python.ipy");
    const prepare = t.mock.method(mode, "prepareInputIndentation");
    editor.setCursorBufferPosition([2, Infinity]);
    await editor.insertNewline();
    for (const character of "els") assert.equal(Boolean(editor.insertText(character)?.then), false);
    assert.equal(prepare.mock.callCount(), 1);
    assert.equal(editor.lineTextForBufferRow(3), "    els");
    const close = editor.insertText("e");
    assert.ok(close?.then);
    await close;
    assert.equal(prepare.mock.callCount(), 2);
    for (let i = 0; i < 5; i++) editor.undo();
    assert.equal(editor.getText(), original);
  });

  it("uses the parent content policy for operators after the first IPython word", async (t) => {
    await lumine.packages.activatePackage("language-ipython");
    const original = "# %%\ndef run():\n    value = 1\n    return value\n\n# %%\nnext = 2";
    const mode = await start(original, "source.python.ipy");
    const prepare = t.mock.method(mode, "prepareInputIndentation");
    editor.setCursorBufferPosition([2, Infinity]);
    await editor.insertNewline();
    const line = "count = data.size + 1";
    for (const character of line) await editor.insertText(character);
    assert.equal(prepare.mock.callCount(), 1);
    assert.equal(editor.lineTextForBufferRow(3), "    " + line);
    assert.ok(mode.mayIndentEditedText(editor.getSelectedBufferRange(), "?"));
    assert.ok(mode.mayIndentEditedText(editor.getSelectedBufferRange(), "["));
    for (let i = 0; i <= line.length; i++) editor.undo();
    assert.equal(editor.getText(), original);
  });

  it("keeps Unicode IPython identifiers synchronous in a statement and after Enter", async (t) => {
    await lumine.packages.activatePackage("language-shellscript");
    await lumine.packages.activatePackage("language-ipython");
    const original =
      "# %%\ndef run():\n    value = item\n    return value\n\n# %%\n%%bash\necho ok\n";
    const mode = await start(original, "source.python.ipy");
    const prepare = t.mock.method(mode, "prepareInputIndentation");
    editor.setCursorBufferPosition([2, Infinity]);
    const append = (word) => {
      for (const character of word)
        assert.equal(Boolean(editor.insertText(character)?.then), false, character);
    };
    const word = "_długość_σ_e\u0301_𐐀";
    append(word);
    assert.equal(prepare.mock.callCount(), 0);
    assert.equal(editor.lineTextForBufferRow(2), "    value = item" + word);
    await editor.insertNewline();
    const line = "Δ = wartości[0].szerokość";
    append(line);
    assert.equal(prepare.mock.callCount(), 1);
    assert.equal(editor.lineTextForBufferRow(3), "    " + line);
    assert.ok(mode.mayIndentEditedText(editor.getSelectedBufferRange(), "?"));
    assert.ok(mode.mayIndentEditedText(new Range([4, 8], [4, 8]), "x"));
    for (let i = 0; i <= [...word, ...line].length; i++) editor.undo();
    assert.equal(editor.getText(), original);
  });

  it("types an IPython subscript without carrying old language owners to other rows", async (t) => {
    await lumine.packages.activatePackage("language-shellscript");
    await lumine.packages.activatePackage("language-ipython");
    const original =
      "# %%\ndef run():\n    value = data.items\n    return value\n\n# %%\n%%bash\necho ok\n";
    const mode = await start(original, "source.python.ipy");
    const prepare = t.mock.method(mode, "prepareInputIndentation");
    editor.setCursorBufferPosition([2, Infinity]);
    const input = "[0].value";
    for (const character of input) {
      const result = editor.insertText(character);
      assert.equal(Boolean(result?.then), false);
      if (character === "[") {
        assert.ok(mode.mayIndentEditedText(editor.getSelectedBufferRange(), "?"));
        assert.ok(mode.mayIndentEditedText(new Range([3, 8], [3, 8]), "x"));
      }
    }
    assert.equal(prepare.mock.callCount(), 0);
    assert.equal(editor.lineTextForBufferRow(2), "    value = data.items[0].value");
    for (let i = 0; i < input.length; i++) editor.undo();
    assert.equal(editor.getText(), original);
  });

  it("dedents in a newly exposed shell cell immediately after splitting a Python string", async () => {
    await lumine.packages.activatePackage("language-shellscript");
    await lumine.packages.activatePackage("language-ipython");
    const original = [
      "# %% One",
      "def run():",
      '    x = """value',
      "# %% Two",
      "%%bash",
      "if true; then",
      "    echo ok",
      "    f",
      '"""',
      "",
    ].join("\n");
    await start(original, "source.python.ipy");
    editor.setCursorBufferPosition([2, 9]);
    await editor.insertText("()");
    // Type again before waiting for a background syntax refresh.
    editor.setCursorBufferPosition([7, 5]);
    await editor.insertText("i");
    assert.equal(editor.lineTextForBufferRow(7), "fi");
    assert.deepEqual(editor.getCursorBufferPosition().serialize(), [7, 2]);
    editor.undo();
    editor.undo();
    assert.equal(editor.getText(), original);
  });

  it("keeps ordinary Python typing synchronous without indentation requests", async (testContext) => {
    await start("class Record:\n    field = ");
    editor.setCursorBufferPosition([1, Infinity]);
    const request = testContext.mock.method(service.client, "request");
    for (const character of "hello_world_1234567890") {
      const result = editor.insertText(character);
      assert.equal(Boolean(result?.then), false);
    }
    assert.equal(editor.getText(), "class Record:\n    field = hello_world_1234567890");
    assert.equal(
      globalThis
        .callArgs(request)
        .some(([operation]) => operation === "prepared-indent" || operation === "input-indent"),
      false,
    );
  });

  function createTypingGrammar() {
    const path = require("node:path");
    const file = require.resolve("language-python/grammars/python.json");
    const definition = require("@lumine-code/season").readFileSync(file);
    return new (require("../../../src/syntax/tree-sitter/grammar"))(lumine.grammars, file, {
      ...definition,
      scopeName: "source.typing-context-test",
      injectionNames: [],
      treeSitter: {
        grammar: definition.treeSitter.grammar,
        injectionsQuery: path.relative(
          path.dirname(file),
          path.join(__dirname, "../../../spec", "fixtures/typing-context-injections.scm"),
        ),
        contentEditPolicies: {
          words: require.resolve("../../../spec/fixtures/syntax-content-edit-policy"),
        },
      },
    });
  }

  it("compares a certified injected join to a prepared edit and discards its old ranges", async (t) => {
    const root = createTypingGrammar();
    const registration = lumine.grammars.addGrammar(root);
    try {
      const source = "def run():\n    name = 0\n    temp = 2\n    value = 1\n    return name\n";
      const mode = await start(source, root.scopeName);
      const range = new Range([1, 6], [3, 8]);
      editor.setSelectedBufferRange(range, { reversed: true });
      assert.equal(mode.mayIndentEditedText(range, "x"), true);
      const force = t.mock.method(mode, "mayIndentEditedText", () => true);
      await editor.insertText("m");
      force.mock.restore();
      const expected = editor.getText();
      assert.equal(expected, "def run():\n    name = 1\n    return name\n");
      editor.undo();
      await editor.whenGrammarSettled();
      assert.equal(mode.mayIndentEditedText(range, "m"), false);
      const prepare = t.mock.method(editor, "createIndentationDraft");
      assert.equal(Boolean(editor.insertText("m")?.then), false);
      assert.equal(prepare.mock.callCount(), 0);
      assert.equal(editor.getText(), expected);
      assert.ok(!mode.typingContext?.contexts, "a join cannot carry the old injection ranges");
      for (const letter of "ło") assert.equal(Boolean(editor.insertText(letter)?.then), false);
      assert.equal(prepare.mock.callCount(), 0);
      assert.equal(editor.lineTextForBufferRow(1), "    namłoe = 1");
      const cursor = new Range([1, 9], [1, 9]);
      assert.equal(mode.mayIndentEditedText(cursor, "x"), true);
      editor.undo();
      editor.undo();
      editor.undo();
      assert.equal(editor.getText(), source);
      assert.equal(editor.getLastSelection().isReversed(), true);
      assert.deepEqual(editor.getSelectedBufferRange().serialize(), range.serialize());
      editor.redo();
      assert.equal(editor.getText(), expected);
    } finally {
      editor.destroy();
      registration.dispose();
      root.deactivate();
    }
  });

  it("uses a grammar-owned content policy for synchronous injected typing across unsettled edits", async (testContext) => {
    const root = createTypingGrammar();
    const registration = lumine.grammars.addGrammar(root);
    try {
      const source = "result = fn(\n    value = 'text',\n)\n";
      const mode = await start(source, root.scopeName);
      assert.equal(mode.typingIndentationRules, null);
      assert.notEqual(mode.typingContext, null);
      editor.setText("result = (\n    value = '\n");
      await editor.whenGrammarSettled();
      assert.equal(mode.typingContext, null);
      editor.setText(source);
      await editor.whenGrammarSettled();
      assert.notEqual(mode.typingContext, null);
      editor.setCursorBufferPosition([1, Infinity]);
      const request = testContext.mock.method(service.client, "request");
      for (const letter of "abcdefghijklmnopqrst") {
        assert.equal(Boolean(editor.insertText(letter)?.then), false);
        assert.equal(mode.typingContextRevision, editor.getBuffer().getTextRevision());
        assert.notEqual(mode.typingContext, null);
      }
      assert.equal(
        globalThis
          .callArgs(request)
          .some(([operation]) => operation === "prepared-indent" || operation === "input-indent"),
        false,
      );
      assert.equal(editor.lineTextForBufferRow(1), "    value = 'text',abcdefghijklmnopqrst");
      await editor.whenGrammarSettled();
      const boundary = editor.insertText("'");
      assert.equal(Boolean(boundary?.then), true);
      await boundary;
      await editor.whenGrammarSettled();
      editor.undo();
      assert.equal(editor.lineTextForBufferRow(1), "    value = 'text',abcdefghijklmnopqrst");
    } finally {
      editor.destroy();
      registration.dispose();
      root.deactivate();
    }
  });

  for (const scenario of [
    {
      name: "ordinary text",
      source: "result = fn(\n    value = 'text',",
      input: "a",
      expected: "result = fn(\n    value = 'text',a",
    },
    {
      name: "a closing delimiter",
      source: "result = fn(\n    ",
      input: ")",
      expected: "result = fn(\n)",
    },
  ])
    it(`publishes IPython ${scenario.name} together with its final indentation`, async () => {
      await lumine.packages.activatePackage("language-ipython");
      await start(scenario.source, "source.python.ipy");
      editor.setCursorBufferPosition([1, Infinity]);
      const changes = [];
      editor.getBuffer().onDidApplyChanges(() => changes.push(editor.getText()));
      const pending = hold();
      const inserted = editor.insertText(scenario.input);
      await pending.ready;
      assert.equal(editor.getText(), scenario.source);
      assert.deepEqual(changes, []);
      pending.release();
      await inserted;
      await editor.whenGrammarSettled();
      assert.deepEqual(changes, [scenario.expected]);
      editor.undo();
      assert.equal(editor.getText(), scenario.source);
      editor.redo();
      assert.equal(editor.getText(), scenario.expected);
    });

  it("lets a live insertion observer cancel prepared input once without creating history", async () => {
    await start("class Record:");
    editor.moveToEndOfLine();
    let attempts = 0;
    editor.onWillInsertText((event) => {
      attempts++;
      event.cancel();
    });
    assert.equal(await editor.insertNewline(), false);
    assert.equal(attempts, 1);
    assert.equal(editor.getText(), "class Record:");
    editor.undo();
    assert.equal(editor.getText(), "class Record:");
  });

  it("rejects asynchronous preparation hooks before publication", async () => {
    await start("class Record:");
    editor.moveToEndOfLine();
    editor.onWillPublishTextInsertion(() => Promise.reject(new Error("async cleanup")));
    await assert.rejects(
      editor.insertNewline(),
      (error) =>
        error instanceof TypeError &&
        error.message === "Insertion preparation callbacks must be synchronous",
    );
    assert.equal(editor.getText(), "class Record:");
  });

  it("keeps a replacement queued by an insertion-cancellation observer", async () => {
    await start("class Record:");
    editor.moveToEndOfLine();
    let replacement;
    editor.onWillInsertText((event) => {
      if (event.text !== "\n") return;
      replacement = editor.insertText(" # replacement");
      event.cancel();
    });
    assert.equal(await editor.insertNewline(), false);
    await replacement;
    assert.equal(editor.getText(), "class Record: # replacement");
  });

  for (const scenario of [
    {
      name: "Python else",
      text: "if ready:\n    work()\n    els",
      input: "e",
      expected: "if ready:\n    work()\nelse",
    },
    {
      name: "JavaScript closing brace",
      text: "if (ready) {\n    ",
      input: "}",
      expected: "if (ready) {\n}",
      scope: "source.js",
    },
  ])
    it(`publishes ${scenario.name} together with its dedent`, async () => {
      await start(scenario.text, scenario.scope);
      editor.moveToBottom();
      editor.moveToEndOfLine();
      const before = editor.getSelectedBufferRanges();
      const changes = [];
      editor.getBuffer().onDidApplyChanges(() => changes.push(editor.getText()));
      const gate = hold(),
        result = editor.insertText(scenario.input);
      try {
        await gate.ready;
        for (let i = 0; i < 5; i++) {
          await new Promise(requestAnimationFrame);
          assert.equal(editor.getText(), scenario.text);
          assert.deepEqual(editor.getSelectedBufferRanges(), before);
        }
      } finally {
        gate.release();
      }
      await result;
      assert.deepEqual(changes, [scenario.expected]);
      editor.undo();
      assert.equal(editor.getText(), scenario.text);
      assert.deepEqual(editor.getSelectedBufferRanges(), before);
      editor.redo();
      assert.equal(editor.getText(), scenario.expected);
    });

  for (const command of ["insertNewlineAbove", "insertNewlineBelow"])
    it(`prepares ${command} without moving the live cursor early`, async () => {
      const original = "def work():\n    pass\n";
      await start(original);
      editor.setCursorBufferPosition([1, 6]);
      const before = editor.getSelectedBufferRanges(),
        changes = [];
      editor.getBuffer().onDidApplyChanges(() => changes.push(editor.getText()));
      const gate = hold(),
        pending = editor[command]();
      try {
        await gate.ready;
        await new Promise(requestAnimationFrame);
        assert.equal(editor.getText(), original);
        assert.deepEqual(editor.getSelectedBufferRanges(), before);
      } finally {
        gate.release();
      }
      await pending;
      assert.equal(changes.length, 1);
      const after = editor.getText();
      editor.undo();
      assert.equal(editor.getText(), original);
      assert.deepEqual(editor.getSelectedBufferRanges(), before);
      editor.redo();
      assert.equal(editor.getText(), after);
    });

  it("orders Enter, typing, backspace and undo while syntax is pending", async () => {
    await start("class Record:");
    editor.moveToEndOfLine();
    const gate = hold();
    const newline = dispatchInput(editor, () => editor.insertNewline());
    await gate.ready;
    const type = dispatchInput(editor, () => editor.insertText("value"));
    const backspace = dispatchInput(editor, () => editor.backspace());
    const undo = dispatchInput(editor, () => editor.undo());
    gate.release();
    await Promise.all([newline, type, backspace, undo]);
    assert.equal(editor.getText(), "class Record:\n    value");
    editor.undo();
    assert.equal(editor.getText(), "class Record:\n    ");
    editor.undo();
    assert.equal(editor.getText(), "class Record:");
  });

  it("renders the first changed frame indented when trusted typing follows Enter", async () => {
    const original = "class Record:\n    sentinel = 1";
    await start(original);
    lumine.config.set("editor.showInvisibles", false);
    attachToDOM(lumine.workspace.getElement());
    const element = editor.getElement();
    const hiddenInput = element.getComponent().getHiddenInput();
    const bindings = lumine.keymaps.add(
      "atomic-input-indent-spec",
      require("@lumine-code/season").readFileSync(
        path.join(__dirname, "../../../spec", "../keymaps/base.json"),
      ),
    );
    editor.setCursorBufferPosition([0, Infinity]);
    hiddenInput.focus({ preventScroll: true });
    const paintedRow = () =>
      element.querySelector('.line[data-screen-row="1"]:not([data-off-screen])')?.textContent;
    const before = "    sentinel = 1";
    const indent = "    ";
    const typed = "    x";
    const finalText = `class Record:\n${typed}\n${before}`;
    const frames = [];
    let frame;
    const observe = () => {
      if (!element.isConnected) return;
      frames.push(paintedRow());
      frame = requestAnimationFrame(observe);
    };
    const changes = [];
    const publication = editor.getBuffer().onDidApplyChanges(() => changes.push(editor.getText()));
    const received = Promise.withResolvers();
    hiddenInput.addEventListener("textInput", (event) => received.resolve(event), { once: true });
    let gate;
    try {
      await waitForFrames(() => paintedRow() === before, { description: "initial editor rows" });
      frame = requestAnimationFrame(observe);
      gate = hold();
      await ipcRenderer.invoke("lumine:window", "sendInputEvent", {
        type: "keyDown",
        keyCode: "Enter",
      });
      await ipcRenderer.invoke("lumine:window", "sendInputEvent", {
        type: "keyUp",
        keyCode: "Enter",
      });
      await gate.ready;
      await ipcRenderer.invoke("lumine:window", "sendInputEvent", { type: "char", keyCode: "x" });
      const event = await received.promise;
      assert.equal(event.isTrusted, true);
      assert.equal(event.data, "x");
      for (let i = 0; i < 2; i++) await new Promise(requestAnimationFrame);
      assert.ok(frames.length > 0);
      assert.equal(
        frames.every((text) => text === before),
        true,
      );
      assert.deepEqual(changes, []);

      gate.release();
      await waitForFrames(() => paintedRow() === typed, { description: "indented typed row" });
      await editor.whenGrammarSettled();
      for (let i = 0; i < 2; i++) await new Promise(requestAnimationFrame);
      const firstChanged = frames.findIndex((text) => text !== before);
      assert.ok(firstChanged >= 0);
      const changedFrames = frames.slice(firstChanged);
      const firstTyped = changedFrames.indexOf(typed);
      assert.ok(firstTyped >= 0);
      assert.equal(
        changedFrames.slice(0, firstTyped).every((text) => text === indent),
        true,
      );
      assert.equal(
        changedFrames.slice(firstTyped).every((text) => text === typed),
        true,
      );
      assert.deepEqual(changes, [`class Record:\n${indent}\n${before}`, finalText]);
      assert.equal(editor.getText(), finalText);
      assert.deepEqual(editor.getCursorBufferPosition().serialize(), [1, 5]);
    } finally {
      gate?.release();
      cancelAnimationFrame(frame);
      publication.dispose();
      bindings.dispose();
    }
  });

  it("does not replay queued typing at an independently moved cursor after cancelling Enter", async () => {
    const source = "class Record:\nother = 1";
    await start(source);
    editor.setCursorBufferPosition([0, Infinity]);
    const gate = hold();
    const newline = dispatchInput(editor, () => editor.insertNewline());
    await gate.ready;
    const typed = dispatchInput(editor, () => editor.insertText("x"));
    editor.setCursorBufferPosition([1, 0]);
    gate.release();
    const results = await Promise.all([newline, typed]);
    assert.equal(results[0], false);
    assert.equal(results[1], false);
    assert.equal(editor.getText(), source);
    assert.deepEqual(editor.getCursorBufferPosition().serialize(), [1, 0]);
    await dispatchInput(editor, () => editor.insertText("x"));
    assert.equal(editor.getText(), "class Record:\nxother = 1");
    editor.undo();
    assert.equal(editor.getText(), source);
    assert.deepEqual(editor.getCursorBufferPosition().serialize(), [1, 0]);
  });

  it("drops queued typing after an asynchronous preparation failure and accepts fresh input", async (testContext) => {
    const mode = await start("class Record:");
    editor.moveToEndOfLine();
    const prepare = testContext.mock.method(mode, "prepareInputIndentation", async () => {
      throw new Error("input preparation failed");
    });
    const failed = dispatchInput(editor, () => editor.insertNewline());
    const typed = dispatchInput(editor, () => editor.insertText("x"));
    await assert.rejects(
      failed,
      (error) => error instanceof Error && error.message === "input preparation failed",
    );
    assert.equal(await typed, false);
    assert.equal(editor.getText(), "class Record:");
    assert.equal(prepare.mock.callCount(), 1);
    await dispatchInput(editor, () => editor.insertText("x"));
    assert.equal(editor.getText(), "class Record:x");
    assert.equal(prepare.mock.callCount(), 1);
  });

  it("settles the input accepted before a completion intent and rejects later input", async () => {
    await start("class Record:");
    editor.moveToEndOfLine();
    const gate = hold();
    const first = dispatchInput(editor, () => editor.insertNewline());
    await gate.ready;
    const second = dispatchInput(editor, () => editor.insertText("field"));
    const ready = editor.whenPendingTextInputSettled();
    gate.release();
    await Promise.all([first, second]);
    assert.equal(await ready, true);
    assert.equal(editor.getText(), "class Record:\n    field");
  });

  it("keeps a deferred package edit in the original input and releases that identity afterwards", async () => {
    await start("");
    editor.update({ autoIndent: false });
    const events = [];
    editor.onDidSettleTextInput(({ text }) => events.push(text));
    let publish;
    const first = editor.dispatchTextInput({ kind: "insert", text: "a" }, async () => {
      publish = editor.captureTextInputPublication();
      await Promise.resolve();
      return publish(() => {
        assert.ok(editor.isApplyingTextInput());
        return editor.insertText("a");
      });
    });
    const next = editor.dispatchTextInput({ kind: "insert", text: "b" }, () =>
      editor.insertText("b"),
    );
    await Promise.all([first, next]);
    await publish(() => {
      assert.equal(editor.isApplyingTextInput(), false);
      return editor.insertText("c");
    });
    assert.equal(editor.getText(), "abc");
    assert.deepEqual(events, ["a", "b"]);
  });

  it("emits the settled input with revisions after prepared indentation is published", async () => {
    await start("class Record:");
    editor.moveToEndOfLine();
    const events = [];
    editor.onDidSettleTextInput((input) => events.push({ input, source: editor.getText() }));
    const buffer = editor.getBuffer();
    const beforeRevision = buffer.getTextRevision();
    const gate = hold();
    const first = editor.dispatchTextInput({ kind: "insert", text: "\n" }, () =>
      editor.insertNewline(),
    );
    await gate.ready;
    assert.deepEqual(events, []);
    gate.release();
    await first;
    assert.equal(events.length, 1);
    assert.partialDeepStrictEqual(events[0].input, {
      kind: "insert",
      text: "\n",
      beforeRevision,
      afterRevision: buffer.getTextRevision(),
    });
    assert.equal(events[0].source, "class Record:\n    ");
    await editor.insertText("field");
    assert.equal(events.length, 1);
  });

  it("cancels a waiting completion immediately when newer input is accepted", async () => {
    await start("class Record:");
    editor.moveToEndOfLine();
    const gate = hold(),
      first = dispatchInput(editor, () => editor.insertNewline());
    await gate.ready;
    const ready = editor.whenPendingTextInputSettled();
    const second = dispatchInput(editor, () => editor.insertText("field"));
    try {
      assert.equal(await ready, false);
    } finally {
      gate.release();
    }
    await Promise.all([first, second]);
    assert.equal(editor.getText(), "class Record:\n    field");
  });

  it("repeats Enter on whitespace-only rows without syntax requests and groups insertion hooks", async (testContext) => {
    const original = "class Record:\n\t  ";
    await start(original);
    editor.setCursorBufferPosition([1, Infinity]);
    const scan = testContext.mock.method(
      editor.getBuffer().getLanguageMode(),
      "prepareInputIndentation",
    );
    editor.onWillPublishTextInsertion(({ editor: target, range }) =>
      target.setIndentationForBufferRow(range.start.row, 0),
    );
    const publications = [];
    editor.getBuffer().onDidApplyChanges(() => publications.push(editor.getText()));
    for (let i = 0; i < 20; i++) await editor.insertNewline();
    assert.equal(scan.mock.callCount(), 0);
    assert.equal(publications.length, 20);
    assert.equal(
      publications.every((text) => text.endsWith("\n\t  ")),
      true,
    );
    for (let i = 0; i < 20; i++) editor.undo();
    assert.equal(editor.getText(), original);
  });

  it("keeps the confirmed prefix when consecutive Enter keys move the same text down", async (t) => {
    const original = "if ready:work()\r\nfinish()";
    const mode = await start(original);
    editor.setCursorBufferPosition([0, 9]);
    const scan = t.mock.method(mode, "prepareInputIndentation");
    const press = () =>
      editor.dispatchTextInput({ kind: "insert", text: "\n" }, () => editor.insertNewline());
    const hooks = t.mock.fn();
    editor.onWillPublishTextInsertion(hooks);
    await Promise.all(Array.from({ length: 5 }, press));
    assert.equal(scan.mock.callCount(), 1);
    assert.equal(hooks.mock.callCount(), 5);
    assert.equal(editor.getText(), "if ready:" + "\r\n    ".repeat(5) + "work()\r\nfinish()");
    assert.deepEqual(editor.getCursorBufferPosition().serialize(), [5, 4]);
    for (let i = 0; i < 5; i++) editor.undo();
    assert.equal(editor.getText(), original);
    for (let i = 0; i < 5; i++) editor.redo();
    assert.deepEqual(editor.getCursorBufferPosition().serialize(), [5, 4]);
    await press();
    assert.equal(scan.mock.callCount(), 2);
  });

  it("retains a partial space prefix on repeated Enter with whitespace cleanup", async (t) => {
    const mode = await start("if ready: work()");
    editor.setCursorBufferPosition([0, 9]);
    const scan = t.mock.method(mode, "prepareInputIndentation");
    editor.onWillPublishTextInsertion(({ editor: draft, range }) => {
      if (draft.getBuffer().isRowBlank(range.start.row))
        draft.setIndentationForBufferRow(range.start.row, 0);
    });
    for (let i = 0; i < 5; i++)
      await editor.dispatchTextInput({ kind: "insert", text: "\n" }, () => editor.insertNewline());
    assert.equal(scan.mock.callCount(), 1);
    assert.equal(editor.getText(), "if ready:" + "\n".repeat(5) + "     work()");
    assert.deepEqual(editor.getCursorBufferPosition().serialize(), [5, 4]);
  });

  it("checks syntax again after a cursor gesture between Enter keys", async (t) => {
    const mode = await start("if ready:work()");
    editor.setCursorBufferPosition([0, 9]);
    const scan = t.mock.method(mode, "prepareInputIndentation");
    const press = () =>
      editor.dispatchTextInput({ kind: "insert", text: "\n" }, () => editor.insertNewline());
    await press();
    editor.moveLeft();
    editor.moveRight();
    await press();
    assert.equal(scan.mock.callCount(), 2);
    assert.equal(editor.lineTextForBufferRow(2), "    work()");
  });

  it("checks the new suffix when an insertion observer changes it and queues Enter", async (t) => {
    const mode = await start("function abc() {execute()\n}", "source.js");
    editor.setCursorBufferPosition([0, 16]);
    const scan = t.mock.method(mode, "prepareInputIndentation");
    const press = () =>
      editor.dispatchTextInput({ kind: "insert", text: "\n" }, () => editor.insertNewline());
    let queued;
    const listener = editor.onDidInsertText(() => {
      listener.dispose();
      editor.getBuffer().setTextInRange(
        [
          [1, 4],
          [2, 1],
        ],
        "}",
      );
      editor.setCursorBufferPosition([1, 4]);
      queued = press();
    });
    await press();
    await queued;
    assert.equal(editor.getText(), "function abc() {\n    \n}");
    assert.deepEqual(editor.getCursorBufferPosition().serialize(), [2, 0]);
    assert.equal(scan.mock.callCount(), 2);
    editor.undo();
    assert.equal(editor.getText(), "function abc() {\n    }");
  });

  it("checks syntax after an observer moves the caret away and back during publication", async (t) => {
    const mode = await start("if ready:work()");
    editor.setCursorBufferPosition([0, 9]);
    const scan = t.mock.method(mode, "prepareInputIndentation");
    const press = () =>
      editor.dispatchTextInput({ kind: "insert", text: "\n" }, () => editor.insertNewline());
    const listener = editor.onDidInsertText(() => {
      listener.dispose();
      editor.moveLeft();
      editor.moveRight();
    });
    await press();
    await press();
    assert.equal(scan.mock.callCount(), 2);
    assert.equal(editor.lineTextForBufferRow(2), "    work()");
  });

  for (const repeated of [false, true])
    it(`applies a queued grammar setting before ${repeated ? "repeated" : "direct"} Enter`, async (t) => {
      const key = "language-javascript.indentation.alignCaseWithSwitch";
      const mode = await start("switch (value) {case 0: break;\n}", "source.js");
      const scan = t.mock.method(mode, "prepareInputIndentation");
      const press = () =>
        editor.dispatchTextInput({ kind: "insert", text: "\n" }, () => editor.insertNewline());
      editor.setCursorBufferPosition([0, 16]);
      await press();
      await editor.whenGrammarSettled();
      const first = "switch (value) {\n    case 0: break;\n}";
      assert.equal(editor.getText(), first);
      try {
        lumine.config.set(key, true);
        await (repeated ? press() : editor.insertNewline());
        assert.equal(editor.getText(), "switch (value) {\n    \ncase 0: break;\n}");
        assert.deepEqual(editor.getCursorBufferPosition().serialize(), [2, 0]);
        assert.equal(scan.mock.callCount(), 2);
        editor.undo();
        assert.equal(editor.getText(), first);
        assert.deepEqual(editor.getCursorBufferPosition().serialize(), [1, 4]);
      } finally {
        lumine.config.unset(key);
      }
    });

  it("keeps ordinary typing synchronous and cancels a stale target during configuration", async (t) => {
    const key = "language-javascript.indentation.alignCaseWithSwitch";
    const mode = await start("function f() {\n    value\n}", "source.js");
    const scan = t.mock.method(mode, "prepareInputIndentation");
    editor.setCursorBufferPosition([1, 9]);
    const gate = Promise.withResolvers();
    const request = service.client.request.bind(service.client);
    t.mock.method(service.client, "request", (operation, ...args) =>
      operation === "configure"
        ? gate.promise.then(() => request(operation, ...args))
        : request(operation, ...args),
    );
    try {
      lumine.config.set(key, true);
      assert.equal(Boolean(editor.insertText("_suffix")?.then), false);
      const pending = editor.insertNewline();
      assert.equal(scan.mock.callCount(), 0);
      editor.moveLeft();
      assert.equal(await pending, false);
      assert.equal(editor.getText(), "function f() {\n    value_suffix\n}");
      assert.equal(scan.mock.callCount(), 0);
    } finally {
      gate.resolve();
      await service.ensureEnvironment();
      lumine.config.unset(key);
    }
  });

  it("keeps repeated grouped Enter commands in one undo step", async () => {
    await start("class Record:");
    editor.moveToEndOfLine();
    editor.undoGroupingInterval = 10000;
    for (let i = 0; i < 10; i++) await editor.insertNewline({ groupUndo: true });
    const after = editor.getText();
    editor.undo();
    assert.equal(editor.getText(), "class Record:");
    editor.redo();
    assert.equal(editor.getText(), after);
  });

  it("inserts repeated newlines before plain text without speculative syntax requests", async (testContext) => {
    await lumine.packages.activatePackage("language-text");
    const original = "first line\n" + "    next line\n".repeat(10000);
    const mode = await start(original, "text.plain");
    assert.equal(mode.canIndentWithoutSyntax(), true);
    editor.setCursorBufferPosition([0, 0]);
    const scan = testContext.mock.method(mode, "prepareInputIndentation");
    for (let i = 0; i < 20; i++) await dispatchInput(editor, () => editor.insertNewline());
    assert.equal(scan.mock.callCount(), 0);
    assert.equal(editor.getText(), "\n".repeat(20) + original);
    assert.deepEqual(editor.getCursorBufferPosition().serialize(), [20, 0]);
    for (let i = 0; i < 20; i++) editor.undo();
    assert.equal(editor.getText(), original);
  });

  it("inserts leading newlines in Python without awaiting syntax, even while it is pending", async (testContext) => {
    const original = "# generated header\n" + "class Record:\n    field = 1\n\n".repeat(10000);
    const mode = await start(original);
    editor.setCursorBufferPosition([0, 0]);
    const scan = testContext.mock.method(mode, "prepareInputIndentation", () => {
      throw new Error("Leading blank rows must not request indentation syntax");
    });
    const publications = [];
    const sub = editor
      .getBuffer()
      .onDidApplyChanges(() => publications.push(editor.getCursorBufferPosition()));
    for (let i = 0; i < 50; i++) await dispatchInput(editor, () => editor.insertNewline());
    sub.dispose();
    assert.equal(scan.mock.callCount(), 0);
    assert.equal(publications.length, 50);
    assert.equal(editor.getText(), "\n".repeat(50) + original);
    assert.deepEqual(editor.getCursorBufferPosition().serialize(), [50, 0]);
    for (let i = 0; i < 50; i++) editor.undo();
    assert.equal(editor.getText(), original);
  });

  it("still resolves indentation when a blank row follows real code", async (testContext) => {
    const mode = await start("if ready:\n\n    value = 1");
    editor.setCursorBufferPosition([2, 0]);
    const scan = testContext.mock.method(mode, "prepareInputIndentation");
    await editor.insertNewline();
    assert.notEqual(scan.mock.callCount(), 0);
    assert.equal(editor.getText(), "if ready:\n\n\n    value = 1");
  });

  it("matches syntax-resolved newline indentation for split prefixes, selections and multiple cursors", async () => {
    await lumine.packages.activatePackage("language-text");
    const original = "\t  first line\r\n    next line\r\n\tlast line";
    const scenarios = [
      [
        [
          [0, 0],
          [0, 0],
        ],
      ],
      [
        [
          [0, 1],
          [0, 1],
        ],
      ],
      [
        [
          [0, 3],
          [0, 3],
        ],
      ],
      [
        [
          [0, 8],
          [0, 8],
        ],
      ],
      [
        [
          [0, 8],
          [1, 2],
        ],
      ],
      [
        [
          [0, 1],
          [0, 1],
        ],
        [
          [0, 8],
          [0, 8],
        ],
        [
          [2, 1],
          [2, 1],
        ],
      ],
    ];
    for (const softTabs of [true, false]) {
      editor.update({ softTabs });
      for (const ranges of scenarios) {
        const results = [];
        for (const useLocal of [false, true]) {
          const mode = await start(original, "text.plain");
          if (!useLocal) mode.canIndentWithoutSyntax = () => false;
          editor.setSelectedBufferRanges(ranges);
          const before = editor.getSelectedBufferRanges();
          try {
            await editor.insertNewline();
          } catch (error) {
            throw new Error(JSON.stringify({ softTabs, ranges, useLocal }), { cause: error });
          }
          results.push({ text: editor.getText(), ranges: editor.getSelectedBufferRanges() });
          editor.undo();
          assert.equal(editor.getText(), original);
          assert.deepEqual(editor.getSelectedBufferRanges(), before);
          editor.redo();
          assert.equal(editor.getText(), results.at(-1).text);
        }
        assert.deepEqual(results[1], results[0]);
      }
    }
  });

  it("resolves queued typing against the completed newline rather than its old row", async () => {
    await start("if (ready) {", "source.js");
    editor.moveToEndOfLine();
    const gate = hold(),
      newline = editor.insertNewline();
    await gate.ready;
    const closing = editor.insertText("}");
    gate.release();
    await Promise.all([newline, closing]);
    assert.equal(editor.getText(), "if (ready) {\n}");
  });

  it("inserts above the first line and an indented row independently with multiple cursors", async () => {
    const original = "class Record:\n    field = 1\n";
    await start(original);
    editor.setSelectedBufferRanges([
      [
        [0, 3],
        [0, 3],
      ],
      [
        [1, 6],
        [1, 6],
      ],
    ]);
    const before = editor.getSelectedBufferRanges();
    await editor.insertNewlineAbove();
    assert.equal(editor.getText(), "\nclass Record:\n    \n    field = 1\n");
    assert.deepEqual(
      editor.getCursorBufferPositions().map((p) => p.serialize()),
      [
        [0, 0],
        [2, 4],
      ],
    );
    editor.undo();
    assert.equal(editor.getText(), original);
    assert.deepEqual(editor.getSelectedBufferRanges(), before);
  });

  it("publishes a small indentation edit as a local range in a long document", async (testContext) => {
    const text = "class Record:\n" + "    value = 1\n".repeat(10000);
    await start(text);
    editor.setCursorBufferPosition([0, Infinity]);
    const streaming = testContext.mock.method(
      require("../../../src/buffer/text-buffer").prototype,
      "applyTextEdits",
    );
    const changes = [];
    const published = [];
    editor.getBuffer().onDidApplyChanges((batch) => {
      changes.push(...batch.changes);
      published.push(editor.lineTextForBufferRow(1));
    });
    await editor.insertNewline();
    assert.equal(streaming.mock.callCount(), 0);
    assert.deepEqual(published, ["    "]);
    assert.equal(
      changes.every((c) => c.oldRange.end.row <= 1 && c.newRange.end.row <= 1),
      true,
    );
    assert.equal(
      changes.reduce((n, c) => n + c.newTextSource.length, 0),
      5,
    );
    editor.undo();
    assert.equal(editor.getText(), text);
  });

  it("uses the same atomic mechanism for direct selection insertion", async () => {
    await start("class Record:");
    editor.moveToEndOfLine();
    const changes = [];
    editor.getBuffer().onDidApplyChanges(() => changes.push(editor.getText()));
    await editor.getLastSelection().insertText("\n", { autoIndentNewline: true });
    assert.deepEqual(changes, ["class Record:\n    "]);
  });

  it("keeps newline and indentation transport local for 128 cursors beyond the string limit", async (testContext) => {
    const { PieceTree } = require("../../../src/text/model/text-model");
    let source = new PieceTree("a\n".repeat(1024));
    while (source.canMaterialize()) source = source.replace(source.length, source.length, source);
    editor.getBuffer().setTextInRange(editor.getBuffer().getRange(), source);
    const mode = editor.getBuffer().getLanguageMode();
    mode.scanPreparedIndentation = () => {
      throw new Error("Bounded input must not use the bulk indentation stream");
    };
    mode.prepareInputIndentation = async ({ changes, ranges }) => {
      assert.equal(changes.length, 128);
      assert.equal(
        changes.every((c) => c.newTextSource.length === 1),
        true,
      );
      const levels = [];
      for (const [start, end] of ranges) {
        for (let row = start; row <= end; row++) levels.push([row, 1]);
      }
      return { kind: "ready", levels };
    };
    editor.setSelectedBufferRanges(
      Array.from({ length: 128 }, (_, i) => [
        [i * 10000 + 1, 1],
        [i * 10000 + 1, 1],
      ]),
    );
    const before = editor.getSelectedBufferRanges();
    const applied = [];
    editor.getBuffer().onDidApplyChanges((batch) => applied.push(...batch.changes));
    const materialize = PieceTree.prototype.toString;
    testContext.mock.method(PieceTree.prototype, "toString", function () {
      if (this.length > 65536) throw new Error("Unbounded materialization");
      return materialize.call(this);
    });
    await editor.insertNewline();
    assert.equal(applied.length, 256);
    assert.equal(
      applied.every((c) => c.newTextSource.length <= 4),
      true,
    );
    assert.equal(editor.getBuffer().getLength(), source.length + 128 * 5);
    const after = editor.getBuffer().getTextSnapshot();
    editor.undo();
    assert.equal(editor.getBuffer().getTextSnapshot().equals(source), true);
    assert.deepEqual(editor.getSelectedBufferRanges(), before);
    editor.redo();
    assert.equal(editor.getBuffer().getTextSnapshot().equals(after), true);
  });
});
