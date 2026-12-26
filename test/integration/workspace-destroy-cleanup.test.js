const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const { constant } = require("@lumine-code/underscore-plus");
const Environment = require("../../src/app/renderer/environment");
const EditorWindow = require("../../src/workspace/editor-window");
const PaneContainer = require("../../src/workspace/panes/pane-container");

describe("workspace destruction after presentation failures", () => {
  it("finishes every other window and the workspace models before reporting the failure", (t) => {
    const environment = new Environment({ applicationDelegate: lumine.applicationDelegate });
    environment.configDirPath = lumine.getConfigDirPath();
    environment.workspace.initialize({ configDirPath: environment.configDirPath });
    const workspace = environment.workspace;
    const main = workspace.getMainWindow();
    const container = new PaneContainer(workspace.getCenter().params);
    const extra = new EditorWindow({
      workspace,
      editorContainer: container,
      windowService: environment.window,
    });
    const failure = new Error("Presentation disposal failed");
    extra.onWillDestroy(() => {
      throw failure;
    });
    t.mock.method(workspace, "getWindows", constant([extra, main]));
    const destroyMain = t.mock.method(main, "destroy");
    const destroyCenter = t.mock.method(workspace.paneContainers.center, "destroy");
    const closeStore = t.mock.method(workspace, "closeStateStore");
    try {
      assert.throws(
        () => workspace.destroy(),
        (thrown) => thrown === failure,
      );
      assert.equal(destroyMain.mock.callCount(), 1);
      assert.equal(destroyCenter.mock.callCount(), 1);
      assert.equal(closeStore.mock.callCount(), 1);
    } finally {
      main.destroy();
      container.destroy();
      environment.destroy();
    }
  });
});
