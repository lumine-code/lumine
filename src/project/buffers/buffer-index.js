const { CompositeDisposable } = require("@lumine-code/event-kit");
const BufferPathObserver = require("./buffer-path-observer");
const { captureLifecycleError, throwLifecycleErrors } = require("../../base/lifecycle-errors");

function append(groups, key, entry) {
  let group = groups.get(key);
  if (!group) groups.set(key, (group = new Set()));
  group.add(entry);
}

function remove(groups, key, entry) {
  const group = groups.get(key);
  group.delete(entry);
  if (!group.size) groups.delete(key);
}

function first(group, retained) {
  if (!group) return;
  for (const entry of group) {
    if (!retained || retained.has(entry.buffer)) return entry;
  }
}

// Project order is independent of panes. Several distinct buffers can have
// the same exact path (including undefined), or share an ID during restore.
module.exports = class ProjectBufferIndex {
  entries = new Map();
  byId = new Map();
  byPath = new Map();
  paths = new BufferPathObserver();
  nextOrder = 0;

  add(buffer) {
    if (this.entries.has(buffer) || buffer.isDestroyed()) return;
    const subscriptions = new CompositeDisposable();
    const entry = { buffer, id: buffer.getId(), path: buffer.getPath(), subscriptions };
    this.insert(entry);
    subscriptions.add(
      this.paths.observe(buffer, (path) => this.updatePath(entry, path)),
      buffer.onDidDestroy(() => this.remove(buffer)),
    );
    return subscriptions;
  }

  insert(entry) {
    entry.order = this.nextOrder++;
    this.entries.set(entry.buffer, entry);
    append(this.byId, entry.id, entry);
    append(this.byPath, entry.path, entry);
  }

  updatePath(entry, path) {
    if (this.entries.get(entry.buffer) !== entry) return;
    if (path === entry.path) return;
    remove(this.byPath, entry.path, entry);
    entry.path = path;
    // Only a rename into an occupied path can violate insertion order.
    const group = this.byPath.get(path);
    if (group) {
      const entries = [...group, entry].sort((a, b) => a.order - b.order);
      this.byPath.set(path, new Set(entries));
    } else {
      append(this.byPath, path, entry);
    }
  }

  remove(buffer) {
    const entry = this.entries.get(buffer);
    if (!entry) return false;
    this.entries.delete(buffer);
    remove(this.byId, entry.id, entry);
    remove(this.byPath, entry.path, entry);
    entry.subscriptions.dispose();
    return true;
  }

  replace(buffers) {
    // Rebuild in the incoming order and keep the live subscriptions of dock
    // buffers that survived the project transition.
    const previous = this.entries;
    this.entries = new Map();
    this.byId.clear();
    this.byPath.clear();
    this.nextOrder = 0;
    for (const buffer of buffers) {
      if (!buffer || this.entries.has(buffer)) continue;
      const entry = previous.get(buffer);
      if (entry) {
        previous.delete(buffer);
        this.insert(entry);
      } else {
        this.add(buffer);
      }
    }
    const failures = [];
    for (const entry of previous.values())
      captureLifecycleError(failures, () => entry.subscriptions.dispose());
    throwLifecycleErrors(failures, "Unable to release all retired buffer subscriptions");
  }

  forPath(path) {
    this.paths.refresh();
    return first(this.byPath.get(path))?.buffer;
  }

  forPaths(paths) {
    this.paths.refresh();
    const matches = new Map();
    for (const path of paths) {
      const entries = this.byPath.get(path);
      if (entries && !matches.has(path))
        matches.set(
          path,
          Array.from(entries, (entry) => entry.buffer),
        );
    }
    return matches;
  }

  forId(id) {
    return first(this.byId.get(id))?.buffer;
  }

  retainedFor({ id, filePath }, retained) {
    if (!retained.size) return;
    this.paths.refresh();
    const byId = first(this.byId.get(id), retained);
    const byPath = filePath && first(this.byPath.get(filePath), retained);
    // Restore originally chose the first buffer matching either key.
    if (byPath && (!byId || byPath.order < byId.order)) return byPath.buffer;
    return byId?.buffer;
  }
};
