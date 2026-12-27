"use strict";

const assert = require("node:assert/strict");
const { test } = require("node:test");
const { Emitter, Disposable } = require("@lumine-code/event-kit");
const TextBuffer = require("../../../src/buffer/text-buffer");

function observedBuffer(t, dispose) {
  const buffer = new TextBuffer("retained text");
  t.after(() => buffer.destroy());
  buffer.setFile({
    getPath: () => "memory.txt",
    existsSync: () => true,
    onDidChange: () => new Disposable(dispose),
  });
  return buffer;
}

test("a failing destroy observer cannot strand other subscribers, layers or the watcher", (t) => {
  const unwatch = t.mock.fn();
  const buffer = observedBuffer(t, unwatch);
  const marker = buffer.markPosition([0, 3]);
  const extra = buffer.addMarkerLayer();
  const display = buffer.addDisplayLayer();
  const mode = t.mock.method(buffer.getLanguageMode(), "destroy");
  buffer.append("!");
  const failure = new Error("observer failed");
  const order = [];
  buffer.onDidDestroy(() => {
    order.push("first");
    buffer.destroy();
    throw failure;
  });
  buffer.onDidDestroy((value) => {
    assert.equal(value, undefined);
    order.push("second");
  });
  assert.throws(
    () => buffer.destroy(),
    (error) => error === failure,
  );
  buffer.destroy();
  assert.deepEqual(order, ["first", "second"]);
  assert.ok(marker.isDestroyed());
  assert.ok(extra.isDestroyed());
  assert.ok(display.isDestroyed());
  assert.equal(buffer.getText(), "");
  assert.equal(buffer.historyProvider.undoStack.length, 0);
  assert.equal(buffer.emitter.getTotalListenerCount(), 0);
  assert.equal(unwatch.mock.callCount(), 1);
  assert.equal(mode.mock.callCount(), 1);
});

test("destruction preserves independent failures in order and releases later resources", (t) => {
  const first = new Error("first");
  const second = new Error("second");
  const watch = new Error("watch");
  const buffer = observedBuffer(t, () => {
    throw watch;
  });
  buffer.onDidDestroy(() => {
    throw first;
  });
  buffer.onDidDestroy(() => {
    throw second;
  });
  assert.throws(
    () => buffer.destroy(),
    (error) => {
      assert.equal(error.cause, first);
      assert.deepEqual(error.errors, [first, second, watch]);
      return true;
    },
  );
  assert.equal(buffer.getText(), "");
});

test("configured emitter exception handling still reports each failed destroy observer once", (t) => {
  const failures = [];
  const handler = Emitter.onEventHandlerException((error) => failures.push(error));
  t.after(() => handler.dispose());
  const buffer = observedBuffer(t, () => {});
  const failure = new Error("handled by renderer");
  buffer.onDidDestroy(() => {
    throw failure;
  });
  const later = t.mock.fn();
  buffer.onDidDestroy(later);
  assert.doesNotThrow(() => buffer.destroy());
  assert.deepEqual(failures, [failure]);
  assert.equal(later.mock.callCount(), 1);
});

test("the last active save still owns the text after a failed destroy listener", (t) => {
  const buffer = observedBuffer(t, () => {});
  const display = buffer.addDisplayLayer();
  buffer.fileOperations.beginSave();
  buffer.onDidDestroy(() => {
    throw new Error("listener");
  });
  assert.throws(() => buffer.destroy(), /listener/);
  assert.equal(buffer.getText(), "retained text");
  assert.equal(display.isDestroyed(), false);
  buffer.fileOperations.endSave();
  assert.equal(buffer.getText(), "");
  assert.ok(display.isDestroyed());
});
