const fs = require("@lumine-code/fs-plus");
const { sessionSnapshotsEqual } = require("../buffer/serialized-text");
const { getProjectStateKey } = require("./project-state-keys");
const { fileEditorForItem } = require("../workspace/items/item-text-editors");

// Docks belong to the window. A project transition replaces only its center.
const PROJECT_STATE_LOCATIONS = ["center"];
const MAX_CHECKPOINT_ATTEMPTS = 3;

// A refreshed checkpoint already contains the last captured dock edits.
// Documents registered outside the closing center stay live across projects.
// Do not let their next edit starve the switch. Still check a shared buffer
// if a center item presents it, and always check path or ownership changes.
function matchesRefreshedCheckpoint(workspace, saved, current) {
  const previous = saved.project.buffers;
  const buffers = current.project.buffers;
  if (!previous?.length || buffers?.length !== previous.length) return false;
  const retained = new Set();
  const registry = workspace.textEditorRegistry;
  for (const editor of registry.getEditors()) {
    if (registry.roleFor(editor) === "document" && !editor.isDestroyed())
      retained.add(editor.getBuffer().getId());
  }
  for (const item of workspace.getCenter().getPaneItems()) {
    const editor = fileEditorForItem(item);
    if (editor) retained.delete(editor.getBuffer().getId());
  }
  if (!retained.size) return false;
  const comparable = buffers.map((buffer, index) => {
    const old = previous[index];
    return retained.has(buffer.id) && old.id === buffer.id && old.filePath === buffer.filePath
      ? old
      : buffer;
  });
  return sessionSnapshotsEqual(
    saved,
    { ...current, project: { ...current.project, buffers: comparable } },
    { compareTextByContent: true },
  );
}

