"use strict";

const assert = require("node:assert/strict");
const Module = require("node:module");
const path = require("node:path");
const { test } = require("node:test");
const loadWindowEntry = require("../../../src/app/renderer/load-window-entry");
const windowInitializationScript = require.resolve("../../../src/app/renderer/initialize-window");

test("the standard entry loads before package hooks and restores resolution before initialization", () => {
  const original = Module._resolveFilename;
  const events = [];
  const initialize = loadWindowEntry(
    { windowInitializationScript },
    () => {
      events.push("load");
      return () => events.push("initialize");
    },
    () => {
      assert.equal(Module._resolveFilename, original);
      events.push("install");
    },
  );
  initialize();
  assert.deepEqual(events, ["load", "install", "initialize"]);
});

test("core dependency resolution is scoped to the synchronous entry load", (t) => {
  const root = path.resolve(__dirname, "../../..");
  const request = "@lumine-code/event-kit";
  const resolve = t.mock.method(Module, "_resolveFilename");
  const fail = new Error("failed to evaluate editor");
  assert.throws(
    () =>
      loadWindowEntry(
        { windowInitializationScript },
        () => {
          const count = () =>
            resolve.mock.calls.filter(({ arguments: args }) => args[0] === request).length;
          for (const dir of ["src/app", "src/ui"]) {
            Module.createRequire(path.join(root, dir, "entry.js"))(request);
          }
          assert.equal(count(), 1);
          for (const dir of ["src/app/node_modules/dep", "src-other", "node_modules/client"]) {
            Module.createRequire(path.join(root, dir, "entry.js"))(request);
          }
          Module.createRequire(windowInitializationScript).resolve(request, { paths: [root] });
          assert.equal(count(), 5);
          throw fail;
        },
        () => assert.fail("installed on failed bootstrap"),
      ),
    (error) => error === fail,
  );
  assert.equal(Module._resolveFilename, resolve);
});

test("test and custom windows install the package loader before evaluating the entry", () => {
  for (const settings of [
    { isSpec: true, windowInitializationScript },
    { windowInitializationScript: __filename },
  ]) {
    const events = [];
    loadWindowEntry(
      settings,
      () => events.push("load"),
      () => events.push("install"),
    );
    assert.deepEqual(events, ["install", "load"]);
  }
});
