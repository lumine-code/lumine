const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const childProcess = require("node:child_process");
const { spawnSync } = childProcess;
const { once } = require("node:events");
const { constants } = require("node:buffer");
// eslint-disable-next-line n/no-unsupported-features/node-builtins
const { DatabaseSync } = require("node:sqlite");
const PieceTree = require("../../../src/text/model/piece-tree");
const TextBuffer = require("../../../src/buffer/text-buffer");
const TextStore = require("../../../src/buffer/text-store");
const SQL = require("../../../src/session/storage/sql");
const { cloneSessionSnapshot } = require("../../../src/buffer/serialized-text");
const { pruneUnreferencedText } = require("../../../src/session/snapshots/text-snapshot-store");
const TextSnapshotWriter = require("../../../src/session/snapshots/text-snapshot-writer");
const { saveProjectSession } = require("../../../src/session/project/project-session-storage");
const {
  getProjectStateKey,
  getWindowProjectStateKey,
} = require("../../../src/session/project/project-state-keys");

function fixture(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "lumine-text-snapshots-"));
  const store = new SQL("Snapshots", 1, { storagePath: directory });
  t.after(() => {
    store.close();
    assert.equal(path.dirname(directory), path.resolve(os.tmpdir()));
    fs.rmSync(directory, { recursive: true, force: true });
  });
  return { store, directory };
}

function captureSnapshotWriter(t, setup) {
  const started = Promise.withResolvers();
  t.mock.method(childProcess, "fork", (entry, args, options) => {
    const child = childProcess.spawn(
      process.execPath,
      ["-e", `${setup}\nrequire(process.argv[1]);`, entry, ...args],
      { ...options, stdio: ["ignore", "pipe", "pipe", "ipc"] },
    );
    started.resolve(child);
    return child;
  });
  return started.promise;
}

async function stopFixtureWriter(child) {
  if (child.exitCode != null || child.signalCode != null) return;
  const exited = once(child, "exit");
  child.kill("SIGKILL");
  await exited;
}

function hugeTree() {
  let tree = new PieceTree("0123456789\r\n😀\ud800\0".repeat(1024));
  while (tree.length <= constants.MAX_STRING_LENGTH)
    tree = tree.replace(tree.length, tree.length, tree);
  return tree;
}

test("atomic source edit maps survive durable history storage and undo", async (t) => {
  const { store } = fixture(t);
  const buffer = new TextBuffer('head = 1\nkeep = "colored"\ntail = 3\n');
  try {
    await buffer.applyTextEdits([
      {
        range: [
          [0, 7],
          [0, 8],
        ],
        text: "2\nextra = 4",
      },
    ]);
    buffer.historyProvider.restoreFromSnapshot(buffer.historyProvider.getSnapshot(Infinity));
    await store.save("mapped-history", buffer.historyProvider.serialize({ textSnapshots: true }));
    buffer.historyProvider.deserialize(await store.load("mapped-history"));
    let map;
    buffer.onDidApplyChanges((batch) => {
      map = batch.changes[0].coordinateMap;
    });
    buffer.undo();
    assert.equal(buffer.lineForRow(1), 'keep = "colored"');
    assert.deepEqual(map.mapPoint({ row: 2, column: 8 }), { row: 1, column: 8 });
    buffer.redo();
    assert.deepEqual(map.mapPoint({ row: 1, column: 8 }), { row: 2, column: 8 });
  } finally {
    buffer.destroy();
  }
});

test("saves independent mixed rows and restores binary data and promoted cells", async (t) => {
  const { store } = fixture(t);
  const text = "λ".repeat(256 * 1024);
  const row = [
    0,
    false,
    null,
    "",
    "x",
    { content: text },
    Buffer.from([1, 2]),
    new PieceTree("abc"),
  ];
  const rows = [row, row, [text, 1, [true, text]]];
  const options = { promoteRepeatedStrings: true };
  await store.save("cells", { rows }, options);
  const pending = store.save("cells", { rows }, options);
  row[0] = 123;
  row[5].content = "replaced";
  row[6][0] = 3;
  rows[2][2][0] = false;
  await pending;
  const encoded = store.db
    .prepare('SELECT value FROM "Snapshots1" WHERE key = ?')
    .get("cells").value;
  assert.ok(encoded.length < 4096);
  for (const restored of [await store.load("cells"), store.loadSync("cells")]) {
    const [one, two, last] = restored.rows;
    assert.notEqual(one, two);
    assert.deepEqual(one.slice(0, 7), [
      0,
      false,
      null,
      "",
      "x",
      { content: text },
      Buffer.from([1, 2]),
    ]);
    assert.equal(one[7].toString(), "abc");
    assert.deepEqual(two, one);
    assert.deepEqual(last, [text, 1, [true, text]]);
  }
});

