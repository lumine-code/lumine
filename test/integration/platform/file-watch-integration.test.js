const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
// These exercise the installed native addon through the real application
// service and child process. The test runner never loads the addon itself.
const fs = require("fs");
const os = require("os");
const path = require("path");
const FileWatchService = require("../../../src/platform/file-watch/service");

async function until(condition, message = "filesystem event") {
  const deadline = Date.now() + 8000;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${message}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

describe("Application file watcher integration", () => {
  let directory;
  let service;
  let client;
  let links;

  beforeEach(() => {
    directory = fs.realpathSync.native(
      fs.mkdtempSync(path.join(os.tmpdir(), "lumine-native-watch-")),
    );
    service = new FileWatchService({ retryDelays: [20, 40, 80], stableDelay: 1000 });
    client = service.createClient("integration");
    links = new Set();
  });

  afterEach(async () => {
    await client.close();
    await service.close();
    for (const link of [...links].reverse()) {
      try {
        fs.unlinkSync(link);
      } catch (error) {
        if (error.code !== "ENOENT") throw error;
      }
    }
    fs.rmSync(directory, { recursive: true, force: true });
  });

  function directoryLink(target, alias) {
    fs.symlinkSync(target, alias, process.platform === "win32" ? "junction" : "dir");
    links.add(alias);
  }

  it("reports writes and atomic saves through a fixed file handle", async () => {
    const target = path.join(directory, "document.txt");
    fs.writeFileSync(target, "original");
    const handle = client.watchFile(target);
    const events = [];
    handle.onDidChange((batch) => events.push(...batch));
    await handle.ready;
    fs.writeFileSync(target, "changed");
    await until(() => events.length);
    assert.deepEqual(events[0], { action: "updated", path: target });
    events.length = 0;
    const temporary = path.join(directory, "temporary.txt");
    fs.writeFileSync(temporary, "replacement");
    fs.renameSync(temporary, target);
    await until(() => events.length);
    assert.equal(
      events.every((event) => event.action === "updated"),
      true,
    );
    assert.equal(handle.path, target);
  });

  it("keeps a nested file independent of a shallow directory and a recursive source", async () => {
    const nested = path.join(directory, "constructor", "__proto__");
    fs.mkdirSync(nested, { recursive: true });
    const target = path.join(nested, "zażółć.txt");
    fs.writeFileSync(target, "old");
    const shallow = client.watchDirectory(directory);
    const tree = client.watchDirectory(directory, { recursive: true });
    const file = client.watchFile(target);
    const shallowEvents = [];
    const treeEvents = [];
    const fileEvents = [];
    shallow.onDidChange((batch) => shallowEvents.push(...batch));
    tree.onDidChange((batch) => treeEvents.push(...batch));
    file.onDidChange((batch) => fileEvents.push(...batch));
    await Promise.all([shallow.ready, tree.ready, file.ready]);
    fs.writeFileSync(target, "new content");
    await until(() => treeEvents.some((event) => event.path === target) && fileEvents.length);
    assert.equal(
      shallowEvents.some((event) => event.path === target),
      false,
    );
    assert.deepEqual(fileEvents[0], { action: "updated", path: target });
  });

  it("reports a same-size write with restored mtime and changed access time", async () => {
    const target = path.join(directory, "same-stamp.txt");
    const baselineTime = new Date(1600000000000);
    fs.writeFileSync(target, "before");
    fs.utimesSync(target, baselineTime, baselineTime);
    const handle = client.watchFile(target);
    const events = [];
    handle.onDidChange((batch) => events.push(...batch));
    await handle.ready;
    // Allow filesystems with coarse change-time precision to distinguish
    // the write from the baseline without changing its size or mtime.
    await new Promise((resolve) => setTimeout(resolve, 100));
    fs.writeFileSync(target, "after!");
    fs.utimesSync(target, new Date(), baselineTime);
    await until(() => events.length);
    assert.deepEqual(events[0], { action: "updated", path: target });
    assert.equal(fs.statSync(target).mtimeMs, baselineTime.getTime());
    assert.equal(fs.readFileSync(target, "utf8"), "after!");
  });

  it("retains creation while a newly created file is rewritten before each batch", async () => {
    const handle = client.watchDirectory(directory, { recursive: true });
    const events = [];
    handle.onDidChange((batch) => events.push(...batch));
    await handle.ready;
    const target = path.join(directory, "probe");
    const interval = setInterval(() => fs.writeFileSync(target, String(Date.now())), 10);
    try {
      await until(() =>
        events.some((event) => event.path === target && event.action === "created"),
      );
    } finally {
      clearInterval(interval);
    }
  });

  it("observes missing parents and keeps the original name after an external rename", async () => {
    const parent = path.join(directory, "missing", "nested");
    const target = path.join(parent, "file.txt");
    const handle = client.watchFile(target);
    const events = [];
    handle.onDidChange((batch) => events.push(...batch));
    await handle.ready;
    fs.mkdirSync(parent, { recursive: true });
    fs.writeFileSync(target, "created");
    await until(() => events.some((event) => event.action === "created"));
    fs.renameSync(target, path.join(parent, "renamed.txt"));
    await until(() => events.some((event) => event.action === "deleted"));
    assert.equal(handle.path, target);
    fs.writeFileSync(target, "recreated");
    await until(() => events.filter((event) => event.action === "created").length === 2);
    assert.equal(
      events.every((event) => event.path === target),
      true,
    );
  });

  it("rebinds a symlink root and preserves the subscriber's path spelling", async () => {
    const first = path.join(directory, "first");
    const second = path.join(directory, "second");
    const alias = path.join(directory, "alias");
    fs.mkdirSync(first);
    fs.mkdirSync(second);
    directoryLink(first, alias);
    const target = path.join(alias, "file");
    const handle = client.watchFile(target);
    const events = [];
    handle.onDidChange((batch) => events.push(...batch));
    await handle.ready;
    fs.writeFileSync(path.join(first, "file"), "first");
    await until(() => events.length);
    assert.equal(events[0].path, target);
    fs.unlinkSync(alias);
    directoryLink(second, alias);
    fs.writeFileSync(path.join(second, "file"), "second content");
    await until(() => events.some((event) => event.action === "updated"));
    assert.equal(
      events.every((event) => event.path === target),
      true,
    );
  });

  it("observes a dangling link whose target and parents are created outside the alias directory", async () => {
    const aliases = path.join(directory, "aliases");
    const targets = path.join(directory, "targets");
    fs.mkdirSync(aliases);
    fs.mkdirSync(targets);
    const target = path.join(targets, "not-yet", "nested");
    const alias = path.join(aliases, "alias");
    directoryLink(target, alias);
    const requested = path.join(alias, "file");
    const handle = client.watchFile(requested);
    const events = [];
    handle.onDidChange((batch) => events.push(...batch));
    await handle.ready;
    fs.mkdirSync(target, { recursive: true });
    fs.writeFileSync(path.join(target, "file"), "created through target");
    await until(() => events.some((event) => event.action === "created"));
    assert.equal(
      events.every((event) => event.path === requested),
      true,
    );
    fs.writeFileSync(path.join(target, "file"), "updated target contents");
    await until(() => events.some((event) => event.action === "updated"));
  });

  it("observes creation of a dangling directory target before recursive child updates", async () => {
    const aliases = path.join(directory, "aliases");
    const targets = path.join(directory, "targets");
    fs.mkdirSync(aliases);
    fs.mkdirSync(targets);
    const target = path.join(targets, "not-yet");
    const alias = path.join(aliases, "alias");
    directoryLink(target, alias);
    const handle = client.watchDirectory(alias, { recursive: true });
    const events = [];
    handle.onDidChange((batch) => events.push(...batch));
    await handle.ready;
    fs.mkdirSync(target);
    await until(() => events.some((event) => event.action === "created" && event.path === alias));
    fs.writeFileSync(path.join(target, "child"), "created child");
    await until(() => events.some((event) => event.path === path.join(alias, "child")));
  });

  it("invalidates surviving owners after repeated worker crashes and rereads changes in the gap", async () => {
    const target = path.join(directory, "file");
    fs.writeFileSync(target, "before");
    const handle = client.watchFile(target);
    const observed = [];
    handle.onDidInvalidate((event) =>
      observed.push({ ...event, text: fs.readFileSync(target, "utf8") }),
    );
    await handle.ready;
    service.worker.kill();
    fs.writeFileSync(target, "during first outage");
    await until(() => observed.length === 1);
    assert.equal(observed[0].text, "during first outage");
    service.worker.kill();
    fs.writeFileSync(target, "during second outage");
    await until(() => observed.length === 2);
    assert.equal(observed[1].text, "during second outage");
    assert.ok(observed[1].generation > observed[0].generation);
    assert.equal(service.diagnostics("integration").subscriptions[0].active, true);
  });

  it("releases a burst of handles, including cancellation before worker startup", async () => {
    const cancelled = client.watchFile(path.join(directory, "cancelled"));
    cancelled.dispose();
    await cancelled.closed;
    await assert.rejects(cancelled.ready);
    const handles = Array.from({ length: 100 }, (_, index) =>
      client.watchFile(path.join(directory, String(index))),
    );
    await Promise.all(handles.map((handle) => handle.ready));
    await client.disposeAll();
    assert.deepEqual(service.diagnostics().subscriptions, []);
    assert.equal(service.pending.size, 0);
    const diagnostics = await service.requestWorker("diagnostics");
    assert.deepEqual(diagnostics.sources, []);
    assert.equal(diagnostics.subscriptions, 0);
  });
});
