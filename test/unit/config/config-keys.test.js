const { it } = require("node:test");
const assert = require("node:assert/strict");
const { createConfig } = require("../../helpers/config");
const {
  getValueAtKeyPath,
  setValueAtKeyPath,
  deleteValueAtKeyPath,
  splitKeyPath,
  pushKeyPath,
} = require("../../../src/config/key-path");

it("keeps list entries readable after a path shadows an array method or constructor", (t) => {
  const config = createConfig(t);
  for (const scopeSelector of [undefined, ".source.js"]) {
    const options = { scopeSelector };
    const read = scopeSelector ? { scope: [scopeSelector] } : {};
    for (const field of ["map", "constructor"]) {
      const entries = [{ name: "one" }];
      entries[2] = { name: "three" };
      config.set("list", entries, options);
      config.set("list." + field, 1, options);
      const copy = config.get("list", read);
      assert.deepEqual(copy, entries);
      assert.notEqual(copy[0], entries[0]);
      assert.equal(Object.hasOwn(copy, 1), false);
      config.unset("list." + field, options);
      assert.deepEqual(config.get("list", read), entries);
    }
  }
});

it("traverses only owned keys and never writes through an inherited accessor", () => {
  const inherited = { enabled: true };
  const settings = Object.create({
    folder: inherited,
    set option(_value) {
      assert.fail("inherited setter called");
    },
  });
  assert.equal(getValueAtKeyPath(settings, "folder.enabled"), undefined);
  deleteValueAtKeyPath(settings, "folder.enabled");
  assert.equal(inherited.enabled, true);
  setValueAtKeyPath(settings, "folder.enabled", false);
  setValueAtKeyPath(settings, "option", 0);
  assert.equal(inherited.enabled, true);
  assert.equal(getValueAtKeyPath(settings, "folder.enabled"), false);
  assert.equal(getValueAtKeyPath(settings, "option"), 0);
  deleteValueAtKeyPath(settings, "folder.enabled");
  assert.deepEqual(settings.folder, {});
});

it("round-trips literal dots across parent and child paths", () => {
  const key = pushKeyPath(pushKeyPath("files", "source.js"), "a.b.c");
  assert.equal(key, "files.source\\.js.a\\.b\\.c");
  assert.deepEqual(splitKeyPath(key), ["files", "source.js", "a.b.c"]);
  const settings = Object.create(null);
  setValueAtKeyPath(settings, key, ["js"]);
  setValueAtKeyPath(settings, "files.source.js.a.b.c", ["nested"]);
  assert.deepEqual(getValueAtKeyPath(settings, key), ["js"]);
  deleteValueAtKeyPath(settings, key);
  assert.equal(getValueAtKeyPath(settings, key), undefined);
  assert.deepEqual(getValueAtKeyPath(settings, "files.source.js.a.b.c"), ["nested"]);
});

for (const name of ["constructor", "toString", "hasOwnProperty", "__proto__"]) {
  it("treats " + name + " as a setting at the root and inside objects", (t) => {
    let saved;
    const config = createConfig(t, (settings) => (saved = settings));
    const scoped = { scopeSelector: ".js" };
    const scope = { scope: [".js"] };
    assert.equal(config.get(name), undefined);
    assert.equal(config.inspect(name).hasOverride, false);
    assert.equal(config.set(name, 0), true);
    assert.equal(config.set(name, 1, scoped), true);
    assert.equal(config.get(name), 0);
    assert.equal(config.get(name, scope), 1);
    assert.equal(config.inspect(name, scoped).inheritedValue, 0);
    config.set("nested", { [name]: ["one"] });
    config.save();
    assert.deepEqual(saved["*"], { [name]: 0, nested: { [name]: ["one"] } });
    assert.deepEqual(saved[".js"], { [name]: 1 });
    config.resetUserSettings(saved);
    assert.deepEqual(config.get("nested." + name), ["one"]);
    config.unset(name, scoped);
    assert.equal(config.get(name, scope), 0);
    config.unset(name);
    assert.equal(config.get(name), undefined);
    assert.equal(Object.hasOwn(config.get(), name), false);
  });
}

