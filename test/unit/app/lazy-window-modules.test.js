"use strict";

const assert = require("node:assert/strict");
const { test } = require("node:test");

test("the grammar registry, modal factory and tool catalogue leave optional implementations unloaded", () => {
  require("../../../src/syntax/grammar-registry");
  require("../../../src/ui/dialogs/modal-dialog-factory");
  const tools = require("../../../src/tools/tools");
  for (const id of [
    "../../../src/syntax/tree-sitter/language-mode",
    "../../../src/ui/dialogs/input-dialog",
    "../../../src/ui/dialogs/input-dialog-host",
    "../../../src/ui/lists/select-list/select-list",
    "../../../src/ui/lists/select-list/select-list-host",
    "../../../src/tools/markdown",
    "markdown-it",
  ]) {
    assert.equal(require.cache[require.resolve(id)], undefined, id);
  }
  assert.equal(tools.markdown, require("../../../src/tools/markdown"));
  assert.equal(tools.markdown, tools.markdown);
});
