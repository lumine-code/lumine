"use strict";
const fs = require("node:fs");
const path = require("node:path");

// Frozen baselines can contain the original single-file runtime.
module.exports = function scrollbarSources(directory) {
  const parts = fs
    .globSync("overlay/*.js", { cwd: directory })
    .map((name) => name.split(path.sep).join("/").slice(0, -3))
    .sort();
  return ["overlay-scrollbar", ...parts];
};
