"use strict";

const assert = require("node:assert/strict");
const { test } = require("node:test");
const { Readable } = require("node:stream");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const TextBuffer = require("../../../src/buffer/text-buffer");

function memoryFile(text) {
  return {
    text,
    getPath: () => "sample.txt",
    existsSync: () => true,
    onDidChange: () => ({ dispose() {} }),
    createReadStream() {
      return Readable.from([Buffer.from(this.text)]);
    },
  };
}

async function setup(t) {
  const file = memoryFile("before");
  const buffer = await TextBuffer.load(file);
  t.after(() => buffer.destroy());
  const marker = buffer.markPosition([0, 5]);
  const revision = buffer.getTextRevision();
  assert.equal(buffer.getText(), "before");
  file.text = "ok";
  return { buffer, marker, revision };
}

test("reload observers see one consistent revision on each side of the change", async (t) => {
  const { buffer, marker, revision } = await setup(t);
  const events = [];
  const record = (stage) =>
    events.push([
      stage,
      buffer.getText(),
      buffer.lineForRow(0),
      buffer.getTextRevision(),
      marker.getHeadPosition().column,
    ]);
  buffer.onWillReload(() => record("will-reload"));
  buffer.onWillChange(() => record("will-change"));
  buffer.onDidChangeText(() => record("change"));
  buffer.onDidReload(() => record("reloaded"));
  await buffer.reload();
  assert.deepEqual(events, [
    ["will-reload", "before", "before", revision, 5],
    ["will-change", "before", "before", revision, 5],
    ["change", "ok", "ok", revision + 1, 2],
    ["reloaded", "ok", "ok", revision + 1, 2],
  ]);
});

for (const hook of ["onWillReload", "onWillChange"]) {
  test(`an exception in ${hook} is reported after publishing the whole reload`, async (t) => {
    const { buffer, marker, revision } = await setup(t);
    const error = Object.assign(new Error("observer failed"), { code: "ENOENT" });
    const subscription = buffer[hook](() => {
      throw error;
    });
    const events = [];
    buffer.onDidReload(() => events.push("reload"));
    buffer.onDidChangeText(() => events.push("changed"));
    await assert.rejects(buffer.reload(), (failure) => failure === error);
    assert.deepEqual(events, ["changed", "reload"]);
    assert.equal(buffer.getText(), "ok");
    assert.equal(buffer.lineForRow(0), "ok");
    assert.equal(buffer.getTextRevision(), revision + 1);
    assert.equal(buffer.getFileState(), "unmodified");
    assert.equal(marker.getHeadPosition().column, 2);
    assert.equal(buffer.historyProvider.undoStack.length, 1);
    subscription.dispose();
    buffer.undo();
    assert.equal(buffer.getText(), "before");
    assert.equal(buffer.undo(), false);
    await buffer.reload();
    assert.equal(buffer.getText(), "ok");
  });
}

test("an edit from a will-reload listener supersedes even a forced reread", async (t) => {
  const { buffer } = await setup(t);
  buffer.onWillReload(() => buffer.append("!"));
  assert.equal(await buffer.reload(), undefined);
  assert.equal(buffer.getText(), "before!");
  assert.equal(buffer.getFileState(), "modified");
  buffer.undo();
  assert.equal(buffer.getText(), "before");
});

test("the synchronous reader also completes the reload before reporting a failing observer", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lumine-sync-reload-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const source = memoryFile("before");
  source.getPath = () => path.join(dir, "text");
  const buffer = new TextBuffer("before");
  t.after(() => buffer.destroy());
  buffer.setFile(source);
  const marker = buffer.markPosition([0, 5]);
  const subscription = buffer.onWillChange(() => {
    throw new Error("sync failure");
  });
  fs.writeFileSync(source.getPath(), "ok");
  assert.throws(() => buffer.loadSync(), /sync failure/);
  assert.equal(buffer.lineForRow(0), "ok");
  assert.equal(marker.getHeadPosition().column, 2);
  assert.equal(buffer.historyProvider.undoStack.length, 1);
  subscription.dispose();
  assert.equal(buffer.getText(), "ok");
  buffer.undo();
  assert.equal(buffer.getText(), "before");
});

test("an observer error cannot force an obsolete reload over a newer edit", async (t) => {
  const { buffer } = await setup(t);
  const failure = new Error("failed after editing");
  buffer.onWillReload(() => {
    buffer.append("!");
    throw failure;
  });
  await assert.rejects(buffer.reload(), (error) => error === failure);
  assert.equal(buffer.getText(), "before!");
  assert.equal(buffer.lineForRow(0), "before!");
  buffer.undo();
  assert.equal(buffer.getText(), "before");
});

test("a post-change exception leaves markers, history and the saved base committed", async (t) => {
  const { buffer, marker } = await setup(t);
  const error = Object.assign(new Error("post-change"), { code: "ENOENT" });
  const subscription = buffer.onDidChange(() => {
    throw error;
  });
  const reload = t.mock.fn();
  buffer.onDidReload(reload);
  await assert.rejects(buffer.reload(), (failure) => failure === error);
  assert.equal(buffer.lineForRow(0), "ok");
  assert.equal(buffer.getText(), "ok");
  assert.equal(marker.getHeadPosition().column, 2);
  assert.equal(buffer.getFileState(), "unmodified");
  assert.equal(reload.mock.callCount(), 1);
  subscription.dispose();
  buffer.undo();
  assert.equal(buffer.getText(), "before");
  assert.equal(buffer.getFileState(), "modified");
});

test("a retarget from a change observer cancels the read and releases the next will-change", async (t) => {
  const { buffer } = await setup(t);
  const next = memoryFile("other");
  const willChange = t.mock.fn(() => buffer.setFile(next));
  buffer.onWillChange(willChange);
  assert.equal(await buffer.reload(), undefined);
  assert.equal(buffer.getText(), "before");
  await buffer.reload();
  assert.equal(buffer.getText(), "other");
  assert.equal(willChange.mock.callCount(), 2);
});
