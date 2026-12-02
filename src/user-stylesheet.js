const fs = require("@lumine-code/fs-plus");

const RELOAD_DELAY_MS = 20;

// Owns the user's stylesheet element and its fixed-path watch for one window.
module.exports = class UserStylesheet {
  #styleManager;
  #notifications;
  #watchFile;
  #loadStylesheet;
  #reload;
  #watch = null;
  #closing = null;
  #watchGeneration = 0;
  #reloadPending = false;
  #reloadTimer;
  #applied = null;

  constructor({ styleManager, notificationManager, watchFile, loadStylesheet, reload }) {
    this.#styleManager = styleManager;
    this.#notifications = notificationManager;
    this.#watchFile = watchFile;
    this.#loadStylesheet = loadStylesheet;
    this.#reload = reload;
  }

  load() {
    this.#reloadPending = true;
    return this.watch();
  }

  unwatch() {
    this.#reloadPending = false;
    clearTimeout(this.#reloadTimer);
    return this.#retireWatch();
  }

  async #retireWatch() {
    this.#watchGeneration++;
    const previous = this.#watch;
    this.#watch = null;
    if (previous) {
      previous.dispose();
      this.#closing = previous.closed;
    }
    const closing = this.#closing;
    try {
      await closing;
    } finally {
      if (this.#closing === closing) this.#closing = null;
    }
  }

  async watch() {
    const closing = this.#retireWatch();
    const generation = this.#watchGeneration;
    await closing;
    if (generation !== this.#watchGeneration) return;
    await this.#armWatch(generation);
    if (generation !== this.#watchGeneration || !this.#reloadPending) return;

    // Theme switches rearm the watch after applying a snapshot. A reload
    // requested since that snapshot belongs to the new watch as well.
    this.#reloadPending = false;
    clearTimeout(this.#reloadTimer);
    this.apply(this.read());
  }

  async #armWatch(generation) {
    const stylesheetPath = this.#styleManager.getUserStyleSheetPath();
    if (!stylesheetPath) return;
    try {
      const handle = this.#watchFile(stylesheetPath);
      this.#watch = handle;
      const reload = () => this.#scheduleReload(generation);
      handle.onDidChange(reload);
      handle.onDidInvalidate(reload);
      handle.onDidError((error) => {
        if (generation === this.#watchGeneration && error.code !== "ABORT_ERR") {
          this.#notifications.addError("Unable to watch user stylesheet", {
            detail: error.message,
            dismissable: true,
          });
        }
      });
      await handle.ready;
    } catch (error) {
      if (generation !== this.#watchGeneration) return;
      let description = "Make sure you have permission to read the file.";
      if (process.platform === "linux") {
        description +=
          " On Linux the per-user inotify watch limit is often too low. See the [troubleshooting guide](https://lumine-code.github.io/docs.html#troubleshooting/common-issues).";
      }
      this.#notifications.addError("Unable to watch the user stylesheet", {
        detail: `Path: ${stylesheetPath}\n${error.message}`,
        description,
        dismissable: true,
      });
    }
  }

  #scheduleReload(generation) {
    if (generation !== this.#watchGeneration) return;
    this.#reloadPending = true;
    clearTimeout(this.#reloadTimer);
    this.#reloadTimer = setTimeout(() => this.#reload(), RELOAD_DELAY_MS);
  }

  read() {
    const sourcePath = this.#styleManager.getUserStyleSheetPath();
    if (!fs.isFileSync(sourcePath)) return { sourcePath, exists: false, contents: null };

    try {
      return { sourcePath, exists: true, contents: this.#loadStylesheet(sourcePath) };
    } catch (error) {
      // Keep the previous styles applied when the replacement cannot be read.
      this.#notifications.addError("Unable to load the user stylesheet", {
        detail: `Path: ${sourcePath}\n${error.message}`,
        dismissable: true,
      });
      return { sourcePath, exists: true, contents: null };
    }
  }

  apply({ sourcePath, exists, contents }) {
    if (!exists) return this.remove();
    if (contents == null) return;

    const previous = this.#applied;
    const disposable = this.#styleManager.addStyleSheet(contents, { sourcePath, priority: 2 });
    this.#applied = { sourcePath, disposable };
    // The style manager reuses the element for the same path. Disposing its
    // old handle would also remove the updated element.
    if (previous && previous.sourcePath !== sourcePath) previous.disposable.dispose();
  }

  remove() {
    const previous = this.#applied;
    this.#applied = null;
    previous?.disposable.dispose();
  }
};
