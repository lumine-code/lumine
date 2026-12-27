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
  "buffer/history/history-provider": "default-history-provider",
  "editor/input/input-queue": "text-editor-input-queue",
  "editor/operations/prepared-indent": "text-editor-prepared-indent",
  "syntax/tree-sitter/highlighting/presentation": "tree-sitter-presentation",
};

function isFlat(root) {
  if (!layouts.has(root))
    layouts.set(root, fs.existsSync(path.resolve(root, "src/text-buffer.js")));
  return layouts.get(root);
}

function sourceName(root, name) {
  const moduleName = name.replace(/\.js$/, "");
  if (!isFlat(root)) {
    if (
      moduleName === "buffer/history/history-provider" &&
      !fs.existsSync(path.resolve(root, "src/buffer/history")) &&
      fs.existsSync(path.resolve(root, "src/buffer/history-provider.js"))
    )
      return name.replace("buffer/history/", "buffer/");
    // The first grouped sources predate the editor's input directory.
    if (
      moduleName === "editor/input/input-queue" &&
      !fs.existsSync(path.resolve(root, "src/editor/input")) &&
      fs.existsSync(path.resolve(root, "src/editor/input-queue.js"))
    )
      return name.replace("editor/input/", "editor/");
    return name;
  }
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

// Fingerprint the measured subsystems, including extracted implementations.
// Historical flat revisions have no domain directories, so hash all their JS.
function coreModules(root, domains) {
  const directory = path.resolve(root, "src");
  const flat = isFlat(root);
  return fs
    .readdirSync(directory, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith(".js"))
    .map((entry) =>
      path.relative(directory, path.join(entry.parentPath, entry.name)).split(path.sep).join("/"),
    )
    .filter((name) => flat || domains.includes(name.split("/")[0]))
    .sort();
}

module.exports = { coreSource, sourceName, coreModules };
