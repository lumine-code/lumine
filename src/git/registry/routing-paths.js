const fs = require("fs");
const path = require("path");

const REPOSITORY_READINESS_NAMES = new Set(
  ["HEAD", "objects", "refs"].map((name) =>
    process.platform === "win32" ? name.toLowerCase() : name,
  ),
);
const REPOSITORY_METADATA_NAMES = new Set([
  ...REPOSITORY_READINESS_NAMES,
  "commondir",
  "config",
  "config.worktree",
  "reftable",
  "gitdir",
]);
function normalizePath(filePath) {
  const resolved = path.resolve(filePath);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

function pathAliases(filePath) {
  return [normalizePath(filePath)];
}

function isGitMarkerName(name) {
  return process.platform === "win32" ? name.toLowerCase() === ".git" : name === ".git";
}

function projectWorktreeUpdatePath(rootPath, event) {
  if (event.action !== "updated" || event.oldPath || !event.path) return null;
  const relative = path.relative(rootPath, event.path);
  if (!relative || relative === ".." || path.isAbsolute(relative)) return null;
  const segments = relative.split(path.sep);
  return segments[0] === ".." || segments.some(isGitMarkerName) ? null : relative;
}

function gitMetadataName(filePath) {
  const name = path.basename(filePath || "");
  return process.platform === "win32" ? name.toLowerCase() : name;
}

function isGitMarkerPath(filePath) {
  return Boolean(filePath) && isGitMarkerName(path.basename(filePath));
}

function isWorktreeIndexName(name) {
  return (
    name === "index" ||
    name === "index.lock" ||
    /^sharedindex\.(?:[a-f0-9]{40}|[a-f0-9]{64})(?:\.lock)?$/.test(name)
  );
}

async function pathAliasesAsync(filePath) {
  const aliases = new Set(pathAliases(filePath));
  try {
    aliases.add(normalizePath(await fs.promises.realpath(filePath)));
  } catch (error) {
    if (error.code !== "ENOENT" && error.code !== "ENOTDIR") return Array.from(aliases);
    let ancestor = path.dirname(filePath);
    while (ancestor !== path.dirname(ancestor)) {
      try {
        const realAncestor = await fs.promises.realpath(ancestor);
        aliases.add(normalizePath(path.join(realAncestor, path.relative(ancestor, filePath))));
        break;
      } catch (ancestorError) {
        if (ancestorError.code !== "ENOENT" && ancestorError.code !== "ENOTDIR") break;
        ancestor = path.dirname(ancestor);
      }
    }
  }
  return Array.from(aliases);
}

function filesystemIdentitiesEqual(left, right) {
  return Boolean(
    left &&
    right &&
    left.device === right.device &&
    left.inode === right.inode &&
    (left.birthtime == null || right.birthtime == null || left.birthtime === right.birthtime),
  );
}

function filesystemIdentity(stats) {
  const inode = String(stats.ino);
  if (inode === "0") return null;
  const birthtime = stats.birthtimeNs == null ? null : String(stats.birthtimeNs);
  return {
    device: String(stats.dev),
    inode,
    ...(birthtime && birthtime !== "0" ? { birthtime } : {}),
  };
}

async function pathIsUnavailable(filePath, { directory = false } = {}) {
  if (!filePath) return false;
  try {
    const stat = await fs.promises.stat(filePath);
    return directory && !stat.isDirectory();
  } catch (error) {
    return error.code === "ENOENT" || error.code === "ENOTDIR";
  }
}

async function repositoryMarkerExists(directoryPath) {
  try {
    const marker = await fs.promises.stat(path.join(directoryPath, ".git"));
    if (marker.isDirectory() || marker.isFile()) return true;
  } catch (error) {
    if (error.code !== "ENOENT" && error.code !== "ENOTDIR") throw error;
  }

  const statOrNull = async (candidate) => {
    try {
      return await fs.promises.stat(candidate);
    } catch (error) {
      if (error.code === "ENOENT" || error.code === "ENOTDIR") return null;
      throw error;
    }
  };
  const [head, objects, refs] = await Promise.all([
    statOrNull(path.join(directoryPath, "HEAD")),
    statOrNull(path.join(directoryPath, "objects")),
    statOrNull(path.join(directoryPath, "refs")),
  ]);
  return Boolean(head?.isFile() && objects?.isDirectory() && refs?.isDirectory());
}

function pathContains(parentPath, childPath) {
  return pathAliases(parentPath).some((parent) =>
    pathAliases(childPath).some((child) => pathContainsNormalized(parent, child)),
  );
}

function pathContainsNormalized(parent, child) {
  const prefix = parent.endsWith(path.sep) ? parent : `${parent}${path.sep}`;
  return child === parent || child.startsWith(prefix);
}

function relocatedPath(filePath, moves, aliases = []) {
  let target = filePath;
  for (const move of moves) {
    let relative = relativeToAny(move.aliases, normalizePath(target));
    let aliased = false;
    if (relative == null && target === filePath) {
      for (const alias of aliases) {
        relative = relativeToAny(move.aliases, alias);
        if (relative != null) {
          aliased = true;
          break;
        }
      }
    }
    if (relative === "" || (move.isDirectory && relative != null)) {
      // Keep the path's original casing even though aliases are normalized.
      const suffix = relative
        ? aliased
          ? relative.split("/").join(path.sep)
          : target.slice(target.length - relative.length)
        : "";
      target = suffix ? path.join(move.newPath, suffix) : move.newPath;
    }
  }
  return target;
}

function hasPathOrAncestor(paths, filePath) {
  let candidate = filePath;
  while (true) {
    if (paths.has(candidate)) return true;
    const parent = path.dirname(candidate);
    if (parent === candidate) return false;
    candidate = parent;
  }
}

function pathDepth(relativePath) {
  if (!relativePath || relativePath === ".") return 0;
  return relativePath.split(/[\\/]+/).filter(Boolean).length;
}

function relativeToAny(parentPaths, childPath) {
  for (const parent of parentPaths) {
    if (childPath === parent) return "";
    const prefix = parent.endsWith(path.sep) ? parent : `${parent}${path.sep}`;
    if (childPath.startsWith(prefix)) {
      return childPath.slice(prefix.length).split(path.sep).join("/");
    }
  }
  return null;
}

module.exports = {
  REPOSITORY_READINESS_NAMES,
  REPOSITORY_METADATA_NAMES,
  normalizePath,
  pathAliases,
  isGitMarkerName,
  projectWorktreeUpdatePath,
  gitMetadataName,
  isGitMarkerPath,
  isWorktreeIndexName,
  pathAliasesAsync,
  filesystemIdentitiesEqual,
  filesystemIdentity,
  pathIsUnavailable,
  repositoryMarkerExists,
  pathContains,
  pathContainsNormalized,
  relocatedPath,
  hasPathOrAncestor,
  pathDepth,
  relativeToAny,
};
