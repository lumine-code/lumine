const { describe, beforeEach, it, afterEach } = require("node:test");

const assert = require("node:assert/strict");
const { isDeepStrictEqual } = require("node:util");
const Config = require("../../src/config");

function calledWith(fn, ...args) {
  return fn.mock.calls.some((call) => isDeepStrictEqual(call.arguments, args));
}

describe("Config", () => {
  let savedSettings;

  afterEach(() => lumine.config.requestSave.cancel());

  beforeEach((testContext) => {
    testContext.mock.method(console, "warn", () => {});
    lumine.config.settingsLoaded = true;

    savedSettings = [];
    lumine.config.saveCallback = function (settings) {
      savedSettings.push(settings);
    };
  });

  it("makes reusing open files across panes an opt-in core setting", () => {
    assert.equal(lumine.config.get("core.reuseOpenFilesAcrossPanes"), false);
    lumine.config.set("core.reuseOpenFilesAcrossPanes", true);
    assert.equal(lumine.config.get("core.reuseOpenFilesAcrossPanes"), true);
    lumine.config.unset("core.reuseOpenFilesAcrossPanes");
    assert.equal(lumine.config.get("core.reuseOpenFilesAcrossPanes"), false);
  });

  describe("window-local user settings", () => {
    let config;

    beforeEach(() => {
      config = new Config({
        mainSource: "user.json",
        saveCallback: (settings) => savedSettings.push(settings),
      });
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

    afterEach(() => config.requestSave.cancel());

    it("keeps explicit local defaults and saves only the underlying user declarations", async (t) => {
      const requestSave = t.mock.method(config, "requestSave");
      config.set("test.enabled", true);
      await conditionPromise(() => savedSettings.length >= 1, "the pending settings write");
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
      await conditionPromise(() => savedSettings.length >= 1, "the pending settings write");
      assert.deepEqual(savedSettings, [{ "*": { test: { enabled: true, sibling: 10 } } }]);
      assert.equal(config.get("test.enabled"), false);
    });

    it("preserves masks through user-file resets and reveals the latest underlying value", (testContext) => {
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
      const changed = testContext.mock.fn();
      config.onDidChangeConfiguration(changed);
      config.unset("test.count", { local: true });
      assert.ok(!(changed.mock.callCount() > 0));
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

    it("invalidates cached scoped project values and notifies observers when the project clears", (testContext) => {
      config.set("test.count", 2, { local: true, scopeSelector: ".source.js" });
      config.resetProjectSettings(
        { "*": {}, ".source.js": { test: { count: 9 } } },
        "project.json",
      );
      assert.equal(config.get("test.count", { scope: ["source.js"] }), 9);
      const values = testContext.mock.fn();
      const mutations = testContext.mock.fn();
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

    it("emits one effective change per write and emits metadata for equal-value masks", (testContext) => {
      const values = testContext.mock.fn();
      const mutations = testContext.mock.fn();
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
      assert.throws(
        () => config.unset("test.count", { local: true, source: "package" }),
        TypeError,
      );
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

  describe("configuration snapshot changes", () => {
    let config;

    beforeEach(() => {
      config = new Config({ mainSource: "user.json" });
      config.setSchema(null, {
        type: "object",
        properties: {
          minimap: {
            type: "object",
            properties: {
              disabledLayers: { type: "array", items: { type: "string" }, default: [] },
            },
          },
          marker: {
            type: "object",
            properties: {
              disabledLayers: { type: "array", items: { type: "string" }, default: [] },
            },
          },
          "ide-basedpyright": {
            type: "object",
            properties: {
              features: {
                type: "object",
                properties: { diagnostics: { type: "boolean", default: true } },
              },
            },
          },
          fileTypes: { type: "object" },
        },
      });
      config.resetUserSettings({});
    });

    it("ignores an unchanged saved roundtrip without rebuilding scoped selectors", (testContext) => {
      config.resetUserSettings({
        "*": { "ide-basedpyright": { features: { diagnostics: false } } },
        ".a": { marker: { disabledLayers: ["first"] } },
        ".b": { marker: { disabledLayers: ["second"] } },
      });
      const originalSelectors = config.scopedSettingsStore.propertySets.slice();
      const changed = testContext.mock.fn();
      config.onDidChangeConfiguration(changed);
      config.saveCallback = (settings) => config.resetUserSettings(settings);

      config.save();

      assert.ok(!(changed.mock.callCount() > 0));
      assert.deepEqual(config.scopedSettingsStore.propertySets, originalSelectors);
      assert.deepEqual(config.get("marker.disabledLayers", { scope: ["a.b"] }), ["second"]);
    });

    it("reports only changed layer settings and leaves IDE namespaces unaffected", () => {
      config.resetUserSettings({
        "*": { "ide-basedpyright": { features: { diagnostics: false } } },
      });
      const events = [];
      config.onDidChangeConfiguration((event) => events.push(event));

      config.resetUserSettings({
        "*": {
          "ide-basedpyright": { features: { diagnostics: false } },
          minimap: { disabledLayers: ["navigation"] },
          marker: { disabledLayers: ["linter"] },
        },
      });

      assert.equal(events.length, 1);
      assert.deepEqual(events[0].changes, [
        { keyPath: "minimap.disabledLayers", scopeSelector: null, source: "user.json" },
        { keyPath: "marker.disabledLayers", scopeSelector: null, source: "user.json" },
      ]);
      assert.equal(events[0].affectsConfiguration("ide-basedpyright"), false);
      assert.equal(events[0].affectsConfiguration("ide-ruff.features.diagnostics"), false);
    });

    it("publishes one final snapshot after changing base and scoped values", () => {
      config.resetUserSettings({
        "*": { "ide-basedpyright": { features: { diagnostics: false } } },
        ".python": { "ide-basedpyright": { features: { diagnostics: true } } },
      });
      const snapshots = [];
      config.onDidChangeConfiguration((event) =>
        snapshots.push({
          changes: event.changes,
          base: config.get("ide-basedpyright.features.diagnostics"),
          scoped: config.get("ide-basedpyright.features.diagnostics", { scope: [".python"] }),
        }),
      );

      config.resetUserSettings({
        "*": { "ide-basedpyright": { features: { diagnostics: true } } },
        ".python": { "ide-basedpyright": { features: { diagnostics: false } } },
      });

      assert.deepEqual(snapshots, [
        {
          changes: [
            {
              keyPath: "ide-basedpyright.features.diagnostics",
              scopeSelector: ".python",
              source: "user.json",
            },
            {
              keyPath: "ide-basedpyright.features.diagnostics",
              scopeSelector: null,
              source: "user.json",
            },
          ],
          base: true,
          scoped: false,
        },
      ]);
    });

    it("reports removed declarations and restores their inherited values", () => {
      config.resetUserSettings({
        "*": { minimap: { disabledLayers: ["navigation"] } },
        ".python": { marker: { disabledLayers: ["linter"] } },
      });
      const events = [];
      config.onDidChangeConfiguration((event) => events.push(event));

      config.resetUserSettings({ "*": {} });

      assert.equal(events.length, 1);
      assert.deepEqual(events[0].changes, [
        { keyPath: "marker.disabledLayers", scopeSelector: ".python", source: "user.json" },
        { keyPath: "minimap.disabledLayers", scopeSelector: null, source: "user.json" },
      ]);
      assert.equal(events[0].affectsConfiguration("ide-basedpyright"), false);
      assert.deepEqual(config.get("minimap.disabledLayers"), []);
      assert.deepEqual(config.get("marker.disabledLayers", { scope: [".python"] }), []);
    });

    it("replays pending writes within the final snapshot and preserves local masks", (testContext) => {
      config.set("ide-basedpyright.features.diagnostics", false, { local: true });
      config.set("marker.disabledLayers", ["local"], { local: true, scopeSelector: ".python" });
      config.settingsLoaded = false;
      config.set("minimap.disabledLayers", ["navigation"], { save: false });
      const snapshots = [];
      const effectiveDiagnostics = testContext.mock.fn();
      config.onDidChange("ide-basedpyright.features.diagnostics", effectiveDiagnostics);
      config.onDidChangeConfiguration(() =>
        snapshots.push({
          minimap: config.get("minimap.disabledLayers"),
          marker: config.get("marker.disabledLayers", { scope: [".python"] }),
          diagnostics: config.get("ide-basedpyright.features.diagnostics"),
        }),
      );

      config.resetUserSettings({
        "*": { minimap: { disabledLayers: ["saved"] } },
        ".python": { marker: { disabledLayers: ["saved"] } },
      });

      assert.deepEqual(snapshots, [
        { minimap: ["navigation"], marker: ["local"], diagnostics: false },
      ]);
      assert.ok(!(effectiveDiagnostics.mock.callCount() > 0));
      assert.deepEqual(config.pendingOperations, []);
      assert.equal(config.inspect("ide-basedpyright.features.diagnostics").hasLocalOverride, true);
    });

    it("escapes literal dots in changed keys", () => {
      config.resetUserSettings({ "*": { fileTypes: { "source.python": ["py"] } } });
      const events = [];
      config.onDidChangeConfiguration((event) => events.push(event));

      config.resetUserSettings({ "*": { fileTypes: { "source.python": ["pyi"] } } });

      assert.deepEqual(events[0].changes, [
        { keyPath: "fileTypes.source\\.python", scopeSelector: null, source: "user.json" },
      ]);
      assert.equal(events[0].affectsConfiguration("fileTypes.source\\.python"), true);
      assert.equal(events[0].affectsConfiguration("fileTypes.source.python"), false);
      assert.equal(events[0].affectsConfiguration("fileTypes"), true);
      assert.equal(events[0].affectsConfiguration("fileTypes.source\\.python.extra"), true);
      assert.equal(events[0].affectsConfiguration("fileTypes.source\\.python3"), false);
      assert.equal(events[0].affectsConfiguration("fileTypes", { scope: [".python"] }), true);
      assert.throws(
        () => events[0].affectsConfiguration("fileTypes", { scope: ".python" }),
        TypeError,
      );
    });

    it("preserves tie precedence when another value in a surviving selector changes", () => {
      config.resetUserSettings({
        "*": {},
        ".a": { marker: { disabledLayers: ["first"] } },
        ".b": { marker: { disabledLayers: ["second"] } },
      });
      const indices = config.scopedSettingsStore.propertySets.map((set) => set.selector.index);

      config.resetUserSettings({
        "*": {},
        ".b": {
          marker: { disabledLayers: ["second"] },
          minimap: { disabledLayers: ["navigation"] },
        },
        ".a": { marker: { disabledLayers: ["first"] } },
      });

      assert.deepEqual(
        config.scopedSettingsStore.propertySets.map((set) => set.selector.index),
        indices,
      );
      assert.deepEqual(config.get("marker.disabledLayers", { scope: ["a.b"] }), ["second"]);
    });

    it("replaces project sources atomically and removes their scoped declarations", () => {
      config.resetProjectSettings(
        {
          "*": { marker: { disabledLayers: ["base"] } },
          ".python": { marker: { disabledLayers: ["scoped"] } },
        },
        "old-project.json",
      );
      const snapshots = [];
      config.onDidChangeConfiguration((event) =>
        snapshots.push({
          changes: event.changes,
          minimap: config.get("minimap.disabledLayers", { scope: [".python"] }),
          marker: config.get("marker.disabledLayers", { scope: [".python"] }),
          affectsIDE: event.affectsConfiguration("ide-basedpyright"),
        }),
      );

      config.resetProjectSettings(
        { "*": { minimap: { disabledLayers: ["navigation"] } } },
        "new-project.json",
      );

      assert.equal(snapshots.length, 1);
      assert.deepEqual(snapshots[0].changes, [
        {
          keyPath: "marker.disabledLayers",
          scopeSelector: ".python",
          source: "old-project.json",
        },
        { keyPath: "marker.disabledLayers", scopeSelector: null, source: "old-project.json" },
        { keyPath: "minimap.disabledLayers", scopeSelector: null, source: "new-project.json" },
      ]);
      assert.deepEqual(snapshots[0].minimap, ["navigation"]);
      assert.deepEqual(snapshots[0].marker, []);
      assert.equal(snapshots[0].affectsIDE, false);
      assert.ok(!config.getSources().includes("old-project.json"));
    });
  });

  describe(".get(keyPath, {scope, sources, excludeSources})", () => {
    it("allows a key path's value to be read", () => {
      assert.equal(lumine.config.set("foo.bar.baz", 42), true);
      assert.equal(lumine.config.get("foo.bar.baz"), 42);
      assert.equal(lumine.config.get("foo.quux"), undefined);
    });

    it("returns a deep clone of the key path's value", () => {
      lumine.config.set("value", { array: [1, { b: 2 }, 3] });
      const retrievedValue = lumine.config.get("value");
      retrievedValue.array[0] = 4;
      retrievedValue.array[1].b = 2.1;
      assert.deepEqual(lumine.config.get("value"), { array: [1, { b: 2 }, 3] });
    });

    it("merges defaults into the returned value if both the assigned value and the default value are objects", () => {
      lumine.config.setDefaults("foo.bar", { baz: 1, ok: 2 });
      lumine.config.set("foo.bar", { baz: 3 });
      assert.deepEqual(lumine.config.get("foo.bar"), { baz: 3, ok: 2 });

      lumine.config.setDefaults("other", { baz: 1 });
      lumine.config.set("other", 7);
      assert.equal(lumine.config.get("other"), 7);

      lumine.config.set("bar.baz", { a: 3 });
      lumine.config.setDefaults("bar", { baz: 7 });
      assert.deepEqual(lumine.config.get("bar.baz"), { a: 3 });
    });

    describe("when a 'sources' option is specified", () => {
      afterEach(() => {
        lumine.project.replace(null);
      });

      it("only retrieves values from the specified sources", () => {
        lumine.config.set("x.y", 1, { scopeSelector: ".foo", source: "a" });
        lumine.config.set("x.y", 2, { scopeSelector: ".foo", source: "b" });
        lumine.config.set("x.y", 3, { scopeSelector: ".foo", source: "c" });
        lumine.config.setSchema("x.y", { type: "integer", default: 4 });

        assert.equal(lumine.config.get("x.y", { sources: ["a"], scope: [".foo"] }), 1);
        assert.equal(lumine.config.get("x.y", { sources: ["b"], scope: [".foo"] }), 2);
        assert.equal(lumine.config.get("x.y", { sources: ["c"], scope: [".foo"] }), 3);
        // Schema defaults never match a specific source. We could potentially add a special "schema" source.
        assert.equal(lumine.config.get("x.y", { sources: ["x"], scope: [".foo"] }), undefined);

        assert.equal(lumine.config.get(null, { sources: ["a"], scope: [".foo"] }).x.y, 1);
      });

      it(`ignores project-specific settings unless specified in the "sources" option`, () => {
        lumine.config.set("x.y", 1);
        lumine.config.set("u.v", 5);

        lumine.project.replace({
          originPath: "TEST",
          paths: lumine.project.getPaths(),
          config: {
            "*": {
              x: {
                y: 4,
              },
            },
          },
        });

        assert.equal(lumine.config.get("x.y", { sources: [lumine.config.mainSource] }), 1);
        assert.equal(
          lumine.config.get("x.y", {
            sources: [lumine.config.mainSource, lumine.config.projectFile],
          }),
          4,
        );

        assert.equal(lumine.config.get("x.y", { sources: [lumine.config.projectFile] }), 4);

        assert.equal(
          lumine.config.get("u.v", {
            sources: [lumine.config.projectFile],
            excludeSources: [lumine.config.mainSource],
          }),
          undefined,
        );
      });
    });

    describe("when an 'excludeSources' option is specified", () => {
      afterEach(() => {
        lumine.project.replace(null);
      });

      it("only retrieves values from the specified sources", () => {
        lumine.config.set("x.y", 0);
        lumine.config.set("x.y", 1, { scopeSelector: ".foo", source: "a" });
        lumine.config.set("x.y", 2, { scopeSelector: ".foo", source: "b" });
        lumine.config.set("x.y", 3, { scopeSelector: ".foo", source: "c" });
        lumine.config.setSchema("x.y", { type: "integer", default: 4 });

        assert.equal(lumine.config.get("x.y", { excludeSources: ["a"], scope: [".foo"] }), 3);
        assert.equal(lumine.config.get("x.y", { excludeSources: ["c"], scope: [".foo"] }), 2);
        assert.equal(
          lumine.config.get("x.y", {
            excludeSources: ["b", "c"],
            scope: [".foo"],
          }),
          1,
        );
        assert.ok(
          lumine.config.get("x.y", {
            excludeSources: ["b", "c", "a"],
            scope: [".foo"],
          }) === 0,
        );
        assert.equal(
          lumine.config.get("x.y", {
            excludeSources: ["b", "c", "a", lumine.config.getUserConfigPath()],
            scope: [".foo"],
          }),
          4,
        );
        assert.equal(
          lumine.config.get("x.y", {
            excludeSources: [lumine.config.getUserConfigPath()],
          }),
          4,
        );
      });

      it("merges project-specific settings with other settings when the keypath is an object", () => {
        lumine.config.set("x.y", 1);
        lumine.config.set("x.z", "fibrinolysis");

        lumine.project.replace({
          originPath: "TEST",
          paths: lumine.project.getPaths(),
          config: {
            "*": {
              x: {
                y: 4,
              },
            },
          },
        });

        // Project-specific settings work fine, as the spec below shows, when
        // the value being retrieved is a primitive. But until recently, Lumine
        // didn't know what to do if the value being retrieved was an object.
        //
        // Imagine asking for _all_ config settings. The non-project-specific
        // lookup returns everything. The project-specific lookup returns only
        // a few overrides. Lumine needs to _blend_ these two objects, but was
        // previously choosing the project-specific lookup just because it
        // wasn't undefined.

        // Here we demonstrate that it now retrieves an object for the given
        // key path at the normal location and applies a project-specific
        // “patch…”
        assert.deepEqual(lumine.config.get("x"), { y: 4, z: "fibrinolysis" });

        // …without any general settings leaking into the project config.
        assert.equal(lumine.config.projectSettings.x.z, undefined);
      });

      it("ignores the project-specific source when 'excludeSources' tells it to", () => {
        lumine.config.set("x.y", 1);

        lumine.project.replace({
          originPath: "TEST",
          paths: lumine.project.getPaths(),
          config: {
            "*": {
              x: {
                y: 4,
              },
            },
          },
        });

        assert.equal(lumine.config.get("x.y"), 4);
        assert.equal(lumine.config.get("x.y", { excludeSources: [lumine.config.projectFile] }), 1);
      });
    });

    describe("when a 'scope' option is given", () => {
      it("returns the property with the most specific scope selector", () => {
        lumine.config.set("foo.bar.baz", 42, {
          scopeSelector: ".source.coffee .string.quoted.double.coffee",
        });
        lumine.config.set("foo.bar.baz", 22, {
          scopeSelector: ".source .string.quoted.double",
        });
        lumine.config.set("foo.bar.baz", 11, { scopeSelector: ".source" });

        assert.equal(
          lumine.config.get("foo.bar.baz", {
            scope: [".source.coffee", ".string.quoted.double.coffee"],
          }),
          42,
        );
        assert.equal(
          lumine.config.get("foo.bar.baz", {
            scope: [".source.js", ".string.quoted.double.js"],
          }),
          22,
        );
        assert.equal(
          lumine.config.get("foo.bar.baz", {
            scope: [".source.js", ".variable.assignment.js"],
          }),
          11,
        );
        assert.equal(lumine.config.get("foo.bar.baz", { scope: [".text"] }), undefined);
      });

      it("favors the most recently added properties in the event of a specificity tie", () => {
        lumine.config.set("foo.bar.baz", 42, {
          scopeSelector: ".source.coffee .string.quoted.single",
        });
        lumine.config.set("foo.bar.baz", 22, {
          scopeSelector: ".source.coffee .string.quoted.double",
        });

        assert.equal(
          lumine.config.get("foo.bar.baz", {
            scope: [".source.coffee", ".string.quoted.single"],
          }),
          42,
        );
        assert.equal(
          lumine.config.get("foo.bar.baz", {
            scope: [".source.coffee", ".string.quoted.single.double"],
          }),
          22,
        );
      });

      describe("when there are global defaults", () =>
        it("falls back to the global when there is no scoped property specified", () => {
          lumine.config.setDefaults("foo", { hasDefault: "ok" });
          assert.equal(
            lumine.config.get("foo.hasDefault", {
              scope: [".source.coffee", ".string.quoted.single"],
            }),
            "ok",
          );
        }));

      describe("when package settings are added after user settings", () =>
        it("returns the user's setting because the user's setting has higher priority", () => {
          lumine.config.set("foo.bar.baz", 100, {
            scopeSelector: ".source.coffee",
          });
          lumine.config.set("foo.bar.baz", 1, {
            scopeSelector: ".source.coffee",
            source: "some-package",
          });
          assert.equal(lumine.config.get("foo.bar.baz", { scope: [".source.coffee"] }), 100);
        }));
    });
  });

  describe(".getAll(keyPath, {scope, sources, excludeSources})", () => {
    it("reads all of the values for a given key-path", () => {
      assert.equal(lumine.config.set("foo", 41), true);
      assert.equal(lumine.config.set("foo", 43, { scopeSelector: ".a .b" }), true);
      assert.equal(lumine.config.set("foo", 42, { scopeSelector: ".a" }), true);
      assert.equal(lumine.config.set("foo", 44, { scopeSelector: ".a .b.c" }), true);

      assert.equal(lumine.config.set("foo", -44, { scopeSelector: ".d" }), true);

      assert.deepEqual(lumine.config.getAll("foo", { scope: [".a", ".b.c"] }), [
        { scopeSelector: ".a .b.c", value: 44 },
        { scopeSelector: ".a .b", value: 43 },
        { scopeSelector: ".a", value: 42 },
        { scopeSelector: "*", value: 41 },
      ]);
    });

    it("includes the schema's default value", () => {
      lumine.config.setSchema("foo", { type: "number", default: 40 });
      assert.equal(lumine.config.set("foo", 43, { scopeSelector: ".a .b" }), true);
      assert.deepEqual(lumine.config.getAll("foo", { scope: [".a", ".b.c"] }), [
        { scopeSelector: ".a .b", value: 43 },
        { scopeSelector: "*", value: 40 },
      ]);
    });
  });

  describe(".set(keyPath, value, {source, scopeSelector})", () => {
    it("allows a key path's value to be written", () => {
      assert.equal(lumine.config.set("foo.bar.baz", 42), true);
      assert.equal(lumine.config.get("foo.bar.baz"), 42);
    });

    it("saves the user's config to disk after it stops changing", async () => {
      lumine.config.set("foo.bar.baz", 42);
      assert.ok(savedSettings.length === 0);
      lumine.config.set("foo.bar.baz", 43);
      assert.ok(savedSettings.length === 0);
      lumine.config.set("foo.bar.baz", 44);
      await conditionPromise(() => savedSettings.length >= 1, "the pending settings write");
      assert.equal(savedSettings.length, 1);
    });

    it("does not save when a non-default 'source' is given", (t) => {
      const requestSave = t.mock.method(lumine.config, "requestSave");
      lumine.config.set("foo.bar.baz", 42, {
        source: "some-other-source",
        scopeSelector: ".a",
      });
      assert.equal(requestSave.mock.callCount(), 0);
      assert.ok(savedSettings.length === 0);
    });

    it("does not allow a 'source' option without a 'scopeSelector'", () => {
      assert.throws(() => lumine.config.set("foo", 1, { source: [".source.ruby"] }));
    });

    describe("when the key-path is null", () =>
      it("sets the root object", () => {
        assert.equal(lumine.config.set(null, { editor: { tabLength: 6 } }), true);
        assert.equal(lumine.config.get("editor.tabLength"), 6);
        assert.equal(
          lumine.config.set(
            null,
            { editor: { tabLength: 8 } },
            {
              scopeSelector: ".source.js",
            },
          ),
          true,
        );
        assert.equal(lumine.config.get("editor.tabLength", { scope: [".source.js"] }), 8);
      }));

    describe("when the value equals the default value", () =>
      it("does not store the value in the user's config", () => {
        lumine.config.setSchema("foo", {
          type: "object",
          properties: {
            same: {
              type: "number",
              default: 1,
            },
            changes: {
              type: "number",
              default: 1,
            },
            sameArray: {
              type: "array",
              default: [1, 2, 3],
            },
            sameObject: {
              type: "object",
              default: { a: 1, b: 2 },
            },
            null: {
              type: "*",
              default: null,
            },
            undefined: {
              type: "*",
              default: undefined,
            },
          },
        });
        assert.equal(lumine.config.settings.foo, undefined);

        lumine.config.set("foo.same", 1);
        lumine.config.set("foo.changes", 2);
        lumine.config.set("foo.sameArray", [1, 2, 3]);
        lumine.config.set("foo.null", undefined);
        lumine.config.set("foo.undefined", null);
        lumine.config.set("foo.sameObject", { b: 2, a: 1 });

        const userConfigPath = lumine.config.getUserConfigPath();

        assert.equal(lumine.config.get("foo.same", { sources: [userConfigPath] }), undefined);

        assert.equal(lumine.config.get("foo.changes"), 2);
        assert.equal(lumine.config.get("foo.changes", { sources: [userConfigPath] }), 2);

        lumine.config.set("foo.changes", 1);
        assert.equal(lumine.config.get("foo.changes", { sources: [userConfigPath] }), undefined);
      }));

    describe("when a 'scopeSelector' is given", () =>
      it("sets the value and overrides the others", () => {
        lumine.config.set("foo.bar.baz", 42, {
          scopeSelector: ".source.coffee .string.quoted.double.coffee",
        });
        lumine.config.set("foo.bar.baz", 22, {
          scopeSelector: ".source .string.quoted.double",
        });
        lumine.config.set("foo.bar.baz", 11, { scopeSelector: ".source" });

        assert.equal(
          lumine.config.get("foo.bar.baz", {
            scope: [".source.coffee", ".string.quoted.double.coffee"],
          }),
          42,
        );

        assert.equal(
          lumine.config.set("foo.bar.baz", 100, {
            scopeSelector: ".source.coffee .string.quoted.double.coffee",
          }),
          true,
        );
        assert.equal(
          lumine.config.get("foo.bar.baz", {
            scope: [".source.coffee", ".string.quoted.double.coffee"],
          }),
          100,
        );
      }));
  });

  describe(".unset(keyPath, {source, scopeSelector})", () => {
    beforeEach(() =>
      lumine.config.setSchema("foo", {
        type: "object",
        properties: {
          bar: {
            type: "object",
            properties: {
              baz: {
                type: "integer",
                default: 0,
              },
              ok: {
                type: "integer",
                default: 0,
              },
            },
          },
          quux: {
            type: "integer",
            default: 0,
          },
        },
      }),
    );

    it("sets the value of the key path to its default", () => {
      lumine.config.setDefaults("a", { b: 3 });
      lumine.config.set("a.b", 4);
      assert.equal(lumine.config.get("a.b"), 4);
      lumine.config.unset("a.b");
      assert.equal(lumine.config.get("a.b"), 3);

      lumine.config.set("a.c", 5);
      assert.equal(lumine.config.get("a.c"), 5);
      lumine.config.unset("a.c");
      assert.equal(lumine.config.get("a.c"), undefined);
    });

    it("removes defaults from a merged setting when their source is unset", () => {
      const { config } = lumine;
      const scopeSelector = ".source.js";
      const scope = ["source.js"];
      config.set(
        "format",
        { whitespace: { indent: 2, trim: true } },
        {
          scopeSelector,
          source: "format-defaults",
        },
      );
      config.set(
        "format",
        { whitespace: { indent: 4 } },
        {
          scopeSelector,
          source: "format-language",
        },
      );
      config.set("format", { wrap: true }, { scopeSelector });

      assert.deepEqual(config.get("format", { scope }), {
        whitespace: { indent: 4, trim: true },
        wrap: true,
      });
      config.unset(null, { source: "format-defaults" });
      assert.deepEqual(config.get("format", { scope }), { whitespace: { indent: 4 }, wrap: true });
      assert.deepEqual(config.get("format", { scope, sources: ["format-language"] }), {
        whitespace: { indent: 4 },
      });
    });

    it("calls ::save()", async () => {
      lumine.config.setDefaults("a", { b: 3 });
      lumine.config.set("a.b", 4);
      savedSettings.length = 0;

      lumine.config.unset("a.c");
      await conditionPromise(() => savedSettings.length >= 1, "the pending settings write");
      assert.equal(savedSettings.length, 1);
    });

    describe("when no 'scopeSelector' is given", () => {
      describe("when a 'source' but no key-path is given", () =>
        it("removes all scoped settings with the given source", () => {
          lumine.config.set("foo.bar.baz", 1, {
            scopeSelector: ".a",
            source: "source-a",
          });
          lumine.config.set("foo.bar.quux", 2, {
            scopeSelector: ".b",
            source: "source-a",
          });
          assert.deepEqual(lumine.config.get("foo.bar", { scope: [".a.b"] }), {
            baz: 1,
            quux: 2,
            ok: 0,
          });

          lumine.config.unset(null, { source: "source-a" });
          assert.deepEqual(lumine.config.get("foo.bar", { scope: [".a"] }), {
            baz: 0,
            ok: 0,
          });
        }));

      describe("when a 'source' and a key-path is given", () =>
        it("removes all scoped settings with the given source and key-path", () => {
          lumine.config.set("foo.bar.baz", 1);
          lumine.config.set("foo.bar.baz", 2, {
            scopeSelector: ".a",
            source: "source-a",
          });
          lumine.config.set("foo.bar.baz", 3, {
            scopeSelector: ".a.b",
            source: "source-b",
          });
          assert.deepEqual(lumine.config.get("foo.bar.baz", { scope: [".a.b"] }), 3);

          lumine.config.unset("foo.bar.baz", { source: "source-b" });
          assert.deepEqual(lumine.config.get("foo.bar.baz", { scope: [".a.b"] }), 2);
          assert.deepEqual(lumine.config.get("foo.bar.baz"), 1);
        }));

      describe("when no 'source' is given", () =>
        it("removes all scoped and unscoped properties for that key-path", () => {
          lumine.config.setDefaults("foo.bar", { baz: 100 });

          lumine.config.set("foo.bar", { baz: 1, ok: 2 }, { scopeSelector: ".a" });
          lumine.config.set("foo.bar", { baz: 11, ok: 12 }, { scopeSelector: ".b" });
          lumine.config.set("foo.bar", { baz: 21, ok: 22 });

          lumine.config.unset("foo.bar.baz");

          assert.equal(lumine.config.get("foo.bar.baz", { scope: [".a"] }), 100);
          assert.equal(lumine.config.get("foo.bar.baz", { scope: [".b"] }), 100);
          assert.equal(lumine.config.get("foo.bar.baz"), 100);

          assert.equal(lumine.config.get("foo.bar.ok", { scope: [".a"] }), 2);
          assert.equal(lumine.config.get("foo.bar.ok", { scope: [".b"] }), 12);
          assert.equal(lumine.config.get("foo.bar.ok"), 22);
        }));
    });

    describe("when a 'scopeSelector' is given", () => {
      it("restores the global default when no scoped default set", () => {
        lumine.config.setDefaults("foo", { bar: { baz: 10 } });
        lumine.config.set("foo.bar.baz", 55, { scopeSelector: ".source.coffee" });
        assert.equal(lumine.config.get("foo.bar.baz", { scope: [".source.coffee"] }), 55);

        lumine.config.unset("foo.bar.baz", { scopeSelector: ".source.coffee" });
        assert.equal(lumine.config.get("foo.bar.baz", { scope: [".source.coffee"] }), 10);
      });

      it("restores the scoped default when a scoped default is set", () => {
        lumine.config.setDefaults("foo", { bar: { baz: 10 } });
        lumine.config.set("foo.bar.baz", 42, {
          scopeSelector: ".source.coffee",
          source: "some-source",
        });
        lumine.config.set("foo.bar.baz", 55, { scopeSelector: ".source.coffee" });
        lumine.config.set("foo.bar.ok", 100, { scopeSelector: ".source.coffee" });
        assert.equal(lumine.config.get("foo.bar.baz", { scope: [".source.coffee"] }), 55);

        lumine.config.unset("foo.bar.baz", { scopeSelector: ".source.coffee" });
        assert.equal(lumine.config.get("foo.bar.baz", { scope: [".source.coffee"] }), 42);
        assert.equal(lumine.config.get("foo.bar.ok", { scope: [".source.coffee"] }), 100);
      });

      it("calls ::save()", async () => {
        lumine.config.setDefaults("foo", { bar: { baz: 10 } });
        lumine.config.set("foo.bar.baz", 55, { scopeSelector: ".source.coffee" });
        savedSettings.length = 0;

        lumine.config.unset("foo.bar.baz", { scopeSelector: ".source.coffee" });
        await conditionPromise(() => savedSettings.length >= 1, "the pending settings write");
        assert.equal(savedSettings.length, 1);
      });

      it("allows removing settings for a specific source and scope selector", () => {
        lumine.config.set("foo.bar.baz", 55, {
          scopeSelector: ".source.coffee",
          source: "source-a",
        });
        lumine.config.set("foo.bar.baz", 65, {
          scopeSelector: ".source.coffee",
          source: "source-b",
        });
        assert.equal(lumine.config.get("foo.bar.baz", { scope: [".source.coffee"] }), 65);

        lumine.config.unset("foo.bar.baz", {
          source: "source-b",
          scopeSelector: ".source.coffee",
        });
        assert.equal(
          lumine.config.get("foo.bar.baz", {
            scope: [".source.coffee", ".string"],
          }),
          55,
        );
      });

      it("allows removing all settings for a specific source", () => {
        lumine.config.set("foo.bar.baz", 55, {
          scopeSelector: ".source.coffee",
          source: "source-a",
        });
        lumine.config.set("foo.bar.baz", 65, {
          scopeSelector: ".source.coffee",
          source: "source-b",
        });
        lumine.config.set("foo.bar.ok", 65, {
          scopeSelector: ".source.coffee",
          source: "source-b",
        });
        assert.equal(lumine.config.get("foo.bar.baz", { scope: [".source.coffee"] }), 65);

        lumine.config.unset(null, {
          source: "source-b",
          scopeSelector: ".source.coffee",
        });
        assert.equal(
          lumine.config.get("foo.bar.baz", {
            scope: [".source.coffee", ".string"],
          }),
          55,
        );
        assert.ok(
          lumine.config.get("foo.bar.ok", {
            scope: [".source.coffee", ".string"],
          }) === 0,
        );
      });

      it("does not call ::save or add a scoped property when no value has been set", () => {
        // see https://github.com/atom/atom/issues/4175
        lumine.config.setDefaults("foo", { bar: { baz: 10 } });
        lumine.config.unset("foo.bar.baz", { scopeSelector: ".source.coffee" });
        assert.equal(lumine.config.get("foo.bar.baz", { scope: [".source.coffee"] }), 10);

        assert.ok(savedSettings.length === 0);

        const scopedProperties =
          lumine.config.scopedSettingsStore.propertiesForSource("user-config");
        assert.equal(scopedProperties[".coffee.source"], undefined);
      });

      it("removes the scoped value when it was the only set value on the object", async () => {
        lumine.config.setDefaults("foo", { bar: { baz: 10 } });
        lumine.config.set("foo.bar.baz", 55, { scopeSelector: ".source.coffee" });
        lumine.config.set("foo.bar.ok", 20, { scopeSelector: ".source.coffee" });
        assert.equal(lumine.config.get("foo.bar.baz", { scope: [".source.coffee"] }), 55);

        await conditionPromise(() => savedSettings.length >= 1, "the pending settings write");

        savedSettings.length = 0;

        lumine.config.unset("foo.bar.baz", { scopeSelector: ".source.coffee" });
        assert.equal(lumine.config.get("foo.bar.baz", { scope: [".source.coffee"] }), 10);
        assert.equal(lumine.config.get("foo.bar.ok", { scope: [".source.coffee"] }), 20);

        await conditionPromise(() => savedSettings.length >= 1, "the pending settings write");

        assert.deepEqual(savedSettings[0][".coffee.source"], {
          foo: {
            bar: {
              ok: 20,
            },
          },
        });

        lumine.config.unset("foo.bar.ok", { scopeSelector: ".source.coffee" });

        await conditionPromise(() => savedSettings.length >= 2, "the pending settings write");

        assert.equal(savedSettings.length, 2);
        assert.equal(savedSettings[1][".coffee.source"], undefined);
      });

      it("does not call ::save when the value is already at the default", async (t) => {
        const requestSave = t.mock.method(lumine.config, "requestSave");
        lumine.config.setDefaults("foo", { bar: { baz: 10 } });
        lumine.config.set("foo.bar.baz", 55);
        await conditionPromise(() => savedSettings.length >= 1, "the pending settings write");
        savedSettings.length = 0;

        lumine.config.unset("foo.bar.ok", { scopeSelector: ".source.coffee" });
        assert.equal(requestSave.mock.callCount(), 1);
        assert.ok(savedSettings.length === 0);
        assert.equal(lumine.config.get("foo.bar.baz", { scope: [".source.coffee"] }), 55);
      });
    });
  });

  describe(".onDidChange(keyPath, {scope})", () => {
    let observeHandler = [];

    describe("when a keyPath is specified", () => {
      beforeEach((testContext) => {
        observeHandler = testContext.mock.fn();
        lumine.config.set("foo.bar.baz", "value 1");
        lumine.config.onDidChange("foo.bar.baz", observeHandler);
      });

      it("does not fire the given callback with the current value at the keypath", () =>
        assert.ok(!(observeHandler.mock.callCount() > 0)));

      it("fires the callback every time the observed value changes", () => {
        lumine.config.set("foo.bar.baz", "value 2");
        assert.ok(
          calledWith(observeHandler, {
            newValue: "value 2",
            oldValue: "value 1",
          }),
        );
        observeHandler.mock.resetCalls();
        observeHandler.mock.mockImplementation(() => {
          throw new Error("oops");
        });
        assert.throws(
          () => lumine.config.set("foo.bar.baz", "value 1"),
          (error) => error instanceof Error && error.message === "oops",
        );
        assert.ok(
          calledWith(observeHandler, {
            newValue: "value 1",
            oldValue: "value 2",
          }),
        );
        observeHandler.mock.resetCalls();

        // Regression: exception in earlier handler shouldn't put observer
        // into a bad state.
        lumine.config.set("something.else", "new value");
        assert.ok(!(observeHandler.mock.callCount() > 0));
      });
    });

    describe("when a keyPath is not specified", () => {
      beforeEach((testContext) => {
        observeHandler = testContext.mock.fn();
        lumine.config.set("foo.bar.baz", "value 1");
        lumine.config.onDidChange(observeHandler);
      });

      it("does not fire the given callback initially", () =>
        assert.ok(!(observeHandler.mock.callCount() > 0)));

      it("fires the callback every time any value changes", () => {
        observeHandler.mock.resetCalls(); // clear the initial call
        lumine.config.set("foo.bar.baz", "value 2");
        assert.ok(observeHandler.mock.callCount() > 0);
        assert.equal(observeHandler.mock.calls.at(-1).arguments[0].newValue.foo.bar.baz, "value 2");
        assert.equal(observeHandler.mock.calls.at(-1).arguments[0].oldValue.foo.bar.baz, "value 1");

        observeHandler.mock.resetCalls();
        lumine.config.set("foo.bar.baz", "value 1");
        assert.ok(observeHandler.mock.callCount() > 0);
        assert.equal(observeHandler.mock.calls.at(-1).arguments[0].newValue.foo.bar.baz, "value 1");
        assert.equal(observeHandler.mock.calls.at(-1).arguments[0].oldValue.foo.bar.baz, "value 2");

        observeHandler.mock.resetCalls();
        lumine.config.set("foo.bar.int", 1);
        assert.ok(observeHandler.mock.callCount() > 0);
        assert.equal(observeHandler.mock.calls.at(-1).arguments[0].newValue.foo.bar.int, 1);
        assert.equal(observeHandler.mock.calls.at(-1).arguments[0].oldValue.foo.bar.int, undefined);
      });
    });

    describe("when a 'scope' is given", () =>
      it("calls the supplied callback when the value at the descriptor/keypath changes", (testContext) => {
        const changeSpy = testContext.mock.fn();
        lumine.config.onDidChange(
          "foo.bar.baz",
          { scope: [".source.coffee", ".string.quoted.double.coffee"] },
          changeSpy,
        );

        lumine.config.set("foo.bar.baz", 12);
        assert.ok(
          calledWith(changeSpy, {
            oldValue: undefined,
            newValue: 12,
          }),
        );
        changeSpy.mock.resetCalls();

        lumine.config.set("foo.bar.baz", 22, {
          scopeSelector: ".source .string.quoted.double",
          source: "a",
        });
        assert.ok(calledWith(changeSpy, { oldValue: 12, newValue: 22 }));
        changeSpy.mock.resetCalls();

        lumine.config.set("foo.bar.baz", 42, {
          scopeSelector: ".source.coffee .string.quoted.double.coffee",
          source: "b",
        });
        assert.ok(calledWith(changeSpy, { oldValue: 22, newValue: 42 }));
        changeSpy.mock.resetCalls();

        lumine.config.unset(null, {
          scopeSelector: ".source.coffee .string.quoted.double.coffee",
          source: "b",
        });
        assert.ok(calledWith(changeSpy, { oldValue: 42, newValue: 22 }));
        changeSpy.mock.resetCalls();

        lumine.config.unset(null, {
          scopeSelector: ".source .string.quoted.double",
          source: "a",
        });
        assert.ok(calledWith(changeSpy, { oldValue: 22, newValue: 12 }));
        changeSpy.mock.resetCalls();

        lumine.config.set("foo.bar.baz", undefined);
        assert.ok(
          calledWith(changeSpy, {
            oldValue: 12,
            newValue: undefined,
          }),
        );
        changeSpy.mock.resetCalls();
      }));
  });

  describe(".observe(keyPath, {scope})", () => {
    let [observeHandler, observeSubscription] = [];

    beforeEach((testContext) => {
      observeHandler = testContext.mock.fn();
      lumine.config.set("foo.bar.baz", "value 1");
      observeSubscription = lumine.config.observe("foo.bar.baz", observeHandler);
    });

    it("fires the given callback with the current value at the keypath", () =>
      assert.ok(calledWith(observeHandler, "value 1")));

    it("fires the callback every time the observed value changes", async () => {
      observeHandler.mock.resetCalls(); // clear the initial call
      lumine.config.set("foo.bar.baz", "value 2");
      assert.ok(calledWith(observeHandler, "value 2"));

      observeHandler.mock.resetCalls();
      lumine.config.set("foo.bar.baz", "value 1");
      assert.ok(calledWith(observeHandler, "value 1"));
      await conditionPromise(() => savedSettings.length >= 1, "the pending settings write");

      observeHandler.mock.resetCalls();
      lumine.config.resetUserSettings({ foo: {} });
      assert.ok(calledWith(observeHandler, undefined));
    });

    it("fires the callback when the observed value is deleted", () => {
      observeHandler.mock.resetCalls(); // clear the initial call
      lumine.config.set("foo.bar.baz", undefined);
      assert.ok(calledWith(observeHandler, undefined));
    });

    it("fires the callback when the full key path goes into and out of existence", () => {
      observeHandler.mock.resetCalls(); // clear the initial call
      lumine.config.set("foo.bar", undefined);
      assert.ok(calledWith(observeHandler, undefined));

      observeHandler.mock.resetCalls();
      lumine.config.set("foo.bar.baz", "i'm back");
      assert.ok(calledWith(observeHandler, "i'm back"));
    });

    it("does not fire the callback once the subscription is disposed", () => {
      observeHandler.mock.resetCalls(); // clear the initial call
      observeSubscription.dispose();
      lumine.config.set("foo.bar.baz", "value 2");
      assert.ok(!(observeHandler.mock.callCount() > 0));
    });

    it("does not fire the callback for a similarly named keyPath", (testContext) => {
      const bazCatHandler = testContext.mock.fn();
      observeSubscription = lumine.config.observe("foo.bar.bazCat", bazCatHandler);

      bazCatHandler.mock.resetCalls();
      lumine.config.set("foo.bar.baz", "value 10");
      assert.ok(!(bazCatHandler.mock.callCount() > 0));
    });

    describe("when a 'scope' is given", () => {
      let otherHandler = null;

      beforeEach((testContext) => {
        observeSubscription.dispose();
        otherHandler = testContext.mock.fn();
      });

      it("allows settings to be observed in a specific scope", () => {
        lumine.config.observe("foo.bar.baz", { scope: [".some.scope"] }, observeHandler);
        lumine.config.observe("foo.bar.baz", { scope: [".another.scope"] }, otherHandler);

        lumine.config.set("foo.bar.baz", "value 2", { scopeSelector: ".some" });
        assert.ok(calledWith(observeHandler, "value 2"));
        assert.ok(!calledWith(otherHandler, "value 2"));
      });

      it("calls the callback when properties with more specific selectors are removed", (testContext) => {
        const changeSpy = testContext.mock.fn();
        lumine.config.observe(
          "foo.bar.baz",
          { scope: [".source.coffee", ".string.quoted.double.coffee"] },
          changeSpy,
        );
        assert.ok(calledWith(changeSpy, "value 1"));
        changeSpy.mock.resetCalls();

        lumine.config.set("foo.bar.baz", 12);
        assert.ok(calledWith(changeSpy, 12));
        changeSpy.mock.resetCalls();

        lumine.config.set("foo.bar.baz", 22, {
          scopeSelector: ".source .string.quoted.double",
          source: "a",
        });
        assert.ok(calledWith(changeSpy, 22));
        changeSpy.mock.resetCalls();

        lumine.config.set("foo.bar.baz", 42, {
          scopeSelector: ".source.coffee .string.quoted.double.coffee",
          source: "b",
        });
        assert.ok(calledWith(changeSpy, 42));
        changeSpy.mock.resetCalls();

        lumine.config.unset(null, {
          scopeSelector: ".source.coffee .string.quoted.double.coffee",
          source: "b",
        });
        assert.ok(calledWith(changeSpy, 22));
        changeSpy.mock.resetCalls();

        lumine.config.unset(null, {
          scopeSelector: ".source .string.quoted.double",
          source: "a",
        });
        assert.ok(calledWith(changeSpy, 12));
        changeSpy.mock.resetCalls();

        lumine.config.set("foo.bar.baz", undefined);
        assert.ok(calledWith(changeSpy, undefined));
        changeSpy.mock.resetCalls();
      });
    });
  });

  describe(".transact(callback)", () => {
    let changeSpy = null;

    beforeEach((testContext) => {
      changeSpy = testContext.mock.fn();
      lumine.config.onDidChange("foo.bar.baz", changeSpy);
    });

    it("allows only one change event for the duration of the given callback", () => {
      lumine.config.transact(() => {
        lumine.config.set("foo.bar.baz", 1);
        lumine.config.set("foo.bar.baz", 2);
        lumine.config.set("foo.bar.baz", 3);
      });

      assert.equal(changeSpy.mock.callCount(), 1);
      assert.deepEqual(changeSpy.mock.calls[0].arguments[0], {
        newValue: 3,
        oldValue: undefined,
      });
    });

    it("does not emit an event if no changes occur while paused", () => {
      lumine.config.transact(() => {});
      assert.ok(!(changeSpy.mock.callCount() > 0));
    });
  });

  describe(".transactAsync(callback)", () => {
    let changeSpy = null;

    beforeEach((testContext) => {
      changeSpy = testContext.mock.fn();
      lumine.config.onDidChange("foo.bar.baz", changeSpy);
    });

    it("allows only one change event for the duration of the given promise if it gets resolved", async () => {
      let promiseResult;
      const transactionPromise = lumine.config.transactAsync(() => {
        lumine.config.set("foo.bar.baz", 1);
        lumine.config.set("foo.bar.baz", 2);
        lumine.config.set("foo.bar.baz", 3);
        return Promise.resolve("a result");
      });

      promiseResult = await transactionPromise;

      assert.equal(promiseResult, "a result");
      assert.equal(changeSpy.mock.callCount(), 1);
      assert.deepEqual(changeSpy.mock.calls[0].arguments[0], {
        newValue: 3,
        oldValue: undefined,
      });
    });

    it("allows only one change event for the duration of the given promise if it gets rejected", async () => {
      let promiseError = null;
      const transactionPromise = lumine.config.transactAsync(() => {
        lumine.config.set("foo.bar.baz", 1);
        lumine.config.set("foo.bar.baz", 2);
        lumine.config.set("foo.bar.baz", 3);
        return Promise.reject(new Error("an error"));
      });

      await transactionPromise.catch((error) => {
        promiseError = error;
      });

      assert.equal(promiseError.message, "an error");
      assert.equal(changeSpy.mock.callCount(), 1);
      assert.deepEqual(changeSpy.mock.calls[0].arguments[0], {
        newValue: 3,
        oldValue: undefined,
      });
    });

    it("allows only one change event even when the given callback throws", async () => {
      const error = new Error("Oops!");
      let promiseError = null;
      const transactionPromise = lumine.config.transactAsync(() => {
        lumine.config.set("foo.bar.baz", 1);
        lumine.config.set("foo.bar.baz", 2);
        lumine.config.set("foo.bar.baz", 3);
        throw error;
      });

      await transactionPromise.catch((e) => {
        promiseError = e;
      });

      assert.equal(promiseError, error);
      assert.equal(changeSpy.mock.callCount(), 1);
      assert.deepEqual(changeSpy.mock.calls[0].arguments[0], {
        newValue: 3,
        oldValue: undefined,
      });
    });
  });

  describe(".getSources()", () => {
    it("returns an array of all of the config's source names", () => {
      assert.deepEqual(lumine.config.getSources(), []);

      lumine.config.set("a.b", 1, { scopeSelector: ".x1", source: "source-1" });
      lumine.config.set("a.c", 1, { scopeSelector: ".x1", source: "source-1" });
      lumine.config.set("a.b", 2, { scopeSelector: ".x2", source: "source-2" });
      lumine.config.set("a.b", 1, { scopeSelector: ".x3", source: "source-3" });

      assert.deepEqual(lumine.config.getSources(), ["source-1", "source-2", "source-3"]);
    });
  });

  describe(".save()", () => {
    it("calls the save callback with any non-default properties", () => {
      lumine.config.set("a.b.c", 1);
      lumine.config.set("a.b.d", 2);
      lumine.config.set("x.y.z", 3);
      lumine.config.setDefaults("a.b", { e: 4, f: 5 });

      lumine.config.save();
      assert.deepEqual(savedSettings, [{ "*": lumine.config.settings }]);
    });

    it("serializes properties in alphabetical order", () => {
      lumine.config.set("foo", 1);
      lumine.config.set("bar", 2);
      lumine.config.set("baz.foo", 3);
      lumine.config.set("baz.bar", 4);

      savedSettings.length = 0;
      lumine.config.save();

      const writtenConfig = savedSettings[0];
      assert.deepEqual(writtenConfig, { "*": lumine.config.settings });

      let expectedKeys = ["bar", "baz", "foo"];
      let foundKeys = [];
      for (const key in writtenConfig["*"]) {
        if (expectedKeys.includes(key)) {
          foundKeys.push(key);
        }
      }
      assert.deepEqual(foundKeys, expectedKeys);
      expectedKeys = ["bar", "foo"];
      foundKeys = [];
      for (const key in writtenConfig["*"]["baz"]) {
        if (expectedKeys.includes(key)) {
          foundKeys.push(key);
        }
      }
      assert.deepEqual(foundKeys, expectedKeys);
    });

    describe("when scoped settings are defined", () => {
      it("serializes any explicitly set config settings", () => {
        lumine.config.set("foo.bar", "ruby", { scopeSelector: ".source.ruby" });
        lumine.config.set("foo.omg", "wow", { scopeSelector: ".source.ruby" });
        lumine.config.set("foo.bar", "coffee", {
          scopeSelector: ".source.coffee",
        });

        savedSettings.length = 0;
        lumine.config.save();

        const writtenConfig = savedSettings[0];
        assert.deepEqual(writtenConfig, {
          "*": lumine.config.settings,
          ".ruby.source": {
            foo: {
              bar: "ruby",
              omg: "wow",
            },
          },
          ".coffee.source": {
            foo: {
              bar: "coffee",
            },
          },
        });
      });
    });
  });

  describe(".resetUserSettings()", () => {
    beforeEach(() => {
      lumine.config.setSchema("foo", {
        type: "object",
        properties: {
          bar: {
            type: "string",
            default: "def",
          },
          int: {
            type: "integer",
            default: 12,
          },
        },
      });
    });

    describe("when the config file contains scoped settings", () => {
      it("updates the config data based on the file contents", () => {
        lumine.config.resetUserSettings({
          "*": {
            foo: {
              bar: "baz",
            },
          },

          ".source.ruby": {
            foo: {
              bar: "more-specific",
            },
          },
        });
        assert.equal(lumine.config.get("foo.bar"), "baz");
        assert.equal(lumine.config.get("foo.bar", { scope: [".source.ruby"] }), "more-specific");
      });
    });

    describe("when the config file does not conform to the schema", () => {
      it("validates and does not load the incorrect values", () => {
        lumine.config.resetUserSettings({
          "*": {
            foo: {
              bar: "omg",
              int: "baz",
            },
          },
          ".source.ruby": {
            foo: {
              bar: "scoped",
              int: "nope",
            },
          },
        });
        assert.equal(lumine.config.get("foo.int"), 12);
        assert.equal(lumine.config.get("foo.bar"), "omg");
        assert.equal(lumine.config.get("foo.int", { scope: [".source.ruby"] }), 12);
        assert.equal(lumine.config.get("foo.bar", { scope: [".source.ruby"] }), "scoped");
      });
    });

    it("updates the config data based on the file contents", () => {
      lumine.config.resetUserSettings({ foo: { bar: "baz" } });
      assert.equal(lumine.config.get("foo.bar"), "baz");
    });

    it("notifies observers for updated keypaths on load", (testContext) => {
      const observeHandler = testContext.mock.fn();
      lumine.config.observe("foo.bar", observeHandler);
      lumine.config.resetUserSettings({ foo: { bar: "baz" } });
      assert.ok(calledWith(observeHandler, "baz"));
    });

    describe("when the config file contains values that do not adhere to the schema", () => {
      it("updates the only the settings that have values matching the schema", () => {
        lumine.config.resetUserSettings({
          foo: {
            bar: "baz",
            int: "bad value",
          },
        });
        assert.equal(lumine.config.get("foo.bar"), "baz");
        assert.equal(lumine.config.get("foo.int"), 12);
        assert.ok(console.warn.mock.callCount() > 0);
        assert.ok(console.warn.mock.calls.at(-1).arguments[0].includes("foo.int"));
      });
    });

    it("does not fire a change event for paths that did not change", (testContext) => {
      lumine.config.resetUserSettings({
        foo: { bar: "baz", int: 3 },
      });

      const noChangeSpy = testContext.mock.fn();
      lumine.config.onDidChange("foo.bar", noChangeSpy);

      lumine.config.resetUserSettings({
        foo: { bar: "baz", int: 4 },
      });

      assert.ok(!(noChangeSpy.mock.callCount() > 0));
      assert.equal(lumine.config.get("foo.bar"), "baz");
      assert.equal(lumine.config.get("foo.int"), 4);
    });

    it("does not fire a change event for paths whose non-primitive values did not change", (testContext) => {
      lumine.config.setSchema("foo.bar", {
        type: "array",
        items: {
          type: "string",
        },
      });

      lumine.config.resetUserSettings({
        foo: { bar: ["baz", "quux"], int: 2 },
      });

      const noChangeSpy = testContext.mock.fn();
      lumine.config.onDidChange("foo.bar", noChangeSpy);

      lumine.config.resetUserSettings({
        foo: { bar: ["baz", "quux"], int: 2 },
      });

      assert.ok(!(noChangeSpy.mock.callCount() > 0));
      assert.deepEqual(lumine.config.get("foo.bar"), ["baz", "quux"]);
    });

    describe("when a setting with a default is removed", () => {
      it("resets the setting back to the default", () => {
        lumine.config.resetUserSettings({
          foo: { bar: ["baz", "quux"], int: 2 },
        });

        const events = [];
        lumine.config.onDidChange("foo.int", (event) => events.push(event));

        lumine.config.resetUserSettings({
          foo: { bar: ["baz", "quux"] },
        });

        assert.equal(events.length, 1);
        assert.deepEqual(events[0], { oldValue: 2, newValue: 12 });
      });
    });

    it("keeps all the global scope settings after overriding one", async () => {
      lumine.config.resetUserSettings({
        "*": {
          foo: {
            bar: "baz",
            int: 99,
          },
        },
      });

      lumine.config.set("foo.int", 50, { scopeSelector: "*" });

      await conditionPromise(() => savedSettings.length >= 1, "the pending settings write");

      assert.deepEqual(savedSettings[0]["*"].foo, {
        bar: "baz",
        int: 50,
      });
      assert.deepEqual(lumine.config.get("foo.int", { scope: ["*"] }), 50);
      assert.deepEqual(lumine.config.get("foo.bar", { scope: ["*"] }), "baz");
      assert.deepEqual(lumine.config.get("foo.int"), 50);
    });
  });

  describe(".pushAtKeyPath(keyPath, value)", () => {
    it("pushes the given value to the array at the key path and updates observers", (testContext) => {
      lumine.config.set("foo.bar.baz", ["a"]);
      const observeHandler = testContext.mock.fn();
      lumine.config.observe("foo.bar.baz", observeHandler);
      observeHandler.mock.resetCalls();

      assert.equal(lumine.config.pushAtKeyPath("foo.bar.baz", "b"), 2);
      assert.deepEqual(lumine.config.get("foo.bar.baz"), ["a", "b"]);
      assert.ok(calledWith(observeHandler, lumine.config.get("foo.bar.baz")));
    });
  });

  describe(".unshiftAtKeyPath(keyPath, value)", () => {
    it("unshifts the given value to the array at the key path and updates observers", (testContext) => {
      lumine.config.set("foo.bar.baz", ["b"]);
      const observeHandler = testContext.mock.fn();
      lumine.config.observe("foo.bar.baz", observeHandler);
      observeHandler.mock.resetCalls();

      assert.equal(lumine.config.unshiftAtKeyPath("foo.bar.baz", "a"), 2);
      assert.deepEqual(lumine.config.get("foo.bar.baz"), ["a", "b"]);
      assert.ok(calledWith(observeHandler, lumine.config.get("foo.bar.baz")));
    });
  });

  describe(".removeAtKeyPath(keyPath, value)", () => {
    it("removes the given value from the array at the key path and updates observers", (testContext) => {
      lumine.config.set("foo.bar.baz", ["a", "b", "c"]);
      const observeHandler = testContext.mock.fn();
      lumine.config.observe("foo.bar.baz", observeHandler);
      observeHandler.mock.resetCalls();

      assert.deepEqual(lumine.config.removeAtKeyPath("foo.bar.baz", "b"), ["a", "c"]);
      assert.deepEqual(lumine.config.get("foo.bar.baz"), ["a", "c"]);
      assert.ok(calledWith(observeHandler, lumine.config.get("foo.bar.baz")));
    });
  });

  describe(".setDefaults(keyPath, defaults)", () => {
    it("assigns any previously-unassigned keys to the object at the key path", () => {
      lumine.config.set("foo.bar.baz", { a: 1 });
      lumine.config.setDefaults("foo.bar.baz", { a: 2, b: 3, c: 4 });
      assert.equal(lumine.config.get("foo.bar.baz.a"), 1);
      assert.equal(lumine.config.get("foo.bar.baz.b"), 3);
      assert.equal(lumine.config.get("foo.bar.baz.c"), 4);

      lumine.config.setDefaults("foo.quux", { x: 0, y: 1 });
      assert.ok(lumine.config.get("foo.quux.x") === 0);
      assert.equal(lumine.config.get("foo.quux.y"), 1);
    });

    it("emits an updated event", (testContext) => {
      const updatedCallback = testContext.mock.fn();
      lumine.config.onDidChange("foo.bar.baz.a", updatedCallback);
      assert.ok(updatedCallback.mock.callCount() === 0);
      lumine.config.setDefaults("foo.bar.baz", { a: 2 });
      assert.equal(updatedCallback.mock.callCount(), 1);
    });
  });

  describe(".setSchema(keyPath, schema)", () => {
    it("creates a properly nested schema", () => {
      const schema = {
        type: "object",
        properties: {
          anInt: {
            type: "integer",
            default: 12,
          },
        },
      };

      lumine.config.setSchema("foo.bar", schema);

      assert.deepEqual(lumine.config.getSchema("foo"), {
        type: "object",
        properties: {
          bar: {
            type: "object",
            properties: {
              anInt: {
                type: "integer",
                default: 12,
              },
            },
          },
        },
      });
    });

    it("preserves and validates scope resolution metadata", () => {
      lumine.config.setSchema("foo.bar", {
        type: "object",
        properties: {
          explicitBase: { type: "boolean", scopeResolution: "base" },
          contextual: { type: "boolean", scopeResolution: "grammar" },
        },
      });
      assert.equal(lumine.config.getSchema("foo.bar").scopeResolution, undefined);
      assert.equal(lumine.config.getSchema("foo.bar.explicitBase").scopeResolution, "base");
      assert.equal(lumine.config.getSchema("foo.bar.contextual").scopeResolution, "grammar");
      assert.throws(
        () =>
          lumine.config.setSchema("foo.invalid", {
            type: "object",
            properties: {
              setting: { type: "boolean", scopeResolution: "sometimes" },
            },
          }),
        (error) => error instanceof Error && /scopeResolution must be/.test(error.message),
      );
    });

    it("sets defaults specified by the schema", () => {
      const schema = {
        type: "object",
        properties: {
          anInt: {
            type: "integer",
            default: 12,
          },
          anObject: {
            type: "object",
            properties: {
              nestedInt: {
                type: "integer",
                default: 24,
              },
              nestedObject: {
                type: "object",
                properties: {
                  superNestedInt: {
                    type: "integer",
                    default: 36,
                  },
                },
              },
            },
          },
        },
      };

      lumine.config.setSchema("foo.bar", schema);
      assert.equal(lumine.config.get("foo.bar.anInt"), 12);
      assert.deepEqual(lumine.config.get("foo.bar.anObject"), {
        nestedInt: 24,
        nestedObject: {
          superNestedInt: 36,
        },
      });

      assert.deepEqual(lumine.config.get("foo"), {
        bar: {
          anInt: 12,
          anObject: {
            nestedInt: 24,
            nestedObject: {
              superNestedInt: 36,
            },
          },
        },
      });
      lumine.config.set("foo.bar.anObject.nestedObject.superNestedInt", 37);
      assert.deepEqual(lumine.config.get("foo"), {
        bar: {
          anInt: 12,
          anObject: {
            nestedInt: 24,
            nestedObject: {
              superNestedInt: 37,
            },
          },
        },
      });
    });

    it("can set a non-object schema", () => {
      const schema = {
        type: "integer",
        default: 12,
      };

      lumine.config.setSchema("foo.bar.anInt", schema);
      assert.equal(lumine.config.get("foo.bar.anInt"), 12);
      assert.deepEqual(lumine.config.getSchema("foo.bar.anInt"), {
        type: "integer",
        default: 12,
      });
    });

    it("allows the schema to be retrieved via ::getSchema", () => {
      const schema = {
        type: "object",
        properties: {
          anInt: {
            type: "integer",
            default: 12,
          },
        },
      };

      lumine.config.setSchema("foo.bar", schema);

      assert.deepEqual(lumine.config.getSchema("foo.bar"), {
        type: "object",
        properties: {
          anInt: {
            type: "integer",
            default: 12,
          },
        },
      });

      assert.deepEqual(lumine.config.getSchema("foo.bar.anInt"), {
        type: "integer",
        default: 12,
      });

      assert.deepEqual(lumine.config.getSchema("foo.baz"), { type: "any" });
      assert.equal(lumine.config.getSchema("foo.bar.anInt.baz"), null);
    });

    it("respects the schema for scoped settings", () => {
      const schema = {
        type: "string",
        default: "ok",
        scopes: {
          ".source.js": {
            default: "omg",
          },
        },
      };
      lumine.config.setSchema("foo.bar.str", schema);

      assert.equal(lumine.config.get("foo.bar.str"), "ok");
      assert.equal(lumine.config.get("foo.bar.str", { scope: [".source.js"] }), "omg");
      assert.equal(lumine.config.get("foo.bar.str", { scope: [".source.coffee"] }), "ok");
    });

    describe("when a schema is added after config values have been set", () => {
      let schema = null;
      beforeEach(() => {
        schema = {
          type: "object",
          properties: {
            int: {
              type: "integer",
              default: 2,
            },
            str: {
              type: "string",
              default: "def",
            },
          },
        };
      });

      it("respects the new schema when values are set", () => {
        assert.equal(lumine.config.set("foo.bar.str", "global"), true);
        assert.equal(
          lumine.config.set("foo.bar.str", "scoped", {
            scopeSelector: ".source.js",
          }),
          true,
        );
        assert.equal(lumine.config.get("foo.bar.str"), "global");
        assert.equal(lumine.config.get("foo.bar.str", { scope: [".source.js"] }), "scoped");

        assert.equal(lumine.config.set("foo.bar.noschema", "nsGlobal"), true);
        assert.equal(
          lumine.config.set("foo.bar.noschema", "nsScoped", {
            scopeSelector: ".source.js",
          }),
          true,
        );
        assert.equal(lumine.config.get("foo.bar.noschema"), "nsGlobal");
        assert.equal(lumine.config.get("foo.bar.noschema", { scope: [".source.js"] }), "nsScoped");

        assert.equal(lumine.config.set("foo.bar.int", "nope"), true);
        assert.equal(
          lumine.config.set("foo.bar.int", "notanint", {
            scopeSelector: ".source.js",
          }),
          true,
        );
        assert.equal(
          lumine.config.set("foo.bar.int", 23, {
            scopeSelector: ".source.coffee",
          }),
          true,
        );
        assert.equal(lumine.config.get("foo.bar.int"), "nope");
        assert.equal(lumine.config.get("foo.bar.int", { scope: [".source.js"] }), "notanint");
        assert.equal(lumine.config.get("foo.bar.int", { scope: [".source.coffee"] }), 23);

        lumine.config.setSchema("foo.bar", schema);

        assert.equal(lumine.config.get("foo.bar.str"), "global");
        assert.equal(lumine.config.get("foo.bar.str", { scope: [".source.js"] }), "scoped");
        assert.equal(lumine.config.get("foo.bar.noschema"), "nsGlobal");
        assert.equal(lumine.config.get("foo.bar.noschema", { scope: [".source.js"] }), "nsScoped");

        assert.equal(lumine.config.get("foo.bar.int"), 2);
        assert.equal(lumine.config.get("foo.bar.int", { scope: [".source.js"] }), 2);
        assert.equal(lumine.config.get("foo.bar.int", { scope: [".source.coffee"] }), 23);
      });

      it("sets all values that adhere to the schema", () => {
        assert.equal(lumine.config.set("foo.bar.int", 10), true);
        assert.equal(lumine.config.set("foo.bar.int", 15, { scopeSelector: ".source.js" }), true);
        assert.equal(
          lumine.config.set("foo.bar.int", 23, {
            scopeSelector: ".source.coffee",
          }),
          true,
        );
        assert.equal(lumine.config.get("foo.bar.int"), 10);
        assert.equal(lumine.config.get("foo.bar.int", { scope: [".source.js"] }), 15);
        assert.equal(lumine.config.get("foo.bar.int", { scope: [".source.coffee"] }), 23);

        lumine.config.setSchema("foo.bar", schema);

        assert.equal(lumine.config.get("foo.bar.int"), 10);
        assert.equal(lumine.config.get("foo.bar.int", { scope: [".source.js"] }), 15);
        assert.equal(lumine.config.get("foo.bar.int", { scope: [".source.coffee"] }), 23);
      });
    });

    describe('when the value has an "integer" type', () => {
      beforeEach(() => {
        const schema = {
          type: "integer",
          default: 12,
        };
        lumine.config.setSchema("foo.bar.anInt", schema);
      });

      it("coerces a string to an int", () => {
        lumine.config.set("foo.bar.anInt", "123");
        assert.equal(lumine.config.get("foo.bar.anInt"), 123);
      });

      it("does not allow infinity", () => {
        lumine.config.set("foo.bar.anInt", Infinity);
        assert.equal(lumine.config.get("foo.bar.anInt"), 12);
      });

      it("coerces a float to an int", () => {
        lumine.config.set("foo.bar.anInt", 12.3);
        assert.equal(lumine.config.get("foo.bar.anInt"), 12);
      });

      it("will not set non-integers", () => {
        lumine.config.set("foo.bar.anInt", null);
        assert.equal(lumine.config.get("foo.bar.anInt"), 12);

        lumine.config.set("foo.bar.anInt", "nope");
        assert.equal(lumine.config.get("foo.bar.anInt"), 12);
      });

      describe("when the minimum and maximum keys are used", () => {
        beforeEach(() => {
          const schema = {
            type: "integer",
            minimum: 10,
            maximum: 20,
            default: 12,
          };
          lumine.config.setSchema("foo.bar.anInt", schema);
        });

        it("keeps the specified value within the specified range", () => {
          lumine.config.set("foo.bar.anInt", "123");
          assert.equal(lumine.config.get("foo.bar.anInt"), 20);

          lumine.config.set("foo.bar.anInt", "1");
          assert.equal(lumine.config.get("foo.bar.anInt"), 10);
        });
      });
    });

    describe('when the value has an "integer" and "string" type', () => {
      beforeEach(() => {
        const schema = {
          type: ["integer", "string"],
          default: 12,
        };
        lumine.config.setSchema("foo.bar.anInt", schema);
      });

      it("can coerce an int, and fallback to a string", () => {
        lumine.config.set("foo.bar.anInt", "123");
        assert.equal(lumine.config.get("foo.bar.anInt"), 123);

        lumine.config.set("foo.bar.anInt", "cats");
        assert.equal(lumine.config.get("foo.bar.anInt"), "cats");
      });
    });

    describe('when the value has an "string" and "boolean" type', () => {
      beforeEach(() => {
        const schema = {
          type: ["string", "boolean"],
          default: "def",
        };
        lumine.config.setSchema("foo.bar", schema);
      });

      it("can set a string, a boolean, and revert back to the default", () => {
        lumine.config.set("foo.bar", "ok");
        assert.equal(lumine.config.get("foo.bar"), "ok");

        lumine.config.set("foo.bar", false);
        assert.equal(lumine.config.get("foo.bar"), false);

        lumine.config.set("foo.bar", undefined);
        assert.equal(lumine.config.get("foo.bar"), "def");
      });
    });

    describe('when the value has a "number" type', () => {
      beforeEach(() => {
        const schema = {
          type: "number",
          default: 12.1,
        };
        lumine.config.setSchema("foo.bar.aFloat", schema);
      });

      it("coerces a string to a float", () => {
        lumine.config.set("foo.bar.aFloat", "12.23");
        assert.equal(lumine.config.get("foo.bar.aFloat"), 12.23);
      });

      it("will not set non-numbers", () => {
        lumine.config.set("foo.bar.aFloat", null);
        assert.equal(lumine.config.get("foo.bar.aFloat"), 12.1);

        lumine.config.set("foo.bar.aFloat", "nope");
        assert.equal(lumine.config.get("foo.bar.aFloat"), 12.1);
      });

      describe("when the minimum and maximum keys are used", () => {
        beforeEach(() => {
          const schema = {
            type: "number",
            minimum: 11.2,
            maximum: 25.4,
            default: 12.1,
          };
          lumine.config.setSchema("foo.bar.aFloat", schema);
        });

        it("keeps the specified value within the specified range", () => {
          lumine.config.set("foo.bar.aFloat", "123.2");
          assert.equal(lumine.config.get("foo.bar.aFloat"), 25.4);

          lumine.config.set("foo.bar.aFloat", "1.0");
          assert.equal(lumine.config.get("foo.bar.aFloat"), 11.2);
        });
      });
    });

    describe('when the value has a "boolean" type', () => {
      beforeEach(() => {
        const schema = {
          type: "boolean",
          default: true,
        };
        lumine.config.setSchema("foo.bar.aBool", schema);
      });

      it("coerces various types to a boolean", () => {
        lumine.config.set("foo.bar.aBool", "true");
        assert.equal(lumine.config.get("foo.bar.aBool"), true);
        lumine.config.set("foo.bar.aBool", "false");
        assert.equal(lumine.config.get("foo.bar.aBool"), false);
        lumine.config.set("foo.bar.aBool", "TRUE");
        assert.equal(lumine.config.get("foo.bar.aBool"), true);
        lumine.config.set("foo.bar.aBool", "FALSE");
        assert.equal(lumine.config.get("foo.bar.aBool"), false);
        lumine.config.set("foo.bar.aBool", 1);
        assert.equal(lumine.config.get("foo.bar.aBool"), false);
        lumine.config.set("foo.bar.aBool", 0);
        assert.equal(lumine.config.get("foo.bar.aBool"), false);
        lumine.config.set("foo.bar.aBool", {});
        assert.equal(lumine.config.get("foo.bar.aBool"), false);
        lumine.config.set("foo.bar.aBool", null);
        assert.equal(lumine.config.get("foo.bar.aBool"), false);
      });

      it("reverts back to the default value when undefined is passed to set", () => {
        lumine.config.set("foo.bar.aBool", "false");
        assert.equal(lumine.config.get("foo.bar.aBool"), false);

        lumine.config.set("foo.bar.aBool", undefined);
        assert.equal(lumine.config.get("foo.bar.aBool"), true);
      });
    });

    describe('when the value has an "string" type', () => {
      beforeEach(() => {
        const schema = {
          type: "string",
          default: "ok",
        };
        lumine.config.setSchema("foo.bar.aString", schema);
      });

      it("allows strings", () => {
        lumine.config.set("foo.bar.aString", "yep");
        assert.equal(lumine.config.get("foo.bar.aString"), "yep");
      });

      it("will only set strings", () => {
        assert.equal(lumine.config.set("foo.bar.aString", 123), false);
        assert.equal(lumine.config.get("foo.bar.aString"), "ok");

        assert.equal(lumine.config.set("foo.bar.aString", true), false);
        assert.equal(lumine.config.get("foo.bar.aString"), "ok");

        assert.equal(lumine.config.set("foo.bar.aString", null), false);
        assert.equal(lumine.config.get("foo.bar.aString"), "ok");

        assert.equal(lumine.config.set("foo.bar.aString", []), false);
        assert.equal(lumine.config.get("foo.bar.aString"), "ok");

        assert.equal(lumine.config.set("foo.bar.aString", { nope: "nope" }), false);
        assert.equal(lumine.config.get("foo.bar.aString"), "ok");
      });

      it("does not allow setting children of that key-path", () => {
        assert.equal(lumine.config.set("foo.bar.aString.something", 123), false);
        assert.equal(lumine.config.get("foo.bar.aString"), "ok");
      });

      describe('when the schema has a "maximumLength" key', () =>
        it("trims the string to be no longer than the specified maximum", () => {
          const schema = {
            type: "string",
            default: "ok",
            maximumLength: 3,
          };
          lumine.config.setSchema("foo.bar.aString", schema);
          lumine.config.set("foo.bar.aString", "abcdefg");
          assert.equal(lumine.config.get("foo.bar.aString"), "abc");
        }));
    });

    describe('when the value has an "object" type', () => {
      beforeEach(() => {
        const schema = {
          type: "object",
          properties: {
            anInt: {
              type: "integer",
              default: 12,
            },
            nestedObject: {
              type: "object",
              properties: {
                nestedBool: {
                  type: "boolean",
                  default: false,
                },
              },
            },
          },
        };
        lumine.config.setSchema("foo.bar", schema);
      });

      it("converts and validates all the children", () => {
        lumine.config.set("foo.bar", {
          anInt: "23",
          nestedObject: {
            nestedBool: "true",
          },
        });
        assert.deepEqual(lumine.config.get("foo.bar"), {
          anInt: 23,
          nestedObject: {
            nestedBool: true,
          },
        });
      });

      it("will set only the values that adhere to the schema", () => {
        assert.equal(
          lumine.config.set("foo.bar", {
            anInt: "nope",
            nestedObject: {
              nestedBool: true,
            },
          }),
          true,
        );
        assert.deepEqual(lumine.config.get("foo.bar.anInt"), 12);
        assert.deepEqual(lumine.config.get("foo.bar.nestedObject.nestedBool"), true);
      });

      describe("when the value has additionalProperties set to false", () =>
        it("does not allow other properties to be set on the object", () => {
          lumine.config.setSchema("foo.bar", {
            type: "object",
            properties: {
              anInt: {
                type: "integer",
                default: 12,
              },
            },
            additionalProperties: false,
          });

          assert.equal(lumine.config.set("foo.bar", { anInt: 5, somethingElse: "ok" }), true);
          assert.equal(lumine.config.get("foo.bar.anInt"), 5);
          assert.equal(lumine.config.get("foo.bar.somethingElse"), undefined);

          assert.equal(lumine.config.set("foo.bar.somethingElse", { anInt: 5 }), false);
          assert.equal(lumine.config.get("foo.bar.somethingElse"), undefined);
        }));

      describe("when the value has an additionalProperties schema", () =>
        it("validates properties of the object against that schema", () => {
          lumine.config.setSchema("foo.bar", {
            type: "object",
            properties: {
              anInt: {
                type: "integer",
                default: 12,
              },
            },
            additionalProperties: {
              type: "string",
            },
          });

          assert.equal(lumine.config.set("foo.bar", { anInt: 5, somethingElse: "ok" }), true);
          assert.equal(lumine.config.get("foo.bar.anInt"), 5);
          assert.equal(lumine.config.get("foo.bar.somethingElse"), "ok");

          assert.equal(lumine.config.set("foo.bar.somethingElse", 7), false);
          assert.equal(lumine.config.get("foo.bar.somethingElse"), "ok");

          assert.equal(lumine.config.set("foo.bar", { anInt: 6, somethingElse: 7 }), true);
          assert.equal(lumine.config.get("foo.bar.anInt"), 6);
          assert.equal(lumine.config.get("foo.bar.somethingElse"), undefined);
        }));
    });

    describe('when the value has an "array" type', () => {
      beforeEach(() => {
        const schema = {
          type: "array",
          default: [1, 2, 3],
          items: {
            type: "integer",
          },
        };
        lumine.config.setSchema("foo.bar", schema);
      });

      it("converts an array of strings to an array of ints", () => {
        lumine.config.set("foo.bar", ["2", "3", "4"]);
        assert.deepEqual(lumine.config.get("foo.bar"), [2, 3, 4]);
      });

      it("does not allow setting children of that key-path", () => {
        assert.equal(lumine.config.set("foo.bar.child", 123), false);
        assert.equal(lumine.config.set("foo.bar.child.grandchild", 123), false);
        assert.deepEqual(lumine.config.get("foo.bar"), [1, 2, 3]);
      });
    });

    describe('when the value has an "array" type with minItems and maxItems', () => {
      beforeEach(() => {
        lumine.config.setSchema("foo.bar", {
          type: "array",
          default: [0, 50],
          items: {
            type: "integer",
            minimum: 0,
            maximum: 100,
          },
          minItems: 1,
          maxItems: 2,
        });
      });

      it("accepts an array whose length is within the bounds", () => {
        assert.equal(lumine.config.set("foo.bar", [25]), true);
        assert.deepEqual(lumine.config.get("foo.bar"), [25]);

        assert.equal(lumine.config.set("foo.bar", [10, 75]), true);
        assert.deepEqual(lumine.config.get("foo.bar"), [10, 75]);
      });

      it("rejects an array with too few or too many items, leaving the value alone", () => {
        lumine.config.set("foo.bar", [10, 75]);

        assert.equal(lumine.config.set("foo.bar", []), false);
        assert.deepEqual(lumine.config.get("foo.bar"), [10, 75]);

        assert.equal(lumine.config.set("foo.bar", [1, 2, 3]), false);
        assert.deepEqual(lumine.config.get("foo.bar"), [10, 75]);
      });

      it("bounds the length that survives item coercion rather than the length given", () => {
        // Both items fail the item schema and are dropped, so what would have
        // been set is the empty array rather than the pair that was passed.
        assert.equal(lumine.config.set("foo.bar", ["nope", "also nope"]), false);
        assert.deepEqual(lumine.config.get("foo.bar"), [0, 50]);
      });

      it("still clamps each item to the item schema's minimum and maximum", () => {
        assert.equal(lumine.config.set("foo.bar", [-20, 400]), true);
        assert.deepEqual(lumine.config.get("foo.bar"), [0, 100]);
      });
    });

    describe('when the value has a "color" type', () => {
      function rgba() {
        const { red, green, blue, alpha } = lumine.config.get("foo.bar.aColor");
        return { red, green, blue, alpha };
      }
      beforeEach(() => {
        const schema = {
          type: "color",
          default: "white",
        };
        lumine.config.setSchema("foo.bar.aColor", schema);
      });

      it("returns a Color object", () => {
        let color = lumine.config.get("foo.bar.aColor");
        assert.equal(color.toHexString(), "#ffffff");
        assert.equal(color.toRGBAString(), "rgba(255, 255, 255, 1)");

        color.red = 0;
        color.green = 0;
        color.blue = 0;
        color.alpha = 0;
        lumine.config.set("foo.bar.aColor", color);

        color = lumine.config.get("foo.bar.aColor");
        assert.equal(color.toHexString(), "#000000");
        assert.equal(color.toRGBAString(), "rgba(0, 0, 0, 0)");

        color.red = 300;
        color.green = -200;
        color.blue = -1;
        color.alpha = "not see through";
        lumine.config.set("foo.bar.aColor", color);

        color = lumine.config.get("foo.bar.aColor");
        assert.equal(color.toHexString(), "#ff0000");
        assert.equal(color.toRGBAString(), "rgba(255, 0, 0, 1)");

        color.red = 11;
        color.green = 11;
        color.blue = 124;
        color.alpha = 1;
        lumine.config.set("foo.bar.aColor", color);

        color = lumine.config.get("foo.bar.aColor");
        assert.equal(color.toHexString(), "#0b0b7c");
        assert.equal(color.toRGBAString(), "rgba(11, 11, 124, 1)");
      });

      it("coerces various types to a color object", () => {
        lumine.config.set("foo.bar.aColor", "red");
        assert.deepEqual(rgba(), {
          red: 255,
          green: 0,
          blue: 0,
          alpha: 1,
        });
        lumine.config.set("foo.bar.aColor", "#020");
        assert.deepEqual(rgba(), {
          red: 0,
          green: 34,
          blue: 0,
          alpha: 1,
        });
        lumine.config.set("foo.bar.aColor", "#abcdef");
        assert.deepEqual(rgba(), {
          red: 171,
          green: 205,
          blue: 239,
          alpha: 1,
        });
        lumine.config.set("foo.bar.aColor", "rgb(1,2,3)");
        assert.deepEqual(rgba(), {
          red: 1,
          green: 2,
          blue: 3,
          alpha: 1,
        });
        lumine.config.set("foo.bar.aColor", "rgba(4,5,6,.7)");
        assert.deepEqual(rgba(), {
          red: 4,
          green: 5,
          blue: 6,
          alpha: 0.7,
        });
        lumine.config.set("foo.bar.aColor", "hsl(120,100%,50%)");
        assert.deepEqual(rgba(), {
          red: 0,
          green: 255,
          blue: 0,
          alpha: 1,
        });
        lumine.config.set("foo.bar.aColor", "hsla(120,100%,50%,0.3)");
        assert.deepEqual(rgba(), {
          red: 0,
          green: 255,
          blue: 0,
          alpha: 0.3,
        });
        lumine.config.set("foo.bar.aColor", {
          red: 100,
          green: 255,
          blue: 2,
          alpha: 0.5,
        });
        assert.deepEqual(rgba(), {
          red: 100,
          green: 255,
          blue: 2,
          alpha: 0.5,
        });
        lumine.config.set("foo.bar.aColor", { red: 255 });
        assert.deepEqual(rgba(), {
          red: 255,
          green: 0,
          blue: 0,
          alpha: 1,
        });
        lumine.config.set("foo.bar.aColor", { red: 1000 });
        assert.deepEqual(rgba(), {
          red: 255,
          green: 0,
          blue: 0,
          alpha: 1,
        });
        lumine.config.set("foo.bar.aColor", { red: "dark" });
        assert.deepEqual(rgba(), {
          red: 0,
          green: 0,
          blue: 0,
          alpha: 1,
        });
      });

      it("reverts back to the default value when undefined is passed to set", () => {
        lumine.config.set("foo.bar.aColor", undefined);
        assert.deepEqual(rgba(), {
          red: 255,
          green: 255,
          blue: 255,
          alpha: 1,
        });
      });

      it("will not set non-colors", () => {
        lumine.config.set("foo.bar.aColor", null);
        assert.deepEqual(rgba(), {
          red: 255,
          green: 255,
          blue: 255,
          alpha: 1,
        });

        lumine.config.set("foo.bar.aColor", "nope");
        assert.deepEqual(rgba(), {
          red: 255,
          green: 255,
          blue: 255,
          alpha: 1,
        });

        lumine.config.set("foo.bar.aColor", 30);
        assert.deepEqual(rgba(), {
          red: 255,
          green: 255,
          blue: 255,
          alpha: 1,
        });

        lumine.config.set("foo.bar.aColor", false);
        assert.deepEqual(rgba(), {
          red: 255,
          green: 255,
          blue: 255,
          alpha: 1,
        });
      });

      it("returns a clone of the Color when returned in a parent object", () => {
        const color1 = lumine.config.get("foo.bar").aColor;
        const color2 = lumine.config.get("foo.bar").aColor;
        assert.equal(color1.toRGBAString(), "rgba(255, 255, 255, 1)");
        assert.equal(color2.toRGBAString(), "rgba(255, 255, 255, 1)");
        assert.notEqual(color1, color2);
        assert.deepEqual(color1, color2);
      });
    });

    describe("when the `enum` key is used", () => {
      beforeEach(() => {
        const schema = {
          type: "object",
          properties: {
            str: {
              type: "string",
              default: "ok",
              enum: ["ok", "one", "two"],
            },
            int: {
              type: "integer",
              default: 2,
              enum: [2, 3, 5],
            },
            arr: {
              type: "array",
              default: ["one", "two"],
              items: {
                type: "string",
                enum: ["one", "two", "three"],
              },
            },
            str_options: {
              type: "string",
              default: "one",
              enum: [
                { value: "one", description: "One" },
                "two",
                { value: "three", description: "Three" },
              ],
            },
          },
        };

        lumine.config.setSchema("foo.bar", schema);
      });

      it("will only set a string when the string is in the enum values", () => {
        assert.equal(lumine.config.set("foo.bar.str", "nope"), false);
        assert.equal(lumine.config.get("foo.bar.str"), "ok");

        assert.equal(lumine.config.set("foo.bar.str", "one"), true);
        assert.equal(lumine.config.get("foo.bar.str"), "one");
      });

      it("will only set an integer when the integer is in the enum values", () => {
        assert.equal(lumine.config.set("foo.bar.int", "400"), false);
        assert.equal(lumine.config.get("foo.bar.int"), 2);

        assert.equal(lumine.config.set("foo.bar.int", "3"), true);
        assert.equal(lumine.config.get("foo.bar.int"), 3);
      });

      it("will only set an array when the array values are in the enum values", () => {
        assert.equal(lumine.config.set("foo.bar.arr", ["one", "five"]), true);
        assert.deepEqual(lumine.config.get("foo.bar.arr"), ["one"]);

        assert.equal(lumine.config.set("foo.bar.arr", ["two", "three"]), true);
        assert.deepEqual(lumine.config.get("foo.bar.arr"), ["two", "three"]);
      });

      it("will honor the enum when specified as an array", () => {
        assert.equal(lumine.config.set("foo.bar.str_options", "one"), true);
        assert.deepEqual(lumine.config.get("foo.bar.str_options"), "one");

        assert.equal(lumine.config.set("foo.bar.str_options", "two"), true);
        assert.deepEqual(lumine.config.get("foo.bar.str_options"), "two");

        assert.equal(lumine.config.set("foo.bar.str_options", "One"), false);
        assert.deepEqual(lumine.config.get("foo.bar.str_options"), "two");
      });
    });
  });

  describe("when .set/.unset is called prior to .resetUserSettings", () => {
    beforeEach(() => {
      lumine.config.settingsLoaded = false;
    });

    it("ensures that early set and unset calls are replayed after the config is loaded from disk", async (t) => {
      const requestSave = t.mock.method(lumine.config, "requestSave");
      lumine.config.unset("foo.bar");
      lumine.config.set("foo.qux", "boo");

      assert.equal(lumine.config.get("foo.bar"), undefined);
      assert.equal(lumine.config.get("foo.qux"), "boo");
      assert.equal(lumine.config.get("do.ray"), undefined);

      assert.equal(requestSave.mock.callCount(), 0);
      assert.ok(savedSettings.length === 0);

      lumine.config.resetUserSettings({
        "*": {
          foo: {
            bar: "baz",
          },
          do: {
            ray: "me",
          },
        },
      });

      await conditionPromise(() => savedSettings.length >= 1, "the pending settings write");
      assert.equal(savedSettings.length, 1);
      assert.equal(lumine.config.get("foo.bar"), undefined);
      assert.equal(lumine.config.get("foo.qux"), "boo");
      assert.equal(lumine.config.get("do.ray"), "me");
    });
  });

  describe("project specific settings", () => {
    describe("config.resetProjectSettings", () => {
      it("gracefully handles invalid config objects", () => {
        lumine.config.resetProjectSettings({});
        assert.equal(lumine.config.get("foo.bar"), undefined);
      });
    });

    describe("config.get", () => {
      const dummyPath = "/Users/dummy/path.json";
      describe("project settings", () => {
        it("returns a deep clone of a project property value", () => {
          lumine.config.resetProjectSettings(
            { "*": { value: { array: [1, { b: 2 }, 3] } } },
            dummyPath,
          );
          const retrievedValue = lumine.config.get("value");
          retrievedValue.array[0] = 4;
          retrievedValue.array[1].b = 2.1;
          assert.deepEqual(lumine.config.get("value"), { array: [1, { b: 2 }, 3] });
        });

        it("properly gets project settings", () => {
          lumine.config.resetProjectSettings({ "*": { foo: "wei" } }, dummyPath);
          assert.equal(lumine.config.get("foo"), "wei");
          lumine.config.resetProjectSettings({ "*": { foo: { bar: "baz" } } }, dummyPath);
          assert.equal(lumine.config.get("foo.bar"), "baz");
        });

        it("gets project settings with higher priority than regular settings", () => {
          lumine.config.set("foo", "bar");
          lumine.config.resetProjectSettings({ "*": { foo: "baz" } }, dummyPath);
          assert.equal(lumine.config.get("foo"), "baz");
        });

        it("correctly gets nested and scoped properties for project settings", () => {
          assert.equal(lumine.config.set("foo.bar.str", "global"), true);
          assert.equal(
            lumine.config.set("foo.bar.str", "scoped", {
              scopeSelector: ".source.js",
            }),
            true,
          );
          assert.equal(lumine.config.get("foo.bar.str"), "global");
          assert.equal(lumine.config.get("foo.bar.str", { scope: [".source.js"] }), "scoped");
        });

        it("returns a deep clone of a regular property value", () => {
          lumine.config.set("value", { array: [1, { b: 2 }, 3] });
          const retrievedValue = lumine.config.get("value");
          retrievedValue.array[0] = 4;
          retrievedValue.array[1].b = 2.1;
          assert.deepEqual(lumine.config.get("value"), { array: [1, { b: 2 }, 3] });
        });

        it("gets scoped values correctly", () => {
          lumine.config.set("foo", "bam", { scopeSelector: "second" });
          assert.equal(lumine.config.get("foo", { scope: ["second"] }), "bam");
          lumine.config.resetProjectSettings(
            { "*": { foo: "baz" }, second: { foo: "bar" } },
            dummyPath,
          );
          assert.equal(lumine.config.get("foo", { scope: ["second"] }), "bar");
          lumine.config.clearProjectSettings();
          assert.equal(lumine.config.get("foo", { scope: ["second"] }), "bam");
        });

        it("clears project settings correctly", () => {
          lumine.config.set("foo", "bar");
          assert.equal(lumine.config.get("foo"), "bar");
          lumine.config.resetProjectSettings(
            { "*": { foo: "baz" }, second: { foo: "bar" } },
            dummyPath,
          );
          assert.equal(lumine.config.get("foo"), "baz");
          assert.equal(lumine.config.getSources().length, 1);
          lumine.config.clearProjectSettings();
          assert.equal(lumine.config.get("foo"), "bar");
          assert.ok(lumine.config.getSources().length === 0);
        });
      });
    });

    describe("config.getAll", () => {
      const dummyPath = "/Users/dummy/path.json";
      it("gets settings in the same way .get would return them", () => {
        lumine.config.resetProjectSettings({ "*": { a: "b" } }, dummyPath);
        lumine.config.set("a", "f");
        assert.deepEqual(lumine.config.getAll("a"), [
          {
            scopeSelector: "*",
            value: "b",
          },
        ]);
      });

      it("keeps falsy base values", () => {
        lumine.config.set("a", false);
        assert.deepEqual(lumine.config.getAll("a", { scope: ["source.js"] }), [
          { scopeSelector: "*", value: false },
        ]);
      });
    });

    describe("scoped inspection and change events", () => {
      it("separates exact, inherited and effective values", () => {
        lumine.config.set("foo.bar.int", 10);
        lumine.config.set("foo.bar.int", 20, { scopeSelector: ".source" });
        lumine.config.set("foo.bar.int", 30, { scopeSelector: ".source.js" });
        assert.partialDeepStrictEqual(
          lumine.config.inspect("foo.bar.int", { scopeSelector: ".source.js" }),
          {
            baseValue: 10,
            overrideValue: 30,
            inheritedValue: 20,
            effectiveValue: 30,
            hasOverride: true,
            variableByMatch: false,
          },
        );
      });

      it("reports scoped-only mutations", (testContext) => {
        const spy = testContext.mock.fn();
        const subscription = lumine.config.onDidChangeConfiguration(spy);
        lumine.config.set("foo.bar.int", 20, { scopeSelector: ".source.js" });
        assert.ok(spy.mock.callCount() > 0);
        assert.equal(spy.mock.calls.at(-1).arguments[0].affectsConfiguration("foo.bar.int"), true);
        subscription.dispose();
      });

      it("rejects read and write option names used on the wrong operation", () => {
        assert.throws(() => lumine.config.get("foo", { scopeSelector: ".source.js" }), TypeError);
        assert.throws(() => lumine.config.set("foo", 1, { scope: ["source.js"] }), TypeError);
      });
    });
  });
});
