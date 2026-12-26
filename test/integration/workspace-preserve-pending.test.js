const { describe, beforeEach, it } = require("node:test");
const assert = require("node:assert/strict");
describe("Workspace background openings that preserve pending items", () => {
  let workspace, pane;

  beforeEach(() => {
    workspace = lumine.workspace;
    pane = workspace.getCenter().getActivePane();
    lumine.config.set("core.allowPendingPaneItems", true);
  });

  it("can finish after a newer open without replacing its pending tab or selection", async () => {
    const uri = "lumine-test://background-open";
    const started = Promise.withResolvers();
    const loading = Promise.withResolvers();
    const target = workspace.buildTextEditor();
    const opener = workspace.addOpener((requestedURI) => {
      if (requestedURI !== uri) return;
      started.resolve();
      return loading.promise;
    });
    const background = workspace.open(uri, {
      pane,
      preservePending: true,
      activateItem: false,
      activatePane: false,
    });
    try {
      await started.promise;
      const preview = workspace.buildTextEditor();
      await workspace.open(preview, { pane, pending: true });
      assert.equal(pane.getPendingItem(), preview);
      loading.resolve(target);

      assert.equal(await background, target);
      assert.equal(workspace.paneForItem(target), pane);
      assert.equal(pane.getPendingItem(), preview);
      assert.equal(pane.getActiveItem(), preview);
      assert.equal(preview.isDestroyed(), false);
    } finally {
      loading.resolve(target);
      await background;
      opener.dispose();
    }
  });

  it("leaves a reused pending item pending when opened in the background", async () => {
    const preview = workspace.buildTextEditor();
    await workspace.open(preview, { pane, pending: true });
    const result = await workspace.open(preview, {
      pane,
      preservePending: true,
      activateItem: false,
      activatePane: false,
    });
    assert.equal(result, preview);
    assert.equal(pane.getPendingItem(), preview);
  });
});
