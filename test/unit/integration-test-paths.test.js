"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { test } = require("node:test");
const integrationTestPaths = require("../../src/integration-test-paths");
const { suiteCounts } = require("../../script/test-file-watch-packages");

test("package discovery isolates mixed suites and ignores standalone tests", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lumine-suite-test-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const legacy = path.join(dir, "spec");
  const native = path.join(dir, "test", "integration");
  fs.mkdirSync(path.join(dir, "test", "unit"), { recursive: true });
  assert.deepEqual(integrationTestPaths(dir), []);
  fs.mkdirSync(path.join(legacy, "child"), { recursive: true });
  fs.writeFileSync(path.join(legacy, "helper.js"), "");
  assert.deepEqual(integrationTestPaths(dir), [legacy]);
  fs.mkdirSync(native);
  assert.deepEqual(integrationTestPaths(dir), [native]);
  for (const extension of ["js", "jsx"]) {
    const file = path.join(legacy, "child", "example-spec." + extension);
    fs.writeFileSync(file, "");
    assert.deepEqual(integrationTestPaths(dir), [native, legacy]);
    fs.unlinkSync(file);
  }
});

test("file-watch reports preserve failed and cancelled tests from the selected runner", () => {
  const output = [
    "12 specs, 1 failure",
    JSON.stringify({ tests: 5, failed: 1, cancelled: 2 }),
    "{diagnostic}",
    "LUMINE_TEST_EXIT_STATUS=1",
  ].join("\r\n");
  assert.deepEqual(suiteCounts(output, false), { tests: 12, failed: 1 });
  assert.deepEqual(suiteCounts(output, true), { tests: 5, failed: 3 });
  assert.equal(suiteCounts("1 spec, 0 failures", true), undefined);
  assert.equal(suiteCounts('{"tests":1,"failed":0,"cancelled":-1}', true), undefined);
  assert.equal(suiteCounts('{"tests":1,"failed":0,"cancelled":0}', false), undefined);
});
