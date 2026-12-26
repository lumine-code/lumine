const { describe, beforeEach, it } = require("node:test");
const assert = require("node:assert/strict");
const { createConfig } = require("../../helpers/config");

let config, savedSettings;
beforeEach((t) => {
  savedSettings = [];
  config = createConfig(t, (settings) => savedSettings.push(settings));
});

describe(".set(keyPath, value, {source, scopeSelector})", () => {
  it("allows a key path's value to be written", () => {
    assert.equal(config.set("foo.bar.baz", 42), true);
    assert.equal(config.get("foo.bar.baz"), 42);
  });

  it("saves the user's config to disk after it stops changing", async (t) => {
    config.set("foo.bar.baz", 42);
    assert.equal(savedSettings.length, 0);
    config.set("foo.bar.baz", 43);
    assert.equal(savedSettings.length, 0);
    config.set("foo.bar.baz", 44);
    await t.waitFor(() => assert.ok(savedSettings.length >= 1), { interval: 1 });
    assert.equal(savedSettings.length, 1);
  });

  it("does not save when a non-default 'source' is given", (t) => {
    const requestSave = t.mock.method(config, "requestSave");
    config.set("foo.bar.baz", 42, {
      source: "some-other-source",
      scopeSelector: ".a",
    });
    assert.equal(requestSave.mock.callCount(), 0);
    assert.equal(savedSettings.length, 0);
  });

  it("does not allow a 'source' option without a 'scopeSelector'", () => {
    assert.throws(() => config.set("foo", 1, { source: [".source.ruby"] }));
  });

  describe("when the key-path is null", () =>
    it("sets the root object", () => {
      assert.equal(config.set(null, { editor: { tabLength: 6 } }), true);
      assert.equal(config.get("editor.tabLength"), 6);
      assert.equal(
        config.set(
          null,
          { editor: { tabLength: 8 } },
          {
            scopeSelector: ".source.js",
          },
        ),
        true,
      );
      assert.equal(config.get("editor.tabLength", { scope: [".source.js"] }), 8);
    }));

  describe("when the value equals the default value", () =>
    it("does not store the value in the user's config", () => {
      config.setSchema("foo", {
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
      assert.equal(config.settings.foo, undefined);

      config.set("foo.same", 1);
      config.set("foo.changes", 2);
      config.set("foo.sameArray", [1, 2, 3]);
      config.set("foo.null", undefined);
      config.set("foo.undefined", null);
      config.set("foo.sameObject", { b: 2, a: 1 });

      const userConfigPath = config.getUserConfigPath();

      assert.equal(config.get("foo.same", { sources: [userConfigPath] }), undefined);

      assert.equal(config.get("foo.changes"), 2);
      assert.equal(config.get("foo.changes", { sources: [userConfigPath] }), 2);

      config.set("foo.changes", 1);
      assert.equal(config.get("foo.changes", { sources: [userConfigPath] }), undefined);
    }));

  describe("when a 'scopeSelector' is given", () =>
    it("sets the value and overrides the others", () => {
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
        config.set("foo.bar.baz", 100, {
          scopeSelector: ".source.coffee .string.quoted.double.coffee",
        }),
        true,
      );
      assert.equal(
        config.get("foo.bar.baz", {
          scope: [".source.coffee", ".string.quoted.double.coffee"],
        }),
        100,
      );
    }));
});

describe(".unset(keyPath, {source, scopeSelector})", () => {
  beforeEach(() =>
    config.setSchema("foo", {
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
    config.setDefaults("a", { b: 3 });
    config.set("a.b", 4);
    assert.equal(config.get("a.b"), 4);
    config.unset("a.b");
    assert.equal(config.get("a.b"), 3);

    config.set("a.c", 5);
    assert.equal(config.get("a.c"), 5);
    config.unset("a.c");
    assert.equal(config.get("a.c"), undefined);
  });

  it("removes defaults from a merged setting when their source is unset", () => {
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

  it("calls ::save()", async (t) => {
    config.setDefaults("a", { b: 3 });
    config.set("a.b", 4);
    savedSettings.length = 0;

    config.unset("a.c");
    await t.waitFor(() => assert.ok(savedSettings.length >= 1), { interval: 1 });
    assert.equal(savedSettings.length, 1);
  });

  describe("when no 'scopeSelector' is given", () => {
    describe("when a 'source' but no key-path is given", () =>
      it("removes all scoped settings with the given source", () => {
        config.set("foo.bar.baz", 1, {
          scopeSelector: ".a",
          source: "source-a",
        });
        config.set("foo.bar.quux", 2, {
          scopeSelector: ".b",
          source: "source-a",
        });
        assert.deepEqual(config.get("foo.bar", { scope: [".a.b"] }), {
          baz: 1,
          quux: 2,
          ok: 0,
        });

        config.unset(null, { source: "source-a" });
        assert.deepEqual(config.get("foo.bar", { scope: [".a"] }), {
          baz: 0,
          ok: 0,
        });
      }));

    describe("when a 'source' and a key-path is given", () =>
      it("removes all scoped settings with the given source and key-path", () => {
        config.set("foo.bar.baz", 1);
        config.set("foo.bar.baz", 2, {
          scopeSelector: ".a",
          source: "source-a",
        });
        config.set("foo.bar.baz", 3, {
          scopeSelector: ".a.b",
          source: "source-b",
        });
        assert.deepEqual(config.get("foo.bar.baz", { scope: [".a.b"] }), 3);

        config.unset("foo.bar.baz", { source: "source-b" });
        assert.deepEqual(config.get("foo.bar.baz", { scope: [".a.b"] }), 2);
        assert.deepEqual(config.get("foo.bar.baz"), 1);
      }));

    describe("when no 'source' is given", () =>
      it("removes all scoped and unscoped properties for that key-path", () => {
        config.setDefaults("foo.bar", { baz: 100 });

        config.set("foo.bar", { baz: 1, ok: 2 }, { scopeSelector: ".a" });
        config.set("foo.bar", { baz: 11, ok: 12 }, { scopeSelector: ".b" });
        config.set("foo.bar", { baz: 21, ok: 22 });

        config.unset("foo.bar.baz");

        assert.equal(config.get("foo.bar.baz", { scope: [".a"] }), 100);
        assert.equal(config.get("foo.bar.baz", { scope: [".b"] }), 100);
        assert.equal(config.get("foo.bar.baz"), 100);

        assert.equal(config.get("foo.bar.ok", { scope: [".a"] }), 2);
        assert.equal(config.get("foo.bar.ok", { scope: [".b"] }), 12);
        assert.equal(config.get("foo.bar.ok"), 22);
      }));
  });

  describe("when a 'scopeSelector' is given", () => {
    it("restores the global default when no scoped default set", () => {
      config.setDefaults("foo", { bar: { baz: 10 } });
      config.set("foo.bar.baz", 55, { scopeSelector: ".source.coffee" });
      assert.equal(config.get("foo.bar.baz", { scope: [".source.coffee"] }), 55);

      config.unset("foo.bar.baz", { scopeSelector: ".source.coffee" });
      assert.equal(config.get("foo.bar.baz", { scope: [".source.coffee"] }), 10);
    });

    it("restores the scoped default when a scoped default is set", () => {
      config.setDefaults("foo", { bar: { baz: 10 } });
      config.set("foo.bar.baz", 42, {
        scopeSelector: ".source.coffee",
        source: "some-source",
      });
      config.set("foo.bar.baz", 55, { scopeSelector: ".source.coffee" });
      config.set("foo.bar.ok", 100, { scopeSelector: ".source.coffee" });
      assert.equal(config.get("foo.bar.baz", { scope: [".source.coffee"] }), 55);

      config.unset("foo.bar.baz", { scopeSelector: ".source.coffee" });
      assert.equal(config.get("foo.bar.baz", { scope: [".source.coffee"] }), 42);
      assert.equal(config.get("foo.bar.ok", { scope: [".source.coffee"] }), 100);
    });

    it("calls ::save()", async (t) => {
      config.setDefaults("foo", { bar: { baz: 10 } });
      config.set("foo.bar.baz", 55, { scopeSelector: ".source.coffee" });
      savedSettings.length = 0;

      config.unset("foo.bar.baz", { scopeSelector: ".source.coffee" });
      await t.waitFor(() => assert.ok(savedSettings.length >= 1), { interval: 1 });
      assert.equal(savedSettings.length, 1);
    });

    it("allows removing settings for a specific source and scope selector", () => {
      config.set("foo.bar.baz", 55, {
        scopeSelector: ".source.coffee",
        source: "source-a",
      });
      config.set("foo.bar.baz", 65, {
        scopeSelector: ".source.coffee",
        source: "source-b",
      });
      assert.equal(config.get("foo.bar.baz", { scope: [".source.coffee"] }), 65);

      config.unset("foo.bar.baz", {
        source: "source-b",
        scopeSelector: ".source.coffee",
      });
      assert.equal(
        config.get("foo.bar.baz", {
          scope: [".source.coffee", ".string"],
        }),
        55,
      );
    });

    it("allows removing all settings for a specific source", () => {
      config.set("foo.bar.baz", 55, {
        scopeSelector: ".source.coffee",
        source: "source-a",
      });
      config.set("foo.bar.baz", 65, {
        scopeSelector: ".source.coffee",
        source: "source-b",
      });
      config.set("foo.bar.ok", 65, {
        scopeSelector: ".source.coffee",
        source: "source-b",
      });
      assert.equal(config.get("foo.bar.baz", { scope: [".source.coffee"] }), 65);

      config.unset(null, {
        source: "source-b",
        scopeSelector: ".source.coffee",
      });
      assert.equal(
        config.get("foo.bar.baz", {
          scope: [".source.coffee", ".string"],
        }),
        55,
      );
      assert.equal(
        config.get("foo.bar.ok", {
          scope: [".source.coffee", ".string"],
        }),
        0,
      );
    });

    it("does not call ::save or add a scoped property when no value has been set", () => {
      // see https://github.com/atom/atom/issues/4175
      config.setDefaults("foo", { bar: { baz: 10 } });
      config.unset("foo.bar.baz", { scopeSelector: ".source.coffee" });
      assert.equal(config.get("foo.bar.baz", { scope: [".source.coffee"] }), 10);

      assert.equal(savedSettings.length, 0);

      const scopedProperties = config.scopedSettingsStore.propertiesForSource(config.mainSource);
      assert.equal(scopedProperties[".coffee.source"], undefined);
    });

    it("removes the scoped value when it was the only set value on the object", async (t) => {
      config.setDefaults("foo", { bar: { baz: 10 } });
      config.set("foo.bar.baz", 55, { scopeSelector: ".source.coffee" });
      config.set("foo.bar.ok", 20, { scopeSelector: ".source.coffee" });
      assert.equal(config.get("foo.bar.baz", { scope: [".source.coffee"] }), 55);

      await t.waitFor(() => assert.ok(savedSettings.length >= 1), { interval: 1 });

      savedSettings.length = 0;

      config.unset("foo.bar.baz", { scopeSelector: ".source.coffee" });
      assert.equal(config.get("foo.bar.baz", { scope: [".source.coffee"] }), 10);
      assert.equal(config.get("foo.bar.ok", { scope: [".source.coffee"] }), 20);

      await t.waitFor(() => assert.ok(savedSettings.length >= 1), { interval: 1 });

      assert.deepEqual(savedSettings[0][".coffee.source"], {
        foo: {
          bar: {
            ok: 20,
          },
        },
      });

      config.unset("foo.bar.ok", { scopeSelector: ".source.coffee" });

      await t.waitFor(() => assert.ok(savedSettings.length >= 2), { interval: 1 });

      assert.equal(savedSettings.length, 2);
      assert.equal(savedSettings[1][".coffee.source"], undefined);
    });

    it("does not call ::save when the value is already at the default", async (t) => {
      const requestSave = t.mock.method(config, "requestSave");
      config.setDefaults("foo", { bar: { baz: 10 } });
      config.set("foo.bar.baz", 55);
      await t.waitFor(() => assert.ok(savedSettings.length >= 1), { interval: 1 });
      savedSettings.length = 0;

      config.unset("foo.bar.ok", { scopeSelector: ".source.coffee" });
      assert.equal(requestSave.mock.callCount(), 1);
      assert.equal(savedSettings.length, 0);
      assert.equal(config.get("foo.bar.baz", { scope: [".source.coffee"] }), 55);
    });
  });
});
