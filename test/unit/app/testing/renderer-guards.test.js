"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { test } = require("node:test");
const { waitForHeadlessTeardown } = require("../../../../src/app/testing/initialize-test-window");
const runRenderer = require("../../../../spec/runners/renderer-test-runner");

test("a valid directory cannot hide an empty or legacy-only renderer selection", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "lumine-selection-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const valid = path.join(root, "valid");
  const empty = path.join(root, "empty");
  fs.mkdirSync(valid);
  fs.mkdirSync(empty);
  fs.writeFileSync(
    path.join(valid, "example.test.js"),
    'require("node:test").test("ok", () => {});',
  );
  const check = () =>
    assert.rejects(runRenderer({ testPaths: [valid, empty] }), {
      message: `No renderer test files found in ${empty}`,
    });
  await check();
  fs.writeFileSync(path.join(empty, "legacy-spec.js"), "");
  await check();
});

test("a blocked renderer teardown rejects with the phase that timed out", async () => {
  await assert.rejects(waitForHeadlessTeardown(new Promise(() => {}), "fixture teardown", 1), {
    message: "Timed out after 1 ms waiting for fixture teardown",
  });
});

test("renderer teardown accepts completed work and preserves the original error", async () => {
  await waitForHeadlessTeardown(Promise.resolve(), "successful shutdown");
  const failure = new Error("watcher rejected");
  await assert.rejects(
    waitForHeadlessTeardown(Promise.reject(failure), "shutdown"),
    (error) => error === failure,
  );
});
