const Config = require("../src/config");

describe("Config", () => {
  let savedSettings;

  beforeEach(() => {
    spyOn(console, "warn");
    lumine.config.settingsLoaded = true;

    savedSettings = [];
    lumine.config.saveCallback = function (settings) {
      savedSettings.push(settings);
    };
  });

  it("makes reusing open files across panes an opt-in core setting", () => {
    expect(lumine.config.get("core.reuseOpenFilesAcrossPanes")).toBe(false);
    lumine.config.set("core.reuseOpenFilesAcrossPanes", true);
    expect(lumine.config.get("core.reuseOpenFilesAcrossPanes")).toBe(true);
    lumine.config.unset("core.reuseOpenFilesAcrossPanes");
    expect(lumine.config.get("core.reuseOpenFilesAcrossPanes")).toBe(false);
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

    it("keeps explicit local defaults and saves only the underlying user declarations", () => {
      config.set("test.enabled", true);
      advanceClock(10);
      savedSettings.length = 0;
      expect(config.set("test.enabled", false, { local: true })).toBe(true);
      config.set("test.count", 0, { local: true, scopeSelector: ".source.js" });
      expect(config.get("test.enabled")).toBe(false);
      expect(config.getAll("test.count", { scope: ["source.js"] })).toEqual([
        { scopeSelector: ".js.source", value: 0 },
        { scopeSelector: "*", value: 2 },
      ]);
      expect(config.inspect("test.enabled", { local: true }).hasOverride).toBe(true);
      advanceClock(10);
      expect(savedSettings).toEqual([]);
      config.set("test.sibling", 10);
      advanceClock(10);
      expect(savedSettings).toEqual([{ "*": { test: { enabled: true, sibling: 10 } } }]);
      expect(config.get("test.enabled")).toBe(false);
    });

    it("preserves masks through user-file resets and reveals the latest underlying value", () => {
      config.set("test.count", 8, { local: true });
      config.set("test.count", 9, { local: true, scopeSelector: ".source.js" });
      config.resetUserSettings({
        "*": { test: { count: 4 } },
        ".source.js": { test: { count: 5 } },
      });
      expect(config.get("test.count")).toBe(8);
      expect(config.get("test.count", { scope: ["source.js"] })).toBe(9);
      config.unset("test.count", { local: true, scopeSelector: ".source.js" });
      expect(config.get("test.count", { scope: ["source.js"] })).toBe(5);
      config.unset("test.count", { local: true });
      expect(config.get("test.count")).toBe(4);
      const changed = jasmine.createSpy("absent local unset");
      config.onDidChangeConfiguration(changed);
      config.unset("test.count", { local: true });
      expect(changed).not.toHaveBeenCalled();
    });

    it("clears only the successfully written local subtree and keeps other selectors", () => {
      config.set("test.count", 8, { local: true });
      config.set("test.sibling", 9, { local: true });
      config.set("test.count", 10, { local: true, scopeSelector: ".source.js" });
      expect(config.set("test.count", "invalid")).toBe(false);
      expect(config.get("test.count")).toBe(8);
      config.set("test.count", 8);
      expect(config.inspect("test.count").hasLocalOverride).toBe(false);
      expect(config.get("test.sibling")).toBe(9);
      expect(config.get("test.count", { scope: ["source.js"] })).toBe(10);
      config.set("test", { count: 4 });
      expect(config.inspect("test", { local: true }).hasOverride).toBe(false);
      expect(config.get("test.sibling")).toBe(3);
      expect(config.get("test.count", { scope: ["source.js"] })).toBe(10);
    });

    it("removes a scoped mask without removing unrelated local keys in that selector", () => {
      config.set("test.count", 4, { scopeSelector: ".source.js" });
      config.set("test.sibling", 5, { scopeSelector: ".source.js" });
      config.set("test.count", 8, { local: true, scopeSelector: ".source.js" });
      config.set("test.sibling", 9, { local: true, scopeSelector: ".source.js" });
      config.unset("test.count", { scopeSelector: ".source.js" });
      expect(config.get("test.count", { scope: ["source.js"] })).toBe(2);
      expect(config.get("test.sibling", { scope: ["source.js"] })).toBe(9);
    });

    it("resets local-only selectors while retaining unrelated keys and other sources", () => {
      config.set("test.count", 8, { local: true, scopeSelector: ".source.js" });
      config.set("test.sibling", 9, { local: true, scopeSelector: ".source.js" });
      config.set("test.count", 11, { source: "package", scopeSelector: ".source.js" });
      config.unset("test.count");
      expect(
        config.inspect("test.count", { local: true, scopeSelector: ".source.js" }).hasOverride,
      ).toBe(false);
      expect(config.get("test.count")).toBe(2);
      expect(config.get("test.count", { scope: ["source.js"] })).toBe(11);
      expect(config.get("test.sibling", { scope: ["source.js"] })).toBe(9);
    });

    it("keeps project, scope specificity, and source filtering ahead of local base values", () => {
      config.set("test.count", 4, { scopeSelector: ".source.js" });
      config.set("test.count", 8, { local: true });
      expect(config.get("test.count", { scope: ["source.js"] })).toBe(4);
      config.set("test.count", 9, { local: true, scopeSelector: ".source" });
      expect(config.get("test.count", { scope: ["source.js"] })).toBe(4);
      config.resetProjectSettings(
        { "*": { test: { count: 6 } }, ".source.js": { test: { count: 7 } } },
        "project.json",
      );
      expect(config.get("test.count")).toBe(6);
      expect(config.get("test.count", { scope: ["source.js"] })).toBe(7);
      expect(
        config.get("test.count", { scope: ["source.js"], excludeSources: ["project.json"] }),
      ).toBe(4);
      expect(
        config.get("test.count", {
          scope: ["source.js"],
          excludeSources: ["user.json", "project.json"],
        }),
      ).toBe(2);
      expect(config.get("test.count", { scope: ["source.js"], sources: ["user.json"] })).toBe(4);
    });

    it("retains insertion order for distinct selectors and reuses the folded store until mutation", () => {
      config.set("test.count", 8, { local: true, scopeSelector: ".a" });
      const firstStore = config.getScopedSettingsStore();
      expect(config.getScopedSettingsStore()).toBe(firstStore);
      config.set("test.count", 4, { scopeSelector: ".b" });
      expect(config.get("test.count", { scope: ["a.b"] })).toBe(4);
      expect(config.getScopedSettingsStore()).not.toBe(firstStore);
      config.set("test.count", 9, { local: true, scopeSelector: ".a" });
      expect(config.get("test.count", { scope: ["a.b"] })).toBe(9);
      expect(config.inspect("test.count", { local: true, scopeSelector: ".a" }).editableValue).toBe(
        9,
      );
    });

    it("invalidates cached scoped project values and notifies observers when the project clears", () => {
      config.set("test.count", 2, { local: true, scopeSelector: ".source.js" });
      config.resetProjectSettings(
        { "*": {}, ".source.js": { test: { count: 9 } } },
        "project.json",
      );
      expect(config.get("test.count", { scope: ["source.js"] })).toBe(9);
      const values = jasmine.createSpy("scoped values");
      const mutations = jasmine.createSpy("project mutations");
      config.observe("test.count", { scope: ["source.js"] }, values);
      config.onDidChangeConfiguration(mutations);

      config.clearProjectSettings();

      expect(config.get("test.count", { scope: ["source.js"] })).toBe(2);
      expect(values.calls.allArgs()).toEqual([[9], [2]]);
      expect(mutations.calls.count()).toBe(1);
      expect(mutations.calls.mostRecent().args[0].changes).toEqual([
        { keyPath: "test.count", scopeSelector: ".js.source", source: "project.json" },
      ]);
      config.clearProjectSettings();
      expect(values.calls.count()).toBe(2);
      expect(mutations.calls.count()).toBe(1);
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
      expect(config.inspect("test.count")).toEqual(
        jasmine.objectContaining({
          overrideValue: 4,
          editableValue: 4,
          editableInheritedValue: 2,
          localValue: 8,
          hasLocalOverride: true,
          effectiveValue: 6,
        }),
      );
      expect(config.inspect("test.count", { local: true })).toEqual(
        jasmine.objectContaining({
          overrideValue: 8,
          editableValue: 8,
          editableInheritedValue: 4,
          effectiveValue: 6,
        }),
      );
      expect(config.inspect("test.count", { scopeSelector: ".source.js" })).toEqual(
        jasmine.objectContaining({
          overrideValue: 5,
          editableValue: 5,
          editableInheritedValue: 4,
          effectiveValue: 7,
        }),
      );
      expect(config.inspect("test.count", { local: true, scopeSelector: ".source.js" })).toEqual(
        jasmine.objectContaining({
          overrideValue: 9,
          editableValue: 9,
          editableInheritedValue: 5,
          localValue: 9,
          effectiveValue: 7,
        }),
      );
    });

    it("emits one effective change per write and emits metadata for equal-value masks", () => {
      const values = jasmine.createSpy("value observer");
      const mutations = jasmine.createSpy("configuration observer");
      config.observe("test.count", values);
      config.onDidChangeConfiguration(mutations);
      config.set("test.count", 2, { local: true });
      expect(values.calls.count()).toBe(1);
      expect(mutations.calls.count()).toBe(1);
      config.set("test.count", 8, { local: true });
      config.set("test.count", 9);
      expect(values.calls.count()).toBe(3);
      expect(values.calls.mostRecent().args[0]).toBe(9);
      config.set("test.count", 9, { local: true });
      config.set("test.count", 9);
      expect(values.calls.count()).toBe(3);
      expect(config.inspect("test.count").hasLocalOverride).toBe(false);
    });

    it("queues valid startup operations in order and never queues rejected writes", () => {
      config.settingsLoaded = false;
      config.set("test.count", 4, { local: true });
      expect(config.set("test.count", "invalid")).toBe(false);
      config.set("test.count", 5);
      config.set("test.count", 6, { local: true });
      config.unset("test.count", { local: true });
      config.set("test.enabled", false, { local: true });
      expect(config.get("test.count")).toBe(5);
      expect(config.get("test.enabled")).toBe(false);
      advanceClock(10);
      expect(savedSettings).toEqual([]);
      config.resetUserSettings({ "*": { test: { count: 10, enabled: true } } });
      expect(config.get("test.count")).toBe(5);
      expect(config.get("test.enabled")).toBe(false);
      expect(config.pendingOperations).toEqual([]);
      expect(config.settings.test).toEqual({ count: 5, enabled: true });
    });

    it("revalidates locals when a schema loads without treating it as a user write", () => {
      config.set("custom.count", "8", { local: true });
      config.set("custom.count", "9", { local: true, scopeSelector: ".source.js" });
      config.setSchema("custom", {
        type: "object",
        properties: { count: { type: "integer", default: 8 } },
      });
      expect(config.get("custom.count")).toBe(8);
      expect(config.inspect("custom.count", { local: true }).hasOverride).toBe(true);
      expect(config.get("custom.count", { scope: ["source.js"] })).toBe(9);
    });

    it("rejects unavailable local settings and illegal sources without partial changes", () => {
      config.setSchema("restricted", {
        type: "object",
        allowLocal: false,
        properties: { value: { type: "integer", default: 1 } },
      });
      expect(config.inspect("restricted.value").allowLocal).toBe(false);
      expect(config.set("restricted.value", 4, { local: true })).toBe(false);
      expect(
        config.set(null, { test: { count: 8 }, restricted: { value: 4 } }, { local: true }),
      ).toBe(false);
      expect(config.get("test.count")).toBe(2);
      expect(() =>
        config.set("test.count", 4, { local: true, source: "project.json" }),
      ).toThrowError(TypeError);
      expect(() => config.unset("test.count", { local: true, source: "package" })).toThrowError(
        TypeError,
      );
      expect(() => config.set("test.count", 4, { local: "true" })).toThrowError(TypeError);
      expect(() => config.setSchema("bad", { type: "integer", allowLocal: "no" })).toThrowError(
        /allowLocal must be a boolean/,
      );
      expect(config.set("restricted.value", 4)).toBe(true);
    });

    it("keeps local state isolated between Config instances and clears it with the renderer", () => {
      config.set("test.count", 8, { local: true });
      const other = new Config({ mainSource: "user.json" });
      other.resetUserSettings({ "*": { test: { count: 4 } } });
      expect(other.get("test.count")).toBe(4);
      config.clear();
      config.resetUserSettings({ "*": { test: { count: 4 } } });
      expect(config.get("test.count")).toBe(4);
      expect(config.inspect("test.count", { local: true }).hasOverride).toBe(false);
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

    it("ignores an unchanged saved roundtrip without rebuilding scoped selectors", () => {
      config.resetUserSettings({
        "*": { "ide-basedpyright": { features: { diagnostics: false } } },
        ".a": { marker: { disabledLayers: ["first"] } },
        ".b": { marker: { disabledLayers: ["second"] } },
      });
      const originalSelectors = config.scopedSettingsStore.propertySets.slice();
      const changed = jasmine.createSpy("configuration changed");
      config.onDidChangeConfiguration(changed);
      config.saveCallback = (settings) => config.resetUserSettings(settings);

      config.save();

      expect(changed).not.toHaveBeenCalled();
      expect(config.scopedSettingsStore.propertySets).toEqual(originalSelectors);
      expect(config.get("marker.disabledLayers", { scope: ["a.b"] })).toEqual(["second"]);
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

      expect(events.length).toBe(1);
      expect(events[0].changes).toEqual([
        { keyPath: "minimap.disabledLayers", scopeSelector: null, source: "user.json" },
        { keyPath: "marker.disabledLayers", scopeSelector: null, source: "user.json" },
      ]);
      expect(events[0].affectsConfiguration("ide-basedpyright")).toBe(false);
      expect(events[0].affectsConfiguration("ide-ruff.features.diagnostics")).toBe(false);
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

      expect(snapshots).toEqual([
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

      expect(events.length).toBe(1);
      expect(events[0].changes).toEqual([
        { keyPath: "marker.disabledLayers", scopeSelector: ".python", source: "user.json" },
        { keyPath: "minimap.disabledLayers", scopeSelector: null, source: "user.json" },
      ]);
      expect(events[0].affectsConfiguration("ide-basedpyright")).toBe(false);
      expect(config.get("minimap.disabledLayers")).toEqual([]);
      expect(config.get("marker.disabledLayers", { scope: [".python"] })).toEqual([]);
    });

    it("replays pending writes within the final snapshot and preserves local masks", () => {
      config.set("ide-basedpyright.features.diagnostics", false, { local: true });
      config.set("marker.disabledLayers", ["local"], { local: true, scopeSelector: ".python" });
      config.settingsLoaded = false;
      config.set("minimap.disabledLayers", ["navigation"], { save: false });
      const snapshots = [];
      const effectiveDiagnostics = jasmine.createSpy("effective diagnostics");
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

      expect(snapshots).toEqual([
        { minimap: ["navigation"], marker: ["local"], diagnostics: false },
      ]);
      expect(effectiveDiagnostics).not.toHaveBeenCalled();
      expect(config.pendingOperations).toEqual([]);
      expect(config.inspect("ide-basedpyright.features.diagnostics").hasLocalOverride).toBe(true);
    });

    it("escapes literal dots in changed keys", () => {
      config.resetUserSettings({ "*": { fileTypes: { "source.python": ["py"] } } });
      const events = [];
      config.onDidChangeConfiguration((event) => events.push(event));

      config.resetUserSettings({ "*": { fileTypes: { "source.python": ["pyi"] } } });

      expect(events[0].changes).toEqual([
        { keyPath: "fileTypes.source\\.python", scopeSelector: null, source: "user.json" },
      ]);
      expect(events[0].affectsConfiguration("fileTypes.source\\.python")).toBe(true);
      expect(events[0].affectsConfiguration("fileTypes.source.python")).toBe(false);
      expect(events[0].affectsConfiguration("fileTypes")).toBe(true);
      expect(events[0].affectsConfiguration("fileTypes.source\\.python.extra")).toBe(true);
      expect(events[0].affectsConfiguration("fileTypes.source\\.python3")).toBe(false);
      expect(events[0].affectsConfiguration("fileTypes", { scope: [".python"] })).toBe(true);
      expect(() => events[0].affectsConfiguration("fileTypes", { scope: ".python" })).toThrowError(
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

      expect(config.scopedSettingsStore.propertySets.map((set) => set.selector.index)).toEqual(
        indices,
      );
      expect(config.get("marker.disabledLayers", { scope: ["a.b"] })).toEqual(["second"]);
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

      expect(snapshots.length).toBe(1);
      expect(snapshots[0].changes).toEqual([
        {
          keyPath: "marker.disabledLayers",
          scopeSelector: ".python",
          source: "old-project.json",
        },
        { keyPath: "marker.disabledLayers", scopeSelector: null, source: "old-project.json" },
        { keyPath: "minimap.disabledLayers", scopeSelector: null, source: "new-project.json" },
      ]);
      expect(snapshots[0].minimap).toEqual(["navigation"]);
      expect(snapshots[0].marker).toEqual([]);
      expect(snapshots[0].affectsIDE).toBe(false);
      expect(config.getSources()).not.toContain("old-project.json");
    });
  });

  describe(".get(keyPath, {scope, sources, excludeSources})", () => {
    it("allows a key path's value to be read", () => {
      expect(lumine.config.set("foo.bar.baz", 42)).toBe(true);
      expect(lumine.config.get("foo.bar.baz")).toBe(42);
      expect(lumine.config.get("foo.quux")).toBeUndefined();
    });

    it("returns a deep clone of the key path's value", () => {
      lumine.config.set("value", { array: [1, { b: 2 }, 3] });
      const retrievedValue = lumine.config.get("value");
      retrievedValue.array[0] = 4;
      retrievedValue.array[1].b = 2.1;
      expect(lumine.config.get("value")).toEqual({ array: [1, { b: 2 }, 3] });
    });

    it("merges defaults into the returned value if both the assigned value and the default value are objects", () => {
      lumine.config.setDefaults("foo.bar", { baz: 1, ok: 2 });
      lumine.config.set("foo.bar", { baz: 3 });
      expect(lumine.config.get("foo.bar")).toEqual({ baz: 3, ok: 2 });

      lumine.config.setDefaults("other", { baz: 1 });
      lumine.config.set("other", 7);
      expect(lumine.config.get("other")).toBe(7);

      lumine.config.set("bar.baz", { a: 3 });
      lumine.config.setDefaults("bar", { baz: 7 });
      expect(lumine.config.get("bar.baz")).toEqual({ a: 3 });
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

        expect(lumine.config.get("x.y", { sources: ["a"], scope: [".foo"] })).toBe(1);
        expect(lumine.config.get("x.y", { sources: ["b"], scope: [".foo"] })).toBe(2);
        expect(lumine.config.get("x.y", { sources: ["c"], scope: [".foo"] })).toBe(3);
        // Schema defaults never match a specific source. We could potentially add a special "schema" source.
        expect(lumine.config.get("x.y", { sources: ["x"], scope: [".foo"] })).toBeUndefined();

        expect(lumine.config.get(null, { sources: ["a"], scope: [".foo"] }).x.y).toBe(1);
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

        expect(lumine.config.get("x.y", { sources: [lumine.config.mainSource] })).toBe(1);
        expect(
          lumine.config.get("x.y", {
            sources: [lumine.config.mainSource, lumine.config.projectFile],
          }),
        ).toBe(4);

        expect(lumine.config.get("x.y", { sources: [lumine.config.projectFile] })).toBe(4);

        expect(
          lumine.config.get("u.v", {
            sources: [lumine.config.projectFile],
            excludeSources: [lumine.config.mainSource],
          }),
        ).toBeUndefined();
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

        expect(lumine.config.get("x.y", { excludeSources: ["a"], scope: [".foo"] })).toBe(3);
        expect(lumine.config.get("x.y", { excludeSources: ["c"], scope: [".foo"] })).toBe(2);
        expect(
          lumine.config.get("x.y", {
            excludeSources: ["b", "c"],
            scope: [".foo"],
          }),
        ).toBe(1);
        expect(
          lumine.config.get("x.y", {
            excludeSources: ["b", "c", "a"],
            scope: [".foo"],
          }),
        ).toBe(0);
        expect(
          lumine.config.get("x.y", {
            excludeSources: ["b", "c", "a", lumine.config.getUserConfigPath()],
            scope: [".foo"],
          }),
        ).toBe(4);
        expect(
          lumine.config.get("x.y", {
            excludeSources: [lumine.config.getUserConfigPath()],
          }),
        ).toBe(4);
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
        expect(lumine.config.get("x")).toEqual({ y: 4, z: "fibrinolysis" });

        // …without any general settings leaking into the project config.
        expect(lumine.config.projectSettings.x.z).toBeUndefined();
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

        expect(lumine.config.get("x.y")).toBe(4);
        expect(lumine.config.get("x.y", { excludeSources: [lumine.config.projectFile] })).toBe(1);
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

        expect(
          lumine.config.get("foo.bar.baz", {
            scope: [".source.coffee", ".string.quoted.double.coffee"],
          }),
        ).toBe(42);
        expect(
          lumine.config.get("foo.bar.baz", {
            scope: [".source.js", ".string.quoted.double.js"],
          }),
        ).toBe(22);
        expect(
          lumine.config.get("foo.bar.baz", {
            scope: [".source.js", ".variable.assignment.js"],
          }),
        ).toBe(11);
        expect(lumine.config.get("foo.bar.baz", { scope: [".text"] })).toBeUndefined();
      });

      it("favors the most recently added properties in the event of a specificity tie", () => {
        lumine.config.set("foo.bar.baz", 42, {
          scopeSelector: ".source.coffee .string.quoted.single",
        });
        lumine.config.set("foo.bar.baz", 22, {
          scopeSelector: ".source.coffee .string.quoted.double",
        });

        expect(
          lumine.config.get("foo.bar.baz", {
            scope: [".source.coffee", ".string.quoted.single"],
          }),
        ).toBe(42);
        expect(
          lumine.config.get("foo.bar.baz", {
            scope: [".source.coffee", ".string.quoted.single.double"],
          }),
        ).toBe(22);
      });

      describe("when there are global defaults", () =>
        it("falls back to the global when there is no scoped property specified", () => {
          lumine.config.setDefaults("foo", { hasDefault: "ok" });
          expect(
            lumine.config.get("foo.hasDefault", {
              scope: [".source.coffee", ".string.quoted.single"],
            }),
          ).toBe("ok");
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
          expect(lumine.config.get("foo.bar.baz", { scope: [".source.coffee"] })).toBe(100);
        }));
    });
  });

  describe(".getAll(keyPath, {scope, sources, excludeSources})", () => {
    it("reads all of the values for a given key-path", () => {
      expect(lumine.config.set("foo", 41)).toBe(true);
      expect(lumine.config.set("foo", 43, { scopeSelector: ".a .b" })).toBe(true);
      expect(lumine.config.set("foo", 42, { scopeSelector: ".a" })).toBe(true);
      expect(lumine.config.set("foo", 44, { scopeSelector: ".a .b.c" })).toBe(true);

      expect(lumine.config.set("foo", -44, { scopeSelector: ".d" })).toBe(true);

      expect(lumine.config.getAll("foo", { scope: [".a", ".b.c"] })).toEqual([
        { scopeSelector: ".a .b.c", value: 44 },
        { scopeSelector: ".a .b", value: 43 },
        { scopeSelector: ".a", value: 42 },
        { scopeSelector: "*", value: 41 },
      ]);
    });

    it("includes the schema's default value", () => {
      lumine.config.setSchema("foo", { type: "number", default: 40 });
      expect(lumine.config.set("foo", 43, { scopeSelector: ".a .b" })).toBe(true);
      expect(lumine.config.getAll("foo", { scope: [".a", ".b.c"] })).toEqual([
        { scopeSelector: ".a .b", value: 43 },
        { scopeSelector: "*", value: 40 },
      ]);
    });
  });

  describe(".set(keyPath, value, {source, scopeSelector})", () => {
    it("allows a key path's value to be written", () => {
      expect(lumine.config.set("foo.bar.baz", 42)).toBe(true);
      expect(lumine.config.get("foo.bar.baz")).toBe(42);
    });

    it("saves the user's config to disk after it stops changing", () => {
      lumine.config.set("foo.bar.baz", 42);
      expect(savedSettings.length).toBe(0);
      lumine.config.set("foo.bar.baz", 43);
      expect(savedSettings.length).toBe(0);
      lumine.config.set("foo.bar.baz", 44);
      advanceClock(10);
      expect(savedSettings.length).toBe(1);
    });

    it("does not save when a non-default 'source' is given", () => {
      lumine.config.set("foo.bar.baz", 42, {
        source: "some-other-source",
        scopeSelector: ".a",
      });
      advanceClock(500);
      expect(savedSettings.length).toBe(0);
    });

    it("does not allow a 'source' option without a 'scopeSelector'", () => {
      expect(() => lumine.config.set("foo", 1, { source: [".source.ruby"] })).toThrow();
    });

    describe("when the key-path is null", () =>
      it("sets the root object", () => {
        expect(lumine.config.set(null, { editor: { tabLength: 6 } })).toBe(true);
        expect(lumine.config.get("editor.tabLength")).toBe(6);
        expect(
          lumine.config.set(
            null,
            { editor: { tabLength: 8 } },
            {
              scopeSelector: ".source.js",
            },
          ),
        ).toBe(true);
        expect(lumine.config.get("editor.tabLength", { scope: [".source.js"] })).toBe(8);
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
        expect(lumine.config.settings.foo).toBeUndefined();

        lumine.config.set("foo.same", 1);
        lumine.config.set("foo.changes", 2);
        lumine.config.set("foo.sameArray", [1, 2, 3]);
        lumine.config.set("foo.null", undefined);
        lumine.config.set("foo.undefined", null);
        lumine.config.set("foo.sameObject", { b: 2, a: 1 });

        const userConfigPath = lumine.config.getUserConfigPath();

        expect(lumine.config.get("foo.same", { sources: [userConfigPath] })).toBeUndefined();

        expect(lumine.config.get("foo.changes")).toBe(2);
        expect(lumine.config.get("foo.changes", { sources: [userConfigPath] })).toBe(2);

        lumine.config.set("foo.changes", 1);
        expect(lumine.config.get("foo.changes", { sources: [userConfigPath] })).toBeUndefined();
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

        expect(
          lumine.config.get("foo.bar.baz", {
            scope: [".source.coffee", ".string.quoted.double.coffee"],
          }),
        ).toBe(42);

        expect(
          lumine.config.set("foo.bar.baz", 100, {
            scopeSelector: ".source.coffee .string.quoted.double.coffee",
          }),
        ).toBe(true);
        expect(
          lumine.config.get("foo.bar.baz", {
            scope: [".source.coffee", ".string.quoted.double.coffee"],
          }),
        ).toBe(100);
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
      expect(lumine.config.get("a.b")).toBe(4);
      lumine.config.unset("a.b");
      expect(lumine.config.get("a.b")).toBe(3);

      lumine.config.set("a.c", 5);
      expect(lumine.config.get("a.c")).toBe(5);
      lumine.config.unset("a.c");
      expect(lumine.config.get("a.c")).toBeUndefined();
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

      expect(config.get("format", { scope })).toEqual({
        whitespace: { indent: 4, trim: true },
        wrap: true,
      });
      config.unset(null, { source: "format-defaults" });
      expect(config.get("format", { scope })).toEqual({ whitespace: { indent: 4 }, wrap: true });
      expect(config.get("format", { scope, sources: ["format-language"] })).toEqual({
        whitespace: { indent: 4 },
      });
    });

    it("calls ::save()", () => {
      lumine.config.setDefaults("a", { b: 3 });
      lumine.config.set("a.b", 4);
      savedSettings.length = 0;

      lumine.config.unset("a.c");
      advanceClock(500);
      expect(savedSettings.length).toBe(1);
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
          expect(lumine.config.get("foo.bar", { scope: [".a.b"] })).toEqual({
            baz: 1,
            quux: 2,
            ok: 0,
          });

          lumine.config.unset(null, { source: "source-a" });
          expect(lumine.config.get("foo.bar", { scope: [".a"] })).toEqual({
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
          expect(lumine.config.get("foo.bar.baz", { scope: [".a.b"] })).toEqual(3);

          lumine.config.unset("foo.bar.baz", { source: "source-b" });
          expect(lumine.config.get("foo.bar.baz", { scope: [".a.b"] })).toEqual(2);
          expect(lumine.config.get("foo.bar.baz")).toEqual(1);
        }));

      describe("when no 'source' is given", () =>
        it("removes all scoped and unscoped properties for that key-path", () => {
          lumine.config.setDefaults("foo.bar", { baz: 100 });

          lumine.config.set("foo.bar", { baz: 1, ok: 2 }, { scopeSelector: ".a" });
          lumine.config.set("foo.bar", { baz: 11, ok: 12 }, { scopeSelector: ".b" });
          lumine.config.set("foo.bar", { baz: 21, ok: 22 });

          lumine.config.unset("foo.bar.baz");

          expect(lumine.config.get("foo.bar.baz", { scope: [".a"] })).toBe(100);
          expect(lumine.config.get("foo.bar.baz", { scope: [".b"] })).toBe(100);
          expect(lumine.config.get("foo.bar.baz")).toBe(100);

          expect(lumine.config.get("foo.bar.ok", { scope: [".a"] })).toBe(2);
          expect(lumine.config.get("foo.bar.ok", { scope: [".b"] })).toBe(12);
          expect(lumine.config.get("foo.bar.ok")).toBe(22);
        }));
    });

    describe("when a 'scopeSelector' is given", () => {
      it("restores the global default when no scoped default set", () => {
        lumine.config.setDefaults("foo", { bar: { baz: 10 } });
        lumine.config.set("foo.bar.baz", 55, { scopeSelector: ".source.coffee" });
        expect(lumine.config.get("foo.bar.baz", { scope: [".source.coffee"] })).toBe(55);

        lumine.config.unset("foo.bar.baz", { scopeSelector: ".source.coffee" });
        expect(lumine.config.get("foo.bar.baz", { scope: [".source.coffee"] })).toBe(10);
      });

      it("restores the scoped default when a scoped default is set", () => {
        lumine.config.setDefaults("foo", { bar: { baz: 10 } });
        lumine.config.set("foo.bar.baz", 42, {
          scopeSelector: ".source.coffee",
          source: "some-source",
        });
        lumine.config.set("foo.bar.baz", 55, { scopeSelector: ".source.coffee" });
        lumine.config.set("foo.bar.ok", 100, { scopeSelector: ".source.coffee" });
        expect(lumine.config.get("foo.bar.baz", { scope: [".source.coffee"] })).toBe(55);

        lumine.config.unset("foo.bar.baz", { scopeSelector: ".source.coffee" });
        expect(lumine.config.get("foo.bar.baz", { scope: [".source.coffee"] })).toBe(42);
        expect(lumine.config.get("foo.bar.ok", { scope: [".source.coffee"] })).toBe(100);
      });

      it("calls ::save()", () => {
        lumine.config.setDefaults("foo", { bar: { baz: 10 } });
        lumine.config.set("foo.bar.baz", 55, { scopeSelector: ".source.coffee" });
        savedSettings.length = 0;

        lumine.config.unset("foo.bar.baz", { scopeSelector: ".source.coffee" });
        advanceClock(150);
        expect(savedSettings.length).toBe(1);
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
        expect(lumine.config.get("foo.bar.baz", { scope: [".source.coffee"] })).toBe(65);

        lumine.config.unset("foo.bar.baz", {
          source: "source-b",
          scopeSelector: ".source.coffee",
        });
        expect(
          lumine.config.get("foo.bar.baz", {
            scope: [".source.coffee", ".string"],
          }),
        ).toBe(55);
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
        expect(lumine.config.get("foo.bar.baz", { scope: [".source.coffee"] })).toBe(65);

        lumine.config.unset(null, {
          source: "source-b",
          scopeSelector: ".source.coffee",
        });
        expect(
          lumine.config.get("foo.bar.baz", {
            scope: [".source.coffee", ".string"],
          }),
        ).toBe(55);
        expect(
          lumine.config.get("foo.bar.ok", {
            scope: [".source.coffee", ".string"],
          }),
        ).toBe(0);
      });

      it("does not call ::save or add a scoped property when no value has been set", () => {
        // see https://github.com/atom/atom/issues/4175
        lumine.config.setDefaults("foo", { bar: { baz: 10 } });
        lumine.config.unset("foo.bar.baz", { scopeSelector: ".source.coffee" });
        expect(lumine.config.get("foo.bar.baz", { scope: [".source.coffee"] })).toBe(10);

        expect(savedSettings.length).toBe(0);

        const scopedProperties =
          lumine.config.scopedSettingsStore.propertiesForSource("user-config");
        expect(scopedProperties[".coffee.source"]).toBeUndefined();
      });

      it("removes the scoped value when it was the only set value on the object", () => {
        lumine.config.setDefaults("foo", { bar: { baz: 10 } });
        lumine.config.set("foo.bar.baz", 55, { scopeSelector: ".source.coffee" });
        lumine.config.set("foo.bar.ok", 20, { scopeSelector: ".source.coffee" });
        expect(lumine.config.get("foo.bar.baz", { scope: [".source.coffee"] })).toBe(55);

        advanceClock(150);

        savedSettings.length = 0;

        lumine.config.unset("foo.bar.baz", { scopeSelector: ".source.coffee" });
        expect(lumine.config.get("foo.bar.baz", { scope: [".source.coffee"] })).toBe(10);
        expect(lumine.config.get("foo.bar.ok", { scope: [".source.coffee"] })).toBe(20);

        advanceClock(150);

        expect(savedSettings[0][".coffee.source"]).toEqual({
          foo: {
            bar: {
              ok: 20,
            },
          },
        });

        lumine.config.unset("foo.bar.ok", { scopeSelector: ".source.coffee" });

        advanceClock(150);

        expect(savedSettings.length).toBe(2);
        expect(savedSettings[1][".coffee.source"]).toBeUndefined();
      });

      it("does not call ::save when the value is already at the default", () => {
        lumine.config.setDefaults("foo", { bar: { baz: 10 } });
        lumine.config.set("foo.bar.baz", 55);
        advanceClock(150);
        savedSettings.length = 0;

        lumine.config.unset("foo.bar.ok", { scopeSelector: ".source.coffee" });
        advanceClock(150);
        expect(savedSettings.length).toBe(0);
        expect(lumine.config.get("foo.bar.baz", { scope: [".source.coffee"] })).toBe(55);
      });
    });
  });

  describe(".onDidChange(keyPath, {scope})", () => {
    let observeHandler = [];

    describe("when a keyPath is specified", () => {
      beforeEach(() => {
        observeHandler = jasmine.createSpy("observeHandler");
        lumine.config.set("foo.bar.baz", "value 1");
        lumine.config.onDidChange("foo.bar.baz", observeHandler);
      });

      it("does not fire the given callback with the current value at the keypath", () =>
        expect(observeHandler).not.toHaveBeenCalled());

      it("fires the callback every time the observed value changes", () => {
        lumine.config.set("foo.bar.baz", "value 2");
        expect(observeHandler).toHaveBeenCalledWith({
          newValue: "value 2",
          oldValue: "value 1",
        });
        observeHandler.calls.reset();
        observeHandler.and.callFake(() => {
          throw new Error("oops");
        });
        expect(() => lumine.config.set("foo.bar.baz", "value 1")).toThrowError("oops");
        expect(observeHandler).toHaveBeenCalledWith({
          newValue: "value 1",
          oldValue: "value 2",
        });
        observeHandler.calls.reset();

        // Regression: exception in earlier handler shouldn't put observer
        // into a bad state.
        lumine.config.set("something.else", "new value");
        expect(observeHandler).not.toHaveBeenCalled();
      });
    });

    describe("when a keyPath is not specified", () => {
      beforeEach(() => {
        observeHandler = jasmine.createSpy("observeHandler");
        lumine.config.set("foo.bar.baz", "value 1");
        lumine.config.onDidChange(observeHandler);
      });

      it("does not fire the given callback initially", () =>
        expect(observeHandler).not.toHaveBeenCalled());

      it("fires the callback every time any value changes", () => {
        observeHandler.calls.reset(); // clear the initial call
        lumine.config.set("foo.bar.baz", "value 2");
        expect(observeHandler).toHaveBeenCalled();
        expect(observeHandler.calls.mostRecent().args[0].newValue.foo.bar.baz).toBe("value 2");
        expect(observeHandler.calls.mostRecent().args[0].oldValue.foo.bar.baz).toBe("value 1");

        observeHandler.calls.reset();
        lumine.config.set("foo.bar.baz", "value 1");
        expect(observeHandler).toHaveBeenCalled();
        expect(observeHandler.calls.mostRecent().args[0].newValue.foo.bar.baz).toBe("value 1");
        expect(observeHandler.calls.mostRecent().args[0].oldValue.foo.bar.baz).toBe("value 2");

        observeHandler.calls.reset();
        lumine.config.set("foo.bar.int", 1);
        expect(observeHandler).toHaveBeenCalled();
        expect(observeHandler.calls.mostRecent().args[0].newValue.foo.bar.int).toBe(1);
        expect(observeHandler.calls.mostRecent().args[0].oldValue.foo.bar.int).toBe(undefined);
      });
    });

    describe("when a 'scope' is given", () =>
      it("calls the supplied callback when the value at the descriptor/keypath changes", () => {
        const changeSpy = jasmine.createSpy("onDidChange callback");
        lumine.config.onDidChange(
          "foo.bar.baz",
          { scope: [".source.coffee", ".string.quoted.double.coffee"] },
          changeSpy,
        );

        lumine.config.set("foo.bar.baz", 12);
        expect(changeSpy).toHaveBeenCalledWith({
          oldValue: undefined,
          newValue: 12,
        });
        changeSpy.calls.reset();

        lumine.config.set("foo.bar.baz", 22, {
          scopeSelector: ".source .string.quoted.double",
          source: "a",
        });
        expect(changeSpy).toHaveBeenCalledWith({ oldValue: 12, newValue: 22 });
        changeSpy.calls.reset();

        lumine.config.set("foo.bar.baz", 42, {
          scopeSelector: ".source.coffee .string.quoted.double.coffee",
          source: "b",
        });
        expect(changeSpy).toHaveBeenCalledWith({ oldValue: 22, newValue: 42 });
        changeSpy.calls.reset();

        lumine.config.unset(null, {
          scopeSelector: ".source.coffee .string.quoted.double.coffee",
          source: "b",
        });
        expect(changeSpy).toHaveBeenCalledWith({ oldValue: 42, newValue: 22 });
        changeSpy.calls.reset();

        lumine.config.unset(null, {
          scopeSelector: ".source .string.quoted.double",
          source: "a",
        });
        expect(changeSpy).toHaveBeenCalledWith({ oldValue: 22, newValue: 12 });
        changeSpy.calls.reset();

        lumine.config.set("foo.bar.baz", undefined);
        expect(changeSpy).toHaveBeenCalledWith({
          oldValue: 12,
          newValue: undefined,
        });
        changeSpy.calls.reset();
      }));
  });

  describe(".observe(keyPath, {scope})", () => {
    let [observeHandler, observeSubscription] = [];

    beforeEach(() => {
      observeHandler = jasmine.createSpy("observeHandler");
      lumine.config.set("foo.bar.baz", "value 1");
      observeSubscription = lumine.config.observe("foo.bar.baz", observeHandler);
    });

    it("fires the given callback with the current value at the keypath", () =>
      expect(observeHandler).toHaveBeenCalledWith("value 1"));

    it("fires the callback every time the observed value changes", () => {
      observeHandler.calls.reset(); // clear the initial call
      lumine.config.set("foo.bar.baz", "value 2");
      expect(observeHandler).toHaveBeenCalledWith("value 2");

      observeHandler.calls.reset();
      lumine.config.set("foo.bar.baz", "value 1");
      expect(observeHandler).toHaveBeenCalledWith("value 1");
      advanceClock(100); // complete pending save that was requested in ::set

      observeHandler.calls.reset();
      lumine.config.resetUserSettings({ foo: {} });
      expect(observeHandler).toHaveBeenCalledWith(undefined);
    });

    it("fires the callback when the observed value is deleted", () => {
      observeHandler.calls.reset(); // clear the initial call
      lumine.config.set("foo.bar.baz", undefined);
      expect(observeHandler).toHaveBeenCalledWith(undefined);
    });

    it("fires the callback when the full key path goes into and out of existence", () => {
      observeHandler.calls.reset(); // clear the initial call
      lumine.config.set("foo.bar", undefined);
      expect(observeHandler).toHaveBeenCalledWith(undefined);

      observeHandler.calls.reset();
      lumine.config.set("foo.bar.baz", "i'm back");
      expect(observeHandler).toHaveBeenCalledWith("i'm back");
    });

    it("does not fire the callback once the subscription is disposed", () => {
      observeHandler.calls.reset(); // clear the initial call
      observeSubscription.dispose();
      lumine.config.set("foo.bar.baz", "value 2");
      expect(observeHandler).not.toHaveBeenCalled();
    });

    it("does not fire the callback for a similarly named keyPath", () => {
      const bazCatHandler = jasmine.createSpy("bazCatHandler");
      observeSubscription = lumine.config.observe("foo.bar.bazCat", bazCatHandler);

      bazCatHandler.calls.reset();
      lumine.config.set("foo.bar.baz", "value 10");
      expect(bazCatHandler).not.toHaveBeenCalled();
    });

    describe("when a 'scope' is given", () => {
      let otherHandler = null;

      beforeEach(() => {
        observeSubscription.dispose();
        otherHandler = jasmine.createSpy("otherHandler");
      });

      it("allows settings to be observed in a specific scope", () => {
        lumine.config.observe("foo.bar.baz", { scope: [".some.scope"] }, observeHandler);
        lumine.config.observe("foo.bar.baz", { scope: [".another.scope"] }, otherHandler);

        lumine.config.set("foo.bar.baz", "value 2", { scopeSelector: ".some" });
        expect(observeHandler).toHaveBeenCalledWith("value 2");
        expect(otherHandler).not.toHaveBeenCalledWith("value 2");
      });

      it("calls the callback when properties with more specific selectors are removed", () => {
        const changeSpy = jasmine.createSpy();
        lumine.config.observe(
          "foo.bar.baz",
          { scope: [".source.coffee", ".string.quoted.double.coffee"] },
          changeSpy,
        );
        expect(changeSpy).toHaveBeenCalledWith("value 1");
        changeSpy.calls.reset();

        lumine.config.set("foo.bar.baz", 12);
        expect(changeSpy).toHaveBeenCalledWith(12);
        changeSpy.calls.reset();

        lumine.config.set("foo.bar.baz", 22, {
          scopeSelector: ".source .string.quoted.double",
          source: "a",
        });
        expect(changeSpy).toHaveBeenCalledWith(22);
        changeSpy.calls.reset();

        lumine.config.set("foo.bar.baz", 42, {
          scopeSelector: ".source.coffee .string.quoted.double.coffee",
          source: "b",
        });
        expect(changeSpy).toHaveBeenCalledWith(42);
        changeSpy.calls.reset();

        lumine.config.unset(null, {
          scopeSelector: ".source.coffee .string.quoted.double.coffee",
          source: "b",
        });
        expect(changeSpy).toHaveBeenCalledWith(22);
        changeSpy.calls.reset();

        lumine.config.unset(null, {
          scopeSelector: ".source .string.quoted.double",
          source: "a",
        });
        expect(changeSpy).toHaveBeenCalledWith(12);
        changeSpy.calls.reset();

        lumine.config.set("foo.bar.baz", undefined);
        expect(changeSpy).toHaveBeenCalledWith(undefined);
        changeSpy.calls.reset();
      });
    });
  });

  describe(".transact(callback)", () => {
    let changeSpy = null;

    beforeEach(() => {
      changeSpy = jasmine.createSpy("onDidChange callback");
      lumine.config.onDidChange("foo.bar.baz", changeSpy);
    });

    it("allows only one change event for the duration of the given callback", () => {
      lumine.config.transact(() => {
        lumine.config.set("foo.bar.baz", 1);
        lumine.config.set("foo.bar.baz", 2);
        lumine.config.set("foo.bar.baz", 3);
      });

      expect(changeSpy.calls.count()).toBe(1);
      expect(changeSpy.calls.argsFor(0)[0]).toEqual({
        newValue: 3,
        oldValue: undefined,
      });
    });

    it("does not emit an event if no changes occur while paused", () => {
      lumine.config.transact(() => {});
      expect(changeSpy).not.toHaveBeenCalled();
    });
  });

  describe(".transactAsync(callback)", () => {
    let changeSpy = null;

    beforeEach(() => {
      changeSpy = jasmine.createSpy("onDidChange callback");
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

      expect(promiseResult).toBe("a result");
      expect(changeSpy.calls.count()).toBe(1);
      expect(changeSpy.calls.argsFor(0)[0]).toEqual({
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

      expect(promiseError.message).toBe("an error");
      expect(changeSpy.calls.count()).toBe(1);
      expect(changeSpy.calls.argsFor(0)[0]).toEqual({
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

      expect(promiseError).toBe(error);
      expect(changeSpy.calls.count()).toBe(1);
      expect(changeSpy.calls.argsFor(0)[0]).toEqual({
        newValue: 3,
        oldValue: undefined,
      });
    });
  });

  describe(".getSources()", () => {
    it("returns an array of all of the config's source names", () => {
      expect(lumine.config.getSources()).toEqual([]);

      lumine.config.set("a.b", 1, { scopeSelector: ".x1", source: "source-1" });
      lumine.config.set("a.c", 1, { scopeSelector: ".x1", source: "source-1" });
      lumine.config.set("a.b", 2, { scopeSelector: ".x2", source: "source-2" });
      lumine.config.set("a.b", 1, { scopeSelector: ".x3", source: "source-3" });

      expect(lumine.config.getSources()).toEqual(["source-1", "source-2", "source-3"]);
    });
  });

  describe(".save()", () => {
    it("calls the save callback with any non-default properties", () => {
      lumine.config.set("a.b.c", 1);
      lumine.config.set("a.b.d", 2);
      lumine.config.set("x.y.z", 3);
      lumine.config.setDefaults("a.b", { e: 4, f: 5 });

      lumine.config.save();
      expect(savedSettings).toEqual([{ "*": lumine.config.settings }]);
    });

    it("serializes properties in alphabetical order", () => {
      lumine.config.set("foo", 1);
      lumine.config.set("bar", 2);
      lumine.config.set("baz.foo", 3);
      lumine.config.set("baz.bar", 4);

      savedSettings.length = 0;
      lumine.config.save();

      const writtenConfig = savedSettings[0];
      expect(writtenConfig).toEqual({ "*": lumine.config.settings });

      let expectedKeys = ["bar", "baz", "foo"];
      let foundKeys = [];
      for (const key in writtenConfig["*"]) {
        if (expectedKeys.includes(key)) {
          foundKeys.push(key);
        }
      }
      expect(foundKeys).toEqual(expectedKeys);
      expectedKeys = ["bar", "foo"];
      foundKeys = [];
      for (const key in writtenConfig["*"]["baz"]) {
        if (expectedKeys.includes(key)) {
          foundKeys.push(key);
        }
      }
      expect(foundKeys).toEqual(expectedKeys);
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
        expect(writtenConfig).toEqual({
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
        expect(lumine.config.get("foo.bar")).toBe("baz");
        expect(lumine.config.get("foo.bar", { scope: [".source.ruby"] })).toBe("more-specific");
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
        expect(lumine.config.get("foo.int")).toBe(12);
        expect(lumine.config.get("foo.bar")).toBe("omg");
        expect(lumine.config.get("foo.int", { scope: [".source.ruby"] })).toBe(12);
        expect(lumine.config.get("foo.bar", { scope: [".source.ruby"] })).toBe("scoped");
      });
    });

    it("updates the config data based on the file contents", () => {
      lumine.config.resetUserSettings({ foo: { bar: "baz" } });
      expect(lumine.config.get("foo.bar")).toBe("baz");
    });

    it("notifies observers for updated keypaths on load", () => {
      const observeHandler = jasmine.createSpy("observeHandler");
      lumine.config.observe("foo.bar", observeHandler);
      lumine.config.resetUserSettings({ foo: { bar: "baz" } });
      expect(observeHandler).toHaveBeenCalledWith("baz");
    });

    describe("when the config file contains values that do not adhere to the schema", () => {
      it("updates the only the settings that have values matching the schema", () => {
        lumine.config.resetUserSettings({
          foo: {
            bar: "baz",
            int: "bad value",
          },
        });
        expect(lumine.config.get("foo.bar")).toBe("baz");
        expect(lumine.config.get("foo.int")).toBe(12);
        expect(console.warn).toHaveBeenCalled();
        expect(console.warn.calls.mostRecent().args[0]).toContain("foo.int");
      });
    });

    it("does not fire a change event for paths that did not change", () => {
      lumine.config.resetUserSettings({
        foo: { bar: "baz", int: 3 },
      });

      const noChangeSpy = jasmine.createSpy("unchanged");
      lumine.config.onDidChange("foo.bar", noChangeSpy);

      lumine.config.resetUserSettings({
        foo: { bar: "baz", int: 4 },
      });

      expect(noChangeSpy).not.toHaveBeenCalled();
      expect(lumine.config.get("foo.bar")).toBe("baz");
      expect(lumine.config.get("foo.int")).toBe(4);
    });

    it("does not fire a change event for paths whose non-primitive values did not change", () => {
      lumine.config.setSchema("foo.bar", {
        type: "array",
        items: {
          type: "string",
        },
      });

      lumine.config.resetUserSettings({
        foo: { bar: ["baz", "quux"], int: 2 },
      });

      const noChangeSpy = jasmine.createSpy("unchanged");
      lumine.config.onDidChange("foo.bar", noChangeSpy);

      lumine.config.resetUserSettings({
        foo: { bar: ["baz", "quux"], int: 2 },
      });

      expect(noChangeSpy).not.toHaveBeenCalled();
      expect(lumine.config.get("foo.bar")).toEqual(["baz", "quux"]);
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

        expect(events.length).toBe(1);
        expect(events[0]).toEqual({ oldValue: 2, newValue: 12 });
      });
    });

    it("keeps all the global scope settings after overriding one", () => {
      lumine.config.resetUserSettings({
        "*": {
          foo: {
            bar: "baz",
            int: 99,
          },
        },
      });

      lumine.config.set("foo.int", 50, { scopeSelector: "*" });

      advanceClock(100);

      expect(savedSettings[0]["*"].foo).toEqual({
        bar: "baz",
        int: 50,
      });
      expect(lumine.config.get("foo.int", { scope: ["*"] })).toEqual(50);
      expect(lumine.config.get("foo.bar", { scope: ["*"] })).toEqual("baz");
      expect(lumine.config.get("foo.int")).toEqual(50);
    });
  });

  describe(".pushAtKeyPath(keyPath, value)", () => {
    it("pushes the given value to the array at the key path and updates observers", () => {
      lumine.config.set("foo.bar.baz", ["a"]);
      const observeHandler = jasmine.createSpy("observeHandler");
      lumine.config.observe("foo.bar.baz", observeHandler);
      observeHandler.calls.reset();

      expect(lumine.config.pushAtKeyPath("foo.bar.baz", "b")).toBe(2);
      expect(lumine.config.get("foo.bar.baz")).toEqual(["a", "b"]);
      expect(observeHandler).toHaveBeenCalledWith(lumine.config.get("foo.bar.baz"));
    });
  });

  describe(".unshiftAtKeyPath(keyPath, value)", () => {
    it("unshifts the given value to the array at the key path and updates observers", () => {
      lumine.config.set("foo.bar.baz", ["b"]);
      const observeHandler = jasmine.createSpy("observeHandler");
      lumine.config.observe("foo.bar.baz", observeHandler);
      observeHandler.calls.reset();

      expect(lumine.config.unshiftAtKeyPath("foo.bar.baz", "a")).toBe(2);
      expect(lumine.config.get("foo.bar.baz")).toEqual(["a", "b"]);
      expect(observeHandler).toHaveBeenCalledWith(lumine.config.get("foo.bar.baz"));
    });
  });

  describe(".removeAtKeyPath(keyPath, value)", () => {
    it("removes the given value from the array at the key path and updates observers", () => {
      lumine.config.set("foo.bar.baz", ["a", "b", "c"]);
      const observeHandler = jasmine.createSpy("observeHandler");
      lumine.config.observe("foo.bar.baz", observeHandler);
      observeHandler.calls.reset();

      expect(lumine.config.removeAtKeyPath("foo.bar.baz", "b")).toEqual(["a", "c"]);
      expect(lumine.config.get("foo.bar.baz")).toEqual(["a", "c"]);
      expect(observeHandler).toHaveBeenCalledWith(lumine.config.get("foo.bar.baz"));
    });
  });

  describe(".setDefaults(keyPath, defaults)", () => {
    it("assigns any previously-unassigned keys to the object at the key path", () => {
      lumine.config.set("foo.bar.baz", { a: 1 });
      lumine.config.setDefaults("foo.bar.baz", { a: 2, b: 3, c: 4 });
      expect(lumine.config.get("foo.bar.baz.a")).toBe(1);
      expect(lumine.config.get("foo.bar.baz.b")).toBe(3);
      expect(lumine.config.get("foo.bar.baz.c")).toBe(4);

      lumine.config.setDefaults("foo.quux", { x: 0, y: 1 });
      expect(lumine.config.get("foo.quux.x")).toBe(0);
      expect(lumine.config.get("foo.quux.y")).toBe(1);
    });

    it("emits an updated event", () => {
      const updatedCallback = jasmine.createSpy("updated");
      lumine.config.onDidChange("foo.bar.baz.a", updatedCallback);
      expect(updatedCallback.calls.count()).toBe(0);
      lumine.config.setDefaults("foo.bar.baz", { a: 2 });
      expect(updatedCallback.calls.count()).toBe(1);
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

      expect(lumine.config.getSchema("foo")).toEqual({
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
      expect(lumine.config.getSchema("foo.bar").scopeResolution).toBeUndefined();
      expect(lumine.config.getSchema("foo.bar.explicitBase").scopeResolution).toBe("base");
      expect(lumine.config.getSchema("foo.bar.contextual").scopeResolution).toBe("grammar");
      expect(() =>
        lumine.config.setSchema("foo.invalid", {
          type: "object",
          properties: {
            setting: { type: "boolean", scopeResolution: "sometimes" },
          },
        }),
      ).toThrowError(/scopeResolution must be/);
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
      expect(lumine.config.get("foo.bar.anInt")).toBe(12);
      expect(lumine.config.get("foo.bar.anObject")).toEqual({
        nestedInt: 24,
        nestedObject: {
          superNestedInt: 36,
        },
      });

      expect(lumine.config.get("foo")).toEqual({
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
      expect(lumine.config.get("foo")).toEqual({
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
      expect(lumine.config.get("foo.bar.anInt")).toBe(12);
      expect(lumine.config.getSchema("foo.bar.anInt")).toEqual({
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

      expect(lumine.config.getSchema("foo.bar")).toEqual({
        type: "object",
        properties: {
          anInt: {
            type: "integer",
            default: 12,
          },
        },
      });

      expect(lumine.config.getSchema("foo.bar.anInt")).toEqual({
        type: "integer",
        default: 12,
      });

      expect(lumine.config.getSchema("foo.baz")).toEqual({ type: "any" });
      expect(lumine.config.getSchema("foo.bar.anInt.baz")).toBe(null);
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

      expect(lumine.config.get("foo.bar.str")).toBe("ok");
      expect(lumine.config.get("foo.bar.str", { scope: [".source.js"] })).toBe("omg");
      expect(lumine.config.get("foo.bar.str", { scope: [".source.coffee"] })).toBe("ok");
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
        expect(lumine.config.set("foo.bar.str", "global")).toBe(true);
        expect(
          lumine.config.set("foo.bar.str", "scoped", {
            scopeSelector: ".source.js",
          }),
        ).toBe(true);
        expect(lumine.config.get("foo.bar.str")).toBe("global");
        expect(lumine.config.get("foo.bar.str", { scope: [".source.js"] })).toBe("scoped");

        expect(lumine.config.set("foo.bar.noschema", "nsGlobal")).toBe(true);
        expect(
          lumine.config.set("foo.bar.noschema", "nsScoped", {
            scopeSelector: ".source.js",
          }),
        ).toBe(true);
        expect(lumine.config.get("foo.bar.noschema")).toBe("nsGlobal");
        expect(lumine.config.get("foo.bar.noschema", { scope: [".source.js"] })).toBe("nsScoped");

        expect(lumine.config.set("foo.bar.int", "nope")).toBe(true);
        expect(
          lumine.config.set("foo.bar.int", "notanint", {
            scopeSelector: ".source.js",
          }),
        ).toBe(true);
        expect(
          lumine.config.set("foo.bar.int", 23, {
            scopeSelector: ".source.coffee",
          }),
        ).toBe(true);
        expect(lumine.config.get("foo.bar.int")).toBe("nope");
        expect(lumine.config.get("foo.bar.int", { scope: [".source.js"] })).toBe("notanint");
        expect(lumine.config.get("foo.bar.int", { scope: [".source.coffee"] })).toBe(23);

        lumine.config.setSchema("foo.bar", schema);

        expect(lumine.config.get("foo.bar.str")).toBe("global");
        expect(lumine.config.get("foo.bar.str", { scope: [".source.js"] })).toBe("scoped");
        expect(lumine.config.get("foo.bar.noschema")).toBe("nsGlobal");
        expect(lumine.config.get("foo.bar.noschema", { scope: [".source.js"] })).toBe("nsScoped");

        expect(lumine.config.get("foo.bar.int")).toBe(2);
        expect(lumine.config.get("foo.bar.int", { scope: [".source.js"] })).toBe(2);
        expect(lumine.config.get("foo.bar.int", { scope: [".source.coffee"] })).toBe(23);
      });

      it("sets all values that adhere to the schema", () => {
        expect(lumine.config.set("foo.bar.int", 10)).toBe(true);
        expect(lumine.config.set("foo.bar.int", 15, { scopeSelector: ".source.js" })).toBe(true);
        expect(
          lumine.config.set("foo.bar.int", 23, {
            scopeSelector: ".source.coffee",
          }),
        ).toBe(true);
        expect(lumine.config.get("foo.bar.int")).toBe(10);
        expect(lumine.config.get("foo.bar.int", { scope: [".source.js"] })).toBe(15);
        expect(lumine.config.get("foo.bar.int", { scope: [".source.coffee"] })).toBe(23);

        lumine.config.setSchema("foo.bar", schema);

        expect(lumine.config.get("foo.bar.int")).toBe(10);
        expect(lumine.config.get("foo.bar.int", { scope: [".source.js"] })).toBe(15);
        expect(lumine.config.get("foo.bar.int", { scope: [".source.coffee"] })).toBe(23);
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
        expect(lumine.config.get("foo.bar.anInt")).toBe(123);
      });

      it("does not allow infinity", () => {
        lumine.config.set("foo.bar.anInt", Infinity);
        expect(lumine.config.get("foo.bar.anInt")).toBe(12);
      });

      it("coerces a float to an int", () => {
        lumine.config.set("foo.bar.anInt", 12.3);
        expect(lumine.config.get("foo.bar.anInt")).toBe(12);
      });

      it("will not set non-integers", () => {
        lumine.config.set("foo.bar.anInt", null);
        expect(lumine.config.get("foo.bar.anInt")).toBe(12);

        lumine.config.set("foo.bar.anInt", "nope");
        expect(lumine.config.get("foo.bar.anInt")).toBe(12);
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
          expect(lumine.config.get("foo.bar.anInt")).toBe(20);

          lumine.config.set("foo.bar.anInt", "1");
          expect(lumine.config.get("foo.bar.anInt")).toBe(10);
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
        expect(lumine.config.get("foo.bar.anInt")).toBe(123);

        lumine.config.set("foo.bar.anInt", "cats");
        expect(lumine.config.get("foo.bar.anInt")).toBe("cats");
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
        expect(lumine.config.get("foo.bar")).toBe("ok");

        lumine.config.set("foo.bar", false);
        expect(lumine.config.get("foo.bar")).toBe(false);

        lumine.config.set("foo.bar", undefined);
        expect(lumine.config.get("foo.bar")).toBe("def");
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
        expect(lumine.config.get("foo.bar.aFloat")).toBe(12.23);
      });

      it("will not set non-numbers", () => {
        lumine.config.set("foo.bar.aFloat", null);
        expect(lumine.config.get("foo.bar.aFloat")).toBe(12.1);

        lumine.config.set("foo.bar.aFloat", "nope");
        expect(lumine.config.get("foo.bar.aFloat")).toBe(12.1);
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
          expect(lumine.config.get("foo.bar.aFloat")).toBe(25.4);

          lumine.config.set("foo.bar.aFloat", "1.0");
          expect(lumine.config.get("foo.bar.aFloat")).toBe(11.2);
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
        expect(lumine.config.get("foo.bar.aBool")).toBe(true);
        lumine.config.set("foo.bar.aBool", "false");
        expect(lumine.config.get("foo.bar.aBool")).toBe(false);
        lumine.config.set("foo.bar.aBool", "TRUE");
        expect(lumine.config.get("foo.bar.aBool")).toBe(true);
        lumine.config.set("foo.bar.aBool", "FALSE");
        expect(lumine.config.get("foo.bar.aBool")).toBe(false);
        lumine.config.set("foo.bar.aBool", 1);
        expect(lumine.config.get("foo.bar.aBool")).toBe(false);
        lumine.config.set("foo.bar.aBool", 0);
        expect(lumine.config.get("foo.bar.aBool")).toBe(false);
        lumine.config.set("foo.bar.aBool", {});
        expect(lumine.config.get("foo.bar.aBool")).toBe(false);
        lumine.config.set("foo.bar.aBool", null);
        expect(lumine.config.get("foo.bar.aBool")).toBe(false);
      });

      it("reverts back to the default value when undefined is passed to set", () => {
        lumine.config.set("foo.bar.aBool", "false");
        expect(lumine.config.get("foo.bar.aBool")).toBe(false);

        lumine.config.set("foo.bar.aBool", undefined);
        expect(lumine.config.get("foo.bar.aBool")).toBe(true);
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
        expect(lumine.config.get("foo.bar.aString")).toBe("yep");
      });

      it("will only set strings", () => {
        expect(lumine.config.set("foo.bar.aString", 123)).toBe(false);
        expect(lumine.config.get("foo.bar.aString")).toBe("ok");

        expect(lumine.config.set("foo.bar.aString", true)).toBe(false);
        expect(lumine.config.get("foo.bar.aString")).toBe("ok");

        expect(lumine.config.set("foo.bar.aString", null)).toBe(false);
        expect(lumine.config.get("foo.bar.aString")).toBe("ok");

        expect(lumine.config.set("foo.bar.aString", [])).toBe(false);
        expect(lumine.config.get("foo.bar.aString")).toBe("ok");

        expect(lumine.config.set("foo.bar.aString", { nope: "nope" })).toBe(false);
        expect(lumine.config.get("foo.bar.aString")).toBe("ok");
      });

      it("does not allow setting children of that key-path", () => {
        expect(lumine.config.set("foo.bar.aString.something", 123)).toBe(false);
        expect(lumine.config.get("foo.bar.aString")).toBe("ok");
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
          expect(lumine.config.get("foo.bar.aString")).toBe("abc");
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
        expect(lumine.config.get("foo.bar")).toEqual({
          anInt: 23,
          nestedObject: {
            nestedBool: true,
          },
        });
      });

      it("will set only the values that adhere to the schema", () => {
        expect(
          lumine.config.set("foo.bar", {
            anInt: "nope",
            nestedObject: {
              nestedBool: true,
            },
          }),
        ).toBe(true);
        expect(lumine.config.get("foo.bar.anInt")).toEqual(12);
        expect(lumine.config.get("foo.bar.nestedObject.nestedBool")).toEqual(true);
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

          expect(lumine.config.set("foo.bar", { anInt: 5, somethingElse: "ok" })).toBe(true);
          expect(lumine.config.get("foo.bar.anInt")).toBe(5);
          expect(lumine.config.get("foo.bar.somethingElse")).toBeUndefined();

          expect(lumine.config.set("foo.bar.somethingElse", { anInt: 5 })).toBe(false);
          expect(lumine.config.get("foo.bar.somethingElse")).toBeUndefined();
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

          expect(lumine.config.set("foo.bar", { anInt: 5, somethingElse: "ok" })).toBe(true);
          expect(lumine.config.get("foo.bar.anInt")).toBe(5);
          expect(lumine.config.get("foo.bar.somethingElse")).toBe("ok");

          expect(lumine.config.set("foo.bar.somethingElse", 7)).toBe(false);
          expect(lumine.config.get("foo.bar.somethingElse")).toBe("ok");

          expect(lumine.config.set("foo.bar", { anInt: 6, somethingElse: 7 })).toBe(true);
          expect(lumine.config.get("foo.bar.anInt")).toBe(6);
          expect(lumine.config.get("foo.bar.somethingElse")).toBe(undefined);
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
        expect(lumine.config.get("foo.bar")).toEqual([2, 3, 4]);
      });

      it("does not allow setting children of that key-path", () => {
        expect(lumine.config.set("foo.bar.child", 123)).toBe(false);
        expect(lumine.config.set("foo.bar.child.grandchild", 123)).toBe(false);
        expect(lumine.config.get("foo.bar")).toEqual([1, 2, 3]);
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
        expect(lumine.config.set("foo.bar", [25])).toBe(true);
        expect(lumine.config.get("foo.bar")).toEqual([25]);

        expect(lumine.config.set("foo.bar", [10, 75])).toBe(true);
        expect(lumine.config.get("foo.bar")).toEqual([10, 75]);
      });

      it("rejects an array with too few or too many items, leaving the value alone", () => {
        lumine.config.set("foo.bar", [10, 75]);

        expect(lumine.config.set("foo.bar", [])).toBe(false);
        expect(lumine.config.get("foo.bar")).toEqual([10, 75]);

        expect(lumine.config.set("foo.bar", [1, 2, 3])).toBe(false);
        expect(lumine.config.get("foo.bar")).toEqual([10, 75]);
      });

      it("bounds the length that survives item coercion rather than the length given", () => {
        // Both items fail the item schema and are dropped, so what would have
        // been set is the empty array rather than the pair that was passed.
        expect(lumine.config.set("foo.bar", ["nope", "also nope"])).toBe(false);
        expect(lumine.config.get("foo.bar")).toEqual([0, 50]);
      });

      it("still clamps each item to the item schema's minimum and maximum", () => {
        expect(lumine.config.set("foo.bar", [-20, 400])).toBe(true);
        expect(lumine.config.get("foo.bar")).toEqual([0, 100]);
      });
    });

    describe('when the value has a "color" type', () => {
      beforeEach(() => {
        const schema = {
          type: "color",
          default: "white",
        };
        lumine.config.setSchema("foo.bar.aColor", schema);
      });

      it("returns a Color object", () => {
        let color = lumine.config.get("foo.bar.aColor");
        expect(color.toHexString()).toBe("#ffffff");
        expect(color.toRGBAString()).toBe("rgba(255, 255, 255, 1)");

        color.red = 0;
        color.green = 0;
        color.blue = 0;
        color.alpha = 0;
        lumine.config.set("foo.bar.aColor", color);

        color = lumine.config.get("foo.bar.aColor");
        expect(color.toHexString()).toBe("#000000");
        expect(color.toRGBAString()).toBe("rgba(0, 0, 0, 0)");

        color.red = 300;
        color.green = -200;
        color.blue = -1;
        color.alpha = "not see through";
        lumine.config.set("foo.bar.aColor", color);

        color = lumine.config.get("foo.bar.aColor");
        expect(color.toHexString()).toBe("#ff0000");
        expect(color.toRGBAString()).toBe("rgba(255, 0, 0, 1)");

        color.red = 11;
        color.green = 11;
        color.blue = 124;
        color.alpha = 1;
        lumine.config.set("foo.bar.aColor", color);

        color = lumine.config.get("foo.bar.aColor");
        expect(color.toHexString()).toBe("#0b0b7c");
        expect(color.toRGBAString()).toBe("rgba(11, 11, 124, 1)");
      });

      it("coerces various types to a color object", () => {
        lumine.config.set("foo.bar.aColor", "red");
        expect(lumine.config.get("foo.bar.aColor")).toEqual({
          red: 255,
          green: 0,
          blue: 0,
          alpha: 1,
        });
        lumine.config.set("foo.bar.aColor", "#020");
        expect(lumine.config.get("foo.bar.aColor")).toEqual({
          red: 0,
          green: 34,
          blue: 0,
          alpha: 1,
        });
        lumine.config.set("foo.bar.aColor", "#abcdef");
        expect(lumine.config.get("foo.bar.aColor")).toEqual({
          red: 171,
          green: 205,
          blue: 239,
          alpha: 1,
        });
        lumine.config.set("foo.bar.aColor", "rgb(1,2,3)");
        expect(lumine.config.get("foo.bar.aColor")).toEqual({
          red: 1,
          green: 2,
          blue: 3,
          alpha: 1,
        });
        lumine.config.set("foo.bar.aColor", "rgba(4,5,6,.7)");
        expect(lumine.config.get("foo.bar.aColor")).toEqual({
          red: 4,
          green: 5,
          blue: 6,
          alpha: 0.7,
        });
        lumine.config.set("foo.bar.aColor", "hsl(120,100%,50%)");
        expect(lumine.config.get("foo.bar.aColor")).toEqual({
          red: 0,
          green: 255,
          blue: 0,
          alpha: 1,
        });
        lumine.config.set("foo.bar.aColor", "hsla(120,100%,50%,0.3)");
        expect(lumine.config.get("foo.bar.aColor")).toEqual({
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
        expect(lumine.config.get("foo.bar.aColor")).toEqual({
          red: 100,
          green: 255,
          blue: 2,
          alpha: 0.5,
        });
        lumine.config.set("foo.bar.aColor", { red: 255 });
        expect(lumine.config.get("foo.bar.aColor")).toEqual({
          red: 255,
          green: 0,
          blue: 0,
          alpha: 1,
        });
        lumine.config.set("foo.bar.aColor", { red: 1000 });
        expect(lumine.config.get("foo.bar.aColor")).toEqual({
          red: 255,
          green: 0,
          blue: 0,
          alpha: 1,
        });
        lumine.config.set("foo.bar.aColor", { red: "dark" });
        expect(lumine.config.get("foo.bar.aColor")).toEqual({
          red: 0,
          green: 0,
          blue: 0,
          alpha: 1,
        });
      });

      it("reverts back to the default value when undefined is passed to set", () => {
        lumine.config.set("foo.bar.aColor", undefined);
        expect(lumine.config.get("foo.bar.aColor")).toEqual({
          red: 255,
          green: 255,
          blue: 255,
          alpha: 1,
        });
      });

      it("will not set non-colors", () => {
        lumine.config.set("foo.bar.aColor", null);
        expect(lumine.config.get("foo.bar.aColor")).toEqual({
          red: 255,
          green: 255,
          blue: 255,
          alpha: 1,
        });

        lumine.config.set("foo.bar.aColor", "nope");
        expect(lumine.config.get("foo.bar.aColor")).toEqual({
          red: 255,
          green: 255,
          blue: 255,
          alpha: 1,
        });

        lumine.config.set("foo.bar.aColor", 30);
        expect(lumine.config.get("foo.bar.aColor")).toEqual({
          red: 255,
          green: 255,
          blue: 255,
          alpha: 1,
        });

        lumine.config.set("foo.bar.aColor", false);
        expect(lumine.config.get("foo.bar.aColor")).toEqual({
          red: 255,
          green: 255,
          blue: 255,
          alpha: 1,
        });
      });

      it("returns a clone of the Color when returned in a parent object", () => {
        const color1 = lumine.config.get("foo.bar").aColor;
        const color2 = lumine.config.get("foo.bar").aColor;
        expect(color1.toRGBAString()).toBe("rgba(255, 255, 255, 1)");
        expect(color2.toRGBAString()).toBe("rgba(255, 255, 255, 1)");
        expect(color1).not.toBe(color2);
        expect(color1).toEqual(color2);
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
        expect(lumine.config.set("foo.bar.str", "nope")).toBe(false);
        expect(lumine.config.get("foo.bar.str")).toBe("ok");

        expect(lumine.config.set("foo.bar.str", "one")).toBe(true);
        expect(lumine.config.get("foo.bar.str")).toBe("one");
      });

      it("will only set an integer when the integer is in the enum values", () => {
        expect(lumine.config.set("foo.bar.int", "400")).toBe(false);
        expect(lumine.config.get("foo.bar.int")).toBe(2);

        expect(lumine.config.set("foo.bar.int", "3")).toBe(true);
        expect(lumine.config.get("foo.bar.int")).toBe(3);
      });

      it("will only set an array when the array values are in the enum values", () => {
        expect(lumine.config.set("foo.bar.arr", ["one", "five"])).toBe(true);
        expect(lumine.config.get("foo.bar.arr")).toEqual(["one"]);

        expect(lumine.config.set("foo.bar.arr", ["two", "three"])).toBe(true);
        expect(lumine.config.get("foo.bar.arr")).toEqual(["two", "three"]);
      });

      it("will honor the enum when specified as an array", () => {
        expect(lumine.config.set("foo.bar.str_options", "one")).toBe(true);
        expect(lumine.config.get("foo.bar.str_options")).toEqual("one");

        expect(lumine.config.set("foo.bar.str_options", "two")).toBe(true);
        expect(lumine.config.get("foo.bar.str_options")).toEqual("two");

        expect(lumine.config.set("foo.bar.str_options", "One")).toBe(false);
        expect(lumine.config.get("foo.bar.str_options")).toEqual("two");
      });
    });
  });

  describe("when .set/.unset is called prior to .resetUserSettings", () => {
    beforeEach(() => {
      lumine.config.settingsLoaded = false;
    });

    it("ensures that early set and unset calls are replayed after the config is loaded from disk", () => {
      lumine.config.unset("foo.bar");
      lumine.config.set("foo.qux", "boo");

      expect(lumine.config.get("foo.bar")).toBeUndefined();
      expect(lumine.config.get("foo.qux")).toBe("boo");
      expect(lumine.config.get("do.ray")).toBeUndefined();

      advanceClock(100);
      expect(savedSettings.length).toBe(0);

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

      advanceClock(100);
      expect(savedSettings.length).toBe(1);
      expect(lumine.config.get("foo.bar")).toBeUndefined();
      expect(lumine.config.get("foo.qux")).toBe("boo");
      expect(lumine.config.get("do.ray")).toBe("me");
    });
  });

  describe("project specific settings", () => {
    describe("config.resetProjectSettings", () => {
      it("gracefully handles invalid config objects", () => {
        lumine.config.resetProjectSettings({});
        expect(lumine.config.get("foo.bar")).toBeUndefined();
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
          expect(lumine.config.get("value")).toEqual({ array: [1, { b: 2 }, 3] });
        });

        it("properly gets project settings", () => {
          lumine.config.resetProjectSettings({ "*": { foo: "wei" } }, dummyPath);
          expect(lumine.config.get("foo")).toBe("wei");
          lumine.config.resetProjectSettings({ "*": { foo: { bar: "baz" } } }, dummyPath);
          expect(lumine.config.get("foo.bar")).toBe("baz");
        });

        it("gets project settings with higher priority than regular settings", () => {
          lumine.config.set("foo", "bar");
          lumine.config.resetProjectSettings({ "*": { foo: "baz" } }, dummyPath);
          expect(lumine.config.get("foo")).toBe("baz");
        });

        it("correctly gets nested and scoped properties for project settings", () => {
          expect(lumine.config.set("foo.bar.str", "global")).toBe(true);
          expect(
            lumine.config.set("foo.bar.str", "scoped", {
              scopeSelector: ".source.js",
            }),
          ).toBe(true);
          expect(lumine.config.get("foo.bar.str")).toBe("global");
          expect(lumine.config.get("foo.bar.str", { scope: [".source.js"] })).toBe("scoped");
        });

        it("returns a deep clone of a regular property value", () => {
          lumine.config.set("value", { array: [1, { b: 2 }, 3] });
          const retrievedValue = lumine.config.get("value");
          retrievedValue.array[0] = 4;
          retrievedValue.array[1].b = 2.1;
          expect(lumine.config.get("value")).toEqual({ array: [1, { b: 2 }, 3] });
        });

        it("gets scoped values correctly", () => {
          lumine.config.set("foo", "bam", { scopeSelector: "second" });
          expect(lumine.config.get("foo", { scope: ["second"] })).toBe("bam");
          lumine.config.resetProjectSettings(
            { "*": { foo: "baz" }, second: { foo: "bar" } },
            dummyPath,
          );
          expect(lumine.config.get("foo", { scope: ["second"] })).toBe("bar");
          lumine.config.clearProjectSettings();
          expect(lumine.config.get("foo", { scope: ["second"] })).toBe("bam");
        });

        it("clears project settings correctly", () => {
          lumine.config.set("foo", "bar");
          expect(lumine.config.get("foo")).toBe("bar");
          lumine.config.resetProjectSettings(
            { "*": { foo: "baz" }, second: { foo: "bar" } },
            dummyPath,
          );
          expect(lumine.config.get("foo")).toBe("baz");
          expect(lumine.config.getSources().length).toBe(1);
          lumine.config.clearProjectSettings();
          expect(lumine.config.get("foo")).toBe("bar");
          expect(lumine.config.getSources().length).toBe(0);
        });
      });
    });

    describe("config.getAll", () => {
      const dummyPath = "/Users/dummy/path.json";
      it("gets settings in the same way .get would return them", () => {
        lumine.config.resetProjectSettings({ "*": { a: "b" } }, dummyPath);
        lumine.config.set("a", "f");
        expect(lumine.config.getAll("a")).toEqual([
          {
            scopeSelector: "*",
            value: "b",
          },
        ]);
      });

      it("keeps falsy base values", () => {
        lumine.config.set("a", false);
        expect(lumine.config.getAll("a", { scope: ["source.js"] })).toEqual([
          { scopeSelector: "*", value: false },
        ]);
      });
    });

    describe("scoped inspection and change events", () => {
      it("separates exact, inherited and effective values", () => {
        lumine.config.set("foo.bar.int", 10);
        lumine.config.set("foo.bar.int", 20, { scopeSelector: ".source" });
        lumine.config.set("foo.bar.int", 30, { scopeSelector: ".source.js" });
        expect(lumine.config.inspect("foo.bar.int", { scopeSelector: ".source.js" })).toEqual(
          jasmine.objectContaining({
            baseValue: 10,
            overrideValue: 30,
            inheritedValue: 20,
            effectiveValue: 30,
            hasOverride: true,
            variableByMatch: false,
          }),
        );
      });

      it("reports scoped-only mutations", () => {
        const spy = jasmine.createSpy("onDidChangeConfiguration");
        const subscription = lumine.config.onDidChangeConfiguration(spy);
        lumine.config.set("foo.bar.int", 20, { scopeSelector: ".source.js" });
        expect(spy).toHaveBeenCalled();
        expect(spy.calls.mostRecent().args[0].affectsConfiguration("foo.bar.int")).toBe(true);
        subscription.dispose();
      });

      it("rejects read and write option names used on the wrong operation", () => {
        expect(() => lumine.config.get("foo", { scopeSelector: ".source.js" })).toThrowError(
          TypeError,
        );
        expect(() => lumine.config.set("foo", 1, { scope: ["source.js"] })).toThrowError(TypeError);
      });
    });
  });
});
