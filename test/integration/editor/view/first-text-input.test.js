"use strict";

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const WindowStartup = require("../../../../src/app/renderer/lifecycle/window-startup");
const keymapHelpers = require("../../../../src/commands/keymaps/keymap-helpers");
const dispatch = require("../../../../src/editor/input/input-queue");
const TextEditor = require("../../../../src/editor/text-editor");
const { useEditorComponents } = require("../../../helpers/editor-component");

describe("First keyboard edit", () => {
  const { buildComponent } = useEditorComponents();

  function fixture(t) {
    const previous = dispatch.hasHandledTextInput;
    dispatch.hasHandledTextInput = false;
    t.after(() => {
      dispatch.hasHandledTextInput = previous;
    });
    const callbacks = new Map();
    let next = 0;
    const env = {
      domWindow: {
        requestIdleCallback(callback) {
          callbacks.set(++next, callback);
          return next;
        },
        cancelIdleCallback(id) {
          callbacks.delete(id);
        },
      },
    };
    const startup = new WindowStartup(env, {});
    t.after(() => startup.cancelIdle());
    const run = (budget) => {
      assert.equal(callbacks.size, 1);
      const [id, callback] = callbacks.entries().next().value;
      callbacks.delete(id);
      callback({ timeRemaining: typeof budget === "function" ? budget : () => budget });
    };
    return { env, startup, callbacks, run };
  }

  it("uses a shorter idle period for the keyboard map only once", (t) => {
    const { startup, callbacks, run } = fixture(t);
    const layout = t.mock.method(keymapHelpers, "prepareKeyboardLayout", () => {});
    startup.scheduleFirstEdit();
    run(2);
    assert.equal(layout.mock.callCount(), 0);
    run(8);
    assert.equal(layout.mock.callCount(), 1);
    assert.equal(dispatch.hasHandledTextInput, false);
    run(8);
    run(40);
    assert.equal(layout.mock.callCount(), 1);
    assert.equal(dispatch.hasHandledTextInput, true);
    assert.equal(callbacks.size, 0);
  });

  it("checks the remaining idle time again after preparing the editor", (t) => {
    const { startup, callbacks, run } = fixture(t);
    const layout = t.mock.method(keymapHelpers, "prepareKeyboardLayout", () => {});
    startup.scheduleFirstEdit();
    run(() => (dispatch.hasHandledTextInput ? 2 : 14));
    assert.equal(dispatch.hasHandledTextInput, true);
    assert.equal(layout.mock.callCount(), 0);
    run(8);
    assert.equal(layout.mock.callCount(), 1);
    assert.equal(callbacks.size, 0);
  });

  it("keeps edit preparation available if loading the keyboard map fails", (t) => {
    const { startup, run } = fixture(t);
    const warn = t.mock.method(console, "warn", () => {});
    t.mock.method(keymapHelpers, "prepareKeyboardLayout", () => {
      throw new Error("layout unavailable");
    });
    startup.scheduleFirstEdit();
    run(8);
    run(40);
    assert.equal(warn.mock.callCount(), 1);
    assert.equal(dispatch.hasHandledTextInput, true);
  });

  it("uses one detached model after a sufficiently long idle period", (t) => {
    const { editor, component } = buildComponent({ text: "original", height: 160 });
    component.didFocus();
    const before = editor.getBuffer().getTextRevision();
    const { startup, callbacks, run } = fixture(t);
    const insert = t.mock.method(TextEditor.prototype, "insertText");
    const attach = t.mock.fn();
    const subscription = lumine.workspace.onDidAddTextEditor(attach);
    t.after(() => subscription.dispose());
    startup.scheduleFirstEdit();
    startup.scheduleFirstEdit();
    run(2);
    assert.equal(insert.mock.callCount(), 0);
    run(40);
    assert.equal(insert.mock.callCount(), 1);
    const scratch = insert.mock.calls[0].this;
    assert.ok(scratch !== editor, "the current editor must not receive the edit");
    assert.ok(!scratch.component);
    assert.ok(scratch.isDestroyed());
    assert.ok(scratch.getBuffer().isDestroyed());
    assert.equal(attach.mock.callCount(), 0);
    assert.equal(editor.getBuffer().getTextRevision(), before);
    assert.equal(editor.getText(), "original");
    assert.equal(editor.getCursorBufferPosition().column, 0);
    startup.scheduleFirstEdit();
    assert.equal(callbacks.size, 0);
  });

  it("yields to the first real key and leaves subsequent keys batched", (t) => {
    const { editor, component } = buildComponent({ text: "abc", height: 160 });
    component.didFocus();
    component.updateSync();
    const { startup, callbacks, run } = fixture(t);
    const layout = t.mock.method(keymapHelpers, "prepareKeyboardLayout", () => {});
    const prepare = t.mock.method(TextEditor.prototype, "insertText");
    const render = t.mock.method(component, "updateSync");
    startup.scheduleFirstEdit();
    for (const data of "xy")
      component.didTextInput({ data, preventDefault() {}, stopPropagation() {} });
    run(40);
    assert.equal(prepare.mock.callCount(), 2);
    assert.equal(layout.mock.callCount(), 0);
    assert.equal(callbacks.size, 0);
    assert.equal(editor.getText(), "xyabc");
    assert.equal(render.mock.callCount(), 0);
    component.constructor.getScheduler().performDocumentUpdate();
    assert.equal(component.lineComponentForRow(0).element.textContent, "xyabc");
    assert.equal(render.mock.callCount(), 1);
    editor.undo();
    assert.equal(editor.getText(), "abc");
  });

  it("bounds short idle retries and ignores cancelled callbacks on unload", (t) => {
    const { env, startup, callbacks, run } = fixture(t);
    const prepare = t.mock.method(TextEditor.prototype, "insertText");
    startup.scheduleFirstEdit();
    for (let i = 0; callbacks.size && i < 10; i++) run(1);
    assert.equal(callbacks.size, 0);
    startup.scheduleFirstEdit();
    const stale = callbacks.values().next().value;
    startup.cancelIdle();
    assert.equal(callbacks.size, 0);
    startup.scheduleFirstEdit();
    stale({ timeRemaining: () => 40 });
    env.unloading = true;
    run(40);
    assert.equal(prepare.mock.callCount(), 0);
    assert.equal(callbacks.size, 0);
  });

  it("releases the private buffer even when insertion fails", (t) => {
    const { startup, run } = fixture(t);
    let scratch;
    t.mock.method(TextEditor.prototype, "insertText", function () {
      scratch = this;
      throw new Error("failed preparation");
    });
    startup.scheduleFirstEdit();
    assert.throws(() => run(40), /failed preparation/);
    assert.ok(scratch.isDestroyed() && scratch.getBuffer().isDestroyed());
  });
});
