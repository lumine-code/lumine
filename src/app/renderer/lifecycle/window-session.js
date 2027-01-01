"use strict";

const { CompositeDisposable, Disposable } = require("@lumine-code/event-kit");
const {
  cloneSessionSnapshot,
  portableSessionSnapshot,
  sessionSnapshotsEqual,
} = require("../../../buffer/serialized-text");
const { getProjectStateKey } = require("../../../session/project/project-state-keys");
const {
  saveProjectSession,
  loadProjectSession,
} = require("../../../session/project/project-session-storage");
const ProjectStateController = require("../../../session/project/project-state-controller");
const SessionSaveScheduler = require("../../../session/save-scheduler");
const { awaitLifecycleCleanup, throwLifecycleErrors } = require("../../../base/lifecycle-errors");

const FINAL_CLOSE_SNAPSHOT = Symbol("final close snapshot");
const FINAL_CLOSE_SNAPSHOT_ATTEMPTS = 3;

// The renderer owns one session controller for the lifetime of the environment.
// Reset replaces its save scheduler and invalidates outstanding preparations.
class WindowSession {
  #env;
  resetting = 0;
  initialState = "ready";
  destroyed = false;
  storageReady = Promise.resolve();
  scheduler;

  constructor(env) {
    this.#env = env;
    this.controller = new ProjectStateController({
      project: env.project,
      workspace: env.workspace,
      config: env.config,
      packages: env.packages,
      saveState: (options, snapshot, assertCurrent) =>
        env.persistState(options, snapshot, assertCurrent),
      serialize: (options) => env.captureState({ ...options, retainTextSnapshots: true }),
      serializeCurrent: (options) =>
        cloneSessionSnapshot(env.serialize({ ...options, retainTextSnapshots: true })),
      loadProjectState: (projectPaths) => env.loadProjectState(projectPaths),
      restoreState: (state, options, assertCurrent) =>
        env.restoreStateIntoThisEnvironment(state, options, assertCurrent),
      switchProjectStorage: (paths) => env.packages.storage.switchProject(paths),
      releaseReservation: (id, projectPaths) =>
        env.releaseUnusedProjectStateReservation(id, projectPaths),
      isAvailable: () =>
        !env.isDestroying &&
        !env.unloading &&
        this.resetting === 0 &&
        this.initialState === "ready",
    });
  }

  isCurrent(scheduler) {
    return scheduler === this.scheduler && !this.resetting && !this.destroyed;
  }

  attachSaveStateListeners() {
    const env = this.#env;
    if (env.saveStateListeners) {
      env.disposables.remove(env.saveStateListeners);
      env.saveStateListeners.dispose();
    }
    if (!env.document || !env.domWindow) return;
    const owner = new CompositeDisposable();
    env.saveStateListeners = owner;
    env.disposables.add(owner);
    const scheduler = new SessionSaveScheduler(env.domWindow, () => {
      if (!env.unloading && !this.destroyed && !this.resetting)
        return env.saveState({ isUnloading: false });
    });
    this.scheduler = scheduler;
    owner.add(scheduler);
    const listen = (document, editorWindow) => {
      const source = document.defaultView ?? env.domWindow;
      const saveState = () => scheduler.request(source, env.saveStateDebounceInterval);
      document.addEventListener("mousedown", saveState, { capture: true });
      document.addEventListener("keydown", saveState, { capture: true });
      const lease = new CompositeDisposable(
        new Disposable(() => {
          document.removeEventListener("mousedown", saveState, { capture: true });
          document.removeEventListener("keydown", saveState, { capture: true });
        }),
      );
      if (editorWindow)
        lease.add(
          editorWindow.onWillDestroy(() => {
            scheduler.releaseWindow(source);
            owner.remove(lease);
            lease.dispose();
          }),
        );
      owner.add(lease);
    };
    listen(env.document);
    owner.add(
      env.workspace.observeWindows((window) => {
        if (!window.isMain() && window.getDocument()) listen(window.getDocument(), window);
      }),
    );
    // Commands and package edits can land long after the last input event.
    // Observe the document once even if it is displayed in several windows.
    if (env.enablePersistence) {
      owner.add(
        env.workspace.observeTextEditorBuffers((buffer, getEditor) =>
          buffer.onDidStopChanging(() => {
            const editor = getEditor();
            const source =
              editor &&
              env.workspace.paneForItem(editor)?.getContainer()?.getWindow()?.getDOMWindow();
            scheduler.request(source, env.saveStateDebounceInterval);
          }),
        ),
      );
    }
  }

