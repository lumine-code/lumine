const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");
const BufferedNodeProcess = require("../../../src/platform/process/buffered-node-process");

describe("BufferedNodeProcess", function () {
  it("executes the script in a new process", async function () {
    let output = "";
    const stdout = (lines) => (output += lines);
    let error = "";
    const stderr = (lines) => (error += lines);
    const args = ["hi"];
    const command = path.join(__dirname, "../../../spec", "fixtures", "script.js");

    await new Promise((resolve) => {
      new BufferedNodeProcess({ command, args, stdout, stderr, exit: resolve });
    });

    assert.equal(output, "hi");
    assert.equal(error, "");
    assert.deepEqual(args, ["hi"]);
  });

  it("suppresses deprecations in the new process", async function (t) {
    t.mock.fn();
    let output = "";
    const stdout = (lines) => (output += lines);
    let error = "";
    const stderr = (lines) => (error += lines);
    const command = path.join(
      __dirname,
      "../../../spec",
      "fixtures",
      "script-with-deprecations.js",
    );

    await new Promise((resolve) => {
      new BufferedNodeProcess({ command, stdout, stderr, exit: resolve });
    });

    assert.equal(output, "hi");
    assert.equal(error, "");
  });
});
