const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const Service = require("../../../../src/syntax/worker/service");
const WorkerMode = require("../../../../src/syntax/tree-sitter/worker-language-mode");
const dispatchInput = require("../../../../src/editor/input/input-queue");
const TextEditor = require("../../../../src/editor/text-editor");

describe("Composition during asynchronous editor input", () => {
  const source = "function f() {\n    const value = 1;\n}";
  let editor, view, mode, service, settled;

  beforeEach(async () => {
    await lumine.packages.activatePackage("language-javascript");
    editor = await lumine.workspace.open();
    editor.update({ autoIndent: true, tabLength: 4, softTabs: true, undoGroupingInterval: 0 });
    editor.setText(source);
    service = new Service(lumine.grammars);
    mode = new WorkerMode({
      buffer: editor.getBuffer(),
      grammar: lumine.grammars.grammarForScopeName("source.js"),
      service,
    });
    editor.getBuffer().setLanguageMode(mode);
    await editor.whenGrammarSettled();
    editor.setCursorBufferPosition([1, 18]);
    editor.getBuffer().clearUndoStack();
    view = editor.getElement().getComponent();
    settled = [];
    editor.onDidSettleTextInput(({ kind, text, changes }) =>
      settled.push([kind, text, changes.map(({ newText }) => newText)]),
    );
  });

  afterEach(async () => {
    editor.destroy();
    await service.dispose();
  });

  function input(data) {
    view.didTextInput({ data, stopPropagation() {}, preventDefault() {} });
  }

  function end(data) {
    view.didCompositionEnd({ data, target: view.getHiddenInput() });
  }

  function delayIndentation(t) {
    const gate = Promise.withResolvers();
    const prepare = mode.prepareInputIndentation.bind(mode);
    const calls = t.mock.method(mode, "prepareInputIndentation", async (...args) => {
      await gate.promise;
      return prepare(...args);
    });
    t.after(() => gate.resolve());
    return { release: gate.resolve, calls };
  }

  it("publishes only the committed non-ASCII text when Chromium repeats the last preview", async (t) => {
    const { release, calls } = delayIndentation(t);
    view.didCompositionStart();
    view.didCompositionUpdate({ data: "a" });
    assert.equal(editor.getSelectedText(), "a");
    view.didCompositionUpdate({ data: "あ" });
    const preview = editor.getSelectedText();
    const drafts = calls.mock.callCount();
    view.didCompositionUpdate({ data: "あ" });
    input("あ");
    end("あ");
    input("X");
    release();
    await dispatchInput.pendingFor(editor);
    const committed = source.replace("1;", "あ1;");
    const expected = source.replace("1;", "あX1;");
    assert.equal(editor.getText(), expected);
    assert.equal(preview, "あ");
    assert.equal(drafts, 0);
    assert.deepEqual(settled, [
      ["composition", "あ", ["あ"]],
      ["insert", "X", ["X"]],
    ]);
    assert.deepEqual(editor.getCursorBufferPosition().serialize(), [1, 20]);
    editor.undo();
    assert.equal(editor.getText(), committed);
    editor.undo();
    assert.equal(editor.getText(), source);
    editor.redo();
    assert.equal(editor.getText(), committed);
    editor.redo();
    assert.equal(editor.getText(), expected);
  });

  it("captures the preview checkpoint after an earlier pending Enter", async (t) => {
    const { release } = delayIndentation(t);
    editor.setCursorBufferPosition([0, 14]);
    const enter = editor.dispatchTextInput({ kind: "insert", text: "\n" }, () =>
      editor.insertNewline(),
    );
    assert.ok(enter?.then);
    view.didCompositionStart();
    view.didCompositionUpdate({ data: "a" });
    release();
    await dispatchInput.pendingFor(editor);
    const indented = source.replace("{\n", "{\n    \n");
    assert.equal(editor.getText(), indented.replace("    \n", "    a\n"));
    end("ą");
    input("ą");
    await dispatchInput.pendingFor(editor);
    assert.equal(editor.getText(), indented.replace("    \n", "    ą\n"));
    assert.deepEqual(
      settled.map(([kind, text]) => [kind, text]),
      [
        ["insert", "\n"],
        ["composition", "ą"],
      ],
    );
    editor.undo();
    assert.equal(editor.getText(), indented);
    editor.undo();
    assert.equal(editor.getText(), source);
  });

  it("restores a replaced selection on an empty composition commit", async () => {
    editor.setSelectedBufferRange([
      [1, 10],
      [1, 15],
    ]);
    view.didCompositionStart();
    view.didCompositionUpdate({ data: "a" });
    view.didCompositionUpdate({ data: "" });
    input("");
    end("");
    await dispatchInput.pendingFor(editor);
    assert.equal(editor.getText(), source);
    assert.equal(editor.getSelectedText(), "value");
    assert.deepEqual(settled, []);
    input("n");
    await dispatchInput.pendingFor(editor);
    assert.equal(editor.getText(), source.replace("value", "n"));
    assert.equal(settled[0][0], "insert");
  });

  it("never rolls an intervening independent edit back with the preview", async () => {
    view.didCompositionStart();
    view.didCompositionUpdate({ data: "a" });
    editor.getBuffer().insert([0, 0], "// saved\n");
    const before = editor.getText();
    input("ą");
    end("ą");
    await dispatchInput.pendingFor(editor);
    assert.equal(editor.getText(), before);
    assert.deepEqual(settled, []);
  });

  it("allows a new composition after releasing a handled command key", async () => {
    view.didKeydown({ code: "Enter", key: "Enter", defaultPrevented: true });
    view.didKeyup({ code: "Enter", key: "Enter" });
    view.didCompositionStart();
    view.didCompositionUpdate({ data: "a" });
    const preview = editor.getSelectedText();
    input("ą");
    end("ą");
    await dispatchInput.pendingFor(editor);
    assert.equal(preview, "a");
    assert.equal(editor.getText(), source.replace("1;", "ą1;"));
    assert.deepEqual(settled, [["composition", "ą", ["ą"]]]);
  });

  it("restores a cancelled preview even without a textInput event", async () => {
    editor.setSelectedBufferRange([
      [1, 10],
      [1, 15],
    ]);
    view.didCompositionStart();
    view.didCompositionUpdate({ data: "a" });
    end("");
    await dispatchInput.pendingFor(editor);
    assert.equal(editor.getText(), source);
    input("");
    assert.equal(editor.getSelectedText(), "value");
    input("X");
    await dispatchInput.pendingFor(editor);
    assert.equal(editor.getText(), source.replace("value", "X"));
    assert.deepEqual(settled, [["insert", "X", ["X"]]]);
  });

  it("accepts a composition ending without textInput and an identical key after it", async () => {
    view.didCompositionStart();
    view.didCompositionUpdate({ data: "a" });
    end("ą");
    await dispatchInput.pendingFor(editor);
    assert.equal(editor.getText(), source.replace("1;", "ą1;"));
    view.didKeydown({ code: "KeyA" });
    input("ą");
    view.didKeyup({ code: "KeyA" });
    await dispatchInput.pendingFor(editor);
    assert.equal(editor.getText(), source.replace("1;", "ąą1;"));
    assert.deepEqual(
      settled.map(([kind]) => kind),
      ["composition", "insert"],
    );
  });

  it("does not roll back an independent change made during preview publication", async () => {
    const buffer = editor.getBuffer();
    const sub = buffer.onDidChangeText(() => {
      sub.dispose();
      buffer.insert([0, 0], "// saved\n");
    });
    view.didCompositionStart();
    view.didCompositionUpdate({ data: "a" });
    const before = editor.getText();
    assert.ok(before.startsWith("// saved\n"));
    end("");
    await dispatchInput.pendingFor(editor);
    assert.equal(editor.getText(), before);
  });

  it("discards a commit received after compositionend on a replacement editor", async (t) => {
    const other = new TextEditor();
    t.after(() => other.destroy());
    other.setText("unrelated");
    view.didCompositionStart();
    view.didCompositionUpdate({ data: "a" });
    view.element.setModel(other);
    end("ą");
    input("ą");
    await dispatchInput.pendingFor(other);
    assert.equal(other.getText(), "unrelated");
    assert.equal(editor.getText(), source);
    view.element.setModel(editor);
  });

  it("retires the preview when a different editor takes over the same element", async (t) => {
    const other = new TextEditor();
    t.after(() => other.destroy());
    other.setText("unrelated");
    view.didCompositionStart();
    view.didCompositionUpdate({ data: "a" });
    assert.equal(editor.getSelectedText(), "a");
    view.element.setModel(other);
    const restored = editor.getText();
    view.didCompositionUpdate({ data: "b" });
    view.element.setModel(editor);
    input("ą");
    end("ą");
    await dispatchInput.pendingFor(editor);
    assert.equal(other.getText(), "unrelated");
    assert.equal(restored, source);
    assert.equal(editor.getText(), source);
    assert.deepEqual(settled, []);
    input("X");
    await dispatchInput.pendingFor(editor);
    assert.equal(editor.getText(), source.replace("1;", "X1;"));
  });

  it("restores the original text if input is disabled during a preview", async () => {
    view.didCompositionStart();
    view.didCompositionUpdate({ data: "a" });
    editor.update({ readOnly: true });
    input("ą");
    end("ą");
    await dispatchInput.pendingFor(editor);
    assert.equal(editor.getText(), source);
    assert.deepEqual(settled, []);
  });

  for (const [option, disabled] of [
    ["readOnly", true],
    ["keyboardInputEnabled", false],
  ]) {
    it(`rolls back a preview ending while ${option} blocks textInput`, async () => {
      view.didCompositionStart();
      view.didCompositionUpdate({ data: "a" });
      editor.update({ [option]: disabled });
      end("ą");
      await dispatchInput.pendingFor(editor);
      assert.equal(editor.getText(), source);
      editor.update({ [option]: !disabled });
      input("K");
      await dispatchInput.pendingFor(editor);
      assert.equal(editor.getText(), source.replace("1;", "K1;"));
      assert.deepEqual(settled, [["insert", "K", ["K"]]]);
    });
  }
});
