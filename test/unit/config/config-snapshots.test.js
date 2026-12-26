const { describe, beforeEach, it } = require("node:test");
const assert = require("node:assert/strict");
const Config = require("../../../src/config/config");

describe("configuration snapshot changes", () => {
  let config;

  beforeEach((t) => {
    config = new Config({ mainSource: "user.json" });
    t.after(() => config.requestSave.cancel());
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

  it("ignores an unchanged saved roundtrip without rebuilding scoped selectors", (t) => {
    config.resetUserSettings({
      "*": { "ide-basedpyright": { features: { diagnostics: false } } },
      ".a": { marker: { disabledLayers: ["first"] } },
      ".b": { marker: { disabledLayers: ["second"] } },
    });
    const originalSelectors = config.scopedSettingsStore.propertySets.slice();
    const changed = t.mock.fn();
    config.onDidChangeConfiguration(changed);
    config.saveCallback = (settings) => config.resetUserSettings(settings);

    config.save();

    assert.equal(changed.mock.callCount(), 0);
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

  it("replays pending writes within the final snapshot and preserves local masks", (t) => {
    config.set("ide-basedpyright.features.diagnostics", false, { local: true });
    config.set("marker.disabledLayers", ["local"], { local: true, scopeSelector: ".python" });
    config.settingsLoaded = false;
    config.set("minimap.disabledLayers", ["navigation"], { save: false });
    const snapshots = [];
    const effectiveDiagnostics = t.mock.fn();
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
    assert.equal(effectiveDiagnostics.mock.callCount(), 0);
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
