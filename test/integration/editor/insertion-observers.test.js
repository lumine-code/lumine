const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const Service = require("../../../src/syntax/worker/service");
const WorkerMode = require("../../../src/syntax/tree-sitter/worker-language-mode");

describe("Insertion observers and automatic indentation", () => {
  const original = "if ready:\n    work()\n    els";
  async function open(t, text = original, worker = true) {
    const editor = await lumine.workspace.open();
    let service;
    t.after(async () => {
      editor.destroy();
      await service?.dispose();
    });
    editor.setText(text);
    if (worker) {
      await lumine.packages.activatePackage("language-python");
      service = new Service(lumine.grammars);
      editor.getBuffer().setLanguageMode(
        new WorkerMode({
          buffer: editor.getBuffer(),
          grammar: lumine.grammars.grammarForScopeName("source.python"),
          service,
        }),
      );
      await editor.whenGrammarSettled();
    }
    editor.update({ autoIndent: true, tabLength: 4, softTabs: true });
    editor.setCursorBufferPosition([1, Infinity]);
    editor.getBuffer().clearUndoStack();
    return editor;
  }

  it("prepares a redirected dedent once and keeps the following key in order", async (t) => {
    const editor = await open(t);
    const accepted = [];
    const inserted = [];
    const settled = [];
    editor.onWillInsertText(({ text }) => {
      accepted.push(text);
      if (text === "e") editor.setCursorBufferPosition([2, Infinity]);
    });
    editor.onDidInsertText(({ text }) => inserted.push(text));
    editor.onDidSettleTextInput(({ text }) => settled.push(text));
    const type = (text) =>
      editor.dispatchTextInput({ kind: "insert", text }, () => editor.insertText(text));
    const first = type("e");
    const second = type(":");
    assert.ok(first?.then);
    assert.equal(editor.getText(), original);
    await Promise.all([first, second]);
    assert.equal(editor.getText(), "if ready:\n    work()\nelse:");
    assert.deepEqual(accepted, ["e", ":"]);
    assert.deepEqual(inserted, accepted);
    assert.deepEqual(settled, accepted);
    editor.undo();
    editor.undo();
    assert.equal(editor.getText(), original);
  });

  it("rechecks the line after a same-length replacement with the same caret", async (t) => {
    const editor = await open(t, "if ready:\n    work()\n    abc");
    editor.setCursorBufferPosition([2, 7]);
    editor.onWillInsertText(() => {
      editor.getBuffer().setTextInRange(
        [
          [2, 4],
          [2, 7],
        ],
        "els",
      );
    });
    await editor.insertText("e");
    assert.equal(editor.lineTextForBufferRow(2), "else");
    editor.undo();
    assert.equal(editor.getText(), original);
  });

  it("checks a new cursor without discarding the original one", async (t) => {
    const editor = await open(t);
    editor.setCursorBufferPosition([1, 8]);
    editor.onWillInsertText(() => editor.addCursorAtBufferPosition([2, 7]));
    await editor.insertText("e");
    assert.equal(editor.getText(), "if ready:\n    worke()\nelse");
    assert.equal(editor.getCursorCount(), 2);
    editor.undo();
    assert.equal(editor.getText(), original);
  });

  it("uses the grammar chosen by a synchronous observer", async (t) => {
    const editor = await open(t, original, false);
    await lumine.packages.activatePackage("language-python");
    const service = new Service(lumine.grammars);
    t.after(() => service.dispose());
    editor.setCursorBufferPosition([2, 7]);
    editor.onWillInsertText(() => {
      const buffer = editor.getBuffer();
      buffer.setLanguageMode(
        new WorkerMode({
          buffer,
          grammar: lumine.grammars.grammarForScopeName("source.python"),
          service,
        }),
      );
    });
    await editor.insertText("e");
    assert.equal(editor.lineTextForBufferRow(2), "else");
  });

  it("honors indentation enabled by an observer and an explicit override", async (t) => {
    const editor = await open(t);
    editor.setCursorBufferPosition([2, 7]);
    editor.update({ autoIndent: false });
    editor.onWillInsertText(() => editor.update({ autoIndent: true }));
    await editor.insertText("e");
    assert.equal(editor.lineTextForBufferRow(2), "else");
    editor.undo();
    editor.update({ autoIndent: false });
    const result = editor.insertText("e", { autoDecreaseIndent: false });
    assert.equal(Boolean(result?.then), false);
    assert.equal(editor.lineTextForBufferRow(2), "    else");
  });

  it("respects read-only transitions and explicit permission to write", async (t) => {
    const editor = await open(t);
    editor.onWillInsertText(() => editor.update({ readOnly: true }));
    assert.equal(editor.insertText("e"), false);
    assert.equal(editor.getText(), original);
    const result = editor.insertText("e", { bypassReadOnly: true });
    assert.equal(Boolean(result?.then), false);
    assert.equal(editor.lineTextForBufferRow(1), "    work()e");
  });

  it("keeps a redirected ordinary word synchronous without running the observer twice", async (t) => {
    const editor = await open(t);
    let count = 0;
    editor.onWillInsertText(() => {
      count++;
      editor.setCursorBufferPosition([2, 7]);
    });
    const result = editor.insertText("x");
    assert.equal(Boolean(result?.then), false);
    assert.equal(editor.lineTextForBufferRow(2), "    elsx");
    assert.equal(count, 1);
  });

  it("keeps an inline replacement when its observer cancels the original key", async (t) => {
    const editor = await open(t, "first\nsecond", false);
    editor.onWillInsertText(({ text, cancel }) => {
      if (text !== "x") return;
      cancel();
      editor.insertText("y");
    });
    assert.equal(editor.insertText("x"), false);
    assert.equal(editor.getText(), "first\nsecondy");
    editor.undo();
    assert.equal(editor.getText(), "first\nsecond");
  });

  it("does not publish an invalidated insertion", async (t) => {
    const editor = await open(t);
    let current = true;
    const controller = new AbortController();
    editor.onWillInsertText(() => {
      current = false;
      controller.abort();
    });
    assert.equal(editor.insertText("x", { isCurrent: () => current }), false);
    assert.equal(editor.insertText("x", { signal: controller.signal }), false);
    assert.equal(editor.getText(), original);
  });
});
