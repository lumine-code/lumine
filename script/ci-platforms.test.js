"use strict";

const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");
const { parse } = require("yaml");
const { needsMacOS, platformPath } = require("./ci-platforms");

const before = "a".repeat(40);

test("native boundaries, dependencies and CI changes include macOS", () => {
  for (const name of [
    "src/main.js",
    "src/start.js",
    "src/app/main/lumine-application.js",
    "src/platform/loader/module-loader.js",
    "test/main-process/application.test.js",
    "test/system/restart.test.js",
    "spec/runners/node-test-runner.js",
    "src/app/renderer/auxiliary-window-host.js",
    "test/integration/platform/file-watch-integration.test.js",
    "src/commands/menus/menu-manager.js",
    "src/platform/process/buffered-node-process.js",
    "keymaps/darwin.json",
    "menus/linux.json",
    "resources/mac/entitlements.plist",
    ".nvmrc",
    "package.json",
    "package-lock.json",
    "script/install-electron.js",
    ".github/workflows/ci.yml",
  ])
    assert.equal(platformPath(name), true, name);
  for (const name of [
    "docs/install.md",
    "src/buffer/text-buffer.js",
    "test/integration/ui/scroll/scrollbar-routing.test.js",
  ])
    assert.equal(platformPath(name), false, name);
});

test("multi-commit pushes fetch the actual base and inspect platform-specific edits", () => {
  for (const match of ["", "src/editor.js\0"]) {
    const calls = [];
    const result = needsMacOS(before, (args) => {
      calls.push(args);
      if (args[0] === "rev-list") return "b".repeat(40);
      if (args[0] === "fetch") return "";
      assert(args.includes("--no-renames") && args.includes(before));
      return args.some((arg) => arg.startsWith("-G")) ? match : "src/editor.js\0";
    });
    assert.equal(result, Boolean(match));
    assert.equal(calls[1].at(-1), before);
  }
});

test("missing and unreadable bases default to full coverage", () => {
  for (const base of [undefined, "0".repeat(40), "invalid", before])
    assert.equal(
      needsMacOS(base, () => {
        throw new Error("unavailable");
      }),
      true,
    );
});

const workflow = (name) =>
  parse(readFileSync(path.join(__dirname, "../.github/workflows", name + ".yml"), "utf8"));
const ci = workflow("ci");

function platforms(event, macos, inputs = {}, ref = "refs/heads/master") {
  const context = {
    github: { event_name: event, ref },
    inputs: { platform: "", ...inputs },
    needs: { changes: { outputs: { macos } } },
    cancelled: () => false,
    fromJSON: JSON.parse,
  };
  const evaluate = (source) => vm.runInNewContext(source.trim().slice(3, -2), context);
  const job = ci.jobs.test;
  return evaluate(job.if) ? evaluate(job.strategy.matrix.os) : [];
}

test("only ordinary master pushes omit macOS after a negative decision", () => {
  const all = ["ubuntu-latest", "macos-latest", "windows-latest"];
  assert.deepEqual(platforms("push", "false"), ["ubuntu-latest", "windows-latest"]);
  assert.deepEqual(platforms("push", "true"), all);
  assert.deepEqual(platforms("push", undefined), all);
  assert.deepEqual(platforms("pull_request"), all);
  assert.deepEqual(platforms("schedule"), ["macos-latest"]);
  assert.deepEqual(platforms("workflow_dispatch", "", { platform: "all" }), all);
  assert.deepEqual(
    platforms("workflow_dispatch", "", { platform: "macos", macos_runner: "macos-15-intel" }),
    ["macos-15-intel"],
  );
  assert.deepEqual(platforms("push", "", {}, "refs/heads/topic"), []);
});

test("drafting a release requires all three systems on the tagged commit", () => {
  const { verify, release } = workflow("release").jobs;
  assert.deepEqual(release.needs, ["build", "verify"]);
  assert.equal(verify.uses, "./.github/workflows/ci.yml");
  assert.equal(verify.with.source_ref, "${{ github.sha }}");
  assert.equal(verify.with.platform, "all");
  assert.deepEqual(platforms("push", "", verify.with, "refs/tags/v1.0.0"), [
    "ubuntu-latest",
    "macos-latest",
    "windows-latest",
  ]);
});

test("ordinary CI launches the packaged editor before provisioning integration fixtures", () => {
  const { steps } = ci.jobs.test;
  const build = steps.findIndex((step) => step.run?.startsWith("npm run build"));
  const launch = steps.findIndex((step) => step.run?.includes("script/smoke-built-app.js"));
  const fixtures = steps.findIndex((step) => step.run?.includes("script/install-spec-packages.js"));
  assert.ok(build >= 0 && build < launch && launch < fixtures);
  const smoke = steps[launch];
  assert.equal(smoke.shell, "bash");
  assert.equal(smoke.if, "${{ !startsWith(github.ref, 'refs/tags/') }}");
  assert.match(smoke.run, /npm run dist -- --target=dir\s+node script\/check-built-app\.js dist/);
  assert.match(smoke.run, /xvfb-run --auto-servernum node script\/smoke-built-app\.js dist/);
  assert.match(smoke.run, /else\s+node script\/smoke-built-app\.js dist/);
  const release = workflow("release").jobs.build.steps;
  assert.ok(release.some((step) => step.run?.includes("script/smoke-built-app.js")));
});
