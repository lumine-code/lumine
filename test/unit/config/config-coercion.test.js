const { describe, beforeEach, it } = require("node:test");
const assert = require("node:assert/strict");
const { createConfig } = require("../../helpers/config");

let config;
beforeEach((t) => {
  config = createConfig(t);
});

describe('when the value has an "integer" type', () => {
  beforeEach(() => {
    const schema = {
      type: "integer",
      default: 12,
    };
    config.setSchema("foo.bar.anInt", schema);
  });

  it("coerces a string to an int", () => {
    config.set("foo.bar.anInt", "123");
    assert.equal(config.get("foo.bar.anInt"), 123);
  });

  it("does not allow infinity", () => {
    config.set("foo.bar.anInt", Infinity);
    assert.equal(config.get("foo.bar.anInt"), 12);
  });

  it("coerces a float to an int", () => {
    config.set("foo.bar.anInt", 12.3);
    assert.equal(config.get("foo.bar.anInt"), 12);
  });

  it("will not set non-integers", () => {
    config.set("foo.bar.anInt", null);
    assert.equal(config.get("foo.bar.anInt"), 12);

    config.set("foo.bar.anInt", "nope");
    assert.equal(config.get("foo.bar.anInt"), 12);
  });

  describe("when the minimum and maximum keys are used", () => {
    beforeEach(() => {
      const schema = {
        type: "integer",
        minimum: 10,
        maximum: 20,
        default: 12,
      };
      config.setSchema("foo.bar.anInt", schema);
    });

    it("keeps the specified value within the specified range", () => {
      config.set("foo.bar.anInt", "123");
      assert.equal(config.get("foo.bar.anInt"), 20);

      config.set("foo.bar.anInt", "1");
      assert.equal(config.get("foo.bar.anInt"), 10);
    });
  });
});

describe('when the value has an "integer" and "string" type', () => {
  beforeEach(() => {
    const schema = {
      type: ["integer", "string"],
      default: 12,
    };
    config.setSchema("foo.bar.anInt", schema);
  });

  it("can coerce an int, and fallback to a string", () => {
    config.set("foo.bar.anInt", "123");
    assert.equal(config.get("foo.bar.anInt"), 123);

    config.set("foo.bar.anInt", "cats");
    assert.equal(config.get("foo.bar.anInt"), "cats");
  });
});

describe('when the value has an "string" and "boolean" type', () => {
  beforeEach(() => {
    const schema = {
      type: ["string", "boolean"],
      default: "def",
    };
    config.setSchema("foo.bar", schema);
  });

  it("can set a string, a boolean, and revert back to the default", () => {
    config.set("foo.bar", "ok");
    assert.equal(config.get("foo.bar"), "ok");

    config.set("foo.bar", false);
    assert.equal(config.get("foo.bar"), false);

    config.set("foo.bar", undefined);
    assert.equal(config.get("foo.bar"), "def");
  });
});

describe('when the value has a "number" type', () => {
  beforeEach(() => {
    const schema = {
      type: "number",
      default: 12.1,
    };
    config.setSchema("foo.bar.aFloat", schema);
  });

  it("coerces a string to a float", () => {
    config.set("foo.bar.aFloat", "12.23");
    assert.equal(config.get("foo.bar.aFloat"), 12.23);
  });

  it("will not set non-numbers", () => {
    config.set("foo.bar.aFloat", null);
    assert.equal(config.get("foo.bar.aFloat"), 12.1);

    config.set("foo.bar.aFloat", "nope");
    assert.equal(config.get("foo.bar.aFloat"), 12.1);
  });

  describe("when the minimum and maximum keys are used", () => {
    beforeEach(() => {
      const schema = {
        type: "number",
        minimum: 11.2,
        maximum: 25.4,
        default: 12.1,
      };
      config.setSchema("foo.bar.aFloat", schema);
    });

    it("keeps the specified value within the specified range", () => {
      config.set("foo.bar.aFloat", "123.2");
      assert.equal(config.get("foo.bar.aFloat"), 25.4);

      config.set("foo.bar.aFloat", "1.0");
      assert.equal(config.get("foo.bar.aFloat"), 11.2);
    });
  });
});

