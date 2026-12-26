const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const { Readable } = require("stream");
const fs = require("fs");
const os = require("os");
const path = require("path");
const TextBuffer = require("../../../src/buffer/text-buffer");
const { conditionPromise } = require("../../../spec/helpers/async-spec-helpers");

describe("TextBuffer change origins", () => {
  let buffer;
  let source;

  beforeEach(async () => {
    source = {
      text: "abc",
      getPath: () => null,
      existsSync: () => true,
      createReadStream() {
        return Readable.from([this.text]);
      },
      onDidChange(callback) {
        this.changed = callback;
        return { dispose() {} };
      },
    };
    buffer = await TextBuffer.load(source);
  });

  afterEach(() => {
    return buffer.destroy();
  });

  function stoppedChanging() {
    return new Promise((resolve) => {
      const subscription = buffer.onDidStopChanging((event) => {
        subscription.dispose();
        resolve(event);
      });
    });
  }

  it("identifies watched disk changes in synchronous and idle events", async () => {
    const order = [];
    const changes = [];
    const applied = [];
    buffer.onWillReload(() => order.push("will-reload"));
    buffer.onDidApplyChanges((event) => applied.push(event));
    buffer.onDidChangeText((event) => {
      order.push("change");
      changes.push(event);
    });
    buffer.onDidReload(() => order.push("did-reload"));
    const idle = stoppedChanging();
    source.text = "abcd";
    source.changed();
    await conditionPromise(() => buffer.getText() === source.text, "watched contents reloaded");
    const event = await idle;

    assert.deepEqual(order, ["will-reload", "change", "did-reload"]);
    assert.deepEqual(
      changes.map((change) => change.origin),
      ["reload"],
    );
    assert.deepEqual(
      applied.map((change) => change.origin),
      ["reload"],
    );
    assert.equal(
      applied[0].changes.every((change) => change.origin === "reload"),
      true,
    );
    assert.equal(event.origin, "reload");
    assert.deepEqual(
      event.transactions.map((transaction) => transaction.origin),
      ["reload"],
    );
    assert.equal(event.transactions[0].changes[0].newText, "d");
    assert.equal(buffer.getFileState(), "unmodified");
  });

  it("preserves a reload followed by editing within one idle interval", async () => {
    const idle = stoppedChanging();
    source.text = "abcd";
    await buffer.load({ internal: true });
    buffer.append("(");
    const event = await idle;

    assert.equal(event.origin, "mixed");
    assert.equal(event.changes[0].newText, "d(");
    assert.deepEqual(
      event.transactions.map((transaction) => transaction.origin),
      ["reload", "edit"],
    );
    assert.deepEqual(
      event.transactions.map((transaction) => transaction.changes[0].newText),
      ["d", "("],
    );
    assert.deepEqual(event.transactions[1].changes[0].newRange.start.serialize(), [0, 4]);
  });

  it("identifies clearing a missing file during forced reload as reload", async () => {
    source.existsSync = () => false;
    source.createReadStream = () => {
      const error = new Error("Missing source");
      error.code = "ENOENT";
      throw error;
    };
    const origins = [];
    buffer.onDidChangeText((event) => origins.push(event.origin));
    const idle = stoppedChanging();
    await buffer.reload();
    const event = await idle;

    assert.equal(buffer.getText(), "");
    assert.equal(buffer.getFileState(), "removed");
    assert.deepEqual(origins, ["reload"]);
    assert.equal(event.origin, "reload");
    assert.equal(event.transactions[0].changes[0].oldText, "abc");
  });

  it("distinguishes ordinary edits and history operations from the preceding reload", async () => {
    const origins = [];
    buffer.onDidChangeText((event) => origins.push(event.origin));
    source.text = "abcd";
    await buffer.reload();
    buffer.append("e");
    buffer.undo();
    buffer.redo();

    assert.deepEqual(origins, ["reload", "edit", "undo", "redo"]);
  });

  it("identifies undo and redo in text, applied-change, marker and display events", () => {
    const textOrigins = [];
    const applied = [];
    const markerOrigins = [];
    const displayOrigins = [];
    const marker = buffer.markRange([
      [0, 0],
      [0, 3],
    ]);
    const display = buffer.addDisplayLayer();
    display.getScreenLineCount();
    buffer.onDidChangeText((event) => textOrigins.push(event.origin));
    buffer.onDidApplyChanges((event) => applied.push(event));
    marker.onDidChange((event) => markerOrigins.push(event.origin));
    display.onDidChange((changes) =>
      displayOrigins.push(...changes.map((change) => change.origin)),
    );

    buffer.insert([0, 1], "d");
    buffer.undo();
    buffer.redo();

    const expected = ["edit", "undo", "redo"];
    assert.equal(buffer.getText(), "adbc");
    assert.deepEqual(textOrigins, expected);
    assert.deepEqual(
      applied.map((event) => event.origin),
      expected,
    );
    assert.deepEqual(
      applied.map((event) => event.changes.map((change) => change.origin)),
      expected.map((origin) => [origin]),
    );
    assert.deepEqual(markerOrigins, expected);
    assert.deepEqual(displayOrigins, expected);
  });

  it("preserves history operations and subsequent typing within one idle interval", async () => {
    const idle = stoppedChanging();
    buffer.append("d");
    buffer.undo();
    buffer.redo();
    buffer.append("e");
    const event = await idle;

    assert.equal(event.origin, "mixed");
    assert.deepEqual(
      event.transactions.map((transaction) => transaction.origin),
      ["edit", "undo", "redo", "edit"],
    );
    assert.deepEqual(
      event.transactions.map((transaction) => transaction.changes[0].newText),
      ["d", "", "d", "e"],
    );
    assert.equal(event.changes[0].newText, "de");
    assert.equal(buffer.getText(), "abcde");
  });

  it("preserves undo and redo origins for independent line edit batches", (t) => {
    const original = "row\n".repeat(64);
    buffer.destroy();
    buffer = new TextBuffer(original);
    const applied = [];
    const textOrigins = [];
    const displayOrigins = [];
    const display = buffer.addDisplayLayer();
    display.getScreenLineCount();
    buffer.onDidChangeText((event) => textOrigins.push(event.origin));
    buffer.onDidApplyChanges((event) => applied.push(event));
    display.onDidChange((changes) =>
      displayOrigins.push(...changes.map((change) => change.origin)),
    );
    const prepare = t.mock.method(buffer.buffer, "prepareEdits");

    buffer.setTextInIndependentRanges(
      Array.from({ length: 64 }, (_, row) => ({
        range: [
          [row, 0],
          [row, 0],
        ],
        text: "# ",
      })),
    );
    buffer.undo();
    assert.equal(buffer.getText(), original);
    buffer.redo();

    assert.equal(buffer.getText(), "# row\n".repeat(64));
    assert.equal(prepare.mock.callCount(), 3);
    assert.deepEqual(textOrigins, ["edit", "undo", "redo"]);
    assert.deepEqual(
      applied.map((event) => event.origin),
      ["edit", "undo", "redo"],
    );
    assert.deepEqual(
      applied.map((event) => event.changes.length),
      [64, 64, 64],
    );
    assert.equal(
      applied.every((event) => event.changes.every((change) => change.origin === event.origin)),
      true,
    );
    assert.deepEqual(displayOrigins, ["edit", "undo", "redo"]);
  });

  it("does not leak history origins into edits made by a change observer", () => {
    buffer.append("d");
    const origins = [];
    buffer.onDidChangeText((event) => {
      origins.push(event.origin);
      if (event.origin === "undo") buffer.append("e");
    });

    buffer.undo();

    assert.deepEqual(origins, ["undo", "edit"]);
    assert.equal(buffer.getText(), "abce");
  });

  for (const withEdit of [false, true]) {
    it(`preserves ${withEdit ? "mixed" : "reload"} origins when a synchronous reload is nested in a transaction`, () => {
      const directory = fs.mkdtempSync(path.join(os.tmpdir(), "lumine-reload-origin-"));
      const filePath = path.join(directory, "source.txt");
      let fileBuffer;
      try {
        fs.writeFileSync(filePath, "abc");
        fileBuffer = TextBuffer.loadSync(filePath);
        const marker = fileBuffer.markPosition([0, 3]);
        const textOrigins = [];
        const markerOrigins = [];
        fileBuffer.onDidChangeText((event) => textOrigins.push(event.origin));
        marker.onDidChange((event) => markerOrigins.push(event.origin));
        fs.writeFileSync(filePath, "abcd");
        fileBuffer.transact(() => {
          if (withEdit) {
            fileBuffer.append("e");
            fileBuffer.delete([
              [0, 3],
              [0, 4],
            ]);
          }
          fileBuffer.loadSync({ discardChanges: true });
        });

        const expected = withEdit ? "mixed" : "reload";
        assert.deepEqual(textOrigins, [expected]);
        assert.ok(markerOrigins.length > 0);
        assert.equal(
          markerOrigins.every((origin) => origin === expected),
          true,
        );
        assert.equal(fileBuffer.getText(), "abcd");
      } finally {
        fileBuffer?.destroy();
        fs.rmSync(directory, { recursive: true, force: true });
      }
    });
  }

  it("does not leak the reload origin into edits made by a change observer", async () => {
    const origins = [];
    const idle = stoppedChanging();
    buffer.onDidChangeText((event) => {
      origins.push(event.origin);
      if (event.origin === "reload") buffer.append("e");
    });
    source.text = "abcd";
    await buffer.load({ internal: true });
    const event = await idle;

    assert.deepEqual(origins, ["reload", "edit"]);
    assert.deepEqual(
      event.transactions.map((transaction) => transaction.origin),
      ["reload", "edit"],
    );
    assert.equal(buffer.getText(), "abcde");
    assert.equal(buffer.getFileState(), "modified");
  });

  it("records nested applied-change edits in application order", async () => {
    const appliedOrigins = [];
    const idle = stoppedChanging();
    buffer.onDidApplyChanges((event) => {
      appliedOrigins.push(event.origin);
      if (event.origin === "reload") buffer.append("e");
    });
    source.text = "abcd";
    await buffer.load({ internal: true });
    const event = await idle;

    assert.deepEqual(appliedOrigins, ["reload", "edit"]);
    assert.deepEqual(
      event.transactions.map((transaction) => transaction.origin),
      ["reload", "edit"],
    );
    assert.deepEqual(
      event.transactions.map((transaction) => transaction.changes[0].newText),
      ["d", "e"],
    );
  });

  it("retains a cancelled transaction after an earlier insertion", async () => {
    const idle = stoppedChanging();
    buffer.append("d");
    buffer.transact(() => {
      buffer.append("e");
      buffer.delete([
        [0, 4],
        [0, 5],
      ]);
    });
    const event = await idle;

    assert.equal(event.transactions.length, 2);
    assert.equal(event.transactions[1].origin, "edit");
    assert.deepEqual(event.transactions[1].changes, []);
    assert.equal(event.changes[0].newText, "d");
  });

  it("freezes idle transaction snapshots", async () => {
    const idle = stoppedChanging();
    buffer.append("d");
    const event = await idle;

    assert.equal(Object.isFrozen(event.transactions), true);
    assert.equal(Object.isFrozen(event.transactions[0]), true);
    assert.equal(Object.isFrozen(event.transactions[0].changes), true);
    assert.equal(Object.isFrozen(event.transactions[0].changes[0]), true);
    assert.equal(Object.isFrozen(event.transactions[0].changes[0].newRange), true);
    assert.equal(Object.isFrozen(event.transactions[0].changes[0].newRange.start), true);
  });

  it("does not carry an empty display update's origin into a later reload", async () => {
    const displayLayer = buffer.addDisplayLayer();
    displayLayer.getScreenLineCount();
    const origins = [];
    displayLayer.onDidChange((changes) => origins.push(...changes.map((change) => change.origin)));
    displayLayer.didChange({
      start: TextBuffer.Point.ZERO,
      oldExtent: TextBuffer.Point.ZERO,
      newExtent: TextBuffer.Point.ZERO,
    });

    source.text = "abcd";
    await buffer.load({ internal: true });

    assert.deepEqual(origins, ["reload"]);
  });
});
