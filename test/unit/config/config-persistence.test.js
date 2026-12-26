const { describe, beforeEach, it } = require("node:test");
const assert = require("node:assert/strict");
const { createConfig } = require("../../helpers/config");

let config, savedSettings;
beforeEach((t) => {
  savedSettings = [];
  config = createConfig(t, (settings) => savedSettings.push(settings));
});

describe(".save()", () => {
  it("calls the save callback with any non-default properties", () => {
    config.set("a.b.c", 1);
    config.set("a.b.d", 2);
    config.set("x.y.z", 3);
    config.setDefaults("a.b", { e: 4, f: 5 });

    config.save();
    assert.deepEqual(savedSettings, [{ "*": config.settings }]);
  });

  it("serializes properties in alphabetical order", () => {
    config.set("foo", 1);
    config.set("bar", 2);
    config.set("baz.foo", 3);
    config.set("baz.bar", 4);

    savedSettings.length = 0;
    config.save();

    const writtenConfig = savedSettings[0];
    assert.deepEqual(writtenConfig, { "*": config.settings });

    assert.deepEqual(Object.keys(writtenConfig["*"]), ["bar", "baz", "foo"]);
    assert.deepEqual(Object.keys(writtenConfig["*"].baz), ["bar", "foo"]);
  });

  describe("when scoped settings are defined", () => {
    it("serializes any explicitly set config settings", () => {
      config.set("foo.bar", "ruby", { scopeSelector: ".source.ruby" });
      config.set("foo.omg", "wow", { scopeSelector: ".source.ruby" });
      config.set("foo.bar", "coffee", {
        scopeSelector: ".source.coffee",
      });

      savedSettings.length = 0;
      config.save();

      const writtenConfig = savedSettings[0];
      assert.deepEqual(writtenConfig, {
        "*": config.settings,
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
    config.setSchema("foo", {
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
      config.resetUserSettings({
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
      assert.equal(config.get("foo.bar"), "baz");
      assert.equal(config.get("foo.bar", { scope: [".source.ruby"] }), "more-specific");
    });
  });

  describe("when the config file does not conform to the schema", () => {
    it("validates and does not load the incorrect values", (t) => {
      t.mock.method(console, "warn", () => {});
      config.resetUserSettings({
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
      assert.equal(config.get("foo.int"), 12);
      assert.equal(config.get("foo.bar"), "omg");
      assert.equal(config.get("foo.int", { scope: [".source.ruby"] }), 12);
      assert.equal(config.get("foo.bar", { scope: [".source.ruby"] }), "scoped");
    });
  });

  it("updates the config data based on the file contents", () => {
    config.resetUserSettings({ foo: { bar: "baz" } });
    assert.equal(config.get("foo.bar"), "baz");
  });

  it("notifies observers for updated keypaths on load", () => {
    const values = [];
    config.observe("foo.bar", (value) => values.push(value));
    config.resetUserSettings({ foo: { bar: "baz" } });
    assert.deepEqual(values, ["def", "baz"]);
  });

  describe("when the config file contains values that do not adhere to the schema", () => {
    it("updates only the settings that have values matching the schema", (t) => {
      const warn = t.mock.method(console, "warn", () => {});
      config.resetUserSettings({
        foo: {
          bar: "baz",
          int: "bad value",
        },
      });
      assert.equal(config.get("foo.bar"), "baz");
      assert.equal(config.get("foo.int"), 12);
      assert.ok(warn.mock.callCount() > 0);
      assert.ok(warn.mock.calls.at(-1).arguments[0].includes("foo.int"));
    });
  });

  it("does not fire a change event for paths that did not change", (t) => {
    config.resetUserSettings({
      foo: { bar: "baz", int: 3 },
    });

    const noChangeSpy = t.mock.fn();
    config.onDidChange("foo.bar", noChangeSpy);

    config.resetUserSettings({
      foo: { bar: "baz", int: 4 },
    });

    assert.equal(noChangeSpy.mock.callCount(), 0);
    assert.equal(config.get("foo.bar"), "baz");
    assert.equal(config.get("foo.int"), 4);
  });

  it("does not fire a change event for paths whose non-primitive values did not change", (t) => {
    t.mock.method(console, "warn", () => {});
    config.setSchema("foo.bar", {
      type: "array",
      items: {
        type: "string",
      },
    });

    config.resetUserSettings({
      foo: { bar: ["baz", "quux"], int: 2 },
    });

    const noChangeSpy = t.mock.fn();
    config.onDidChange("foo.bar", noChangeSpy);

    config.resetUserSettings({
      foo: { bar: ["baz", "quux"], int: 2 },
    });

    assert.equal(noChangeSpy.mock.callCount(), 0);
    assert.deepEqual(config.get("foo.bar"), ["baz", "quux"]);
  });

  describe("when a setting with a default is removed", () => {
    it("resets the setting back to the default", (t) => {
      t.mock.method(console, "warn", () => {});
      config.resetUserSettings({
        foo: { bar: ["baz", "quux"], int: 2 },
      });

      const events = [];
      config.onDidChange("foo.int", (event) => events.push(event));

      config.resetUserSettings({
        foo: { bar: ["baz", "quux"] },
      });

      assert.equal(events.length, 1);
      assert.deepEqual(events[0], { oldValue: 2, newValue: 12 });
    });
  });

  it("keeps all the global scope settings after overriding one", async (t) => {
    config.resetUserSettings({
      "*": {
        foo: {
          bar: "baz",
          int: 99,
        },
      },
    });

    config.set("foo.int", 50, { scopeSelector: "*" });

    await t.waitFor(() => assert.ok(savedSettings.length >= 1), { interval: 1 });

    assert.deepEqual(savedSettings[0]["*"].foo, {
      bar: "baz",
      int: 50,
    });
    assert.deepEqual(config.get("foo.int", { scope: ["*"] }), 50);
    assert.deepEqual(config.get("foo.bar", { scope: ["*"] }), "baz");
    assert.deepEqual(config.get("foo.int"), 50);
  });
});

describe("when .set/.unset is called prior to .resetUserSettings", () => {
  beforeEach(() => {
    config.settingsLoaded = false;
  });

  it("ensures that early set and unset calls are replayed after the config is loaded from disk", async (t) => {
    const requestSave = t.mock.method(config, "requestSave");
    config.unset("foo.bar");
    config.set("foo.qux", "boo");

    assert.equal(config.get("foo.bar"), undefined);
    assert.equal(config.get("foo.qux"), "boo");
    assert.equal(config.get("do.ray"), undefined);

    assert.equal(requestSave.mock.callCount(), 0);
    assert.equal(savedSettings.length, 0);

    config.resetUserSettings({
      "*": {
        foo: {
          bar: "baz",
        },
        do: {
          ray: "me",
        },
      },
    });

    await t.waitFor(() => assert.ok(savedSettings.length >= 1), { interval: 1 });
    assert.equal(savedSettings.length, 1);
    assert.equal(config.get("foo.bar"), undefined);
    assert.equal(config.get("foo.qux"), "boo");
    assert.equal(config.get("do.ray"), "me");
  });
});
