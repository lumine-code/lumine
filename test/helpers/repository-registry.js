const path = require("node:path");
const { Emitter } = require("@lumine-code/event-kit");
const fs = require("node:fs");
const RepositoryRegistry = require("../../src/git/repository-registry");

function identity(directory, optional = false) {
  if (!directory) return null;
  const stats = fs.statSync(directory, { bigint: true, throwIfNoEntry: !optional });
  if (!stats || stats.ino === 0n) return null;
  const result = { device: String(stats.dev), inode: String(stats.ino) };
  if (stats.birthtimeNs !== 0n) result.birthtime = String(stats.birthtimeNs);
  return result;
}

class FakeRepository {
  // A linked worktree's Git directory is not `<workdir>/.git` but a directory
  // under the main repository's, so it is passed in for those.
  constructor(workingDirectory, gitDirectory = path.join(workingDirectory, ".git")) {
    this.workingDirectory = workingDirectory;
    this.gitDirectory = gitDirectory;
    fs.mkdirSync(this.gitDirectory, { recursive: true });
    this.gitDirectoryIdentity = identity(this.gitDirectory);
    this.workingDirectoryIdentity = identity(this.workingDirectory, true);
    this.emitter = new Emitter();
    this.destroyed = false;
    this.operations = null;
    this.refreshIndexCount = 0;
    this.refreshStatusCount = 0;
    this.refreshStatusSnapshotCount = 0;
    this.refreshRefsSnapshotCount = 0;
    this.scheduledStatusSnapshotRefreshCount = 0;
    this.scheduledRefsSnapshotRefreshCount = 0;
    this.statusSnapshot = { initialized: true };
    this.refsSnapshot = { initialized: true };
    this.workingDirectoryAliases = new Set();
    this.extraGitDirectoryAliases = new Set();
  }

  getStatusSnapshot() {
    return this.statusSnapshot;
  }

  getRefsSnapshot() {
    return this.refsSnapshot;
  }

  async refreshStatusSnapshot() {
    this.refreshStatusSnapshotCount++;
  }

  async refreshRefsSnapshot() {
    this.refreshRefsSnapshotCount++;
  }

  scheduleStatusSnapshotRefresh() {
    this.scheduledStatusSnapshotRefreshCount++;
  }

  scheduleRefsSnapshotRefresh() {
    this.scheduledRefsSnapshotRefreshCount++;
  }

  getWorkingDirectory() {
    return this.workingDirectory;
  }

  addWorkingDirectoryAlias(directoryPath) {
    this.workingDirectoryAliases.add(directoryPath);
  }

  removeWorkingDirectoryAlias(directoryPath) {
    const normalized = normalize(directoryPath);
    for (const alias of this.workingDirectoryAliases) {
      if (normalize(alias) === normalized) this.workingDirectoryAliases.delete(alias);
    }
    if (
      this.openedWorkingDirectoryPath &&
      normalize(this.openedWorkingDirectoryPath) === normalized
    ) {
      this.openedWorkingDirectoryPath = null;
    }
  }

  getWorkingDirectoryAliases() {
    return [
      this.workingDirectory || this.gitDirectory,
      this.openedWorkingDirectoryPath,
      ...this.workingDirectoryAliases,
    ].filter(Boolean);
  }

  addGitDirectoryAlias(directoryPath) {
    this.extraGitDirectoryAliases.add(directoryPath);
  }

  removeGitDirectoryAlias(directoryPath) {
    const normalized = normalize(directoryPath);
    for (const alias of this.extraGitDirectoryAliases) {
      if (normalize(alias) === normalized) this.extraGitDirectoryAliases.delete(alias);
    }
  }

  getGitDirectoryAliases() {
    return [this.gitDirectory, ...this.extraGitDirectoryAliases];
  }

  getGitDirectoryIdentity() {
    return this.gitDirectoryIdentity;
  }

  getWorkingDirectoryIdentity() {
    return this.workingDirectoryIdentity;
  }

