const path = require("path");

// Each file is stored once, in its immediate directory. Keeping descendants in
// every ancestor would multiply memory by path depth for very large projects.
module.exports = class FileIndexDirectoryTree {
  constructor(rootPath) {
    this.rootPath = rootPath;
    this.directories = new Map();
    this.root = this.ensureDirectory(rootPath);
  }

  ensureDirectory(directoryPath) {
    let directory = this.directories.get(directoryPath);
    if (directory) return directory;

    // Find the closest known ancestor before creating the missing branch.
    // Path depth is a property of the project, not of the JS call stack.
    const missing = [];
    while (!directory) {
      missing.push(directoryPath);
      const parent = path.dirname(directoryPath);
      if (directoryPath === this.rootPath || parent === directoryPath) break;
      directoryPath = parent;
      directory = this.directories.get(directoryPath);
    }
    while (missing.length) {
      const parent = directory ?? null;
      directory = { path: missing.pop(), parent, files: new Set(), children: new Set() };
      this.directories.set(directory.path, directory);
      parent?.children.add(directory);
    }
    return directory;
  }

  add(filePath) {
    this.ensureDirectory(path.dirname(filePath)).files.add(filePath);
  }

  delete(filePath) {
    let directory = this.directories.get(path.dirname(filePath));
    if (!directory?.files.delete(filePath)) return;
    while (directory.parent && directory.files.size === 0 && directory.children.size === 0) {
      this.directories.delete(directory.path);
      directory.parent.children.delete(directory);
      directory = directory.parent;
    }
  }

  *pathsUnder(indexPath) {
    if (this.directories.get(path.dirname(indexPath))?.files.has(indexPath)) yield indexPath;
    const directory = this.directories.get(indexPath);
    if (!directory) return;
    yield* this.descendants(directory);
  }

  *descendants(directory) {
    yield* directory.files;
    // Keep live iterators so callers can delete paths during traversal.
    const stack = [directory.children.values()];
    while (stack.length) {
      const next = stack.at(-1).next();
      if (next.done) {
        stack.pop();
        continue;
      }
      yield* next.value.files;
      if (next.value.children.size) stack.push(next.value.children.values());
    }
  }
};
