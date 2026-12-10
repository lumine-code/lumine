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
      expect(pane.getPendingItem()).toBe(preview);
      loading.resolve(target);

      expect(await background).toBe(target);
      expect(workspace.paneForItem(target)).toBe(pane);
      expect(pane.getPendingItem()).toBe(preview);
      expect(pane.getActiveItem()).toBe(preview);
      expect(preview.isDestroyed()).toBeFalse();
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
    expect(result).toBe(preview);
    expect(pane.getPendingItem()).toBe(preview);
  });
});
