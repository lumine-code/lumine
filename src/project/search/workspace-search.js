const path = require("path");
const { Disposable } = require("@lumine-code/event-kit");
const { captureLifecycleError, throwLifecycleErrors } = require("../../base/lifecycle-errors");
const { AlwaysIgnoredNames, compile, merge } = require("../directories/ignored-names");
const { plans } = require("./project-search-replacements");
const RipgrepDirectorySearcher = require("./ripgrep-directory-searcher");
const Task = require("../../platform/process/task");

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

function cancellableSearch(targets, start) {
  const searches = [];
  let cancelled = false;

  function cancel() {
    if (cancelled) return;
    cancelled = true;
    const failures = [];
    for (const search of searches) captureLifecycleError(failures, () => search.cancel());
    throwLifecycleErrors(failures, "Unable to cancel all directory searches");
  }

  async function run() {
    try {
      for (const target of targets) searches.push(start(target));
      await Promise.all(searches);
      return cancelled ? "cancelled" : null;
    } catch (error) {
      // Starting a later root can throw before Promise.all sees the first
      // jobs. Observe them all, even if a provider fails to cancel.
      const settled = Promise.allSettled(searches);
      const failures = [error];
      captureLifecycleError(failures, cancel);
      // Wait for sibling processes to release their working directories.
      // A broken cancellation may leave a provider pending indefinitely.
      if (failures.length === 1) await settled;
      throwLifecycleErrors(failures, "Search and cancellation failed");
    }
  }

  const result = run();
  result.cancel = cancel;
  return result;
}

function literalTargets(scopes, projectDirectories, ignoredNames) {
  if (!Array.isArray(scopes) || scopes.length === 0) return [];

  const roots = new Map(projectDirectories.map((directory) => [directory.getPath(), directory]));
  const selectedPathsByRoot = new Map();
  const targets = [];
  for (const scope of scopes) {
    const { kind, rootPath, relativePath } = scope ?? {};
    const directory = roots.get(rootPath);
    if (
      !directory ||
      kind !== "literal-directory" ||
      !path.isAbsolute(rootPath) ||
      typeof relativePath !== "string" ||
      relativePath.includes("\0") ||
      path.parse(relativePath).root
    ) {
      continue;
    }

    const relativeDirectory = path.relative(rootPath, path.join(rootPath, relativePath));
    if (
      relativeDirectory === ".." ||
      relativeDirectory.startsWith(".." + path.sep) ||
      path.isAbsolute(relativeDirectory) ||
      ignoredNames.matches(relativeDirectory)
    ) {
      continue;
    }

    let selectedPaths = selectedPathsByRoot.get(rootPath);
    if (!selectedPaths) selectedPathsByRoot.set(rootPath, (selectedPaths = new Set()));
    if (selectedPaths.has(relativeDirectory)) continue;
    selectedPaths.add(relativeDirectory);
    targets.push({ directory, relativeDirectory });
  }
  return targets;
}

