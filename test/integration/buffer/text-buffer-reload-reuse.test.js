const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const TextBuffer = require("../../../src/buffer/text-buffer");
const { PieceTree } = require("../../../src/text/model/text-model");

describe("TextBuffer saved-source reuse on reload", () => {
  let directory, buffers;
  beforeEach(() => {
    directory = fs.mkdtempSync(path.join(os.tmpdir(), "lumine-reload-reuse-"));
    buffers = [];
  });
  afterEach(async () => {
    for (const buffer of buffers) buffer.destroy();
    await lumine.fileWatchClient.settlePendingTeardown();
    fs.rmSync(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });

  it("saves, separately loads and discards an edit without reallocating the loaded base or losing history", async () => {
    const file = path.join(directory, "copy.txt");
    let source = new PieceTree("original row\r\n".repeat(2048));
    while (source.length < 16 * 1024 * 1024)
      source = source.replace(source.length, source.length, source);
    const copy = new TextBuffer();
    buffers.push(copy);
    copy.setTextInRange(copy.getRange(), source, { normalizeLineEndings: false });
    copy.setPath(file);
    copy.append("\nWF_SAVED_α😀\r\n", { normalizeLineEndings: false });
    await copy.save();
    const saved = copy.getTextSnapshot();
    const loaded = await TextBuffer.load(file, { mustExist: true });
    buffers.push(loaded);
    await loaded.getFileWatchStartPromise();
    const base = loaded.getTextSnapshot();
    assert.equal(base.equals(saved), true);
    loaded.insert([0, 0], "WF_UNSAVED");
    const modified = loaded.getTextSnapshot();
    await loaded.reload();
    assert.equal(loaded.getTextSnapshot(), base);
    assert.equal(loaded.getFileState(), "unmodified");
    assert.equal(copy.getTextSnapshot(), saved);
    assert.equal(loaded.undo(), true);
    assert.equal(loaded.getTextSnapshot().equals(modified), true);
    assert.equal(loaded.getFileState(), "modified");
    assert.equal(loaded.redo(), true);
    assert.equal(loaded.getTextSnapshot().equals(saved), true);
    assert.equal(loaded.getFileState(), "unmodified");
  });
});
