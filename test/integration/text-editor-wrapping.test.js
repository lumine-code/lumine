const { describe, it, beforeEach } = require("node:test");
const assert = require("node:assert/strict");
const { isEqual } = require("@lumine-code/underscore-plus");
const { LARGE_DOCUMENT_ROWS } = require("../../src/editor/document-cost-policy");
const { openSampleEditor } = require("../helpers/text-editor");

describe("TextEditor", () => {
  let editor;
  beforeEach(async () => {
    editor = await openSampleEditor();
  });

  describe("invisibles", () => {
    beforeEach(() => {
      editor.update({ showInvisibles: true });
    });

    it("substitutes invisible characters according to the given rules", () => {
      const previousLineText = editor.lineTextForScreenRow(0);
      editor.update({ invisibles: { eol: "?" } });
      assert.notEqual(editor.lineTextForScreenRow(0), previousLineText);
      assert.equal(editor.lineTextForScreenRow(0).endsWith("?"), true);
      assert.ok(isEqual(editor.getInvisibles(), { eol: "?" }));
    });

    it("does not use invisibles if showInvisibles is set to false", () => {
      editor.update({ invisibles: { eol: "?" } });
      assert.equal(editor.lineTextForScreenRow(0).endsWith("?"), true);

      editor.update({ showInvisibles: false });
      assert.equal(editor.lineTextForScreenRow(0).endsWith("?"), false);
    });
  });

  describe("soft-wrap column limits", () => {
    it("wraps at the viewport width up to the maximum unless the editor is mini", () => {
      editor.update({
        editorWidthInChars: 30,
        softWrapped: true,
        softWrapMaxColumn: 20,
      });

      assert.equal(editor.lineTextForScreenRow(0), "var quicksort = ");

      editor.update({ editorWidthInChars: 10 });
      assert.equal(editor.lineTextForScreenRow(0), "var ");

      editor.update({ mini: true });
      assert.equal(editor.lineTextForScreenRow(0), "var quicksort = function () {");
    });

    it("keeps the minimum in a narrow editor and treats zero limits as unrestricted", () => {
      editor.update({
        editorWidthInChars: 10,
        softWrapped: true,
        softWrapMinColumn: 20,
      });
      assert.equal(editor.getSoftWrapColumn(), 20);
      assert.equal(editor.lineTextForScreenRow(0), "var quicksort = ");

      editor.update({ softWrapMinColumn: 0, softWrapMaxColumn: 0 });
      assert.equal(editor.getSoftWrapColumn(), 10);
      editor.update({ editorWidthInChars: 120 });
      assert.equal(editor.getSoftWrapColumn(), 120);
    });

    it("keeps a fixed width when both limits match and lets the maximum win conflicts", () => {
      editor.update({
        editorWidthInChars: 10,
        softWrapped: true,
        softWrapMinColumn: 80,
        softWrapMaxColumn: 80,
      });
      assert.equal(editor.getSoftWrapColumn(), 80);
      editor.update({ editorWidthInChars: 120 });
      assert.equal(editor.getSoftWrapColumn(), 80);

      editor.update({ softWrapMinColumn: 100, softWrapMaxColumn: 40 });
      assert.equal(editor.getSoftWrapColumn(), 40);
      editor.setSoftWrapped(false);
      assert.equal(editor.getSoftWrapColumn(), editor.unwrappedLineLengthLimit);
    });

    it("keeps formatting preferences independent and copies the column limits", () => {
      editor.update({
        editorWidthInChars: 120,
        softWrapped: true,
        softWrapMinColumn: 20,
        softWrapMaxColumn: 80,
      });
      editor.update({ preferredLineLength: 40 });
      assert.equal(editor.getSoftWrapColumn(), 80);
      assert.equal(editor.getPreferredLineLength(), 40);

      const copy = editor.copy();
      assert.equal(copy.getSoftWrapMinColumn(), 20);
      assert.equal(copy.getSoftWrapMaxColumn(), 80);
      assert.equal(copy.getSoftWrapColumn(), 80);
      copy.destroy();
    });

    it("publishes preferred length changes without changing soft wrap or document text", (t) => {
      editor.update({
        preferredLineLength: 80,
        editorWidthInChars: 120,
        softWrapped: true,
        softWrapMaxColumn: 100,
      });
      const text = editor.getText();
      const columns = [];
      const softWrapChanged = t.mock.fn();
      const wrapSubscription = editor.onDidChangeSoftWrapColumn(softWrapChanged);
      const subscription = editor.onDidChangePreferredLineLength((column) => {
        assert.equal(editor.getPreferredLineLength(), column);
        columns.push(column);
      });

      editor.update({ preferredLineLength: 60 });
      editor.update({ preferredLineLength: 60 });
      editor.update({ preferredLineLength: 90 });
      assert.ok(isEqual(columns, [60, 90]));
      assert.equal(editor.getSoftWrapColumn(), 100);
      assert.equal(softWrapChanged.mock.callCount(), 0);
      assert.equal(editor.getText(), text);

      subscription.dispose();
      editor.update({ preferredLineLength: 70 });
      assert.ok(isEqual(columns, [60, 90]));
      wrapSubscription.dispose();
    });

    it("publishes effective column changes after the display layer updates", () => {
      editor.update({
        editorWidthInChars: 120,
        softWrapped: true,
        softWrapMinColumn: 20,
        softWrapMaxColumn: 80,
      });
      const columns = [];
      const subscription = editor.onDidChangeSoftWrapColumn((column) => {
        assert.equal(editor.displayLayer.softWrapColumn, column);
        columns.push(column);
      });

      editor.update({ editorWidthInChars: 100, preferredLineLength: 40 });
      editor.update({ softWrapMaxColumn: 70 });
      editor.update({ editorWidthInChars: 10 });
      editor.update({ editorWidthInChars: 15 });
      editor.setSoftWrapped(false);
      editor.update({ softWrapMinColumn: 30 });
      editor.setSoftWrapped(true);
      assert.ok(isEqual(columns, [70, 20, editor.unwrappedLineLengthLimit, 30]));
      subscription.dispose();
    });

    it("publishes large-document projection changes after the buffer commits", () => {
      editor.update({ editorWidthInChars: 80, softWrapped: true });
      const columns = [];
      const subscription = editor.onDidChangeSoftWrapColumn((column) => {
        assert.equal(editor.getSoftWrapColumn(), column);
        assert.equal(editor.displayLayer.softWrapColumn, column);
        columns.push(column);
      });

      editor.setText("x\n".repeat(LARGE_DOCUMENT_ROWS - 1));
      editor.setText("small");
      assert.ok(isEqual(columns, [Infinity, 80]));
      subscription.dispose();
    });

    it("lets auto-width content determine its width instead of wrapping to the viewport", () => {
      const fullLine = editor.lineTextForBufferRow(0);
      editor.update({
        editorWidthInChars: 10,
        softWrapped: true,
        softWrapMaxColumn: 20,
      });
      assert.notEqual(editor.lineTextForScreenRow(0), fullLine);

      editor.update({ autoWidth: true });
      assert.equal(editor.displayLayer.softWrapColumn, editor.unwrappedLineLengthLimit);
      assert.equal(editor.lineTextForScreenRow(0), fullLine);

      editor.update({ autoWidth: false });
      assert.equal(editor.displayLayer.softWrapColumn, 10);
      assert.notEqual(editor.lineTextForScreenRow(0), fullLine);
    });
  });

  describe("softWrapHangingIndentLength", () => {
    it("controls how much extra indentation is applied to soft-wrapped lines", () => {
      editor.setText("123456789");
      editor.update({
        editorWidthInChars: 8,
        softWrapped: true,
        softWrapHangingIndentLength: 2,
      });
      assert.deepEqual(editor.lineTextForScreenRow(1), "  9");

      editor.update({ softWrapHangingIndentLength: 4 });
      assert.deepEqual(editor.lineTextForScreenRow(1), "    9");
    });
  });

  describe("::getElement", () => {
    it("returns an element", () => {
      return assert.equal(editor.getElement() instanceof HTMLElement, true);
    });
  });

  describe("unwrappedLineLengthLimit", () => {
    it("sets the maximum line length in the editor before soft wrapping is forced", () => {
      editor.setSoftWrapped(false);
      assert.equal(editor.getSoftWrapColumn(), 500);
      editor.update({
        unwrappedLineLengthLimit: 1500,
      });
      assert.equal(editor.getSoftWrapColumn(), 1500);
    });
  });
});
