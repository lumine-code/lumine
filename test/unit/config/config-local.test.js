const { describe, beforeEach, it } = require("node:test");
const assert = require("node:assert/strict");
const Config = require("../../../src/config/config");

describe("window-local user settings", () => {
  let config, savedSettings;

  beforeEach((t) => {
    savedSettings = [];

    config = new Config({
      mainSource: "user.json",
      saveCallback: (settings) => savedSettings.push(settings),
    });
    t.after(() => config.requestSave.cancel());
    config.setSchema("test", {
      type: "object",
      properties: {
        enabled: { type: "boolean", default: false },
        count: { type: "integer", default: 2 },
        sibling: { type: "integer", default: 3 },
      },
    });
    config.resetUserSettings({});
  });

  it("keeps explicit local defaults and saves only the underlying user declarations", async (t) => {
    const requestSave = t.mock.method(config, "requestSave");
    config.set("test.enabled", true);
    await t.waitFor(() => assert.ok(savedSettings.length >= 1), { interval: 1 });
    savedSettings.length = 0;
    assert.equal(config.set("test.enabled", false, { local: true }), true);
    config.set("test.count", 0, { local: true, scopeSelector: ".source.js" });
    assert.equal(config.get("test.enabled"), false);
    assert.deepEqual(config.getAll("test.count", { scope: ["source.js"] }), [
      { scopeSelector: ".js.source", value: 0 },
      { scopeSelector: "*", value: 2 },
    ]);
    assert.equal(config.inspect("test.enabled", { local: true }).hasOverride, true);
    assert.equal(requestSave.mock.callCount(), 1);
    assert.deepEqual(savedSettings, []);
    config.set("test.sibling", 10);
    await t.waitFor(() => assert.ok(savedSettings.length >= 1), { interval: 1 });
    assert.deepEqual(savedSettings, [{ "*": { test: { enabled: true, sibling: 10 } } }]);
    assert.equal(config.get("test.enabled"), false);
  });

  it("preserves masks through user-file resets and reveals the latest underlying value", (t) => {
    config.set("test.count", 8, { local: true });
    config.set("test.count", 9, { local: true, scopeSelector: ".source.js" });
    config.resetUserSettings({
      "*": { test: { count: 4 } },
      ".source.js": { test: { count: 5 } },
    });
    assert.equal(config.get("test.count"), 8);
    assert.equal(config.get("test.count", { scope: ["source.js"] }), 9);
    config.unset("test.count", { local: true, scopeSelector: ".source.js" });
    assert.equal(config.get("test.count", { scope: ["source.js"] }), 5);
    config.unset("test.count", { local: true });
    assert.equal(config.get("test.count"), 4);
    const changed = t.mock.fn();
    config.onDidChangeConfiguration(changed);
    config.unset("test.count", { local: true });
    assert.equal(changed.mock.callCount(), 0);
  });

  it("clears only the successfully written local subtree and keeps other selectors", () => {
    config.set("test.count", 8, { local: true });
    config.set("test.sibling", 9, { local: true });
    config.set("test.count", 10, { local: true, scopeSelector: ".source.js" });
    assert.equal(config.set("test.count", "invalid"), false);
    assert.equal(config.get("test.count"), 8);
    config.set("test.count", 8);
    assert.equal(config.inspect("test.count").hasLocalOverride, false);
    assert.equal(config.get("test.sibling"), 9);
    assert.equal(config.get("test.count", { scope: ["source.js"] }), 10);
    config.set("test", { count: 4 });
    assert.equal(config.inspect("test", { local: true }).hasOverride, false);
    assert.equal(config.get("test.sibling"), 3);
    assert.equal(config.get("test.count", { scope: ["source.js"] }), 10);
  });

  it("removes a scoped mask without removing unrelated local keys in that selector", () => {
    config.set("test.count", 4, { scopeSelector: ".source.js" });
    config.set("test.sibling", 5, { scopeSelector: ".source.js" });
    config.set("test.count", 8, { local: true, scopeSelector: ".source.js" });
    config.set("test.sibling", 9, { local: true, scopeSelector: ".source.js" });
    config.unset("test.count", { scopeSelector: ".source.js" });
    assert.equal(config.get("test.count", { scope: ["source.js"] }), 2);
    assert.equal(config.get("test.sibling", { scope: ["source.js"] }), 9);
  });

  it("resets local-only selectors while retaining unrelated keys and other sources", () => {
    config.set("test.count", 8, { local: true, scopeSelector: ".source.js" });
    config.set("test.sibling", 9, { local: true, scopeSelector: ".source.js" });
    config.set("test.count", 11, { source: "package", scopeSelector: ".source.js" });
    config.unset("test.count");
    assert.equal(
      config.inspect("test.count", { local: true, scopeSelector: ".source.js" }).hasOverride,
      false,
    );
    assert.equal(config.get("test.count"), 2);
    assert.equal(config.get("test.count", { scope: ["source.js"] }), 11);
    assert.equal(config.get("test.sibling", { scope: ["source.js"] }), 9);
  });

  it("keeps project, scope specificity, and source filtering ahead of local base values", () => {
    config.set("test.count", 4, { scopeSelector: ".source.js" });
    config.set("test.count", 8, { local: true });
    assert.equal(config.get("test.count", { scope: ["source.js"] }), 4);
    config.set("test.count", 9, { local: true, scopeSelector: ".source" });
    assert.equal(config.get("test.count", { scope: ["source.js"] }), 4);
    config.resetProjectSettings(
      { "*": { test: { count: 6 } }, ".source.js": { test: { count: 7 } } },
      "project.json",
    );
    assert.equal(config.get("test.count"), 6);
    assert.equal(config.get("test.count", { scope: ["source.js"] }), 7);
    assert.equal(
      config.get("test.count", { scope: ["source.js"], excludeSources: ["project.json"] }),
      4,
    );
    assert.equal(
      config.get("test.count", {
        scope: ["source.js"],
        excludeSources: ["user.json", "project.json"],
      }),
      2,
    );
    assert.equal(config.get("test.count", { scope: ["source.js"], sources: ["user.json"] }), 4);
  });

  it("retains insertion order for distinct selectors and reuses the folded store until mutation", () => {
    config.set("test.count", 8, { local: true, scopeSelector: ".a" });
    const firstStore = config.getScopedSettingsStore();
    assert.equal(config.getScopedSettingsStore(), firstStore);
    config.set("test.count", 4, { scopeSelector: ".b" });
    assert.equal(config.get("test.count", { scope: ["a.b"] }), 4);
    assert.notEqual(config.getScopedSettingsStore(), firstStore);
    config.set("test.count", 9, { local: true, scopeSelector: ".a" });
    assert.equal(config.get("test.count", { scope: ["a.b"] }), 9);
    assert.equal(
      config.inspect("test.count", { local: true, scopeSelector: ".a" }).editableValue,
      9,
    );
  });

  it("invalidates cached scoped project values and notifies observers when the project clears", (t) => {
    config.set("test.count", 2, { local: true, scopeSelector: ".source.js" });
    config.resetProjectSettings({ "*": {}, ".source.js": { test: { count: 9 } } }, "project.json");
    assert.equal(config.get("test.count", { scope: ["source.js"] }), 9);
    const values = t.mock.fn();
    const mutations = t.mock.fn();
    config.observe("test.count", { scope: ["source.js"] }, values);
    config.onDidChangeConfiguration(mutations);

    config.clearProjectSettings();

    assert.equal(config.get("test.count", { scope: ["source.js"] }), 2);
    assert.deepEqual(
      values.mock.calls.map((call) => call.arguments),
      [[9], [2]],
    );
    assert.equal(mutations.mock.callCount(), 1);
    assert.deepEqual(mutations.mock.calls.at(-1).arguments[0].changes, [
      { keyPath: "test.count", scopeSelector: ".js.source", source: "project.json" },
    ]);
    config.clearProjectSettings();
    assert.equal(values.mock.callCount(), 2);
    assert.equal(mutations.mock.callCount(), 1);
  });

  it("reports target-specific editable values while retaining actual project resolution", () => {
    config.set("test.count", 4);
    config.set("test.count", 5, { scopeSelector: ".source.js" });
    config.set("test.count", 8, { local: true });
    config.set("test.count", 9, { local: true, scopeSelector: ".source.js" });
    config.resetProjectSettings(
      { "*": { test: { count: 6 } }, ".source.js": { test: { count: 7 } } },
      "project.json",
    );
    assert.partialDeepStrictEqual(config.inspect("test.count"), {
      overrideValue: 4,
      editableValue: 4,
      editableInheritedValue: 2,
      localValue: 8,
      hasLocalOverride: true,
      effectiveValue: 6,
    });
    assert.partialDeepStrictEqual(config.inspect("test.count", { local: true }), {
      overrideValue: 8,
      editableValue: 8,
      editableInheritedValue: 4,
      effectiveValue: 6,
    });
    assert.partialDeepStrictEqual(config.inspect("test.count", { scopeSelector: ".source.js" }), {
      overrideValue: 5,
      editableValue: 5,
      editableInheritedValue: 4,
      effectiveValue: 7,
    });
    assert.partialDeepStrictEqual(
      config.inspect("test.count", { local: true, scopeSelector: ".source.js" }),
      {
        overrideValue: 9,
        editableValue: 9,
        editableInheritedValue: 5,
        localValue: 9,
        effectiveValue: 7,
      },
    );
  });

  it("emits one effective change per write and emits metadata for equal-value masks", (t) => {
    const values = t.mock.fn();
    const mutations = t.mock.fn();
    config.observe("test.count", values);
    config.onDidChangeConfiguration(mutations);
    config.set("test.count", 2, { local: true });
    assert.equal(values.mock.callCount(), 1);
    assert.equal(mutations.mock.callCount(), 1);
    config.set("test.count", 8, { local: true });
    config.set("test.count", 9);
    assert.equal(values.mock.callCount(), 3);
    assert.equal(values.mock.calls.at(-1).arguments[0], 9);
    config.set("test.count", 9, { local: true });
    config.set("test.count", 9);
    assert.equal(values.mock.callCount(), 3);
    assert.equal(config.inspect("test.count").hasLocalOverride, false);
  });

  it("queues valid startup operations in order and never queues rejected writes", (t) => {
    const requestSave = t.mock.method(config, "requestSave");
    config.settingsLoaded = false;
    config.set("test.count", 4, { local: true });
    assert.equal(config.set("test.count", "invalid"), false);
    config.set("test.count", 5);
    config.set("test.count", 6, { local: true });
    config.unset("test.count", { local: true });
    config.set("test.enabled", false, { local: true });
    assert.equal(config.get("test.count"), 5);
    assert.equal(config.get("test.enabled"), false);
    assert.equal(requestSave.mock.callCount(), 0);
    assert.deepEqual(savedSettings, []);
    config.resetUserSettings({ "*": { test: { count: 10, enabled: true } } });
    assert.equal(config.get("test.count"), 5);
    assert.equal(config.get("test.enabled"), false);
    assert.deepEqual(config.pendingOperations, []);
    assert.deepEqual(config.settings.test, { count: 5, enabled: true });
  });

  it("revalidates locals when a schema loads without treating it as a user write", () => {
    config.set("custom.count", "8", { local: true });
    config.set("custom.count", "9", { local: true, scopeSelector: ".source.js" });
    config.setSchema("custom", {
      type: "object",
      properties: { count: { type: "integer", default: 8 } },
    });
    assert.equal(config.get("custom.count"), 8);
    assert.equal(config.inspect("custom.count", { local: true }).hasOverride, true);
    assert.equal(config.get("custom.count", { scope: ["source.js"] }), 9);
  });

  it("rejects unavailable local settings and illegal sources without partial changes", () => {
    config.setSchema("restricted", {
      type: "object",
      allowLocal: false,
      properties: { value: { type: "integer", default: 1 } },
    });
    assert.equal(config.inspect("restricted.value").allowLocal, false);
    assert.equal(config.set("restricted.value", 4, { local: true }), false);
    assert.equal(
      config.set(null, { test: { count: 8 }, restricted: { value: 4 } }, { local: true }),
      false,
    );
    assert.equal(config.get("test.count"), 2);
    assert.throws(
      () => config.set("test.count", 4, { local: true, source: "project.json" }),
      TypeError,
    );
    assert.throws(() => config.unset("test.count", { local: true, source: "package" }), TypeError);
    assert.throws(() => config.set("test.count", 4, { local: "true" }), TypeError);
    assert.throws(
      () => config.setSchema("bad", { type: "integer", allowLocal: "no" }),
      (error) => error instanceof Error && /allowLocal must be a boolean/.test(error.message),
    );
    assert.equal(config.set("restricted.value", 4), true);
  });

  it("keeps local state isolated between Config instances and clears it with the renderer", () => {
    config.set("test.count", 8, { local: true });
    const other = new Config({ mainSource: "user.json" });
    other.resetUserSettings({ "*": { test: { count: 4 } } });
    assert.equal(other.get("test.count"), 4);
    config.clear();
    config.resetUserSettings({ "*": { test: { count: 4 } } });
    assert.equal(config.get("test.count"), 4);
    assert.equal(config.inspect("test.count", { local: true }).hasOverride, false);
  });
});
