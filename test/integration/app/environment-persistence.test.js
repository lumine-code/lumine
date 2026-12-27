const { describe, it, beforeEach, afterEach, mock } = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const crypto = require("node:crypto");
const Environment = require("../../../src/app/renderer/environment");
const {
  getProjectStateKey,
  getWindowProjectStateKey,
} = require("../../../src/session/project/project-state-keys");
const { timeoutPromise: wait } = require("../../../spec/helpers/async-spec-helpers");
const { calledWith, returns, resolvesWith, rejectsWith } = require("../../helpers/environment");

describe("Environment persistence", () => {
  const extraEnvironments = [];
  let persistence;

  const buildPersistentEnvironment = (windowStateId, { adoptionAllowed = true } = {}) => {
    const delegate = Object.create(lumine.applicationDelegate);
    delegate.reserveProjectStateAdoption = mock.fn(
      returns(Promise.resolve({ allowed: adoptionAllowed, reservationId: null })),
    );
    delegate.releaseProjectStateAdoption = mock.fn();
    const environment = new Environment({
      applicationDelegate: delegate,
      enablePersistence: true,
      windowStateId,
    });
    extraEnvironments.push(environment);
    const configDirPath = lumine.getConfigDirPath();
    environment.stateStore.initialize({ configDirPath });
    environment.projectStateIndex.initialize({ configDirPath });
    return environment;
  };

  it("reports an automatic settings write failure without leaving an unhandled rejection", async (testContext) => {
    const environment = buildPersistentEnvironment(crypto.randomUUID());
    const error = new Error("Cannot save settings");
    const configPath = path.join(lumine.getConfigDirPath(), "config.json");
    testContext.mock.method(environment.config, "getUserConfigPath", returns(configPath));
    environment.applicationDelegate.setUserSettings = testContext.mock.fn(rejectsWith(error));
    testContext.mock.method(console, "error", () => {});
    const settings = { "*": { example: true } };

    await environment.config.saveCallback(settings);

    assert.ok(calledWith(environment.applicationDelegate.setUserSettings, settings, configPath));
    assert.ok(calledWith(console.error, "Failed to save user settings", error));
  });

  beforeEach(() => {
    persistence = lumine.enablePersistence;
    lumine.enablePersistence = true;
  });

  afterEach(() => {
    lumine.enablePersistence = persistence;
    for (const environment of extraEnvironments.splice(0)) environment.destroy();
  });

  it("selects the state based on the current project paths", async (testContext) => {
    const [dir1, dir2] = [
      globalThis.createTempDirectory("dir1-"),
      globalThis.createTempDirectory("dir2-"),
    ];

    const loadSettings = Object.assign(lumine.applicationDelegate.getWindowLoadSettings(), {
      initialProjectRoots: [dir1],
      windowState: null,
    });

    testContext.mock.method(
      lumine.applicationDelegate,
      "getWindowLoadSettings",
      () => loadSettings,
    );
    testContext.mock.method(lumine, "serialize", returns({ stuff: "cool" }));

    lumine.project.setPaths([dir1, dir2]);

    // State persistence will fail if other Lumine instances are running
    assert.equal(await lumine.stateStore.connect(), true);

    await lumine.saveState();
    assert.ok(!(await lumine.loadState()));

    loadSettings.initialProjectRoots = [dir2, dir1];
    assert.deepEqual(await lumine.loadState(), { stuff: "cool" });
  });

  it("keeps independent states for two windows with the same project", async (testContext) => {
    const projectPath = globalThis.createTempDirectory("shared-project-");
    const first = buildPersistentEnvironment("11111111-1111-4111-8111-111111111111");
    const second = buildPersistentEnvironment("22222222-2222-4222-8222-222222222222", {
      adoptionAllowed: false,
    });
    first.project.setPaths([projectPath]);
    second.project.setPaths([projectPath]);
    testContext.mock.method(first, "serialize", returns({ window: "first" }));
    testContext.mock.method(second, "serialize", returns({ window: "second" }));

    await first.saveState();
    await second.saveState();

    assert.deepEqual((await first.loadProjectState([projectPath])).state, { window: "first" });
    assert.deepEqual((await second.loadProjectState([projectPath])).state, { window: "second" });
    assert.equal(
      await first.projectStateIndex.load(getProjectStateKey([projectPath])),
      getWindowProjectStateKey(second.windowStateId, [projectPath]),
    );
  });

  it("persists empty sessions across environment restarts without sharing unrelated windows", async (testContext) => {
    const identity = crypto.randomUUID();
    const first = buildPersistentEnvironment(identity);
    testContext.mock.method(
      first,
      "serialize",
      returns({ workspace: { recovery: "untitled document" } }),
    );
    await first.saveState();
    first.stateStore.close();
    const restored = buildPersistentEnvironment(identity);
    const unrelated = buildPersistentEnvironment(crypto.randomUUID());
    assert.deepEqual((await restored.loadProjectState([])).state, {
      workspace: { recovery: "untitled document" },
    });
    assert.equal((await unrelated.loadProjectState([])).state, null);
  });

  it("rejects an empty-session save when durable storage is unavailable", async (testContext) => {
    const environment = buildPersistentEnvironment(crypto.randomUUID());
    testContext.mock.method(
      environment,
      "serialize",
      returns({ workspace: { recovery: "unsaved" } }),
    );
    testContext.mock.method(environment.stateStore, "save", resolvesWith(null));
    await assert.rejects(
      environment.saveState(),
      (error) => error instanceof Error && error.message === "Session storage is unavailable",
    );
  });

  it("uses the captured snapshot's roots if direct path changes occur during preparation", async (testContext) => {
    const first = globalThis.createTempDirectory("capture-first-");
    const second = globalThis.createTempDirectory("capture-second-");
    const environment = buildPersistentEnvironment(crypto.randomUUID());
    environment.project.setPaths([first]);
    const snapshot = {
      project: { paths: [second], buffers: [] },
      workspace: { documents: ["second"] },
    };
    testContext.mock.method(environment, "captureState", async () => {
      environment.project.setPaths([second]);
      return snapshot;
    });
    await environment.saveState();
    assert.equal((await environment.loadProjectState([first])).state, null);
    assert.deepEqual((await environment.loadProjectState([second])).state, snapshot);
  });

  it("adopts the latest project state into a window with no private history", async (testContext) => {
    const projectPath = globalThis.createTempDirectory("adopted-project-");
    const source = buildPersistentEnvironment("33333333-3333-4333-8333-333333333333");
    const target = buildPersistentEnvironment("44444444-4444-4444-8444-444444444444");
    source.project.setPaths([projectPath]);
    testContext.mock.method(source, "serialize", returns({ source: true }));
    await source.saveState();

    const loaded = await target.loadProjectState([projectPath]);

    assert.deepEqual(loaded.state, { source: true });
    assert.deepEqual(
      await target.stateStore.load(getWindowProjectStateKey(target.windowStateId, [projectPath])),
      { source: true },
    );
  });

  it("does not adopt another window's state when coordination refuses it", async (testContext) => {
    const projectPath = globalThis.createTempDirectory("active-project-");
    const source = buildPersistentEnvironment("55555555-5555-4555-8555-555555555555");
    const target = buildPersistentEnvironment("66666666-6666-4666-8666-666666666666", {
      adoptionAllowed: false,
    });
    source.project.setPaths([projectPath]);
    testContext.mock.method(source, "serialize", returns({ source: true }));
    await source.saveState();

    assert.equal((await target.loadProjectState([projectPath])).state, null);
  });

  it("removes an index entry that points at missing state", async () => {
    const projectPath = globalThis.createTempDirectory("missing-project-state-");
    const environment = buildPersistentEnvironment("77777777-7777-4777-8777-777777777777");
    const projectKey = getProjectStateKey([projectPath]);
    await environment.projectStateIndex.save(projectKey, "missing-private-state");

    assert.equal((await environment.loadProjectState([projectPath])).state, null);
    assert.equal(await environment.projectStateIndex.load(projectKey), null);
  });

  it("preserves a delegated project-state read failure when releasing its reservation also fails", async (testContext) => {
    const projectPath = globalThis.createTempDirectory("failed-project-adoption-");
    const environment = buildPersistentEnvironment(crypto.randomUUID());
    const readError = new Error("Could not read adopted project state");
    const releaseError = new Error("Could not release project-state reservation");
    environment.applicationDelegate.reserveProjectStateAdoption.mock.mockImplementation(
      returns(Promise.resolve({ allowed: true, reservationId: "failed-adoption" })),
    );
    testContext.mock.method(environment.stateStore, "load", returns(Promise.resolve(null)));
    testContext.mock.method(environment.projectStateIndex, "load", async () => {
      throw readError;
    });
    environment.applicationDelegate.releaseProjectStateAdoption.mock.mockImplementation(
      async () => {
        throw releaseError;
      },
    );
    let failure;

    await environment.loadProjectState([projectPath]).catch((error) => (failure = error));

    assert.equal(failure instanceof AggregateError, true);
    assert.deepEqual(failure.errors, [readError, releaseError]);
    assert.equal(failure.errors[0], readError);
    assert.equal(failure.cause, readError);
    assert.deepEqual(
      globalThis.callArgs(environment.applicationDelegate.releaseProjectStateAdoption),
      [["failed-adoption"]],
    );
  });

  it("serializes the project state with all the options supplied in saveState", async (testContext) => {
    testContext.mock.method(lumine.project, "serialize", returns({ foo: 42 }));

    await lumine.saveState({ anyOption: "any option" });
    assert.equal(lumine.project.serialize.mock.callCount(), 1);
    assert.deepEqual(lumine.project.serialize.mock.calls.at(-1).arguments[0], {
      anyOption: "any option",
      retainTextSnapshots: true,
    });
  });

  it("serializes assigned language modes", async () => {
    const languagePackage = await lumine.packages.activatePackage("language-javascript");
    await languagePackage.resourceLoadPromise;
    const editor = await lumine.workspace.open("sample.js");
    assert.equal(lumine.grammars.assignLanguageMode(editor, "source.js"), true);

    const lumine2 = new Environment({
      applicationDelegate: lumine.applicationDelegate,
      window: document.createElement("div"),
      document: Object.assign(document.createElement("div"), {
        body: document.createElement("div"),
        head: document.createElement("div"),
      }),
    });
    extraEnvironments.push(lumine2);
    lumine2.initialize({ document, window });

    const languagePackage2 = await lumine2.packages.activatePackage("language-javascript");
    await languagePackage2.resourceLoadPromise;
    await lumine2.deserialize(lumine.serialize());
    const editor2 = lumine2.workspace.getActiveTextEditor();
    assert.equal(editor2.getBuffer().getLanguageMode().getLanguageId(), "source.js");
  });

  it("keeps local configuration out of serialized and restored window state", async (testContext) => {
    const first = new Environment({
      applicationDelegate: lumine.applicationDelegate,
      enablePersistence: false,
    });
    const restored = new Environment({
      applicationDelegate: lumine.applicationDelegate,
      enablePersistence: false,
    });
    const userSettings = { "*": { windowLocalTest: "persisted" } };
    for (const environment of [first, restored]) {
      environment.config.setSchema("windowLocalTest", { type: "string", default: "default" });
      environment.config.resetUserSettings(userSettings);
    }
    testContext.mock.method(restored.window, "setFullScreen", async () => {});

    try {
      const initialState = first.serialize();
      assert.equal(first.config.set("windowLocalTest", "window-only", { local: true }), true);
      const state = first.serialize();
      assert.deepEqual(state, initialState);

      await restored.deserialize(state);
      assert.equal(restored.config.get("windowLocalTest"), "persisted");
      assert.equal(restored.config.inspect("windowLocalTest", { local: true }).hasOverride, false);
      assert.equal(first.config.get("windowLocalTest"), "window-only");
    } finally {
      first.destroy();
      restored.destroy();
    }
  });

  describe("deserialization failures", () => {
    it("propagates unrecognized project state restoration failures", async (testContext) => {
      let err;
      testContext.mock.method(lumine.project, "deserialize", () => {
        err = new Error("deserialization failure");
        return Promise.reject(err);
      });
      testContext.mock.method(lumine.notifications, "addError", () => {});

      await lumine.deserialize({ project: "should work" });
      assert.ok(
        calledWith(lumine.notifications.addError, "Unable to deserialize project", {
          detail: "deserialization failure",
          stack: err.stack,
        }),
      );
    });

    it("disregards missing project folder errors", async (testContext) => {
      testContext.mock.method(lumine.project, "deserialize", () => {
        const err = new Error("deserialization failure");
        err.missingProjectPaths = ["nah"];
        return Promise.reject(err);
      });
      testContext.mock.method(lumine.notifications, "addError", () => {});

      await lumine.deserialize({ project: "should work" });
      assert.equal(lumine.notifications.addError.mock.callCount(), 0);
    });
  });

  describe("automatic checkpoints", () => {
    let env, requestIdleCallback;
    beforeEach((t) => {
      env = new Environment({ applicationDelegate: lumine.applicationDelegate });
      requestIdleCallback = t.mock.fn();
      env.initialize({
        window: { requestIdleCallback, addEventListener() {}, removeEventListener() {} },
        document: document.implementation.createHTMLDocument(),
      });
      t.mock.method(env, "saveState", () => {});
      env.saveStateDebounceInterval = 5;
    });
    afterEach(() => {
      env.destroy();
      env = undefined;
    });

    function queueSnapshot(event) {
      const idle = Promise.withResolvers();
      requestIdleCallback.mock.mockImplementationOnce(idle.resolve);
      env.document.dispatchEvent(event);
      return idle.promise;
    }

    it("saves state when the CPU is idle after a keydown or mousedown event", async () => {
      for (const event of [new KeyboardEvent("keydown"), new MouseEvent("mousedown")]) {
        env.saveState.mock.resetCalls();
        const save = await queueSnapshot(event);
        assert.equal(env.saveState.mock.callCount(), 0);
        save();
        assert.deepEqual(
          globalThis.callArgs(env.saveState),
          [[{ isUnloading: false }]],
          event.type,
        );
      }
    });
    it("ignores mousedown/keydown events happening after calling prepareToUnloadEditorWindow", async (t) => {
      const stale = await queueSnapshot(new MouseEvent("mousedown"));
      assert.equal(env.saveState.mock.callCount(), 0);
      t.mock.method(env.applicationDelegate, "commitWindowUnload", async () => {});
      await env.prepareToUnloadEditorWindow({ id: "close", reason: "close" });
      assert.ok(calledWith(env.saveState, { isUnloading: true }));
      stale();
      assert.equal(env.saveState.mock.callCount(), 2);
      requestIdleCallback.mock.resetCalls();
      env.document.dispatchEvent(new MouseEvent("mousedown"));
      env.document.dispatchEvent(new KeyboardEvent("keydown"));
      await wait(25);
      assert.equal(requestIdleCallback.mock.callCount(), 0);
      assert.equal(env.saveState.mock.callCount(), 2);
    });
  });
});
