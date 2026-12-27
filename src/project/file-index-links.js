const fs = require("node:fs/promises");
const path = require("node:path");

// A recursive project watch stops at nested links. Subscribe through the
// logical name so the shared watcher guards every hop, including missing
// targets and targets outside the project. Only ripgrep decides membership.
module.exports = class FileIndexLinks {
  constructor(client, changed) {
    this.client = client;
    this.changed = changed;
    this.watches = new Map();
  }

  dispose() {
    for (const { handle } of this.watches.values()) handle.dispose();
    this.watches.clear();
  }

  async reconcile(entry, skipped, generation) {
    const current = () => entry.generation === generation && entry.links === this;
    const wanted = new Map();
    for (const link of skipped) wanted.set(link, "missing");

    // Read directory entries only in populated directories. Dirent gives us
    // link types without issuing one metadata request per indexed file. A
    // directory containing only dangling links is covered by skipped above.
    const directories = entry.pathTree.directories;
    const iterator = directories.keys();
    const discover = async () => {
      while (current()) {
        const { value: parent, done } = iterator.next();
        if (done) return;
        const children = await fs.readdir(parent, { withFileTypes: true }).catch(() => []);
        if (!current()) return;
        for (const child of children) {
          if (!child.isSymbolicLink()) continue;
          const link = path.join(parent, child.name);
          if (entry.paths.has(link)) wanted.set(link, "file");
          else if (directories.has(link)) wanted.set(link, "directory");
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(4, directories.size) }, discover));
    if (!current()) return;
    for (const [link, watch] of this.watches) {
      // An empty linked directory has no paths in the listing. Keep its
      // subscription until the link itself goes away, including the interval
      // between removing and recreating an external directory.
      if (watch.directory && !wanted.has(link)) {
        const info = await fs.lstat(link).catch(() => null);
        if (!current()) return;
        if (info?.isSymbolicLink()) continue;
      }
      if (wanted.get(link) === "missing") continue;
      if (wanted.has(link) && watch.directory === (wanted.get(link) === "directory")) continue;
      watch.handle.dispose();
      this.watches.delete(link);
    }

    let firstFailure;
    for (const [link, kind] of wanted) {
      if (!current()) return;
      if (this.watches.has(link)) continue;
      try {
        await this.observe(link, kind);
      } catch (error) {
        if (error.code !== "ABORT_ERR") firstFailure ??= error;
      }
    }
    if (firstFailure && current()) throw firstFailure;
  }

  async observe(link, kind) {
    const directory = kind === "directory";
    const handle = directory
      ? this.client.watchDirectory(link, { recursive: true })
      : this.client.watchFile(link);
    this.watches.set(link, { handle, directory });
    handle.onDidChange((events) => {
      if (events.some(({ action }) => action !== "updated")) this.changed();
    });
    handle.onDidInvalidate(this.changed);
    handle.onDidError((error) => {
      // A dangling link does not tell us whether the returning target
      // will be a directory. Rebind with the kind found by the next walk.
      if (error.code === "EISDIR" || error.code === "ENOTDIR") this.changed();
    });
    try {
      await handle.ready;
      // Close the gap between the listing and the watcher's initial read.
      const target = await fs.stat(link, { throwIfNoEntry: false });
      if (this.watches.get(link)?.handle !== handle) return;
      const actual = !target ? "missing" : target.isDirectory() ? "directory" : "file";
      if (actual !== kind) this.changed();
    } catch (error) {
      handle.dispose();
      if (this.watches.get(link)?.handle === handle) this.watches.delete(link);
      if (error.code !== "EISDIR" && error.code !== "ENOTDIR") throw error;
    }
  }
};
