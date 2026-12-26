const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const TextEditor = require("../../src/text-editor");
const Range = require("../../src/range");
const { foldOperationsFor } = require("../../src/text-editor-fold-operations");
const { setTimeout, clearTimeout } = require("node:timers");
const { QueryBudgetExceeded } = require("../../src/tree-sitter-query-budget");

describe("Pending fold cancellation", () => {
  let editor, mode;
  const first = () => new Range([0, 16], [2, 0]);
  const second = () => new Range([3, 16], [5, 0]);
  beforeEach(() => {
    editor = new TextEditor();
    editor.setText("function one() {\n  value();\n}\nfunction two() {\n  value();\n}\n");
    mode = editor.getBuffer().getLanguageMode();
    mode.asynchronousSyntax = true;
  });
  afterEach(() => editor.destroy());

  it("recovers an inline fold once after a transient query timeout", async (t) => {
    mode.asynchronousSyntax = false;
    const query = (mode.getFoldableRangeContainingPoint = t.mock.fn(first));
    query.mock.mockImplementationOnce(() => {
      throw new QueryBudgetExceeded("timeout");
    });
    const pending = editor.foldBufferRow(0);
    assert.equal(query.mock.callCount(), 1);
    assert.equal(editor.isFoldedAtBufferRow(0), false);
    await pending;
    assert.equal(query.mock.callCount(), 2);
    assert.equal(editor.isFoldedAtBufferRow(0), true);
  });

  it("cancels deferred inline fold recovery when the buffer changes", async (t) => {
    mode.asynchronousSyntax = false;
    const query = (mode.getFoldableRangeContainingPoint = t.mock.fn(
      ((value) => () => {
        throw typeof value === "string" ? new Error(value) : value;
      })(new QueryBudgetExceeded("timeout")),
    ));
    const pending = editor.foldBufferRow(0);
    editor.getBuffer().append("changed");
    await pending;
    assert.equal(query.mock.callCount(), 1);
    assert.equal(editor.isFoldedAtBufferRow(0), false);
    assert.equal(foldOperationsFor(editor).pendingControllers.size, 0);
  });

  it("preserves typed failures for a persistent timeout and structural limit", async (t) => {
    mode.asynchronousSyntax = false;
    const timeout = new QueryBudgetExceeded("timeout");
    const query = (mode.getFoldableRangeContainingPoint = t.mock.fn(
      ((value) => () => {
        throw typeof value === "string" ? new Error(value) : value;
      })(timeout),
    ));
    await assert.rejects(editor.foldBufferRow(0), (thrown) =>
      require("node:util").isDeepStrictEqual(thrown, timeout),
    );
    assert.equal(query.mock.callCount(), 2);

    const limit = new QueryBudgetExceeded("match-limit");
    query.mock.resetCalls();
    query.mock.mockImplementation(
      ((value) => () => {
        throw typeof value === "string" ? new Error(value) : value;
      })(limit),
    );
    assert.throws(
      () => editor.foldBufferRow(0),
      (thrown) => require("node:util").isDeepStrictEqual(thrown, limit),
    );
    assert.equal(query.mock.callCount(), 1);
    assert.equal(editor.isFoldedAtBufferRow(0), false);
  });

  it("treats a second gutter toggle as cancellation of its pending fold", async (t) => {
    let release;
    mode.getFoldableRangeContainingPoint = t.mock.fn(
      ((value) => () => {
        return value;
      })(
        new Promise((resolve) => {
          release = resolve;
        }),
      ),
    );
    const a = editor.toggleFoldAtBufferRow(0);
    const b = editor.toggleFoldAtBufferRow(0);
    release(first());
    await Promise.all([a, b]);
    assert.equal(editor.isFoldedAtBufferRow(0), false);
    assert.equal(mode.getFoldableRangeContainingPoint.mock.callCount(), 1);
  });

  it("keeps a third toggle after the second cancelled the first", async () => {
    const releases = [];
    mode.getFoldableRangeContainingPoint = () => new Promise((resolve) => releases.push(resolve));
    const a = editor.toggleFoldAtBufferRow(0);
    const b = editor.toggleFoldAtBufferRow(0);
    const c = editor.toggleFoldAtBufferRow(0);
    for (const release of releases) release(first());
    await Promise.all([a, b, c]);
    assert.equal(editor.isFoldedAtBufferRow(0), true);
    assert.equal(releases.length, 2);
  });

  it("keeps another row's pending toggle when cancelling the first", async () => {
    const releases = [];
    mode.getFoldableRangeContainingPoint = () => new Promise((resolve) => releases.push(resolve));
    const a = editor.toggleFoldAtBufferRow(0);
    const b = editor.toggleFoldAtBufferRow(3);
    editor.toggleFoldAtBufferRow(0);
    releases[0](first());
    releases[1](second());
    await Promise.all([a, b]);
    assert.equal(editor.isFoldedAtBufferRow(0), false);
    assert.equal(editor.isFoldedAtBufferRow(3), true);
    assert.equal(foldOperationsFor(editor).pendingToggles.size, 0);
    assert.equal(foldOperationsFor(editor).pendingControllers.size, 0);
  });

  it("starts a fresh toggle after an edit invalidates the old target", async () => {
    const releases = [];
    mode.getFoldableRangeContainingPoint = () => new Promise((resolve) => releases.push(resolve));
    const a = editor.toggleFoldAtBufferRow(0);
    editor.getBuffer().append("next");
    const b = editor.toggleFoldAtBufferRow(0);
    releases[0](first());
    releases[1](first());
    await Promise.all([a, b]);
    assert.equal(editor.isFoldedAtBufferRow(0), true);
    assert.equal(foldOperationsFor(editor).pendingToggles.size, 0);
    assert.equal(foldOperationsFor(editor).pendingControllers.size, 0);
  });

  it("starts a fresh toggle after fold-all supersedes its previous request", async () => {
    const releases = [];
    let releaseAll;
    mode.getFoldableRangeContainingPoint = () => new Promise((resolve) => releases.push(resolve));
    mode.getFoldableRanges = () =>
      new Promise((resolve) => {
        releaseAll = resolve;
      });
    const a = editor.toggleFoldAtBufferRow(0);
    const all = editor.foldAll();
    const b = editor.toggleFoldAtBufferRow(0);
    releaseAll([second()]);
    for (const release of releases) release(first());
    await Promise.all([a, all, b]);
    assert.equal(releases.length, 2);
    assert.equal(editor.isFoldedAtBufferRow(0), true);
    assert.equal(editor.isFoldedAtBufferRow(3), false);
  });

  for (const command of ["foldAll", "foldAllAtIndentLevel"]) {
    it(`stops ${command} when a display observer unfolds during application`, async () => {
      mode.getFoldableRanges = () => Promise.resolve([first(), second()]);
      mode.getFoldableRangesAtIndentLevel = mode.getFoldableRanges;
      let unfolded = false;
      const subscription = editor.onDidChange(() => {
        if (!unfolded && editor.isFoldedAtBufferRow(0)) {
          unfolded = true;
          editor.unfoldAll();
        }
      });
      try {
        await editor[command](0);
        assert.equal(unfolded, true);
        assert.equal(editor.isFoldedAtBufferRow(0), false);
        assert.equal(editor.isFoldedAtBufferRow(3), false);
      } finally {
        subscription.dispose();
      }
    });
  }

  for (const action of ["unfold", "edit", "destroy", "grammar", "replacement"]) {
    it(`releases the pending command and cancels its provider after ${action}`, async () => {
      let release, signal, timer;
      mode.getFoldableRanges = (_tabLength, options) => {
        signal = options?.signal;
        return new Promise((resolve) => {
          release = resolve;
        });
      };
      const pending = editor.foldAll();
      if (action === "unfold") editor.unfoldAll();
      if (action === "edit") editor.getBuffer().append("changed");
      if (action === "destroy") editor.destroy();
      if (action === "grammar") editor.getBuffer().setLanguageMode(null);
      if (action === "replacement") {
        mode.getFoldableRangeContainingPoint = () => Promise.resolve(second());
        await editor.foldBufferRow(3);
      }
      try {
        const result = await Promise.race([
          pending.then(() => true),
          new Promise((resolve) => {
            timer = setTimeout(() => resolve(false), 50);
          }),
        ]);
        assert.equal(result, true);
        assert.equal(signal?.aborted, true);
      } finally {
        clearTimeout(timer);
        release([first()]);
        await pending;
      }
      if (action !== "destroy") assert.equal(editor.isFoldedAtBufferRow(0), false);
    });
  }
});