test("recognizes binary fields in previous JSON encodings on read and update", async (t) => {
  const { store } = fixture(t);
  const archived = String.raw`{"value":{"undefined":1,"payload":[{"\u0074ype": "Buffer", "data":[7, 9]}]}}`;
  store.db.prepare('INSERT INTO "Snapshots1" VALUES (?, ?)').run("old", archived);
  const expected = { undefined: 1, payload: [Buffer.from([7, 9])] };
  assert.deepEqual(await store.load("old"), expected);
  assert.deepEqual(store.loadSync("old"), expected);
  await store.update("old", (value) => {
    assert.deepEqual(value, expected);
    value.payload[0][0] = 10;
    return value;
  });
  assert.deepEqual((await store.load("old")).payload[0], Buffer.from([10, 9]));
});

test("sharing strings during capture leaves medium session values inline on disk", async (t) => {
  const { store } = fixture(t);
  const strings = [65535, 65536, 65537, 256 * 1024 - 1].map(
    (length) => "x".repeat(length - 1) + "\ud800",
  );
  const value = { strings, nested: { output: strings[1] } };
  await store.save("inline", value);
  for (let i = 0; i < 2; i++) {
    const restored = await store.load("inline");
    assert.deepEqual(restored, value);
    await store.save("inline", restored, { promoteRepeatedStrings: true });
    assert.deepEqual(store.readValue("inline"), value);
    assert.deepEqual(store.loadSync("inline"), value);
    assert.equal(store.textSnapshots.repeatedStringSources.size, 0);
    assert.equal(store.textSnapshots.stringSources.size, 0);
  }
});

test("large package strings use durable chunks without expanding the session JSON", async (t) => {
  const { store } = fixture(t);
  const text = '\u0000"\\\ud800😀\r\n'.repeat(150000);
  const state = { notebook: { source: text, duplicate: text }, short: "ordinary" };
  assert.deepEqual(cloneSessionSnapshot(state), state);
  await store.save("package-state", state);
  const encoded = store.db
    .prepare('SELECT value FROM "Snapshots1" WHERE key = ?')
    .get("package-state").value;
  assert(encoded.length < 2048);
  assert.match(encoded, /"representation":"string"/);
  assert.deepEqual(await store.load("package-state"), state);
  assert.deepEqual(store.loadSync("package-state"), state);
  const original = PieceTree.prototype.snapshotNodes;
  let visited = 0;
  t.mock.method(PieceTree.prototype, "snapshotNodes", function* (known) {
    const iterator = original.call(this, known);
    let next;
    while (!(next = iterator.next()).done) {
      visited++;
      yield next.value;
    }
    return next.value;
  });
  await store.save("package-state", {
    notebook: { source: text, duplicate: text },
    short: "changed",
  });
  assert.equal(visited, 0, "unchanged ordinary strings reuse durable rope identities");
  assert.equal(store.textSnapshots.stringSources.size, 1);
  await store.save("package-state", { short: "only metadata remains" });
  assert.equal(store.textSnapshots.stringSources.size, 0);
});

