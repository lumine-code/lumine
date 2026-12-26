const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const { normalizeTreeSitterTextData } = require("../../../spec/helpers/normalize-comments");

describe("Tree-sitter fixture assertions", () => {
  let editor;
  beforeEach(async () => {
    await lumine.packages.activatePackage("language-python");
    editor = await lumine.workspace.open();
    editor.setText(
      [
        'text = "# <- not an assertion"',
        "value = 42",
        "# <- variable.other.assignment.python",
        "#       ^ constant.numeric.integer.python",
      ].join("\n"),
    );
    lumine.grammars.assignLanguageMode(editor.getBuffer(), "source.python");
    await editor.whenGrammarSettled();
  });
  afterEach(() => {
    return editor?.destroy();
  });

  it("reads buffer syntax without depending on rendered tokens", (t) => {
    t.mock.method(editor, "tokensForScreenRow", () => {
      throw new Error("Presentation is not ready");
    });
    assert.deepEqual(normalizeTreeSitterTextData(editor, /#/), [
      {
        expected: "variable.other.assignment.python",
        editorPosition: { row: 1, column: 0 },
        testPosition: { row: 2, column: 0 },
      },
      {
        expected: "constant.numeric.integer.python",
        editorPosition: { row: 1, column: 8 },
        testPosition: { row: 3, column: 0 },
      },
    ]);
    assert.equal(editor.tokensForScreenRow.mock.callCount(), 0);
  });
});
