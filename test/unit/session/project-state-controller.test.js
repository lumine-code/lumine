const { describe, mock, it } = require("node:test");
const assert = require("node:assert/strict");
const ProjectStateController = require("../../../src/session/project/project-state-controller");

describe("ProjectStateController", () => {
  const rejectionOf = (promise) =>
    promise.then(
      () => {
        throw new Error("Expected the project transition to reject");
      },
      (error) => error,
    );

  function buildController() {
    const project = {
      paths: ["project-a"],
      getPaths() {
        return this.paths.slice();
      },
      getProvidedDirectoryForProjectPath: (projectPath) => ({
        getPath: () => projectPath,
        existsSync: () => true,
      }),
      getDirectoryForProjectPath: (projectPath) => ({ getPath: () => projectPath }),
      defaultDirectoryProvider: { normalizePath: (projectPath) => projectPath },
      destroyUnretainedBuffers: mock.fn(),
      emitWillChangeState: mock.fn(),
      restoredBufferAliases: new Map(),
    };
    project.setPaths = mock.fn((paths) => {
      project.paths = paths.slice();
    });
    const workspace = {
      items: ["outgoing-editor"],
      confirmClose: mock.fn(
        (
          (result) => () =>
            result
        )(Promise.resolve(true)),
      ),
      open: mock.fn(
        (
          (result) => () =>
            result
        )(Promise.resolve()),
      ),
    };
    workspace.clear = mock.fn(async () => {
      workspace.items = [];
    });
    workspace.prepareToClear = mock.fn(async () => ({
      assertReady() {},
      clear: () => workspace.clear(),
    }));
    workspace.beginProjectStateChange = () => ({ dispose() {} });
    workspace.whenWindowOperationsIdle = async () => {};
    workspace.hasPendingFileMoves = () => false;
    workspace.whenFileMovesSettled = async () => {};
    const config = {
      projectFile: "project-a/project.json",
      projectSettings: { editor: { tabLength: 7 } },
      scopedSettings: { ".source.js": { editor: { tabLength: 5 } } },
      get: () => false,
    };
    config.scopedSettingsStore = {
      propertiesForSource: () => config.scopedSettings,
    };
    config.clearProjectSettings = mock.fn(() => {
      config.projectFile = null;
      config.projectSettings = {};
      config.scopedSettings = {};
    });
    config.resetProjectSettings = mock.fn((settings, projectFile) => {
      config.projectFile = projectFile;
      config.projectSettings = settings["*"];
      config.scopedSettings = Object.fromEntries(
        Object.entries(settings).filter(([scope]) => scope !== "*"),
      );
    });
    const stateFor = (paths) => ({
      project: { paths: paths.slice() },
      workspace: { items: paths.map((projectPath) => `${projectPath}/editor`) },
      documentStates: {},
    });
    const applyState = (state) => {
      project.paths = state.project.paths.slice();
      workspace.items = state.workspace.items.slice();
    };
    const dependencies = {
      project,
      workspace,
      config,
      packages: {
        restoreDocumentStates: mock.fn(
          (
            (result) => () =>
              result
          )(Promise.resolve()),
        ),
      },
      saveState: mock.fn(
        (
          (result) => () =>
            result
        )(Promise.resolve()),
      ),
      serialize: mock.fn(() => ({
        project: { paths: project.getPaths() },
        workspace: { items: workspace.items.slice() },
        documentStates: {},
      })),
      serializeCurrent: mock.fn(() => ({
        project: { paths: project.getPaths() },
        workspace: { items: workspace.items.slice() },
        documentStates: {},
      })),
      loadProjectState: mock.fn(async (paths) => ({
        state: stateFor(paths),
        reservationId: "reservation",
      })),
      restoreState: mock.fn(async (state) => applyState(state)),
      releaseReservation: mock.fn(
        (
          (result) => () =>
            result
        )(Promise.resolve()),
      ),
      isAvailable: mock.fn(() => true),
    };
    return {
      ...dependencies,
      applyState,
      stateFor,
      controller: new ProjectStateController(dependencies),
    };
  }

  function expectOutgoingConfig(config) {
    assert.equal(config.projectFile, "project-a/project.json");
    assert.deepEqual(config.projectSettings, { editor: { tabLength: 7 } });
    assert.deepEqual(config.scopedSettings, { ".source.js": { editor: { tabLength: 5 } } });
  }

  it("stops before teardown when a transition observer retires the generation", async () => {
    const fixture = buildController();
    fixture.project.emitWillChangeState.mock.mockImplementation(() => fixture.controller.reset());
    assert.equal((await rejectionOf(fixture.controller.setState(["project-b"]))).code, "ABORT_ERR");
    assert.equal(fixture.workspace.clear.mock.callCount(), 0);
    assert.deepEqual(fixture.project.getPaths(), ["project-a"]);
    assert.ok(
      fixture.releaseReservation.mock.calls.some((call) =>
        require("node:util").isDeepStrictEqual(call.arguments, ["reservation", ["project-b"]]),
      ),
    );
  });

  it("drains existing window operations before refreshing and destroying the outgoing documents", async () => {
    const fixture = buildController();
    const started = Promise.withResolvers(),
      finish = Promise.withResolvers();
    fixture.workspace.whenWindowOperationsIdle = async () => {
      started.resolve();
      await finish.promise;
    };
    const transition = fixture.controller.setState(["project-b"]);
    await started.promise;
    assert.equal(fixture.workspace.clear.mock.callCount(), 0);
    fixture.workspace.items.push("edit completed during window operation");
    finish.resolve();
    assert.equal(await transition, true);
    assert.deepEqual(fixture.saveState.mock.calls.at(-1).arguments[1].workspace.items, [
      "outgoing-editor",
      "edit completed during window operation",
    ]);
  });

  it("releases the transition gate without tearing down when the synchronous refresh fails", async (t) => {
    const fixture = buildController();
    const dispose = t.mock.fn();
    fixture.workspace.beginProjectStateChange = () => ({ dispose });
    const failure = new Error("Document changed during snapshot preparation");
    fixture.serializeCurrent.mock.mockImplementation(() => {
      throw failure;
    });
    await assert.rejects(
      fixture.controller.setState(["project-b"]),
      (thrown) => thrown === failure,
    );
    assert.equal(fixture.workspace.clear.mock.callCount(), 0);
    assert.equal(fixture.restoreState.mock.callCount(), 0);
    assert.equal(dispose.mock.callCount(), 1);
    assert.ok(
      fixture.releaseReservation.mock.calls.some((call) =>
        require("node:util").isDeepStrictEqual(call.arguments, ["reservation", ["project-b"]]),
      ),
    );
  });

  it("defers automatic saves until the incoming session is fully restored", async () => {
    const fixture = buildController();
    const restoring = Promise.withResolvers();
    const finish = Promise.withResolvers();
    const snapshots = [];
    fixture.saveState.mock.mockImplementation(async () => {
      snapshots.push({ paths: fixture.project.getPaths(), items: fixture.workspace.items.slice() });
    });
    fixture.restoreState.mock.mockImplementation(async (state) => {
      restoring.resolve();
      await finish.promise;
      fixture.applyState(state);
    });
    const transition = fixture.controller.setState(["project-b"]);
    await restoring.promise;
    const save = fixture.controller.saveState({ isUnloading: false });
    await Promise.resolve();
    assert.equal(snapshots.length, 2);
    finish.resolve();
    await transition;
    await save;
    assert.deepEqual(snapshots.at(-1), { paths: ["project-b"], items: ["project-b/editor"] });
  });

  it("persists the exact detached outgoing snapshot retained for rollback", async () => {
    const fixture = buildController();
    const outgoing = fixture.serialize();
    fixture.serialize.mock.mockImplementation(() => outgoing);
    fixture.serializeCurrent.mock.mockImplementation(() => outgoing);
    fixture.restoreState.mock.mockImplementation(async (state) => {
      if (state.project.paths[0] === "project-b") throw new Error("Incoming failed");
      fixture.applyState(state);
    });
    await assert.rejects(fixture.controller.setState(["project-b"]), {
      message: "Incoming failed",
    });
    assert.equal(fixture.serialize.mock.callCount(), 2);
    assert.deepEqual(fixture.saveState.mock.calls.at(-1).arguments.slice(0, 2), [
      { isUnloading: true },
      outgoing,
    ]);
    assert.equal(fixture.restoreState.mock.calls.at(-1).arguments[0], outgoing);
  });

  it("persists a new immutable text root captured after the first outgoing write", async () => {
    const { PieceTree } = require("../../../src/text/model/text-model");
    const fixture = buildController();
    const outgoing = fixture.serialize();
    const first = { ...outgoing, text: new PieceTree("before") };
    const latest = { ...outgoing, text: new PieceTree("after") };
    fixture.serialize.mock.mockImplementation(() => first);
    fixture.serializeCurrent.mock.mockImplementation(() => latest);
    await fixture.controller.setState(["project-b"]);
    const written = fixture.saveState.mock.calls
      .map((call) => call.arguments)
      .map((args) => args[1]);
    assert.ok(written.includes(first));
    assert.ok(written.includes(latest));
    assert.ok(written.indexOf(latest) > written.indexOf(first));
  });

  it("keeps the original documents open if persisting their latest edit fails", async (t) => {
    const fixture = buildController();
    const failure = new Error("Cannot save the last edit");
    const release = t.mock.fn();
    fixture.workspace.beginProjectStateChange = () => ({ dispose: release });
    fixture.saveState.mock.mockImplementation(async (_options, state) => {
      if (!state) return;
      if (state.workspace.items[0] === "last edit") throw failure;
      fixture.workspace.items[0] = "last edit";
    });

    await assert.rejects(
      fixture.controller.setState(["project-b"]),
      (thrown) => thrown === failure,
    );
    assert.deepEqual(fixture.workspace.items, ["last edit"]);
    assert.equal(fixture.workspace.clear.mock.callCount(), 0);
    assert.equal(fixture.restoreState.mock.callCount(), 0);
    assert.equal(fixture.project.destroyUnretainedBuffers.mock.callCount(), 0);
    assert.deepEqual(
      fixture.releaseReservation.mock.calls.map((call) => call.arguments),
      [["reservation", ["project-b"]]],
    );
    assert.equal(release.mock.callCount(), 1);
    expectOutgoingConfig(fixture.config);
  });

  it("waits for a move started during persistence and rechecks edits made during the retry", async () => {
    const fixture = buildController();
    const entered = Promise.withResolvers();
    const finish = Promise.withResolvers();
    let moving = false;
    fixture.workspace.hasPendingFileMoves = () => moving;
    fixture.workspace.whenFileMovesSettled = async () => {
      entered.resolve();
      await finish.promise;
      fixture.workspace.items[0] = "renamed";
      moving = false;
    };
    const writes = [];
    fixture.saveState.mock.mockImplementation(async (_options, state) => {
      if (!state) return;
      writes.push(state.workspace.items[0]);
      if (writes.length === 1) moving = true;
      if (writes.length === 2) fixture.workspace.items[0] = "edited after rename";
    });
    const transition = fixture.controller.setState(["project-b"]);
    try {
      await Promise.race([entered.promise, transition]);
      assert.equal(fixture.workspace.clear.mock.callCount(), 0);
    } finally {
      finish.resolve();
    }
    assert.equal(await transition, true);
    assert.deepEqual(writes, ["outgoing-editor", "renamed", "edited after rename"]);
    assert.equal(fixture.workspace.clear.mock.callCount(), 1);
  });

  it("stops a continuously changing checkpoint before teardown and allows a later switch", async () => {
    const fixture = buildController();
    let revision = 0;
    fixture.saveState.mock.mockImplementation(async (_options, state) => {
      if (state) fixture.workspace.items[0] = `unsaved ${++revision}`;
    });
    const error = await rejectionOf(fixture.controller.setState(["project-b"]));
    assert.equal(error.code, "STATE_SNAPSHOT_CHANGED");
    assert.equal(revision, 3);
    assert.deepEqual(fixture.workspace.items, ["unsaved 3"]);
    assert.equal(fixture.workspace.clear.mock.callCount(), 0);
    assert.equal(fixture.restoreState.mock.callCount(), 0);
    fixture.saveState.mock.mockImplementation(async () => undefined);
    assert.equal(await fixture.controller.setState(["project-b"]), true);
    assert.deepEqual(fixture.saveState.mock.calls.at(-1).arguments[1].workspace.items, [
      "unsaved 3",
    ]);
  });

  it("prevents a queued project switch from saving an incomplete rollback", async () => {
    const fixture = buildController();
    fixture.restoreState.mock.mockImplementation(async () => {
      throw new Error("Cannot restore documents");
    });
    const first = rejectionOf(fixture.controller.setState(["project-b"]));
    const queued = rejectionOf(fixture.controller.setState(["project-c"]));
    await first;
    assert.equal((await queued).message, "Session recovery must complete before saving");
    assert.equal(fixture.saveState.mock.callCount(), 2);
    assert.equal(fixture.workspace.confirmClose.mock.callCount(), 1);
    assert.equal(fixture.loadProjectState.mock.callCount(), 1);
    assert.deepEqual(fixture.saveState.mock.calls.at(-1).arguments[1].workspace.items, [
      "outgoing-editor",
    ]);
  });

  it("refuses automatic saves after an incomplete rollback", async () => {
    const fixture = buildController();
    fixture.restoreState.mock.mockImplementation(async () => {
      throw new Error("Cannot restore documents");
    });
    await assert.rejects(fixture.controller.setState(["project-b"]));
    const writes = fixture.saveState.mock.callCount();
    await assert.rejects(fixture.controller.saveState(), {
      message: "Session recovery must complete before saving",
    });
    assert.equal(fixture.saveState.mock.callCount(), writes);
  });

  it("guards a pending save against a reset before the durable write", async () => {
    const fixture = buildController();
    const started = Promise.withResolvers();
    const finish = Promise.withResolvers();
    let writes = 0;
    fixture.saveState.mock.mockImplementation(async (_options, _snapshot, assertCurrent) => {
      started.resolve();
      await finish.promise;
      assertCurrent();
      writes++;
    });
    const saving = rejectionOf(fixture.controller.saveState());
    await started.promise;
    fixture.controller.reset();
    finish.resolve();
    assert.equal((await saving).code, "ABORT_ERR");
    assert.equal(writes, 0);
  });

  it("does not poison saves in a new generation when an obsolete rollback is cancelled", async () => {
    const fixture = buildController();
    const rollbackStarted = Promise.withResolvers();
    const finish = Promise.withResolvers();
    fixture.controller.switchProjectStorage = async (paths) => {
      if (paths[0] === "project-a") {
        rollbackStarted.resolve();
        await finish.promise;
      }
    };
    fixture.restoreState.mock.mockImplementation(async () => {
      throw new Error("Incoming failed");
    });
    const transition = rejectionOf(fixture.controller.setState(["project-b"]));
    await rollbackStarted.promise;
    fixture.controller.reset();
    finish.resolve();
    assert.equal((await transition).code, "ABORT_ERR");
    assert.equal(fixture.controller.recoveryFailed, false);
    await assert.doesNotReject(fixture.controller.saveState());
  });

  it("preserves the original restoration error when rollback and release succeed", async () => {
    const fixture = buildController();
    const original = new Error("Incoming restore failed");
    let restoration = 0;
    fixture.restoreState.mock.mockImplementation(async (state) => {
      if (++restoration === 1) throw original;
      fixture.applyState(state);
    });

    assert.equal(await rejectionOf(fixture.controller.setState(["project-b"])), original);
    assert.deepEqual(fixture.project.getPaths(), ["project-a"]);
    assert.deepEqual(fixture.workspace.items, ["outgoing-editor"]);
    expectOutgoingConfig(fixture.config);
  });

  for (const rollbackFailure of ["clear", "restore"]) {
    it(`restores configuration and preserves both errors when rollback ${rollbackFailure} fails`, async () => {
      const fixture = buildController();
      const original = new Error("Incoming restore failed");
      const rollback = new Error("Outgoing rollback failed");
      let restoration = 0;
      fixture.restoreState.mock.mockImplementation(async () => {
        if (++restoration === 1) throw original;
        throw rollback;
      });
      if (rollbackFailure === "clear") {
        let clearing = 0;
        fixture.workspace.clear.mock.mockImplementation(async () => {
          if (++clearing === 2) throw rollback;
          fixture.workspace.items = [];
        });
      }

      const error = await rejectionOf(fixture.controller.setState(["project-b"]));

      assert.equal(error instanceof AggregateError, true);
      assert.deepEqual(error.errors, [original, rollback]);
      assert.equal(error.cause, original);
      assert.equal(fixture.config.resetProjectSettings.mock.callCount(), 1);
      expectOutgoingConfig(fixture.config);
    });
  }

  it("retains an original AggregateError while combining rollback, config, and release failures", async () => {
    const fixture = buildController();
    const original = new AggregateError([new Error("Package restore failed")], "Incoming failed");
    const rollback = new Error("Rollback failed");
    const config = new Error("Config reset failed");
    const release = new Error("Reservation release failed");
    let restoration = 0;
    fixture.restoreState.mock.mockImplementation(async () => {
      throw ++restoration === 1 ? original : rollback;
    });
    fixture.config.resetProjectSettings.mock.mockImplementation(() => {
      throw config;
    });
    fixture.releaseReservation.mock.mockImplementation(async () => {
      throw release;
    });

    const error = await rejectionOf(fixture.controller.setState(["project-b"]));

    assert.equal(error instanceof AggregateError, true);
    assert.deepEqual(error.errors, [original, rollback, config, release]);
    assert.equal(error.errors[0], original);
    assert.equal(error.cause, original);
    assert.equal(fixture.config.resetProjectSettings.mock.callCount(), 1);
  });

  it("preserves the original restoration error alongside a reservation release failure", async () => {
    const fixture = buildController();
    const original = new Error("Incoming restore failed");
    const release = new Error("Reservation release failed");
    let restoration = 0;
    fixture.restoreState.mock.mockImplementation(async (state) => {
      if (++restoration === 1) throw original;
      fixture.applyState(state);
    });
    fixture.releaseReservation.mock.mockImplementation(async () => {
      throw release;
    });

    const error = await rejectionOf(fixture.controller.setState(["project-b"]));

    assert.deepEqual(error.errors, [original, release]);
    assert.equal(error.cause, original);
    expectOutgoingConfig(fixture.config);
  });

  it("rejects a failed release after a successful transition without undoing the restored project", async () => {
    const fixture = buildController();
    const release = new Error("Reservation release failed");
    fixture.releaseReservation.mock.mockImplementation(async () => {
      throw release;
    });

    assert.equal(await rejectionOf(fixture.controller.setState(["project-b"])), release);
    assert.deepEqual(fixture.project.getPaths(), ["project-b"]);
    assert.deepEqual(fixture.workspace.items, ["project-b/editor"]);
    assert.equal(fixture.restoreState.mock.callCount(), 1);
  });

  it("keeps new requests behind an invalidated load, releases its late reservation, and skips old queued requests", async () => {
    const fixture = buildController();
    const loadStarted = Promise.withResolvers();
    const lateLoad = Promise.withResolvers();
    fixture.loadProjectState.mock.mockImplementation(async (paths) => ({
      state: fixture.stateFor(paths),
      reservationId: null,
    }));
    fixture.loadProjectState.mock.mockImplementationOnce(() => {
      loadStarted.resolve();
      return lateLoad.promise;
    });
    const first = rejectionOf(fixture.controller.setState(["project-b"]));
    await loadStarted.promise;
    const oldQueued = rejectionOf(fixture.controller.setState(["project-c"]));
    fixture.controller.reset();
    const requestedPaths = ["project-d"];
    const current = fixture.controller.setState(requestedPaths);
    requestedPaths[0] = "mutated-after-enqueue";
    await Promise.resolve();
    assert.equal(fixture.loadProjectState.mock.callCount(), 1);
    lateLoad.resolve({ state: fixture.stateFor(["project-b"]), reservationId: "late-reservation" });

    assert.equal((await first).code, "ABORT_ERR");
    assert.equal((await oldQueued).code, "ABORT_ERR");
    assert.equal(await current, true);
    assert.ok(
      fixture.releaseReservation.mock.calls.some((call) =>
        require("node:util").isDeepStrictEqual(call.arguments, ["late-reservation", ["project-b"]]),
      ),
    );
    assert.equal(fixture.loadProjectState.mock.callCount(), 2);
    assert.deepEqual(
      fixture.restoreState.mock.calls
        .map((call) => call.arguments)
        .map(([state]) => state.project.paths),
      [["project-d"]],
    );
    assert.deepEqual(fixture.project.getPaths(), ["project-d"]);
  });

  it("rejects in-flight, queued, and future requests after destroy while releasing a late reservation", async () => {
    const fixture = buildController();
    const loadStarted = Promise.withResolvers();
    const lateLoad = Promise.withResolvers();
    fixture.loadProjectState.mock.mockImplementation(() => {
      loadStarted.resolve();
      return lateLoad.promise;
    });
    const first = rejectionOf(fixture.controller.setState(["project-b"]));
    await loadStarted.promise;
    const queued = rejectionOf(fixture.controller.setState(["project-c"]));
    fixture.controller.destroy();
    fixture.controller.reset();
    const future = rejectionOf(fixture.controller.setState(["project-d"]));
    lateLoad.resolve({ state: fixture.stateFor(["project-b"]), reservationId: "late-reservation" });

    for (const outcome of [first, queued, future]) assert.equal((await outcome).code, "ABORT_ERR");
    assert.ok(
      fixture.releaseReservation.mock.calls.some((call) =>
        require("node:util").isDeepStrictEqual(call.arguments, ["late-reservation", ["project-b"]]),
      ),
    );
    assert.equal(fixture.loadProjectState.mock.callCount(), 1);
    assert.equal(fixture.workspace.clear.mock.callCount(), 0);
    assert.equal(fixture.restoreState.mock.callCount(), 0);
    assert.deepEqual(fixture.project.getPaths(), ["project-a"]);
    expectOutgoingConfig(fixture.config);
  });

  for (const stage of ["saveState", "confirmClose", "loadProjectState"]) {
    it(`reports cancellation when pending ${stage} rejects after reset`, async () => {
      const fixture = buildController();
      const stageStarted = Promise.withResolvers();
      const pendingStage = Promise.withResolvers();
      const operation = stage === "confirmClose" ? fixture.workspace.confirmClose : fixture[stage];
      operation.mock.mockImplementation(() => {
        stageStarted.resolve();
        return pendingStage.promise;
      });
      const transition = rejectionOf(fixture.controller.setState(["project-b"]));
      await stageStarted.promise;
      fixture.controller.reset();
      pendingStage.reject(new Error("Obsolete operation failed"));

      assert.equal((await transition).code, "ABORT_ERR");
      assert.equal(fixture.workspace.clear.mock.callCount(), 0);
      assert.equal(fixture.restoreState.mock.callCount(), 0);
      assert.deepEqual(fixture.project.getPaths(), ["project-a"]);
      expectOutgoingConfig(fixture.config);
    });
  }

  it("does not roll an old transition back into the new generation after reset during restore", async () => {
    const fixture = buildController();
    const restoreStarted = Promise.withResolvers();
    const restoring = Promise.withResolvers();
    fixture.restoreState.mock.mockImplementation(() => {
      restoreStarted.resolve();
      return restoring.promise;
    });
    const transition = rejectionOf(fixture.controller.setState(["project-b"]));
    await restoreStarted.promise;
    fixture.controller.reset();
    fixture.project.paths = ["project-c"];
    fixture.workspace.items = ["new-generation-editor"];
    fixture.config.projectFile = "project-c/project.json";
    fixture.config.projectSettings = { generation: "current" };
    restoring.reject(new Error("Obsolete restoration failed"));

    assert.equal((await transition).code, "ABORT_ERR");
    assert.equal(fixture.workspace.clear.mock.callCount(), 1);
    assert.equal(fixture.restoreState.mock.callCount(), 1);
    assert.equal(fixture.config.resetProjectSettings.mock.callCount(), 0);
    assert.deepEqual(fixture.project.getPaths(), ["project-c"]);
    assert.deepEqual(fixture.workspace.items, ["new-generation-editor"]);
    assert.deepEqual(fixture.config.projectSettings, { generation: "current" });
    assert.equal(fixture.config.projectFile, "project-c/project.json");
  });

  it("rejects an invalidated transition after its pending reservation release finishes", async () => {
    const fixture = buildController();
    const releaseStarted = Promise.withResolvers();
    const releasing = Promise.withResolvers();
    fixture.releaseReservation.mock.mockImplementation(() => {
      releaseStarted.resolve();
      return releasing.promise;
    });
    const transition = rejectionOf(fixture.controller.setState(["project-b"]));
    await releaseStarted.promise;
    fixture.controller.reset();
    fixture.project.paths = ["project-c"];
    fixture.workspace.items = ["new-generation-editor"];
    releasing.resolve();

    assert.equal((await transition).code, "ABORT_ERR");
    assert.equal(fixture.releaseReservation.mock.callCount(), 1);
    assert.equal(fixture.restoreState.mock.callCount(), 1);
    assert.equal(fixture.config.resetProjectSettings.mock.callCount(), 0);
    assert.deepEqual(fixture.project.getPaths(), ["project-c"]);
    assert.deepEqual(fixture.workspace.items, ["new-generation-editor"]);
  });
});
