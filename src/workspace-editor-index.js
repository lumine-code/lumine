const path = require("node:path");
const { Disposable } = require("@lumine-code/event-kit");
const BufferPathObserver = require("./buffer-path-observer");
const TextEditor = require("./text-editor");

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

  register(item) {
    if (!(item instanceof TextEditor)) return;
    const buffer = item.getBuffer();
    const id = String(item.id);
    let group = this.byBuffer.get(buffer);
    if (!group) {
      group = { editors: new Set() };
      this.updatePath(group, buffer.getPath());
      group.subscription = this.paths.observe(buffer, (filePath) => {
        if (this.byBuffer.get(buffer) === group) this.updatePath(group, filePath);
      });
      this.byBuffer.set(buffer, group);
    }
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

  forPath(filePath, exact) {
    this.paths.refresh();
    const groups = exact ? this.byExactPath.get(filePath) : this.byPath.get(pathKey(filePath));
    if (!groups) return [];
    if (groups.size === 1) {
      const group = groups.values().next().value;
      return this.inWorkspaceOrder(group.editors);
    }
    const matches = [];
    for (const group of groups) {
      for (const editor of group.editors) matches.push(editor);
    }
    return this.inWorkspaceOrder(matches);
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
    return this.inWorkspaceOrder(this.byBuffer.get(buffer)?.editors);
  }

  forId(id) {
    return this.inWorkspaceOrder(this.byId.get(String(id)))[0];
  }

  // Registration order does not survive reordering tabs or moving a split to
  // another window. Only ambiguous hits need to consult the current layout.
  inWorkspaceOrder(candidates) {
    if (!candidates) return [];
    if (candidates.size === 1) {
      const editor = candidates.values().next().value;
      return !editor.isDestroyed() && this.workspace.paneForItem(editor) ? [editor] : [];
    }
    const byPane = new Map();
    for (const editor of candidates) {
      if (editor.isDestroyed()) continue;
      const pane = this.workspace.paneForItem(editor);
      if (pane) add(byPane, pane, editor);
    }
    const ordered = [];
    const panes = byPane.size > 1 ? this.workspace.getPanes() : byPane.keys();
    for (const pane of panes) {
      const wanted = byPane.get(pane);
      if (!wanted) continue;
      if (wanted.size === 1) ordered.push(wanted.values().next().value);
      else for (const item of pane.getItems()) if (wanted.has(item)) ordered.push(item);
    }
    return ordered;
  }
};
