const { Emitter, CompositeDisposable } = require("@lumine-code/event-kit");

/**
 * @public
 * @status extended
 *
 * History manager for remembering which projects have been opened.
 *
 * An instance of this class is always available as the `lumine.history` global.
 *
 * The project history is used to populate recent project lists.
 */
class HistoryManager {
  constructor({ project, commands, stateStore }) {
    this.stateStore = stateStore;
    this.emitter = new Emitter();
    this.projects = [];
    this.confirmedProjects = [];
    this.pendingMutations = [];
    this.operationPromise = Promise.resolve();
    this.disposables = new CompositeDisposable();
    this.commands = commands;
    this.registerCommands();
    this.disposables.add(
      project.onDidChangePaths((projectPaths) => {
        // This event has no caller to await the write. Observe its failure while
        // keeping direct history actions' rejection available to their callers.
        this.addProject(projectPaths).catch((error) => {
          console.warn("Unable to save recent project history", error);
        });
      }),
    );
  }

  /** @private Reattach the session command after the command registry is reset. */
  registerCommands() {
    this.commandSubscription?.dispose();
    this.commandSubscription = this.commands.add(
      "lumine-workspace",
      {
        "application:clear-project-history": {
          description: "Forget the projects offered by the Recent Projects menu.",
          actionScope: "list",
          didDispatch: this.clearProjects.bind(this),
        },
      },
      false,
    );
  }

  destroy() {
    this.commandSubscription?.dispose();
    this.disposables.dispose();
  }

  /**
   * @category Recent Projects
   */

  /**
   * @public
   * @status public
   *
   * Check whether recent projects exist without copying the list.
   *
   * @returns {Boolean} True when the current history includes a project, taking pending local changes into account.
   */
  hasProjects() {
    return this.projects.length > 0;
  }

  /**
   * @public
   * @status public
   *
   * Obtain a list of previously opened projects.
   *
   * @param {Object} [options] - Options for reading recent projects.
   * @param {Number} [options.limit] - Maximum number of projects to copy, starting with the most recent.
   * @returns {Array<Object>} of detached `HistoryProject` objects, most recent first. Their paths and dates can be changed without modifying history.
   */
  getProjects({ limit } = {}) {
    if (limit == null) return this.projects.map(copyProject);
    if (!Number.isSafeInteger(limit) || limit < 0)
      throw new RangeError("Project limit must be a non-negative integer");
    return this.projects.slice(0, limit).map(copyProject);
  }

  /**
   * @public
   * @status public
   *
   * Clear all projects from the history.
   *
   * Note: This is not a privacy function - other traces will still exist,
   * e.g. window state.
   *
   * @returns {Promise} that resolves when the history has been successfully cleared.
   */
  clearProjects() {
    return this.mutateProjects({ type: "clear" });
  }

  /**
   * @public
   * @status public
   *
   * Invoke the given callback when the list of projects changes.
   *
   * @param {Function} callback
   * @returns {Disposable} on which `.dispose()` can be called to unsubscribe.
   * @category Event Subscription
   */
  onDidChangeProjects(callback) {
    return this.emitter.on("did-change-projects", callback);
  }

  didChangeProjects(args = { reloaded: false }) {
    this.emitter.emit("did-change-projects", args);
  }

  async addProject(paths, lastOpened) {
    if (paths.length === 0) return;
    return this.mutateProjects({
      type: "add",
      paths: paths.slice(),
      lastOpened: new Date(lastOpened || Date.now()),
    });
  }

  async removeProject(paths) {
    if (paths.length === 0) return;

    return this.mutateProjects({ type: "remove", paths: paths.slice() });
  }

  getProject(paths) {
    for (let i = 0; i < this.projects.length; i++) {
      if (arrayEquivalent(paths, this.projects[i].paths)) {
        return copyProject(this.projects[i]);
      }
    }

    return null;
  }

  loadState() {
    return this.queueOperation(async () => {
      const history = await this.stateStore.load("history-manager");
      this.confirmedProjects = deserializeProjects(history);
      this.reapplyPendingMutations();
      this.didChangeProjects({ reloaded: true });
    });
  }

  saveState(mutation) {
    return this.stateStore.update(
      "history-manager",
      (history) => {
        if (mutation?.type === "clear") return { projects: [] };
        // Deserialization already detached the records from the stored state.
        const projects = applyMutation(deserializeProjects(history), mutation);
        return { projects: projects.map(({ paths, lastOpened }) => ({ paths, lastOpened })) };
      },
      { yieldOnBusy: true },
    );
  }

  mutateProjects(mutation) {
    this.pendingMutations.push(mutation);
    // Project-path listeners observe their addition in the same call stack.
    this.projects = applyMutation(this.projects, mutation);
    // Capture this seam while the operation is requested: the spec runner
    // stubs saveState to protect real history, including deferred operations.
    const saveState = this.saveState.bind(this);
    return this.queueOperation(async () => {
      let history;
      try {
        history = await saveState(mutation);
      } catch (error) {
        this.pendingMutations.splice(this.pendingMutations.indexOf(mutation), 1);
        this.reapplyPendingMutations();
        this.didChangeProjects({ reloaded: true });
        throw error;
      }
      this.pendingMutations.splice(this.pendingMutations.indexOf(mutation), 1);
      this.confirmedProjects =
        history == null
          ? applyMutation(this.confirmedProjects, mutation)
          : deserializeProjects(history);
      this.reapplyPendingMutations();
      this.didChangeProjects();
    });
  }

  reapplyPendingMutations() {
    this.projects = this.pendingMutations.reduce(applyMutation, this.confirmedProjects);
  }

  queueOperation(operation) {
    const result = this.operationPromise.then(operation);
    this.operationPromise = result.catch(() => {});
    return result;
  }
}

function copyProject(project) {
  return new HistoryProject(project.paths, project.lastOpened);
}

function deserializeProjects(history) {
  return (Array.isArray(history?.projects) ? history.projects : [])
    .filter((p) => Array.isArray(p.paths) && p.paths.length > 0)
    .map(copyProject);
}

function applyMutation(projects, mutation) {
  if (!mutation) return projects;
  if (mutation.type === "clear") return [];
  // Only list membership changes. Confirmed and pending versions may share
  // unchanged entries because callers always receive detached copies.
  const index = projects.findIndex((p) => arrayEquivalent(p.paths, mutation.paths));
  if (mutation.type === "remove") return index === -1 ? projects : projects.toSpliced(index, 1);
  const updated = projects.slice();
  if (index !== -1) updated.splice(index, 1);
  updated.unshift(copyProject(mutation));
  return updated.sort((a, b) => b.lastOpened.getTime() - a.lastOpened.getTime());
}

function arrayEquivalent(a, b) {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

class HistoryProject {
  constructor(paths, lastOpened) {
    this.paths = paths;
    this.lastOpened = lastOpened || new Date();
  }

  set paths(paths) {
    this._paths = paths.slice();
  }
  get paths() {
    return this._paths;
  }

  set lastOpened(lastOpened) {
    this._lastOpened = new Date(lastOpened);
  }
  get lastOpened() {
    return this._lastOpened;
  }
}

module.exports = { HistoryManager, HistoryProject };
