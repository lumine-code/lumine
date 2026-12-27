"use strict";

const assert = require("node:assert/strict");
const { test } = require("node:test");
const ProviderRegistrations = require("../../../src/base/provider-registrations");

test("unregister is final before cleanup runs, even if cleanup reenters and throws", () => {
  const providers = new ProviderRegistrations(["default"]);
  const calls = [];
  const failure = new Error("Cannot finish cleanup");
  const remove = providers.add("first", undefined, (last) => {
    calls.push(last);
    remove();
    providers.add("replacement");
    throw failure;
  });
  assert.throws(remove, (error) => error === failure);
  remove();
  assert.deepEqual(calls, [true]);
  assert.deepEqual(providers.snapshot(), ["replacement", "default"]);
});

test("a lookup skips providers withdrawn during the call and sees new ones on its next pass", () => {
  const providers = new ProviderRegistrations(["default"]);
  const removeOlder = providers.add("older");
  const removeLatest = providers.add("latest");
  const visited = [];
  const selected = providers.first((value) => {
    visited.push(value);
    if (value === "latest") {
      removeOlder();
      removeLatest();
      providers.add("new");
    }
    return value;
  });
  assert.equal(selected, "default");
  assert.deepEqual(visited, ["latest", "default"]);
  assert.equal(
    providers.first((value) => value),
    "new",
  );
});

test("shared registrations retire separately when both deliveries stop together", () => {
  const providers = new ProviderRegistrations();
  const delivery = { live: true };
  const shared = {};
  const releases = [];
  const add = () => providers.add(shared, delivery, (last) => releases.push(last));
  const first = add();
  const second = add();
  delivery.live = false;
  assert.deepEqual(providers.snapshot(), []);
  first();
  first();
  second();
  assert.deepEqual(releases, [false, true]);
});
