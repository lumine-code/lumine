const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const Service = require("../../../src/syntax/worker/service");
const WorkerMode = require("../../../src/syntax/tree-sitter/worker-language-mode");
const NullMode = require("../../../src/syntax/null-language-mode");

describe("Syntax worker cancellation boundaries", () => {
  let service, editor, mode;
  const abort = () => Object.assign(new Error("Cancelled syntax request"), { name: "AbortError" });
  beforeEach(async () => {
    await lumine.packages.activatePackage("language-python");
    service = new Service(lumine.grammars);
    editor = lumine.workspace.buildTextEditor({ autoIndent: true, tabLength: 4, softTabs: true });
    editor.setText("def work():\n    value = 1");
    mode = new WorkerMode({
      buffer: editor.getBuffer(),
      grammar: lumine.grammars.grammarForScopeName("source.python"),
      service,
    });
    editor.getBuffer().setLanguageMode(mode);
    await mode.ready;
    await mode.refresh();
    editor.update({ autoIndent: true, tabLength: 4, softTabs: true });
    editor.setCursorBufferPosition([1, Infinity]);
    editor.getBuffer().clearUndoStack();
  });
  afterEach(() => {
    editor.destroy();
    service.dispose();
  });

  it("does not start presentation requests after the service closes", async (t) => {
    service.dispose();
    mode.cache.clear();
    const request = service.request.bind(service);
    let attempts = 0;
    const spy = t.mock.method(service, "request", (...args) => {
      // Bound the broken implementation so a regression fails instead of
      // trapping the test window in an infinite microtask retry loop.
      if (++attempts > 3) throw new Error("Presentation retry loop");
      return request(...args);
    });
    await assert.doesNotReject(mode.refresh());
    assert.equal(spy.mock.callCount(), 0);
  });

  it("stops a pending presentation when its session closes", async (t) => {
    let release, entered;
    const gate = new Promise((resolve) => (release = resolve));
    const started = new Promise((resolve) => (entered = resolve));
    const request = service.request.bind(service);
    let attempts = 0;
    t.mock.method(service, "request", async (...args) => {
      if (++attempts > 3) throw new Error("Presentation retry loop");
      entered();
      await gate;
      return request(...args);
    });
    mode.cache.clear();
    const pending = mode.refresh();
    try {
      await started;
      service.dispose();
    } finally {
      release();
    }
    await assert.doesNotReject(pending);
    assert.equal(attempts, 1);
    assert.equal(mode.refreshPromise, null);
  });

  it("does not retry a terminal worker error even when it is an AbortError", async (t) => {
    const failure = abort();
    service.terminalError = failure;
    const request = service.request.bind(service);
    let attempts = 0;
    t.mock.method(service, "request", (...args) => {
      if (++attempts > 3) throw new Error("Terminal retry loop");
      return request(...args);
    });
    await assert.rejects(service.settle(mode.session), (thrown) => thrown === failure);
    mode.cache.clear();
    await assert.doesNotReject(mode.refresh());
    assert.equal(attempts, 1);
  });

  it("does not retry a cancelled indentation request against unchanged syntax", async (t) => {
    let attempts = 0;
    t.mock.method(mode, "prepareInputIndentation", async () => {
      attempts++;
      throw abort();
    });
    const before = editor.getText();
    await editor.insertNewline();
    assert.equal(attempts, 1);
    assert.equal(editor.getText(), before);
    assert.equal(editor.hasPendingIndentation(), false);
  });

  it("discards queued edits with their cancelled preparation without retrying stale syntax", async (t) => {
    let release;
    const gate = new Promise((resolve) => (release = resolve));
    let attempts = 0;
    t.mock.method(mode, "prepareInputIndentation", async () => {
      attempts++;
      await gate;
      throw abort();
    });
    const before = editor.getText();
    const newline = editor.insertNewline();
    const typing = editor.insertText("next = 2");
    release();
    await Promise.all([newline, typing]);
    assert.equal(attempts, 1);
    assert.equal(editor.getText(), before);
  });

  for (const action of ["undo", "undo-redo", "grammar", "destroy", "readOnly"]) {
    it(`discards delayed indentation after ${action} and releases its markers`, async (t) => {
      let release;
      const gate = new Promise((resolve) => (release = resolve));
      t.mock.method(mode, "prepareInputIndentation", async () => {
        await gate;
        return { kind: "ready", levels: [[2, 3]] };
      });
      const pending = editor.insertNewline();
      if (action.startsWith("undo")) editor.undo();
      if (action === "undo-redo") editor.redo();
      if (action === "grammar")
        editor.getBuffer().setLanguageMode(new NullMode({ buffer: editor.getBuffer() }));
      if (action === "readOnly") editor.setReadOnly(true);
      const expected = editor.getText();
      if (action === "destroy") editor.destroy();
      release(new Map([[2, 3]]));
      await pending;
      if (action !== "destroy") assert.equal(editor.getText(), expected);
      assert.equal(editor.hasPendingIndentation(), false);
    });
  }

  it("retains an explicit read-only bypass through delayed newline indentation", async (t) => {
    let release;
    const gate = new Promise((resolve) => (release = resolve));
    t.mock.method(mode, "prepareInputIndentation", async () => {
      await gate;
      return { kind: "ready", levels: [[2, 2]] };
    });
    editor.setReadOnly(true);
    const pending = editor.insertNewline({ bypassReadOnly: true });
    release(new Map([[2, 2]]));
    await pending;
    assert.equal(editor.lineTextForBufferRow(2), "        ");
  });
});
