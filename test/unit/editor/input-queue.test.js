const { test } = require("node:test");
const assert = require("node:assert/strict");
const TextEditor = require("../../../src/editor/text-editor");
const TextBuffer = require("../../../src/buffer/text-buffer");
const dispatch = require("../../../src/editor/input/input-queue");
const { inputFor } = require("../../../src/editor/input/input-lifecycle");

function fixture(t) {
  const clipboard = TextEditor.clipboard;
  TextEditor.setClipboard({});
  t.after(() => TextEditor.setClipboard(clipboard));
  const editor = new TextEditor({ buffer: new TextBuffer("abc"), autoIndent: false });
  t.after(() => editor.destroy());
  return editor;
}

for (const observed of [false, true]) {
  test(`input ownership during insertion with settlement listener = ${observed}`, (t) => {
    const editor = fixture(t);
    const events = [];
    if (observed) {
      editor.onDidSettleTextInput(({ text }) => events.push([text, editor.isApplyingTextInput()]));
    }
    editor.onDidInsertText(({ text }) => events.push([text, editor.isApplyingTextInput()]));
    assert.equal(editor.isApplyingTextInput(), false);
    const result = editor.dispatchTextInput({ kind: "insert", text: "x" }, () => {
      editor.insertText("x");
      return 42;
    });
    assert.equal(result, 42);
    assert.deepEqual(
      events,
      observed
        ? [
            ["x", true],
            ["x", false],
          ]
        : [["x", true]],
    );
    assert.equal(editor.isApplyingTextInput(), false);
  });

  test(`delayed publication belongs only to its input with settlement listener = ${observed}`, async (t) => {
    const editor = fixture(t);
    if (observed) editor.onDidSettleTextInput(() => {});
    let publish;
    const pending = editor.dispatchTextInput({ kind: "paste" }, async () => {
      publish = dispatch.capturePublication(editor);
      await Promise.resolve();
      assert.equal(editor.isApplyingTextInput(), false);
      publish(() => {
        assert.equal(editor.isApplyingTextInput(), true);
        editor.insertText("p");
      });
    });
    assert.equal(editor.isApplyingTextInput(), false);
    await pending;
    assert.equal(editor.getText(), "pabc");
    editor.dispatchTextInput({ kind: "insert", text: "x" }, () => {
      const version = inputFor(editor).activeVersion;
      publish(() => {
        assert.equal(inputFor(editor).activeVersion, version);
      });
    });
  });

  test(`indentation orders subsequent input with settlement listener = ${observed}`, async (t) => {
    const editor = fixture(t);
    if (observed) editor.onDidSettleTextInput(() => {});
    const indent = Promise.withResolvers();
    const first = editor.dispatchTextInput({ kind: "insert", text: "\n" }, () => {
      editor.autoIndentAtTransactionEndPromise = indent.promise.finally(() => {
        editor.autoIndentAtTransactionEndPromise = null;
      });
      return "first";
    });
    const second = editor.dispatchTextInput({ kind: "insert", text: "y" }, () =>
      editor.insertText("y"),
    );
    assert.equal(editor.getText(), "abc");
    indent.resolve();
    assert.equal(await first, "first");
    await second;
    assert.equal(editor.getText(), "yabc");
  });
}

test("a failed input releases ownership for later commands and inputs", async (t) => {
  const editor = fixture(t);
  const failure = new Error("failed input");
  assert.throws(
    () =>
      editor.dispatchTextInput({ kind: "insert" }, () => {
        throw failure;
      }),
    failure,
  );
  await assert.rejects(
    editor.dispatchTextInput({ kind: "paste" }, () => Promise.reject(failure)),
    failure,
  );
  dispatch(editor, () => assert.equal(editor.isApplyingTextInput(), false));
  editor.dispatchTextInput({ kind: "insert" }, () =>
    assert.equal(editor.isApplyingTextInput(), true),
  );
});

test("two splits share text without sharing pending inputs, cancellation or versions", async (t) => {
  const left = fixture(t);
  const right = new TextEditor({ buffer: left.getBuffer(), autoIndent: false });
  t.after(() => right.destroy());
  const gate = Promise.withResolvers();
  const first = left.dispatchTextInput({ kind: "insert" }, () => gate.promise);
  const rightVersion = inputFor(right).version;
  assert.equal(left.hasPendingTextInput(), true);
  assert.equal(right.hasPendingTextInput(), false);
  const cancelled = new AbortController();
  const wait = left.whenPendingTextInputSettled({ signal: cancelled.signal });
  cancelled.abort();
  assert.equal(await wait, false);
  assert.equal(left.hasPendingTextInput(), true);
  assert.equal(inputFor(right).version, rightVersion);
  assert.equal(
    right.dispatchTextInput({ kind: "insert" }, () => "now"),
    "now",
  );
  assert.equal(inputFor(right).version, rightVersion + 1);
  gate.resolve("left");
  assert.equal(await first, "left");
  assert.equal(left.hasPendingTextInput(), false);
});

test("finishing an obsolete preparation cannot clear its replacement", async () => {
  const state = inputFor({});
  const old = Promise.withResolvers();
  const fresh = Promise.withResolvers();
  const first = state.enqueuePreparation(() => old.promise);
  const oldController = state.beginPreparation();
  state.cancelPreparation();
  assert.equal(oldController.signal.aborted, true);
  const next = state.enqueuePreparation(() => fresh.promise);
  const current = state.beginPreparation();
  state.finishPreparation(oldController);
  old.resolve(false);
  assert.equal(await first, false);
  assert.equal(state.preparing, true);
  assert.equal(current.signal.aborted, false);
  state.finishPreparation(current);
  fresh.resolve(true);
  assert.equal(await next, true);
  assert.equal(state.preparing, false);
  assert.equal(state.pendingPreparation, undefined);
});
