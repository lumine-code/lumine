const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const { Point } = require("../../../../src/buffer/text-buffer");
const InlineMode = require("../../../../src/syntax/tree-sitter/language-mode");

describe("Tree-sitter scope ordering across seeks", () => {
  let editor;

  beforeEach(async () => {
    await lumine.packages.activatePackage("language-html");
    await lumine.packages.activatePackage("language-php");
    editor = await lumine.workspace.open();
  });

  afterEach(() => editor?.destroy());

  async function setUp(text) {
    editor.setText(text);
    editor.getBuffer().setLanguageMode(
      new InlineMode({
        buffer: editor.getBuffer(),
        grammar: lumine.grammars.grammarForScopeName("text.html.php"),
        grammars: lumine.grammars,
        config: lumine.config,
      }),
    );
    await editor.whenGrammarSettled();
    return editor.getBuffer().getLanguageMode();
  }

  function scopesAt(mode, start, target) {
    const iterator = mode.buildHighlightIterator();
    const scopes = iterator.seek(start, editor.getLastBufferRow());
    while (iterator.getPosition().compare(target) <= 0) {
      for (const id of iterator.getCloseScopeIds()) {
        const index = scopes.lastIndexOf(id);
        if (index !== -1) scopes.splice(index, 1);
      }
      scopes.push(...iterator.getOpenScopeIds());
      iterator.moveToSuccessor();
    }
    return scopes.map((id) => mode.scopeNameForScopeId(id));
  }

  it("keeps multiple injection base scopes in streaming order when seeking inside the range", async () => {
    const mode = await setUp("<?php\n\necho 'text';\n?>\n<div>done</div>");
    const target = new Point(2, 7);
    const streamed = scopesAt(mode, Point.ZERO, target);
    assert.deepEqual(streamed, [
      "text.html.php",
      "meta.embedded.block.php",
      "source.php",
      "string.quoted.single.php",
    ]);
    assert.deepEqual(scopesAt(mode, new Point(2, 0), target), streamed);
    assert.deepEqual(scopesAt(mode, target, target), streamed);
  });

  it("keeps the same order after editing and does not retain injection scopes beyond their range", async () => {
    const mode = await setUp("<?php\n\necho 'text';\n?>\n<div>done</div>");
    editor.setCursorBufferPosition([2, 7]);
    editor.insertText("x", { autoIndent: false });
    await editor.whenGrammarSettled();
    const target = new Point(2, 8);
    const streamed = scopesAt(mode, Point.ZERO, target);
    assert.deepEqual(scopesAt(mode, new Point(2, 0), target), streamed);
    assert.deepEqual(scopesAt(mode, target, target), streamed);
    const html = new Point(4, 6);
    assert.deepEqual(scopesAt(mode, html, html), scopesAt(mode, Point.ZERO, html));
    assert.ok(!scopesAt(mode, Point.ZERO, html).includes("source.php"));
    assert.ok(!scopesAt(mode, Point.ZERO, html).includes("meta.embedded.block.php"));
  });
});
