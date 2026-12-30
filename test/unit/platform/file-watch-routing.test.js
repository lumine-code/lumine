const assert = require("node:assert/strict");
const path = require("node:path");
const test = require("node:test");
const FileWatchWorker = require("../../../src/platform/file-watch/worker");

// Use the worker's real planning, source pooling, and delivery paths without
// relying on OS batching or the host's case sensitivity.
const root = path.resolve("project");
const location = (...segments) => path.join(root, ...segments);

function fixture(t) {
  const stat = async (target) => ({
    dev: 1,
    ino: target,
    isDirectory: () => !target.endsWith(".txt"),
    isSymbolicLink: () => false,
  });
  const worker = new FileWatchWorker({
    filesystem: { stat, lstat: stat, realpath: async (target) => target },
    engine: {
      watchDirectory() {
        return { ready: Promise.resolve(), closed: Promise.resolve(), dispose() {} };
      },
      close() {},
    },
    sendEvent() {},
  });
  t.after(() => worker.close());
  t.mock.method(worker, "schedule", () => {});
  const subscribe = async (id, target, recursive = false) => {
    const kind = target.endsWith(".txt") ? "file" : "directory";
    await worker.subscribe({ id, kind, path: target, recursive });
    return worker.subscriptions.get(id);
  };
  const source = () =>
    [...worker.sources.values()].find((item) => item.path === root && item.recursive);
  const emit = (...events) => worker.sourceEvent(source(), { type: "changes", events });
  return { worker, subscribe, source, emit };
}

async function exchangeBurst(t) {
  const { worker, subscribe, emit } = fixture(t);
  worker.platform = "linux";
  const project = await subscribe("project", root, true);
  const paths = Array.from({ length: 256 }, (_, i) => location("burst", String(i)));
  emit(
    ...paths.flatMap((path) => [
      { action: "created", path },
      { action: "deleted", path },
    ]),
  );
  const gate = Promise.withResolvers();
  const reads = [];
  worker.fs.lstat = async (target) => {
    reads.push(target);
    await gate.promise;
    if (target === paths[0]) throw Object.assign(new Error("denied"), { code: "EACCES" });
    if (target === paths[1]) throw Object.assign(new Error("missing"), { code: "ENOENT" });
    return {};
  };
  return { worker, project, emit, gate, paths, reads };
}

test("Linux exchange probes skip superseded work and preserve the order of settled changes", async (t) => {
  const { worker, project, emit, gate, paths, reads } = await exchangeBurst(t);
  const messages = [];
  worker.sendEvent = (message) => messages.push(message);
  const processing = worker.update(project);
  assert.equal(reads.length, 16);
  // Supersede an active read (including its error) and one still queued.
  emit({ action: "created", path: paths[0] }, { action: "created", path: paths.at(-1) });
  gate.resolve();
  await processing;
  assert.equal(reads.length, paths.length - 1);
  assert.ok(!reads.includes(paths.at(-1)));
  assert.equal(messages.length, 1);
  // A fresh creation after a transient entry starts a new queue interval.
  assert.deepEqual(messages[0].payload, [
    ...paths.slice(2, -1).map((path) => ({ path, action: "updated" })),
    { path: paths[0], action: "created" },
    { path: paths.at(-1), action: "created" },
  ]);
  assert.equal(project.events.size, 0);
});

test("Linux exchange probes stop on disposal even with outstanding reads", async (t) => {
  const { worker, project, gate, reads } = await exchangeBurst(t);
  const processing = assert.rejects(worker.update(project), { code: "ABORT_ERR" });
  await worker.unsubscribe(project.id);
  await processing;
  gate.resolve();
  await new Promise(setImmediate);
  assert.equal(reads.length, 16);
  assert.equal(project.events.size, 0);
  assert.equal(worker.subscriptions.size, 0);
});

test("a failed Linux exchange probe leaves the batch available for recovery", async (t) => {
  const { worker, project, gate, paths, reads } = await exchangeBurst(t);
  const processing = worker.update(project);
  gate.resolve();
  await assert.rejects(processing, { code: "EACCES" });
  assert.equal(reads.length, 16);
  assert.equal(project.events.size, paths.length);
  assert.ok([...project.events.values()].every((event) => event.ifPresent));
  worker.fs.lstat = async () => ({});
  await worker.update(project);
  assert.equal(project.events.size, 0);
});