  getPath() {
    return this.gitDirectory;
  }

  isDestroyed() {
    return this.destroyed;
  }

  isPresent() {
    return fs.existsSync(this.gitDirectory);
  }

  setOperations(operations) {
    this.operations = operations;
  }

  getOperations() {
    return this.operations;
  }

  refreshIndex() {
    this.refreshIndexCount++;
  }

  async refreshStatus() {
    this.refreshStatusCount++;
  }

  onDidDestroy(callback) {
    return this.emitter.once("did-destroy", callback);
  }

  onDidBecomeUnavailable(callback) {
    return this.emitter.on("did-become-unavailable", callback);
  }

  onDidChangeCachedState(callback) {
    return this.emitter.on("did-change-cached-state", callback);
  }

  becomeUnavailable(error = new Error("Repository unavailable")) {
    this.emitter.emit("did-become-unavailable", { repository: this, error });
  }

  destroy() {
    if (this.destroyed) return;
    this.destroyed = true;
    this.emitter.emit("did-destroy");
    this.emitter.dispose();
  }
}

class FakeProject {
  constructor(repositories) {
    this.repositories = repositories;
    this.directories = [];
    this.buffers = [];
    this.emitter = new Emitter();
  }

  getBuffers() {
    return this.buffers;
  }

  addBuffer(buffer) {
    this.buffers.push(buffer);
    this.emitter.emit("did-add-buffer", buffer);
  }

  onDidAddBuffer(callback) {
    return this.emitter.on("did-add-buffer", callback);
  }

  onDidChangeFiles(callback) {
    return this.emitter.on("did-change-files", callback);
  }

  emitFileChanges(events) {
    this.emitter.emit("did-change-files", events);
  }

  getDirectories() {
    return this.directories;
  }

  getDirectoryForProjectPath(filePath) {
    return directoryFor(filePath);
  }

  repositoryForPathFromProvidersCached(filePath) {
    return (
      this.repositories
        .filter((repository) => contains(repository.getWorkingDirectory(), filePath))
        .sort(
          (left, right) => right.getWorkingDirectory().length - left.getWorkingDirectory().length,
        )[0] || null
    );
  }

  async repositoryForPathFromProviders(filePath) {
    const repository = this.repositoryForPathFromProvidersCached(filePath);
    return repository && fs.existsSync(repository.getPath()) ? repository : null;
  }
}

function normalize(filePath) {
  const resolved = path.resolve(filePath);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

function contains(parentPath, childPath) {
  const parent = normalize(parentPath);
  const child = normalize(childPath);
  return child === parent || child.startsWith(`${parent}${path.sep}`);
}

function directoryFor(directoryPath) {
  return {
    getPath() {
      return directoryPath;
    },
    getRealPathSync() {
      return directoryPath;
    },
  };
}

function config(values = {}) {
  return {
    get(key) {
      return values[key];
    },
  };
}

function bufferFor(filePath) {
  const emitter = new Emitter();
  let currentPath = filePath;
  return {
    getPath() {
      return currentPath;
    },
    onDidChangePath(callback) {
      return emitter.on("did-change-path", callback);
    },
    onDidSave(callback) {
      return emitter.on("did-save", callback);
    },
    onDidReload(callback) {
      return emitter.on("did-reload", callback);
    },
    onDidDestroy(callback) {
      return emitter.once("did-destroy", callback);
    },
    save() {
      emitter.emit("did-save");
    },
    reload() {
      emitter.emit("did-reload");
    },
    destroy() {
      emitter.emit("did-destroy");
      emitter.dispose();
    },
    setPath(nextPath) {
      currentPath = nextPath;
      emitter.emit("did-change-path");
    },
  };
}

function createRegistry() {
  const repositories = [];
  const project = new FakeProject(repositories);
  const registry = new RepositoryRegistry({ project, config: config() });
  return { registry, project, repositories };
}

module.exports = {
  createRegistry,
  FakeRepository,
  config,
  directoryFor,
  bufferFor,
  normalize,
  contains,
};