test("project checkpoints segment repeated strings within the byte budget after commit", async (t) => {
  const { store, directory } = fixture(t);
  const index = new SQL("CheckpointIndex", 1, { storagePath: directory });
  const windowStateId = "repeat-outputs";
  const projectPaths = [directory];
  const key = getWindowProjectStateKey(windowStateId, projectPaths);
  const projectKey = getProjectStateKey(projectPaths);
  const save = (state, verifySnapshot) =>
    saveProjectSession({
      stateStore: store,
      projectStateIndex: index,
      windowStateId,
      projectPaths,
      state,
      flushPackages: async () => {},
      beforeCommit() {},
      verifySnapshot,
    });
  const source = '"\u0000😀\ud800\\\r\n'.repeat(48 * 1024);
  const other = "y".repeat(384 * 1024);
  const state = { outputs: [source, source, other] };

  try {
    await store.save("generic", state);
    await store.save("generic", state);
    assert.deepEqual(store.readValue("generic"), state);

    const invalidated = new Error("Changed before session commit");
    await assert.rejects(
      save(state, () => {
        throw invalidated;
      }),
      (error) => error === invalidated,
    );
    assert.equal(store.textSnapshots.repeatedStringSources.size, 0);
    assert.equal(store.readValue(key), null);
    assert.equal(await index.load(projectKey), null);

    await save(state);
    assert.deepEqual(store.readValue(key), state);
    await save(state);
    const [encoded, duplicate, inline] = store.readValue(key).outputs;
    assert.equal(encoded.type, "LumineTextSnapshot");
    assert.equal(encoded.representation, "string");
    assert.deepEqual(encoded, duplicate);
    assert.equal(inline, other, "one new medium value fits the checkpoint budget");
    assert.deepEqual(await store.load(key), state);
    assert.deepEqual(store.loadSync(key), state);
    assert.equal(
      store.textSnapshots.stringSources.size,
      0,
      "medium values stay in the bounded cache",
    );
    assert.equal(await index.load(projectKey), key);

    const replacement = { outputs: ["z".repeat(384 * 1024)] };
    index.db.exec('ALTER TABLE "CheckpointIndex1" RENAME TO "CheckpointIndexBackup"');
    await assert.rejects(save(replacement));
    index.db.exec('ALTER TABLE "CheckpointIndexBackup" RENAME TO "CheckpointIndex1"');
    assert.equal(store.textSnapshots.repeatedStringSources.has(replacement.outputs[0]), false);
    assert.deepEqual(await store.load(key), state);

    await save(replacement);
    assert.deepEqual(
      store.readValue(key),
      replacement,
      "a failed transaction did not observe the new value",
    );
    assert.equal(store.textSnapshots.repeatedStringSources.has(source), false);
    assert(pruneUnreferencedText(store.db).removedTextNodes > 0);
    assert.equal(
      store.db.prepare("SELECT 1 FROM TextSnapshotNodes1 WHERE hash = ?").get(encoded.hash),
      undefined,
    );
    assert.deepEqual(await store.load(key), replacement);

    const pressure = Array.from({ length: 28 }, (_, i) =>
      String.fromCharCode(65 + i).repeat(384 * 1024),
    );
    await save({ outputs: pressure });
    assert.equal(
      store.textSnapshots.repeatedStringSources.size,
      21,
      "the cache is bounded by UTF-16 bytes",
    );
  } finally {
    index.close();
  }
});

test("a window without a project also warms repeated session strings", async (t) => {
  const { store } = fixture(t);
  const source = "plain output\n".repeat(32 * 1024);
  const state = { outputs: [source] };
  const windowStateId = "no-project-outputs";
  const key = getWindowProjectStateKey(windowStateId, []);
  const save = () =>
    saveProjectSession({
      stateStore: store,
      windowStateId,
      projectPaths: [],
      state,
      flushPackages: async () => {},
      beforeCommit() {},
    });
  await save();
  assert.deepEqual(store.readValue(key), state);
  await save();
  assert.equal(store.readValue(key).outputs[0].representation, "string");
  assert.deepEqual(await store.load(key), state);
});

test("snapshot initialization failure closes the partially opened SQL connection", (t) => {
  const { store, directory } = fixture(t);
  store.close();
  const database = new DatabaseSync(path.join(directory, "session-store.db"));
  database.exec(
    "DROP TABLE TextSnapshotNodes1; CREATE TABLE TextSnapshotNodes1 (hash TEXT PRIMARY KEY)",
  );
  database.close();

  const originalClose = DatabaseSync.prototype.close;
  let closed = 0,
    notified = 0;
  t.mock.method(DatabaseSync.prototype, "close", function () {
    closed++;
    return originalClose.call(this);
  });
  t.mock.method(console, "error", () => {});
  const previousEnvironment = globalThis.lumine;
  globalThis.lumine = {
    notifications: {
      addFatalError() {
        notified++;
      },
    },
  };
  t.after(() => {
    globalThis.lumine = previousEnvironment;
  });

  const failed = new SQL("Snapshots", 1, { storagePath: directory });
  assert.equal(failed.isConnected(), false);
  assert.equal(failed.db, undefined);
  assert.equal(closed, 1);
  assert.equal(notified, 1);
});

