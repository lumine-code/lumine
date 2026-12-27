const { it } = require("node:test");
const assert = require("node:assert/strict");
const { createConfig } = require("../../helpers/config");

it("keeps the affected paths consistent with the immutable records handed to observers", (t) => {
  const config = createConfig(t);
  const record = { keyPath: "pinned.setting", source: "provider" };
  let event;
  config.onDidChangeConfiguration((value) => {
    event = value;
  });
  config.emitChangeEvent(record);
  record.keyPath = "changed";
  assert.equal(event.changes[0].keyPath, "pinned.setting");
  assert.equal(event.affectsConfiguration("pinned"), true);
  assert.equal(event.affectsConfiguration("changed"), false);
});

it("skips reads for duplicate, scoped and sibling subscriptions outside a changed path", (t) => {
  const config = createConfig(t);
  const callback = t.mock.fn();
  for (let i = 0; i < 100; i++) {
    config.onDidChange("notebook.limit", callback);
    config.onDidChange("notebook.limit", { scope: [".js"] }, callback);
    config.onDidChange("editor.option" + i, callback);
  }
  const get = t.mock.method(config, "get");
  config.set("editor.scrollPastEnd", true);
  assert.equal(get.mock.callCount(), 0);
  assert.equal(callback.mock.callCount(), 0);

  config.transact(() => {
    for (let i = 0; i < 200; i++) config.set("editor.other" + i, i);
    config.set("editor.option2", 1);
    config.set("editor.option2", 2);
  });
  assert.equal(get.mock.callCount(), 1);
  assert.equal(callback.mock.callCount(), 1);
  assert.deepEqual(callback.mock.calls[0].arguments[0], { oldValue: undefined, newValue: 2 });
});

it("matches changed branches in both directions and keeps literal dots distinct", (t) => {
  const config = createConfig(t);
  const path = "types.source\\.js";
  const changes = [];
  config.onDidChange(path, ({ newValue }) => changes.push(newValue));
  config.onDidChange(path + ".mode", ({ newValue }) => changes.push(newValue));
  const sibling = t.mock.fn();
  config.onDidChange("types.source.js", sibling);
  const events = [];
  config.onDidChangeConfiguration((event) => events.push(event));
  config.transact(() => {
    config.set(path + ".mode", "script");
    config.set("other", 12);
  });
  config.transact(() => {
    config.unset("types");
    config.set("other", 14);
  });
  assert.deepEqual(changes, [{ mode: "script" }, "script", undefined, undefined]);
  assert.equal(sibling.mock.callCount(), 0);
  assert.equal(events[0].affectsConfiguration("types"), true);
  assert.equal(events[0].affectsConfiguration("types.source.js"), false);
  assert.equal(events[0].affectsConfiguration(path + ".mode.more"), true);
  assert.equal(events[1].affectsConfiguration(path), true);
  assert.equal(events[1].affectsConfiguration("typesExtra"), false);
});

it("retains registration order and reads the latest value during nested emissions", (t) => {
  const config = createConfig(t);
  const order = [];
  config.onDidChange("a", () => {
    order.push("first");
    config.set("b", 2);
  });
  config.onDidChange("a", ({ newValue }) => order.push(["second", newValue]));
  config.onDidChange("b", ({ newValue }) => order.push(["nested", newValue]));
  config.onDidChangeConfiguration(({ changes }) => order.push(changes[0].keyPath));
  config.set("a", 1);
  assert.deepEqual(order, ["first", ["second", 1], ["nested", 2], "b", "a"]);
});

it("catches up listeners skipped by a previous exception on the next change", (t) => {
  const config = createConfig(t);
  const later = t.mock.fn();
  config.onDidChange("a", () => {
    throw new Error("observer stopped dispatch");
  });
  config.onDidChange("a", later);
  assert.throws(() => config.set("a", 1), /observer stopped dispatch/);
  assert.equal(later.mock.callCount(), 0);
  config.set("b", 1);
  assert.equal(later.mock.callCount(), 1);
  assert.deepEqual(later.mock.calls[0].arguments[0], { oldValue: undefined, newValue: 1 });
});

