const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const TextEditor = require("../../../src/editor/text-editor");
const TextBuffer = require("../../../src/buffer/text-buffer");
const NullLanguageMode = require("../../../src/syntax/null-language-mode");
const { setTimeout, clearTimeout } = require("node:timers");

describe("Indentation request cancellation", () => {
  let editor, survivor, buffer, mode, release, reject;

  beforeEach(() => {
    buffer = new TextBuffer({ text: "first\nsecond" });
    mode = new NullLanguageMode({ buffer });
    const pending = new Promise((resolve, rejectPromise) => {
      release = resolve;
      reject = rejectPromise;
    });
    Object.assign(mode, {
      useAsyncParsing: true,
      useAsyncIndent: true,
      atTransactionEnd: () => pending,
      atGrammarSettlement: () => pending,
      suggestedIndentForBufferRow: () => pending,
      suggestedIndentForEditedBufferRow: () => pending,
      suggestedIndentForBufferRows: () => pending,
      suggestedIndentForBufferRowsAtRows: () => pending,
    });
    buffer.setLanguageMode(mode);
    editor = new TextEditor({ buffer, tabLength: 2, softTabs: true });
    survivor = new TextEditor({ buffer, tabLength: 2, softTabs: true });
  });

  afterEach(() => {
    release(undefined);
    editor.destroy();
    survivor.destroy();
  });

  const operations = {
    transaction: () => editor.scheduleIndentAdjustment(),
    row: () => editor.autoIndentBufferRow(1),
    dedent: () => editor.autoDecreaseIndentForBufferRow(1),
    range: () => editor.autoIndentBufferRows(0, 1),
    sparse: () => editor.autoIndentBufferRowsAtRows([1]),
    publication: () => {
      mode.publicationPending = true;
      return editor.autoIndentBufferRows(0, 1);
    },
  };

  async function settlesWithoutProvider(promise) {
    let timer;
    try {
      return await Promise.race([
        promise.then(() => true),
        new Promise((resolve) => (timer = setTimeout(() => resolve(false), 50))),
      ]);
    } finally {
      clearTimeout(timer);
    }
  }

  for (const [operation, invoke] of Object.entries(operations)) {
    for (const invalidation of ["close", "grammar replacement"]) {
      it(`releases a pending ${operation} after ${invalidation} without waiting for its provider`, async () => {
        const pending = invoke();
        assert.equal(editor.hasPendingIndentation(), true);
        if (invalidation === "close") editor.destroy();
        else buffer.setLanguageMode(new NullLanguageMode({ buffer }));

        assert.equal(await settlesWithoutProvider(pending), true);
        assert.equal(editor.hasPendingIndentation(), false);
        assert.equal(buffer.isDestroyed(), false);
        assert.equal(buffer.getText(), "first\nsecond");
      });
    }
  }

  it("does not let a retired transaction block indentation in its replacement grammar", async () => {
    const retired = editor.scheduleIndentAdjustment();
    const replacement = new NullLanguageMode({ buffer });
    Object.assign(replacement, {
      useAsyncParsing: true,
      useAsyncIndent: true,
      atTransactionEnd: () =>
        Promise.resolve({ range: new TextBuffer.Range([1, 0], [1, 6]), autoIndentRequests: 1 }),
      suggestedIndentForBufferRows: () => new Map([[1, 1]]),
    });
    buffer.setLanguageMode(replacement);
    const settled = await settlesWithoutProvider(editor.whenGrammarSettled());
    assert.equal(settled, true);
    if (!settled) return;

    assert.equal(await settlesWithoutProvider(retired), true);
    const current = editor.scheduleIndentAdjustment();
    assert.notEqual(current, undefined);
    await current;
    assert.equal(buffer.getText(), "first\n  second");
    assert.equal(editor.hasPendingIndentation(), false);
  });

  it("leaves a shared provider available to the surviving editor", async () => {
    const retired = editor.autoIndentBufferRow(1);
    const current = survivor.autoIndentBufferRow(1);
    editor.destroy();

    assert.equal(await settlesWithoutProvider(retired), true);
    assert.equal(survivor.hasPendingIndentation(), true);
    release(2);
    await current;
    assert.equal(buffer.getText(), "first\n    second");
    assert.equal(survivor.hasPendingIndentation(), false);
  });

  it("owns a provider that replaces its language mode before returning its promise", async () => {
    const request = mode.suggestedIndentForBufferRow;
    mode.suggestedIndentForBufferRow = () => {
      buffer.setLanguageMode(new NullLanguageMode({ buffer }));
      return request();
    };

    assert.equal(await settlesWithoutProvider(editor.autoIndentBufferRow(1)), true);
    assert.equal(editor.hasPendingIndentation(), false);
    assert.equal(buffer.getText(), "first\nsecond");
  });

  it("consumes a late failure from a cancelled provider without reporting it", async (t) => {
    t.mock.method(console, "error", () => {});
    const retired = editor.scheduleIndentAdjustment();
    editor.destroy();
    assert.equal(await settlesWithoutProvider(retired), true);

    reject(new Error("Retired indentation failed"));
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.equal(console.error.mock.callCount(), 0);
    assert.equal(buffer.getText(), "first\nsecond");
  });
});
