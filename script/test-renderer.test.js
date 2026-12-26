"use strict";

const assert = require("node:assert/strict");
const { spawn, spawnSync } = require("node:child_process");
const test = require("node:test");
const { parse } = require("yaml");
const { readFileSync, mkdtempSync, rmSync, existsSync } = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { rendererStatus, spawnRenderer } = require("./test-renderer");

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

test("the launcher owns only its generated profiles, through both successful and failed exits", async (t) => {
  const explicit = mkdtempSync(path.join(os.tmpdir(), "lumine-supplied-profile-"));
  t.after(() => rmSync(explicit, { recursive: true, force: true }));
  const errors = t.mock.method(console, "error", () => {});
  const childSource = `
    const args = process.argv.slice(1);
    const flags = args.filter(arg => /^--user-data-dir(?:=|$)/.test(arg));
    if (flags.length !== 1) process.exit(41);
    const dir = flags[0] === "--user-data-dir" ? args[args.indexOf(flags[0])+1] : flags[0].slice("--user-data-dir=".length);
    require("node:fs").writeFileSync(require("node:path").join(dir, "owned"), "child");
    console.log(dir);
    console.error("LUMINE_TEST_EXIT_STATUS=" + (args.includes("--fail") ? 1 : 0));
  `;
  for (const flags of [
    [],
    ["--fail"],
    ["--user-data-dir", explicit],
    ["--user-data-dir=" + explicit],
  ]) {
    const { child, status } = spawnRenderer(
      process.execPath,
      ["-e", childSource, "--", "--test", ...flags],
      { windowsHide: true },
    );
    let output = "";
    child.stdout.on("data", (chunk) => (output += chunk));
    assert.equal(await status, flags.includes("--fail") ? 1 : 0);
    const dir = output.trim();
    if (flags[0]?.startsWith("--user-data-dir")) {
      assert.equal(dir, explicit);
      assert.equal(readFileSync(path.join(explicit, "owned"), "utf8"), "child");
    } else {
      assert.equal(path.dirname(dir), path.resolve(os.tmpdir()));
      assert.match(path.basename(dir), /^lumine-test-data-/);
      assert.equal(existsSync(dir), false);
    }
  }
  assert.equal(errors.mock.callCount(), 1);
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
    "Run editor specs",
    "Run bundled package specs",
  ]) {
    assert.match(steps.find((step) => step.name === name).run, /node script\/test-renderer\.js /);
  }
  assert.match(
    steps.find((step) => step.name === "Run editor specs").run,
    /test-renderer\.js test\/integration/,
  );
  assert.equal(
    require("../package.json").scripts.start,
    "electron --no-sandbox --enable-logging . -f --dev",
  );
});
