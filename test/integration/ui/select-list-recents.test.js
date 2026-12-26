const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const PackageStorage = require("../../../src/packages/package-storage");
const { updateRecentItemIds } = require("lumine");

describe("select-list recent intents across independent windows", () => {
  let directory, base, managers, hosts, extra, notifications;

  beforeEach(async () => {
    globalThis.attachToDOM(lumine.workspace.getElement());
    base = fs.realpathSync.native(os.tmpdir());
    directory = fs.mkdtempSync(path.join(base, "lumine-recent-windows-"));
    managers = [];
    hosts = [];
    notifications = [];
    extra = await lumine.workspace.openEditorWindow({ show: false });
  });

  afterEach(async () => {
    await Promise.all(hosts.map((host) => host.destroy()));
    await Promise.all(managers.map((manager) => manager.close()));
    await lumine.workspace.closeEditorWindow(extra);
    if (path.dirname(fs.realpathSync.native(directory)) !== base)
      throw new Error("Recent-list profile escaped its temporary parent");
    fs.rmSync(directory, { recursive: true, force: true });
  });

  async function lists({ synchronize = true, scope = "globalState" } = {}) {
    for (let index = 0; index < 2; index++) {
      const manager = new PackageStorage({
        onDidCommit: synchronize
          ? (change) => {
              const updating = Promise.all(managers.map((other) => other.reloadScope(change)));
              notifications.push(updating);
              return updating;
            }
          : undefined,
      });
      managers.push(manager);
      await manager.initialize({
        configDirPath: directory,
        windowStateId: `recents-window-${index}`,
        projectPaths: ["recent-project"],
      });
    }
    const states = managers.map((manager) => manager.forPackage("recent-list-spec")[scope]);
    await states[0].update("recent", ["old"]);
    await managers[1].reloadScope({
      scopeId: scope === "globalState" ? "global" : managers[1].projectScopeId,
      revision: Infinity,
      sourceId: "fixture",
    });
    for (const [index, state] of states.entries()) {
      const host = lumine.workspace.addSelectList(
        {
          items: ["a", "b", "old"],
          renderItem: (item) => ({ primary: item }),
          recents: {
            limit: 10,
            adapter: {
              serializesWrites: true,
              load: () => state.get("recent", []),
              save: (ids, change) =>
                state.mutate("recent", (current = []) => updateRecentItemIds(current, ids, change)),
              onDidChange: (callback) => {
                let initial = true;
                return state.observe("recent", (ids) => {
                  if (initial) initial = false;
                  else callback(ids ?? []);
                });
              },
            },
          },
          commands: { "recent-list-spec:use": () => {} },
          actions: [
            {
              command: "recent-list-spec:use",
              context: "item",
              primary: true,
              recordsRecent: true,
              disposition: "stay",
            },
          ],
        },
        { window: index === 0 ? lumine.workspace.getMainWindow() : extra },
      );
      hosts.push(host);
      await host.show();
    }
    return { states, models: hosts.map((host) => host.getModel()) };
  }

  it("records both concurrent semantic actions and projects the committed order to both lists", async () => {
    const {
      states,
      models: [a, b],
    } = await lists();
    await a.selectItemById("a");
    await b.selectItemById("b");
    await Promise.all([a.confirmSelection(), b.confirmSelection()]);
    await Promise.all(notifications);
    const ids = states[0].get("recent");
    assert.deepEqual(ids.slice(0, 2).sort(), ["a", "b"]);
    assert.equal(ids[2], "old");
    assert.deepEqual(a.getRecentItemIds(), ids);
    assert.deepEqual(b.getRecentItemIds(), ids);
    assert.notEqual(a.getElement().ownerDocument, b.getElement().ownerDocument);
  });

  it("applies stale clear, removal, limit and replacement intentions without reviving history", async () => {
    const {
      states,
      models: [a, b],
    } = await lists({ synchronize: false });
    await b.clearRecentItems();
    await a.recordRecentItem("a");
    assert.deepEqual(states[0].get("recent"), ["a"]);
    await a.recordRecentItem("b");
    await b.removeRecentItem("a");
    assert.deepEqual(states[1].get("recent"), ["b"]);
    await b.recordRecentItem("old");
    await a.setRecentLimit(1);
    assert.deepEqual(states[0].get("recent"), ["old"]);
    await b.setRecentItemIds(["a"]);
    assert.deepEqual(states[1].get("recent"), ["a"]);
  });

  it("discards an old project's canonical save result after an equal-valued project rebind", async () => {
    const {
      states,
      models: [a],
    } = await lists({ synchronize: false, scope: "workspaceState" });
    const manager = managers[0];
    await manager.switchProject(["next-project"]);
    await states[0].update("recent", ["old"]);
    await manager.switchProject(["recent-project"]);
    let release;
    const blocking = manager.enqueue(() => new Promise((resolve) => (release = resolve)));
    await conditionPromise(() => Boolean(release));
    const saving = a.recordRecentItem("a");
    const switching = manager.switchProject(["next-project"]);
    try {
      assert.deepEqual(a.getRecentItemIds(), ["old"]);
    } finally {
      release();
    }
    await Promise.all([blocking, saving, switching]);
    assert.deepEqual(states[0].get("recent"), ["old"]);
    assert.deepEqual(a.getRecentItemIds(), ["old"]);
    await manager.switchProject(["recent-project"]);
    assert.deepEqual(a.getRecentItemIds(), ["a", "old"]);
  });

  for (const dispose of [false, true]) {
    it(`captures the project for a second pending clear${dispose ? " even after disposal" : ""}`, async () => {
      const {
        states,
        models: [a],
      } = await lists({ synchronize: false, scope: "workspaceState" });
      const manager = managers[0];
      await manager.switchProject(["next-project"]);
      await states[0].update("recent", ["keep-next"]);
      await manager.switchProject(["recent-project"]);
      let release;
      const blocking = manager.enqueue(() => new Promise((resolve) => (release = resolve)));
      await conditionPromise(() => Boolean(release));
      const recording = a.recordRecentItem("a");
      const clearing = a.clearRecentItems();
      let switching;
      try {
        if (dispose) await a.destroy();
        switching = manager.switchProject(["next-project"]);
      } finally {
        release();
      }
      await Promise.all([blocking, recording, clearing, switching]);
      assert.deepEqual(states[0].get("recent"), ["keep-next"]);
      await manager.switchProject(["recent-project"]);
      assert.deepEqual(states[0].get("recent"), []);
      if (!dispose) assert.deepEqual(a.getRecentItemIds(), []);
    });
  }
});
