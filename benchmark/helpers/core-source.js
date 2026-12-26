"use strict";

const fs = require("node:fs");
const path = require("node:path");

// Benchmarks can compare the current checkout with a frozen pre-move
// revision. Select the layout once per source tree, never per file. A
// missing file must stay missing in the revision being measured.
const layouts = new Map();
const renamed = {
  "text/unicode": "text-utils",
  "buffer/text-changes": "helpers",
  "buffer/history-provider": "default-history-provider",
  "editor/input-queue": "text-editor-input-queue",
  "editor/operations/prepared-indent": "text-editor-prepared-indent",
  "syntax/tree-sitter/highlighting/presentation": "tree-sitter-presentation",
};

function sourceName(root, name) {
  if (!layouts.has(root))
    layouts.set(root, fs.existsSync(path.resolve(root, "src/text-buffer.js")));
  if (!layouts.get(root)) return name;
  const moduleName = name.replace(/\.js$/, "");
  const old =
    renamed[moduleName] ??
    (moduleName.startsWith("syntax/tree-sitter/") || moduleName.startsWith("syntax/worker/")
      ? moduleName.replace(/^syntax\/tree-sitter\//, "tree-sitter/").replaceAll("/", "-")
      : path.posix.basename(moduleName));
  return name.endsWith(".js") ? old + ".js" : old;
}

function coreSource(root, name) {
  return path.resolve(root, "src", sourceName(root, name));
}

module.exports = { coreSource, sourceName };
