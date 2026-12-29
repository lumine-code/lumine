"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const ClosedItemHistory = require("../../../src/workspace/items/closed-item-history");

test("reopening removes only the requested URI and preserves most-recent order", () => {
  const history = new ClosedItemHistory();
  history.restore(["a", "b", "c", "d", "e"]);
  history.forget("c");
  history.forget("a");
  history.forget("e");
  history.forget("missing");
  assert.deepEqual(history.serialize(), ["b", "d"]);
  assert.equal(history.take(), "d");
  assert.equal(history.take(), "b");
  assert.equal(history.take(), undefined);
});

test("repeated closes refresh the URI position without leaving stale copies", () => {
  const history = new ClosedItemHistory();
  history.restore(["a", "b", "a", "c"]);
  history.record("a");
  assert.deepEqual(history.serialize(), ["b", "c", "a"]);
  history.forget("a");
  assert.equal(history.has("a"), false);
  assert.equal(history.take(), "c");
  history.clear();
  assert.equal(history.take(), undefined);
  assert.deepEqual(history.serialize(), []);
});

test("snapshots stay independent and malformed entries cannot hide a valid URI", () => {
  const history = new ClosedItemHistory();
  const original = Object.freeze(["a", null, "", false, 42, {}]);
  history.restore(original);
  const saved = history.serialize();
  saved.push("b");
  assert.equal(history.take(), "a");
  assert.equal(history.take(), undefined);
  history.record("c");
  history.restore("not an array");
  assert.deepEqual(history.serialize(), []);
});

test("replacing or clearing an unread snapshot cannot bring retired URIs back", () => {
  const history = new ClosedItemHistory();
  const state = ["old"];
  history.restore(state);
  state.push("external");
  assert.equal(history.take(), "old");
  history.restore(["old"]);
  history.restore(["current"]);
  assert.equal(history.has("old"), false);
  assert.equal(history.has("current"), true);
  history.restore(["retired"]);
  history.clear();
  assert.deepEqual(history.serialize(), []);
});

test("mixed closes, manual opens and reopens match an ordered reference history", () => {
  const history = new ClosedItemHistory();
  let reference = [];
  let seed = 41;
  for (let i = 0; i < 5000; i++) {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    const uri = "file-" + ((seed >>> 8) % 97);
    if (seed % 7 === 0) {
      assert.equal(history.take(), reference.pop());
    } else {
      reference = reference.filter((value) => value !== uri);
      if (seed % 3 === 0) history.forget(uri);
      else {
        reference.push(uri);
        history.record(uri);
      }
    }
    assert.equal(history.has(uri), reference.includes(uri));
    if (i % 100 === 0) {
      assert.deepEqual(history.serialize(), reference);
      history.restore(reference);
    }
  }
  assert.deepEqual(history.serialize(), reference);
});
