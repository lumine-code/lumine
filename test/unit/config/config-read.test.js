const { describe, it, beforeEach } = require("node:test");
const assert = require("node:assert/strict");
const { createConfig } = require("../../helpers/config");

let config;
beforeEach((t) => {
  config = createConfig(t);
});

describe("editor scrolling defaults", () => {
  const key = "editor.wheelScrollMultiplier";
  const core = "core.wheelScrollMultiplier";
  beforeEach(() => {
    config.setSchema(null, { type: "object", properties: require("../../../src/config/schema") });
  });

  it("uses the same Core layer for direct, namespace, whole-tree and settings panel reads", () => {
    config.set(core, 1.5);
    config.set(core, 2, { local: true });
    config.resetProjectSettings({ core: { wheelScrollMultiplier: 3 } }, "project.json");
    assert.equal(config.get(key), 3);
    assert.equal(config.get("editor").wheelScrollMultiplier, 3);
    assert.equal(config.get().editor.wheelScrollMultiplier, 3);
    assert.equal(config.inspect(key).editableInheritedValue, 1.5);
    assert.equal(config.inspect(key, { local: true }).editableInheritedValue, 2);
    assert.equal(config.inspect(key).hasOverride, false);
    assert.equal(config.get(key, { sources: ["user.json"] }), undefined);
    config.clearProjectSettings();
    assert.equal(config.get(key), 2);
    config.set(core, undefined, { local: true });
    assert.equal(config.get(key), 1.5);
  });

  it("keeps an explicit half-speed setting and language overrides across Core changes", () => {
    const js = { scope: ["source.js"] };
    config.resetUserSettings({
      "*": { editor: { wheelScrollMultiplier: 0.5 } },
      ".source.js": { editor: { wheelScrollMultiplier: 0.75 } },
    });
    const values = [];
    config.observe(key, js, (value) => values.push(value));
    config.set(core, 2);
    assert.equal(config.get(key), 0.5);
    config.set(key, undefined);
    assert.equal(config.get(key), 2);
    assert.equal(config.get(key, js), 0.75);
    config.unset(key, { scopeSelector: ".source.js" });
    config.set("core", { wheelScrollMultiplier: 3 });
    assert.deepEqual(values, [0.75, 2, 3]);
  });

  it("resolves changes inside transactions and notifies once without writing Editor values", () => {
    const changes = [];
    config.onDidChangeConfiguration((event) => changes.push(event));
    config.transact(() => {
      config.set(core, 1.25);
      assert.equal(config.get(key), 1.25);
      config.set(core, 1.75);
    });
    assert.equal(changes.length, 1);
    assert.ok(changes[0].affectsConfiguration(key));
    assert.ok(!changes[0].affectsConfiguration("editor.fontSize"));
    assert.equal(config.inspect(key).hasOverride, false);
    assert.equal(config.get(key), 1.75);
  });
});

describe("inspecting a selector across sources", () => {
  it("uses one exact query and keeps each returned setting independent", (t) => {
    const scopeSelector = ".source.js";
    for (let i = 0; i < 80; i++) {
      config.set(
        "example.color",
        { value: i },
        {
          scopeSelector: i % 20 ? ".other" : scopeSelector,
          source: "provider-" + i,
        },
      );
    }
    const store = config.scopedSettingsStore;
    const exact = t.mock.method(store, "propertiesBySourceForSelector");
    const legacy = t.mock.method(store, "propertiesForSourceAndSelector");
    const result = config.inspect("example.color", { scopeSelector });
    assert.equal(exact.mock.callCount(), 1);
    assert.equal(legacy.mock.callCount(), 0);
    assert.deepEqual(result.valuesBySource, {
      "provider-0": { value: 0 },
      "provider-20": { value: 20 },
      "provider-40": { value: 40 },
      "provider-60": { value: 60 },
    });
    assert.equal(result.hasOverride, false);
    assert.deepEqual(result.effectiveValue, result.editableValue);
    assert.deepEqual(result.editableValue, result.inheritedValue);
    result.editableValue.value = 500;
    result.inheritedValue.value = 501;
    result.valuesBySource["provider-60"].value = 502;
    assert.notEqual(result.editableInheritedValue.value, 500);
    assert.notEqual(result.editableInheritedValue.value, 501);
    const next = config.inspect("example.color", { scopeSelector });
    assert.deepEqual(next.editableValue, result.effectiveValue);
    assert.deepEqual(next.valuesBySource["provider-60"], { value: 60 });
  });

  it("distinguishes source names that also exist on Object.prototype", () => {
    const scopeSelector = ".source.js";
    const source = "__proto__";
    assert.equal(config.inspect("example", { scopeSelector, source }).hasOverride, false);
    config.set("example", { enabled: true }, { scopeSelector, source });
    const inspection = config.inspect("example", { scopeSelector, source });
    assert.deepEqual(inspection.valuesBySource, { [source]: { enabled: true } });
    assert.equal(Object.getPrototypeOf(inspection.valuesBySource), Object.prototype);
    assert.deepEqual(inspection.overrideValue, { enabled: true });
    assert.equal(
      config.inspect("example", { scopeSelector, source: "constructor" }).hasOverride,
      false,
    );
    config.unset("example", { scopeSelector, source });
    assert.equal(config.inspect("example", { scopeSelector, source }).hasOverride, false);
  });
});