  observeProjectStorage() {
    const env = this.#env;
    if (env.projectStorageSubscription) {
      env.disposables.remove(env.projectStorageSubscription);
      env.projectStorageSubscription.dispose();
    }
    env.projectStorageSubscription = env.project.onDidChangePaths((paths) => {
      void env.packages.storage
        .switchProject(paths)
        .catch((error) => console.error("Unable to switch package project storage", error));
    });
    env.disposables.add(env.projectStorageSubscription);
  }

  serialize(options) {
    const env = this.#env;
    const state = {
      version: env.constructor.version,
      project: env.project.serialize(options),
      workspace: env.workspace.serialize(),
      documentStates: env.packages.serializeSessionState(),
      grammars: env.grammars.serialize(),
      uriHistory: env.uriHandlers.serialize(),
    };
    return options?.retainTextSnapshots ? state : portableSessionSnapshot(state);
  }

  async captureState(options) {
    const env = this.#env;
    const captureOptions = { ...options, retainTextSnapshots: true };
    for (let attempt = 0; attempt < 3; attempt++) {
      await env.workspace.whenWindowOperationsIdle({ prepareToUnload: false });
      const transitions = [];
      for (const pack of env.packages.getLoadedPackages()) {
        const state = env.packages.getPackageLifecycleState(pack.name);
        if (state === "deactivating") transitions.push(env.packages.deactivatePackage(pack.name));
        if (state === "activating") transitions.push(env.packages.activatePackage(pack.name));
      }
      if (transitions.length) await Promise.all(transitions);
      await env.workspace.whenFileMovesSettled();
      const prepared = new Map();
      const preparations = this.#pendingSessionDigests();
      const failures = [];
      for (const pack of env.packages.getLoadedPackages()) {
        if (!pack.mainInitialized) continue;
        const generation = env.packages.getPackageLifecycleRecord(pack.name)?.generation;
        prepared.set(pack, { generation, module: pack.mainModule });
        if (typeof pack.mainModule?.prepareToSerialize === "function")
          preparations.push(
            awaitLifecycleCleanup(failures, () => pack.mainModule.prepareToSerialize(options)),
          );
      }
      if (preparations.length) await Promise.all(preparations);
      await env.workspace.whenWindowOperationsIdle({ prepareToUnload: false });
      const current = this.#canCapture(prepared);
      if (current || failures.some((error) => error?.code !== "ABORT_ERR"))
        throwLifecycleErrors(failures, "Failed to prepare workspace state");
      if (!current) continue;
      try {
        const state = env.serialize(captureOptions);
        const snapshot = options?.retainTextSnapshots
          ? cloneSessionSnapshot(state)
          : portableSessionSnapshot(state);
        if (this.#canCapture(prepared)) return snapshot;
      } catch (error) {
        if (error.code !== "STATE_SNAPSHOT_CHANGED" || attempt === 2) throw error;
      }
    }
    throw new Error("The workspace changed while its snapshot was being prepared.");
  }

  #pendingSessionDigests() {
    const env = this.#env;
    const pending = [];
    for (const buffer of env.project.getBuffers()) {
      if (!buffer.isRetained()) continue;
      const digest = buffer.pendingSessionDigest();
      if (digest) pending.push(digest);
    }
    return pending;
  }

  #canCapture(prepared) {
    const env = this.#env;
    // A file can appear or change its saved base during package preparation.
    if (env.workspace.hasPendingFileMoves() || this.#pendingSessionDigests().length) return false;
    let count = 0;
    for (const pack of env.packages.getLoadedPackages()) {
      const record = env.packages.getPackageLifecycleRecord(pack.name);
      if (record?.state === "activating" || record?.state === "deactivating") return false;
      if (!pack.mainInitialized) continue;
      const original = prepared.get(pack);
      if (
        !original ||
        original.module !== pack.mainModule ||
        original.generation !== record?.generation
      )
        return false;
      count++;
    }
    return count === prepared.size;
  }

