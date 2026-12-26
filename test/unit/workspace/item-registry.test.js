const { test } = require("node:test");
const assert = require("node:assert/strict");
const ItemRegistry = require("../../../src/workspace/items/item-registry");

function item(key, uri = "test://results") {
  const callbacks = new Set();
  return {
    key,
    getURI: () => uri,
    getSingletonKey() {
      return this.key;
    },
    onDidChangeURI(callback) {
      callbacks.add(callback);
      return { dispose: () => callbacks.delete(callback) };
    },
    publishKey(value) {
      this.key = value;
      for (const callback of callbacks) callback();
    },
    callbacks,
  };
}

test("rejects a duplicate resource without registering it or removing its owner", () => {
  const registry = new ItemRegistry();
  const owner = item("results:one");
  const duplicate = item("results:one", "test://other-uri");
  registry.addItem(owner);
  assert.throws(() => registry.addItem(duplicate), /singleton key/);
  assert.equal(registry.hasItem(duplicate), false);
  registry.removeItem(duplicate);
  assert.equal(registry.getItemForSingletonKey("results:one"), owner);
});

test("allows independent results with the same display URI and different keys", () => {
  const registry = new ItemRegistry();
  const first = item("results:one");
  const second = item("results:two");
  registry.addItem(first);
  registry.addItem(second);
  assert.equal(registry.getItemForSingletonKey("results:one"), first);
  assert.equal(registry.getItemForSingletonKey("results:two"), second);
});

test("keys are scoped to their workspace registry", () => {
  const first = new ItemRegistry();
  const second = new ItemRegistry();
  const a = item("styleguide:main");
  const b = item("styleguide:main");
  first.addItem(a);
  second.addItem(b);
  assert.equal(first.getItemForSingletonKey("styleguide:main"), a);
  assert.equal(second.getItemForSingletonKey("styleguide:main"), b);
});

test("retargeting releases the reusable result slot and reserves its new resource", () => {
  const registry = new ItemRegistry();
  const owner = item("results:current");
  registry.addItem(owner);
  owner.publishKey("results:saved");
  assert.equal(registry.getItemForSingletonKey("results:current"), undefined);
  assert.equal(registry.getItemForSingletonKey("results:saved"), owner);
  registry.addItem(item("results:current"));
  registry.removeItem(owner);
  assert.equal(registry.getItemForSingletonKey("results:saved"), undefined);
  assert.equal(owner.callbacks.size, 0);
});

test("a failed subscription releases every reservation before a later open", () => {
  const registry = new ItemRegistry();
  const broken = item("tool:main");
  broken.onDidChangeURI = () => {
    throw new Error("provider subscription failed");
  };
  assert.throws(() => registry.addItem(broken), /subscription failed/);
  assert.equal(registry.hasItem(broken), false);
  assert.equal(registry.getItemForSingletonKey("tool:main"), undefined);
  registry.addItem(item("tool:main"));
});

test("an invalid key is refused before reserving or subscribing the item", () => {
  const registry = new ItemRegistry();
  const invalid = item("");
  assert.throws(() => registry.addItem(invalid), /non-empty string/);
  assert.equal(registry.hasItem(invalid), false);
  assert.equal(invalid.callbacks.size, 0);
});

test("records the pane and installs exactly one resource per registration", () => {
  const firstPane = {};
  const secondPane = {};
  const observed = [];
  const removed = [];
  const target = item("tool:main");
  const registry = new ItemRegistry({
    onAdd(value) {
      assert.equal(registry.getItemForSingletonKey(value.key), value);
      assert.equal(value.callbacks.size, 1);
      observed.push(registry.paneForItem(value));
      return { dispose: () => removed.push(value) };
    },
  });
  const older = registry.addItem(target, firstPane);
  assert.equal(registry.paneForItem(target), firstPane);
  assert.equal(registry.removeItem(target, secondPane), false);
  assert.equal(registry.removeItem(target, firstPane), true);
  const current = registry.addItem(target, secondPane);
  older.dispose();
  assert.equal(registry.paneForItem(target), secondPane);
  assert.deepEqual(observed, [firstPane, secondPane]);
  assert.deepEqual(removed, [target]);
  current.dispose();
  assert.equal(registry.paneForItem(target), undefined);
  assert.deepEqual(removed, [target, target]);
});

test("rolls back a failed onAdd without losing the original error or singleton slot", () => {
  const target = item("tool:main");
  const error = new Error("unable to watch item");
  const registry = new ItemRegistry({
    onAdd: () => {
      throw error;
    },
  });
  assert.throws(() => registry.addItem(target, {}), error);
  assert.equal(registry.hasItem(target), false);
  assert.equal(registry.getItemForSingletonKey(target.key), undefined);
  assert.equal(target.callbacks.size, 0);
});

test("disposes a superseded resource and leaves its replacement untouched", () => {
  const firstPane = {};
  const secondPane = {};
  const target = item("tool:main");
  const released = [];
  const registry = new ItemRegistry({
    onAdd(value) {
      const owner = registry.paneForItem(value);
      if (owner === firstPane) {
        registry.removeItem(value);
        registry.addItem(value, secondPane);
      }
      return { dispose: () => released.push(owner) };
    },
  });
  const superseded = registry.addItem(target, firstPane);
  superseded.dispose();
  assert.equal(registry.paneForItem(target), secondPane);
  assert.deepEqual(released, [firstPane]);
  assert.equal(target.callbacks.size, 1);

  registry.removeItem(target);
  assert.deepEqual(released, [firstPane, secondPane]);
  assert.equal(target.callbacks.size, 0);
});

test("a throwing cleanup frees ownership before another registration can claim it", () => {
  const target = item("tool:main");
  let throwCleanup = true;
  const error = new Error("cleanup failed");
  const registry = new ItemRegistry({
    onAdd: () => ({
      dispose() {
        if (throwCleanup) throw error;
      },
    }),
  });
  assert.equal(registry.paneForItem(target), undefined);
  registry.addItem(target, {});
  assert.throws(() => registry.removeItem(target), error);
  assert.equal(registry.hasItem(target), false);
  assert.equal(registry.getItemForSingletonKey(target.key), undefined);
  throwCleanup = false;
  const pane = {};
  registry.addItem(target, pane);
  assert.equal(registry.paneForItem(target), pane);
  registry.removeItem(target);
});

test("reopening during singleton teardown cannot lose the new index entry", () => {
  const first = {};
  const second = {};
  const target = item("reopen");
  const indexed = new Set();
  const registry = new ItemRegistry({
    onAdd(value) {
      indexed.add(value);
      return { dispose: () => indexed.delete(value) };
    },
  });
  let reopened = false;
  target.onDidChangeURI = () => ({
    dispose() {
      if (reopened) return;
      reopened = true;
      registry.addItem(target, second);
    },
  });
  registry.addItem(target, first);
  registry.removeItem(target, first);
  assert.equal(registry.paneForItem(target), second);
  assert.equal(indexed.has(target), true);
  registry.removeItem(target, second);
  assert.equal(indexed.size, 0);
});
