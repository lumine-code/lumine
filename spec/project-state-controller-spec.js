const ProjectStateController = require("../src/project-state-controller");

describe("ProjectStateController", () => {
  const deferred = () => {
    let resolve, reject;
    const promise = new Promise((resolvePromise, rejectPromise) => {
      resolve = resolvePromise;
      reject = rejectPromise;
    });
    return { promise, resolve, reject };
  };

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
      destroyUnretainedBuffers: jasmine.createSpy("destroyUnretainedBuffers"),
      emitWillChangeState: jasmine.createSpy("emitWillChangeState"),
      restoredBufferAliases: new Map(),
    };
    project.setPaths = jasmine.createSpy("setPaths").and.callFake((paths) => {
      project.paths = paths.slice();
    });
    const workspace = {
      items: ["outgoing-editor"],
      confirmClose: jasmine.createSpy("confirmClose").and.returnValue(Promise.resolve(true)),
      open: jasmine.createSpy("open").and.returnValue(Promise.resolve()),
    };
    workspace.clear = jasmine.createSpy("clear").and.callFake(async () => {
      workspace.items = [];
    });
    workspace.prepareToClear = jasmine.createSpy("prepareToClear").and.callFake(async () => ({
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
    config.clearProjectSettings = jasmine.createSpy("clearProjectSettings").and.callFake(() => {
      config.projectFile = null;
      config.projectSettings = {};
      config.scopedSettings = {};
    });
    config.resetProjectSettings = jasmine
      .createSpy("resetProjectSettings")
      .and.callFake((settings, projectFile) => {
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
        restoreDocumentStates: jasmine
          .createSpy("restoreDocumentStates")
          .and.returnValue(Promise.resolve()),
      },
      saveState: jasmine.createSpy("saveState").and.returnValue(Promise.resolve()),
      serialize: jasmine.createSpy("serialize").and.callFake(() => ({
        project: { paths: project.getPaths() },
        workspace: { items: workspace.items.slice() },
        documentStates: {},
      })),
      serializeCurrent: jasmine.createSpy("serializeCurrent").and.callFake(() => ({
        project: { paths: project.getPaths() },
        workspace: { items: workspace.items.slice() },
        documentStates: {},
      })),
      loadProjectState: jasmine.createSpy("loadProjectState").and.callFake(async (paths) => ({
        state: stateFor(paths),
        reservationId: "reservation",
      })),
      restoreState: jasmine
        .createSpy("restoreState")
        .and.callFake(async (state) => applyState(state)),
      releaseReservation: jasmine
        .createSpy("releaseReservation")
        .and.returnValue(Promise.resolve()),
      isAvailable: jasmine.createSpy("isAvailable").and.returnValue(true),
    };
    return {
      ...dependencies,
      applyState,
      stateFor,
      controller: new ProjectStateController(dependencies),
    };
  }

  function expectOutgoingConfig(config) {
    expect(config.projectFile).toBe("project-a/project.json");
    expect(config.projectSettings).toEqual({ editor: { tabLength: 7 } });
    expect(config.scopedSettings).toEqual({ ".source.js": { editor: { tabLength: 5 } } });
  }

  it("stops before teardown when a transition observer retires the generation", async () => {
    const fixture = buildController();
    fixture.project.emitWillChangeState.and.callFake(() => fixture.controller.reset());
    expect((await rejectionOf(fixture.controller.setState(["project-b"]))).code).toBe("ABORT_ERR");
    expect(fixture.workspace.clear).not.toHaveBeenCalled();
    expect(fixture.project.getPaths()).toEqual(["project-a"]);
    expect(fixture.releaseReservation).toHaveBeenCalledWith("reservation", ["project-b"]);
  });

  it("drains existing window operations before refreshing and destroying the outgoing documents", async () => {
    const fixture = buildController();
    const started = deferred(),
      finish = deferred();
    fixture.workspace.whenWindowOperationsIdle = async () => {
      started.resolve();
      await finish.promise;
    };
    const transition = fixture.controller.setState(["project-b"]);
    await started.promise;
    expect(fixture.workspace.clear).not.toHaveBeenCalled();
    fixture.workspace.items.push("edit completed during window operation");
    finish.resolve();
    expect(await transition).toBe(true);
    expect(fixture.saveState.calls.mostRecent().args[1].workspace.items).toEqual([
      "outgoing-editor",
      "edit completed during window operation",
    ]);
  });

  it("releases the transition gate without tearing down when the synchronous refresh fails", async () => {
    const fixture = buildController();
    const dispose = jasmine.createSpy("releaseTransitionGate");
    fixture.workspace.beginProjectStateChange = () => ({ dispose });
    const failure = new Error("Document changed during snapshot preparation");
    fixture.serializeCurrent.and.throwError(failure);
    await expectAsync(fixture.controller.setState(["project-b"])).toBeRejectedWith(failure);
    expect(fixture.workspace.clear).not.toHaveBeenCalled();
    expect(fixture.restoreState).not.toHaveBeenCalled();
    expect(dispose).toHaveBeenCalledTimes(1);
    expect(fixture.releaseReservation).toHaveBeenCalledWith("reservation", ["project-b"]);
  });

  it("defers automatic saves until the incoming session is fully restored", async () => {
    const fixture = buildController();
    const restoring = deferred();
    const finish = deferred();
    const snapshots = [];
    fixture.saveState.and.callFake(async () => {
      snapshots.push({ paths: fixture.project.getPaths(), items: fixture.workspace.items.slice() });
    });
    fixture.restoreState.and.callFake(async (state) => {
      restoring.resolve();
      await finish.promise;
      fixture.applyState(state);
    });
    const transition = fixture.controller.setState(["project-b"]);
    await restoring.promise;
    const save = fixture.controller.saveState({ isUnloading: false });
    await Promise.resolve();
    expect(snapshots.length).toBe(2);
    finish.resolve();
    await transition;
    await save;
    expect(snapshots.at(-1)).toEqual({ paths: ["project-b"], items: ["project-b/editor"] });
  });

  it("persists the exact detached outgoing snapshot retained for rollback", async () => {
    const fixture = buildController();
    const outgoing = fixture.serialize();
    fixture.serialize.and.returnValue(outgoing);
    fixture.serializeCurrent.and.returnValue(outgoing);
    fixture.restoreState.and.callFake(async (state) => {
      if (state.project.paths[0] === "project-b") throw new Error("Incoming failed");
      fixture.applyState(state);
    });
    await expectAsync(fixture.controller.setState(["project-b"])).toBeRejectedWithError(
      "Incoming failed",
    );
    expect(fixture.serialize).toHaveBeenCalledTimes(2);
    expect(fixture.saveState.calls.mostRecent().args.slice(0, 2)).toEqual([
      { isUnloading: true },
      outgoing,
    ]);
    expect(fixture.restoreState.calls.mostRecent().args[0]).toBe(outgoing);
  });

  it("persists a new immutable text root captured after the first outgoing write", async () => {
    const { PieceTree } = require("../src/text-model");
    const fixture = buildController();
    const outgoing = fixture.serialize();
    const first = { ...outgoing, text: new PieceTree("before") };
    const latest = { ...outgoing, text: new PieceTree("after") };
    fixture.serialize.and.returnValue(first);
    fixture.serializeCurrent.and.returnValue(latest);
    await fixture.controller.setState(["project-b"]);
    const written = fixture.saveState.calls.allArgs().map((args) => args[1]);
    expect(written).toContain(first);
    expect(written).toContain(latest);
    expect(written.indexOf(latest)).toBeGreaterThan(written.indexOf(first));
  });

  it("keeps the original documents open if persisting their latest edit fails", async () => {
    const fixture = buildController();
    const failure = new Error("Cannot save the last edit");
    const release = jasmine.createSpy("release");
    fixture.workspace.beginProjectStateChange = () => ({ dispose: release });
    fixture.saveState.and.callFake(async (_options, state) => {
      if (!state) return;
      if (state.workspace.items[0] === "last edit") throw failure;
      fixture.workspace.items[0] = "last edit";
    });

    await expectAsync(fixture.controller.setState(["project-b"])).toBeRejectedWith(failure);
    expect(fixture.workspace.items).toEqual(["last edit"]);
    expect(fixture.workspace.clear).not.toHaveBeenCalled();
    expect(fixture.restoreState).not.toHaveBeenCalled();
    expect(fixture.project.destroyUnretainedBuffers).not.toHaveBeenCalled();
    expect(fixture.releaseReservation).toHaveBeenCalledOnceWith("reservation", ["project-b"]);
    expect(release).toHaveBeenCalledTimes(1);
    expectOutgoingConfig(fixture.config);
  });

  it("waits for a move started during persistence and rechecks edits made during the retry", async () => {
    const fixture = buildController();
    const entered = deferred();
    const finish = deferred();
    let moving = false;
    fixture.workspace.hasPendingFileMoves = () => moving;
    fixture.workspace.whenFileMovesSettled = async () => {
      entered.resolve();
      await finish.promise;
      fixture.workspace.items[0] = "renamed";
      moving = false;
    };
    const writes = [];
    fixture.saveState.and.callFake(async (_options, state) => {
      if (!state) return;
      writes.push(state.workspace.items[0]);
      if (writes.length === 1) moving = true;
      if (writes.length === 2) fixture.workspace.items[0] = "edited after rename";
    });
    const transition = fixture.controller.setState(["project-b"]);
    try {
      await Promise.race([entered.promise, transition]);
      expect(fixture.workspace.clear).not.toHaveBeenCalled();
    } finally {
      finish.resolve();
    }
    expect(await transition).toBeTrue();
    expect(writes).toEqual(["outgoing-editor", "renamed", "edited after rename"]);
    expect(fixture.workspace.clear).toHaveBeenCalledTimes(1);
  });

  it("stops a continuously changing checkpoint before teardown and allows a later switch", async () => {
    const fixture = buildController();
    let revision = 0;
    fixture.saveState.and.callFake(async (_options, state) => {
      if (state) fixture.workspace.items[0] = `unsaved ${++revision}`;
    });
    const error = await rejectionOf(fixture.controller.setState(["project-b"]));
    expect(error.code).toBe("STATE_SNAPSHOT_CHANGED");
    expect(revision).toBe(3);
    expect(fixture.workspace.items).toEqual(["unsaved 3"]);
    expect(fixture.workspace.clear).not.toHaveBeenCalled();
    expect(fixture.restoreState).not.toHaveBeenCalled();
    fixture.saveState.and.resolveTo();
    expect(await fixture.controller.setState(["project-b"])).toBeTrue();
    expect(fixture.saveState.calls.mostRecent().args[1].workspace.items).toEqual(["unsaved 3"]);
  });

  it("prevents a queued project switch from saving an incomplete rollback", async () => {
    const fixture = buildController();
    fixture.restoreState.and.rejectWith(new Error("Cannot restore documents"));
    const first = rejectionOf(fixture.controller.setState(["project-b"]));
    const queued = rejectionOf(fixture.controller.setState(["project-c"]));
    await first;
    expect((await queued).message).toBe("Session recovery must complete before saving");
    expect(fixture.saveState).toHaveBeenCalledTimes(2);
    expect(fixture.workspace.confirmClose).toHaveBeenCalledTimes(1);
    expect(fixture.loadProjectState).toHaveBeenCalledTimes(1);
    expect(fixture.saveState.calls.mostRecent().args[1].workspace.items).toEqual([
      "outgoing-editor",
    ]);
  });

  it("refuses automatic saves after an incomplete rollback", async () => {
    const fixture = buildController();
    fixture.restoreState.and.rejectWith(new Error("Cannot restore documents"));
    await expectAsync(fixture.controller.setState(["project-b"])).toBeRejected();
    const writes = fixture.saveState.calls.count();
    await expectAsync(fixture.controller.saveState()).toBeRejectedWithError(
      "Session recovery must complete before saving",
    );
    expect(fixture.saveState.calls.count()).toBe(writes);
  });

  it("guards a pending save against a reset before the durable write", async () => {
    const fixture = buildController();
    const started = deferred();
    const finish = deferred();
    let writes = 0;
    fixture.saveState.and.callFake(async (_options, _snapshot, assertCurrent) => {
      started.resolve();
      await finish.promise;
      assertCurrent();
      writes++;
    });
    const saving = rejectionOf(fixture.controller.saveState());
    await started.promise;
    fixture.controller.reset();
    finish.resolve();
    expect((await saving).code).toBe("ABORT_ERR");
    expect(writes).toBe(0);
  });

  it("does not poison saves in a new generation when an obsolete rollback is cancelled", async () => {
    const fixture = buildController();
    const rollbackStarted = deferred();
    const finish = deferred();
    fixture.controller.switchProjectStorage = async (paths) => {
      if (paths[0] === "project-a") {
        rollbackStarted.resolve();
        await finish.promise;
      }
    };
    fixture.restoreState.and.rejectWith(new Error("Incoming failed"));
    const transition = rejectionOf(fixture.controller.setState(["project-b"]));
    await rollbackStarted.promise;
    fixture.controller.reset();
    finish.resolve();
    expect((await transition).code).toBe("ABORT_ERR");
    expect(fixture.controller.recoveryFailed).toBe(false);
    await expectAsync(fixture.controller.saveState()).toBeResolved();
  });

  it("preserves the original restoration error when rollback and release succeed", async () => {
    const fixture = buildController();
    const original = new Error("Incoming restore failed");
    let restoration = 0;
    fixture.restoreState.and.callFake(async (state) => {
      if (++restoration === 1) throw original;
      fixture.applyState(state);
    });

    expect(await rejectionOf(fixture.controller.setState(["project-b"]))).toBe(original);
    expect(fixture.project.getPaths()).toEqual(["project-a"]);
    expect(fixture.workspace.items).toEqual(["outgoing-editor"]);
    expectOutgoingConfig(fixture.config);
  });

  for (const rollbackFailure of ["clear", "restore"]) {
    it(`restores configuration and preserves both errors when rollback ${rollbackFailure} fails`, async () => {
      const fixture = buildController();
      const original = new Error("Incoming restore failed");
      const rollback = new Error("Outgoing rollback failed");
      let restoration = 0;
      fixture.restoreState.and.callFake(async () => {
        if (++restoration === 1) throw original;
        throw rollback;
      });
      if (rollbackFailure === "clear") {
        let clearing = 0;
        fixture.workspace.clear.and.callFake(async () => {
          if (++clearing === 2) throw rollback;
          fixture.workspace.items = [];
        });
      }

      const error = await rejectionOf(fixture.controller.setState(["project-b"]));

      expect(error instanceof AggregateError).toBe(true);
      expect(error.errors).toEqual([original, rollback]);
      expect(error.cause).toBe(original);
      expect(fixture.config.resetProjectSettings).toHaveBeenCalledTimes(1);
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
    fixture.restoreState.and.callFake(async () => {
      throw ++restoration === 1 ? original : rollback;
    });
    fixture.config.resetProjectSettings.and.throwError(config);
    fixture.releaseReservation.and.callFake(async () => {
      throw release;
    });

    const error = await rejectionOf(fixture.controller.setState(["project-b"]));

    expect(error instanceof AggregateError).toBe(true);
    expect(error.errors).toEqual([original, rollback, config, release]);
    expect(error.errors[0]).toBe(original);
    expect(error.cause).toBe(original);
    expect(fixture.config.resetProjectSettings).toHaveBeenCalledTimes(1);
  });

  it("preserves the original restoration error alongside a reservation release failure", async () => {
    const fixture = buildController();
    const original = new Error("Incoming restore failed");
    const release = new Error("Reservation release failed");
    let restoration = 0;
    fixture.restoreState.and.callFake(async (state) => {
      if (++restoration === 1) throw original;
      fixture.applyState(state);
    });
    fixture.releaseReservation.and.callFake(async () => {
      throw release;
    });

    const error = await rejectionOf(fixture.controller.setState(["project-b"]));

    expect(error.errors).toEqual([original, release]);
    expect(error.cause).toBe(original);
    expectOutgoingConfig(fixture.config);
  });

  it("rejects a failed release after a successful transition without undoing the restored project", async () => {
    const fixture = buildController();
    const release = new Error("Reservation release failed");
    fixture.releaseReservation.and.callFake(async () => {
      throw release;
    });

    expect(await rejectionOf(fixture.controller.setState(["project-b"]))).toBe(release);
    expect(fixture.project.getPaths()).toEqual(["project-b"]);
    expect(fixture.workspace.items).toEqual(["project-b/editor"]);
    expect(fixture.restoreState).toHaveBeenCalledTimes(1);
  });

  it("keeps new requests behind an invalidated load, releases its late reservation, and skips old queued requests", async () => {
    const fixture = buildController();
    const loadStarted = deferred();
    const lateLoad = deferred();
    fixture.loadProjectState.and.callFake((paths) => {
      if (fixture.loadProjectState.calls.count() === 1) {
        loadStarted.resolve();
        return lateLoad.promise;
      }
      return Promise.resolve({ state: fixture.stateFor(paths), reservationId: null });
    });
    const first = rejectionOf(fixture.controller.setState(["project-b"]));
    await loadStarted.promise;
    const oldQueued = rejectionOf(fixture.controller.setState(["project-c"]));
    fixture.controller.reset();
    const requestedPaths = ["project-d"];
    const current = fixture.controller.setState(requestedPaths);
    requestedPaths[0] = "mutated-after-enqueue";
    await Promise.resolve();
    expect(fixture.loadProjectState).toHaveBeenCalledTimes(1);
    lateLoad.resolve({ state: fixture.stateFor(["project-b"]), reservationId: "late-reservation" });

    expect((await first).code).toBe("ABORT_ERR");
    expect((await oldQueued).code).toBe("ABORT_ERR");
    expect(await current).toBe(true);
    expect(fixture.releaseReservation).toHaveBeenCalledWith("late-reservation", ["project-b"]);
    expect(fixture.loadProjectState).toHaveBeenCalledTimes(2);
    expect(fixture.restoreState.calls.allArgs().map(([state]) => state.project.paths)).toEqual([
      ["project-d"],
    ]);
    expect(fixture.project.getPaths()).toEqual(["project-d"]);
  });

  it("rejects in-flight, queued, and future requests after destroy while releasing a late reservation", async () => {
    const fixture = buildController();
    const loadStarted = deferred();
    const lateLoad = deferred();
    fixture.loadProjectState.and.callFake(() => {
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

    for (const outcome of [first, queued, future]) expect((await outcome).code).toBe("ABORT_ERR");
    expect(fixture.releaseReservation).toHaveBeenCalledWith("late-reservation", ["project-b"]);
    expect(fixture.loadProjectState).toHaveBeenCalledTimes(1);
    expect(fixture.workspace.clear).not.toHaveBeenCalled();
    expect(fixture.restoreState).not.toHaveBeenCalled();
    expect(fixture.project.getPaths()).toEqual(["project-a"]);
    expectOutgoingConfig(fixture.config);
  });

  for (const stage of ["saveState", "confirmClose", "loadProjectState"]) {
    it(`reports cancellation when pending ${stage} rejects after reset`, async () => {
      const fixture = buildController();
      const stageStarted = deferred();
      const pendingStage = deferred();
      const operation = stage === "confirmClose" ? fixture.workspace.confirmClose : fixture[stage];
      operation.and.callFake(() => {
        stageStarted.resolve();
        return pendingStage.promise;
      });
      const transition = rejectionOf(fixture.controller.setState(["project-b"]));
      await stageStarted.promise;
      fixture.controller.reset();
      pendingStage.reject(new Error("Obsolete operation failed"));

      expect((await transition).code).toBe("ABORT_ERR");
      expect(fixture.workspace.clear).not.toHaveBeenCalled();
      expect(fixture.restoreState).not.toHaveBeenCalled();
      expect(fixture.project.getPaths()).toEqual(["project-a"]);
      expectOutgoingConfig(fixture.config);
    });
  }

  it("does not roll an old transition back into the new generation after reset during restore", async () => {
    const fixture = buildController();
    const restoreStarted = deferred();
    const restoring = deferred();
    fixture.restoreState.and.callFake(() => {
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

    expect((await transition).code).toBe("ABORT_ERR");
    expect(fixture.workspace.clear).toHaveBeenCalledTimes(1);
    expect(fixture.restoreState).toHaveBeenCalledTimes(1);
    expect(fixture.config.resetProjectSettings).not.toHaveBeenCalled();
    expect(fixture.project.getPaths()).toEqual(["project-c"]);
    expect(fixture.workspace.items).toEqual(["new-generation-editor"]);
    expect(fixture.config.projectSettings).toEqual({ generation: "current" });
    expect(fixture.config.projectFile).toBe("project-c/project.json");
  });

  it("rejects an invalidated transition after its pending reservation release finishes", async () => {
    const fixture = buildController();
    const releaseStarted = deferred();
    const releasing = deferred();
    fixture.releaseReservation.and.callFake(() => {
      releaseStarted.resolve();
      return releasing.promise;
    });
    const transition = rejectionOf(fixture.controller.setState(["project-b"]));
    await releaseStarted.promise;
    fixture.controller.reset();
    fixture.project.paths = ["project-c"];
    fixture.workspace.items = ["new-generation-editor"];
    releasing.resolve();

    expect((await transition).code).toBe("ABORT_ERR");
    expect(fixture.releaseReservation).toHaveBeenCalledTimes(1);
    expect(fixture.restoreState).toHaveBeenCalledTimes(1);
    expect(fixture.config.resetProjectSettings).not.toHaveBeenCalled();
    expect(fixture.project.getPaths()).toEqual(["project-c"]);
    expect(fixture.workspace.items).toEqual(["new-generation-editor"]);
  });
});
