"use strict";

const assert = require("node:assert/strict");
const test = require("node:test");
const { editorReady } = require("./smoke-built-app");

test("the packaged editor can appear in CDP before the default world exists", async () => {
  const cause = { code: -32000, message: "Cannot find default execution context" };
  assert.equal(await editorReady(() => Promise.reject(new Error("CDP", { cause }))), false);
  assert.equal(await editorReady(async () => false), false);
  assert.equal(await editorReady(async () => true), true);
});

test("the readiness probe propagates renderer, connection and other protocol failures", async () => {
  for (const error of [
    new Error("Cannot find default execution context"),
    new Error("The CDP connection closed."),
    new Error("CDP", { cause: { code: -32000, message: "Target closed" } }),
  ]) {
    await assert.rejects(
      editorReady(() => Promise.reject(error)),
      (actual) => actual === error,
    );
  }
});
