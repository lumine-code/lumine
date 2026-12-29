"use strict";

const assert = require("node:assert/strict");
const { test } = require("node:test");

test("the grammar registry, modal factory and tool catalogue leave optional implementations unloaded", () => {
  require("../../../src/syntax/grammar-registry");
  require("../../../src/ui/dialogs/modal-dialog-factory");
  const { createTools, resetTools } = require("../../../src/tools/tools");
  const tools = createTools();
  resetTools(tools);
  for (const id of [
    "../../../src/syntax/tree-sitter/language-mode",
    "../../../src/ui/dialogs/input-dialog",
    "../../../src/ui/dialogs/input-dialog-host",
    "../../../src/ui/lists/select-list/select-list",
    "../../../src/ui/lists/select-list/select-list-host",
    "../../../src/tools/markdown",
    "../../../src/tools/math",
    "../../../src/tools/math/runtime",
    "@mathjax/src/mjs/mathjax.js",
    "markdown-it",
  ]) {
    assert.equal(require.cache[require.resolve(id)], undefined, id);
  }
  assert.equal(tools.markdown, require("../../../src/tools/markdown"));
  assert.equal(tools.markdown, tools.markdown);
  const math = tools.math;
  assert.equal(math, tools.math);
  assert.notEqual(math, createTools().math);
  resetTools(tools);
  assert.notEqual(math, tools.math);
  assert.equal(require.cache[require.resolve("@mathjax/src/mjs/mathjax.js")], undefined);
});
