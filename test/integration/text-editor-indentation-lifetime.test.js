const { describe, it, beforeEach, afterEach } = require("node:test");
const assert = require("node:assert/strict");
const TextEditor = require("../../src/editor/text-editor");
const TextBuffer = require("../../src/buffer/text-buffer");
const NullLanguageMode = require("../../src/syntax/null-language-mode");

describe("TextEditor", () => {
  describe("asynchronous indentation lifetime", () => {
    let fixtures, modes;
    const deferred = () => {
      let resolve, reject;
      const promise = new Promise((resolvePromise, rejectPromise) => {
        resolve = resolvePromise;
        reject = rejectPromise;
      });
      return { promise, resolve, reject };
    };
    class DeferredIndentLanguageMode extends NullLanguageMode {
      constructor(buffer) {
        super({ buffer });
        this.hints = [];
        this.transactions = [];
        this.useAsyncParsing = true;
        this.useAsyncIndent = true;
        modes.push(this);
      }

      requestHint() {
        const request = deferred();
        this.hints.push(request);
        return request.promise;
      }

      suggestedIndentForBufferRow() {
        return this.requestHint();
      }

      suggestedIndentForEditedBufferRow() {
        return this.requestHint();
      }

      suggestedIndentForBufferRows(startRow, endRow) {
        const indents = new Map();
        for (let row = startRow; row <= endRow; row++) indents.set(row, 2);
        return indents;
      }

      atTransactionEnd() {
        const request = deferred();
        this.transactions.push(request);
        return request.promise;
      }

      destroy() {
        this.destroyed = true;
        this.emitter.dispose();
      }
    }

    const buildFixture = () => {
      const buffer = new TextBuffer({ text: "first\nsecond" });
      const mode = new DeferredIndentLanguageMode(buffer);
      buffer.setLanguageMode(mode);
      const editor = new TextEditor({ buffer, tabLength: 2, softTabs: true });
      const survivor = new TextEditor({ buffer, tabLength: 2, softTabs: true });
      const fixture = { buffer, mode, editor, survivor };
      fixtures.push(fixture);
      return fixture;
    };
    const transaction = (row = 1) => ({
      range: new TextBuffer.Range([row, 0], [row, 6]),
      autoIndentRequests: 1,
    });

    beforeEach(() => {
      fixtures = [];
      modes = [];
    });
    afterEach(async () => {
      for (const fixture of fixtures) {
        fixture.editor.destroy();
        fixture.survivor.destroy();
      }
      for (const mode of modes) {
        for (const hint of mode.hints) hint.resolve(null);
        for (const request of mode.transactions) request.resolve({ range: null });
      }
      await Promise.all(
        modes
          .flatMap((mode) => [...mode.hints, ...mode.transactions])
          .map(({ promise }) => promise.catch(() => {})),
      );
    });

    for (const operation of ["autoIndentBufferRow", "autoDecreaseIndentForBufferRow"]) {
      for (const invalidation of ["close", "language change"]) {
        it(`ignores ${operation} after ${invalidation} without changing its shared buffer`, async (t) => {
          const fixture = buildFixture();
          t.mock.method(fixture.buffer, "groupLastChanges");
          const adjustment = fixture.editor[operation](1);
          if (invalidation === "close") fixture.editor.destroy();
          else fixture.buffer.setLanguageMode(new NullLanguageMode({ buffer: fixture.buffer }));
          fixture.mode.hints[0].resolve(2);
          await adjustment;

          assert.equal(fixture.buffer.isDestroyed(), false);
          assert.equal(fixture.buffer.getText(), "first\nsecond");
          assert.equal(fixture.buffer.groupLastChanges.mock.callCount(), 0);
        });
      }

      it(`applies the current ${operation} result and groups its undo history`, async (t) => {
        const fixture = buildFixture();
        t.mock.method(fixture.buffer, "groupLastChanges");
        const adjustment = fixture.editor[operation](1);
        fixture.mode.hints[0].resolve(2);
        await adjustment;

        assert.equal(fixture.buffer.getText(), "first\n    second");
        assert.equal(fixture.buffer.groupLastChanges.mock.callCount(), 1);
      });
    }

    for (const invalidation of ["close", "language change"]) {
      it(`does not schedule fallback indentation after ${invalidation}`, async (t) => {
        const fixture = buildFixture();
        t.mock.method(fixture.editor, "scheduleIndentAdjustment");
        const adjustment = fixture.editor.autoIndentBufferRow(1);
        if (invalidation === "close") fixture.editor.destroy();
        else fixture.buffer.setLanguageMode(new DeferredIndentLanguageMode(fixture.buffer));
        fixture.mode.hints[0].resolve(undefined);
        await adjustment;

        assert.equal(fixture.editor.scheduleIndentAdjustment.mock.callCount(), 0);
        assert.equal(fixture.buffer.getText(), "first\nsecond");
      });

      it(`does not apply a pending transaction's indentation after ${invalidation}`, async (t) => {
        const fixture = buildFixture();
        t.mock.method(fixture.editor, "autoIndentBufferRows");
        const adjustment = fixture.editor.scheduleIndentAdjustment();
        if (invalidation === "close") fixture.editor.destroy();
        else fixture.buffer.setLanguageMode(new NullLanguageMode({ buffer: fixture.buffer }));
        fixture.mode.transactions[0].resolve(transaction());
        await adjustment;

        assert.equal(fixture.editor.autoIndentBufferRows.mock.callCount(), 0);
        assert.equal(fixture.buffer.getText(), "first\nsecond");
        assert.equal(fixture.editor.autoIndentAtTransactionEndPromise, null);
      });
    }

    for (const newestFirst of [false, true]) {
      it(`keeps a forced replacement's ownership when the ${newestFirst ? "newer" : "older"} transaction finishes first`, async () => {
        const fixture = buildFixture();
        const older = fixture.editor.scheduleIndentAdjustment();
        const newer = fixture.editor.scheduleIndentAdjustment(true);
        const previousFlag = fixture.editor.didAdjustIndent;
        if (newestFirst) {
          fixture.mode.transactions[1].resolve(transaction(1));
          await newer;
          fixture.mode.transactions[0].resolve(transaction(0));
          await older;
        } else {
          fixture.mode.transactions[0].resolve(transaction(0));
          await older;
          assert.equal(fixture.editor.autoIndentAtTransactionEndPromise, newer);
          assert.equal(fixture.editor.didAdjustIndent, previousFlag);
          fixture.editor.scheduleIndentAdjustment();
          assert.equal(fixture.mode.transactions.length, 2);
          fixture.mode.transactions[1].resolve(transaction(1));
          await newer;
        }

        assert.equal(fixture.buffer.getText(), "first\n    second");
        assert.equal(fixture.editor.autoIndentAtTransactionEndPromise, null);
        assert.equal(fixture.editor.didAdjustIndent, false);
      });
    }

    for (const operation of [
      "autoIndentBufferRow",
      "autoDecreaseIndentForBufferRow",
      "scheduleIndentAdjustment",
    ]) {
      it(`preserves and reports the current ${operation} failure`, async (t) => {
        const fixture = buildFixture();
        const failure = new Error("Indentation failed");
        t.mock.method(console, "error", () => {});
        const adjustment = fixture.editor[operation](1);
        const request =
          operation === "scheduleIndentAdjustment"
            ? fixture.mode.transactions[0]
            : fixture.mode.hints[0];
        request.reject(failure);

        await assert.rejects(adjustment, (thrown) => thrown === failure);
        assert.deepEqual(globalThis.callArgs(console.error), [
          ["Failed to adjust editor indentation", failure],
        ]);
        assert.equal(fixture.buffer.getText(), "first\nsecond");
      });

      it(`ignores the obsolete ${operation} failure after closing its editor`, async (t) => {
        const fixture = buildFixture();
        t.mock.method(console, "error", () => {});
        const adjustment = fixture.editor[operation](1);
        fixture.editor.destroy();
        const request =
          operation === "scheduleIndentAdjustment"
            ? fixture.mode.transactions[0]
            : fixture.mode.hints[0];
        request.reject(new Error("Old indentation failed"));

        await adjustment;
        assert.equal(console.error.mock.callCount(), 0);
        assert.equal(fixture.buffer.getText(), "first\nsecond");
      });
    }
  });
});
