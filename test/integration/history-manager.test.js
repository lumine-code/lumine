const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const mockResults = require("../../spec/helpers/mock-results");
const { isDeepStrictEqual } = require("node:util");
const { HistoryManager, HistoryProject } = require("../../src/history-manager");
const StateStore = require("../../src/state-store");
const { conditionPromise, timeoutPromise: wait } = require("../../spec/helpers/async-spec-helpers");
// Capture the original before the global helper spies on the prototype. Only
// these managers write to the isolated test table; real window history stays
// protected by the global spy.
const saveHistoryState = HistoryManager.prototype.saveState;

describe("HistoryManager", () => {
  let historyManager, commandRegistry, project, stateStore;
  let commandDisposable, projectDisposable;
  let otherManagers, otherStores;

  beforeEach(async (testContext) => {
    otherManagers = [];
    otherStores = [];
    commandDisposable = { dispose: testContext.mock.fn() };
    commandRegistry = { add: testContext.mock.fn() };
    commandRegistry.add.mock.mockImplementation(mockResults.returns(commandDisposable));

    stateStore = new StateStore("history-manager-test", 1);
    stateStore.initialize({ configDirPath: lumine.getConfigDirPath() });
    await stateStore.save("history-manager", {
      projects: [
        {
          paths: ["/1", "c:\\2"],
          lastOpened: new Date(2016, 9, 17, 17, 16, 23),
        },
        { paths: ["/test"], lastOpened: new Date(2016, 9, 17, 11, 12, 13) },
      ],
    });
    projectDisposable = { dispose: testContext.mock.fn() };
    project = { onDidChangePaths: testContext.mock.fn() };
    project.onDidChangePaths.mock.mockImplementation((f) => {
      project.didChangePathsListener = f;
      return projectDisposable;
    });

    historyManager = new HistoryManager({
      stateStore,
      project,
      commands: commandRegistry,
    });
    historyManager.saveState = saveHistoryState;
    await historyManager.loadState();
  });

  afterEach(async () => {
    await historyManager.operationPromise;
    for (const manager of otherManagers) {
      await manager.operationPromise;
      manager.destroy();
    }
    historyManager.destroy();
    await stateStore.clear();
    // Release the connection so its WAL lock on the shared session store is not
    // held across every spec in this file, which intermittently starved later
    // specs' connections on CI.
    stateStore.close();
    for (const store of otherStores) store.close();
  });

  const buildOtherManager = async () => {
    const store = new StateStore("history-manager-test", 1);
    store.initialize({ configDirPath: lumine.getConfigDirPath() });
    otherStores.push(store);
    const manager = new HistoryManager({ stateStore: store, project, commands: commandRegistry });
    manager.saveState = saveHistoryState;
    otherManagers.push(manager);
    await manager.loadState();
    return manager;
  };

  describe("constructor", () => {
    it("registers the 'clear-project-history' command with its description", () => {
      assert.notEqual(commandRegistry.add.mock.callCount(), 0);
      const cmdCall = commandRegistry.add.mock.calls.at(0).arguments;
      assert.equal(cmdCall.length, 3);
      assert.equal(cmdCall[0], "lumine-workspace");
      const listener = cmdCall[1]["application:clear-project-history"];
      assert.equal(typeof listener.didDispatch, "function");
      assert.equal(
        listener.description,
        "Forget the projects offered by the Recent Projects menu.",
      );
      assert.equal(listener.actionScope, "list");
    });

    describe("getProjects", () => {
      it("returns an array of HistoryProjects", () => {
        assert.deepEqual(historyManager.getProjects(), [
          new HistoryProject(["/1", "c:\\2"], new Date(2016, 9, 17, 17, 16, 23)),
          new HistoryProject(["/test"], new Date(2016, 9, 17, 11, 12, 13)),
        ]);
      });

      it("returns an array of HistoryProjects that is not mutable state", () => {
        const firstProjects = historyManager.getProjects();
        firstProjects.pop();
        firstProjects[0].path = "modified";
        firstProjects[0].paths[0] = "changed path";
        firstProjects[0].lastOpened.setFullYear(2000);

        const secondProjects = historyManager.getProjects();
        assert.equal(secondProjects.length, 2);
        assert.notEqual(secondProjects[0].path, "modified");
        assert.deepEqual(secondProjects[0].paths, ["/1", "c:\\2"]);
        assert.equal(secondProjects[0].lastOpened.getFullYear(), 2016);
      });
    });

    describe("clearProjects", () => {
      it("clears the list of projects", async () => {
        assert.ok(!(historyManager.getProjects().length === 0));
        await historyManager.clearProjects();
        assert.ok(historyManager.getProjects().length === 0);
      });

      it("saves the state", async () => {
        await historyManager.clearProjects();
        const historyManager2 = await buildOtherManager();
        assert.ok(historyManager2.getProjects().length === 0);
      });

      it("fires the onDidChangeProjects event", async (testContext) => {
        const didChangeSpy = testContext.mock.fn();
        historyManager.onDidChangeProjects(didChangeSpy);
        await historyManager.clearProjects();
        assert.ok(historyManager.getProjects().length === 0);
        assert.notEqual(didChangeSpy.mock.callCount(), 0);
      });
    });

    it("listens to project.onDidChangePaths adding a new project", () => {
      const start = new Date();
      project.didChangePathsListener(["/a/new", "/path/or/two"]);
      const projects = historyManager.getProjects();
      assert.equal(projects.length, 3);
      assert.deepEqual(projects[0].paths, ["/a/new", "/path/or/two"]);
      assert.ok(!(projects[0].lastOpened < start));
    });

    it("listens to project.onDidChangePaths updating an existing project", () => {
      const start = new Date();
      project.didChangePathsListener(["/test"]);
      const projects = historyManager.getProjects();
      assert.equal(projects.length, 2);
      assert.deepEqual(projects[0].paths, ["/test"]);
      assert.ok(!(projects[0].lastOpened < start));
    });
  });

  describe("loadState", () => {
    it("defaults to an empty array if no state", async () => {
      await stateStore.clear();
      await historyManager.loadState();
      assert.deepEqual(historyManager.getProjects(), []);
    });

    it("defaults to an empty array if no projects", async () => {
      await stateStore.save("history-manager", {});
      await historyManager.loadState();
      assert.deepEqual(historyManager.getProjects(), []);
    });
  });

  describe("addProject", () => {
    it("adds a new project to the end", async () => {
      const date = new Date(2010, 10, 9, 8, 7, 6);
      await historyManager.addProject(["/a/b"], date);
      const projects = historyManager.getProjects();
      assert.equal(projects.length, 3);
      assert.deepEqual(projects[2].paths, ["/a/b"]);
      assert.deepEqual(projects[2].lastOpened, date);
    });

    it("adds a new project to the start", async () => {
      const date = new Date();
      await historyManager.addProject(["/so/new"], date);
      const projects = historyManager.getProjects();
      assert.equal(projects.length, 3);
      assert.deepEqual(projects[0].paths, ["/so/new"]);
      assert.deepEqual(projects[0].lastOpened, date);
    });

    it("updates an existing project and moves it to the start", async () => {
      const date = new Date();
      await historyManager.addProject(["/test"], date);
      const projects = historyManager.getProjects();
      assert.equal(projects.length, 2);
      assert.deepEqual(projects[0].paths, ["/test"]);
      assert.deepEqual(projects[0].lastOpened, date);
    });

    it("orders the latest intent first when additions and reopens share a timestamp", async () => {
      const date = new Date(2030, 0, 1);
      await historyManager.addProject(["/tied-first"], date);
      await historyManager.addProject(["/tied-second"], date);
      assert.deepEqual(
        historyManager
          .getProjects()
          .slice(0, 2)
          .map((p) => p.paths),
        [["/tied-second"], ["/tied-first"]],
      );

      await historyManager.addProject(["/tied-first"], date);
      assert.deepEqual(
        historyManager
          .getProjects()
          .slice(0, 2)
          .map((p) => p.paths),
        [["/tied-first"], ["/tied-second"]],
      );

      await historyManager.addProject(["/tied-third"], date);
      assert.deepEqual(
        historyManager
          .getProjects()
          .slice(0, 3)
          .map((p) => p.paths),
        [["/tied-third"], ["/tied-first"], ["/tied-second"]],
      );
    });

    it("fires the onDidChangeProjects event when adding a project", async (testContext) => {
      const didChangeSpy = testContext.mock.fn();
      const beforeCount = historyManager.getProjects().length;
      historyManager.onDidChangeProjects(didChangeSpy);
      await historyManager.addProject(["/test-new"], new Date());
      assert.notEqual(didChangeSpy.mock.callCount(), 0);
      assert.equal(historyManager.getProjects().length, beforeCount + 1);
    });

    it("fires the onDidChangeProjects event when updating a project", async (testContext) => {
      const didChangeSpy = testContext.mock.fn();
      const beforeCount = historyManager.getProjects().length;
      historyManager.onDidChangeProjects(didChangeSpy);
      await historyManager.addProject(["/test"], new Date());
      assert.notEqual(didChangeSpy.mock.callCount(), 0);
      assert.equal(historyManager.getProjects().length, beforeCount);
    });
  });

  describe("getProject", () => {
    it("returns a project that matches the paths", () => {
      const project = historyManager.getProject(["/1", "c:\\2"]);
      assert.notEqual(project, null);
      assert.deepEqual(project.paths, ["/1", "c:\\2"]);
    });

    it("returns null when it can't find the project", () => {
      const project = historyManager.getProject(["/1"]);
      assert.equal(project, null);
    });
  });

  describe("saveState", () => {
    let savedHistory;
    beforeEach((testContext) => {
      savedHistory = { projects: historyManager.getProjects() };
      testContext.mock.method(historyManager.stateStore, "update", (_name, update) => {
        savedHistory = update(savedHistory);
        return Promise.resolve(savedHistory);
      });
    });

    it("saves the state", async (testContext) => {
      await historyManager.addProject(["/save/state"]);
      await historyManager.saveState();
      const historyManager2 = new HistoryManager({
        stateStore,
        project,
        commands: commandRegistry,
      });
      otherManagers.push(historyManager2);
      testContext.mock.method(historyManager2.stateStore, "load", (_name) =>
        Promise.resolve(savedHistory),
      );
      await historyManager2.loadState();
      assert.deepEqual(historyManager2.getProjects()[0].paths, ["/save/state"]);
    });
  });

  describe("independent windows", () => {
    const paths = (manager) => manager.getProjects().map((entry) => entry.paths);

    it("keeps both additions from stale independent snapshots", async () => {
      const other = await buildOtherManager();
      await Promise.all([historyManager.addProject(["/new-a"]), other.addProject(["/new-b"])]);
      await historyManager.loadState();
      assert.ok(
        ((items, expected) => items.some((item) => isDeepStrictEqual(item, expected)))(
          paths(historyManager),
          ["/new-a"],
        ),
      );
      assert.ok(
        ((items, expected) => items.some((item) => isDeepStrictEqual(item, expected)))(
          paths(historyManager),
          ["/new-b"],
        ),
      );
      assert.equal(historyManager.getProjects().length, 4);
    });

    it("does not resurrect a removed project when another window adds one", async () => {
      const other = await buildOtherManager();
      await Promise.all([historyManager.removeProject(["/test"]), other.addProject(["/new"])]);
      await historyManager.loadState();
      assert.ok(
        !((items, expected) => items.some((item) => isDeepStrictEqual(item, expected)))(
          paths(historyManager),
          ["/test"],
        ),
      );
      assert.ok(
        ((items, expected) => items.some((item) => isDeepStrictEqual(item, expected)))(
          paths(historyManager),
          ["/new"],
        ),
      );
      assert.equal(historyManager.getProjects().length, 2);
    });

    it("keeps a later addition after a different window clears stale history", async () => {
      const other = await buildOtherManager();
      await Promise.all([historyManager.clearProjects(), other.addProject(["/after-clear"])]);
      await historyManager.loadState();
      assert.deepEqual(paths(historyManager), [["/after-clear"]]);
    });

    it("removes a persisted project absent from this window's stale snapshot", async () => {
      const other = await buildOtherManager();
      await other.addProject(["/only-in-other-window"]);
      await historyManager.removeProject(["/only-in-other-window"]);
      await other.loadState();
      assert.ok(
        !((items, expected) => items.some((item) => isDeepStrictEqual(item, expected)))(
          paths(other),
          ["/only-in-other-window"],
        ),
      );
    });

    it("does not restore stale projects when saveState is called without a mutation", async () => {
      const other = await buildOtherManager();
      await other.removeProject(["/test"]);
      await historyManager.saveState();
      await historyManager.loadState();
      assert.ok(
        !((items, expected) => items.some((item) => isDeepStrictEqual(item, expected)))(
          paths(historyManager),
          ["/test"],
        ),
      );
    });

    it("keeps immediate input paths and dates independent from their callers", async () => {
      const inputPaths = ["/new"];
      const date = new Date(2026, 9, 2);
      const adding = historyManager.addProject(inputPaths, date);
      inputPaths[0] = "changed";
      date.setFullYear(2000);
      assert.ok(
        ((items, expected) => items.some((item) => isDeepStrictEqual(item, expected)))(
          paths(historyManager),
          ["/new"],
        ),
      );
      await adding;
      assert.ok(
        ((items, expected) => items.some((item) => isDeepStrictEqual(item, expected)))(
          paths(historyManager),
          ["/new"],
        ),
      );
      assert.equal(historyManager.getProject(["/new"]).lastOpened.getFullYear(), 2026);
    });
  });

  describe("pending local operations", () => {
    const paths = () => historyManager.getProjects().map((entry) => entry.paths);

    it("reapplies later additions while an earlier write result is pending", async (testContext) => {
      const update = stateStore.update.bind(stateStore);
      let release, started;
      const began = new Promise((resolve) => {
        started = resolve;
      });
      const gate = new Promise((resolve) => {
        release = resolve;
      });
      let first = true;
      testContext.mock.method(stateStore, "update", async (...args) => {
        const saved = await update(...args);
        if (first) {
          first = false;
          started();
          await gate;
        }
        return saved;
      });
      const a = historyManager.addProject(["/a"]);
      await began;
      const b = historyManager.addProject(["/b"]);
      const observed = [];
      historyManager.onDidChangeProjects(() => observed.push(paths()));
      release();
      await a;
      assert.ok(
        ((items, expected) => items.some((item) => isDeepStrictEqual(item, expected)))(
          observed[0],
          ["/b"],
        ),
      );
      await b;
      assert.ok(
        ((items, expected) => items.some((item) => isDeepStrictEqual(item, expected)))(paths(), [
          "/a",
        ]),
      );
      assert.ok(
        ((items, expected) => items.some((item) => isDeepStrictEqual(item, expected)))(paths(), [
          "/b",
        ]),
      );
    });

    it("does not let a pending reload hide an immediate local addition", async (testContext) => {
      const load = stateStore.load.bind(stateStore);
      let release, started;
      const began = new Promise((resolve) => {
        started = resolve;
      });
      const gate = new Promise((resolve) => {
        release = resolve;
      });
      testContext.mock.method(stateStore, "load", async (...args) => {
        const loaded = await load(...args);
        started();
        await gate;
        return loaded;
      });
      const loading = historyManager.loadState();
      await began;
      const adding = historyManager.addProject(["/during-reload"]);
      assert.ok(
        ((items, expected) => items.some((item) => isDeepStrictEqual(item, expected)))(paths(), [
          "/during-reload",
        ]),
      );
      release();
      await loading;
      assert.ok(
        ((items, expected) => items.some((item) => isDeepStrictEqual(item, expected)))(paths(), [
          "/during-reload",
        ]),
      );
      await adding;
      assert.ok(
        ((items, expected) => items.some((item) => isDeepStrictEqual(item, expected)))(paths(), [
          "/during-reload",
        ]),
      );
    });

    it("recovers from a rejected write without dropping a later local edit", async (testContext) => {
      const update = stateStore.update.bind(stateStore);
      let first = true;
      testContext.mock.method(stateStore, "update", (...args) => {
        if (first) {
          first = false;
          return Promise.reject(new Error("Storage failed"));
        }
        return update(...args);
      });
      const rejected = historyManager.addProject(["/failed"]);
      const later = historyManager.addProject(["/later"]);
      await assert.rejects(
        rejected,
        (error) => error instanceof Error && error.message === "Storage failed",
      );
      assert.ok(
        !((items, expected) => items.some((item) => isDeepStrictEqual(item, expected)))(paths(), [
          "/failed",
        ]),
      );
      assert.ok(
        ((items, expected) => items.some((item) => isDeepStrictEqual(item, expected)))(paths(), [
          "/later",
        ]),
      );
      await later;
      assert.ok(
        ((items, expected) => items.some((item) => isDeepStrictEqual(item, expected)))(paths(), [
          "/later",
        ]),
      );
    });

    it("observes an automatic write failure and recovers on the next project change", async (testContext) => {
      const update = stateStore.update.bind(stateStore);
      const failure = new Error("Storage failed");
      let first = true;
      testContext.mock.method(stateStore, "update", (...args) => {
        if (first) {
          first = false;
          return Promise.reject(failure);
        }
        return update(...args);
      });
      const warning = testContext.mock.method(console, "warn", () => {});
      const unhandled = testContext.mock.fn();
      window.addEventListener("unhandledrejection", unhandled);
      try {
        project.didChangePathsListener(["/failed-auto"]);
        await conditionPromise(() => warning.mock.callCount() > 0);
        await wait(0);
        assert.deepEqual(
          warning.mock.calls.map((call) => call.arguments),
          [["Unable to save recent project history", failure]],
        );
        assert.equal(unhandled.mock.callCount(), 0);
        assert.ok(
          !((items, expected) => items.some((item) => isDeepStrictEqual(item, expected)))(paths(), [
            "/failed-auto",
          ]),
        );

        project.didChangePathsListener(["/recovered-auto"]);
        await historyManager.operationPromise;
        assert.ok(
          ((items, expected) => items.some((item) => isDeepStrictEqual(item, expected)))(paths(), [
            "/recovered-auto",
          ]),
        );
        const saved = await stateStore.load("history-manager");
        assert.ok(
          ((items, expected) => items.some((item) => isDeepStrictEqual(item, expected)))(
            saved.projects.map((entry) => entry.paths),
            ["/recovered-auto"],
          ),
        );
        assert.ok(
          !((items, expected) => items.some((item) => isDeepStrictEqual(item, expected)))(
            saved.projects.map((entry) => entry.paths),
            ["/failed-auto"],
          ),
        );
      } finally {
        window.removeEventListener("unhandledrejection", unhandled);
      }
    });
  });
});
