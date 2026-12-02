const path = require("path");
const {
  ancestors,
  relativePath,
  isMissingPathError,
  fileIdentity,
  watchSourceKey,
} = require("./file-watch-paths");

// Plans canonical watch sources and location guards without acquiring native watches.
module.exports = class FileWatchSourcePlanner {
  #getFilesystem;
  #getPlatform;
  #stat;
  #planningFs;
  planningReads = new Map();

  constructor({ getFilesystem, getPlatform, stat }) {
    this.#getFilesystem = getFilesystem;
    this.#getPlatform = getPlatform;
    this.#stat = stat;
  }

  planningFilesystem() {
    if (this.#planningFs) return this.#planningFs;
    const filesystem = {};
    for (const method of ["stat", "lstat", "realpath", "readlink"]) {
      filesystem[method] = (targetPath, ...options) => {
        const key = `${method}\0${targetPath}`;
        let pending = this.planningReads.get(key);
        if (!pending) {
          pending = Promise.resolve().then(() =>
            this.#getFilesystem()[method](targetPath, ...options),
          );
          this.planningReads.set(key, pending);
          const forget = () => {
            if (this.planningReads.get(key) === pending) this.planningReads.delete(key);
          };
          pending.then(forget, forget);
        }
        return pending;
      };
    }
    this.#planningFs = filesystem;
    return filesystem;
  }

  async resolveTarget(targetPath, filesystem = this.#getFilesystem()) {
    const links = [];
    let current = path.parse(targetPath).root;
    let components = targetPath.slice(current.length).split(path.sep).filter(Boolean);
    let followed = 0;
    while (components.length) {
      const component = components.shift();
      if (component === ".") continue;
      if (component === "..") {
        current = path.dirname(current);
        continue;
      }
      const entry = path.join(current, component);
      let stat;
      try {
        stat = await filesystem.lstat(entry, { bigint: true });
      } catch (error) {
        if (!isMissingPathError(error)) throw error;
        // realpath on the complete target cannot resolve a dangling link.
        // Keep the missing suffix after the last existing, resolved component.
        return {
          path: path.join(await filesystem.realpath(current), component, ...components),
          stat: null,
          links,
        };
      }
      if (stat.isSymbolicLink()) {
        if (++followed > 40) {
          throw Object.assign(new Error(`Too many symbolic links: ${targetPath}`), {
            code: "ELOOP",
            path: targetPath,
          });
        }
        const parent = await filesystem.realpath(current);
        const target = await filesystem.readlink(entry);
        links.push({
          path: path.join(parent, component),
          parent,
          target,
          identity: fileIdentity(stat),
        });
        const normalizedTarget = path.sep === "\\" ? target.replaceAll("/", "\\") : target;
        const root = path.parse(normalizedTarget).root;
        current = root ? path.resolve(parent, root) : parent;
        // Keep dot segments until traversal: a preceding symbolic component
        // may change what `..` means, so path.resolve(target) here is unsafe.
        components = normalizedTarget
          .slice(root.length)
          .split(path.sep)
          .filter(Boolean)
          .concat(components);
      } else {
        current = entry;
        if (components.length && !stat.isDirectory()) {
          const blockedPath = await filesystem.realpath(current);
          return { path: path.join(blockedPath, ...components), stat: null, links, blockedPath };
        }
        if (!components.length) {
          return { path: await filesystem.realpath(current), stat, links };
        }
      }
    }
    return {
      path: await filesystem.realpath(current),
      stat: await this.#stat(current, filesystem),
      links,
    };
  }

  async #nearestDirectory(targetPath, filesystem = this.#getFilesystem()) {
    let current = targetPath;
    while (true) {
      if ((await this.#stat(current, filesystem))?.isDirectory())
        return filesystem.realpath(current);
      const parent = path.dirname(current);
      if (parent === current) {
        throw Object.assign(new Error(`No existing directory for ${targetPath}`), {
          code: "ENOENT",
          path: targetPath,
        });
      }
      current = parent;
    }
  }

  async plan(logical, coalesce = false) {
    const filesystem = coalesce ? this.planningFilesystem() : this.#getFilesystem();
    const resolution = await this.resolveTarget(logical.path, filesystem);
    const targetStat = resolution.stat;
    if (targetStat && targetStat.isDirectory() !== (logical.kind === "directory")) {
      throw Object.assign(new Error(`Expected a ${logical.kind}: ${logical.path}`), {
        code: logical.kind === "directory" ? "ENOTDIR" : "EISDIR",
        path: logical.path,
      });
    }
    const canonicalTarget = resolution.path;
    const guardTarget = resolution.blockedPath || canonicalTarget;
    const descriptors = new Map();
    const add = async (directoryPath, recursive, guardPath, main = false, guard = false) => {
      // Canonical targets and resolved link parents can request the same source
      // as both a location guard and a main binding. The descriptor already
      // carries this plan's metadata; another stat/realpath would be discarded.
      let descriptor = descriptors.get(watchSourceKey(directoryPath, recursive, guard));
      if (descriptor) {
        if (guardPath)
          descriptor.guardPaths.add(path.join(descriptor.directory, path.basename(guardPath)));
        if (main) descriptor.main = true;
        return true;
      }
      const stat = await this.#stat(directoryPath, filesystem);
      if (!stat?.isDirectory()) return false;
      const canonical = await filesystem.realpath(directoryPath);
      const key = watchSourceKey(canonical, recursive, guard);
      descriptor = descriptors.get(key);
      if (!descriptor) {
        descriptor = {
          key,
          directory: canonical,
          recursive,
          guard,
          identity: fileIdentity(stat),
          guardPaths: new Set(),
          main: false,
        };
        descriptors.set(key, descriptor);
      }
      if (guardPath) descriptor.guardPaths.add(path.join(canonical, path.basename(guardPath)));
      if (main) descriptor.main = true;
      return true;
    };
    const addGuards = async (directoryPath, leafTarget = null) => {
      const chain = ancestors(directoryPath);
      for (let i = 0; i < chain.length; i++) {
        const child = chain[i + 1] || leafTarget;
        if (!child) break;
        if (!(await add(chain[i], false, child))) break;
      }
    };
    if (this.#getPlatform() === "darwin") {
      // FSEvents WatchRoot detects relocation of an ordinary source. Watching
      // every ancestor would create a volume-wide FSEvents stream at `/`.
      // Only symbolic-link entries and missing-target anchors need separate
      // vnode guards, whose events describe directory membership, not content.
      for (const link of resolution.links) await add(link.parent, false, link.path, false, true);
      if (!targetStat) {
        const anchor = await this.#nearestDirectory(path.dirname(guardTarget), filesystem);
        const relative = relativePath(anchor, guardTarget);
        const child = path.join(anchor, relative.split(path.sep)[0]);
        await add(anchor, false, child, false, true);
      }
    } else {
      // Every traversed link matters, including links in a target chain that
      // are outside both the original alias and the final resolved target.
      for (const link of resolution.links) await addGuards(link.parent, link.path);
      if (logical.kind === "file" || resolution.blockedPath)
        await addGuards(path.dirname(guardTarget), guardTarget);
      else await addGuards(guardTarget);
    }
    if (logical.kind === "file") {
      if (targetStat || (this.#getPlatform() !== "darwin" && !resolution.blockedPath)) {
        await add(path.dirname(canonicalTarget), false, null, true);
      }
    } else if (targetStat) {
      await add(canonicalTarget, logical.recursive, null, true);
    }
    // A main shallow source already observes membership at its own root.
    // Reuse it for link-entry guards requested by this same subscription.
    for (const [key, descriptor] of descriptors) {
      if (!descriptor.guard) continue;
      const main = [...descriptors.values()].find(
        (candidate) =>
          candidate.main && !candidate.recursive && candidate.directory === descriptor.directory,
      );
      if (!main) continue;
      for (const guardedPath of descriptor.guardPaths) main.guardPaths.add(guardedPath);
      descriptors.delete(key);
    }
    const topology = [
      canonicalTarget,
      resolution.blockedPath || null,
      resolution.links.map(({ path: linkPath, target, identity }) => [linkPath, target, identity]),
      [...descriptors.values()].map((descriptor) => [
        descriptor.key,
        descriptor.identity,
        [...descriptor.guardPaths],
        descriptor.main,
      ]),
    ];
    return {
      descriptors,
      stat: targetStat,
      canonicalTarget,
      topology: JSON.stringify(topology),
      signature: JSON.stringify([topology, Boolean(targetStat)]),
    };
  }
};