describe('when the value has a "boolean" type', () => {
  beforeEach(() => {
    const schema = {
      type: "boolean",
      default: true,
    };
    config.setSchema("foo.bar.aBool", schema);
  });

  it("coerces various types to a boolean", () => {
    for (const [input, expected] of [
      ["true", true],
      ["false", false],
      ["TRUE", true],
      ["FALSE", false],
      [1, false],
      [0, false],
      [{}, false],
      [null, false],
    ]) {
      config.set("foo.bar.aBool", input);
      assert.equal(config.get("foo.bar.aBool"), expected, JSON.stringify(input));
    }
  });

  it("reverts back to the default value when undefined is passed to set", () => {
    config.set("foo.bar.aBool", "false");
    assert.equal(config.get("foo.bar.aBool"), false);

    config.set("foo.bar.aBool", undefined);
    assert.equal(config.get("foo.bar.aBool"), true);
  });
});

describe('when the value has an "string" type', () => {
  beforeEach(() => {
    const schema = {
      type: "string",
      default: "ok",
    };
    config.setSchema("foo.bar.aString", schema);
  });

  it("allows strings", () => {
    config.set("foo.bar.aString", "yep");
    assert.equal(config.get("foo.bar.aString"), "yep");
  });

  it("will only set strings", () => {
    assert.equal(config.set("foo.bar.aString", 123), false);
    assert.equal(config.get("foo.bar.aString"), "ok");

    assert.equal(config.set("foo.bar.aString", true), false);
    assert.equal(config.get("foo.bar.aString"), "ok");

    assert.equal(config.set("foo.bar.aString", null), false);
    assert.equal(config.get("foo.bar.aString"), "ok");

    assert.equal(config.set("foo.bar.aString", []), false);
    assert.equal(config.get("foo.bar.aString"), "ok");

    assert.equal(config.set("foo.bar.aString", { nope: "nope" }), false);
    assert.equal(config.get("foo.bar.aString"), "ok");
  });

  it("does not allow setting children of that key-path", () => {
    assert.equal(config.set("foo.bar.aString.something", 123), false);
    assert.equal(config.get("foo.bar.aString"), "ok");
  });

  describe('when the schema has a "maximumLength" key', () =>
    it("trims the string to be no longer than the specified maximum", () => {
      const schema = {
        type: "string",
        default: "ok",
        maximumLength: 3,
      };
      config.setSchema("foo.bar.aString", schema);
      config.set("foo.bar.aString", "abcdefg");
      assert.equal(config.get("foo.bar.aString"), "abc");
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
    config.setSchema("foo.bar", schema);
  });

  it("converts and validates all the children", () => {
    config.set("foo.bar", {
      anInt: "23",
      nestedObject: {
        nestedBool: "true",
      },
    });
    assert.deepEqual(config.get("foo.bar"), {
      anInt: 23,
      nestedObject: {
        nestedBool: true,
      },
    });
  });

  it("will set only the values that adhere to the schema", (t) => {
    t.mock.method(console, "warn", () => {});
    assert.equal(
      config.set("foo.bar", {
        anInt: "nope",
        nestedObject: {
          nestedBool: true,
        },
      }),
      true,
    );
    assert.deepEqual(config.get("foo.bar.anInt"), 12);
    assert.deepEqual(config.get("foo.bar.nestedObject.nestedBool"), true);
  });

  describe("when the value has additionalProperties set to false", () =>
    it("does not allow other properties to be set on the object", (t) => {
      t.mock.method(console, "warn", () => {});
      config.setSchema("foo.bar", {
        type: "object",
        properties: {
          anInt: {
            type: "integer",
            default: 12,
          },
        },
        additionalProperties: false,
      });

      assert.equal(config.set("foo.bar", { anInt: 5, somethingElse: "ok" }), true);
      assert.equal(config.get("foo.bar.anInt"), 5);
      assert.equal(config.get("foo.bar.somethingElse"), undefined);

      assert.equal(config.set("foo.bar.somethingElse", { anInt: 5 }), false);
      assert.equal(config.get("foo.bar.somethingElse"), undefined);
    }));

  describe("when the value has an additionalProperties schema", () =>
    it("validates properties of the object against that schema", (t) => {
      t.mock.method(console, "warn", () => {});
      config.setSchema("foo.bar", {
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

      assert.equal(config.set("foo.bar", { anInt: 5, somethingElse: "ok" }), true);
      assert.equal(config.get("foo.bar.anInt"), 5);
      assert.equal(config.get("foo.bar.somethingElse"), "ok");

      assert.equal(config.set("foo.bar.somethingElse", 7), false);
      assert.equal(config.get("foo.bar.somethingElse"), "ok");

      assert.equal(config.set("foo.bar", { anInt: 6, somethingElse: 7 }), true);
      assert.equal(config.get("foo.bar.anInt"), 6);
      assert.equal(config.get("foo.bar.somethingElse"), undefined);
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
    config.setSchema("foo.bar", schema);
  });

  it("converts an array of strings to an array of ints", () => {
    config.set("foo.bar", ["2", "3", "4"]);
    assert.deepEqual(config.get("foo.bar"), [2, 3, 4]);
  });

  it("does not allow setting children of that key-path", () => {
    assert.equal(config.set("foo.bar.child", 123), false);
    assert.equal(config.set("foo.bar.child.grandchild", 123), false);
    assert.deepEqual(config.get("foo.bar"), [1, 2, 3]);
  });
});

describe('when the value has an "array" type with minItems and maxItems', () => {
  beforeEach(() => {
    config.setSchema("foo.bar", {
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
    assert.equal(config.set("foo.bar", [25]), true);
    assert.deepEqual(config.get("foo.bar"), [25]);

    assert.equal(config.set("foo.bar", [10, 75]), true);
    assert.deepEqual(config.get("foo.bar"), [10, 75]);
  });

  it("rejects an array with too few or too many items, leaving the value alone", () => {
    config.set("foo.bar", [10, 75]);

    assert.equal(config.set("foo.bar", []), false);
    assert.deepEqual(config.get("foo.bar"), [10, 75]);

    assert.equal(config.set("foo.bar", [1, 2, 3]), false);
    assert.deepEqual(config.get("foo.bar"), [10, 75]);
  });

  it("bounds the length that survives item coercion rather than the length given", (t) => {
    t.mock.method(console, "warn", () => {});
    // Both items fail the item schema and are dropped, so what would have
    // been set is the empty array rather than the pair that was passed.
    assert.equal(config.set("foo.bar", ["nope", "also nope"]), false);
    assert.deepEqual(config.get("foo.bar"), [0, 50]);
  });

  it("still clamps each item to the item schema's minimum and maximum", () => {
    assert.equal(config.set("foo.bar", [-20, 400]), true);
    assert.deepEqual(config.get("foo.bar"), [0, 100]);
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

    config.setSchema("foo.bar", schema);
  });

  it("will only set a string when the string is in the enum values", () => {
    assert.equal(config.set("foo.bar.str", "nope"), false);
    assert.equal(config.get("foo.bar.str"), "ok");

    assert.equal(config.set("foo.bar.str", "one"), true);
    assert.equal(config.get("foo.bar.str"), "one");
  });

  it("will only set an integer when the integer is in the enum values", () => {
    assert.equal(config.set("foo.bar.int", "400"), false);
    assert.equal(config.get("foo.bar.int"), 2);

    assert.equal(config.set("foo.bar.int", "3"), true);
    assert.equal(config.get("foo.bar.int"), 3);
  });

  it("will only set an array when the array values are in the enum values", (t) => {
    t.mock.method(console, "warn", () => {});
    assert.equal(config.set("foo.bar.arr", ["one", "five"]), true);
    assert.deepEqual(config.get("foo.bar.arr"), ["one"]);

    assert.equal(config.set("foo.bar.arr", ["two", "three"]), true);
    assert.deepEqual(config.get("foo.bar.arr"), ["two", "three"]);
  });

  it("will honor the enum when specified as an array", () => {
    assert.equal(config.set("foo.bar.str_options", "one"), true);
    assert.deepEqual(config.get("foo.bar.str_options"), "one");

    assert.equal(config.set("foo.bar.str_options", "two"), true);
    assert.deepEqual(config.get("foo.bar.str_options"), "two");

    assert.equal(config.set("foo.bar.str_options", "One"), false);
    assert.deepEqual(config.get("foo.bar.str_options"), "two");
  });
});