describe(".get(keyPath, {scope, sources, excludeSources})", () => {
  it("allows a key path's value to be read", () => {
    assert.equal(config.set("foo.bar.baz", 42), true);
    assert.equal(config.get("foo.bar.baz"), 42);
    assert.equal(config.get("foo.quux"), undefined);
  });

  it("returns a deep clone of the key path's value", () => {
    config.set("value", { array: [1, { b: 2 }, 3] });
    const retrievedValue = config.get("value");
    retrievedValue.array[0] = 4;
    retrievedValue.array[1].b = 2.1;
    assert.deepEqual(config.get("value"), { array: [1, { b: 2 }, 3] });
  });

  it("keeps edits to a scoped result out of cached values and later default merges", () => {
    const options = { scope: [".source.js"] };
    config.set("display", { size: 12, nested: { fallback: true } });
    config.set("display", { nested: { colors: ["blue"] } }, { scopeSelector: ".source.js" });
    const first = config.get("display", options);
    first.nested.colors.push("red");
    first.size = 99;
    assert.deepEqual(config.get("display", options), {
      size: 12,
      nested: { fallback: true, colors: ["blue"] },
    });
    config.set("display.size", 16);
    assert.equal(config.get("display", options).size, 16);
  });

  it("merges defaults into the returned value if both the assigned value and the default value are objects", () => {
    config.setDefaults("foo.bar", { baz: 1, ok: 2 });
    config.set("foo.bar", { baz: 3 });
    assert.deepEqual(config.get("foo.bar"), { baz: 3, ok: 2 });

    config.setDefaults("other", { baz: 1 });
    config.set("other", 7);
    assert.equal(config.get("other"), 7);

    config.set("bar.baz", { a: 3 });
    config.setDefaults("bar", { baz: 7 });
    assert.deepEqual(config.get("bar.baz"), { a: 3 });
  });

  describe("when a 'sources' option is specified", () => {
    it("only retrieves values from the specified sources", () => {
      config.set("x.y", 1, { scopeSelector: ".foo", source: "a" });
      config.set("x.y", 2, { scopeSelector: ".foo", source: "b" });
      config.set("x.y", 3, { scopeSelector: ".foo", source: "c" });
      config.setSchema("x.y", { type: "integer", default: 4 });

      assert.equal(config.get("x.y", { sources: ["a"], scope: [".foo"] }), 1);
      assert.equal(config.get("x.y", { sources: ["b"], scope: [".foo"] }), 2);
      assert.equal(config.get("x.y", { sources: ["c"], scope: [".foo"] }), 3);
      // Schema defaults never match a specific source. We could potentially add a special "schema" source.
      assert.equal(config.get("x.y", { sources: ["x"], scope: [".foo"] }), undefined);

      assert.equal(config.get(null, { sources: ["a"], scope: [".foo"] }).x.y, 1);
    });
  });

  describe("when an 'excludeSources' option is specified", () => {
    it("only retrieves values from the specified sources", () => {
      config.set("x.y", 0);
      config.set("x.y", 1, { scopeSelector: ".foo", source: "a" });
      config.set("x.y", 2, { scopeSelector: ".foo", source: "b" });
      config.set("x.y", 3, { scopeSelector: ".foo", source: "c" });
      config.setSchema("x.y", { type: "integer", default: 4 });

      assert.equal(config.get("x.y", { excludeSources: ["a"], scope: [".foo"] }), 3);
      assert.equal(config.get("x.y", { excludeSources: ["c"], scope: [".foo"] }), 2);
      assert.equal(
        config.get("x.y", {
          excludeSources: ["b", "c"],
          scope: [".foo"],
        }),
        1,
      );
      assert.equal(
        config.get("x.y", {
          excludeSources: ["b", "c", "a"],
          scope: [".foo"],
        }),
        0,
      );
      assert.equal(
        config.get("x.y", {
          excludeSources: ["b", "c", "a", config.getUserConfigPath()],
          scope: [".foo"],
        }),
        4,
      );
      assert.equal(
        config.get("x.y", {
          excludeSources: [config.getUserConfigPath()],
        }),
        4,
      );
    });
  });

  describe("when a 'scope' option is given", () => {
    it("returns the property with the most specific scope selector", () => {
      config.set("foo.bar.baz", 42, {
        scopeSelector: ".source.coffee .string.quoted.double.coffee",
      });
      config.set("foo.bar.baz", 22, {
        scopeSelector: ".source .string.quoted.double",
      });
      config.set("foo.bar.baz", 11, { scopeSelector: ".source" });

      assert.equal(
        config.get("foo.bar.baz", {
          scope: [".source.coffee", ".string.quoted.double.coffee"],
        }),
        42,
      );
      assert.equal(
        config.get("foo.bar.baz", {
          scope: [".source.js", ".string.quoted.double.js"],
        }),
        22,
      );
      assert.equal(
        config.get("foo.bar.baz", {
          scope: [".source.js", ".variable.assignment.js"],
        }),
        11,
      );
      assert.equal(config.get("foo.bar.baz", { scope: [".text"] }), undefined);
    });

    it("favors the most recently added properties in the event of a specificity tie", () => {
      config.set("foo.bar.baz", 42, {
        scopeSelector: ".source.coffee .string.quoted.single",
      });
      config.set("foo.bar.baz", 22, {
        scopeSelector: ".source.coffee .string.quoted.double",
      });

      assert.equal(
        config.get("foo.bar.baz", {
          scope: [".source.coffee", ".string.quoted.single"],
        }),
        42,
      );
      assert.equal(
        config.get("foo.bar.baz", {
          scope: [".source.coffee", ".string.quoted.single.double"],
        }),
        22,
      );
    });

    describe("when there are global defaults", () =>
      it("falls back to the global when there is no scoped property specified", () => {
        config.setDefaults("foo", { hasDefault: "ok" });
        assert.equal(
          config.get("foo.hasDefault", {
            scope: [".source.coffee", ".string.quoted.single"],
          }),
          "ok",
        );
      }));

    describe("when package settings are added after user settings", () =>
      it("returns the user's setting because the user's setting has higher priority", () => {
        config.set("foo.bar.baz", 100, {
          scopeSelector: ".source.coffee",
        });
        config.set("foo.bar.baz", 1, {
          scopeSelector: ".source.coffee",
          source: "some-package",
        });
        assert.equal(config.get("foo.bar.baz", { scope: [".source.coffee"] }), 100);
      }));
  });
});