test("closing independent folders visits only their owned sources", async (t) => {
  const { worker, subscribe } = fixture(t);
  const folders = await Promise.all(
    Array.from({ length: 100 }, (_, i) => subscribe(i, location("folder-" + i))),
  );
  const unrelated = folders.at(-1);
  const own = new Set(folders[0].sources.values());
  const other = [...unrelated.sources.values()].find((source) => !own.has(source));
  assert.ok(other, "the last folder has a separate source");
  const membership = t.mock.method(other.members, "has");
  await worker.unsubscribe(folders[0].id);
  assert.equal(membership.mock.callCount(), 0);
  assert.ok(other.members.has(unrelated));
  const scan = t.mock.method(worker.sources, "values");
  await worker.close();
  assert.equal(scan.mock.callCount(), 0);
  assert.equal(worker.sources.size, 0);
  assert.equal(worker.subscriptions.size, 0);
});

test("a burst outside expanded folders visits only matching subscriptions", async (t) => {
  const { subscribe, source, emit } = fixture(t);
  const project = await subscribe("project", root, true);
  const subscriptions = [];
  for (let i = 0; i < 100; i++) {
    subscriptions.push(subscribe("dir-" + i, location("src", String(i))));
    subscriptions.push(subscribe("file-" + i, location("src", String(i), "file.txt")));
  }
  await Promise.all(subscriptions);
  assert.equal(source().members.size, 201);
  emit({ action: "updated", path: location("other", "warmup") });
  project.events.clear();
  const routes = source().routes;
  const match = routes.matches.bind(routes);
  const recursive = routes.recursive.get.bind(routes.recursive);
  let rootLookups = 0;
  t.mock.method(routes.recursive, "get", (key) => {
    if (key === root) rootLookups++;
    return recursive(key);
  });
  let candidates = 0;
  t.mock.method(routes, "matches", (event) => {
    const result = match(event);
    candidates += result.members.size;
    return result;
  });
  const burst = Array.from({ length: 1000 }, (_, i) => ({
    action: ["created", "updated", "deleted"][i % 3],
    path: location("other", "dir", "item-" + i),
  }));
  emit(...burst);
  assert.equal(source().routes, routes);
  assert.equal(candidates, burst.length);
  assert.equal(rootLookups, 1, "siblings share the ancestor walk");
  assert.equal(project.events.size, burst.length);
});

test("sibling routing keeps exact paths, folded guards and live bindings separate", async (t) => {
  const { worker, subscribe, emit } = fixture(t);
  const project = await subscribe("project", root, true);
  const folder = await subscribe("folder", location("src"));
  const nested = await subscribe("nested", location("src", "dir"), true);
  const target = location("src", "open.txt");
  const file = await subscribe("file", target);
  const sibling = (name) => ({ action: "updated", path: location("src", name) });
  emit(sibling("a.txt"), sibling("dir"), sibling("b.txt"), sibling("open.txt"), {
    action: "deleted",
    path: location("src", "c.txt"),
  });
  assert.equal(project.events.size, 5);
  assert.equal(folder.events.size, 5);
  assert.deepEqual([...nested.events.keys()], [location("src", "dir")]);
  assert.equal(file.checkFile, true);
  assert.equal(file.nativePresence, true);
  file.checkFile = false;
  emit(sibling("d.txt"), { action: "deleted", path: target });
  assert.equal(file.nativePresence, false);
  await worker.unsubscribe("folder");
  emit(sibling("e.txt"), sibling("f.txt"));
  assert.equal(folder.events.size, 0);
  assert.equal(project.events.size, 8);
  assert.equal(project.events.get(target).action, "deleted");
  await subscribe("replacement", location("src"));
  emit(sibling("g.txt"), sibling("h.txt"));
  assert.equal(worker.subscriptions.get("replacement").events.size, 2);
  nested.rebind = false;
  emit({ action: "deleted", path: location("src", "DIR") });
  assert.equal(nested.rebind, true);
});

