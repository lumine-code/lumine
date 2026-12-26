const debounce = require("../base/debounce");
const valuesEqual = require("../base/values-equal");
const fs = require("@lumine-code/fs-plus");
const { Disposable, Emitter, CompositeDisposable } = require("@lumine-code/event-kit");
const CSON = require("@lumine-code/season");
const Path = require("path");

module.exports = class ConfigFile {
  static at(path, fileWatchClient) {
    if (!this._known) {
      this._known = new Map();
    }

    const existing = this._known.get(path);
    if (existing) {
      if (fileWatchClient) existing.fileWatchClient = fileWatchClient;
      return existing;
    }

    const created = new ConfigFile(path, fileWatchClient);
    this._known.set(path, created);
    return created;
  }

  constructor(path, fileWatchClient) {
    this.path = path;
    this.fileWatchClient = fileWatchClient;
    this.emitter = new Emitter();
    this.value = {};
    this.loaded = false;
    this.pendingUpdates = [];
    this.reloadCallbacks = [];
    this.loadGeneration = 0;

    const writeAndReload = async (data, updates) => {
      try {
        await new Promise((resolve, reject) => {
          CSON.writeFile(this.path, data, (error) => (error ? reject(error) : resolve()));
        });
      } catch (error) {
        for (const update of updates) update.reject(error);
        this.emitter.emit("did-error", {
          message: "Unable to write user settings",
          detail: `Path: ${this.path}\n${error.message}`,
        });
        return;
      }
      // A watcher read before this write finishes must not complete its updates.
      // Read explicitly as well, so a missing watcher notification cannot leave
      // a successful write waiting forever.
      this.reloadCallbacks.push(...updates);
      await this.reload();
    };

    // Serialize writes and their readbacks even when another batch is queued.
    let pendingWrite = Promise.resolve();
    this.requestLoad = debounce(() => this.reload(), 200);
    this.requestSave = debounce((data) => {
      const updates = this.pendingUpdates.splice(0);
      pendingWrite = pendingWrite
        .then(() => writeAndReload(data, updates))
        .catch((error) => {
          // I/O has already settled the update promises. An observer throwing
          // while reporting that outcome must not be presented as a failed write.
          if (error) console.error("Failed to notify configuration observers", error);
        });
    }, 200);
  }

  get() {
    return this.value;
  }

  update(value) {
    return new Promise((resolve, reject) => {
      this.pendingUpdates.push({ resolve, reject });
      this.requestSave(value);
    });
  }

  #ensureFile() {
    if (!fs.existsSync(this.path)) {
      fs.makeTreeSync(Path.dirname(this.path));
      try {
        CSON.writeFileSync(this.path, {}, { flag: "wx" });
      } catch (error) {
        if (error.code !== "EEXIST") throw error;
      }
    }
  }

  async loadInitial() {
    this.#ensureFile();
    await this.reload();
  }

  async watch({ lifetime } = {}) {
    if (lifetime?.disposed) return new Disposable();
    this.#ensureFile();
    let subscriptions;
    try {
      const watcher = this.fileWatchClient.watchFile(this.path);
      subscriptions = new CompositeDisposable(
        watcher,
        watcher.onDidChange(() => this.requestLoad()),
        watcher.onDidInvalidate(() => this.requestLoad()),
        watcher.onDidError((error) => {
          if (error.code === "ABORT_ERR") return;
          this.emitter.emit("did-error", {
            message: "Unable to watch user settings",
            detail: `Path: ${this.path}\n${error.message}`,
          });
        }),
      );
      lifetime?.add(subscriptions);
      await watcher.ready;
      // Reconcile edits made since the initial read, including edits that
      // happened before the underlying observation was armed.
      if (!subscriptions.disposed) await this.reload();
      return subscriptions;
    } catch (error) {
      if (lifetime?.disposed) return new Disposable();
      if (subscriptions) lifetime?.remove(subscriptions);
      subscriptions?.dispose();
      if (error.code === "ABORT_ERR") return new Disposable();
      await this.reload();
      this.emitter.emit("did-error", {
        message: "Unable to watch user settings",
        detail: `Path: ${this.path}\n${error.message}`,
        description:
          "Make sure you have permission to read the file. On Linux the per-user inotify watch limit is often too low. See the [troubleshooting guide](https://lumine-code.github.io/docs.html#troubleshooting/common-issues).",
      });
      return new Disposable();
    }
  }

  onDidChange(callback) {
    return this.emitter.on("did-change", callback);
  }

  onDidError(callback) {
    // Notification fields keep authored Markdown separate from literal diagnostics
    // while crossing the main-process-to-renderer IPC boundary.
    return this.emitter.on("did-error", callback);
  }

  async reload() {
    const generation = ++this.loadGeneration;
    let data, error;
    try {
      data = await new Promise((resolve, reject) => {
        CSON.readFile(this.path, (readError, value) =>
          readError ? reject(readError) : resolve(value),
        );
      });
    } catch (readError) {
      error = readError;
    }
    // A delayed read must not overwrite a newer filesystem observation or
    // report an error for contents that have already been read successfully.
    if (generation !== this.loadGeneration) return;

    // Observers can request another update while handling this read. Only
    // writes already completed before it may settle against these contents.
    const updates = this.reloadCallbacks.splice(0);
    if (error) {
      for (const update of updates) update.reject(error);
      this.emitter.emit("did-error", {
        message: "Unable to load user settings",
        detail: `Path: ${this.path}\n${error.message}`,
      });
    } else {
      const value = data || {};
      const changed = !this.loaded || !valuesEqual(this.value, value);
      this.value = value;
      this.loaded = true;
      try {
        if (changed) this.emitter.emit("did-change", this.value);
      } finally {
        for (const update of updates) update.resolve();
      }
    }
  }
};
