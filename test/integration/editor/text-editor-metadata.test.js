const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const mockResults = require("../../../spec/helpers/mock-results");
const { TextBuffer, TextEditor } = require("lumine");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");

describe("TextEditor metadata", () => {
  let editor;

  const rows = () =>
    Object.fromEntries(editor.getMetadata()[0].rows.map((row) => [row.id, row.value]));

  beforeEach(() => {
    editor = new TextEditor();
  });

  afterEach(() => editor.destroy());

  it("describes the live buffer without flattening its contents", (t) => {
    editor.setText("A😀\r\nsecond\nlast");
    t.mock.method(
      editor.buffer,
      "getText",
      mockResults.throws("Metadata must not flatten the buffer"),
    );
    assert.partialDeepStrictEqual(rows(), {
      encoding: "utf8",
      "line-endings": "Mixed (LF, CRLF)",
      lines: 3,
      length: 16,
      "read-only": false,
    });
    assert.equal(editor.getMetadata()[0].id, "text");
  });

  it("distinguishes missing line endings from LF and CRLF without changing preferences", () => {
    const preferred = editor.buffer.getPreferredLineEnding();
    assert.equal(rows()["line-endings"], "None");
    assert.equal(editor.buffer.getPreferredLineEnding(), preferred);
    editor.setText("a\nb");
    assert.equal(rows()["line-endings"], "LF");
    editor.setText("a\r\nb");
    assert.equal(rows()["line-endings"], "CRLF");
  });

  it("invalidates encoding and read-only state and releases its subscriptions", (t) => {
    const changed = t.mock.fn();
    const subscription = editor.onDidChangeMetadata(changed);
    editor.setEncoding("utf16le");
    assert.notEqual(changed.mock.callCount(), 0);
    assert.equal(rows().encoding, "utf16le");
    changed.mock.resetCalls();
    editor.setReadOnly(true);
    assert.notEqual(changed.mock.callCount(), 0);
    assert.equal(rows()["read-only"], true);
    subscription.dispose();
    changed.mock.resetCalls();
    editor.setEncoding("utf8");
    editor.setReadOnly(false);
    assert.equal(changed.mock.callCount(), 0);
  });

  it("invalidates after text settles", (t) => {
    const changed = t.mock.fn();
    const subscription = editor.onDidChangeMetadata(changed);
    editor.setText("updated");
    editor.buffer.emitDidStopChangingEvent();
    assert.notEqual(changed.mock.callCount(), 0);
    assert.equal(rows().length, 7);
    subscription.dispose();
  });

  it("invalidates saved file details when an explicit reload leaves the text unchanged", async (t) => {
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), "lumine-metadata-reload-"));
    const filePath = path.join(directory, "unchanged.txt");
    try {
      await fs.writeFile(filePath, "same text\n");
      const initialDate = new Date("2000-01-01T00:00:00.000Z");
      await fs.utimes(filePath, initialDate, initialDate);
      const buffer = await TextBuffer.load(filePath);
      editor.destroy();
      editor = new TextEditor({ buffer });
      const changed = t.mock.fn();
      const textChanged = t.mock.fn();
      const subscription = editor.onDidChangeMetadata(changed);
      const textSubscription = buffer.onDidChange(textChanged);
      const before = editor.getMetadata();

      const nextDate = new Date("2001-01-01T00:00:00.000Z");
      await fs.utimes(filePath, nextDate, nextDate);
      await buffer.reload();

      assert.notEqual(changed.mock.callCount(), 0);
      assert.equal(textChanged.mock.callCount(), 0);
      assert.deepEqual(editor.getMetadata(), before);
      assert.equal((await fs.stat(filePath)).mtime.getTime(), nextDate.getTime());
      subscription.dispose();
      changed.mock.resetCalls();
      await buffer.reload();
      assert.equal(changed.mock.callCount(), 0);
      textSubscription.dispose();
    } finally {
      editor.destroy();
      await fs.rm(filePath, { force: true });
      await fs.rmdir(directory);
    }
  });

  it("honors cancellation and retires destroyed editors", () => {
    const controller = new AbortController();
    controller.abort();
    assert.throws(() => editor.getMetadata({ signal: controller.signal }));
    editor.destroy();
    assert.deepEqual(editor.getMetadata(), []);
    assert.doesNotThrow(() => editor.onDidChangeMetadata(() => {}).dispose());
  });
});