test("a pooled source preserves shallow scope, exact path case and folded relocation guards", async (t) => {
  const { subscribe, emit } = fixture(t);
  await subscribe("project", root, true);
  const shallow = await subscribe("folder", location("src"));
  const nested = await subscribe("nested", location("src", "sub"), true);
  const file = await subscribe("file", location("src", "sub", "file.txt"));
  const other = await subscribe("sibling", location("src-extra", "file.txt"));
  const direct = location("src", "sub");
  const deep = location("src", "sub", "nested", "file.txt");
  emit(
    { action: "updated", path: direct },
    { action: "updated", path: deep },
    { action: "deleted", path: location("SRC") },
  );
  assert.deepEqual([...shallow.events.keys()], [direct]);
  assert.deepEqual([...nested.events.keys()], [direct, deep]);
  assert.equal(shallow.rebind, true);
  assert.equal(file.rebind, true);
  assert.equal(file.nativePresence, true);
  assert.equal(other.rebind, false);
  emit({ action: "deleted", path: location("src") });
  assert.equal(file.nativePresence, false);
  assert.equal(file.presenceVersion, 1);
  assert.equal(other.nativePresence, true);
});

test("adding and removing a fixed file updates cached directory creation evidence", async (t) => {
  const { worker, subscribe, emit } = fixture(t);
  const project = await subscribe("project", root, true);
  const target = location("folder", "file.txt");
  const hint = () => {
    project.events.clear();
    emit({ action: "created", path: target, contentChanged: true });
    return project.events.get(target).action;
  };
  assert.equal(hint(), "created");
  const file = await subscribe("file", target);
  assert.equal(hint(), "updated");
  assert.equal(file.contentVersion, 1);
  await worker.unsubscribe("file");
  assert.equal(hint(), "created");
});

test("atomic saves keep verified pooled routes live during acquisition and after commit", async (t) => {
  const { worker, subscribe, emit, source } = fixture(t);
  const project = await subscribe("project", root, true);
  const target = location("src", "open.txt");
  const file = await subscribe("file", target);
  const neighbor = await subscribe("other", location("src", "other.txt"));
  const save = () => emit({ action: "created", path: target });
  save();
  const routes = source().routes;
  const plan = worker.plan.bind(worker);
  let verified = 0;
  t.mock.method(worker, "plan", async (logical, coalesce) => {
    if (!coalesce) {
      verified++;
      emit({ action: "updated", path: neighbor.path, contentChanged: true });
      assert.ok(source().routes === routes, "unchanged pending bindings reuse the index");
    }
    return plan(logical, coalesce);
  });
  for (let i = 0; i < 3; i++) {
    await worker.update(file);
    save();
    assert.ok(source().routes === routes, "verified save kept the index");
  }
  assert.equal(verified, 3);
  assert.equal(neighbor.contentVersion, 3);
  assert.equal(project.events.get(target).action, "updated");
});

test("matching signatures still acquire a new source after coverage loss", async (t) => {
  const { worker, subscribe, emit, source } = fixture(t);
  const project = await subscribe("project", root, true);
  const target = location("new.txt");
  emit({ action: "updated", path: target });
  const previous = source();
  const signature = project.plan.signature;
  worker.sourceEvent(previous, { type: "invalidate", reason: "queue-overflow" });
  await worker.update(project);
  const replacement = source();
  assert.equal(project.plan.signature, signature);
  assert.ok(replacement !== previous, "retired native source was replaced");
  assert.ok(!previous.members.has(project));
  assert.ok(replacement.members.has(project));
  emit({ action: "created", path: target });
  assert.equal(project.events.get(target).action, "created");
});

test("deletion tracks a pending canonical target before its first acquisition and forgets it on failure", async (t) => {
  const { worker, subscribe, emit } = fixture(t);
  await subscribe("project", root, true);
  const target = location("old", "file.txt");
  const file = await subscribe("file", target);
  const remove = () => emit({ action: "deleted", path: location("next") });
  remove();
  assert.equal(file.presenceVersion, 0);
  worker.fs.realpath = async (name) => (name === target ? location("next", "file.txt") : name);
  t.mock.method(worker, "acquire", () => {
    remove();
    assert.equal(file.presenceVersion, 1);
    throw new Error("acquisition failed");
  });
  await assert.rejects(worker.rebind(file), /acquisition failed/);
  remove();
  assert.equal(file.presenceVersion, 1);
});
