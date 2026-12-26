"use strict";

const path = require("node:path");

// Keep snapshot keys stable while resolving the current implementation.
function fuzzySource(name) {
  if (name.startsWith("fuzzy-")) return "src/tools/" + name + ".js";
  if (name.startsWith("select-list")) return "src/ui/lists/" + name + ".js";
  return "src/ui/dialogs/" + name + ".js";
}

function currentFile(name) {
  return path.resolve(__dirname, "../..", fuzzySource(name));
}

// Historical snapshots imported their unfrozen dialog helpers as siblings.
function referenceDependency(request) {
  if (/^\.\/(?:select-list|dialog-|input-dialog|modal-dialog-|fuzzy-)/.test(request))
    return currentFile(request.slice(2).replace(/\.js$/, ""));
  return request;
}

module.exports = { fuzzySource, currentFile, referenceDependency };
