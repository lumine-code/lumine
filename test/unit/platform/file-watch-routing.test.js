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
  assert.equal(project.events.size, burst.length);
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
