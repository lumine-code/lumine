"use strict";

const fs = require("node:fs");
const path = require("node:path");
const resolveSpecPackagePaths = require("../spec/helpers/spec-package-paths");

// The frozen checkout can be anywhere. Resolve its own declarations against
// the same workspace as the candidate and provision a fresh profile for each
// renderer. The original source and the user's packages stay untouched.
module.exports = function createBenchmarkHome({ directory, source, workspace, extraNames = [] }) {
  const parent = path.join(directory, "homes");
  fs.mkdirSync(parent, { recursive: true });
  const home = fs.mkdtempSync(path.join(parent, "display-"));
  const { packages } = resolveSpecPackagePaths({
    testPaths: [path.join(source, "benchmark", "display-legacy.test.js")],
    userHome: home,
    resourcePath: source,
    peerDirectory: workspace,
    extraNames,
  });
  const dir = path.join(home, "packages");
  fs.mkdirSync(dir);
  for (const [name, folder] of packages)
    fs.symlinkSync(
      fs.realpathSync(folder),
      path.join(dir, name),
      process.platform === "win32" ? "junction" : "dir",
    );
  return home;
};
