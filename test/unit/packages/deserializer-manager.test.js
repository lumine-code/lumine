const { describe, beforeEach, it } = require("node:test");
const assert = require("node:assert/strict");
const DeserializerManager = require("../../../src/packages/deserializer-manager");

describe("DeserializerManager", function () {
  let manager = null;

  class Foo {
    static deserialize({ name }) {
      return new Foo(name);
    }
    constructor(name) {
      this.name = name;
    }
  }

  beforeEach(() => (manager = new DeserializerManager()));

  describe("::add(deserializer)", () =>
    it("returns a disposable that can be used to remove the manager", function (testContext) {
      const disposable = manager.add(Foo);
      assert.notEqual(manager.deserialize({ deserializer: "Foo", name: "Bar" }), undefined);
      disposable.dispose();
      testContext.mock.method(console, "warn", () => {});
      assert.equal(manager.deserialize({ deserializer: "Foo", name: "Bar" }), undefined);
    }));

  it("keeps the newest owner when an older registration is disposed", (testContext) => {
    const oldDeserializer = {
      name: "Shared",
      deserialize: () => "old",
    };
    const newDeserializer = {
      name: "Shared",
      deserialize: () => "new",
    };
    const oldRegistration = manager.add(oldDeserializer);
    const newRegistration = manager.add(newDeserializer);

    oldRegistration.dispose();
    assert.equal(manager.deserialize({ deserializer: "Shared" }), "new");

    newRegistration.dispose();
    testContext.mock.method(console, "warn", () => {});
    assert.equal(manager.deserialize({ deserializer: "Shared" }), undefined);
  });

  it("restores the previous owner when the newest registration is disposed", () => {
    const oldDeserializer = {
      name: "Shared",
      deserialize: () => "old",
    };
    const newDeserializer = {
      name: "Shared",
      deserialize: () => "new",
    };
    manager.add(oldDeserializer);
    const newRegistration = manager.add(newDeserializer);

    newRegistration.dispose();

    assert.equal(manager.deserialize({ deserializer: "Shared" }), "old");
  });

  describe("::deserialize(state)", function () {
    beforeEach(() => manager.add(Foo));

    it("calls deserialize on the manager for the given state object, or returns undefined if one can't be found", function (testContext) {
      testContext.mock.method(console, "warn", () => {});
      const object = manager.deserialize({ deserializer: "Foo", name: "Bar" });
      assert.equal(object.name, "Bar");
      assert.equal(manager.deserialize({ deserializer: "Bogus" }), undefined);
    });

    describe("when the manager has a version", function () {
      beforeEach(() => (Foo.version = 2));

      describe("when the deserialized state has a matching version", () =>
        it("attempts to deserialize the state", function () {
          const object = manager.deserialize({
            deserializer: "Foo",
            version: 2,
            name: "Bar",
          });
          assert.equal(object.name, "Bar");
        }));

      describe("when the deserialized state has a non-matching version", () =>
        it("returns undefined", function () {
          assert.equal(
            manager.deserialize({
              deserializer: "Foo",
              version: 3,
              name: "Bar",
            }),
            undefined,
          );
          assert.equal(
            manager.deserialize({
              deserializer: "Foo",
              version: 1,
              name: "Bar",
            }),
            undefined,
          );
          assert.equal(manager.deserialize({ deserializer: "Foo", name: "Bar" }), undefined);
        }));
    });
  });
});
