"use strict";

const fs = require("node:fs");
const path = require("node:path");

// Refuse incomplete package payloads before starting a renderer.
module.exports = function integrationTestPath(directory) {
  const suite = path.join(directory, "test", "integration");
  if (
    !fs.existsSync(suite) ||
    !fs
      .globSync("**/*.test.{js,jsx}", { cwd: suite })
      .some((file) => fs.statSync(path.join(suite, file)).isFile())
  )
    throw new Error("Missing editor integration tests in " + directory);
  return suite;
};
