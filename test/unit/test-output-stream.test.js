const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const childProcess = require("child_process");

describe("test output streams", () => {
  it("can be inherited by child processes", async () => {
    const command = process.platform === "win32" ? process.env.ComSpec : "/bin/sh";
    const args = process.platform === "win32" ? ["/d", "/s", "/c", "exit 0"] : ["-c", "exit 0"];

    const exitCode = await new Promise((resolve, reject) => {
      const child = childProcess.spawn(command, args, {
        stdio: ["ignore", process.stdout, process.stderr],
      });
      child.on("error", reject);
      child.on("close", resolve);
    });

    assert.equal(process.stdout.fd, 1);
    assert.equal(process.stderr.fd, 2);
    assert.equal(exitCode, 0);
  });
});