test("session text larger than V8 strings round trips as shared rope nodes with bounded allocations", async (t) => {
  const { store } = fixture(t);
  const tree = hugeTree();
  const source = new TextBuffer({ text: tree });
  t.after(() => source.destroy());
  source.insert([0, 0], "unsaved\n", { normalizeLineEndings: false });
  const flatten = PieceTree.prototype.toString;
  t.mock.method(PieceTree.prototype, "toString", function () {
    assert.ok(this.length <= 1048576, "document-sized flatten");
    return flatten.call(this);
  });
  t.mock.method(source, "getText", () => {
    throw new Error("Unexpected getText");
  });
  const state = cloneSessionSnapshot(source.serialize({ textSnapshots: true }));
  await store.save("large", state);
  const row = store.db.prepare("SELECT value FROM Snapshots1 WHERE key = 'large'").get();
  assert.ok(row.value.length < 10000);
  const beforeNodes = store.db
    .prepare("SELECT count(*) AS count, max(length(text)) AS bytes FROM TextSnapshotNodes1")
    .get();
  assert.ok(beforeNodes.count < 100);
  assert.ok(beforeNodes.bytes <= 65536);
  const restored = await TextBuffer.deserialize(await store.load("large"));
  t.after(() => restored.destroy());
  assert.equal(restored.getLength(), source.getLength());
  assert.equal(restored.getTextSnapshot().slice(0, 8), "unsaved\n");
  assert.equal(restored.undo(), true);
  assert.equal(restored.getLength(), tree.length);
  assert.equal(restored.redo(), true);
  restored.insert([0, 0], "next\n");
  await store.save("large", restored.serialize({ textSnapshots: true }));
  const afterNodes = store.db.prepare("SELECT count(*) AS count FROM TextSnapshotNodes1").get();
  assert.ok(afterNodes.count - beforeNodes.count < 100, "one edit stores only changed paths");
  pruneUnreferencedText(store.db);
  assert.equal((await store.load("large")).textSnapshot.length, restored.getLength());
  await store.delete("large");
  assert.ok(pruneUnreferencedText(store.db).removedTextNodes > 0);
  // A live editor can retain roots after the last durable session reference is
  // retired. Collection invalidates persistence identities before resaving it.
  await store.save("large", restored.serialize({ textSnapshots: true }));
  assert.equal((await store.load("large")).textSnapshot.length, restored.getLength());
});

test("standalone segmented serialization and modern recovery preserve exact text and undo after disk changes", async (t) => {
  const { store, directory } = fixture(t);
  const file = path.join(directory, "source.txt");
  fs.writeFileSync(file, "base\n");
  const fileWatchClient = {
    watchFile: () => ({
      ready: new Promise(() => {}),
      dispose() {},
      onDidChange: () => ({ dispose() {} }),
      onDidInvalidate: () => ({ dispose() {} }),
      onDidError: () => ({ dispose() {} }),
    }),
  };
  const source = await TextBuffer.load(file, { fileWatchClient });
  t.after(() => source.destroy());
  source.insert([0, 0], "user 😀\ud800\0\r\n", { normalizeLineEndings: false });
  await store.save("conflict", source.serialize({ textSnapshots: true }));
  fs.writeFileSync(file, "external\n");
  const restored = await TextBuffer.deserialize({
    ...(await store.load("conflict")),
    fileWatchClient,
  });
  t.after(() => restored.destroy());
  assert.equal(restored.getText(), source.getText());
  assert.equal(restored.getFileState(), "conflicted");
  assert.equal(restored.undo(), true);
  assert.equal(restored.getText(), "base\n");
  assert.equal(restored.getFileState(), "conflicted");
  assert.equal(fs.readFileSync(file, "utf8"), "external\n");

  const large = new TextBuffer("a\r\n😀\ud800\0".repeat(180000));
  t.after(() => large.destroy());
  const state = large.serialize({ history: false });
  assert.equal(state.text, undefined);
  assert.equal(state.textSnapshot.type, "LumineText");
  const copy = await TextBuffer.deserialize(JSON.parse(JSON.stringify(state)));
  t.after(() => copy.destroy());
  assert.equal(copy.getTextSnapshot().equals(large.getTextSnapshot()), true);
});

test("a deletion larger than V8 strings retains durable undo and redo without materialized patch text", async (t) => {
  const { store } = fixture(t);
  const tree = hugeTree();
  const source = new TextBuffer({ text: tree });
  t.after(() => source.destroy());
  source.delete(source.getRange());
  assert.equal(source.getLength(), 0);
  const history = source.getHistory();
  assert.equal(history.baseTextSnapshot.length, tree.length);
  await store.save("deleted", source.serialize({ textSnapshots: true }));
  const restored = await TextBuffer.deserialize(await store.load("deleted"));
  t.after(() => restored.destroy());
  assert.equal(restored.undo(), true);
  assert.equal(restored.getLength(), tree.length);
  assert.equal(restored.getTextSnapshot().slice(0, 10), "0123456789");
  assert.equal(restored.redo(), true);
  assert.equal(restored.getLength(), 0);
});

