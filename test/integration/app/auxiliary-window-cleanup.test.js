const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const AuxiliaryWindowHost = require("../../../src/app/renderer/auxiliary-window-host");
const { conditionPromise } = require("../../../spec/helpers/async-spec-helpers");

describe("auxiliary presentation cleanup ownership", () => {
  beforeEach(() => {
    attachToDOM(lumine.workspace.getElement());
  });
  afterEach(async () => lumine.workspace.discardEditorWindows());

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
