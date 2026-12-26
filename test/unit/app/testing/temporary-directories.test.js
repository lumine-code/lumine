"use strict";
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const temporaryDirectories = require("../../../../spec/helpers/temporary-directories");

test("isolates fixtures and only cleans directories owned by the current run", async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "fixture-owner-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const first = temporaryDirectories(home);
  const other = temporaryDirectories(home);
  const a = first.createTempDirectory();
  const b = first.createTempDirectory();
  const c = other.createTempDirectory("nested-");
  assert.notEqual(a, b);
  fs.writeFileSync(path.join(a, "content"), "file");
  fs.rmSync(b, { recursive: true });
  await first.cleanup();
  await first.cleanup();
  assert.deepEqual(fs.readdirSync(home), [path.basename(c)]);
  await other.cleanup();
  assert.deepEqual(fs.readdirSync(home), []);
});

test("fixture prefixes cannot select a parent, drive or subdirectory", () => {
  const { createTempDirectory } = temporaryDirectories(os.tmpdir());
  for (const prefix of ["..", ".", "../escape", "a\\b", "C:", "/", null]) {
    assert.throws(() => createTempDirectory(prefix), TypeError);
  }
});
