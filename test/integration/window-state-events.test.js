const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const { isDeepStrictEqual } = require("node:util");
describe("snapshot scheduling in editor windows", () => {
  beforeEach(() => {
    globalThis.attachToDOM(lumine.workspace.getElement());
  });
  afterEach(async () => {
    await lumine.workspace.discardEditorWindows();
  });
  it("schedules a snapshot from auxiliary input independently of the opener's idle queue", async (t) => {
    const interval = lumine.saveStateDebounceInterval;
    lumine.saveStateDebounceInterval = 10;
    try {
      const extra = await lumine.workspace.openEditorWindow({ show: true });
      const save = t.mock.method(lumine, "saveState", async () => undefined);
      const idle = t.mock.method(window, "requestIdleCallback", () => {});
      const nativeWindow = extra.getDocument().defaultView;
      extra
        .getElement()
        .dispatchEvent(new nativeWindow.KeyboardEvent("keydown", { bubbles: true, key: "a" }));
      await conditionPromise(() => save.mock.callCount() > 0);
      assert.ok(
        save.mock.calls.some((call) => isDeepStrictEqual(call.arguments, [{ isUnloading: false }])),
      );
      assert.equal(idle.mock.callCount(), 0);
    } finally {
      lumine.saveStateDebounceInterval = interval;
    }
  });
});
