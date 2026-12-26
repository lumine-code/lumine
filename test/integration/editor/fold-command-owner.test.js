const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const { Range } = require("../../../src/buffer/text-buffer");

describe("Fold command scroll ownership", () => {
  let editor, mode, release, epoch;
  beforeEach(async (t) => {
    editor = await lumine.workspace.open();
    editor.setText("function work() {\n  value();\n}\n");
    mode = editor.getBuffer().getLanguageMode();
    epoch = 1;
    mode.getSyntaxRequestEpoch = () => epoch;
    mode.getFoldableRangeContainingPoint = () =>
      new Promise((resolve) => {
        release = resolve;
      });
    t.mock.method(editor, "scrollToCursorPosition", () => {});
  });
  afterEach(() => {
    release?.([]);
    editor.destroy();
  });
  for (const change of ["grammar", "epoch", "none"])
    it(`scrolls only for its still-current syntax (${change})`, async () => {
      const pending = lumine.commands.dispatch(editor.getElement(), "editor:fold-current-row");
      if (change === "grammar") editor.getBuffer().setLanguageMode(null);
      if (change === "epoch") epoch++;
      release(new Range([0, 16], [2, 0]));
      await pending;
      assert.equal(editor.scrollToCursorPosition.mock.callCount(), change === "none" ? 1 : 0);
    });
});
