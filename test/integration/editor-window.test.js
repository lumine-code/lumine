const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const EditorWindow = require("../../src/editor-window");
const { Disposable } = require("lumine");

describe("EditorWindow", () => {
  it("binds the main presentation to its document container and docks", () => {
    const workspace = lumine.workspace;
    const main = workspace.getMainWindow();
    assert.equal(main.isMain(), true);
    assert.equal(main.getWorkspace(), workspace);
    assert.equal(main.getEditorContainer(), workspace.getCenter().paneContainer);
    assert.equal(main.getDocument(), document);
    assert.equal(main.getElement(), workspace.getElement());
    assert.equal(workspace.getLeftDock().paneContainer.getWindow(), main);
    assert.equal(workspace.getRightDock().paneContainer.getWindow(), main);
    assert.equal(workspace.getBottomDock().paneContainer.getWindow(), main);
  });

  it("observes future windows and removes them without destroying their documents", () => {
    const workspace = lumine.workspace;
    const seen = [];
    const observation = workspace.observeWindows((editorWindow) => seen.push(editorWindow));
    const container = { editorWindow: null };
    const presentation = new EditorWindow({
      workspace,
      editorContainer: container,
      windowService: { getId: () => 123 },
    });
    workspace.registerEditorWindow(presentation);
    assert.deepEqual(seen, [workspace.getMainWindow(), presentation]);
    assert.ok(workspace.getWindows().includes(presentation));
    presentation.destroy();
    assert.ok(!workspace.getWindows().includes(presentation));
    assert.deepEqual(workspace.getWindows(), [workspace.getMainWindow()]);
    observation.dispose();
  });

  it("completes presentation cleanup when a client fails during teardown", (t) => {
    const container = { editorWindow: null };
    const presentation = new EditorWindow({
      workspace: lumine.workspace,
      editorContainer: container,
      windowService: {},
    });
    presentation.setPresentation(window, document.createElement("div"));
    const released = t.mock.fn();
    const destroyed = t.mock.fn();
    presentation.subscriptions.add(new Disposable(released));
    presentation.onWillDestroy(() => {
      throw new Error("client teardown failed");
    });
    presentation.onDidDestroy(destroyed);
    assert.throws(() => presentation.destroy(), { message: "client teardown failed" });
    assert.equal(released.mock.callCount(), 1);
    assert.equal(destroyed.mock.callCount(), 1);
    assert.equal(presentation.getDocument(), null);
    assert.equal(presentation.getElement(), null);
    presentation.destroy();
    assert.equal(released.mock.callCount(), 1);
  });

  it("attaches open dialogs to the addressed presentation and returns its result", async (t) => {
    const options = { title: "Open", properties: ["openFile"] };
    const selected = { canceled: false, filePaths: ["chosen.txt"] };
    const canceled = { canceled: true, filePaths: [] };
    const services = [
      {
        showOpenDialog: t.mock.fn(
          ((value) => () => {
            return Promise.resolve(value);
          })(selected),
        ),
      },
      {
        showOpenDialog: t.mock.fn(
          ((value) => () => {
            return Promise.resolve(value);
          })(canceled),
        ),
      },
    ];
    const presentations = services.map(
      (windowService) =>
        new EditorWindow({
          workspace: lumine.workspace,
          editorContainer: { editorWindow: null },
          windowService,
        }),
    );
    try {
      assert.equal(await presentations[0].showOpenDialog(options), selected);
      assert.equal(await presentations[1].showOpenDialog(), canceled);
      assert.deepEqual(
        services[0].showOpenDialog.mock.calls.map((call) => call.arguments),
        [[options]],
      );
      assert.deepEqual(
        services[1].showOpenDialog.mock.calls.map((call) => call.arguments),
        [[{}]],
      );
    } finally {
      for (const presentation of presentations) presentation.destroy();
    }
  });

  for (const main of [true, false]) {
    it(`subscribes to applied zoom state in its ${main ? "main" : "detached"} presentation`, (t) => {
      const subscription = new Disposable();
      const windowService = {
        onDidChangeZoomState: t.mock.fn(
          ((value) => () => {
            return value;
          })(subscription),
        ),
      };
      const presentation = new EditorWindow({
        workspace: lumine.workspace,
        editorContainer: { editorWindow: null },
        windowService,
        main,
      });
      try {
        const callback = t.mock.fn();
        assert.equal(presentation.onDidChangeZoomState(callback), subscription);
        assert.deepEqual(
          windowService.onDidChangeZoomState.mock.calls.map((call) => call.arguments),
          [[callback]],
        );
      } finally {
        presentation.destroy();
        subscription.dispose();
      }
    });

    it(`subscribes to zoom changes in its ${main ? "main" : "detached"} native presentation`, (t) => {
      const subscription = new Disposable();
      const windowService = {
        onDidChangeZoomFactor: t.mock.fn(
          ((value) => () => {
            return value;
          })(subscription),
        ),
      };
      const presentation = new EditorWindow({
        workspace: lumine.workspace,
        editorContainer: { editorWindow: null },
        windowService,
        main,
      });
      try {
        const callback = t.mock.fn();
        assert.equal(presentation.onDidChangeZoomFactor(callback), subscription);
        assert.deepEqual(
          windowService.onDidChangeZoomFactor.mock.calls.map((call) => call.arguments),
          [[callback]],
        );
      } finally {
        presentation.destroy();
        subscription.dispose();
      }
    });

    it(`returns zoom results from its ${main ? "main" : "detached"} native presentation`, async (t) => {
      const windowService = {
        getZoomFactor: t.mock.fn(
          ((value) => () => {
            return Promise.resolve(value);
          })(1.2),
        ),
        getZoomState: t.mock.fn(
          ((value) => () => {
            return Promise.resolve(value);
          })({ factor: 1.2, defaultFactor: 1.1 }),
        ),
        zoomIn: t.mock.fn(
          ((value) => () => {
            return Promise.resolve(value);
          })(1.3),
        ),
        zoomOut: t.mock.fn(
          ((value) => () => {
            return Promise.resolve(value);
          })(1.2),
        ),
        resetZoom: t.mock.fn(
          ((value) => () => {
            return Promise.resolve(value);
          })(1.1),
        ),
      };
      const presentation = new EditorWindow({
        workspace: lumine.workspace,
        editorContainer: { editorWindow: null },
        windowService,
        main,
      });
      try {
        assert.equal(await presentation.getZoomFactor(), 1.2);
        assert.deepEqual(await presentation.getZoomState(), { factor: 1.2, defaultFactor: 1.1 });
        assert.equal(await presentation.zoomIn(), 1.3);
        assert.equal(await presentation.zoomOut(), 1.2);
        assert.equal(await presentation.resetZoom(), 1.1);
        for (const method of Object.values(windowService)) {
          assert.deepEqual(
            method.mock.calls.map((call) => call.arguments),
            [[]],
          );
        }
      } finally {
        presentation.destroy();
      }
    });
  }
});