module.exports = class WorkspaceSearch {
  #config;
  #project;
  #fallback = new RipgrepDirectorySearcher();
  #providers = [];
  #replacementQueue = Promise.resolve();

  constructor({ config, project }) {
    this.#config = config;
    this.#project = project;
  }

  addProvider(searcher, delivery) {
    const registration = { searcher, delivery };
    this.#providers.unshift(registration);
    return new Disposable(() => {
      const index = this.#providers.indexOf(registration);
      if (index >= 0) this.#providers.splice(index, 1);
    });
  }

  dispose() {
    this.#providers.length = 0;
  }

  scan(regex, options = {}, iterator) {
    if (typeof options === "function") {
      iterator = options;
      options = {};
    }

    const config = this.#config;
    const coreIgnoredNames =
      options.useCoreIgnoredNames === false ? [] : (config.get("core.ignoredNames") ?? []);
    const ignoredNames = compile(merge(AlwaysIgnoredNames, coreIgnoredNames, options.ignoredNames));
    const excludeVcsIgnores =
      options.excludeVcsIgnoredPaths ?? config.get("core.excludeVcsIgnoredPaths") ?? true;
    const searchOptions = {
      includeHidden: true,
      excludeVcsIgnores,
      exclusions: ignoredNames.patterns,
      follow: config.get("core.followSymlinks"),
      leadingContextLineCount: options.leadingContextLineCount || 0,
      trailingContextLineCount: options.trailingContextLineCount || 0,
      PCRE2: options.PCRE2,
      prepareReplacement: options.prepareReplacement,
      didMatch: iterator,
      didError: (error) => iterator(null, error),
    };
    const didSearchPaths = countSearchedPaths(options.onPathsSearched);
    const projectDirectories = this.#project.getDirectories();

    const hasLiteralUnion = options.pathScopes !== undefined;
    if (hasLiteralUnion || options.pathScope !== undefined) {
      const scopes = hasLiteralUnion ? options.pathScopes : [options.pathScope];
      const targets = literalTargets(scopes, projectDirectories, ignoredNames);
      const inclusions = hasLiteralUnion ? (options.paths ?? []) : [];
      let didMatch = iterator;
      if (targets.length > 1) {
        const seen = new Set();
        didMatch = (result) => {
          // An explicitly searched descendant can include files an ancestor scan ignores.
          if (seen.has(result.filePath)) return;
          seen.add(result.filePath);
          if (typeof options.onPathsSearched === "function") options.onPathsSearched(seen.size);
          iterator(result);
        };
      }
      // The v1 provider contract only understands globs and can widen a literal scope.
      return cancellableSearch(targets, ({ directory, relativeDirectory }) =>
        this.#fallback.search([directory], regex, {
          ...searchOptions,
          inclusions,
          relativeDirectory,
          didMatch,
          didSearchPaths:
            targets.length > 1 ? () => {} : (count) => didSearchPaths(directory, count),
        }),
      );
    }

    const roots = this.#project.getPaths();
    let rootPatterns;
    if (roots.length > 1 && options.paths) {
      const rootBasenames = new Set(roots.map((root) => path.basename(root)));
      rootPatterns = options.paths.map((pattern) => rootPattern(pattern, rootBasenames));
    }
    const onlyExclusions = rootPatterns?.every(([, pattern]) => pattern.startsWith("!"));
    const targets = [];
    for (const directory of projectDirectories) {
      const inclusions = rootPatterns
        ? pathsForDirectory(directory, rootPatterns, onlyExclusions)
        : undefined;
      if (inclusions !== null)
        targets.push({ directory, inclusions: inclusions ?? (options.paths || []) });
    }

    // Keep the original registrations, but choose the live provider just
    // before dispatch. Starting one root can retire a provider for the next.
    const providers = this.#providers.slice();
    return cancellableSearch(targets, ({ directory, inclusions }) => {
      let searcher = this.#fallback;
      for (const { searcher: provider, delivery } of providers) {
        if (delivery?.live === false) continue;
        if (provider.canSearchDirectory(directory) && delivery?.live !== false) {
          searcher = provider;
          break;
        }
      }
      return searcher.search([directory], regex, {
        ...searchOptions,
        inclusions,
        didSearchPaths: (count) => didSearchPaths(directory, count),
      });
    });
  }

  replace(regex, replacementText, filePaths, iterator) {
    const flags = regex.global ? regex.flags : `${regex.flags}g`;
    const query = { source: regex.source, flags };
    const jobs = [...new Set(filePaths)].map((filePath) => ({ filePath, regex: query }));
    return this.#replace(jobs, replacementText, iterator);
  }

  replaceSearchResults(replacementText, results, iterator) {
    const jobs = new Map();
    for (const result of results) {
      const { filePath } = result;
      if (jobs.has(filePath)) continue;
      jobs.set(
        filePath,
        plans.get(result) ?? {
          filePath,
          error: {
            code: "ERR_PROJECT_REPLACE_NO_PLAN",
            message: `The project search provider did not prepare replacements for ${filePath}.`,
          },
        },
      );
    }
    return this.#replace([...jobs.values()], replacementText, iterator);
  }

  #replace(jobs, replacementText, iterator) {
    if (!jobs.length) return Promise.resolve();
    const operation = this.#replacementQueue.then(() =>
      this.#runReplacement(jobs, replacementText, iterator),
    );
    this.#replacementQueue = operation.catch(() => {});
    return this.#project.writes.track(operation);
  }

  async #runReplacement(jobs, replacementText, iterator) {
    const byPath = this.#project.findBuffersForPaths(jobs.map(({ filePath }) => filePath));
    const targets = new Map();
    for (const buffers of byPath.values()) {
      for (const buffer of buffers)
        targets.set(buffer, { file: buffer.file, pathRevision: buffer.getPathRevision() });
    }
    // Text may change during the worker's write and must be merged. A new
    // backing file, even one that moved back to the original name, may not.
    const isCurrent = (buffer) => {
      const target = targets.get(buffer);
      return (
        !buffer.isDestroyed() &&
        buffer.file === target.file &&
        buffer.getPathRevision() === target.pathRevision
      );
    };
    await Promise.all(Array.from(targets.keys(), (buffer) => buffer.getFileWatchStartPromise()));
    const suspended = [];
    try {
      for (const buffer of targets.keys()) {
        if (!isCurrent(buffer)) continue;
        suspended.push(buffer);
        await buffer.beginFileOperation();
      }
      await new Promise((resolve, reject) => {
        let observerError;
        const task = Task.once(
          require.resolve("./replace-handler"),
          jobs,
          replacementText,
          [...byPath.keys()],
          () => (observerError ? reject(observerError) : resolve()),
        );
        if (!task.childProcess) {
          reject(new Error("Project replacement worker could not start."));
          return;
        }
        task.on("task:failed", reject);
        const deliver = (callback) => {
          try {
            callback();
          } catch (error) {
            // Let the worker complete publication and temporary-file cleanup.
            observerError ??= error;
          }
        };
        task.on("replace:path-replaced", ({ filePath, replacements, fileChanges }) =>
          deliver(() => {
            for (const buffer of byPath.get(filePath) ?? []) {
              if (isCurrent(buffer) && buffer.getPath() === filePath)
                buffer.applyFileChanges(fileChanges);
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
