"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const fsp = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { test } = require("node:test");
const { setImmediate: nextTurn } = require("node:timers/promises");

const MiB = 1024 * 1024;
const fileBytes = 64 * MiB;
const cancelAfterBytes = MiB;
const line = "0123456789abcdef".repeat(7) + "123456789012345\n";
const frame = () => new Promise(requestAnimationFrame);

async function writeFixture(file) {
  const block = line.repeat(MiB / line.length);
  const handle = await fsp.open(file, "wx");
  try {
    for (let i = 0; i < fileBytes; i += MiB) await handle.writeFile(block);
  } finally {
    await handle.close();
  }
  assert.equal((await fsp.stat(file)).size, fileBytes);
}

function checkSnapshot(buffer) {
  const snapshot = buffer.getTextSnapshot();
  assert.equal(snapshot.length, fileBytes);
  assert.equal(snapshot.lineCount, fileBytes / line.length + 1);
  let length = 0;
  for (const chunk of snapshot.chunks()) {
    const start = length % line.length;
    const expected = line.repeat(Math.ceil((start + chunk.length) / line.length));
    assert.equal(chunk, expected.slice(start, start + chunk.length));
    length += chunk.length;
  }
  assert.equal(length, fileBytes);
  assert.equal(buffer.getFileState(), "unmodified");
}

test("cancel a live read and reopen the same large file in the background", async (t) => {
  const { project, workspace } = lumine;
  const dir = await fsp.mkdtemp(path.join(await fsp.realpath(os.tmpdir()), "large-open-"));
  const file = path.join(dir, "large.txt");
  const element = workspace.getElement();
  element.style.cssText = "position:fixed;left:0;top:0;width:800px;height:420px";
  globalThis.attachToDOM(element);
  lumine.config.set("core.warnOnLargeFileLimit", 128);
  const visible = await workspace.open();
  visible.setText("Keep this tab visible");
  visible.getElement().setUpdatedSynchronously(false);

  let editor,
    frameId,
    bytes = 0,
    cancelStart;
  const streams = [];
  const watchers = [];
  const activations = [];
  const added = [];
  const active = workspace.onDidChangeActivePaneItem((item) => activations.push(item));
  const opened = project.onDidAddBuffer((buffer) => {
    if (buffer.getPath() === file) added.push(buffer);
  });
  const controller = new AbortController();
  const stream = fs.createReadStream;
  t.mock.method(fs, "createReadStream", (target, ...args) => {
    const input = stream(target, ...args);
    if (target === file) {
      streams.push(
        new Promise((resolve) =>
          input.once("close", () => {
            bytes += input.bytesRead;
            resolve();
          }),
        ),
      );
      if (!controller.signal.aborted) {
        input.on("readable", () => {
          if (!controller.signal.aborted && input.bytesRead >= cancelAfterBytes) {
            cancelStart = performance.now();
            controller.abort();
          }
        });
      }
    }
    return input;
  });
  const watch = project.fileWatchClient.watchFile.bind(project.fileWatchClient);
  t.mock.method(project.fileWatchClient, "watchFile", (target, ...args) => {
    const watcher = watch(target, ...args);
    if (target === file) watchers.push(watcher.closed);
    return watcher;
  });
  const background = { activateItem: false, activatePane: false };
  try {
    await writeFixture(file);
    editor = await workspace.open(file, { ...background, signal: controller.signal });
    assert.equal(editor, undefined);
    assert.equal(controller.signal.aborted, true);
    assert.ok(streams.length > 0 && watchers.length > 0);
    await Promise.all([...streams, ...watchers]);
    const cancelMs = performance.now() - cancelStart;
    const cancelReadBytes = bytes;
    assert.ok(cancelReadBytes >= cancelAfterBytes && cancelReadBytes < fileBytes);
    assert.ok(!project.findBufferForPath(file));
    assert.equal(workspace.getActivePaneItem(), visible);
    assert.equal(added.length, 0);
    streams.length = 0;
    watchers.length = 0;
    bytes = 0;

    await frame();
    const start = performance.now();
    const elapsed = () => performance.now() - start;
    let last = start,
      maxFrameGapMs = 0;
    const observeFrame = () => {
      const now = performance.now();
      maxFrameGapMs = Math.max(maxFrameGapMs, now - last);
      last = now;
      frameId = requestAnimationFrame(observeFrame);
    };
    frameId = requestAnimationFrame(observeFrame);
    editor = await workspace.open(file, background);
    const openMs = elapsed();
    // The active tab stays visible. This is a frame opportunity after open,
    // not a paint measurement of the hidden editor.
    const nextFrame = frame().then(elapsed);
    const buffer = editor.getBuffer();
    await buffer.getFileWatchStartPromise();
    while (buffer.pendingFileLoads || buffer.pendingFileReconcile) {
      await Promise.all(streams);
      await nextTurn();
    }
    await Promise.all(streams);
    const watchSettledMs = elapsed();
    await buffer.pendingSessionDigest();
    const sessionReadyMs = elapsed();
    const nextFrameMs = await nextFrame;
    await frame();
    cancelAnimationFrame(frameId);
    assert.equal(activations.length, 0);
    assert.equal(added.length, 1);
    assert.equal(added[0], buffer);
    assert.equal(workspace.getActivePaneItem(), visible);
    assert.equal(project.findBufferForPath(file), buffer);
    assert.equal(editor.getPath(), file);
    assert.ok(bytes >= fileBytes);
    checkSnapshot(buffer);
    const metrics = {
      openMs,
      watchSettledMs,
      nextFrameMs,
      maxFrameGapMs,
      sessionReadyMs,
      readBytes: bytes,
      cancelMs,
      cancelReadBytes,
    };
    for (const [key, value] of Object.entries(metrics)) {
      assert.ok(Number.isFinite(value) && value >= 0);
      metrics[key] = Math.round(value * 100) / 100;
    }
    console.log(
      "LUMINE_PERF=" +
        JSON.stringify({
          scenario: "large-open",
          parameters: { fileBytes, lineBytes: line.length, cancelAfterBytes },
          metrics,
        }),
    );
  } finally {
    if (frameId != null) cancelAnimationFrame(frameId);
    active.dispose();
    opened.dispose();
    editor?.destroy();
    visible.destroy();
    await Promise.all([...streams, ...watchers]);
    await fsp.rm(file, { force: true });
    await fsp.rmdir(dir);
  }
});