test("failed session publication retains the previous complete snapshot and releases orphan nodes", async (t) => {
  const { store } = fixture(t);
  await store.save("state", { text: new PieceTree("original\ud800\r\n") });
  const roots = store.db.prepare("SELECT * FROM TextSnapshotRoots1").all();
  store.db.exec(
    "CREATE TRIGGER fail_session BEFORE INSERT ON Snapshots1 BEGIN SELECT RAISE(ABORT, 'interrupted publication'); END",
  );
  await assert.rejects(
    store.save("state", { text: new PieceTree("replacement") }),
    /interrupted publication/,
  );
  assert.deepEqual(store.db.prepare("SELECT * FROM TextSnapshotRoots1").all(), roots);
  assert.equal((await store.load("state")).text.toString(), "original\ud800\r\n");
  assert.ok(pruneUnreferencedText(store.db).removedTextNodes > 0);
  assert.equal((await store.load("state")).text.toString(), "original\ud800\r\n");
});

test("cancellation after asynchronous node preparation prevents session publication", async (t) => {
  const { store } = fixture(t);
  await store.save("state", { text: new PieceTree("previous") });
  const cancelled = Object.assign(new Error("Session cancelled"), { code: "ABORT_ERR" });
  await assert.rejects(
    store.save(
      "state",
      { text: new PieceTree("late".repeat(400000)) },
      {
        beforeCommit() {
          throw cancelled;
        },
      },
    ),
    (error) => error === cancelled,
  );
  assert.equal((await store.load("state")).text.toString(), "previous");
  assert.ok(pruneUnreferencedText(store.db).removedTextNodes > 0);
});

test(
  "a writer that acknowledges close but stays alive cannot block or publish the session",
  { timeout: 10_000 },
  async (t) => {
    const { store } = fixture(t);
    await store.save("state", { text: new PieceTree("previous") });
    const childStarted = captureSnapshotWriter(t, "setTimeout(() => {}, 15_000);");
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const failed = assert.rejects(
      store.save("state", { text: new PieceTree("late".repeat(400000)) }),
      /Text snapshot writer exceeded its time limit/,
    );
    const child = await childStarted;
    try {
      const exited = once(child, "exit");
      await once(child, "disconnect");
      assert.equal(child.exitCode, null);
      assert.equal(child.signalCode, null);
      t.mock.timers.tick(60_000);

      await failed;
      await exited;
      assert.equal((await store.load("state")).text.toString(), "previous");
      assert.equal(store.db.prepare("SELECT count(*) AS n FROM TextSnapshotWriters1").get().n, 0);
      assert.ok(pruneUnreferencedText(store.db).removedTextNodes > 0);
    } finally {
      await stopFixtureWriter(child);
    }
  },
);

test(
  "unexpected IPC disconnection rejects an active writer and prevents subsequent work",
  { timeout: 10_000 },
  async (t) => {
    const { directory } = fixture(t);
    const childStarted = captureSnapshotWriter(
      t,
      `const on = process.on.bind(process);
    process.on = (event, listener) => event === "message"
      ? on(event, (message) => {
          if (message.type !== "write") return listener(message);
          setTimeout(() => {}, 15_000);
          process.disconnect();
        })
      : on(event, listener);`,
    );
    const writer = new TextSnapshotWriter(path.join(directory, "session-store.db"));
    const child = await childStarted;
    try {
      const exited = once(child, "exit");
      await writer.ready;
      const failure = await writer
        .write([["root", Buffer.from("text"), null, null]])
        .catch((error) => error);
      assert.match(failure?.message ?? "", /Text snapshot writer disconnected/);
      await assert.rejects(writer.close(), (error) => error === failure);
      await assert.rejects(writer.write([]), (error) => error === failure);
      await exited;
    } finally {
      await stopFixtureWriter(child);
    }
  },
);

test("closing a store during preparation retires live-process leases and preserves the previous session", async (t) => {
  const { store, directory } = fixture(t);
  await store.save("state", { text: new PieceTree("previous") });
  const saving = store.save("state", { text: new PieceTree("alpha beta gamma\n".repeat(150000)) });
  const closed = new Promise((resolve) =>
    setImmediate(() => {
      store.close();
      resolve();
    }),
  );
  await assert.rejects(saving, /closed|unavailable|exited/);
  await closed;
  const reopened = new SQL("Snapshots", 1, { storagePath: directory });
  try {
    expectNoLeases(reopened);
    pruneUnreferencedText(reopened.db);
    assert.equal((await reopened.load("state")).text.toString(), "previous");
  } finally {
    reopened.close();
  }
  function expectNoLeases(current) {
    assert.equal(
      current.db.prepare("SELECT count(*) AS count FROM TextSnapshotWriters1").get().count,
      0,
    );
  }
});

