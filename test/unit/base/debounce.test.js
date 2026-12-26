"use strict";

const assert = require("node:assert/strict");
const { it } = require("node:test");
const debounce = require("../../../src/base/debounce");
const Config = require("../../../src/config/config");

it("delivers the newest input once after quiet and accepts a reentrant update", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const calls = [];
  const schedule = debounce((value) => {
    calls.push(value);
    if (value === "last") schedule("next");
  }, 20);
  schedule("first");
  t.mock.timers.tick(12);
  schedule("last");
  t.mock.timers.tick(8);
  assert.deepEqual(calls, []);
  t.mock.timers.tick(12);
  assert.deepEqual(calls, ["last"]);
  t.mock.timers.tick(20);
  assert.deepEqual(calls, ["last", "next"]);
  schedule("skip");
  schedule.cancel();
  t.mock.timers.tick(20);
  schedule("again");
  t.mock.timers.tick(20);
  assert.deepEqual(calls, ["last", "next", "again"]);
});

it("clearing configuration discards the old save without suppressing new writes", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const config = new Config({ mainSource: "user.json" });
  const save = t.mock.method(config, "save", () => {});
  config.requestSave();
  config.clear();
  t.mock.timers.tick(10);
  assert.equal(save.mock.callCount(), 0);
  config.requestSave();
  t.mock.timers.tick(10);
  assert.equal(save.mock.callCount(), 1);
});
