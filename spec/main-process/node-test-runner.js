"use strict";

const fs = require("@lumine-code/fs-plus");
const runInElectron = require("../runners/node-test-runner");

module.exports = async function runMainTests(paths) {
  const files = paths.flatMap((file) =>
    fs.isDirectorySync(file)
      ? fs.listTreeSync(file).filter((entry) => entry.endsWith(".test.js"))
      : [file],
  );
  // A native window can trigger shutdown before the test stream finishes.
  const prematureExit = () => process.exit(4);
  process.once("exit", prematureExit);
  const { counts, success } = await runInElectron([...new Set(files)]);
  console.log("Main process tests", counts);
  await Promise.all(
    [process.stdout, process.stderr].map(
      (stream) => new Promise((resolve) => stream.write("", resolve)),
    ),
  );
  process.removeListener("exit", prematureExit);
  process.exit(success ? 0 : 1);
};
