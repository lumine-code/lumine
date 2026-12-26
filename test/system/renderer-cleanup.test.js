"use strict";

const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { test } = require("node:test");

for (const status of [0, 1]) {
  test(`headless renderer releases tracked fixtures after exit status ${status}`, (t) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "lumine-renderer-cleanup-"));
    t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 }));
    const suite = path.join(root, "test", "integration");
    const fixtures = path.join(root, "fixtures");
    fs.mkdirSync(suite, { recursive: true });
    fs.mkdirSync(fixtures);
    fs.writeFileSync(path.join(fixtures, "keep"), "untracked");
    fs.writeFileSync(path.join(root, "package.json"), '{"name":"renderer-cleanup"}');
    fs.writeFileSync(
      path.join(suite, "cleanup.test.js"),
      `const fs = require("node:fs");
       require("node:test").test("fixture lifecycle", () => {
         const dir = globalThis.createTempDirectory("tracked-");
         fs.writeFileSync(require("node:path").join(dir, "owned"), "tracked");
         fs.writeFileSync(${JSON.stringify(path.join(root, "fixture-path"))}, dir);
         console.log("Created tracked fixture");
         if (${status}) throw new Error("expected fixture failure");
       });`,
    );

    const env = {
      ...process.env,
      LUMINE_HOME: path.join(root, "home"),
      TEMP: root,
      TMP: root,
      TMPDIR: root,
    };
    for (const key of [
      "CI",
      "ELECTRON_RUN_AS_NODE",
      "NODE_OPTIONS",
      "NODE_TEST_CONTEXT",
      "LUMINE_TEST_PACKAGES",
    ])
      delete env[key];
    const result = spawnSync(
      process.execPath,
      ["script/test-renderer.js", "--timeout", "60", suite],
      {
        cwd: path.resolve(__dirname, "../.."),
        env,
        encoding: "utf8",
        windowsHide: true,
        timeout: 90000,
      },
    );
    assert.ifError(result.error);
    const output = result.stdout + result.stderr;
    assert.equal(result.status, status, output);
    assert.match(output, /Created tracked fixture/);
    if (status) assert.match(output, /expected fixture failure/);
    assert.deepEqual(
      result.stderr.match(/^LUMINE_TEST_EXIT_STATUS=\d+$/gm),
      [`LUMINE_TEST_EXIT_STATUS=${status}`],
      output,
    );
    assert.deepEqual(fs.readdirSync(fixtures), ["keep"]);
    assert.equal(fs.readFileSync(path.join(fixtures, "keep"), "utf8"), "untracked");
    const tracked = fs.readFileSync(path.join(root, "fixture-path"), "utf8");
    assert.ok(path.basename(tracked).startsWith("tracked-"));
    assert.equal(fs.existsSync(tracked), false);
    assert.deepEqual(
      fs.readdirSync(root).filter((name) => name.startsWith("lumine-test-data")),
      [],
    );
  });
}