it("merges own defaults and applies scoped and local policy under a dotted schema key", (t) => {
  const config = createConfig(t);
  const schema = {
    type: "object",
    properties: {
      "source.js": {
        type: "object",
        properties: {
          constructor: {
            type: "integer",
            default: 1,
            scopes: { ".js": { default: 2 } },
            allowLocal: false,
          },
          ["__proto__"]: { type: "string", default: "own" },
        },
      },
    },
  };
  config.setSchema("files", schema);
  const key = "files.source\\.js.constructor";
  assert.equal(config.getSchema(key).type, "integer");
  assert.equal(config.get(key), 1);
  assert.equal(config.get(key, { scope: [".js"] }), 2);
  assert.equal(config.get("files.source.js.constructor"), undefined);
  assert.equal(config.set(key, 3, { local: true }), false);
  assert.equal(config.set("files", { "source.js": { constructor: "4" } }), true);
  assert.deepEqual(config.get("files.source\\.js"), { constructor: 4, ["__proto__"]: "own" });
  config.unset(key);
  assert.equal(config.get(key), 1);
  assert.equal(config.unsetSchema(key), true);
  assert.equal(config.get(key, { scope: [".js"] }), undefined);
  assert.equal(schema.properties["source.js"].properties.constructor.default, 1);
});

it("ignores inherited schema and value fields when coercing whole objects", (t) => {
  const config = createConfig(t);
  const properties = Object.create({ toString: { type: "string" } });
  properties.size = { type: "integer", default: 1 };
  config.setSchema("options", {
    type: "object",
    properties,
    additionalProperties: { type: "integer" },
  });
  const value = Object.create({ inherited: "9" });
  value.toString = "2";
  value.constructor = "3";
  config.set("options", value);
  assert.deepEqual(config.get("options"), { size: 1, toString: 2, constructor: 3 });
  assert.equal(config.get("options.inherited"), undefined);
  assert.equal(config.getSchema("options.toString").type, "integer");
});

it("respects additionalProperties for both whole settings and individual keys", (t) => {
  const config = createConfig(t);
  config.setSchema("numbers", {
    type: "object",
    default: {},
    additionalProperties: { type: "integer" },
  });
  config.set("numbers", { ["__proto__"]: "3" });
  config.set("numbers.toString", "4");
  assert.deepEqual(config.get("numbers"), { ["__proto__"]: 3, toString: 4 });
});

it("keeps arrays and nested records independent across writes, reads and save callbacks", (t) => {
  let saved;
  const config = createConfig(t, (settings) => (saved = settings));
  const input = [{ ["__proto__"]: ["value"] }];
  const expected = [{ ["__proto__"]: ["value"] }];
  config.setDefaults("defaults", input);
  config.set("base", input);
  config.set("local", input, { local: true });
  config.set("scoped", input, { scopeSelector: ".js" });
  config.resetProjectSettings({ "*": { project: input } }, "project.json");
  input[0]["__proto__"].push("caller");
  config.save();
  saved["*"].base[0]["__proto__"].push("callback");
  for (const key of ["defaults", "base", "local", "scoped", "project"]) {
    const options = { scope: [".js"] };
    const value = config.get(key, options);
    assert.deepEqual(value, expected, key);
    value[0]["__proto__"].push("reader");
    assert.deepEqual(config.get(key, options), expected, key);
  }
});

it("records only own changes and can reuse a cleared root", (t) => {
  const config = createConfig(t);
  const records = [];
  config.onDidChangeConfiguration(({ changes }) => records.push(...changes));
  const input = Object.create({ ignored: 1 });
  input["source.js"] = { constructor: ["js"] };
  config.resetUserSettings({ "*": input });
  input["source.js"].constructor.push("external");
  assert.deepEqual(config.get(), { "source.js": { constructor: ["js"] } });
  assert.deepEqual(
    records.map(({ keyPath }) => keyPath),
    ["source\\.js.constructor"],
  );
  assert.equal(config.set(null, {}), true);
  assert.equal(config.set("next", 2), true);
  assert.equal(config.get("next"), 2);
  config.set(null, undefined);
  assert.deepEqual(config.get(), {});
});
