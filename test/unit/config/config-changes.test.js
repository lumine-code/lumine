const { describe, beforeEach, it } = require("node:test");
const assert = require("node:assert/strict");
const { createConfig } = require("../../helpers/config");

const key = "foo.bar.baz";
const scope = [".source.coffee", ".string.quoted.double.coffee"];
let config;
beforeEach((t) => {
  config = createConfig(t);
});

function changeScopedSettings() {
  const generic = { scopeSelector: ".source .string.quoted.double", source: "a" };
  const specific = { scopeSelector: ".source.coffee .string.quoted.double.coffee", source: "b" };
  config.set(key, 12);
  config.set(key, 22, generic);
  config.set(key, 42, specific);
  config.unset(null, specific);
  config.unset(null, generic);
  config.set(key, undefined);
}

describe(".onDidChange(keyPath, {scope})", () => {
  describe("when a keyPath is specified", () => {
    beforeEach(() => config.set(key, "value 1"));

    it("does not fire the given callback with the current value at the keypath", (t) => {
      const notify = t.mock.fn();
      config.onDidChange(key, notify);
      assert.equal(notify.mock.callCount(), 0);
    });

    it("fires the callback every time the observed value changes", () => {
      const changes = [];
      config.onDidChange(key, (event) => {
        changes.push(event);
        if (changes.length > 1) throw new Error("oops");
      });
      config.set(key, "value 2");
      assert.throws(() => config.set(key, "value 1"), { message: "oops" });
      // A throwing listener must still ignore changes to unrelated keys.
      config.set("something.else", "new value");
      assert.deepEqual(changes, [
        { newValue: "value 2", oldValue: "value 1" },
        { newValue: "value 1", oldValue: "value 2" },
      ]);
    });
  });

  describe("when a keyPath is not specified", () => {
    let changes;
    beforeEach(() => {
      changes = [];
      config.set(key, "value 1");
      config.onDidChange((event) => changes.push(event));
    });

    it("does not fire the callback initially", () => assert.deepEqual(changes, []));

    it("fires the callback every time any value changes", () => {
      for (const [property, oldValue, newValue] of [
        ["baz", "value 1", "value 2"],
        ["baz", "value 2", "value 1"],
        ["int", undefined, 1],
      ]) {
        config.set("foo.bar." + property, newValue);
        assert.equal(changes.length, 1);
        const change = changes.pop();
        assert.equal(change.newValue.foo.bar[property], newValue);
        assert.equal(change.oldValue.foo.bar[property], oldValue);
      }
    });
  });

  it("calls the supplied callback when the value at the descriptor/keypath changes", () => {
    const changes = [];
    config.onDidChange(key, { scope }, (change) => changes.push(change));
    changeScopedSettings();
    assert.deepEqual(changes, [
      { oldValue: undefined, newValue: 12 },
      { oldValue: 12, newValue: 22 },
      { oldValue: 22, newValue: 42 },
      { oldValue: 42, newValue: 22 },
      { oldValue: 22, newValue: 12 },
      { oldValue: 12, newValue: undefined },
    ]);
  });
});

describe(".observe(keyPath, {scope})", () => {
  let values, subscription;
  beforeEach(() => {
    config.set(key, "value 1");
    values = [];
    subscription = config.observe(key, (value) => values.push(value));
  });

  it("fires the given callback with the current value at the keypath", () => {
    assert.deepEqual(values, ["value 1"]);
  });

  it("fires the callback every time the observed value changes", async () => {
    const saved = Promise.withResolvers();
    config.saveCallback = saved.resolve;
    config.set(key, "value 2");
    config.set(key, "value 1");
    await saved.promise;
    config.resetUserSettings({ foo: {} });
    assert.deepEqual(values, ["value 1", "value 2", "value 1", undefined]);
  });

  it("fires the callback when the observed value is deleted", () => {
    config.set(key, undefined);
    assert.deepEqual(values, ["value 1", undefined]);
  });

  it("fires the callback when the full key path goes into and out of existence", () => {
    config.set("foo.bar", undefined);
    config.set(key, "i'm back");
    assert.deepEqual(values, ["value 1", undefined, "i'm back"]);
  });

  it("does not fire the callback once the subscription is disposed", () => {
    subscription.dispose();
    config.set(key, "value 2");
    assert.deepEqual(values, ["value 1"]);
  });

  it("does not fire the callback for a similarly named keyPath", () => {
    const sibling = [];
    config.observe("foo.bar.bazCat", (value) => sibling.push(value));
    config.set(key, "value 10");
    assert.deepEqual(sibling, [undefined]);
  });

  describe("when a 'scope' is given", () => {
    beforeEach(() => {
      subscription.dispose();
      values.length = 0;
    });

    it("allows settings to be observed in a specific scope", () => {
      const other = [];
      config.observe(key, { scope: [".some.scope"] }, (value) => values.push(value));
      config.observe(key, { scope: [".another.scope"] }, (value) => other.push(value));
      config.set(key, "value 2", { scopeSelector: ".some" });
      assert.deepEqual(values, ["value 1", "value 2"]);
      assert.deepEqual(other, ["value 1"]);
    });

    it("calls the callback when properties with more specific selectors are removed", () => {
      config.observe(key, { scope }, (value) => values.push(value));
      changeScopedSettings();
      assert.deepEqual(values, ["value 1", 12, 22, 42, 22, 12, undefined]);
    });
  });
});

