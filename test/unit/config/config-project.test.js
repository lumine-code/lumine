const { describe, beforeEach, it } = require("node:test");
const assert = require("node:assert/strict");
const { createConfig } = require("../../helpers/config");

let config;
beforeEach((t) => {
  config = createConfig(t);
});

describe(".getSources()", () => {
  it("returns an array of all of the config's source names", () => {
    assert.deepEqual(config.getSources(), []);

    config.set("a.b", 1, { scopeSelector: ".x1", source: "source-1" });
    config.set("a.c", 1, { scopeSelector: ".x1", source: "source-1" });
    config.set("a.b", 2, { scopeSelector: ".x2", source: "source-2" });
    config.set("a.b", 1, { scopeSelector: ".x3", source: "source-3" });

    assert.deepEqual(config.getSources(), ["source-1", "source-2", "source-3"]);
  });
});

describe("project specific settings", () => {
  describe("config.resetProjectSettings", () => {
    it("gracefully handles invalid config objects", () => {
      config.resetProjectSettings({});
      assert.equal(config.get("foo.bar"), undefined);
    });
  });

  describe("config.get", () => {
    const dummyPath = "/Users/dummy/path.json";
    describe("project settings", () => {
      it("returns a deep clone of a project property value", () => {
        config.resetProjectSettings({ "*": { value: { array: [1, { b: 2 }, 3] } } }, dummyPath);
        const retrievedValue = config.get("value");
        retrievedValue.array[0] = 4;
        retrievedValue.array[1].b = 2.1;
        assert.deepEqual(config.get("value"), { array: [1, { b: 2 }, 3] });
      });

      it("properly gets project settings", () => {
        config.resetProjectSettings({ "*": { foo: "wei" } }, dummyPath);
        assert.equal(config.get("foo"), "wei");
        config.resetProjectSettings({ "*": { foo: { bar: "baz" } } }, dummyPath);
        assert.equal(config.get("foo.bar"), "baz");
      });

      it("gets project settings with higher priority than regular settings", () => {
        config.set("foo", "bar");
        config.resetProjectSettings({ "*": { foo: "baz" } }, dummyPath);
        assert.equal(config.get("foo"), "baz");
      });

      it("correctly gets nested and scoped properties for project settings", () => {
        assert.equal(config.set("foo.bar.str", "global"), true);
        assert.equal(
          config.set("foo.bar.str", "scoped", {
            scopeSelector: ".source.js",
          }),
          true,
        );
        assert.equal(config.get("foo.bar.str"), "global");
        assert.equal(config.get("foo.bar.str", { scope: [".source.js"] }), "scoped");
      });

      it("returns a deep clone of a regular property value", () => {
        config.set("value", { array: [1, { b: 2 }, 3] });
        const retrievedValue = config.get("value");
        retrievedValue.array[0] = 4;
        retrievedValue.array[1].b = 2.1;
        assert.deepEqual(config.get("value"), { array: [1, { b: 2 }, 3] });
      });

      it("gets scoped values correctly", () => {
        config.set("foo", "bam", { scopeSelector: "second" });
        assert.equal(config.get("foo", { scope: ["second"] }), "bam");
        config.resetProjectSettings({ "*": { foo: "baz" }, second: { foo: "bar" } }, dummyPath);
        assert.equal(config.get("foo", { scope: ["second"] }), "bar");
        config.clearProjectSettings();
        assert.equal(config.get("foo", { scope: ["second"] }), "bam");
      });

      it("clears project settings correctly", () => {
        config.set("foo", "bar");
        assert.equal(config.get("foo"), "bar");
        config.resetProjectSettings({ "*": { foo: "baz" }, second: { foo: "bar" } }, dummyPath);
        assert.equal(config.get("foo"), "baz");
        assert.equal(config.getSources().length, 1);
        config.clearProjectSettings();
        assert.equal(config.get("foo"), "bar");
        assert.equal(config.getSources().length, 0);
      });
    });
  });

  describe("config.getAll", () => {
    const dummyPath = "/Users/dummy/path.json";
    it("gets settings in the same way .get would return them", () => {
      config.resetProjectSettings({ "*": { a: "b" } }, dummyPath);
      config.set("a", "f");
      assert.deepEqual(config.getAll("a"), [
        {
          scopeSelector: "*",
          value: "b",
        },
      ]);
    });

    it("keeps falsy base values", () => {
      config.set("a", false);
      assert.deepEqual(config.getAll("a", { scope: ["source.js"] }), [
        { scopeSelector: "*", value: false },
      ]);
    });
  });

  describe("scoped inspection and change events", () => {
    it("separates exact, inherited and effective values", () => {
      config.set("foo.bar.int", 10);
      config.set("foo.bar.int", 20, { scopeSelector: ".source" });
      config.set("foo.bar.int", 30, { scopeSelector: ".source.js" });
      assert.partialDeepStrictEqual(
        config.inspect("foo.bar.int", { scopeSelector: ".source.js" }),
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

    it("reports scoped-only mutations", (t) => {
      const spy = t.mock.fn();
      const subscription = config.onDidChangeConfiguration(spy);
      config.set("foo.bar.int", 20, { scopeSelector: ".source.js" });
      assert.ok(spy.mock.callCount() > 0);
      assert.equal(spy.mock.calls.at(-1).arguments[0].affectsConfiguration("foo.bar.int"), true);
      subscription.dispose();
    });

    it("rejects read and write option names used on the wrong operation", () => {
      assert.throws(() => config.get("foo", { scopeSelector: ".source.js" }), TypeError);
      assert.throws(() => config.set("foo", 1, { scope: ["source.js"] }), TypeError);
    });
  });
});
