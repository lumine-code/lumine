const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const { randomUUID } = require("node:crypto");
const AuxiliaryWindowHost = require("../../../src/app/renderer/auxiliary-window-host");
const { conditionPromise } = require("../../../spec/helpers/async-spec-helpers");

describe("auxiliary presentation cleanup ownership", () => {
  beforeEach(() => {
    attachToDOM(lumine.workspace.getElement());
  });
  afterEach(async () => lumine.workspace.discardEditorWindows());

  it("releases every additional window even if the first teardown fails", async () => {
    const workspace = lumine.workspace;
    const first = await workspace.openEditorWindow({ show: false });
    const second = await workspace.openEditorWindow({ show: false });
    const children = [first.getDOMWindow(), second.getDOMWindow()];
    first.onWillDestroy(() => {
      throw new Error("first cleanup failed");
    });
    await assert.rejects(
      workspace.discardEditorWindows(),
      (error) =>
        error.message === "first cleanup failed" ||
        error.errors?.some((cause) => cause.message === "first cleanup failed"),
    );
    assert.deepEqual(workspace.getWindows(), [workspace.getMainWindow()]);
    assert.equal(workspace.getCenter().getPaneContainers().length, 1);
    assert.equal(workspace.windowLifecycleChanging, false);
    await conditionPromise(() => children.every((child) => child.closed));
  });

  for (const stage of ["main", "additional"]) {
    it(`closes all unclaimed new windows if the ${stage} layout fails`, async (t) => {
      const workspace = lumine.workspace;
      const state = lumine.serialize({ isUnloading: true });
      const center = state.workspace.paneContainers.center;
      center.windows = [randomUUID(), randomUUID()].map((id) => ({ id, container: center.main }));
      const failure = new Error("layout failed");
      const created = [];
      const open = workspace.openEditorWindow.bind(workspace);
      t.mock.method(workspace, "openEditorWindow", async (options) => {
        const extra = await open(options);
        created.push(extra.getDOMWindow());
        if (stage === "additional" && created.length === 1) {
          t.mock.method(extra.getEditorContainer(), "deserialize", () => {
            throw failure;
          });
        }
        return extra;
      });
      if (stage === "main")
        t.mock.method(workspace, "deserialize", () => {
          throw failure;
        });
      await assert.rejects(lumine.deserialize(state), (error) => error === failure);
      assert.equal(created.length, 2);
      assert.deepEqual(workspace.getWindows(), [workspace.getMainWindow()]);
      assert.equal(workspace.getCenter().getPaneContainers().length, 1);
      await conditionPromise(() => created.every((child) => child.closed));
    });
  }

  it("retains reused presentations and reports restore and disposal errors together", async (t) => {
    const workspace = lumine.workspace;
    const existing = await workspace.openEditorWindow({ show: false });
    const state = lumine.serialize({ isUnloading: true });
    const center = state.workspace.paneContainers.center;
    center.windows.push(
      ...[randomUUID(), randomUUID()].map((id) => ({ id, container: center.main })),
    );
    const failure = new Error("restore failed");
    const cleanup = new Error("cleanup failed");
    const created = [];
    const open = workspace.openEditorWindow.bind(workspace);
    t.mock.method(workspace, "openEditorWindow", async (options) => {
      const extra = await open(options);
      created.push(extra);
      if (created.length === 1)
        extra.onWillDestroy(() => {
          throw cleanup;
        });
      return extra;
    });
    t.mock.method(workspace, "deserialize", () => {
      throw failure;
    });
    await assert.rejects(lumine.deserialize(state), (error) => {
      assert.equal(error.cause, failure);
      assert.deepEqual(error.errors, [failure, cleanup]);
      return true;
    });
    assert.equal(created.length, 2);
    assert.ok(created.every((window) => window.isDestroyed()));
    assert.deepEqual(workspace.getWindows(), [workspace.getMainWindow(), existing]);
  });

  it("keeps an unsaved document acquired by a new window before restore fails", async (t) => {
    const workspace = lumine.workspace;
    const state = lumine.serialize({ isUnloading: true });
    const center = state.workspace.paneContainers.center;
    center.windows = [{ id: randomUUID(), container: center.main }];
    const editor = workspace.buildTextEditor();
    editor.setText("pending draft");
    let child;
    const open = workspace.openEditorWindow.bind(workspace);
    t.mock.method(workspace, "openEditorWindow", async (options) => {
      child = await open(options);
      child.getEditorContainer().getActivePane().addItem(editor);
      t.mock.method(child.windowService, "show");
      return child;
    });
    t.mock.method(workspace, "deserialize", () => {
      throw new Error("layout failed");
    });
    await assert.rejects(lumine.deserialize(state), /layout failed/);
    assert.equal(child.windowService.show.mock.callCount(), 1);
    assert.equal(child.getEditorContainer().getActivePaneItem(), editor);
    assert.equal(editor.getText(), "pending draft");
  });

  it("closes the resolved native child when its workspace starts closing before service creation", async (t) => {
    const invoke = lumine.applicationDelegate.invokeAuxiliaryWindow.bind(
      lumine.applicationDelegate,
    );
    const alive = t.mock.method(lumine.workspace, "isAlive");
    let descriptor, child;
    const open = lumine.domWindow.open.bind(lumine.domWindow);
    t.mock.method(lumine.domWindow, "open", (...args) => (child = open(...args)));
    t.mock.method(lumine.applicationDelegate, "invokeAuxiliaryWindow", async (action, ...args) => {
      const result = await invoke(action, ...args);
      if (action === "resolve") {
        descriptor = result;
        alive.mock.mockImplementation(() => false);
      }
      return result;
    });
    try {
      await assert.rejects(
        new AuxiliaryWindowHost(lumine).open({ show: false }),
        (error) => error instanceof Error && error.message === "The workspace is closing.",
      );
      await conditionPromise(() => child.closed);
      assert.equal(child.closed, true);
    } finally {
      alive.mock.restore();
      if (descriptor && !child.closed)
        await invoke("invoke", descriptor.id, "close").catch(() => {});
    }
  });

  it("releases the drop surface through its retained owner after the environment drops that field", async (t) => {
    const drops = lumine.workspaceDrops;
    const release = t.mock.fn((surface) => drops.releaseSurface(surface));
    lumine.workspaceDrops = {
      attachPresentation: (root) => drops.attachPresentation(root),
      releaseSurface: release,
    };
    let extra, root;
    try {
      extra = await lumine.workspace.openEditorWindow({ show: false });
      root = extra.getElement();
      lumine.workspaceDrops = null;
      assert.doesNotThrow(() => extra.destroy());
      assert.equal(release.mock.callCount(), 1);
      assert.equal(drops.surfaces.has(root), false);
    } finally {
      lumine.workspaceDrops = drops;
      const surface = root && drops.surfaces.get(root);
      if (surface) drops.releaseSurface(surface);
      if (extra) await extra.windowService.close();
    }
  });

  it("closes the resolved child even if creating its service subscription throws", async (t) => {
    let child;
    const open = lumine.domWindow.open.bind(lumine.domWindow);
    t.mock.method(lumine.domWindow, "open", (...args) => (child = open(...args)));
    t.mock.method(lumine.applicationDelegate, "onAuxiliaryWindowEvent", () => {
      throw new Error("Subscription failed");
    });
    await assert.rejects(
      new AuxiliaryWindowHost(lumine).open({ show: false }),
      (error) => error instanceof Error && error.message === "Subscription failed",
    );
    await conditionPromise(() => child.closed);
  });
});