  async persistState(options, snapshot, assertCurrent = () => {}) {
    const env = this.#env;
    assertCurrent();
    if (!env.enablePersistence || !env.project) return;

    const { [FINAL_CLOSE_SNAPSHOT]: final, ...stateOptions } = options ?? {};
    const captureOptions = { ...stateOptions, retainTextSnapshots: true };
    const initialPaths = env.project.getPaths().slice();
    for (let attempt = 1; ; attempt++) {
      const state = snapshot ?? (await env.captureState(captureOptions));
      assertCurrent();
      try {
        return await saveProjectSession({
          stateStore: env.stateStore,
          projectStateIndex: env.projectStateIndex,
          windowStateId: env.windowStateId,
          projectPaths: state.project?.paths ?? initialPaths,
          state,
          flushPackages: () => env.packages.storage.flush(),
          beforeCommit: assertCurrent,
          background: options?.isUnloading === false && !snapshot && !final,
          verifySnapshot: final
            ? () => this.#verifyCloseSnapshot(state, captureOptions)
            : undefined,
        });
      } catch (error) {
        if (
          !final ||
          error?.code !== "STATE_SNAPSHOT_CHANGED" ||
          attempt >= FINAL_CLOSE_SNAPSHOT_ATTEMPTS
        )
          throw error;
        snapshot = undefined;
      }
    }
  }

  #verifyCloseSnapshot(state, options) {
    const env = this.#env;
    // Text edits are still possible until the window commits to unloading.
    // Recheck synchronously after SQLite prepares the snapshot's text nodes.
    if (
      !env.workspace.hasPendingFileMoves() &&
      !env.project.writes.pending &&
      !this.#pendingSessionDigests().length
    ) {
      const current = cloneSessionSnapshot(env.serialize(options));
      if (
        !env.workspace.hasPendingFileMoves() &&
        !env.project.writes.pending &&
        sessionSnapshotsEqual(state, current, { compareTextByContent: true })
      )
        return;
    }
    throw Object.assign(new Error("The workspace changed while committing its close snapshot."), {
      code: "STATE_SNAPSHOT_CHANGED",
    });
  }

  loadProjectState(projectPaths) {
    const env = this.#env;
    if (!env.enablePersistence) return Promise.resolve({ state: null, reservationId: null });
    return loadProjectSession({
      stateStore: env.stateStore,
      projectStateIndex: env.projectStateIndex,
      windowStateId: env.windowStateId,
      projectPaths,
      applicationDelegate: env.applicationDelegate,
    });
  }

  async releaseUnusedProjectStateReservation(reservationId, projectPaths) {
    const env = this.#env;
    if (!reservationId || !env.applicationDelegate.releaseProjectStateAdoption) return;
    if (getProjectStateKey(env.project?.getPaths()) !== getProjectStateKey(projectPaths)) {
      await env.applicationDelegate.releaseProjectStateAdoption(reservationId);
    }
  }

  async deserialize(state, options = {}, assertCurrent = () => {}) {
    const env = this.#env;
    assertCurrent();
    if (!state) return Promise.resolve();

    await this.storageReady;
    assertCurrent();
    await env.packages.storage.switchProject(state.project?.paths ?? env.project.getPaths());
    assertCurrent();
    if (!options.documentStatesStaged)
      env.packages.restoreDocumentStates(state.documentStates ?? {});
    if (env.packages.hasLoadedInitialPackages()) env.packages.initializePackages();
    assertCurrent();
    env.uriHandlers.deserialize(state.uriHistory);

    // Apply explicit choices before project restoration maintains its buffers.
    // In particular, None must never briefly construct a parser during restore.
    if (state.grammars) env.grammars.deserialize(state.grammars);
    assertCurrent();

    let startTime = Date.now();
    if (state.project) {
      try {
        await env.project.deserialize(state.project, env.deserializers, options, assertCurrent);
        assertCurrent();
      } catch (error) {
        assertCurrent(error);
        if (options.throwProjectErrors) throw error;
        // We handle the missingProjectPaths case in openLocations().
        if (!error.missingProjectPaths) {
          env.notifications.addError("Unable to deserialize project", {
            detail: error.message,
            stack: error.stack,
          });
        }
      }
    }

    assertCurrent();
    env.deserializeTimings.project = Date.now() - startTime;

    startTime = Date.now();
    if (state.workspace) {
      // Pane deserializers may synchronously construct editors outside the
      // restored project buffers and still need the same grammar registry.
      const startup = env.packages.getPendingInitialActivation();
      if (startup && env.workspace.hasPaneItemsToRestore(state.workspace, options)) await startup;
      assertCurrent();
      await env.workspace.restoreLayout(state.workspace, env.deserializers, options, assertCurrent);
    }
    assertCurrent();
    env.deserializeTimings.workspace = Date.now() - startTime;
  }
}

module.exports = { WindowSession, FINAL_CLOSE_SNAPSHOT };
