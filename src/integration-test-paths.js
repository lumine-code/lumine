"use strict";

const fs = require("node:fs");
const path = require("node:path");

// Each suite needs a separate renderer so its hooks and clock cannot affect
// the other. A migrated package can still keep helpers and fixtures in spec.
module.exports = function integrationTestPaths(directory) {
  const integration = path.join(directory, "test", "integration");
  const spec = path.join(directory, "spec");
  const paths = [];
  if (fs.existsSync(integration)) paths.push(integration);
  if (
    fs.existsSync(spec) &&
    (!paths.length || fs.globSync("**/*-spec.{js,jsx}", { cwd: spec }).length)
  ) {
    paths.push(spec);
  }
  return paths;
};