test("a process interrupted between node writes and publication leaves reclaimable orphan nodes", async (t) => {
  const { store, directory } = fixture(t);
  await store.save("state", { text: new PieceTree("safe") });
  const script = `const SQL = require(${JSON.stringify(require.resolve("../../../src/session/storage/sql"))});
    const PieceTree = require(${JSON.stringify(require.resolve("../../../src/text/model/piece-tree"))});
    const store = new SQL('Snapshots', 1, {storagePath: process.argv[1]});
    store.textSnapshots.prepare({text:new PieceTree('orphan'.repeat(200000))}).then(() => process.exit(9));`;
  const child = spawnSync(process.execPath, ["-e", script, directory], {
    encoding: "utf8",
    windowsHide: true,
  });
  assert.equal(child.status, 9, child.stderr);
  assert.ok(pruneUnreferencedText(store.db).removedTextNodes > 0);
  assert.equal(store.db.prepare("SELECT count(*) AS n FROM TextSnapshotWriters1").get().n, 0);
  assert.equal((await store.load("state")).text.toString(), "safe");
});

test("live leases and older referenced sessions protect text until successful replacement", async (t) => {
  const { store } = fixture(t);
  await store.save("older", { text: new PieceTree("old text") });
  await store.save("newer", { text: new PieceTree("new text") });
  const pending = await store.textSnapshots.prepare({ text: new PieceTree("unpublished") });
  assert.equal(pruneUnreferencedText(store.db).removedTextNodes, 0);
  pending.release();
  assert.equal(pruneUnreferencedText(store.db).removedTextNodes, 1);
  assert.equal((await store.load("older")).text.toString(), "old text");
  await store.delete("older");
  assert.equal(pruneUnreferencedText(store.db).removedTextNodes, 1);
  assert.equal((await store.load("newer")).text.toString(), "new text");
});

test("retiring a clean window snapshot removes its text roots in the same transaction", async (t) => {
  const { directory } = fixture(t);
  const snapshots = new SQL("Environments", 2, { storagePath: directory });
  const index = new SQL("ProjectStateIndex", 2, { storagePath: directory });
  try {
    const key = `editor-11111111-1111-4111-8111-111111111111-${"a".repeat(40)}`;
    await snapshots.save(key, {
      version: 2,
      project: {
        buffers: [
          {
            filePath: "clean.txt",
            fileState: "unmodified",
            history: { base: new PieceTree("past undo text") },
          },
        ],
      },
      workspace: {},
      documentStates: {},
    });
    const {
      collectRetiredSnapshots,
      pruneRetiredSnapshots,
    } = require("../../../src/session/recovery/state-retention");
    const candidates = collectRetiredSnapshots(snapshots.db);
    assert.equal(candidates.length, 1);
    assert.equal(pruneRetiredSnapshots(snapshots.db, candidates).removed, 1);
    assert.equal(snapshots.db.prepare("SELECT count(*) AS n FROM TextSnapshotRoots1").get().n, 0);
    assert.equal(pruneUnreferencedText(snapshots.db).removedTextNodes, 1);
  } finally {
    snapshots.close();
    index.close();
  }
});

test("concurrent snapshot preparations cannot publish another save's uncommitted node identities", async (t) => {
  const { store } = fixture(t);
  const tree = new PieceTree("streaming row 😀\r\n".repeat(150000));
  let ticks = 0;
  const timer = setInterval(() => ticks++, 1);
  try {
    await Promise.all([store.save("first", { text: tree }), store.save("second", { text: tree })]);
  } finally {
    clearInterval(timer);
  }
  assert.ok(ticks > 1, "bulk writes yield to the event loop");
  assert.equal((await store.load("first")).text.equals(tree), true);
  assert.equal((await store.load("second")).text.equals(tree), true);
});

test("saved-base conflict checks decode a stream without constructing a second document", async () => {
  const { Readable } = require("node:stream");
  const text = "before 😀\r\nafter\0";
  const bytes = Buffer.from(text);
  const store = new TextStore(text);
  const stream = () => Readable.from(Array.from(bytes, (byte) => Buffer.from([byte])));
  assert.equal(await store.baseTextMatchesFile(stream(), "utf8"), true);
  assert.equal(await new TextStore(text + "tail").baseTextMatchesFile(stream(), "utf8"), false);
  assert.equal(await new TextStore(text.slice(0, -1)).baseTextMatchesFile(stream(), "utf8"), false);
  assert.equal(
    await new TextStore(text.replace("before", "BEFORE")).baseTextMatchesFile(stream(), "utf8"),
    false,
  );
});

