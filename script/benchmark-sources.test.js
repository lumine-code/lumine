"use strict";
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const { coreModules, coreSource } = require("../benchmark/helpers/core-source");
const { currentFile, fuzzySource, snapshotLayout } = require("../benchmark/helpers/fuzzy-sources");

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

test("history benchmarks recognize flat and both grouped provider layouts", (t) => {
  const name = "buffer/history/history-provider.js";
  for (const file of ["default-history-provider.js", "buffer/history-provider.js", name]) {
    const root = checkout(t, [file, ...(file.includes("/") ? [] : ["text-buffer.js"])]);
    assert.equal(coreSource(root, name), path.join(root, "src", file));
  }
});

test("fuzzy benchmarks preserve frozen paths and resolve the current list modules", (t) => {
  for (const prefix of ["", "ui/lists/", "ui/lists/select-list/"]) {
    const root = checkout(t, [prefix + "select-list.js"]);
    const layout = snapshotLayout(root);
    assert.equal(
      layout.resolve("lumine/" + fuzzySource("select-list-model")),
      "lumine/src/" + prefix + "select-list-model.js",
    );
    assert.equal(
      layout.resolve("lumine/" + fuzzySource("fuzzy-matcher")),
      "lumine/src/" + (prefix ? "tools/" : "") + "fuzzy-matcher.js",
    );
  }
  for (const name of [
    "select-list",
    "select-list-helpers",
    "select-list-model",
    "list-item-view",
    "select-list-candidate-corpus",
    "select-list-recents",
  ]) {
    assert.ok(fs.existsSync(currentFile(name)), name);
  }
});
