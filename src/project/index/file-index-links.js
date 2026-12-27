const fs = require("node:fs/promises");
const path = require("node:path");
const { captureLifecycleError, throwLifecycleErrors } = require("../../base/lifecycle-errors");

// Logical watches share physical sources in the file-watch worker. Bound the
// number of native subscriptions being armed, even during overlapping scans.
const Concurrency = 16;

module.exports = class FileIndexLinks {
  constructor(client, changed, failed) {
    this.client = client;
    this.changed = changed;
    this.failed = failed;
    this.watches = new Map();
    this.pending = new Map();
    this.active = 0;
    this.idle = null;
  }

  dispose() {
    this.pending.clear();
    const retired = this.watches;
    this.watches = new Map();
    const failures = [];
    for (const { handle } of retired.values())
      captureLifecycleError(failures, () => handle.dispose());
    throwLifecycleErrors(failures, "Unable to release all file index link watches");
  }

  reconcile(wanted, scopes) {
    const owns = scopes
      ? (link) => scopes.some((scope) => link === scope || link.startsWith(scope + path.sep))
      : () => true;
    for (const link of this.pending.keys()) {
      if (owns(link)) this.pending.delete(link);
    }
    for (const [link, watch] of this.watches) {
      if (!owns(link)) continue;
      const kind = wanted.get(link);
      // The target may temporarily disappear. Keep guarding its original
      // logical path, including any intermediate links in the target chain.
      if (kind === "missing" || (kind && watch.directory === (kind === "directory"))) continue;
      watch.handle.dispose();
      this.watches.delete(link);
    }
    for (const [link, kind] of wanted) {
      if (!this.watches.has(link)) this.pending.set(link, kind);
    }
    if (this.pending.size) {
      this.idle ??= Promise.withResolvers();
      while (this.active < Concurrency && this.pending.size) void this.armNext();
    }
    return this.idle?.promise;
  }

  async armNext() {
    this.active++;
    try {
      for (const [link, kind] of this.pending) {
        this.pending.delete(link);
        try {
          await this.observe(link, kind);
        } catch (error) {
          if (error.code !== "ABORT_ERR" && !this.failure) this.failure = error;
        }
      }
    } finally {
      if (--this.active === 0) {
        const failure = this.failure;
        this.failure = null;
        this.idle.resolve();
        this.idle = null;
        if (failure) this.failed(failure);
      }
    }
  }

  async observe(link, kind) {
    const directory = kind === "directory";
    const handle = directory
      ? this.client.watchDirectory(link, { recursive: true })
      : this.client.watchFile(link);
    this.watches.set(link, { handle, directory });
    const current = () => this.watches.get(link)?.handle === handle;
    const changed = () => {
      if (current()) this.changed(link);
    };
    handle.onDidChange((events) => {
      if (!current()) return;
      if (!directory) {
        if (events.some(({ action }) => action !== "updated")) changed();
        return;
      }
      // Directory watches already deliver paths in the alias's spelling.
      // Ordinary edits don't change membership. Ignore files affect siblings.
      for (const { path: file, action } of events) {
        if (
          [".ignore", ".rgignore", ".gitignore", ".git"].includes(path.basename(file)) ||
          file.endsWith(path.join(".git", "info", "exclude"))
        ) {
          changed();
          return;
        }
        if (action !== "updated") this.changed(file);
      }
    });
    handle.onDidInvalidate(changed);
    handle.onDidError((error) => {
      if (error.code === "EISDIR" || error.code === "ENOTDIR") changed();
    });
    try {
      await handle.ready;
      if (!current()) return;
      // A child could have appeared between enumeration and arming. Recheck
      // just this new directory, including initially empty linked directories.
      if (directory) return changed();
      const target = await fs.stat(link, { throwIfNoEntry: false });
      if (!current()) return;
      const actual = !target ? "missing" : target.isDirectory() ? "directory" : "file";
      if (actual !== kind) changed();
    } catch (error) {
      if (!current()) return;
      handle.dispose();
      this.watches.delete(link);
      if (error.code !== "EISDIR" && error.code !== "ENOTDIR") throw error;
    }
  }
};
