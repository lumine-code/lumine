const { describe, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
describe("Repository freshness in editor windows", () => {
  afterEach(async () => {
    await lumine.workspace.discardEditorWindows();
  });

  it("refreshes shared repository snapshots when an auxiliary window receives focus", async (t) => {
    const extra = await lumine.workspace.openEditorWindow({ show: false });
    const refresh = t.mock.method(lumine.repositories, "handleWindowFocus", () => {});
    const window = extra.getDOMWindow();
    window.dispatchEvent(new window.Event("focus"));
    assert.notEqual(refresh.mock.callCount(), 0);
  });
});
