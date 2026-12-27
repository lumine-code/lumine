"use strict";

const Module = require("node:module");
const path = require("node:path");
const root = require("../../platform/resource-root");
const { dependencies } = require("../../../package.json");
const source = path.join(root, "src") + path.sep;
const modules = path.sep + "node_modules" + path.sep;

// The editor is one CommonJS package, split across many source directories.
// Resolve its direct dependencies once from its own manifest. A package, a
// library's transitive imports and explicit lookup paths keep Node resolution.
function loadCore(load) {
  const resolved = new Map();
  const resolveFilename = Module._resolveFilename;
  const fromRoot = Module.createRequire(path.join(root, "package.json"));
  Module._resolveFilename = function (request, parent, isMain, options) {
    if (
      !options &&
      !isMain &&
      Object.hasOwn(dependencies, request) &&
      parent?.filename?.startsWith(source) &&
      !parent.filename.includes(modules, source.length - 1)
    ) {
      if (!resolved.has(request)) resolved.set(request, fromRoot.resolve(request));
      return resolved.get(request);
    }
    return resolveFilename.apply(this, arguments);
  };
  try {
    return load();
  } finally {
    Module._resolveFilename = resolveFilename;
  }
}

// Only the built-in editor entry is native CommonJS. A URL handler or test
// entry can itself need the public API, JSX or generation-aware resolution.
module.exports = function loadWindowEntry(settings, load, installPackageLoader) {
  if (
    !settings.isSpec &&
    settings.windowInitializationScript === require.resolve("./initialize-window")
  ) {
    const initialize = loadCore(load);
    installPackageLoader();
    return initialize;
  }
  installPackageLoader();
  return load();
};
