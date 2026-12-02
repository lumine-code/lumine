const path = require("path");
const { Disposable } = require("@lumine-code/event-kit");
const { AlwaysIgnoredNames, compile, merge } = require("./ignored-names");
const RipgrepDirectorySearcher = require("./ripgrep-directory-searcher");
const Task = require("./task");

// With multiple roots, a leading segment that names one of them limits the
// pattern to that root. A bare negated root name excludes it entirely.
function rootPattern(pattern, rootBasenames) {
  const negated = pattern.startsWith("!");
  const prefix = negated ? "!" : "";
  const normalized = (negated ? pattern.slice(1) : pattern).replace(/\\/g, "/");
  if (!normalized) return [null, ""];

  const slash = normalized.indexOf("/");
  const basename = slash === -1 ? normalized : normalized.slice(0, slash);
  if (!rootBasenames.has(basename)) return [null, prefix + normalized];
  return [basename, prefix + (slash === -1 ? "" : normalized.slice(slash + 1))];
}

function pathsForDirectory(directory, rootPatterns, onlyExclusions) {
  const basename = path.basename(directory.getPath());
  const inclusions = [];
  for (const [root, pattern] of rootPatterns) {
    if (root === null) {
      inclusions.push(pattern);
    } else if (root === basename) {
      if (pattern === "!") return null;
      inclusions.push(pattern);
    }
  }
  if (inclusions.length === 0 && !onlyExclusions) return null;
  return inclusions;
}

function countSearchedPaths(onPathsSearched) {
  if (typeof onPathsSearched !== "function") return () => {};
  const counts = new Map();
  let total = 0;
  return (directory, count) => {
    total += count - (counts.get(directory) ?? 0);
    counts.set(directory, count);
    return onPathsSearched(total);
  };
}

function cancellableSearch(searches) {
  let cancelled = false;
  const cancelSearches = () => {
    for (const search of searches) search.cancel();
  };
  const result = Promise.all(searches).then(
    () => (cancelled ? "cancelled" : null),
    (error) => {
      cancelSearches();
      throw error;
    },
  );
  result.cancel = () => {
    cancelled = true;
    cancelSearches();
  };
  return result;
}

module.exports = class WorkspaceSearch {
  #config;
  #project;
  #fallback = new RipgrepDirectorySearcher();
  #providers = [];
  #subscription;

  constructor({ config, project }) {
    this.#config = config;
    this.#project = project;
  }

  connect(serviceHub) {
    this.dispose();
    this.#subscription = serviceHub.consume("workspace.search-provider", "^1.0.0", (searcher) => {
      const registration = { searcher };
      this.#providers.unshift(registration);
      return new Disposable(() => {
        const index = this.#providers.indexOf(registration);
        this.#providers.splice(index, 1);
      });
    });
  }

  dispose() {
    this.#subscription?.dispose();
    this.#subscription = null;
  }

  scan(regex, options = {}, iterator) {
    if (typeof options === "function") {
      iterator = options;
      options = {};
    }

    const config = this.#config;
    const coreIgnoredNames =
      options.useCoreIgnoredNames === false ? [] : (config.get("core.ignoredNames") ?? []);
    const exclusions = compile(
      merge(AlwaysIgnoredNames, coreIgnoredNames, options.ignoredNames),
    ).patterns;
    const excludeVcsIgnores =
      options.excludeVcsIgnoredPaths ?? config.get("core.excludeVcsIgnoredPaths") ?? true;

    const roots = this.#project.getPaths();
    let rootPatterns;
    if (roots.length > 1 && options.paths) {
      const rootBasenames = new Set(roots.map((root) => path.basename(root)));
      rootPatterns = options.paths.map((pattern) => rootPattern(pattern, rootBasenames));
    }
    const onlyExclusions = rootPatterns?.every(([, pattern]) => pattern.startsWith("!"));
    const directoriesBySearcher = new Map();
    for (const directory of this.#project.getDirectories()) {
      const inclusions = rootPatterns
        ? pathsForDirectory(directory, rootPatterns, onlyExclusions)
        : undefined;
      if (inclusions === null) continue;

      let searcher = this.#fallback;
      for (const registration of this.#providers) {
        if (registration.searcher.canSearchDirectory(directory)) {
          searcher = registration.searcher;
          break;
        }
      }
      let directories = directoriesBySearcher.get(searcher);
      if (!directories) directoriesBySearcher.set(searcher, (directories = []));
      directories.push({ directory, inclusions });
    }

    const didSearchPaths = countSearchedPaths(options.onPathsSearched);
    const searches = [];
    for (const [searcher, directories] of directoriesBySearcher) {
      const searchOptions = {
        inclusions: options.paths || [],
        includeHidden: true,
        excludeVcsIgnores,
        exclusions,
        follow: config.get("core.followSymlinks"),
        leadingContextLineCount: options.leadingContextLineCount || 0,
        trailingContextLineCount: options.trailingContextLineCount || 0,
        PCRE2: options.PCRE2,
        didMatch: iterator,
        didError: (error) => iterator(null, error),
      };
      for (const { directory, inclusions } of directories) {
        searches.push(
          searcher.search([directory], regex, {
            ...searchOptions,
            inclusions: inclusions ?? searchOptions.inclusions,
            didSearchPaths: (count) => didSearchPaths(directory, count),
          }),
        );
      }
    }

    return cancellableSearch(searches);
  }

  async replace(regex, replacementText, filePaths, iterator) {
    const requestedPaths = [...new Set(filePaths)];
    if (requestedPaths.length === 0) return;

    const requestedPathSet = new Set(requestedPaths);
    const openBuffers = this.#project
      .getBuffers()
      .filter((buffer) => requestedPathSet.has(buffer.getPath()))
      .map((buffer) => ({ buffer, file: buffer.file, path: buffer.getPath() }));
    await Promise.all(openBuffers.map(({ buffer }) => buffer.getFileWatchStartPromise()));
    const suspended = [];
    try {
      for (const { buffer } of openBuffers) {
        if (buffer.isDestroyed()) continue;
        suspended.push(buffer);
        await buffer.beginFileOperation();
      }
      await new Promise((resolve, reject) => {
        const flags = regex.global ? regex.flags : `${regex.flags}g`;
        const task = Task.once(
          require.resolve("./replace-handler"),
          requestedPaths,
          regex.source,
          flags,
          replacementText,
          openBuffers.map(({ path }) => path),
          () => resolve(),
        );
        const deliver = (callback) => {
          try {
            callback();
          } catch (error) {
            task.terminate();
            reject(error);
          }
        };
        task.on("replace:path-replaced", ({ filePath, replacements, fileChanges }) =>
          deliver(() => {
            for (const entry of openBuffers) {
              if (
                entry.path === filePath &&
                entry.buffer.file === entry.file &&
                entry.buffer.getPath() === filePath
              ) {
                entry.buffer.applyFileChanges(fileChanges);
              }
            }
            iterator({ filePath, replacements });
          }),
        );
        task.on("replace:file-error", (error) => deliver(() => iterator(null, error)));
      });
    } finally {
      await Promise.all(suspended.map((buffer) => buffer.endFileOperation()));
    }
  }
};
