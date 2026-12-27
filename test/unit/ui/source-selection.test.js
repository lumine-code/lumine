"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const SourceSelection = require("../../../src/ui/lists/select-list/source-selection");

test("the first nonempty publication consumes the selection once", () => {
  const selection = new SourceSelection();
  for (const page of [["a"], { items: ["a"] }, { sections: [{ items: ["a"] }] }]) {
    selection.reset({});
    for (const empty of [[], { message: "pending" }, { items: [] }, { sections: [{ items: [] }] }])
      assert.equal(selection.takeInitial(empty), false);
    assert.equal(selection.takeInitial(page), true);
    assert.equal(selection.takeInitial(["b"]), false);
  }
});

test("an explicit override on an empty page takes precedence for the whole session", () => {
  const selection = new SourceSelection();
  for (const page of [
    { items: [], selection: null },
    { sections: [], itemUpdateOptions: { selection: { mode: "none" } } },
  ]) {
    selection.reset({});
    assert.equal(selection.takeInitial(page), false);
    assert.equal(selection.takeInitial(["a"]), false);
  }
});

test("settling a cancelled opening cannot clear the replacement selection", async () => {
  const selection = new SourceSelection();
  const source = {};
  for (const fail of [false, true]) {
    const pending = Promise.withResolvers();
    selection.reset(source);
    const first = selection.open(() => pending.promise);
    selection.cancel();
    assert.equal(selection.takeInitial(["old"]), false);
    selection.reset(source);
    if (fail) {
      pending.reject(new Error("cancelled"));
      await assert.rejects(first, /cancelled/);
    } else {
      pending.resolve("finished");
      assert.equal(await first, "finished");
    }
    assert.equal(selection.takeInitial(["new"]), true);
  }
});

test("completion and a synchronous failure release an unused initial selection", async () => {
  const selection = new SourceSelection();
  selection.reset({});
  await selection.open(() => undefined);
  assert.equal(selection.takeInitial(["late"]), false);
  selection.reset({});
  assert.throws(
    () =>
      selection.open(() => {
        throw new Error("failed");
      }),
    /failed/,
  );
  assert.equal(selection.takeInitial(["late"]), false);
  selection.reset(null);
  assert.equal(selection.takeInitial(["no source"]), false);
});
