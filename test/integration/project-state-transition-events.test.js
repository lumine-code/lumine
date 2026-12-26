const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

describe("Project state transition notifications", () => {
  let directory, paths, state, subscription;

  beforeEach(async () => {
    globalThis.attachToDOM(lumine.workspace.getElement());
    directory = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "lumine-transition-event-")));
    paths = [path.join(directory, "a"), path.join(directory, "b")];
    for (const root of paths) fs.mkdirSync(root);
    fs.writeFileSync(path.join(paths[0], "source.txt"), "source\n");
    state = lumine.packages.storage.forPackage("transition-event-spec").workspaceState;
    lumine.project.setPaths([paths[1]]);
    await state.update("owner", "B");
    lumine.project.setPaths([paths[0]]);
    await state.update("owner", "A");
    await lumine.workspace.open(path.join(paths[0], "source.txt"));
  });

  afterEach(async () => {
    subscription?.dispose();
    subscription = null;
    for (const editor of lumine.workspace.getTextEditors()) editor.destroy();
    lumine.project.setPaths([]);
    await lumine.fileWatchClient.settlePendingTeardown();
    const resolved = fs.realpathSync(directory);
    if (
      path.dirname(resolved) !== fs.realpathSync(os.tmpdir()) ||
      !path.basename(resolved).startsWith("lumine-transition-event-")
    )
      throw Error("Unsafe project transition fixture cleanup");
    fs.rmSync(resolved, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });

  it("notifies against the outgoing document and storage before teardown and rebinding", async (t) => {
    const order = [];
    subscription = lumine.project.onWillChangeState((incoming) => {
      order.push("will");
      assert.deepEqual(incoming, [paths[1]]);
      assert.equal(Object.isFrozen(incoming), true);
      assert.deepEqual(lumine.project.getPaths(), [paths[0]]);
      assert.equal(state.get("owner"), "A");
      assert.equal(
        lumine.workspace.getActiveTextEditor().getPath(),
        path.join(paths[0], "source.txt"),
      );
    });
    const clear = lumine.workspace.clear.bind(lumine.workspace);
    t.mock.method(lumine.workspace, "clear", (...args) => {
      order.push("clear");
      return clear(...args);
    });
    const switchProject = lumine.packages.storage.switchProject.bind(lumine.packages.storage);
    t.mock.method(lumine.packages.storage, "switchProject", (...args) => {
      order.push("storage");
      return switchProject(...args);
    });
    assert.equal(await lumine.project.setState([paths[1]]), true);
    assert.equal(order[0], "will");
    assert.ok(order.indexOf("clear") < order.indexOf("storage"));
    assert.equal(order.filter((item) => item === "will").length, 1);
    assert.equal(state.get("owner"), "B");
  });

  it("does not announce an unchanged or declined project transition", async (t) => {
    const changing = t.mock.fn();
    subscription = lumine.project.onWillChangeState(changing);
    assert.equal(await lumine.project.setState([paths[0]]), false);
    t.mock.method(lumine.workspace, "confirmClose", async () => false);
    assert.equal(await lumine.project.setState([paths[1]]), false);
    assert.equal(changing.mock.callCount(), 0);
    assert.equal(state.get("owner"), "A");
  });

  it("stops notifying a disposed project transition observer", async (t) => {
    const changing = t.mock.fn();
    subscription = lumine.project.onWillChangeState(changing);
    subscription.dispose();
    assert.equal(await lumine.project.setState([paths[1]]), true);
    assert.equal(changing.mock.callCount(), 0);
  });
});
