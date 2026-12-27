"use strict";

const path = require("node:path");
const fs = require("node:fs");

// Keep snapshot keys stable while resolving the current implementation.
function fuzzySource(name) {
  if (name.startsWith("fuzzy-")) return "src/tools/" + name + ".js";
  if (name === "select-list-candidate-corpus")
    return "src/ui/lists/select-list/candidate-corpus.js";
  if (name === "select-list-recents") return "src/ui/lists/select-list/recent-items.js";
  if (name.startsWith("select-list") || name === "list-item-view")
    return "src/ui/lists/select-list/" + name + ".js";
  return "src/ui/dialogs/" + name + ".js";
}

function currentFile(name) {
  return path.resolve(__dirname, "../..", fuzzySource(name));
}

// Choose a layout from the frozen source tree once. The historical paths
// must remain the keys used for verification against its manifest.
function snapshotLayout(core) {
  const flat = fs.existsSync(path.join(core, "src/select-list.js"));
  const grouped = !flat && fs.existsSync(path.join(core, "src/ui/lists/select-list.js"));
  return {
    legacy: flat || grouped,
    resolve(relative) {
      if (flat && relative.startsWith("lumine/src/"))
        return "lumine/src/" + path.posix.basename(relative);
      if (grouped && relative.startsWith("lumine/src/ui/lists/select-list/"))
        return "lumine/src/ui/lists/" + path.posix.basename(relative);
      return relative;
    },
  };
}

// Historical snapshots imported their unfrozen dialog helpers as siblings.
function referenceDependency(request) {
  if (/^\.\/(?:select-list|dialog-|input-dialog|modal-dialog-|fuzzy-)/.test(request))
    return currentFile(request.slice(2).replace(/\.js$/, ""));
  return request;
}

module.exports = { fuzzySource, currentFile, referenceDependency, snapshotLayout };
