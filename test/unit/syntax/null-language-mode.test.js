const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const NullLanguageMode = require("../../../src/syntax/null-language-mode");
const TextBuffer = require("../../../src/buffer/text-buffer");

describe("NullLanguageMode", () => {
  it("tests blank rows from source metadata without materializing Unicode whitespace", (t) => {
    const buffer = new TextBuffer({ text: " \t\u2003".repeat(10000) + "\r\n\u00a0x\n" });
    t.mock.method(buffer, "lineForRow", () => {
      throw new Error("full row read");
    });
    assert.equal(buffer.isRowBlank(0), true);
    assert.equal(buffer.isRowBlank(1), false);
    assert.equal(buffer.isRowBlank(2), true);
    assert.equal(buffer.isRowBlank(-1), false);
    assert.equal(buffer.isRowBlank(3), false);
    buffer.destroy();
  });
  it("checks indentation folds on huge rows without materializing their text", (t) => {
    const buffer = new TextBuffer({ text: "header" + "x".repeat(1000000) + "\n  child\nnext" });
    const mode = buffer.getLanguageMode();
    t.mock.method(buffer, "lineForRow", () => {
      throw new Error("full row read");
    });
    assert.equal(mode.isFoldableAtRowForRendering(0), true);
    assert.equal(mode.getFoldRangeForRow(0, 2).end.row, 1);
    assert.equal(mode.suggestedIndentForBufferRow(2, 2), 1);
    buffer.destroy();
  });

  it("bounds incidental gutter work on huge whitespace-only prefixes", () => {
    const buffer = new TextBuffer({ text: " ".repeat(1000000) + "header\n  child" });
    const mode = buffer.getLanguageMode();
    assert.equal(mode.isFoldableAtRowForRendering(0), false);
    assert.equal(mode.indentationForRow(0, 2, 8192).complete, false);
    buffer.destroy();
  });
  describe(".getFoldRangeForRow(row, tabLength)", () => {
    it("returns only an indentation fold that starts on the requested row", () => {
      const buffer = new TextBuffer({ text: "outer\n\tchild\n  grandchild\nnext\n" });
      const languageMode = new NullLanguageMode({ buffer });

      const outer = languageMode.getFoldRangeForRow(0, 2);
      assert.deepEqual([outer.start.row, outer.end.row], [0, 2]);
      assert.equal(languageMode.getFoldRangeForRow(1, 2), null);
      assert.equal(languageMode.getFoldRangeForRow(3, 2), null);

      languageMode.destroy();
      buffer.destroy();
    });
  });
});