test("checksum, missing nodes and metadata corruption reject restoration without changing saved state", async (t) => {
  const { store } = fixture(t);
  await store.save("state", { text: new PieceTree("precious") });
  const raw = store.readValue("state");
  const invalid = structuredClone(raw);
  invalid.text.length++;
  await assert.rejects(store.textSnapshots.restore(invalid), /metadata/);
  store.db
    .prepare("UPDATE TextSnapshotNodes1 SET text = ? WHERE hash = ?")
    .run(Buffer.from("corrupt", "utf16le"), raw.text.hash);
  await assert.rejects(store.load("state"), /checksum/);
  store.db.prepare("DELETE FROM TextSnapshotNodes1 WHERE hash = ?").run(raw.text.hash);
  await assert.rejects(store.load("state"), /Missing text snapshot/);
  assert.deepEqual(store.readValue("state"), raw);
});

test("snapshot preparation preserves reserved-looking keys as ordinary JSON data", async (t) => {
  const { store } = fixture(t);
  const value = JSON.parse('{"__proto__":{"x":1},"constructor":{"prototype":"value"},"ok":2}');
  await store.save("json", value);
  const restored = await store.load("json");
  assert.deepEqual(restored, value);
  assert.equal(Object.getPrototypeOf(restored), Object.prototype);
  assert.equal(Object.hasOwn(restored, "__proto__"), true);
});

test("diff rejects expensive allocation before flattening and retains exact coarse patch sources", (t) => {
  const before = new PieceTree("A".repeat(2 * 1024 * 1024));
  const after = new PieceTree("B".repeat(2 * 1024 * 1024));
  t.mock.method(PieceTree.prototype, "toString", () => {
    throw new Error("Unexpected flatten");
  });
  const patch = new TextStore(before).diff(after);
  assert.equal(patch.isCoarse, true);
  const [change] = patch.getChanges();
  assert.equal(change.oldTextSource.equals(before), true);
  assert.equal(change.newTextSource.equals(after), true);
});

test("oversized explicit text reads reject before traversing or joining chunks", () => {
  const tree = hugeTree();
  for (const materialize of [() => tree.toString(), () => tree.slice()]) {
    assert.throws(
      materialize,
      (error) =>
        error instanceof RangeError &&
        error.code === "ERR_TEXT_MATERIALIZATION_LIMIT" &&
        error.limit === constants.MAX_STRING_LENGTH,
    );
  }
  assert.equal(tree.slice(0, 10), "0123456789");
});

test("reads ordinary values without a write lock in both APIs", async (t) => {
  const { store, directory } = fixture(t);
  const old = JSON.stringify({
    value: { items: [{ value: "LumineTextSnapshot" }, null], data: Buffer.from([1, 4]) },
  });
  store.db.prepare("INSERT INTO Snapshots1 VALUES (?,?)").run("ordinary", old);
  const expected = { items: [{ value: "LumineTextSnapshot" }, null], data: Buffer.from([1, 4]) };
  const concurrent = new DatabaseSync(path.join(directory, "session-store.db"));
  store.db.exec("PRAGMA busy_timeout = 1");
  try {
    concurrent.exec("BEGIN IMMEDIATE");
    assert.equal(await store.load("missing"), null);
    assert.deepEqual(await store.load("ordinary"), expected);
    assert.deepEqual(store.loadSync("ordinary"), expected);
    assert.equal(store.loadSync("missing"), null);
  } finally {
    concurrent.close();
  }
});

test("takes no snapshot leases for plain saves, index entries or empty trees", async (t) => {
  const { store, directory } = fixture(t);
  const index = new SQL("Index", 1, { storagePath: directory });
  try {
    store.db.exec(
      "CREATE TRIGGER forbid_lease BEFORE INSERT ON TextSnapshotWriters1 BEGIN SELECT RAISE(FAIL,'unnecessary lease'); END",
    );
    await store.save("plain", { count: 2, text: "small" });
    await store.saveWithIndex("empty", { tree: new PieceTree() }, index, "status");
    assert.deepEqual(store.loadSync("plain"), { count: 2, text: "small" });
    assert.equal((await store.load("empty")).tree.length, 0);
    assert.equal(await index.load("status"), "empty");
    assert.equal(store.textSnapshots.leases.size, 0);
    await assert.rejects(
      store.save("large", { tree: new PieceTree("document") }),
      /unnecessary lease/,
    );
  } finally {
    index.close();
  }
});

