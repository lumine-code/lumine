const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const { isDeepStrictEqual } = require("node:util");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { EventEmitter } = require("events");
const FileWatchWorker = require("../../../src/platform/file-watch/worker");
const FileWatchService = require("../../../src/platform/file-watch/service");
const FileWatchClient = require("../../../src/platform/file-watch/client");
const { containsPath, ancestors } = require("../../../src/platform/file-watch/paths");
const {
  VERSION,
  deferred,
  MAX_QUEUED_EVENTS,
  mergeChange,
} = require("../../../src/platform/file-watch/protocol");

async function until(condition, message = "condition") {
  const deadline = Date.now() + 5000;
  while (!(await condition())) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${message}`);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

class FakeEngine {
  constructor() {
    this.sources = new Set();
    this.created = [];
    this.holdReady = false;
  }

  watchDirectory(directory, { recursive, guard = false }, callback) {
    const ready = deferred();
    const closed = deferred();
    const source = {
      directory,
      recursive,
      guard,
      callback,
      ready: ready.promise,
      closed: closed.promise,
      arm: ready.resolve,
      release: closed.resolve,
      dispose: () => {
        if (!this.sources.delete(source)) return;
        ready.reject(Object.assign(new Error("cancelled"), { code: "ABORT_ERR" }));
        if (!this.holdClose) closed.resolve();
      },
    };
    this.sources.add(source);
    this.created.push(source);
    if (!this.holdReady) ready.resolve();
    return source;
  }

  emit(event) {
    for (const source of this.sources) {
      if (containsPath(source.directory, event.path, source.recursive)) {
        source.callback(source.guard ? { type: "guard" } : { type: "changes", events: [event] });
      }
    }
  }

  async close() {
    for (const source of this.sources) source.dispose();
  }
}

class FakeChild extends EventEmitter {
  constructor(generation) {
    super();
    this.generation = generation;
    this.connected = true;
    this.engine = new FakeEngine();
    this.runtime = new FileWatchWorker({
      engine: this.engine,
      settleDelay: 5,
      retryDelay: 10,
      sendEvent: ({ id, type, payload }) =>
        this.message({
          type: "event",
          id,
          eventType: type,
          payload,
        }),
    });
    setImmediate(() => this.message({ type: "ready" }));
  }

  message(message) {
    if (this.connected) {
      this.emit("message", { version: VERSION, generation: this.generation, ...message });
    }
  }

  send(message, callback) {
    callback?.(null);
    const operation =
      message.type === "subscribe"
        ? this.runtime.subscribe(message)
        : message.type === "unsubscribe"
          ? this.runtime.unsubscribe(message.id)
          : this.runtime.close();
    operation.then(
      (payload) => this.message({ type: "reply", requestId: message.requestId, payload }),
      (error) => this.message({ type: "reply", requestId: message.requestId, error }),
    );
  }

  kill() {
    if (!this.connected) return;
    this.connected = false;
    this.runtime.close();
    this.emit("exit", 1, null);
    this.emit("close", 1, null);
  }
}

describe("File watch runtime", () => {
  let directory;
  let engine;
  let worker;
  let events;
  let service;
  let children;
  let links;

  beforeEach(() => {
    directory = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "lumine-watch-")));
    engine = new FakeEngine();
    events = [];
    worker = new FileWatchWorker({
      engine,
      sendEvent: (event) => events.push(event),
      settleDelay: 5,
      retryDelay: 10,
    });
    children = [];
    links = new Set();
    service = new FileWatchService({
      retryDelays: [5, 10, 15],
      stableDelay: 1000,
      spawnWorker: ({ generation }) => {
        const child = new FakeChild(generation);
        children.push(child);
        return child;
      },
    });
  });

  afterEach(async () => {
    await service.close();
    await worker.close();
    // Remove the links themselves before traversing the owned fixture tree.
    // Electron's Windows fs.rm cannot resolve self-parent junctions or loops.
    for (const link of [...links].reverse()) {
      try {
        fs.unlinkSync(link);
      } catch (error) {
        if (error.code !== "ENOENT") throw error;
      }
    }
    fs.rmSync(directory, { recursive: true, force: true });
  });

  function changes(id) {
    return events
      .filter((event) => event.id === id && event.type === "changes")
      .flatMap((event) => event.payload);
  }

  function subscribe(id, kind, targetPath, recursive = false) {
    return worker.subscribe({ id, kind, path: targetPath, recursive });
  }

  it("preserves UNC roots and does not match sibling prefixes or case variants", () => {
    assert.deepEqual(ancestors("\\\\server\\share\\folder", path.win32), [
      "\\\\server\\share\\",
      "\\\\server\\share\\folder",
    ]);
    assert.equal(containsPath("C:\\foo", "C:\\foo-other\\file", true, path.win32), false);
    assert.equal(containsPath("C:\\foo", "C:\\Foo\\file", true, path.win32), false);
    assert.equal(containsPath("C:\\foo", "C:\\foo\\file", false, path.win32), true);
    assert.equal(containsPath("C:\\foo", "C:\\foo\\sub\\file", false, path.win32), false);
  });

  it("preserves membership transitions in the coalescer shared by all three queues", () => {
    for (const [first, second, expected] of [
      ["created", "updated", "created"],
      ["created", "deleted", null],
      ["deleted", "created", "updated"],
      ["updated", "deleted", "deleted"],
    ]) {
      const queue = new Map();
      let count = mergeChange(queue, { action: first, path: directory });
      count += mergeChange(queue, { action: second, path: directory });
      assert.equal(queue.get(directory)?.action || null, expected);
      assert.equal(count, queue.size);
    }
  });

  for (const platform of ["win32", "linux", "darwin"]) {
    it(`keeps late temporary names out of an older directory batch on ${platform}`, async (t) => {
      worker.platform = platform;
      await subscribe(1, "directory", directory, true);
      t.mock.method(worker, "schedule", () => {});
      const logical = worker.subscriptions.get(1);
      const earlier = path.join(directory, "earlier");
      const staging = path.join(directory, "staging");
      const lasting = path.join(directory, "lasting");
      const oldName = path.join(directory, "old-name");
      worker.queueDirectoryChange(logical, { action: "updated", path: earlier }, "updated", 0);
      engine.emit({ action: "deleted", path: oldName });
      for (const entry of [staging, lasting]) {
        fs.writeFileSync(entry, "before");
        engine.emit({ action: "created", path: entry });
        engine.emit({ action: "updated", path: entry });
      }

      // Flush the older work while a save is between writing its temporary
      // file and renaming it. Use explicit cutoffs, independent of CPU speed.
      const firstAppearance = logical.events.get(lasting).queuedAt;
      await worker.update(logical, 0);
      assert.deepEqual(changes(1), [{ action: "updated", path: earlier }]);
      assert.equal(logical.nextSettleAt, firstAppearance + worker.settleDelay);
      fs.unlinkSync(staging);
      engine.emit({ action: "deleted", path: staging });
      for (let i = 0; i < 50; i++) engine.emit({ action: "updated", path: lasting });
      await worker.update(logical, logical.events.get(oldName).queuedAt - 1);
      assert.deepEqual(changes(1), [{ action: "updated", path: earlier }]);
      assert.equal(logical.nextSettleAt, firstAppearance + worker.settleDelay);
      await worker.update(logical, firstAppearance);
      assert.deepEqual(changes(1), [
        { action: "updated", path: earlier },
        { action: "deleted", path: oldName },
        { action: "created", path: lasting },
      ]);
      assert.equal(logical.events.size, 0);
    });
  }

  describe("Linux file exchanges", () => {
    let first;
    let second;

    beforeEach(() => {
      worker.platform = "linux";
      first = path.join(directory, "first");
      second = path.join(directory, "second");
      fs.writeFileSync(first, "old first");
    });

    function exchange() {
      // Reproduce the final on-disk state portably, then deliver the four
      // inotify records from RENAME_EXCHANGE through the fake source.
      const staging = path.join(directory, "staging");
      fs.renameSync(first, staging);
      fs.renameSync(second, first);
      fs.renameSync(staging, second);
      return [
        { action: "deleted", path: first },
        { action: "created", path: second },
        { action: "deleted", path: second },
        { action: "created", path: first },
      ];
    }

    for (const split of [false, true]) {
      for (const watchFile of [false, true]) {
        it(`reports both exchanged paths (split callbacks: ${split}, fixed file: ${watchFile})`, async () => {
          fs.writeFileSync(second, "old second");
          await subscribe(1, "directory", directory, true);
          if (watchFile) await subscribe(2, "file", second);
          const exchangeEvents = exchange();
          if (split) {
            for (const event of exchangeEvents) engine.emit(event);
          } else {
            const source = engine.created.find((candidate) => candidate.directory === directory);
            source.callback({ type: "changes", events: exchangeEvents });
          }

          await until(
            () => changes(1).length >= 2 && (!watchFile || changes(2).length),
            "both exchange paths and any fixed-file notification",
          );
          assert.deepEqual(
            changes(1).toSorted((a, b) => a.path.localeCompare(b.path)),
            [
              { action: "updated", path: first },
              { action: "updated", path: second },
            ].toSorted((a, b) => a.path.localeCompare(b.path)),
          );
          if (watchFile) assert.deepEqual(changes(2), [{ action: "updated", path: second }]);
        });
      }
    }

    it("keeps the creation of a new exchange partner that remains in the directory", async () => {
      await subscribe(1, "directory", directory, true);
      fs.writeFileSync(second, "new second");
      engine.emit({ action: "created", path: second });
      for (const event of exchange()) engine.emit(event);

      // The initial creation can settle before the other path's first hint.
      await until(() => changes(1).length >= 2, "creation and update across the exchange");
      assert.deepEqual(
        changes(1).toSorted((a, b) => a.path.localeCompare(b.path)),
        [
          { action: "updated", path: first },
          { action: "created", path: second },
        ].toSorted((a, b) => a.path.localeCompare(b.path)),
      );
    });

    it("delivers the newer exchange update after the creation settles separately", async (t) => {
      await subscribe(1, "directory", directory, true);
      t.mock.method(worker, "schedule", () => {});
      const logical = worker.subscriptions.get(1);
      fs.writeFileSync(second, "new second");
      worker.queueDirectoryChange(logical, { action: "created", path: second }, "created", 0);
      for (const event of exchange()) worker.queueDirectoryChange(logical, event, event.action, 1);

      await worker.update(logical, 0);
      assert.deepEqual(changes(1), [{ action: "created", path: second }]);
      await worker.update(logical, 1);
      assert.deepEqual(changes(1), [
        { action: "created", path: second },
        { action: "updated", path: first },
      ]);
      assert.equal(logical.events.size, 0);
    });

    it("suppresses a temporary file created, written and removed before delivery", async () => {
      await subscribe(1, "directory", directory, true);
      fs.writeFileSync(second, "temporary");
      engine.emit({ action: "created", path: second });
      fs.appendFileSync(second, " content");
      engine.emit({ action: "updated", path: second, contentChanged: true });
      fs.unlinkSync(second);
      engine.emit({ action: "deleted", path: second });
      fs.appendFileSync(first, " still present");
      engine.emit({ action: "updated", path: first, contentChanged: true });

      await until(() => changes(1).length);
      assert.deepEqual(changes(1), [{ action: "updated", path: first }]);
    });

    it("reports creation when a transient path is created again before delivery", async () => {
      await subscribe(1, "directory", directory, true);
      fs.writeFileSync(second, "temporary");
      engine.emit({ action: "created", path: second });
      fs.unlinkSync(second);
      engine.emit({ action: "deleted", path: second });
      fs.writeFileSync(second, "lasting");
      engine.emit({ action: "created", path: second });

      await until(() => changes(1).length);
      assert.deepEqual(changes(1), [{ action: "created", path: second }]);
    });

    it("reports deletion when a previously existing exchange partner is then removed", async () => {
      fs.writeFileSync(second, "old second");
      await subscribe(1, "directory", directory, true);
      for (const event of exchange()) engine.emit(event);
      fs.unlinkSync(second);
      engine.emit({ action: "deleted", path: second });

      await until(() => changes(1).length >= 2, "update and deletion across the exchange");
      assert.deepEqual(
        changes(1).toSorted((a, b) => a.path.localeCompare(b.path)),
        [
          { action: "updated", path: first },
          { action: "deleted", path: second },
        ].toSorted((a, b) => a.path.localeCompare(b.path)),
      );
    });

    it("keeps a newer creation when a directory presence read is already in flight", async (t) => {
      await subscribe(1, "directory", directory, true);
      t.mock.method(worker, "schedule", () => {});
      const started = deferred();
      const finish = deferred();
      const filesystem = worker.fs;
      worker.fs = {
        ...filesystem,
        async lstat(filePath, options) {
          const stat = await filesystem.lstat(filePath, options);
          if (filePath === second) {
            started.resolve();
            await finish.promise;
          }
          return stat;
        },
      };
      fs.writeFileSync(second, "temporary");
      engine.emit({ action: "created", path: second });
      fs.unlinkSync(second);
      engine.emit({ action: "deleted", path: second });
      // The path is present again while the new creation is still pending
      // in the native queue. The earlier probe must not replace that event.
      fs.writeFileSync(second, "lasting");
      const logical = worker.subscriptions.get(1);
      const update = worker.update(logical);
      try {
        await started.promise;
        engine.emit({ action: "created", path: second });
      } finally {
        finish.resolve();
        await update;
      }

      await worker.update(logical);
      assert.deepEqual(changes(1), [{ action: "created", path: second }]);
    });
  });

  it("retains a recursive create event while the new file is repeatedly rewritten", async () => {
    await subscribe(1, "directory", directory, true);
    const target = path.join(directory, "rapid-file");
    engine.emit({ action: "created", path: target });
    for (let i = 0; i < 20; i++) engine.emit({ action: "updated", path: target });
    await until(() => changes(1).length);
    assert.deepEqual(changes(1), [{ action: "created", path: target }]);
  });

  it("uses a restored fixed-file baseline for a retained FSEvents creation hint", async () => {
    worker.platform = "darwin";
    const root = path.join(directory, "repository");
    const metadata = path.join(root, ".git");
    const head = path.join(metadata, "HEAD");
    fs.mkdirSync(metadata, { recursive: true });
    fs.writeFileSync(head, "ref: refs/heads/main\n");
    await subscribe(1, "file", head);
    await subscribe(2, "directory", root, true);
    const source = [...engine.sources].find((candidate) => candidate.directory === root);
    fs.renameSync(root, path.join(directory, "moved"));
    source.callback({ type: "invalidate", reason: "root-changed" });
    await until(() => changes(1).some(({ action }) => action === "deleted"));
    await until(() => changes(2).some(({ action }) => action === "deleted"));
    events.length = 0;

    fs.mkdirSync(metadata, { recursive: true });
    fs.writeFileSync(head, "ref: refs/heads/main\n");
    engine.emit({ action: "created", path: root });
    await until(() => changes(1).some(({ action }) => action === "created"));
    await until(() => changes(2).some(({ action }) => action === "created"));
    events.length = 0;

    // FSEvents retains ItemCreated from the copy preceding the new stream.
    // The fixed file was already confirmed present before this later write.
    fs.writeFileSync(head, "ref: refs/heads/recreated\n");
    engine.emit({ action: "created", path: head, contentChanged: true });
    await until(() => changes(1).length && changes(2).length);
    assert.deepEqual(changes(1), [{ action: "updated", path: head }]);
    assert.deepEqual(changes(2), [{ action: "updated", path: head }]);
  });

  for (const fileFirst of [true, false]) {
    it(`normalizes known-file creation hints without losing content hints (file first: ${fileFirst})`, async () => {
      worker.platform = "darwin";
      const target = path.join(directory, "HEAD");
      fs.writeFileSync(target, "unchanged metadata");
      if (fileFirst) {
        await subscribe(1, "file", target);
        await subscribe(2, "directory", directory, true);
      } else {
        await subscribe(2, "directory", directory, true);
        await subscribe(1, "file", target);
      }
      // An authoritative native content hint must survive action correction,
      // even when the stat fingerprint stays identical.
      engine.emit({ action: "created", path: target, contentChanged: true });
      await until(() => changes(1).length && changes(2).length);
      assert.deepEqual(changes(1), [{ action: "updated", path: target }]);
      assert.deepEqual(changes(2), [{ action: "updated", path: target }]);
    });
  }

  it("keeps an absent fixed-file creation and an unobserved tree entry as creations", async () => {
    worker.platform = "darwin";
    const target = path.join(directory, "HEAD");
    const unknown = path.join(directory, "unknown");
    await subscribe(1, "file", target);
    await subscribe(2, "directory", directory, true);
    fs.writeFileSync(target, "created");
    fs.writeFileSync(unknown, "created");
    engine.emit({ action: "created", path: target });
    engine.emit({ action: "created", path: unknown });
    await until(() => changes(1).length && changes(2).length === 2);
    assert.deepEqual(changes(1), [{ action: "created", path: target }]);
    assert.deepEqual(changes(2), [
      { action: "created", path: target },
      { action: "created", path: unknown },
    ]);
  });

  it("retains delete/create transitions for a known file within one native batch", async () => {
    worker.platform = "darwin";
    const target = path.join(directory, "HEAD");
    fs.writeFileSync(target, "previous");
    await subscribe(1, "file", target);
    await subscribe(2, "directory", directory, true);
    fs.unlinkSync(target);
    fs.writeFileSync(target, "replacement");
    const source = [...engine.sources].find((candidate) => candidate.recursive);
    source.callback({
      type: "changes",
      events: [
        { action: "deleted", path: target },
        { action: "created", path: target, contentChanged: true },
      ],
    });
    await until(() => changes(1).length && changes(2).length);
    assert.deepEqual(changes(1), [{ action: "updated", path: target }]);
    assert.deepEqual(changes(2), [{ action: "updated", path: target }]);
  });

  it("keeps deletion evidence when creation arrives before the file stat reconciles", async () => {
    worker.platform = "darwin";
    const target = path.join(directory, "HEAD");
    fs.writeFileSync(target, "previous");
    await subscribe(1, "file", target);
    await subscribe(2, "directory", directory, true);
    fs.unlinkSync(target);
    engine.emit({ action: "deleted", path: target });
    fs.writeFileSync(target, "replacement");
    engine.emit({ action: "created", path: target, contentChanged: true });
    await until(() => changes(1).length && changes(2).length);
    assert.deepEqual(changes(1), [{ action: "updated", path: target }]);
    assert.deepEqual(changes(2), [{ action: "updated", path: target }]);
  });

  it("does not overwrite a newer deletion hint with a stale file stat", async (t) => {
    worker.platform = "darwin";
    const target = path.join(directory, "HEAD");
    fs.writeFileSync(target, "previous");
    await subscribe(1, "file", target);
    await subscribe(2, "directory", directory, true);
    t.mock.method(worker, "schedule", () => {});
    const entered = deferred();
    const finish = deferred();
    const filesystem = worker.fs;
    let held = false;
    worker.fs = {
      ...filesystem,
      async stat(filePath, options) {
        const stat = await filesystem.stat(filePath, options);
        if (filePath === target && !held) {
          held = true;
          entered.resolve();
          await finish.promise;
        }
        return stat;
      },
    };
    const logical = worker.subscriptions.get(1);
    const reconcile = worker.reconcileFile(logical);
    await entered.promise;
    fs.unlinkSync(target);
    engine.emit({ action: "deleted", path: target });
    finish.resolve();
    await reconcile;
    assert.equal(logical.nativePresence, false);

    fs.writeFileSync(target, "replacement");
    engine.emit({ action: "created", path: target, contentChanged: true });
    worker.fs = filesystem;
    await worker.update(logical);
    await worker.update(worker.subscriptions.get(2));
    assert.deepEqual(changes(1), [{ action: "updated", path: target }]);
    assert.deepEqual(changes(2), [{ action: "updated", path: target }]);
  });

  for (const fileFirst of [true, false]) {
    it(`retains descendant creation after an ancestor deletion while file reconciliation is delayed (file first: ${fileFirst})`, async (t) => {
      worker.platform = "darwin";
      const metadata = path.join(directory, ".git");
      const head = path.join(metadata, "HEAD");
      fs.mkdirSync(metadata);
      fs.writeFileSync(head, "previous");
      if (fileFirst) {
        await subscribe(1, "file", head);
        await subscribe(2, "directory", directory, true);
      } else {
        await subscribe(2, "directory", directory, true);
        await subscribe(1, "file", head);
      }
      t.mock.method(worker, "schedule", () => {});
      fs.rmSync(metadata, { recursive: true });
      engine.emit({ action: "deleted", path: metadata });
      // The directory acknowledges a real absence before the fixed file's
      // delayed stat has had an opportunity to replace its old fingerprint.
      await worker.update(worker.subscriptions.get(2));
      assert.deepEqual(changes(2), [{ action: "deleted", path: metadata }]);
      assert.equal(worker.subscriptions.get(1).nativePresence, false);
      events.length = 0;

      fs.mkdirSync(metadata);
      fs.writeFileSync(head, "replacement");
      engine.emit({ action: "created", path: metadata });
      engine.emit({ action: "created", path: head, contentChanged: true });
      await worker.update(worker.subscriptions.get(2));
      assert.deepEqual(changes(2), [
        { action: "created", path: metadata },
        { action: "created", path: head },
      ]);
      await worker.update(worker.subscriptions.get(1));
    });

    it(`retains descendant creation after delete/create of an ancestor in one batch (file first: ${fileFirst})`, async (t) => {
      worker.platform = "darwin";
      const metadata = path.join(directory, ".git");
      const head = path.join(metadata, "HEAD");
      fs.mkdirSync(metadata);
      fs.writeFileSync(head, "previous");
      if (fileFirst) {
        await subscribe(1, "file", head);
        await subscribe(2, "directory", directory, true);
      } else {
        await subscribe(2, "directory", directory, true);
        await subscribe(1, "file", head);
      }
      t.mock.method(worker, "schedule", () => {});
      fs.rmSync(metadata, { recursive: true });
      fs.mkdirSync(metadata);
      fs.writeFileSync(head, "replacement");
      const source = [...engine.sources].find((candidate) => candidate.recursive);
      source.callback({
        type: "changes",
        events: [
          { action: "deleted", path: metadata },
          { action: "created", path: metadata },
          { action: "created", path: head, contentChanged: true },
        ],
      });
      await worker.update(worker.subscriptions.get(2));
      assert.deepEqual(changes(2), [
        { action: "updated", path: metadata },
        { action: "created", path: head },
      ]);
      await worker.update(worker.subscriptions.get(1));
    });
  }

  it("does not restore descendant presence from a stat begun before its ancestor was deleted", async (t) => {
    worker.platform = "darwin";
    const metadata = path.join(directory, ".git");
    const head = path.join(metadata, "HEAD");
    fs.mkdirSync(metadata);
    fs.writeFileSync(head, "previous");
    await subscribe(1, "file", head);
    await subscribe(2, "directory", directory, true);
    t.mock.method(worker, "schedule", () => {});
    const entered = deferred();
    const finish = deferred();
    const filesystem = worker.fs;
    let held = false;
    worker.fs = {
      ...filesystem,
      async stat(filePath, options) {
        const stat = await filesystem.stat(filePath, options);
        if (filePath === head && !held) {
          held = true;
          entered.resolve();
          await finish.promise;
        }
        return stat;
      },
    };
    const logical = worker.subscriptions.get(1);
    const reconcile = worker.reconcileFile(logical);
    await entered.promise;
    fs.rmSync(metadata, { recursive: true });
    engine.emit({ action: "deleted", path: metadata });
    finish.resolve();
    await reconcile;
    assert.equal(logical.nativePresence, false);
    assert.equal(logical.presenceVersion, 1);
    worker.fs = filesystem;
    await worker.update(worker.subscriptions.get(2));
    events.length = 0;

    fs.mkdirSync(metadata);
    fs.writeFileSync(head, "replacement");
    engine.emit({ action: "created", path: metadata });
    engine.emit({ action: "created", path: head, contentChanged: true });
    await worker.update(worker.subscriptions.get(2));
    assert.deepEqual(changes(2), [
      { action: "created", path: metadata },
      { action: "created", path: head },
    ]);
    await worker.update(logical);
  });

  it("invalidates a pending canonical target when its ancestor is deleted during rebind", async (t) => {
    worker.platform = "darwin";
    const first = path.join(directory, "first");
    const second = path.join(directory, "second");
    const alias = path.join(directory, "alias");
    for (const target of [first, second]) {
      fs.mkdirSync(target);
      fs.writeFileSync(path.join(target, "HEAD"), "present");
    }
    fs.symlinkSync(first, alias, process.platform === "win32" ? "junction" : "dir");
    links.add(alias);
    await subscribe(1, "file", path.join(alias, "HEAD"));
    await subscribe(2, "directory", directory, true);
    t.mock.method(worker, "schedule", () => {});
    const entered = deferred();
    const finish = deferred();
    const acquire = worker.acquire.bind(worker);
    let held = false;
    t.mock.method(worker, "acquire", async (logical, descriptor) => {
      const source = await acquire(logical, descriptor);
      if (
        logical.id === 1 &&
        logical.acquiring?.plan?.canonicalTarget === path.join(second, "HEAD") &&
        !held
      ) {
        held = true;
        entered.resolve();
        await finish.promise;
      }
      return source;
    });
    fs.unlinkSync(alias);
    fs.symlinkSync(second, alias, process.platform === "win32" ? "junction" : "dir");
    const logical = worker.subscriptions.get(1);
    const rebind = worker.rebind(logical);
    await entered.promise;
    fs.rmSync(second, { recursive: true });
    engine.emit({ action: "deleted", path: second });
    assert.equal(logical.nativePresence, false);
    assert.equal(logical.presenceVersion, 1);
    finish.resolve();
    await rebind;
    assert.equal(logical.plan.canonicalTarget, path.join(second, "HEAD"));
    assert.equal(logical.plan.stat, null);
  });

  it("invalidates when a single native batch exactly overflows the subscription queue", async () => {
    await subscribe(1, "directory", directory, true);
    const source = [...engine.sources].find(
      (candidate) => candidate.directory === directory && candidate.recursive,
    );
    source.callback({
      type: "changes",
      events: Array.from({ length: MAX_QUEUED_EVENTS + 1 }, (_, index) => ({
        action: "created",
        path: path.join(directory, `overflow-${index}`),
      })),
    });
    await until(() => events.some((event) => event.id === 1 && event.type === "invalidate"));
    assert.equal(
      events.find((event) => event.id === 1 && event.type === "invalidate").payload.reason,
      "subscription-queue-overflow",
    );
    assert.deepEqual(changes(1), []);
  });

  it("retains membership changes while a renderer's previous event is awaiting acknowledgement", async () => {
    const delivered = [];
    await service.dispatch(
      "paused",
      { type: "subscribe", id: 1, kind: "directory", path: directory, recursive: true },
      (event) => delivered.push(event),
    );
    const id = service.owners.get("paused").subscriptions.get(1).id;
    const emit = (action, name) =>
      children[0].message({
        type: "event",
        id,
        eventType: "changes",
        payload: [{ action, path: path.join(directory, name) }],
      });
    emit("created", "blocker");
    emit("created", "new-file");
    emit("updated", "new-file");
    emit("created", "temporary");
    emit("deleted", "temporary");
    emit("deleted", "replacement");
    emit("created", "replacement");
    emit("updated", "removed");
    emit("deleted", "removed");
    await service.dispatch("paused", { type: "ack", sequence: delivered[0].sequence });
    assert.deepEqual(delivered[1].payload, [
      { action: "created", path: path.join(directory, "new-file") },
      { action: "updated", path: path.join(directory, "replacement") },
      { action: "deleted", path: path.join(directory, "removed") },
    ]);
    assert.equal(service.owners.get("paused").queuedEvents, 0);
    await service.closeOwner("paused");
  });

  it("does not invalidate away a creation that races a missing-anchor handoff", async () => {
    const delivered = [];
    service.spawnWorker = ({ generation }) => {
      const child = new FakeChild(generation);
      child.runtime.platform = "darwin";
      children.push(child);
      return child;
    };
    const parent = path.join(directory, "missing-parent");
    const target = path.join(parent, "file");
    await service.dispatch(
      "handoff",
      { type: "subscribe", id: 1, kind: "file", path: target, recursive: false },
      (event) => delivered.push(event),
    );
    const child = children[0];
    const oldGuard = [...child.engine.sources].find((source) => source.directory === directory);
    child.engine.holdClose = true;
    fs.mkdirSync(parent);
    child.engine.emit({ action: "created", path: parent });
    await until(() =>
      child.engine.created.some((source) => source.directory === parent && source.guard),
    );
    await until(() => !child.engine.sources.has(oldGuard));
    // The topology was verified with a missing file. It appears while the old
    // guard is still closing, before the subsequent file stat and delivery.
    fs.writeFileSync(target, "created during handoff");
    child.engine.emit({ action: "created", path: target });
    child.engine.holdClose = false;
    oldGuard.release();
    await until(() => child.runtime.subscriptions.get(1).plan.stat !== null);
    await until(() => delivered.length > 0);
    await new Promise((resolve) => setTimeout(resolve, 30));
    for (let index = 0; index < delivered.length; index++) {
      await service.dispatch("handoff", { type: "ack", sequence: delivered[index].sequence });
    }
    assert.ok(
      delivered
        .filter((event) => event.type === "changes")
        .flatMap((event) => event.payload)
        .some((item) => isDeepStrictEqual(item, { action: "created", path: target })),
    );
    await service.closeOwner("handoff");
  });

  it("publishes a raced deletion only after its recreation guard is armed", async () => {
    const delivered = [];
    service.spawnWorker = ({ generation }) => {
      const child = new FakeChild(generation);
      child.runtime.platform = "darwin";
      children.push(child);
      return child;
    };
    const target = path.join(directory, "file");
    fs.writeFileSync(target, "original");
    await service.dispatch(
      "deletion-handoff",
      { type: "subscribe", id: 1, kind: "file", path: target, recursive: false },
      (event) => delivered.push(event),
    );
    const child = children[0];
    const oldSource = [...child.engine.sources].find((source) => source.directory === directory);
    child.engine.holdClose = true;
    oldSource.callback({ type: "invalidate", reason: "source-lost" });
    await until(
      () => child.engine.created.filter((source) => source.directory === directory).length === 2,
    );
    await until(() => !child.engine.sources.has(oldSource));
    // The replacement source verified the file as present. Delete it while
    // the obsolete source's close acknowledgement is still outstanding.
    fs.unlinkSync(target);
    child.engine.emit({ action: "deleted", path: target });
    child.engine.holdClose = false;
    oldSource.release();
    await until(() => child.runtime.subscriptions.get(1).plan.stat === null);
    await until(() => delivered.length > 0);
    await new Promise((resolve) => setTimeout(resolve, 30));
    let acknowledged = 0;
    const acknowledge = async () => {
      while (acknowledged < delivered.length) {
        await service.dispatch("deletion-handoff", {
          type: "ack",
          sequence: delivered[acknowledged++].sequence,
        });
      }
    };
    await acknowledge();
    const changes = () =>
      delivered.filter((event) => event.type === "changes").flatMap((event) => event.payload);
    assert.deepEqual(changes(), [{ action: "deleted", path: target }]);
    assert.equal(
      [...child.engine.sources].every((source) => source.guard),
      true,
    );
    fs.writeFileSync(target, "recreated");
    child.engine.emit({ action: "created", path: target });
    await until(async () => {
      await acknowledge();
      return changes().some((event) => event.action === "created");
    });
    assert.deepEqual(changes(), [
      { action: "deleted", path: target },
      { action: "created", path: target },
    ]);
    await service.closeOwner("deletion-handoff");
  });

  it("pools identical directories without subsuming a nested file under a shallow watch", async () => {
    const nested = path.join(directory, "constructor", "__proto__");
    fs.mkdirSync(nested, { recursive: true });
    const target = path.join(nested, "file.txt");
    fs.writeFileSync(target, "before");
    await Promise.all([
      subscribe(1, "directory", directory),
      subscribe(2, "file", target),
      subscribe(3, "directory", directory, true),
    ]);
    fs.writeFileSync(target, "after modification");
    engine.emit({ action: "updated", path: target });
    await until(() => changes(2).length && changes(3).length);
    assert.deepEqual(changes(1), []);
    assert.deepEqual(changes(2), [{ action: "updated", path: target }]);
    assert.equal(
      worker.diagnostics().sources.filter((source) => source.path === directory).length,
      1,
    );
    await Promise.all([1, 2, 3].map((id) => worker.unsubscribe(id)));
    assert.deepEqual(worker.diagnostics().sources, []);
    assert.equal(engine.sources.size, 0);
  });

  it("shares concurrent preliminary reads but verifies topology with fresh filesystem reads", async () => {
    let reads = 0;
    const firstComponent = ancestors(directory)[1] || directory;
    worker.fs = {
      ...fs.promises,
      async lstat(targetPath, options) {
        if (targetPath === firstComponent) reads++;
        return fs.promises.lstat(targetPath, options);
      },
    };
    const logical = { path: directory, kind: "directory", recursive: true };
    await Promise.all(Array.from({ length: 20 }, () => worker.plan(logical, true)));
    assert.equal(reads, 1);
    assert.equal(worker.planningReads.size, 0);
    await worker.plan(logical);
    assert.equal(reads, 2);
  });

  it("shares file parent sources and releases every listener after repeated arm/close", async () => {
    const first = path.join(directory, "one");
    const second = path.join(directory, "two");
    await Promise.all([subscribe(1, "file", first), subscribe(2, "file", second)]);
    assert.equal([...engine.sources].filter((source) => source.directory === directory).length, 1);
    await worker.unsubscribe(1);
    assert.ok(engine.sources.size > 0);
    await worker.unsubscribe(2);
    for (let i = 3; i < 23; i++) {
      await subscribe(i, "file", first);
      await worker.unsubscribe(i);
    }
    assert.equal(worker.subscriptions.size, 0);
    assert.equal(engine.sources.size, 0);
  });

  it("cancels a pending shared source without waiting for the other owner's ready", async () => {
    engine.holdReady = true;
    const first = subscribe(1, "file", path.join(directory, "first"));
    const second = subscribe(2, "file", path.join(directory, "second"));
    first.catch(() => {});
    second.catch(() => {});
    await until(() => [...worker.sources.values()].some((source) => source.members.size === 2));
    await worker.unsubscribe(1);
    await assert.rejects(first);
    assert.equal(engine.sources.size, 1);
    engine.holdReady = false;
    for (const source of engine.sources) source.arm();
    await second;
    await worker.unsubscribe(2);
    assert.equal(engine.sources.size, 0);
  });

  it("cancels startup without waiting for a stalled filesystem metadata read", async () => {
    const started = deferred();
    const finish = deferred();
    worker.fs = {
      ...fs.promises,
      async lstat(targetPath, options) {
        started.resolve();
        await finish.promise;
        return fs.promises.lstat(targetPath, options);
      },
    };
    const ready = subscribe(1, "directory", directory);
    await started.promise;
    const closed = worker.unsubscribe(1);
    try {
      await until(() => worker.subscriptions.size === 0, "cancelled startup");
      await closed;
      await assert.rejects(ready, { code: "ABORT_ERR" });
      assert.equal(engine.created.length, 0);
    } finally {
      finish.resolve();
      await ready.catch(() => {});
      await closed;
    }
    await until(() => worker.planningReads.size === 0);
    assert.deepEqual(events, []);
    assert.equal(engine.created.length, 0);
  });

  it("releases an active source without waiting for a stalled content stat", async () => {
    const target = path.join(directory, "stalled-stat");
    fs.writeFileSync(target, "contents");
    await subscribe(1, "file", target);
    const started = deferred();
    const finish = deferred();
    const stat = worker.stat.bind(worker);
    worker.stat = async (filePath, filesystem) => {
      const value = await stat(filePath, filesystem);
      if (filePath === target) {
        started.resolve();
        await finish.promise;
      }
      return value;
    };
    engine.emit({ action: "updated", path: target, contentChanged: true });
    await started.promise;
    const closed = worker.unsubscribe(1);
    try {
      await until(() => worker.subscriptions.size === 0, "cancelled reconciliation");
      await closed;
      assert.equal(engine.sources.size, 0);
      assert.deepEqual(events, []);
    } finally {
      finish.resolve();
      await closed;
    }
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(events, []);
  });

  it("does not lend a closing source to a new owner while the old owner's work drains", async () => {
    const first = path.join(directory, "old-file");
    const second = path.join(directory, "new-file");
    fs.writeFileSync(first, "old contents");
    fs.writeFileSync(second, "new contents");
    await subscribe(1, "file", first);
    const originalSources = new Set(engine.sources);
    const drain = deferred();
    worker.subscriptions.get(1).processing = drain.promise;
    const closing = worker.unsubscribe(1);
    try {
      await subscribe(2, "file", second);
      assert.ok(engine.sources.size > 0);
      assert.equal(
        [...engine.sources].every((source) => !originalSources.has(source)),
        true,
      );
      fs.writeFileSync(second, "change before old work finishes");
      engine.emit({ action: "updated", path: second, contentChanged: true });
      await until(() => changes(2).length === 1, "new source delivering while old work drains");
    } finally {
      drain.resolve();
      await closing;
    }
    fs.writeFileSync(second, "change after old work finishes");
    engine.emit({ action: "updated", path: second, contentChanged: true });
    await until(() => changes(2).length === 2, "new source surviving old source cleanup");
    assert.equal(
      changes(2).every((event) => event.path === second && event.action === "updated"),
      true,
    );
  });

  it("observes a missing directory chain as a file and notices its eventual creation", async () => {
    const parent = path.join(directory, "missing", "child");
    const target = path.join(parent, "file");
    await subscribe(1, "file", target);
    fs.mkdirSync(parent, { recursive: true });
    fs.writeFileSync(target, "created");
    engine.emit({ action: "created", path: path.join(directory, "missing") });
    await until(() => changes(1).some((event) => event.action === "created"));
    assert.equal(changes(1)[0].path, target);
    fs.writeFileSync(target, "new contents");
    engine.emit({ action: "updated", path: target });
    await until(() => changes(1).some((event) => event.action === "updated"));
  });

  for (const platform of ["linux", "darwin"]) {
    it(`keeps directory watches fixed across ancestor rename and recreation with ${platform} signals`, async () => {
      worker.platform = platform;
      const parent = path.join(directory, "parent");
      const target = path.join(parent, "target");
      fs.mkdirSync(target, { recursive: true });
      await subscribe(1, "directory", target, true);
      fs.renameSync(parent, path.join(directory, "moved"));
      if (platform === "darwin") {
        const rootSource = [...engine.sources].find((source) => source.directory === target);
        rootSource.callback({ type: "invalidate", reason: "root-changed" });
      } else {
        engine.emit({ action: "deleted", path: parent });
      }
      await until(() => changes(1).some((event) => event.action === "deleted"));
      fs.mkdirSync(target, { recursive: true });
      engine.emit({ action: "created", path: parent });
      await until(() => changes(1).some((event) => event.action === "created"));
      const file = path.join(target, "new.txt");
      fs.writeFileSync(file, "new");
      engine.emit({ action: "created", path: file });
      await until(() => changes(1).some((event) => event.path === file));
      assert.equal(
        changes(1).every((event) => containsPath(target, event.path)),
        true,
      );
    });
  }

  it("coalesces atomic saves, ignores access time and reports external rename as deletion", async () => {
    const target = path.join(directory, "document");
    fs.writeFileSync(target, "original");
    const oldStat = fs.statSync(target);
    fs.utimesSync(target, oldStat.atime, new Date(1600000000000));
    await subscribe(1, "file", target);
    fs.utimesSync(target, new Date(), new Date(1600000000000));
    engine.emit({ action: "updated", path: target });
    await new Promise((resolve) => setTimeout(resolve, 30));
    assert.deepEqual(changes(1), []);
    const temporary = path.join(directory, "temporary");
    fs.writeFileSync(temporary, "replacement");
    fs.renameSync(temporary, target);
    engine.emit({ action: "deleted", path: target });
    engine.emit({ action: "created", path: target });
    await until(() => changes(1).length);
    assert.deepEqual(changes(1), [{ action: "updated", path: target }]);
    fs.renameSync(target, temporary);
    engine.emit({ action: "deleted", path: target });
    await until(() => changes(1).length === 2);
    assert.deepEqual(changes(1)[1], { action: "deleted", path: target });
  });

  it("arms replacement sources before closing invalidated sources and invalidates before changes", async () => {
    await subscribe(1, "directory", directory, true);
    const source = [...engine.sources].find(
      (item) => item.directory === directory && item.recursive,
    );
    engine.holdReady = true;
    source.callback({ type: "invalidate", reason: "overflow" });
    await until(
      () =>
        [...engine.sources].filter((item) => item.directory === directory && item.recursive)
          .length === 2,
    );
    assert.equal(engine.sources.has(source), true);
    engine.holdReady = false;
    for (const item of engine.sources) item.arm();
    await until(() => events.some((event) => event.type === "invalidate"));
    assert.equal(engine.sources.has(source), false);
    engine.emit({ action: "created", path: path.join(directory, "after") });
    await until(() => changes(1).length);
    assert.deepEqual(
      events.map((event) => event.type),
      ["invalidate", "changes"],
    );
  });

  it("rejects the wrong target kind and cleans partial startup sources", async () => {
    const target = path.join(directory, "file");
    fs.writeFileSync(target, "file");
    await assert.rejects(subscribe(1, "directory", target), { code: "ENOTDIR" });
    await assert.rejects(subscribe(2, "file", directory), { code: "EISDIR" });
    assert.equal(engine.sources.size, 0);
    assert.equal(worker.subscriptions.size, 0);
  });

  it("preserves explicit native content changes when size and mtime remain equal", async () => {
    const target = path.join(directory, "same-metadata");
    fs.writeFileSync(target, "before");
    fs.utimesSync(target, new Date(1600000000000), new Date(1600000000000));
    await subscribe(1, "file", target);
    fs.writeFileSync(target, "after!");
    fs.utimesSync(target, new Date(1600000000000), new Date(1600000000000));
    engine.emit({ action: "updated", path: target, contentChanged: true });
    await until(() => changes(1).length);
    assert.deepEqual(changes(1), [{ action: "updated", path: target }]);
  });

  it("assigns a new recovery generation to each overflow within one process", async () => {
    const client = service.createClient("overflow");
    const handle = client.watchDirectory(directory, { recursive: true });
    const invalidations = [];
    handle.onDidInvalidate((event) => invalidations.push(event));
    await handle.ready;
    const invalidate = () =>
      [...children[0].engine.sources]
        .find((source) => source.directory === directory && source.recursive)
        .callback({ type: "invalidate", reason: "overflow" });
    invalidate();
    await until(() => invalidations.length === 1);
    invalidate();
    await until(() => invalidations.length === 2);
    assert.ok(invalidations[1].generation > invalidations[0].generation);
    assert.equal(children.length, 1);
    await client.close();
  });

  it("isolates clients and re-arms all surviving subscriptions after two fast worker crashes", async () => {
    const first = service.createClient("first-window");
    const second = service.createClient("second-window");
    const a = first.watchFile(path.join(directory, "a"));
    const b = second.watchFile(path.join(directory, "b"));
    const invalidations = [];
    const received = [];
    b.onDidInvalidate((event) => invalidations.push(event));
    b.onDidChange((batch) => received.push(...batch));
    await Promise.all([a.ready, b.ready]);
    children[0].kill();
    await until(() => children.length === 2);
    await until(() => service.diagnostics("second-window").subscriptions[0].active);
    children[1].kill();
    await until(() => children.length === 3);
    await until(() => invalidations.length === 2);
    assert.deepEqual(
      invalidations.map((event) => event.generation),
      [1, 2],
    );
    await first.close();
    await service.closeOwner("first-window");
    assert.equal(service.diagnostics("second-window").subscriptions.length, 1);
    fs.writeFileSync(b.path, "alive");
    children[2].engine.emit({ action: "created", path: b.path });
    await until(() => received.length);
    assert.equal(received[0].path, b.path);
    await second.close();
    assert.deepEqual(service.diagnostics().subscriptions, []);
  });

  it("suppresses callbacks synchronously on dispose, rejects pending ready, and supports reuse after disposeAll", async (t) => {
    const client = service.createClient("test-window");
    const first = client.watchFile(path.join(directory, "first"));
    first.dispose();
    first.dispose();
    await assert.rejects(first.ready, { name: "AbortError" });
    await first.closed;
    const second = client.watchDirectory(directory);
    const callback = t.mock.fn();
    second.onDidChange(callback);
    await second.ready;
    children.at(-1).engine.emit({ action: "created", path: path.join(directory, "test") });
    second.dispose();
    await client.disposeAll();
    assert.equal(callback.mock.callCount(), 0);
    assert.equal(client.isClosed, false);
    const third = client.watchFile(path.join(directory, "third"));
    await third.ready;
    await client.close();
    assert.equal(client.isClosed, true);
    assert.deepEqual((await client.diagnostics()).subscriptions, []);
    assert.equal(service.owners.size, 0);
  });

  it("rejects permanent worker startup errors instead of retrying unresolved ready forever", async () => {
    const client = service.createClient("broken-addon");
    const handle = client.watchFile(path.join(directory, "file"));
    children[0].message({
      type: "fatal",
      error: { message: "Addon unavailable", code: "MODULE_NOT_FOUND" },
    });
    await assert.rejects(handle.ready, { code: "MODULE_NOT_FOUND" });
    await handle.closed;
    await new Promise((resolve) => setTimeout(resolve, 30));
    assert.equal(children.length, 1);
    assert.deepEqual(service.diagnostics().subscriptions, []);
    await client.close();
    assert.equal(service.owners.size, 0);
  });

  it("retains desired subscriptions when a recovered worker temporarily cannot rearm them", async () => {
    service.spawnWorker = ({ generation }) => {
      const child = new FakeChild(generation);
      children.push(child);
      if (generation === 2) {
        const plan = child.runtime.plan.bind(child.runtime);
        let reject = true;
        child.runtime.plan = (...args) => {
          if (reject) {
            reject = false;
            return Promise.reject(
              Object.assign(new Error("Temporarily denied"), { code: "EACCES" }),
            );
          }
          return plan(...args);
        };
      }
      return child;
    };
    const client = service.createClient("recovery-error");
    const handle = client.watchFile(path.join(directory, "file"));
    const errors = [];
    const invalidations = [];
    handle.onDidError((error) => errors.push(error));
    handle.onDidInvalidate((event) => invalidations.push(event));
    await handle.ready;
    children[0].kill();
    await until(() => invalidations.length);
    assert.equal(
      errors.some((error) => error.code === "EACCES"),
      true,
    );
    assert.equal(service.diagnostics("recovery-error").subscriptions[0].active, true);
    await client.close();
  });

  it("bounds an unresponsive owner's queue without blocking another owner", async () => {
    const blocked = [];
    await service.dispatch(
      "blocked",
      { type: "subscribe", id: 1, kind: "directory", path: directory, recursive: true },
      (event) => blocked.push(event),
    );
    const client = service.createClient("responsive");
    const handle = client.watchDirectory(directory);
    const received = [];
    handle.onDidChange((batch) => received.push(...batch));
    await handle.ready;
    const blockedId = service.owners.get("blocked").subscriptions.get(1).id;
    children[0].message({
      type: "event",
      id: blockedId,
      eventType: "changes",
      payload: [{ action: "created", path: path.join(directory, "first") }],
    });
    children[0].message({
      type: "event",
      id: blockedId,
      eventType: "changes",
      payload: Array.from({ length: MAX_QUEUED_EVENTS + 1 }, (_, i) => ({
        action: "created",
        path: path.join(directory, String(i)),
      })),
    });
    assert.equal(service.owners.get("blocked").queuedEvents, 0);
    children[0].engine.emit({ action: "created", path: path.join(directory, "responsive") });
    await until(() => received.length);
    await service.dispatch("blocked", { type: "ack", sequence: blocked[0].sequence });
    assert.equal(blocked[1].type, "invalidate");
    assert.equal(blocked[1].payload.reason, "client-queue-overflow");
    await client.close();
    await service.closeOwner("blocked");
  });

  it("reports callback failures while still acknowledging delivery and running other callbacks", async (t) => {
    let emit;
    const requests = [];
    const errors = [];
    const client = new FileWatchClient({
      request: async (request) => requests.push(request),
      onEvent: (callback) => {
        emit = callback;
        return { dispose() {} };
      },
      reportError: (error) => errors.push(error),
    });
    const handle = client.watchFile(path.join(directory, "file"));
    await handle.ready;
    handle.onDidChange(() => {
      throw new Error("observer failed");
    });
    const callback = t.mock.fn();
    handle.onDidChange(callback);
    emit({ id: 1, type: "changes", payload: [], sequence: 7 });
    assert.equal(errors.length, 1);
    assert.notEqual(callback.mock.callCount(), 0);
    await Promise.resolve();
    assert.deepEqual(requests.at(-1), { type: "ack", sequence: 7 });
    await client.close();
  });

  it("does not replay content hints already covered by the initial file baseline", async () => {
    const target = path.join(directory, "seeded");
    fs.writeFileSync(target, "seeded content");
    const rebind = worker.rebind.bind(worker);
    worker.rebind = async (logical, initial) => {
      await rebind(logical, initial);
      if (initial) engine.emit({ action: "updated", path: target, contentChanged: true });
    };
    await subscribe(1, "file", target);
    await new Promise((resolve) => setTimeout(resolve, 40));
    assert.deepEqual(changes(1), []);
  });

  it("ignores access-time-only metadata without a native content hint", async () => {
    worker.platform = "darwin";
    const target = path.join(directory, "access-only");
    const baselineTime = new Date(1600000000000);
    fs.writeFileSync(target, "unchanged");
    fs.utimesSync(target, baselineTime, baselineTime);
    await subscribe(1, "file", target);
    const baseline = await fs.promises.stat(target, { bigint: true });
    const stat = worker.stat.bind(worker);
    worker.stat = async (filePath, filesystem) => {
      if (filePath !== target) return stat(filePath, filesystem);
      return Object.assign(Object.create(baseline), { atimeNs: baseline.atimeNs + 1n });
    };
    engine.emit({ action: "updated", path: target, contentChanged: false });
    await new Promise((resolve) => setTimeout(resolve, 40));
    assert.deepEqual(changes(1), []);
  });

  for (const platform of ["win32", "linux", "darwin"]) {
    it(`retains a same-size/mtime write with changed access time on ${platform}`, async () => {
      worker.platform = platform;
      const target = path.join(directory, "access-and-content");
      fs.writeFileSync(target, "before");
      await subscribe(1, "file", target);
      const baseline = await fs.promises.stat(target, { bigint: true });
      const stat = worker.stat.bind(worker);
      worker.stat = async (filePath, filesystem) => {
        if (filePath !== target) return stat(filePath, filesystem);
        return Object.assign(Object.create(baseline), {
          atimeNs: baseline.atimeNs + 1n,
          // The worker must trust content hints even on coarse-timestamp filesystems.
          ctimeNs: baseline.ctimeNs,
        });
      };
      engine.emit({ action: "updated", path: target, contentChanged: true });
      await until(() => changes(1).length);
      assert.deepEqual(changes(1), [{ action: "updated", path: target }]);
    });
  }

  it("preserves content hints that arrive while the initial baseline stat is pending", async () => {
    const target = path.join(directory, "initial-race");
    fs.writeFileSync(target, "before");
    const statStarted = deferred();
    const finishStat = deferred();
    let hold = true;
    worker.fs = {
      ...fs.promises,
      async stat(filePath, options) {
        const value = await fs.promises.stat(filePath, options);
        if (filePath === target && hold) {
          hold = false;
          statStarted.resolve();
          await finishStat.promise;
        }
        return value;
      },
    };
    const ready = subscribe(1, "file", target);
    await statStarted.promise;
    fs.writeFileSync(target, "after racing change");
    engine.emit({ action: "updated", path: target, contentChanged: true });
    finishStat.resolve();
    await ready;
    await until(() => changes(1).length);
    assert.deepEqual(changes(1), [{ action: "updated", path: target }]);
  });

  it("shares a pending file stat among subscribers to the same native update", async (t) => {
    const target = path.join(directory, "shared-file");
    fs.writeFileSync(target, "before");
    await Promise.all([subscribe(1, "file", target), subscribe(2, "file", target)]);
    const release = deferred();
    const filesystemStat = worker.fs.stat.bind(worker.fs);
    let reads = 0;
    t.mock.method(worker.fs, "stat", async (filePath, options) => {
      if (filePath === target) {
        reads++;
        await release.promise;
      }
      return filesystemStat(filePath, options);
    });
    try {
      fs.writeFileSync(target, "after");
      engine.emit({ action: "updated", path: target, contentChanged: true });
      await until(() => [1, 2].every((id) => worker.subscriptions.get(id).processing));
      assert.equal(reads, 1);
    } finally {
      release.resolve();
    }
    await until(() => changes(1).length && changes(2).length);
    for (const id of [1, 2]) assert.deepEqual(changes(id), [{ action: "updated", path: target }]);
  });

  it("reads a later native update while an earlier stat is still pending", async (t) => {
    const target = path.join(directory, "successive-updates");
    fs.writeFileSync(target, "before");
    await subscribe(1, "file", target);
    const captured = deferred();
    const release = deferred();
    const filesystemStat = worker.fs.stat.bind(worker.fs);
    let held = false;
    let reads = 0;
    t.mock.method(worker.fs, "stat", async (filePath, options) => {
      if (filePath !== target) return filesystemStat(filePath, options);
      reads++;
      const value = await filesystemStat(filePath, options);
      if (!held) {
        held = true;
        captured.resolve();
        await release.promise;
      }
      return value;
    });
    try {
      fs.writeFileSync(target, "first update");
      engine.emit({ action: "updated", path: target, contentChanged: true });
      await captured.promise;
      await subscribe(2, "file", target);
      const beforeNextUpdate = reads;
      fs.writeFileSync(target, "different subsequent contents");
      engine.emit({ action: "updated", path: target, contentChanged: true });
      await until(() => changes(2).length);
      assert.deepEqual(changes(1), []);
      assert.deepEqual(changes(2), [{ action: "updated", path: target }]);
      assert.equal(reads, beforeNextUpdate + 1);
    } finally {
      release.resolve();
    }
    await until(() => changes(1).length === 2);
  });

  describe("platform-aware topology", () => {
    function usePlatform(platform) {
      worker = new FileWatchWorker({
        engine,
        sendEvent: (event) => events.push(event),
        settleDelay: 5,
        retryDelay: 10,
        platform,
      });
    }

    function directoryLink(target, alias) {
      fs.symlinkSync(target, alias, process.platform === "win32" ? "junction" : "dir");
      links.add(alias);
    }

    it("uses only main sources for ordinary existing macOS files and directories", async () => {
      usePlatform("darwin");
      const file = path.join(directory, "file");
      fs.writeFileSync(file, "present");
      await subscribe(1, "directory", directory, true);
      await subscribe(2, "file", file);
      assert.deepEqual(
        [...engine.sources].map(({ directory, recursive, guard }) => ({
          directory,
          recursive,
          guard,
        })),
        [{ directory, recursive: true, guard: false }],
      );
    });

    it("uses cheap macOS guards only at the nearest missing anchor and then arms the target", async () => {
      usePlatform("darwin");
      const parent = path.join(directory, "missing", "nested");
      const target = path.join(parent, "file");
      await subscribe(1, "file", target);
      assert.deepEqual(
        [...engine.sources].map(({ directory, guard }) => ({ directory, guard })),
        [{ directory, guard: true }],
      );
      fs.mkdirSync(parent, { recursive: true });
      fs.writeFileSync(target, "created");
      engine.emit({ action: "created", path: path.join(directory, "missing") });
      await until(() => changes(1).some((event) => event.action === "created"));
      assert.deepEqual(
        [...engine.sources].map(({ directory, guard }) => ({ directory, guard })),
        [{ directory: parent, guard: false }],
      );
    });

    for (const platform of ["darwin", "linux", "win32"]) {
      it(`observes dangling symlink targets outside the alias parent on ${platform}`, async () => {
        usePlatform(platform);
        const aliases = path.join(directory, "aliases");
        const targets = path.join(directory, "targets");
        fs.mkdirSync(aliases);
        fs.mkdirSync(targets);
        const missing = path.join(targets, "missing", "child");
        const alias = path.join(aliases, "linked");
        directoryLink(missing, alias);
        const requested = path.join(alias, "file");
        await subscribe(1, "file", requested);
        if (platform === "darwin") {
          assert.deepEqual(
            [...engine.sources].map((source) => source.directory).sort(),
            [aliases, targets].sort(),
          );
          assert.equal(
            [...engine.sources].every((source) => source.guard),
            true,
          );
        }
        fs.mkdirSync(missing, { recursive: true });
        fs.writeFileSync(path.join(missing, "file"), "target created");
        engine.emit({ action: "created", path: path.join(targets, "missing") });
        await until(() => changes(1).some((event) => event.action === "created"));
        assert.equal(changes(1)[0].path, requested);
        fs.writeFileSync(path.join(missing, "file"), "updated target");
        engine.emit({ action: "updated", path: path.join(missing, "file"), contentChanged: true });
        await until(() => changes(1).some((event) => event.action === "updated"));
      });
    }

    it("guards every link in a relative chain and rebinds when an intermediate link changes", async () => {
      usePlatform("darwin");
      const firstParent = path.join(directory, "first");
      const secondParent = path.join(directory, "second");
      const target = path.join(directory, "target");
      const replacement = path.join(directory, "replacement");
      for (const item of [firstParent, secondParent, target, replacement]) fs.mkdirSync(item);
      fs.writeFileSync(path.join(target, "file"), "original");
      fs.writeFileSync(path.join(replacement, "file"), "replacement");
      const second = path.join(secondParent, "link");
      const first = path.join(firstParent, "link");
      directoryLink(target, second);
      directoryLink(second, first);
      // Junctions expose absolute targets on Windows; normalize their returned
      // representation to relative links to exercise the same resolver there.
      worker.fs = {
        ...fs.promises,
        async readlink(linkPath) {
          const value = await fs.promises.readlink(linkPath);
          return path.isAbsolute(value) ? path.relative(path.dirname(linkPath), value) : value;
        },
      };
      const requested = path.join(first, "file");
      await subscribe(1, "file", requested);
      assert.deepEqual(
        [...engine.sources]
          .filter((source) => source.guard)
          .map((source) => source.directory)
          .sort(),
        [firstParent, secondParent].sort(),
      );
      fs.unlinkSync(second);
      directoryLink(replacement, second);
      engine.emit({ action: "created", path: second });
      await until(() => changes(1).some((event) => event.action === "updated"));
      assert.equal(
        worker.subscriptions.get(1).plan.canonicalTarget,
        path.join(replacement, "file"),
      );
      assert.equal(
        changes(1).every((event) => event.path === requested),
        true,
      );
    });

    it("reuses a main shallow source for a symlink guard in that same directory", async () => {
      usePlatform("darwin");
      const file = path.join(directory, "file");
      fs.writeFileSync(file, "contents");
      const alias = path.join(directory, "self");
      directoryLink(directory, alias);
      await subscribe(1, "file", path.join(alias, "file"));
      assert.deepEqual(
        [...engine.sources].map(({ directory, guard }) => ({ directory, guard })),
        [{ directory, guard: false }],
      );
    });

    it("rejects symlink loops without leaving native sources behind", async () => {
      const first = path.join(directory, "loop-a");
      const second = path.join(directory, "loop-b");
      directoryLink(second, first);
      directoryLink(first, second);
      await assert.rejects(subscribe(1, "directory", first, true), { code: "ELOOP" });
      assert.equal(engine.sources.size, 0);
      assert.equal(worker.subscriptions.size, 0);
    });

    it("recovers promptly when a symlink loop is repaired during retry backoff", async () => {
      usePlatform("darwin");
      worker.retryDelay = 10000;
      const target = path.join(directory, "target");
      const alias = path.join(directory, "alias");
      fs.mkdirSync(target);
      fs.writeFileSync(path.join(target, "file"), "contents");
      directoryLink(target, alias);
      await subscribe(1, "file", path.join(alias, "file"));
      fs.unlinkSync(alias);
      directoryLink(alias, alias);
      engine.emit({ action: "created", path: alias });
      await until(() =>
        events.some((event) => event.type === "error" && event.payload.code === "ELOOP"),
      );
      await until(() => worker.subscriptions.get(1).timerDelay === 10000);
      fs.unlinkSync(alias);
      directoryLink(target, alias);
      engine.emit({ action: "created", path: alias });
      await until(() => events.some((event) => event.type === "invalidate"));
      assert.equal(worker.subscriptions.get(1).rebind, false);
    });

    it("resolves dot segments after traversing symbolic components in a link target", async () => {
      const target = path.join(directory, "target");
      const nested = path.join(target, "nested");
      fs.mkdirSync(nested, { recursive: true });
      fs.writeFileSync(path.join(target, "file"), "correct target");
      const hop = path.join(directory, "hop");
      const alias = path.join(directory, "alias");
      directoryLink(nested, hop);
      directoryLink(target, alias);
      worker.fs = {
        ...fs.promises,
        readlink: (linkPath) =>
          linkPath === alias
            ? Promise.resolve(["hop", "..", "file"].join(path.sep))
            : fs.promises.readlink(linkPath),
      };
      const resolved = await worker.resolveTarget(alias);
      assert.equal(resolved.path, path.join(target, "file"));
      assert.equal(resolved.stat.isFile(), true);
    });

    it("guards a non-directory path component until it is replaced with a directory", async () => {
      usePlatform("darwin");
      const blocker = path.join(directory, "blocker");
      fs.writeFileSync(blocker, "not a directory yet");
      const requested = path.join(blocker, "file");
      await subscribe(1, "file", requested);
      assert.deepEqual(
        [...engine.sources].map(({ directory, guard }) => ({ directory, guard })),
        [{ directory, guard: true }],
      );
      fs.unlinkSync(blocker);
      fs.mkdirSync(blocker);
      fs.writeFileSync(requested, "now it exists");
      engine.emit({ action: "created", path: blocker });
      await until(() => changes(1).some((event) => event.action === "created"));
      assert.equal(changes(1)[0].path, requested);
    });

    it("verifies link targets again after native arming and releases the obsolete source", async () => {
      usePlatform("darwin");
      const first = path.join(directory, "first-target");
      const second = path.join(directory, "second-target");
      fs.mkdirSync(first);
      fs.mkdirSync(second);
      fs.writeFileSync(path.join(first, "file"), "first");
      fs.writeFileSync(path.join(second, "file"), "second");
      const alias = path.join(directory, "alias");
      directoryLink(first, alias);
      engine.holdReady = true;
      const requested = path.join(alias, "file");
      const ready = subscribe(1, "file", requested);
      await until(() => engine.sources.size > 0);
      fs.unlinkSync(alias);
      directoryLink(second, alias);
      engine.holdReady = false;
      for (const source of engine.sources) source.arm();
      await ready;
      assert.equal(worker.subscriptions.get(1).plan.canonicalTarget, path.join(second, "file"));
      assert.equal(
        [...engine.sources].some((source) => source.directory === first),
        false,
      );
      fs.writeFileSync(path.join(second, "file"), "new contents");
      engine.emit({ action: "updated", path: path.join(second, "file"), contentChanged: true });
      await until(() => changes(1).length);
      assert.equal(changes(1)[0].path, requested);
    });
  });
});
