"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { test } = require("node:test");
const integrationTestPath = require("../../../../src/app/testing/integration-test-paths");
const { suiteCounts } = require("../../../../script/test-file-watch-packages");

test("package discovery requires shipped integration tests and ignores standalone tests", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lumine-suite-test-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const legacy = path.join(dir, "spec");
  const native = path.join(dir, "test", "integration");
  fs.mkdirSync(path.join(dir, "test", "unit"), { recursive: true });
  const missing = () =>
    assert.throws(() => integrationTestPath(dir), /Missing editor integration tests/);
  missing();
  fs.mkdirSync(legacy);
  fs.writeFileSync(path.join(legacy, "helper.js"), "");
  missing();
  fs.mkdirSync(native);
  missing();
  for (const ext of ["js", "jsx"]) {
    const file = path.join(native, "example.test." + ext);
    fs.writeFileSync(file, "");
    assert.equal(integrationTestPath(dir), native);
    fs.unlinkSync(file);
  }
});

test("file-watch reports preserve failed and cancelled tests", () => {
  const output = [
    "12 specs, 1 failure",
    JSON.stringify({ tests: 5, failed: 1, cancelled: 2 }),
    "{diagnostic}",
    "LUMINE_TEST_EXIT_STATUS=1",
  ].join("\r\n");
  assert.deepEqual(suiteCounts(output), { tests: 5, failed: 3 });
  assert.equal(suiteCounts("1 spec, 0 failures"), undefined);
  assert.equal(suiteCounts('{"tests":1,"failed":0,"cancelled":-1}'), undefined);
});
