"use strict";

const assert = require("node:assert/strict");
const { PassThrough } = require("node:stream");
const { test } = require("node:test");
const TextBuffer = require("../../../src/buffer/text-buffer");

function delayedFile(stream) {
  return {
    getPath: () => "sample.txt",
    existsSync: () => true,
    onDidChange: () => ({ dispose() {} }),
    createReadStream: () => stream,
  };
}

test("a pre-cancelled read never attaches file watchers or creates a stream", async (t) => {
  const controller = new AbortController();
  const file = delayedFile();
  const watch = t.mock.method(file, "onDidChange");
  const read = t.mock.method(file, "createReadStream");
  controller.abort();
  await assert.rejects(TextBuffer.load(file, { signal: controller.signal }), {
    name: "AbortError",
  });
  assert.equal(watch.mock.callCount(), 0);
  assert.equal(read.mock.callCount(), 0);
});

test("aborting a partially read stream disposes its watcher and its buffer", async (t) => {
  const controller = new AbortController();
  const stream = new PassThrough();
  const file = delayedFile(stream);
  const dispose = t.mock.fn();
  const destroy = t.mock.method(TextBuffer.prototype, "destroy");
  file.onDidChange = () => ({ dispose });
  const read = TextBuffer.load(file, { signal: controller.signal });
  stream.write("partial text");
  controller.abort();
  await assert.rejects(read, { name: "AbortError" });
  assert.equal(stream.destroyed, true);
  assert.equal(dispose.mock.callCount(), 1);
  assert.equal(destroy.mock.callCount(), 1);
});

test("aborting after publication leaves a complete document usable", async (t) => {
  const controller = new AbortController();
  const stream = new PassThrough();
  const read = TextBuffer.load(delayedFile(stream), { signal: controller.signal });
  stream.end("final text");
  const buffer = await read;
  t.after(() => buffer.destroy());
  controller.abort();
  assert.equal(buffer.getText(), "final text");
  assert.equal(buffer.isDestroyed(), false);
});
