const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const { spawnOptions } = require("../../../src/app/cli/package-cli");

describe("package-cli spawnOptions", function () {
  it("spawns .cmd/.bat through a shell on Windows so npm.cmd does not throw EINVAL", function () {
    assert.deepEqual(spawnOptions("npm.cmd", { cwd: "/pkg" }, "win32"), {
      cwd: "/pkg",
      shell: true,
    });
    assert.deepEqual(spawnOptions("build.BAT", {}, "win32"), { shell: true });
  });

  it("leaves plain executables (git) direct so their URL/ref args are not shell interpreted", function () {
    assert.deepEqual(spawnOptions("git", { cwd: "/pkg" }, "win32"), { cwd: "/pkg" });
  });

  it("never uses a shell off Windows", function () {
    assert.deepEqual(spawnOptions("npm.cmd", { cwd: "/pkg" }, "linux"), { cwd: "/pkg" });
    assert.deepEqual(spawnOptions("npm", {}, "darwin"), {});
  });
});