// Owns ordering and recovery for in-place project transitions. Persistence and
// deserialization remain environment operations supplied by the composition root.
module.exports = class ProjectStateController {
  constructor({
    project,
    workspace,
    config,
    packages,
    saveState,
    serialize,
    serializeCurrent,
    loadProjectState,
    restoreState,
    switchProjectStorage = async () => {},
    releaseReservation,
    isAvailable = () => true,
  }) {
    this.project = project;
    this.workspace = workspace;
    this.config = config;
    this.packages = packages;
    this.persistState = saveState;
    this.serialize = serialize;
    this.serializeCurrent = serializeCurrent;
    this.loadProjectState = loadProjectState;
    this.restoreState = restoreState;
    this.switchProjectStorage = switchProjectStorage;
    this.releaseReservation = releaseReservation;
    this.isAvailable = isAvailable;
    this.pendingChange = Promise.resolve();
    this.generation = 0;
    this.destroyed = false;
    this.recoveryFailed = false;
  }

  setState(projectPaths) {
    const requestedPaths = Array.isArray(projectPaths) ? projectPaths.slice() : projectPaths;
    return this.enqueue((generation) => this.performChange(requestedPaths, generation));
  }

  saveState(options) {
    return this.enqueue((generation) =>
      this.persistState(options, undefined, () => this.assertCurrent(generation)),
    );
  }

  enqueue(operation) {
    if (this.destroyed || !this.isAvailable()) {
      return Promise.reject(this.cancellationError());
    }
    const generation = this.generation;
    const changing = this.pendingChange.then(async () => {
      try {
        this.assertCurrent(generation);
        // A queued switch also writes the outgoing session. Never overwrite
        // its last intact checkpoint with a partially restored workspace.
        if (this.recoveryFailed) throw new Error("Session recovery must complete before saving");
        return await operation(generation);
      } catch (error) {
        if (
          this.isCurrent(generation) ||
          error?.code === "ABORT_ERR" ||
          error?.errors?.[0]?.code === "ABORT_ERR"
        ) {
          throw error;
        }
        // A rejected asynchronous step can outlive its generation too. Preserve
        // its diagnostic as the cause while reporting the cancelled request.
        throw this.cancellationError(error);
      }
    });
    // A rejected request must not prevent the next one from saving the project
    // left open by its predecessor. The caller still receives that rejection.
    this.pendingChange = changing.catch(() => {});
    return changing;
  }

  reset() {
    this.generation++;
    this.recoveryFailed = false;
    // Keep the queue: old asynchronous work must finish before a new generation
    // can start its own transition against the same model objects.
  }

  destroy() {
    this.destroyed = true;
    this.reset();
  }

  isCurrent(generation) {
    return !this.destroyed && this.generation === generation && this.isAvailable();
  }

  assertCurrent(generation, cause) {
    if (!this.isCurrent(generation)) {
      throw this.cancellationError(cause);
    }
  }

  cancellationError(cause) {
    return Object.assign(new Error("Project state change was cancelled", { cause }), {
      code: "ABORT_ERR",
    });
  }

  resolveFolders(projectPaths) {
    if (!Array.isArray(projectPaths)) throw new TypeError("Project paths must be an array");
    return [
      ...new Set(
        projectPaths.map((projectPath) => {
          if (typeof projectPath !== "string" || projectPath.length === 0) {
            throw new TypeError("Each project path must be a non-empty string");
          }
          const provided = this.project.getProvidedDirectoryForProjectPath(projectPath);
          const normalized = provided
            ? provided.getPath()
            : this.project.defaultDirectoryProvider.normalizePath(projectPath);
          // The ordinary resolver accepts a file or missing child by returning
          // its parent. Switching projects must never open that parent.
          if (provided ? !provided.existsSync() : !fs.isDirectorySync(normalized)) {
            const error = new Error(`Project directory ${projectPath} does not exist`);
            error.missingProjectPaths = [projectPath];
            throw error;
          }
          return this.project.getDirectoryForProjectPath(normalized).getPath();
        }),
      ),
    ];
  }

  async performChange(projectPaths, generation) {
    const assertCurrent = (cause) => this.assertCurrent(generation, cause);
    const folders = this.resolveFolders(projectPaths);
    if (folders.length === 0) return false;

    const currentPaths = this.project.getPaths();
    if (getProjectStateKey(folders) === getProjectStateKey(currentPaths)) return false;

    // Flush before teardown. The unloading snapshot retains marker layers and
    // undo history, so returning restores the session as it was left.
    await this.persistState({ isUnloading: true }, undefined, assertCurrent);
    this.assertCurrent(generation);

    const closing = await this.workspace.confirmClose({
      windowCloseRequested: true,
      projectHasPaths: currentPaths.length > 0,
      locations: PROJECT_STATE_LOCATIONS,
    });
    this.assertCurrent(generation);
    if (!closing) return false;

    // Save/Save As can change both contents and paths. Preserve that result
    // rather than the snapshot taken before confirmation.
    this.resolveFolders(folders);
    let outgoingState;
    let outgoingProjectFile, outgoingProjectSettings;

    const loaded = await this.loadProjectState(folders);
    const failures = [];
    let openEmptyEditor = false;
    try {
      this.assertCurrent(generation);
      // State reads yield to filesystem work. Refuse a disappeared root while
      // the outgoing editors are still available.
      this.resolveFolders(folders);

      const restoreOptions = {
        locations: PROJECT_STATE_LOCATIONS,
        preserveRetainedBuffers: true,
        throwProjectErrors: true,
      };
      let teardownStarted = false;
      let transitionLock;
      try {
        this.project.emitWillChangeState(folders);
        this.assertCurrent(generation);
        const prepared = await this.workspace.prepareToClear(
          { locations: PROJECT_STATE_LOCATIONS },
          assertCurrent,
        );
        assertCurrent();
        outgoingState = await this.serialize({ isUnloading: true });
        assertCurrent();
        await this.persistState({ isUnloading: true }, outgoingState, assertCurrent);
        assertCurrent();
        transitionLock = this.workspace.beginProjectStateChange();
        await this.workspace.whenWindowOperationsIdle({ prepareToUnload: false });
        assertCurrent();

        // Keep the editors alive until their last edit and any completed
        // rename are durable. Do not yield between a matching check and clear.
        let refreshed = false;
        for (let attempt = 1; ; attempt++) {
          if (this.workspace.hasPendingFileMoves()) {
            await this.workspace.whenFileMovesSettled();
            assertCurrent();
          }
          const current = this.serializeCurrent({ isUnloading: true });
          assertCurrent();
          const moving = this.workspace.hasPendingFileMoves();
          if (
            !moving &&
            (sessionSnapshotsEqual(outgoingState, current, { compareTextByContent: true }) ||
              (refreshed && matchesRefreshedCheckpoint(this.workspace, outgoingState, current)))
          )
            break;
          if (attempt === MAX_CHECKPOINT_ATTEMPTS) {
            throw Object.assign(
              new Error("The workspace changed while saving the outgoing project."),
              {
                code: "STATE_SNAPSHOT_CHANGED",
              },
            );
          }
          if (moving) continue;
          outgoingState = current;
          await this.persistState({ isUnloading: true }, outgoingState, assertCurrent);
          assertCurrent();
          refreshed = true;
        }
        outgoingProjectFile = this.config.projectFile;
        outgoingProjectSettings = {
          "*": this.config.projectSettings,
          ...(outgoingProjectFile
            ? this.config.scopedSettingsStore.propertiesForSource(outgoingProjectFile)
            : {}),
        };
        prepared.assertReady();
        // A save hook can itself request a project change. Waiting for it
        // here would deadlock. Leave the live editors available for a retry.
        if (this.project.writes?.pending)
          throw new Error("Cannot switch projects while document writes are in progress.");
        teardownStarted = true;
        prepared.clear();
        this.assertCurrent(generation);
        this.project.destroyUnretainedBuffers();
        this.assertCurrent(generation);
        this.config.clearProjectSettings();
        this.assertCurrent(generation);
        await this.switchProjectStorage(folders);
        this.assertCurrent(generation);

        if (loaded.state) {
          await this.restoreState(loaded.state, restoreOptions, assertCurrent);
          this.assertCurrent(generation);
          this.project.destroyUnretainedBuffers();
        } else {
          this.packages.restoreDocumentStates({});
          this.assertCurrent(generation);
          this.project.setPaths(folders, { mustExist: true, exact: true });
          this.assertCurrent(generation);
          openEmptyEditor = this.config.get("core.openEmptyEditorOnStart");
        }
      } catch (error) {
        failures.push(error);
        if (teardownStarted && this.isCurrent(generation)) {
          await this.rollback(
            outgoingState,
            outgoingProjectSettings,
            outgoingProjectFile,
            restoreOptions,
            generation,
            failures,
          );
        }
      } finally {
        transitionLock?.dispose();
        // Aliases belong to this restoration, not a new generation established
        // by reset or teardown while an asynchronous operation was pending.
        if (this.isCurrent(generation)) {
          try {
            this.project.restoredBufferAliases.clear();
          } catch (error) {
            failures.push(error);
          }
        }
      }
    } catch (error) {
      failures.push(error);
    } finally {
      // A late read can acquire a reservation after reset or teardown. Release
      // it even when the transition can no longer commit.
      try {
        await this.releaseReservation(loaded.reservationId, folders);
      } catch (error) {
        failures.push(error);
      }
    }

    if (failures.length === 0) this.assertCurrent(generation);
    if (failures.length === 1) throw failures[0];
    if (failures.length > 1) {
      throw new AggregateError(failures, "Project state change failed to complete cleanly", {
        cause: failures[0],
      });
    }
    if (openEmptyEditor) {
      await this.workspace.open(null, { pending: true });
      this.assertCurrent(generation);
    }
    return true;
  }

  async rollback(state, settings, projectFile, options, generation, failures) {
    const assertCurrent = (cause) => this.assertCurrent(generation, cause);
    try {
      await this.workspace.clear({ locations: PROJECT_STATE_LOCATIONS }, assertCurrent);
      this.assertCurrent(generation);
      this.project.destroyUnretainedBuffers();
      this.assertCurrent(generation);
      await this.switchProjectStorage(state.project.paths);
      this.assertCurrent(generation);
      await this.restoreState(state, options, assertCurrent);
      this.assertCurrent(generation);
    } catch (error) {
      if (this.isCurrent(generation)) this.recoveryFailed = true;
      failures.push(error);
    } finally {
      // Even an incomplete document rollback must restore the outgoing config.
      if (this.isCurrent(generation)) {
        try {
          this.config.resetProjectSettings(settings, projectFile);
        } catch (error) {
          this.recoveryFailed = true;
          failures.push(error);
        }
      }
    }
  }
};
