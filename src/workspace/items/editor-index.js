const path = require("node:path");
const { Disposable } = require("@lumine-code/event-kit");
const BufferPathObserver = require("../../project/buffers/buffer-path-observer");
const orderedPaneItems = require("./item-order");
const TextEditor = require("../../editor/text-editor");

// Paths are lexical. Resolving symlinks here would turn a lookup into I/O and
// would merge distinct documents opened through different names.
function pathKey(filePath) {
  if (typeof filePath !== "string" || !filePath) return;
  const resolved = path.resolve(filePath);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

function add(map, key, value) {
  let entries = map.get(key);
  if (!entries) map.set(key, (entries = new Set()));
  entries.add(value);
}

function remove(map, key, value) {
  const entries = map.get(key);
  if (entries.delete(value) && !entries.size) map.delete(key);
}

module.exports = class WorkspaceEditorIndex {
  constructor(workspace) {
    this.workspace = workspace;
    this.byId = new Map();
    this.byBuffer = new Map();
    this.byPath = new Map();
    this.byExactPath = new Map();
    this.paths = new BufferPathObserver();
  }

  updatePath(group, filePath) {
    if (group.path === filePath) return;
    if (group.key) {
      remove(this.byPath, group.key, group);
      remove(this.byExactPath, group.path, group);
    }
    group.path = filePath;
    group.key = pathKey(filePath);
    if (group.key) {
      add(this.byPath, group.key, group);
      add(this.byExactPath, filePath, group);
    }
  }

  // A path subscription follows the buffer until its final view leaves.
  // Give its callback a scope independent of the first registered editor.
  observeBuffer(buffer) {
    const group = { editors: new Set() };
    this.updatePath(group, buffer.getPath());
    group.subscription = this.paths.observe(buffer, (filePath) => {
      if (this.byBuffer.get(buffer) === group) this.updatePath(group, filePath);
    });
    this.byBuffer.set(buffer, group);
    return group;
  }

  register(item) {
    if (!(item instanceof TextEditor)) return;
    const buffer = item.getBuffer();
    const id = String(item.id);
    const group = this.byBuffer.get(buffer) ?? this.observeBuffer(buffer);
    group.editors.add(item);
    add(this.byId, id, item);
    return new Disposable(() => {
      remove(this.byId, id, item);
      group.editors.delete(item);
      if (group.editors.size) return;
      this.byBuffer.delete(buffer);
      this.updatePath(group, undefined);
      group.subscription.dispose();
    });
  }

  candidatesForPath(filePath, exact) {
    this.paths.refresh();
    const groups = exact ? this.byExactPath.get(filePath) : this.byPath.get(pathKey(filePath));
    if (!groups) return;
    if (groups.size === 1) return groups.values().next().value.editors;
    const matches = new Set();
    for (const group of groups) {
      for (const editor of group.editors) matches.add(editor);
    }
    return matches;
  }

  forPath(filePath, exact) {
    return orderedPaneItems(this.workspace, this.candidatesForPath(filePath, exact));
  }

  // Some build providers return a physical path for a document opened
  // through a symlink. Resolve each distinct spelling at most once on a miss.
  forAlias(filePath) {
    if (!this.byExactPath.size || typeof filePath !== "string" || !filePath) return [];
    const realpath = require("node:fs").realpathSync.native;
    let physical;
    try {
      physical = realpath(filePath);
    } catch {
      return [];
    }
    if (physical !== filePath) {
      const editors = this.forPath(physical, false);
      if (editors.length) return editors;
    }
    const key = pathKey(physical);
    for (const source of this.byExactPath.keys()) {
      try {
        if (pathKey(realpath(source)) !== key) continue;
      } catch {
        // A removed file or a virtual document has no physical alias.
        continue;
      }
      const editors = this.forPath(source, true);
      if (editors.length) return editors;
    }
    return [];
  }

  forBuffer(buffer) {
    return orderedPaneItems(this.workspace, this.byBuffer.get(buffer)?.editors);
  }

  forId(id) {
    return orderedPaneItems(this.workspace, this.byId.get(String(id)))[0];
  }
};