describe(".getAll(keyPath, {scope, sources, excludeSources})", () => {
  it("appends the global value exactly once across repeated scoped reads", () => {
    const options = { scope: [".a"] };
    config.set("count", 1);
    config.set("count", 2, { scopeSelector: ".a" });
    const expected = [
      { scopeSelector: ".a", value: 2 },
      { scopeSelector: "*", value: 1 },
    ];
    for (let i = 0; i < 5; i++) assert.deepEqual(config.getAll("count", options), expected);
  });

  it("returns independent rows, arrays and nested values when a scope has no fallback", () => {
    const options = { scope: [".a"] };
    config.set("rules", { colors: ["red"] }, { scopeSelector: ".a" });
    const rows = config.getAll("rules", options);
    rows[0].value.colors.push("blue");
    rows[0].scopeSelector = "modified";
    rows.length = 0;
    assert.deepEqual(config.getAll("rules", options), [
      { scopeSelector: ".a", value: { colors: ["red"] } },
    ]);
  });

  it("reads all of the values for a given key-path", () => {
    assert.equal(config.set("foo", 41), true);
    assert.equal(config.set("foo", 43, { scopeSelector: ".a .b" }), true);
    assert.equal(config.set("foo", 42, { scopeSelector: ".a" }), true);
    assert.equal(config.set("foo", 44, { scopeSelector: ".a .b.c" }), true);

    assert.equal(config.set("foo", -44, { scopeSelector: ".d" }), true);

    assert.deepEqual(config.getAll("foo", { scope: [".a", ".b.c"] }), [
      { scopeSelector: ".a .b.c", value: 44 },
      { scopeSelector: ".a .b", value: 43 },
      { scopeSelector: ".a", value: 42 },
      { scopeSelector: "*", value: 41 },
    ]);
  });

  it("includes the schema's default value", () => {
    config.setSchema("foo", { type: "number", default: 40 });
    assert.equal(config.set("foo", 43, { scopeSelector: ".a .b" }), true);
    assert.deepEqual(config.getAll("foo", { scope: [".a", ".b.c"] }), [
      { scopeSelector: ".a .b", value: 43 },
      { scopeSelector: "*", value: 40 },
    ]);
  });
});
