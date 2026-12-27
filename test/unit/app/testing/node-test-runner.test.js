"use strict";

const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const { test } = require("node:test");

function execute(t, sources, { profile } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lumine-node-runner-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const files = sources.map((source, i) => {
    const file = path.join(dir, i + ".js");
    fs.writeFileSync(file, 'const { test } = require("node:test");\n' + source);
    return file;
  });
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT;
  delete env.CI;
  delete env.LUMINE_TEST_PROFILE;
  if (profile) env.LUMINE_TEST_PROFILE = profile;
  const runner = require.resolve("../../../../spec/runners/node-test-runner");
  const result = spawnSync(
    process.execPath,
    [
      "-e",
      `
    const keepAlive = setInterval(() => {}, 60000);
    process.on("beforeExit", () => { throw new Error("unrelated listener"); });
    require(process.argv[1])(process.argv.slice(2), {timeout: 1000}).then(({counts,success})=>{
      console.log(JSON.stringify(counts));
      process.exit(success ? 0 : 1);
    }, error => {console.error(error);process.exit(2);});`,
      runner,
      ...files,
    ],
    { encoding: "utf8", timeout: 10000, windowsHide: true, env },
  );
  assert.ifError(result.error);
  return result;
}

test("the Node runner completes with native handles open and reports each file", (t) => {
  const result = execute(t, ['test("one", async () => {})', 'test("two", () => {})']);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(JSON.parse(result.stdout).passed, 2);
});

test("rejections cannot be masked by a later passing test", (t) => {
  const result = execute(t, [
    'test("one", async () => {throw Error("probe error")})',
    'test("two", () => {})',
  ]);
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stderr, /probe error/);
  const counts = JSON.parse(result.stdout);
  assert.equal(counts.failed, 1);
  assert.equal(counts.passed, 1);
});

test("a diagnostic profile distinguishes like-named tests and preserves failures", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lumine-profile-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const profile = path.join(dir, "results.json");
  const result = execute(
    t,
    [
      'test("case", () => {});\ntest("case", () => { throw Error("failed"); });\ntest.skip("later");',
    ],
    { profile },
  );
  assert.equal(result.status, 1, result.stderr);
  const { cases } = JSON.parse(fs.readFileSync(profile, "utf8"));
  assert.deepEqual(
    cases.map(({ name, line, failed }) => [name, line, failed]),
    [
      ["case", 2, false],
      ["case", 3, true],
    ],
  );
});

test("file-level hooks never affect a sibling module", (t) => {
  const result = execute(t, [
    'require("node:test").beforeEach(() => { throw Error("local hook"); }); test("one", () => {})',
    'test("two", () => {})',
  ]);
  assert.equal(result.status, 1, result.stderr);
  const counts = JSON.parse(result.stdout);
  assert.equal(counts.failed, 1);
  assert.equal(counts.passed, 1);
});

test("missing cases and import failures fail the run", (t) => {
  for (const files of [[], [""], ['throw Error("loading")']]) {
    const result = execute(t, files);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /No test files|did not report any tests|loading/);
  }
});

test("a passing sibling cannot mask an empty file", (t) => {
  for (const empty of ["", 'require("node:test").describe("empty", () => {})']) {
    const result = execute(t, ['test("ok", () => {})', empty]);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /No tests registered/);
  }
});

test("the last test cannot leave an unhandled rejection behind", (t) => {
  const result = execute(t, ['test("last", () => { Promise.reject(new Error("forgotten")); })']);
  assert.notEqual(result.status, 0, result.stdout);
  assert.match(result.stderr, /forgotten/);
});

test("suite teardown fails the run even after every test passed", (t) => {
  const result = execute(t, [
    'require("node:test").after(() => { throw Error("suite teardown"); }); test("ok", () => {})',
  ]);
  assert.equal(result.status, 1, result.stderr);
  assert.equal(JSON.parse(result.stdout).passed, 1);
  assert.match(result.stderr, /suite teardown/);
});

for (const stage of ["body", "hook"]) {
  test(`exceptions in a ${stage} stop the body and propagate the failure`, (t) => {
    const result = execute(t, [
      `function stop() { throw Error("expected exception"); }
       ${stage === "hook" ? 'require("node:test").beforeEach(stop);' : ""}
       test("stop here", async () => {
         await Promise.resolve();
         ${stage === "body" ? "stop();" : ""}
         console.error("body continued");
       });`,
    ]);
    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stderr, /expected exception/);
    assert.doesNotMatch(result.stderr, /body continued/);
  });
}

test("nested cleanup errors retain their causes in diagnostics", (t) => {
  const result = execute(t, [
    'test("cleanup", () => { throw new AggregateError([new Error("leaked subscription")], "teardown failed"); })',
  ]);
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stderr, /leaked subscription/);
});

test("a nested pending promise fails even when a native handle keeps the host alive", (t) => {
  const result = execute(t, [
    'require("node:test").describe("nested", () => test("frozen", () => new Promise(() => {})))',
  ]);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /No test progress for 1000 ms in frozen/);
});
