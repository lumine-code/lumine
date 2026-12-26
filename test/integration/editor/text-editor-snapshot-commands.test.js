const { describe, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const TextEditor = require("../../../src/editor/text-editor");
const TextBuffer = require("../../../src/buffer/text-buffer");
const { PieceTree } = require("../../../src/text/model/text-model");

describe("Source-backed editing commands", () => {
  let editor;
  afterEach(() => {
    return editor?.destroy();
  });
  function create(text) {
    editor = new TextEditor({ buffer: new TextBuffer(text), autoHeight: false });
    return editor;
  }

  it("preserves native Unicode casing and code-point reversal with undo", () => {
    const original = "AΣ\u0301B ß😀𐐀\ud800";
    create(original);
    editor.selectAll();
    editor.lowerCase();
    assert.equal(editor.getText(), original.toLowerCase());
    assert.equal(editor.getSelectedText(), original.toLowerCase());
    editor.undo();
    assert.equal(editor.getText(), original);
    editor.transpose();
    assert.equal(editor.getText(), Array.from(original).reverse().join(""));
    editor.undo();
    assert.equal(editor.getText(), original);
  });

  it("prepares a large case transform asynchronously and discards stale work", async (t) => {
    create("abc Σ ".repeat(180000));
    editor.selectAll();
    const original = editor.buffer.getTextSnapshot();
    t.mock.method(editor.getLastSelection(), "getText", () => {
      throw new Error("Full selection string");
    });
    const pending = editor.upperCase();
    assert.equal(typeof pending.then, "function");
    editor.setCursorBufferPosition([0, 0]);
    assert.equal(await pending, false);
    assert.equal(editor.buffer.getTextSnapshot().equals(original), true);
    editor.selectAll();
    assert.equal(await editor.upperCase(), true);
    assert.equal(editor.buffer.getTextSnapshot().slice(0, 6), "ABC Σ ");
    editor.undo();
    assert.equal(editor.buffer.getTextSnapshot().equals(original), true);
  });

  it("inserts Enter beyond the runtime string limit without reading its line prefix", (t) => {
    create("");
    let source = new PieceTree("x".repeat(32768));
    while (source.length <= require("node:buffer").constants.MAX_STRING_LENGTH)
      source = source.replace(source.length, source.length, source);
    editor.buffer.setTextInRange(editor.buffer.getRange(), source, { normalizeLineEndings: false });
    editor.setCursorBufferPosition([0, source.length]);
    const read = t.mock.method(editor, "getTextInRange", () => {
      throw new Error("Full line prefix");
    });
    try {
      editor.getLastSelection().insertText("\n", { autoIndent: true });
    } finally {
      read.mock.restore();
    }
    assert.equal(editor.buffer.getLineCount(), 2);
    assert.equal(editor.buffer.getLength(), source.length + 1);
  });

  it("moves selected lines through immutable sources and restores exact undo", (t) => {
    create("first\n" + "x".repeat(1100000) + "\nlast");
    editor.setSelectedBufferRange([
      [1, 0],
      [2, 0],
    ]);
    const source = editor.buffer.getTextSnapshot();
    const read = t.mock.method(editor, "getTextInBufferRange", () => {
      throw new Error("Full selected lines");
    });
    try {
      editor.moveLineUp();
    } finally {
      read.mock.restore();
    }
    assert.equal(editor.buffer.getTextSnapshot().slice(1100000, 1100012), "\nfirst\nlast");
    editor.undo();
    assert.equal(editor.buffer.getTextSnapshot().equals(source), true);
  });

  it("joins a large selected block without materializing rows", async () => {
    create("a ".repeat(550000) + " \n  b\n \n c");
    editor.selectAll();
    const original = editor.buffer.getTextSnapshot();
    const marker = editor.buffer.markRange(
      [
        [0, 10],
        [0, 20],
      ],
      { invalidate: "never" },
    );
    assert.equal(await editor.joinLines(), true);
    assert.equal(editor.buffer.getLineCount(), 1);
    assert.equal(editor.buffer.getTextSnapshot().slice(-10), " a a a b c");
    assert.deepEqual(marker.getRange().serialize(), [
      [0, 10],
      [0, 20],
    ]);
    editor.undo();
    assert.equal(editor.buffer.getTextSnapshot().equals(original), true);
  });

  it("leaves all text and selections intact when native cut transport fails", async () => {
    create("one two three");
    editor.setSelectedBufferRanges([
      [
        [0, 0],
        [0, 3],
      ],
      [
        [0, 8],
        [0, 13],
      ],
    ]);
    const ranges = editor.getSelectedBufferRanges();
    const error = new RangeError("Clipboard text is too large");
    const clipboard = { write: () => Promise.reject(error) };
    await assert.rejects(editor.cutSelectedText({ clipboard }), (thrown) => thrown === error);
    assert.equal(editor.getText(), "one two three");
    assert.deepEqual(editor.getSelectedBufferRanges(), ranges);
  });

  it("cuts only after asynchronous clipboard publication and cancels stale deletion", async () => {
    create("one two");
    editor.setSelectedBufferRange([
      [0, 0],
      [0, 3],
    ]);
    let resolve;
    const clipboard = {
      write: () =>
        new Promise((done) => {
          resolve = done;
        }),
    };
    const pending = editor.cutSelectedText({ clipboard });
    assert.equal(editor.getText(), "one two");
    editor.setCursorBufferPosition([0, 7]);
    resolve();
    assert.equal(await pending, false);
    assert.equal(editor.getText(), "one two");
  });

  it("finds an exact word on a giant row without materializing that row", (t) => {
    create("a".repeat(1100000) + " needle tail");
    editor.setCursorBufferPosition([0, 1100004]);
    t.mock.method(editor, "lineTextForBufferRow", () => {
      throw new Error("Whole row");
    });
    t.mock.method(editor.buffer, "findAllInRangeSync", () => {
      throw new Error("Native whole row regex");
    });
    assert.deepEqual(editor.getLastCursor().getCurrentWordBufferRange().serialize(), [
      [0, 1100001],
      [0, 1100007],
    ]);
    assert.equal(editor.getLastCursor().isInsideWord(), true);
    assert.equal(editor.getLastCursor().hasPrecedingCharactersOnLine(), true);
  });
  it("streamed join retains legacy selection and cursor positions", async () => {
    for (const text of ["a \n  b\n c", " \t\n a\n\t", "a\n \t", "a\n\n c"]) {
      for (const selected of [false, true]) {
        const legacy = new TextEditor({ buffer: new TextBuffer(text), autoHeight: false });
        create(text);
        try {
          if (selected) {
            legacy.selectAll();
            editor.selectAll();
          } else {
            legacy.setCursorBufferPosition([0, 0]);
            editor.setCursorBufferPosition([0, 0]);
          }
          legacy.joinLines();
          await require("../../../src/editor/operations/join-lines").joinSelections(
            editor,
            editor.getSelectionsOrderedByBufferPosition(),
          );
          assert.equal(editor.getText(), legacy.getText(), JSON.stringify(text));
          assert.deepEqual(
            editor.getSelectedBufferRanges(),
            legacy.getSelectedBufferRanges(),
            JSON.stringify(text),
          );
        } finally {
          legacy.destroy();
          editor.destroy();
          editor = null;
        }
      }
    }
  });
  it("keeps mounted editors alive and coherent when a cross-buffer observer tries to destroy one", async () => {
    create("x gap");
    const other = new TextEditor({ buffer: new TextBuffer("x tail"), autoHeight: false });
    const subscription = editor.buffer.onDidChangeText(() => other.destroy());
    try {
      const plans = await Promise.all([
        editor.buffer.prepareReplaceAllMatches(/x/g, "long"),
        other.buffer.prepareReplaceAllMatches(/x/g, "long"),
      ]);
      let failure;
      try {
        TextBuffer.commitPreparedReplacements(plans);
      } catch (error) {
        failure = error;
      }
      assert.equal(failure?.committed, true);
      assert.equal(other.isDestroyed(), false);
      assert.equal(editor.getText(), "long gap");
      assert.equal(other.getText(), "long tail");
      subscription.dispose();
      editor.undo();
      other.undo();
      assert.equal(editor.getText(), "x gap");
      assert.equal(other.getText(), "x tail");
    } finally {
      subscription.dispose();
      other.destroy();
    }
  });
  for (const asynchronous of [false, true]) {
    it(`reports a ${asynchronous ? "rejected" : "thrown"} native clipboard failure once and prevents browser fallback`, async (t) => {
      create("keep this text");
      editor.selectAll();
      const component = editor.getElement().getComponent();
      const error = new RangeError("Clipboard limit");
      const clipboard = {
        didWrite: () => false,
        write() {
          if (asynchronous) return Promise.reject(error);
          throw error;
        },
      };
      t.mock.method(editor.constructor.clipboard, "createDataTransferClipboard", () => clipboard);
      const report = t.mock.method(lumine.notifications, "addError", () => {});
      const event = { clipboardData: {}, preventDefault: t.mock.fn() };
      component.pendingClipboardOperation = { type: "cut", handled: false };
      const result = component.writeClipboardEvent(event, true);
      assert.equal(event.preventDefault.mock.callCount(), 1);
      assert.equal(component.pendingClipboardOperation.handled, true);
      assert.equal(await result, false);
      assert.equal(report.mock.callCount(), 1);
      assert.equal(editor.getText(), "keep this text");
    });
  }
});
