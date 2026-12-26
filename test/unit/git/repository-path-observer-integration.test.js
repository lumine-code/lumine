const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const { isDeepStrictEqual } = require("node:util");
const path = require("path");
const { Emitter } = require("@lumine-code/event-kit");
const { flushMicrotasks } = require("../../../spec/helpers/async-spec-helpers");
const RepositoryRegistry = require("../../../src/git/repository-registry");
const { deferred } = require("../../../src/platform/file-watch/protocol");

class ObservedRepository {
  constructor() {
    this.directory = path.resolve("observed-checkout");
    this.emitter = new Emitter();
    this.destroyed = false;
    this.status = { initialized: true };
  }
  getWorkingDirectory() {
    return this.directory;
  }
  getPath() {
    return path.join(this.directory, ".git");
  }
  getStatusSnapshot() {
    return this.status;
  }
  isDestroyed() {
    return this.destroyed;
  }
  onDidDestroy(callback) {
    return this.emitter.on("destroy", callback);
  }
  onDidChangeStatusSnapshot(callback) {
    return this.emitter.on("status", callback);
  }
  ensureStatusSnapshot() {
    return Promise.resolve(this.status);
  }
  destroy() {
    if (this.destroyed) return;
    this.destroyed = true;
    this.emitter.emit("destroy");
    this.emitter.dispose();
  }
}

describe("RepositoryRegistry path observation", () => {
  let registry, repository, filePath, paths, observation;

  beforeEach((t) => {
    registry = new RepositoryRegistry({});
    repository = new ObservedRepository();
    registry.register(repository, { emit: false });
    filePath = path.join(repository.directory, "file.txt");
    paths = new Emitter();
    t.mock.method(registry, "resolveForPath", async () => repository);
  });

  afterEach(() => {
    observation?.dispose();
    paths.dispose();
    registry.destroy();
  });

  it("owns a real repository lease across path switches and releases it on disposal", async (t) => {
    const callback = t.mock.fn();
    observation = registry.observeForPath(() => filePath, callback, {
      snapshots: "status",
      onDidChangePath: (listener) => paths.on("path", listener),
    });
    assert.ok(
      callback.mock.calls.some((call) =>
        isDeepStrictEqual(call.arguments, [repository, { path: filePath, ready: true }]),
      ),
    );
    const entry = registry.entryByRepository.get(repository);
    assert.equal(entry.pins.size, 1);
    filePath = path.join(repository.directory, "renamed.txt");
    paths.emit("path");
    await flushMicrotasks();
    assert.equal(repository.isDestroyed(), false);
    assert.equal(entry.pins.size, 1);
    assert.ok(
      registry.resolveForPath.mock.calls.some((call) =>
        isDeepStrictEqual(call.arguments, [filePath, { refresh: false }]),
      ),
    );

    observation.dispose();
    const delivered = callback.mock.callCount();
    assert.equal(repository.isDestroyed(), true);
    assert.equal(registry.getForPath(filePath), null);
    paths.emit("path");
    await flushMicrotasks();
    assert.equal(callback.mock.callCount(), delivered);
  });

  it("cancels pending readiness when the registry is destroyed", async (t) => {
    const readiness = deferred();
    repository.status = { initialized: false };
    t.mock.method(repository, "ensureStatusSnapshot", () => readiness.promise);
    const callback = t.mock.fn();
    observation = registry.observeForPath(() => filePath, callback, { snapshots: "status" });
    await flushMicrotasks();
    assert.deepEqual(callback.mock.calls.at(-1).arguments, [
      repository,
      { path: filePath, ready: false },
    ]);
    registry.destroy();
    const delivered = callback.mock.callCount();
    readiness.resolve({ initialized: true });
    await flushMicrotasks();
    assert.equal(callback.mock.callCount(), delivered);
    assert.equal(repository.isDestroyed(), true);
  });

  it("removes the registry lifecycle edge when callers repeatedly dispose observations", (t) => {
    const callback = t.mock.fn();
    // This manual owner lets multiple independent observers share the checkout.
    const retained = registry.retain(repository, "integration-test");
    const first = registry.observeForPath(() => filePath, callback);
    const second = registry.observeForPath(() => filePath, callback);
    const entry = registry.entryByRepository.get(repository);
    assert.equal(entry.pins.size, 3);
    first.dispose();
    first.dispose();
    assert.equal(entry.pins.size, 2);
    second.dispose();
    assert.equal(entry.pins.size, 1);
    retained.dispose();
    assert.equal(repository.isDestroyed(), true);
    registry.destroy();
    assert.equal(callback.mock.callCount(), 2);
  });
});
