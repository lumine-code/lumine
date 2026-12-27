"use strict";
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const { coreModules, coreSource } = require("../benchmark/helpers/core-source");

function checkout(t, names) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "lumine-benchmark-source-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  for (const name of names) {
    const file = path.join(root, "src", name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, "");
  }
  return root;
}

test("source fingerprints cover newly extracted modules in the measured domains", (t) => {
  const root = checkout(t, [
    "editor/text-editor.js",
    "editor/view/rendering/line-tiles.js",
    "editor/view/notes.md",
    "syntax/tree-sitter/language-layer.js",
    "workspace/workspace.js",
  ]);
  assert.deepEqual(coreModules(root, ["editor", "syntax"]), [
    "editor/text-editor.js",
    "editor/view/rendering/line-tiles.js",
    "syntax/tree-sitter/language-layer.js",
  ]);
  assert.equal(
    coreSource(root, "editor/text-editor.js"),
    path.join(root, "src/editor/text-editor.js"),
  );
});

test("a flat baseline keeps its own source names when compared with a grouped checkout", (t) => {
  const root = checkout(t, ["text-buffer.js", "text-editor.js", "tree-sitter-parser.js"]);
  assert.deepEqual(coreModules(root, ["editor"]), [
    "text-buffer.js",
    "text-editor.js",
    "tree-sitter-parser.js",
  ]);
  assert.equal(
    coreSource(root, "syntax/tree-sitter/parser.js"),
    path.join(root, "src/tree-sitter-parser.js"),
  );
  assert.equal(
    coreSource(root, "editor/input/input-queue.js"),
    path.join(root, "src/text-editor-input-queue.js"),
  );
});

test("input benchmarks select the measured checkout's editor layout", (t) => {
  const name = "editor/input/input-queue.js";
  for (const file of ["editor/input-queue.js", name]) {
    const root = checkout(t, [file]);
    assert.equal(coreSource(root, name), path.join(root, "src", file));
  }
});