it("keeps the active emission snapshot when a listener is disposed before a nested write", (t) => {
  const config = createConfig(t);
  const values = [];
  config.onDidChange("first", () => {
    later.dispose();
    config.set("later", 2);
  });
  const later = config.onDidChange("later", ({ newValue }) => values.push(newValue));
  config.set("first", 1);
  config.set("later", 3);
  assert.deepEqual(values, [2]);
});

it("preserves root subscriptions, missing paths and independent callback values", (t) => {
  const config = createConfig(t);
  const values = [];
  config.onDidChange("list", ({ newValue }) => newValue.push("private"));
  config.onDidChange("list", ({ newValue }) => values.push(newValue));
  config.onDidChange(({ newValue }) => values.push(newValue));
  config.set(null, { list: [1] });
  config.settings.list.push(2);
  config.emitChangeEvent({ source: "legacy" });
  assert.deepEqual(values, [[1], { list: [1] }, [1, 2], { list: [1, 2] }]);
  assert.deepEqual(config.get("list"), [1, 2]);
});

it("rechecks siblings of growing and truncated arrays and replaced primitives", (t) => {
  const config = createConfig(t);
  config.set("list", [1, 2]);
  config.set("label", "abc");
  const changes = [];
  for (const key of ["list.length", "list.1", "list.3", "label.length"]) {
    config.onDidChange(key, ({ oldValue, newValue }) => changes.push([key, oldValue, newValue]));
  }
  config.set("list.3", 4);
  config.set("list.length", 1);
  config.set("label.style", "plain");
  assert.deepEqual(changes, [
    ["list.length", 2, 4],
    ["list.3", undefined, 4],
    ["list.length", 4, 1],
    ["list.1", 2, undefined],
    ["list.3", 4, undefined],
    ["label.length", 3, undefined],
  ]);
});

it("detects schema coercion outside the recorded default path and local pruning", (t) => {
  const config = createConfig(t);
  config.set("app.delay", "15");
  const values = [];
  config.onDidChange("app.delay", ({ newValue }) => values.push(newValue));
  config.setSchema("app", {
    type: "object",
    properties: {
      delay: { type: "integer" },
      label: { type: "string", default: "app" },
    },
  });
  assert.deepEqual(values, [15]);
  config.set("empty", {}, { local: true });
  config.set("remove", 1, { local: true });
  config.onDidChange("empty", ({ newValue }) => values.push(newValue));
  config.unset("remove", { local: true });
  assert.deepEqual(values, [15, undefined]);
});

it("rechecks precedence after scoped writes and honors project masks", (t) => {
  const config = createConfig(t);
  config.set("style", "first", { scopeSelector: ".a" });
  config.set("style", "second", { scopeSelector: ".b" });
  const values = [];
  config.observe("style", { scope: [".a.b"] }, (value) => values.push(value));
  config.set("sibling", true, { scopeSelector: ".a" });
  assert.deepEqual(values, ["second", "first"]);
  config.resetProjectSettings({ "*": { level: 2 } }, "project.json");
  config.observe("level", (value) => values.push(value));
  config.set("level", 4);
  config.clearProjectSettings();
  assert.deepEqual(values, ["second", "first", 2, 4]);
});

it("matches scopes only against related paths in the same transaction", (t) => {
  const config = createConfig(t);
  let event;
  config.onDidChangeConfiguration((change) => (event = change));
  config.transact(() => {
    config.set("editor.font", 12, { scopeSelector: ".a" });
    config.set("editor.theme", "blue", { scopeSelector: ".b" });
  });
  const options = { scope: [".a"], matchScope: true };
  assert.equal(event.affectsConfiguration("editor.font", options), true);
  assert.equal(event.affectsConfiguration("editor.theme", options), false);
  assert.equal(event.affectsConfiguration("editor", options), true);
  assert.equal(event.affectsConfiguration("elsewhere", options), false);
});
