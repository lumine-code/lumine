const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { PassThrough, Readable } = require("node:stream");
const TextBuffer = require("../../../src/buffer/text-buffer");

describe("Text file decoding safety", () => {
  const legacyBytes = Buffer.from("Price: \x80\n", "latin1");
  const edit = "heading\n";

  let directory, filePath, editor, buffer;

  beforeEach(() => {
    directory = fs.mkdtempSync(path.join(os.tmpdir(), "lumine-decoding-"));
    filePath = path.join(directory, "document.txt");
  });

  afterEach(async () => {
    await closeSource();
    fs.rmSync(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });

  async function closeSource() {
    editor?.destroy();
    buffer?.destroy();
    editor = buffer = null;
    await lumine.fileWatchClient.settlePendingTeardown();
  }

  async function open(bytes) {
    fs.writeFileSync(filePath, bytes);
    editor = await lumine.workspace.open(filePath);
    buffer = editor.getBuffer();
    await buffer.getFileWatchStartPromise();
  }

  async function openWithPausedReopen() {
    const stream = new PassThrough();
    const { promise: started, resolve: finishStarting } = Promise.withResolvers();
    let firstRead = true;
    buffer = await TextBuffer.load({
      getPath: () => path.join(directory, "old.txt"),
      existsSync: () => true,
      onDidChange: () => ({ dispose() {} }),
      createReadStream() {
        if (firstRead) {
          firstRead = false;
          return Readable.from([legacyBytes]);
        }
        finishStarting(true);
        return stream;
      },
    });
    return { stream, started };
  }

  it("preserves no-BOM Windows-1252 source bytes when saving after an unrelated edit", async (t) => {
    await open(legacyBytes);
    assert.equal(editor.getText(), "Price: \ufffd\n");
    assert.equal(buffer.hasDecodingErrors(), true);
    assert.equal(editor.canSaveAutomatically(), false);

    const willSave = t.mock.fn();
    buffer.onWillSave(willSave);
    buffer.insert([0, 0], edit);
    await assert.rejects(editor.save(), { code: "ELOSSYDECODING" });

    editor.setEncoding("windows1252");
    await assert.rejects(editor.save(), { code: "ELOSSYDECODING" });

    assert.equal(editor.getText(), `${edit}Price: \ufffd\n`);
    assert.equal(editor.getFileState(), "modified");
    assert.equal(willSave.mock.callCount(), 0);
    assert.deepEqual(fs.readFileSync(filePath), legacyBytes);
  });

  it("reopens using a chosen encoding and saves the original legacy bytes with the new edit", async () => {
    await open(legacyBytes);

    await assert.rejects(buffer.reopenWithEncoding("not-an-encoding"), {
      message: /Invalid encoding/i,
    });
    assert.equal(editor.getEncoding(), "utf8");
    assert.equal(buffer.hasDecodingErrors(), true);
    assert.equal(await buffer.reopenWithEncoding("windows1252"), buffer);
    assert.equal(editor.getEncoding(), "windows1252");
    assert.equal(editor.getText(), "Price: €\n");
    assert.equal(buffer.hasDecodingErrors(), false);
    assert.equal(editor.canSaveAutomatically(), true);

    buffer.insert([0, 0], edit);
    await editor.save();
    assert.deepEqual(fs.readFileSync(filePath), Buffer.concat([Buffer.from(edit), legacyBytes]));
  });

  it("saves a literal UTF-8 replacement character split across reads with the BOM intact", async () => {
    // The first UTF-8 byte of U+FFFD is at offset 65535, including the BOM.
    const text = `\ufeff${"line\n".repeat(13106)}xy\ufffd\n`;
    await open(Buffer.from(text));
    assert.equal(editor.getText(), text);
    assert.equal(buffer.hasDecodingErrors(), false);

    buffer.append(edit);
    await editor.save();

    assert.deepEqual(fs.readFileSync(filePath), Buffer.from(text + edit));
  });

  it("preserves a UTF-16 BOM after reopening and detects an odd trailing byte on reload", async () => {
    const text = "\ufeffPrice: €\n";
    await open(Buffer.from(text, "utf16le"));

    await buffer.reopenWithEncoding("utf16le");
    assert.equal(editor.getText(), text);
    assert.equal(buffer.hasDecodingErrors(), false);
    buffer.append(edit);
    await editor.save();
    const savedBytes = Buffer.from(text + edit, "utf16le");
    assert.deepEqual(fs.readFileSync(filePath), savedBytes);

    const malformedBytes = Buffer.concat([savedBytes, Buffer.from([0x80])]);
    fs.writeFileSync(filePath, malformedBytes);
    await buffer.reload();
    assert.equal(buffer.hasDecodingErrors(), true);
    buffer.append("local edit");
    await assert.rejects(editor.save(), { code: "ELOSSYDECODING" });
    assert.deepEqual(fs.readFileSync(filePath), malformedBytes);
  });

  for (const [label, bigEndian, hasBOM] of [
    ["little-endian BOM", false, true],
    ["big-endian BOM", true, true],
    ["little-endian text without a BOM", false, false],
    ["big-endian text without a BOM", true, false],
  ]) {
    it(`decodes the UTF-16 alias with ${label}`, async () => {
      const text = `${hasBOM ? "\ufeff" : ""}abcDEF\n`;
      const bytes = Buffer.from(text, "utf16le");
      if (bigEndian) bytes.swap16();
      await open(bytes);

      await buffer.reopenWithEncoding("utf16");
      assert.equal(editor.getText(), text);
      assert.equal(buffer.hasDecodingErrors(), false);

      buffer.append(edit);
      await editor.save();
      assert.deepEqual(fs.readFileSync(filePath), Buffer.from(text + edit, "utf16le"));
    });
  }

  it("accepts alternative valid Shift-JIS bytes that encode the same character", async () => {
    // Both FA 4A and the encoder's canonical 87 54 represent U+2160.
    await open(Buffer.from([0xfa, 0x4a, 0x0a]));
    await buffer.reopenWithEncoding("shiftjis");
    assert.equal(editor.getText(), "Ⅰ\n");
    assert.equal(buffer.hasDecodingErrors(), false);

    buffer.append(edit);
    await editor.save();
    assert.deepEqual(
      fs.readFileSync(filePath),
      Buffer.concat([Buffer.from([0x87, 0x54, 0x0a]), Buffer.from(edit)]),
    );
  });

  it("rejects saving after an unassigned Windows-1252 byte decodes to a replacement", async () => {
    const bytes = Buffer.from("Price: \x9d\n", "latin1");
    await open(bytes);
    await buffer.reopenWithEncoding("windows1252");
    assert.equal(editor.getText(), "Price: \ufffd\n");
    assert.equal(buffer.hasDecodingErrors(), true);

    buffer.insert([0, 0], edit);
    await assert.rejects(editor.save(), { code: "ELOSSYDECODING" });
    assert.deepEqual(fs.readFileSync(filePath), bytes);
  });

  it("updates decoding safety when two disk versions have the same decoded text", async () => {
    const validBytes = Buffer.from("Price: \ufffd\n");
    await open(validBytes);
    await buffer.beginFileOperation();
    try {
      fs.writeFileSync(filePath, legacyBytes);
    } finally {
      await buffer.endFileOperation();
    }
    assert.equal(editor.getText(), "Price: \ufffd\n");
    assert.equal(buffer.hasDecodingErrors(), true);

    buffer.insert([0, 0], edit);
    await assert.rejects(editor.save(), { code: "ELOSSYDECODING" });
    assert.deepEqual(fs.readFileSync(filePath), legacyBytes);

    fs.writeFileSync(filePath, validBytes);
    await buffer.reload();
    assert.equal(buffer.hasDecodingErrors(), false);
    buffer.insert([0, 0], edit);
    await editor.save();
    assert.deepEqual(fs.readFileSync(filePath), Buffer.concat([Buffer.from(edit), validBytes]));
  });

  it("protects externally changed bytes when a dirty buffer compares its disk baseline", async () => {
    await open(Buffer.from("Price: \ufffd\n"));
    buffer.insert([0, 0], edit);
    await buffer.beginFileOperation();
    try {
      fs.writeFileSync(filePath, legacyBytes);
    } finally {
      await buffer.endFileOperation();
    }

    await assert.rejects(editor.save(), { code: "ELOSSYDECODING" });
    assert.equal(editor.getText(), `${edit}Price: \ufffd\n`);
    assert.deepEqual(fs.readFileSync(filePath), legacyBytes);

    const alias = path.join(directory, "alias.txt");
    fs.linkSync(filePath, alias);
    await assert.rejects(editor.saveAs(alias), { code: "ELOSSYDECODING" });
    assert.deepEqual(fs.readFileSync(alias), legacyBytes);

    const destination = path.join(directory, "copy.txt");
    await editor.saveAs(destination);
    assert.deepEqual(fs.readFileSync(destination), Buffer.from(`${edit}Price: \ufffd\n`));
    assert.deepEqual(fs.readFileSync(filePath), legacyBytes);
  });

  it("blocks Save As for a restored lossy edit even after the original file becomes valid UTF-8", async () => {
    await open(legacyBytes);
    const readRevision = buffer.getTextRevision();
    buffer.insert([0, 0], edit);
    const state = JSON.parse(JSON.stringify(buffer.serialize()));
    assert.deepEqual(state.lossyRead, { path: filePath, revision: readRevision });
    await closeSource();

    const validBytes = Buffer.from("changed externally\n");
    const destination = path.join(directory, "copy.txt");
    fs.writeFileSync(filePath, validBytes);
    fs.writeFileSync(destination, "keep this copy\n");
    buffer = await TextBuffer.deserialize(state);
    await buffer.getFileWatchStartPromise();

    assert.equal(buffer.getText(), `${edit}Price: \ufffd\n`);
    assert.equal(buffer.hasDecodingErrors(), true);
    await assert.rejects(buffer.saveAs(destination), { code: "ELOSSYDECODING" });
    assert.deepEqual(fs.readFileSync(destination), Buffer.from("keep this copy\n"));
    assert.deepEqual(fs.readFileSync(filePath), validBytes);
  });

  it("saves a restored valid edit to a copy when the original becomes malformed UTF-8", async () => {
    await open(Buffer.from("Price: \ufffd\n"));
    buffer.insert([0, 0], edit);
    const state = JSON.parse(JSON.stringify(buffer.serialize()));
    await closeSource();

    fs.writeFileSync(filePath, legacyBytes);
    buffer = await TextBuffer.deserialize(state);
    await buffer.getFileWatchStartPromise();

    assert.equal(buffer.getText(), `${edit}Price: \ufffd\n`);
    await assert.rejects(buffer.save(), { code: "ELOSSYDECODING" });
    const destination = path.join(directory, "copy.txt");
    await buffer.saveAs(destination);
    assert.deepEqual(fs.readFileSync(destination), Buffer.from(`${edit}Price: \ufffd\n`));
    assert.deepEqual(fs.readFileSync(filePath), legacyBytes);
  });

  it("blocks a synchronous text buffer from replacing a truncated UTF-8 sequence", async () => {
    const bytes = Buffer.concat([Buffer.from("a".repeat(65535)), Buffer.from([0xf0, 0x9f])]);
    fs.writeFileSync(filePath, bytes);
    buffer = TextBuffer.loadSync(filePath, { mustExist: true });
    await buffer.getFileWatchStartPromise();
    assert.equal(buffer.getText().endsWith("\ufffd"), true);
    assert.equal(buffer.hasDecodingErrors(), true);

    buffer.insert([0, 0], edit);
    await assert.rejects(buffer.save(), { code: "ELOSSYDECODING" });
    assert.deepEqual(fs.readFileSync(filePath), bytes);
  });

  it("ignores a successful decode of the old source after the buffer is retargeted", async () => {
    const { stream, started } = await openWithPausedReopen();
    fs.writeFileSync(filePath, legacyBytes);

    const reopening = buffer.reopenWithEncoding("windows1252");
    try {
      assert.equal(await Promise.race([started, reopening]), true);
      buffer.setPath(filePath);
      await buffer.reload();
      await buffer.getFileWatchStartPromise();
    } finally {
      stream.end(legacyBytes);
    }

    assert.equal(await reopening, undefined);
    assert.equal(buffer.getEncoding(), "utf8");
    assert.equal(buffer.hasDecodingErrors(), true);
    assert.equal(buffer.getText(), "Price: \ufffd\n");
    buffer.insert([0, 0], edit);
    await assert.rejects(buffer.save(), { code: "ELOSSYDECODING" });
    assert.deepEqual(fs.readFileSync(filePath), legacyBytes);
  });

  it("keeps an edit made while a chosen encoding is still being read", async () => {
    const { stream, started } = await openWithPausedReopen();
    const reopening = buffer.reopenWithEncoding("windows1252");
    try {
      assert.equal(await Promise.race([started, reopening]), true);
      buffer.insert([0, 0], edit);
    } finally {
      stream.end(legacyBytes);
    }

    assert.equal(await reopening, undefined);
    assert.equal(buffer.getText(), `${edit}Price: \ufffd\n`);
    assert.equal(buffer.getEncoding(), "utf8");
    assert.equal(buffer.hasDecodingErrors(), true);
  });

  it("closes a cancelled reopen stream and retains the current text and decoding guard", async () => {
    const { stream, started } = await openWithPausedReopen();
    buffer.insert([0, 0], edit);
    const closed = new Promise((resolve) => stream.once("close", resolve));
    const controller = new AbortController();
    const reopening = buffer.reopenWithEncoding("windows1252", { signal: controller.signal });
    try {
      assert.equal(await Promise.race([started, reopening]), true);
      controller.abort();
      assert.equal(await reopening, undefined);
      await closed;
      assert.equal(stream.destroyed, true);
      assert.equal(buffer.getEncoding(), "utf8");
      assert.equal(buffer.getText(), `${edit}Price: \ufffd\n`);
      assert.equal(buffer.hasDecodingErrors(), true);
    } finally {
      stream.destroy();
    }
  });
});
