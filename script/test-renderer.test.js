"use strict";

const assert = require("node:assert/strict");
const { spawn, spawnSync } = require("node:child_process");
const test = require("node:test");
const { parse } = require("yaml");
const { readFileSync } = require("node:fs");
const path = require("node:path");
const { rendererStatus } = require("./test-renderer");

function launch(source) {
  const command = 'require("./test-renderer").run(process.execPath, ["-e", process.argv[1]])';
  const result = spawnSync(process.execPath, ["-e", command, source], {
    cwd: __dirname,
    encoding: "utf8",
    timeout: 15000,
  });
  assert.ifError(result.error);
  return result;
}

test("only a single exact stderr result confirms renderer completion", () => {
  const ok = 'console.error("LUMINE_TEST_EXIT_STATUS=0");';
  assert.equal(launch(ok).status, 0);
  for (const body of [
    "",
    ok + ok,
    'console.log("LUMINE_TEST_EXIT_STATUS=0")',
    'console.error("prefix LUMINE_TEST_EXIT_STATUS=0")',
    'console.error("LUMINE_TEST_EXIT_STATUS=256")',
  ]) {
    assert.equal(launch(body).status, 125);
  }
  assert.equal(launch(ok + "process.exitCode = 7").status, 7);
  assert.equal(launch("process.exitCode = 9").status, 9);
});

test("benchmark callers retain their child and receive a checked exit status", async (t) => {
  const errors = t.mock.method(console, "error", () => {});
  const marker = 'console.error("LUMINE_TEST_EXIT_STATUS=0");';
  for (const [source, expected] of [
    [marker, 0],
    ['console.log("LUMINE_TEST_EXIT_STATUS=0");', 125],
    [marker + marker, 125],
    [marker + "process.exitCode = 9", 9],
    ['console.error("LUMINE_TEST_EXIT_STATUS=1");', 1],
  ]) {
    const child = spawn(process.execPath, ["-e", source], { windowsHide: true });
    const output = [];
    child.stderr.on("data", (chunk) => output.push(chunk));
    child.stdout.resume();
    assert.equal(await rendererStatus(child), expected);
    if (source === marker)
      assert.equal(Buffer.concat(output).toString().trim(), "LUMINE_TEST_EXIT_STATUS=0");
  }
  assert.throws(() => rendererStatus({ stderr: null }), /stderr pipe/);
  assert.equal(errors.mock.callCount(), 4);
});

test("renderer benchmark shortcuts use the checked launcher", () => {
  const scripts = require("../package.json").scripts;
  const benchmarks = Object.entries(scripts).filter(
    ([name, command]) => name.startsWith("benchmark:") && command.includes(".test.js"),
  );
  assert.ok(benchmarks.length > 0);
  for (const [, command] of benchmarks) {
    assert.match(command, /^node script\/test-renderer\.js /);
    for (const entry of command.split(" ").slice(2)) {
      assert.match(entry, /^benchmark\/[\w-]+\.test\.js$/);
      assert.match(
        readFileSync(path.resolve(__dirname, "..", entry), "utf8"),
        /require\("node:test"\)/,
      );
    }
  }
});

test("split CRLF records and stderr diagnostics survive forwarding", () => {
  const result = launch(
    'process.stderr.write("diagnostic\\nLUMINE_TEST_"); setTimeout(() => process.stderr.write("EXIT_STATUS=1\\r\\n"), 25)',
  );
  assert.equal(result.status, 1);
  assert.match(result.stderr, /diagnostic/);
  assert.match(result.stderr, /Renderer specs failed/);
});

test("all CI renderer sessions check completion, with the same Electron arguments as npm start", () => {
  const ci = parse(readFileSync(path.join(__dirname, "../.github/workflows/ci.yml"), "utf8"));
  const steps = ci.jobs.test.steps;
  for (const name of [
    "Test embedded syntax input with the worker backend",
    "Test offscreen spec window",
    "Run Node integration tests in the editor",
    "Run editor specs",
    "Run bundled package specs",
  ]) {
    assert.match(steps.find((step) => step.name === name).run, /node script\/test-renderer\.js /);
  }
  assert.equal(
    require("../package.json").scripts.start,
    "electron --no-sandbox --enable-logging . -f --dev",
  );
});
