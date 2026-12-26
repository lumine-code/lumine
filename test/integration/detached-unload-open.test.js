const { describe, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
describe("Window creation during orderly unload", () => {
  afterEach(async () => {
    lumine.workspace.windowLifecycleChanging = false;
    await lumine.workspace.discardEditorWindows();
  });

  it("rejects new presentations after the unload drain has begun", async () => {
    await lumine.workspace.whenWindowOperationsIdle();
    await assert.rejects(lumine.workspace.openEditorWindow({ show: false }), {
      message: "The workspace windows are preparing to unload.",
    });
  });

  it("allows an already scheduled detach to finish while rejecting unrelated opens", async () => {
    const workspace = lumine.workspace;
    await workspace.open();
    const detached = workspace.detachPane(workspace.getActivePane());
    const drained = workspace.whenWindowOperationsIdle();
    const extra = await detached;
    await drained;
    assert.equal(extra.getEditorContainer().getPaneItems().length, 1);
    await assert.rejects(workspace.openEditorWindow({ show: false }), {
      message: "The workspace windows are preparing to unload.",
    });
  });
});