describe(".transact(callback)", () => {
  let changes;
  beforeEach(() => {
    changes = [];
    config.onDidChange(key, (change) => changes.push(change));
  });

  it("allows only one change event for the duration of the given callback", () => {
    config.transact(() => {
      for (const value of [1, 2, 3]) config.set(key, value);
    });
    assert.deepEqual(changes, [{ oldValue: undefined, newValue: 3 }]);
  });

  it("does not emit an event if no changes occur while paused", () => {
    config.transact(() => {});
    assert.deepEqual(changes, []);
  });
});

describe(".transactAsync(callback)", () => {
  it("flushes overlapping sync and async transactions only after the last callback", async () => {
    const changes = [];
    config.onDidChange(key, ({ newValue }) => changes.push(newValue));
    const first = Promise.withResolvers();
    const second = Promise.withResolvers();
    const a = config.transactAsync(async () => {
      config.set(key, 1);
      await first.promise;
      config.set(key, 3);
    });
    const b = config.transactAsync(async () => {
      config.transact(() => config.set(key, 2));
      await second.promise;
      config.set(key, 4);
    });
    first.resolve();
    await a;
    assert.deepEqual(changes, []);
    second.resolve();
    await b;
    assert.deepEqual(changes, [4]);
    assert.equal(config.transactDepth, 0);
  });

  it("closes a callback that finishes synchronously without a promise", async () => {
    const changes = [];
    config.onDidChange(key, ({ newValue }) => changes.push(newValue));
    await config.transactAsync(() => {
      config.set(key, 1);
      config.set(key, 2);
    });
    config.set(key, 3);
    assert.deepEqual(changes, [2, 3]);
  });

  it("keeps notifications from an interrupted dispatch out of the replacement configuration", () => {
    const changes = [];
    const stale = [];
    config.onDidChange(key, () => {
      config.clear();
      config.resetUserSettings({});
      config.onDidChangeConfiguration(({ changes: records }) =>
        changes.push(records.map(({ keyPath }) => keyPath)),
      );
      config.set(key, 2);
    });
    config.onDidChange(key, (event) => stale.push(event));
    config.set(key, 1);
    assert.deepEqual(changes, [[key]]);
    assert.deepEqual(stale, []);
  });

  it("closes a transaction exactly once when a change observer throws", async () => {
    const error = new Error("observer failed");
    const bad = config.onDidChange(key, () => {
      throw error;
    });
    await assert.rejects(
      config.transactAsync(async () => config.set(key, 1)),
      (e) => e === error,
    );
    bad.dispose();
    const changes = [];
    config.onDidChange(key, ({ newValue }) => changes.push(newValue));
    config.transact(() => {
      config.set(key, 2);
      config.set(key, 3);
    });
    assert.deepEqual(changes, [3]);
  });

  it("reports both the rejected operation and a failing notification without closing twice", async () => {
    const operation = new Error("operation failed");
    const notification = new Error("notification failed");
    config.onDidChange(key, () => {
      throw notification;
    });
    await assert.rejects(
      config.transactAsync(async () => {
        config.set(key, 1);
        throw operation;
      }),
      (error) => {
        assert.equal(error.cause, operation);
        assert.deepEqual(error.errors, [operation, notification]);
        return true;
      },
    );
    assert.equal(config.transactDepth, 0);
  });

  it("does not flush a new generation when an older transaction settles", async () => {
    const first = Promise.withResolvers();
    const old = config.transactAsync(() => first.promise);
    config.clear();
    config.resetUserSettings({});
    const changes = [];
    config.onDidChange(key, ({ newValue }) => changes.push(newValue));
    await config.transactAsync(async () => {
      config.set(key, 1);
      first.resolve();
      await old;
      assert.deepEqual(changes, []);
      config.set(key, 2);
    });
    assert.deepEqual(changes, [2]);
    assert.equal(config.transactDepth, 0);
  });

  for (const [title, outcome] of [
    [
      "allows only one change event for the duration of the given promise if it gets resolved",
      "resolve",
    ],
    [
      "allows only one change event for the duration of the given promise if it gets rejected",
      "reject",
    ],
    ["allows only one change event even when the given callback throws", "throw"],
  ]) {
    it(title, async () => {
      const changes = [];
      config.onDidChange(key, (change) => changes.push(change));
      const error = new Error("transaction failed");
      const result = config.transactAsync(() => {
        for (const value of [1, 2, 3]) config.set(key, value);
        if (outcome === "throw") throw error;
        if (outcome === "reject") return Promise.reject(error);
        return Promise.resolve("a result");
      });
      if (outcome === "resolve") assert.equal(await result, "a result");
      else await assert.rejects(result, (actual) => actual === error);
      assert.deepEqual(changes, [{ oldValue: undefined, newValue: 3 }]);
    });
  }
});
