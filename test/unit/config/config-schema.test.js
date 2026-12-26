const { describe, beforeEach, it } = require("node:test");
const assert = require("node:assert/strict");
const { createConfig } = require("../../helpers/config");

let config;
beforeEach((t) => {
  config = createConfig(t);
});

describe("array settings", () => {
  for (const [method, initial, value, result, expected] of [
    ["pushAtKeyPath", ["a"], "b", 2, ["a", "b"]],
    ["unshiftAtKeyPath", ["b"], "a", 2, ["a", "b"]],
    ["removeAtKeyPath", ["a", "b", "c"], "b", ["a", "c"], ["a", "c"]],
  ]) {
    it(method + " updates the array and notifies observers", () => {
      config.set("foo.bar.baz", initial);
      const values = [];
      config.observe("foo.bar.baz", (current) => values.push(current));
      assert.deepEqual(config[method]("foo.bar.baz", value), result);
      assert.deepEqual(config.get("foo.bar.baz"), expected);
      assert.deepEqual(values, [initial, expected]);
    });
  }
});
describe(".setDefaults(keyPath, defaults)", () => {
  it("assigns any previously-unassigned keys to the object at the key path", () => {
    config.set("foo.bar.baz", { a: 1 });
    config.setDefaults("foo.bar.baz", { a: 2, b: 3, c: 4 });
    assert.equal(config.get("foo.bar.baz.a"), 1);
    assert.equal(config.get("foo.bar.baz.b"), 3);
    assert.equal(config.get("foo.bar.baz.c"), 4);

    config.setDefaults("foo.quux", { x: 0, y: 1 });
    assert.equal(config.get("foo.quux.x"), 0);
    assert.equal(config.get("foo.quux.y"), 1);
  });

  it("emits an updated event", (t) => {
    const updatedCallback = t.mock.fn();
    config.onDidChange("foo.bar.baz.a", updatedCallback);
    assert.equal(updatedCallback.mock.callCount(), 0);
    config.setDefaults("foo.bar.baz", { a: 2 });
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

    config.setSchema("foo.bar", schema);

    assert.deepEqual(config.getSchema("foo"), {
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

  it("preserves and validates scope resolution metadata", (t) => {
    t.mock.method(console, "warn", () => {});
    config.setSchema("foo.bar", {
      type: "object",
      properties: {
        explicitBase: { type: "boolean", scopeResolution: "base" },
        contextual: { type: "boolean", scopeResolution: "grammar" },
      },
    });
    assert.equal(config.getSchema("foo.bar").scopeResolution, undefined);
    assert.equal(config.getSchema("foo.bar.explicitBase").scopeResolution, "base");
    assert.equal(config.getSchema("foo.bar.contextual").scopeResolution, "grammar");
    assert.throws(
      () =>
        config.setSchema("foo.invalid", {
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

    config.setSchema("foo.bar", schema);
    assert.equal(config.get("foo.bar.anInt"), 12);
    assert.deepEqual(config.get("foo.bar.anObject"), {
      nestedInt: 24,
      nestedObject: {
        superNestedInt: 36,
      },
    });

    assert.deepEqual(config.get("foo"), {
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
    config.set("foo.bar.anObject.nestedObject.superNestedInt", 37);
    assert.deepEqual(config.get("foo"), {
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

    config.setSchema("foo.bar.anInt", schema);
    assert.equal(config.get("foo.bar.anInt"), 12);
    assert.deepEqual(config.getSchema("foo.bar.anInt"), {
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

    config.setSchema("foo.bar", schema);

    assert.deepEqual(config.getSchema("foo.bar"), {
      type: "object",
      properties: {
        anInt: {
          type: "integer",
          default: 12,
        },
      },
    });

    assert.deepEqual(config.getSchema("foo.bar.anInt"), {
      type: "integer",
      default: 12,
    });

    assert.deepEqual(config.getSchema("foo.baz"), { type: "any" });
    assert.equal(config.getSchema("foo.bar.anInt.baz"), null);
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
    config.setSchema("foo.bar.str", schema);

    assert.equal(config.get("foo.bar.str"), "ok");
    assert.equal(config.get("foo.bar.str", { scope: [".source.js"] }), "omg");
    assert.equal(config.get("foo.bar.str", { scope: [".source.coffee"] }), "ok");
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

    it("respects the new schema when values are set", (t) => {
      t.mock.method(console, "warn", () => {});
      assert.equal(config.set("foo.bar.str", "global"), true);
      assert.equal(
        config.set("foo.bar.str", "scoped", {
          scopeSelector: ".source.js",
        }),
        true,
      );
      assert.equal(config.get("foo.bar.str"), "global");
      assert.equal(config.get("foo.bar.str", { scope: [".source.js"] }), "scoped");

      assert.equal(config.set("foo.bar.noschema", "nsGlobal"), true);
      assert.equal(
        config.set("foo.bar.noschema", "nsScoped", {
          scopeSelector: ".source.js",
        }),
        true,
      );
      assert.equal(config.get("foo.bar.noschema"), "nsGlobal");
      assert.equal(config.get("foo.bar.noschema", { scope: [".source.js"] }), "nsScoped");

      assert.equal(config.set("foo.bar.int", "nope"), true);
      assert.equal(
        config.set("foo.bar.int", "notanint", {
          scopeSelector: ".source.js",
        }),
        true,
      );
      assert.equal(
        config.set("foo.bar.int", 23, {
          scopeSelector: ".source.coffee",
        }),
        true,
      );
      assert.equal(config.get("foo.bar.int"), "nope");
      assert.equal(config.get("foo.bar.int", { scope: [".source.js"] }), "notanint");
      assert.equal(config.get("foo.bar.int", { scope: [".source.coffee"] }), 23);

      config.setSchema("foo.bar", schema);

      assert.equal(config.get("foo.bar.str"), "global");
      assert.equal(config.get("foo.bar.str", { scope: [".source.js"] }), "scoped");
      assert.equal(config.get("foo.bar.noschema"), "nsGlobal");
      assert.equal(config.get("foo.bar.noschema", { scope: [".source.js"] }), "nsScoped");

      assert.equal(config.get("foo.bar.int"), 2);
      assert.equal(config.get("foo.bar.int", { scope: [".source.js"] }), 2);
      assert.equal(config.get("foo.bar.int", { scope: [".source.coffee"] }), 23);
    });

    it("sets all values that adhere to the schema", () => {
      assert.equal(config.set("foo.bar.int", 10), true);
      assert.equal(config.set("foo.bar.int", 15, { scopeSelector: ".source.js" }), true);
      assert.equal(
        config.set("foo.bar.int", 23, {
          scopeSelector: ".source.coffee",
        }),
        true,
      );
      assert.equal(config.get("foo.bar.int"), 10);
      assert.equal(config.get("foo.bar.int", { scope: [".source.js"] }), 15);
      assert.equal(config.get("foo.bar.int", { scope: [".source.coffee"] }), 23);

      config.setSchema("foo.bar", schema);

      assert.equal(config.get("foo.bar.int"), 10);
      assert.equal(config.get("foo.bar.int", { scope: [".source.js"] }), 15);
      assert.equal(config.get("foo.bar.int", { scope: [".source.coffee"] }), 23);
    });
  });
});
