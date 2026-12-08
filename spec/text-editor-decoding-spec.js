const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { PassThrough, Readable } = require("node:stream");
const TextBuffer = require("../src/text-buffer");

describe("Text file decoding safety", () => {
  const legacyBytes = Buffer.from("Price: \x80\n", "latin1");
  const edit = "heading\n";
  const lossyDecodingError = jasmine.objectContaining({ code: "ELOSSYDECODING" });
  let directory, filePath, editor, buffer;

  beforeEach(() => {
    jasmine.useRealClock();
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

  it("preserves no-BOM Windows-1252 source bytes when saving after an unrelated edit", async () => {
    await open(legacyBytes);
    expect(editor.getText()).toBe("Price: \ufffd\n");
    expect(buffer.hasDecodingErrors()).toBe(true);
    expect(editor.canSaveAutomatically()).toBe(false);

    const willSave = jasmine.createSpy("willSave");
    buffer.onWillSave(willSave);
    buffer.insert([0, 0], edit);
    await expectAsync(editor.save()).toBeRejectedWith(lossyDecodingError);

    editor.setEncoding("windows1252");
    await expectAsync(editor.save()).toBeRejectedWith(lossyDecodingError);

    expect(editor.getText()).toBe(`${edit}Price: \ufffd\n`);
    expect(editor.getFileState()).toBe("modified");
    expect(willSave).not.toHaveBeenCalled();
    expect(fs.readFileSync(filePath)).toEqual(legacyBytes);
  });

  it("reopens using a chosen encoding and saves the original legacy bytes with the new edit", async () => {
    await open(legacyBytes);

    await expectAsync(buffer.reopenWithEncoding("not-an-encoding")).toBeRejectedWithError(
      /Invalid encoding/i,
    );
    expect(editor.getEncoding()).toBe("utf8");
    expect(buffer.hasDecodingErrors()).toBe(true);
    expect(await buffer.reopenWithEncoding("windows1252")).toBe(buffer);
    expect(editor.getEncoding()).toBe("windows1252");
    expect(editor.getText()).toBe("Price: €\n");
    expect(buffer.hasDecodingErrors()).toBe(false);
    expect(editor.canSaveAutomatically()).toBe(true);

    buffer.insert([0, 0], edit);
    await editor.save();
    expect(fs.readFileSync(filePath)).toEqual(Buffer.concat([Buffer.from(edit), legacyBytes]));
  });

  it("saves a literal UTF-8 replacement character split across reads with the BOM intact", async () => {
    // The first UTF-8 byte of U+FFFD is at offset 65535, including the BOM.
    const text = `\ufeff${"line\n".repeat(13106)}xy\ufffd\n`;
    await open(Buffer.from(text));
    expect(editor.getText()).toBe(text);
    expect(buffer.hasDecodingErrors()).toBe(false);

    buffer.append(edit);
    await editor.save();

    expect(fs.readFileSync(filePath)).toEqual(Buffer.from(text + edit));
  });

  it("preserves a UTF-16 BOM after reopening and detects an odd trailing byte on reload", async () => {
    const text = "\ufeffPrice: €\n";
    await open(Buffer.from(text, "utf16le"));

    await buffer.reopenWithEncoding("utf16le");
    expect(editor.getText()).toBe(text);
    expect(buffer.hasDecodingErrors()).toBe(false);
    buffer.append(edit);
    await editor.save();
    const savedBytes = Buffer.from(text + edit, "utf16le");
    expect(fs.readFileSync(filePath)).toEqual(savedBytes);

    const malformedBytes = Buffer.concat([savedBytes, Buffer.from([0x80])]);
    fs.writeFileSync(filePath, malformedBytes);
    await buffer.reload();
    expect(buffer.hasDecodingErrors()).toBe(true);
    buffer.append("local edit");
    await expectAsync(editor.save()).toBeRejectedWith(lossyDecodingError);
    expect(fs.readFileSync(filePath)).toEqual(malformedBytes);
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
      expect(editor.getText()).toBe(text);
      expect(buffer.hasDecodingErrors()).toBe(false);

      buffer.append(edit);
      await editor.save();
      expect(fs.readFileSync(filePath)).toEqual(Buffer.from(text + edit, "utf16le"));
    });
  }

  it("accepts alternative valid Shift-JIS bytes that encode the same character", async () => {
    // Both FA 4A and the encoder's canonical 87 54 represent U+2160.
    await open(Buffer.from([0xfa, 0x4a, 0x0a]));
    await buffer.reopenWithEncoding("shiftjis");
    expect(editor.getText()).toBe("Ⅰ\n");
    expect(buffer.hasDecodingErrors()).toBe(false);

    buffer.append(edit);
    await editor.save();
    expect(fs.readFileSync(filePath)).toEqual(
      Buffer.concat([Buffer.from([0x87, 0x54, 0x0a]), Buffer.from(edit)]),
    );
  });

  it("rejects saving after an unassigned Windows-1252 byte decodes to a replacement", async () => {
    const bytes = Buffer.from("Price: \x9d\n", "latin1");
    await open(bytes);
    await buffer.reopenWithEncoding("windows1252");
    expect(editor.getText()).toBe("Price: \ufffd\n");
    expect(buffer.hasDecodingErrors()).toBe(true);

    buffer.insert([0, 0], edit);
    await expectAsync(editor.save()).toBeRejectedWith(lossyDecodingError);
    expect(fs.readFileSync(filePath)).toEqual(bytes);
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
    expect(editor.getText()).toBe("Price: \ufffd\n");
    expect(buffer.hasDecodingErrors()).toBe(true);

    buffer.insert([0, 0], edit);
    await expectAsync(editor.save()).toBeRejectedWith(lossyDecodingError);
    expect(fs.readFileSync(filePath)).toEqual(legacyBytes);

    fs.writeFileSync(filePath, validBytes);
    await buffer.reload();
    expect(buffer.hasDecodingErrors()).toBe(false);
    buffer.insert([0, 0], edit);
    await editor.save();
    expect(fs.readFileSync(filePath)).toEqual(Buffer.concat([Buffer.from(edit), validBytes]));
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

    await expectAsync(editor.save()).toBeRejectedWith(lossyDecodingError);
    expect(editor.getText()).toBe(`${edit}Price: \ufffd\n`);
    expect(fs.readFileSync(filePath)).toEqual(legacyBytes);

    const alias = path.join(directory, "alias.txt");
    fs.linkSync(filePath, alias);
    await expectAsync(editor.saveAs(alias)).toBeRejectedWith(lossyDecodingError);
    expect(fs.readFileSync(alias)).toEqual(legacyBytes);

    const destination = path.join(directory, "copy.txt");
    await editor.saveAs(destination);
    expect(fs.readFileSync(destination)).toEqual(Buffer.from(`${edit}Price: \ufffd\n`));
    expect(fs.readFileSync(filePath)).toEqual(legacyBytes);
  });

  it("blocks Save As for a restored lossy edit even after the original file becomes valid UTF-8", async () => {
    await open(legacyBytes);
    const readRevision = buffer.getTextRevision();
    buffer.insert([0, 0], edit);
    const state = JSON.parse(JSON.stringify(buffer.serialize()));
    expect(state.lossyRead).toEqual({ path: filePath, revision: readRevision });
    await closeSource();

    const validBytes = Buffer.from("changed externally\n");
    const destination = path.join(directory, "copy.txt");
    fs.writeFileSync(filePath, validBytes);
    fs.writeFileSync(destination, "keep this copy\n");
    buffer = await TextBuffer.deserialize(state);
    await buffer.getFileWatchStartPromise();

    expect(buffer.getText()).toBe(`${edit}Price: \ufffd\n`);
    expect(buffer.hasDecodingErrors()).toBe(true);
    await expectAsync(buffer.saveAs(destination)).toBeRejectedWith(lossyDecodingError);
    expect(fs.readFileSync(destination)).toEqual(Buffer.from("keep this copy\n"));
    expect(fs.readFileSync(filePath)).toEqual(validBytes);
  });

  it("saves a restored valid edit to a copy when the original becomes malformed UTF-8", async () => {
    await open(Buffer.from("Price: \ufffd\n"));
    buffer.insert([0, 0], edit);
    const state = JSON.parse(JSON.stringify(buffer.serialize()));
    await closeSource();

    fs.writeFileSync(filePath, legacyBytes);
    buffer = await TextBuffer.deserialize(state);
    await buffer.getFileWatchStartPromise();

    expect(buffer.getText()).toBe(`${edit}Price: \ufffd\n`);
    await expectAsync(buffer.save()).toBeRejectedWith(lossyDecodingError);
    const destination = path.join(directory, "copy.txt");
    await buffer.saveAs(destination);
    expect(fs.readFileSync(destination)).toEqual(Buffer.from(`${edit}Price: \ufffd\n`));
    expect(fs.readFileSync(filePath)).toEqual(legacyBytes);
  });

  it("blocks a synchronous text buffer from replacing a truncated UTF-8 sequence", async () => {
    const bytes = Buffer.concat([Buffer.from("a".repeat(65535)), Buffer.from([0xf0, 0x9f])]);
    fs.writeFileSync(filePath, bytes);
    buffer = TextBuffer.loadSync(filePath, { mustExist: true });
    await buffer.getFileWatchStartPromise();
    expect(buffer.getText().endsWith("\ufffd")).toBe(true);
    expect(buffer.hasDecodingErrors()).toBe(true);

    buffer.insert([0, 0], edit);
    await expectAsync(buffer.save()).toBeRejectedWith(lossyDecodingError);
    expect(fs.readFileSync(filePath)).toEqual(bytes);
  });

  it("ignores a successful decode of the old source after the buffer is retargeted", async () => {
    const { stream, started } = await openWithPausedReopen();
    fs.writeFileSync(filePath, legacyBytes);

    const reopening = buffer.reopenWithEncoding("windows1252");
    try {
      expect(await Promise.race([started, reopening])).toBe(true);
      buffer.setPath(filePath);
      await buffer.reload();
      await buffer.getFileWatchStartPromise();
    } finally {
      stream.end(legacyBytes);
    }

    expect(await reopening).toBeUndefined();
    expect(buffer.getEncoding()).toBe("utf8");
    expect(buffer.hasDecodingErrors()).toBe(true);
    expect(buffer.getText()).toBe("Price: \ufffd\n");
    buffer.insert([0, 0], edit);
    await expectAsync(buffer.save()).toBeRejectedWith(lossyDecodingError);
    expect(fs.readFileSync(filePath)).toEqual(legacyBytes);
  });

  it("keeps an edit made while a chosen encoding is still being read", async () => {
    const { stream, started } = await openWithPausedReopen();
    const reopening = buffer.reopenWithEncoding("windows1252");
    try {
      expect(await Promise.race([started, reopening])).toBe(true);
      buffer.insert([0, 0], edit);
    } finally {
      stream.end(legacyBytes);
    }

    expect(await reopening).toBeUndefined();
    expect(buffer.getText()).toBe(`${edit}Price: \ufffd\n`);
    expect(buffer.getEncoding()).toBe("utf8");
    expect(buffer.hasDecodingErrors()).toBe(true);
  });

  it("closes a cancelled reopen stream and retains the current text and decoding guard", async () => {
    const { stream, started } = await openWithPausedReopen();
    buffer.insert([0, 0], edit);
    const closed = new Promise((resolve) => stream.once("close", resolve));
    const controller = new AbortController();
    const reopening = buffer.reopenWithEncoding("windows1252", { signal: controller.signal });
    try {
      expect(await Promise.race([started, reopening])).toBe(true);
      controller.abort();
      expect(await reopening).toBeUndefined();
      await closed;
      expect(stream.destroyed).toBe(true);
      expect(buffer.getEncoding()).toBe("utf8");
      expect(buffer.getText()).toBe(`${edit}Price: \ufffd\n`);
      expect(buffer.hasDecodingErrors()).toBe(true);
    } finally {
      stream.destroy();
    }
  });
});