for (const sync of [false, true])
  test(
    "recognizes escaped snapshot descriptors and recovers after collection during " +
      (sync ? "a synchronous" : "an asynchronous") +
      " read",
    async (t) => {
      const { store, directory } = fixture(t);
      await store.save("value", { nodes: [new PieceTree("old text")] });
      const escaped = store.db
        .prepare("SELECT value FROM Snapshots1 WHERE key = 'value'")
        .get()
        .value.replace('"type"', '"\\u0074ype"')
        .replace("LumineTextSnapshot", "Lum\\u0069neTextSnapshot");
      store.db.prepare("UPDATE Snapshots1 SET value = ? WHERE key = 'value'").run(escaped);
      assert.match(escaped, /\\u0074ype/);
      const concurrent = new DatabaseSync(path.join(directory, "session-store.db"));
      try {
        const original = store.textSnapshots.retainRead.bind(store.textSnapshots);
        let held = false;
        t.mock.method(store.textSnapshots, "retainRead", () => {
          assert.equal(held, false);
          held = true;
          concurrent
            .prepare("UPDATE Snapshots1 SET value=? WHERE key='value'")
            .run(JSON.stringify({ value: { nodes: ["fresh"] } }));
          concurrent.exec("DELETE FROM TextSnapshotRoots1 WHERE key='value'");
          assert.ok(pruneUnreferencedText(concurrent).removedTextNodes > 0);
          return original();
        });
        const data = sync ? store.loadSync("value") : await store.load("value");
        assert.equal(held, true);
        assert.deepEqual(data, { nodes: ["fresh"] });
        assert.equal(store.textSnapshots.leases.size, 0);
      } finally {
        concurrent.close();
      }
    },
  );

test("keeps nodes alive until a yielding read is complete and releases them on error", async (t) => {
  const { store, directory } = fixture(t);
  const text = "line\r\n😀\ud800".repeat(90000);
  await store.save("current", { value: new PieceTree(text) });
  const other = new SQL("Snapshots", 1, { storagePath: directory });
  try {
    const pending = store.load("current");
    assert.equal(store.textSnapshots.leases.size, 1);
    await other.delete("current");
    assert.equal(pruneUnreferencedText(other.db).removedTextNodes, 0);
    assert.equal((await pending).value.toString(), text);
    assert.equal(store.textSnapshots.leases.size, 0);
    assert.ok(pruneUnreferencedText(other.db).removedTextNodes > 0);
    const broken = {
      value: { type: "LumineTextSnapshot", version: 1, length: 3, lines: 1, hash: "9".repeat(64) },
    };
    other.db.prepare("INSERT INTO Snapshots1 VALUES (?,?)").run("bad", JSON.stringify(broken));
    await assert.rejects(store.load("bad"), /Missing text snapshot node/);
    assert.throws(() => store.loadSync("bad"), /Missing text snapshot node/);
    assert.equal(other.db.prepare("SELECT count(*) AS n FROM TextSnapshotWriters1").get().n, 0);
  } finally {
    other.close();
  }
});

test("retires the lease with the roots and cleans up after failed publication", async (t) => {
  const { store, directory } = fixture(t);
  const index = new SQL("Index", 1, { storagePath: directory });
  const active = () => store.db.prepare("SELECT count(*) AS n FROM TextSnapshotWriters1").get().n;
  try {
    const exec = store.db.exec.bind(store.db);
    let published = false,
      fail = false;
    t.mock.method(store.db, "exec", (sql) => {
      if (sql === "COMMIT" && published) {
        published = false;
        assert.equal(active(), 0);
        if (fail) throw new Error("commit rejected");
      }
      return exec(sql);
    });
    const beforeCommit = () => {
      assert.equal(active(), 1);
      published = true;
    };
    await store.save("state", { text: new PieceTree("original") }, { beforeCommit });
    await store.saveWithIndex("state", { text: new PieceTree("new") }, index, "session", {
      beforeCommit,
    });
    assert.equal(active(), 0);
    fail = true;
    await assert.rejects(
      store.saveWithIndex("other", { text: new PieceTree("orphan") }, index, "session", {
        beforeCommit,
      }),
      /commit rejected/,
    );
    assert.equal(active(), 0);
    assert.equal(store.textSnapshots.leases.size, 0);
    assert.equal(index.loadSync("session"), "state");
    assert.equal(store.loadSync("state").text.toString(), "new");
    assert.equal(await store.load("other"), null);
    assert.ok(pruneUnreferencedText(store.db).removedTextNodes > 0);
  } finally {
    index.close();
  }
});
