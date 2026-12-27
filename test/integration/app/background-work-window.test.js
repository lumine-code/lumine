const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const mockResults = require("../../../spec/helpers/mock-results");
const TextEditor = require("../../../src/editor/text-editor");
const TreeSitterLanguageMode = require("../../../src/syntax/tree-sitter/language-mode");
const Tooltip = require("../../../src/ui/tooltip");

describe("shared background work across presentation windows", () => {
  it("does not park model layout on the main window's idle queue", (t) => {
    const idle = t.mock.method(window, "requestIdleCallback", () => 999);
    const editor = new TextEditor();
    try {
      assert.equal(idle.mock.callCount(), 0);
    } finally {
      editor.destroy();
    }
  });

  it("uses a visible auxiliary frame and idle queue for deferred query work", (t) => {
    let frame, idle;
    const auxiliary = {
      closed: false,
      document: { visibilityState: "visible" },
      requestAnimationFrame: t.mock.fn((callback) => {
        frame = callback;
        return 31;
      }),
      cancelAnimationFrame: t.mock.fn(),
      requestIdleCallback: t.mock.fn((callback) => {
        idle = callback;
        return 32;
      }),
      cancelIdleCallback: t.mock.fn(),
    };
    const focused = t.mock.method(
      lumine.workspace,
      "getFocusedWindow",
      mockResults.returns({
        getDOMWindow: () => auxiliary,
      }),
    );
    const mainFrame = t.mock.method(window, "requestAnimationFrame", () => 99);
    const callback = t.mock.fn();
    let cancel;
    try {
      cancel = TreeSitterLanguageMode.prototype.scheduleAfterHighlightPaint.call(
        { destroyed: false, grammarRegistry: lumine.grammars },
        callback,
      );
      assert.equal(mainFrame.mock.callCount(), 0);
      assert.notEqual(auxiliary.requestAnimationFrame.mock.callCount(), 0);
      frame();
      idle();
      assert.equal(callback.mock.callCount(), 1);
    } finally {
      cancel?.();
      // Shared DOM observers may also queue work while this test substitutes
      // presentation clocks. Retire those clocks before the environment resets.
      focused.mock.restore();
      mainFrame.mock.restore();
      lumine.views.setAnimationFrameWindow(null);
    }
  });

  it("retires a queued tooltip layout before destroying its observer", async (t) => {
    const tooltip = new Tooltip(document.createElement("span"), { title: "Clock" }, lumine.views);
    const layout = t.mock.method(tooltip, "recalculatePosition", () => {});
    tooltip.handleMutations();
    tooltip.destroy();
    await lumine.views.getNextUpdatePromise();
    assert.equal(layout.mock.callCount(), 0);
  });
});
