const { spawn } = require("child_process");
const path = require("path");
const { AlwaysIgnoredNames, merge, toRipgrepGlobArgs } = require("../ignored-names");
const RipgrepProcessQueue = require("./ripgrep-process-queue");

// How many paths to accumulate before handing a batch to the caller. Streaming
// in batches keeps a crawl of a large project from turning into one callback
// per file while still letting consumers render results before the crawl ends.
const PathsChunkSize = 100;

/**
 * Lists the files under a set of directories.
 *
 * This is the file-listing counterpart to `RipgrepDirectorySearcher`, which
 * searches file *contents*. Both drive the bundled ripgrep binary, so the crawl
 * itself happens in a separate process: ripgrep honors `.gitignore` natively,
 * walks in parallel, and never blocks the renderer. What is left on this side is
 * splitting apart the NUL-terminated paths it streams back.
 *
 * It exists so that the ripgrep invocation lives in exactly one place. Every
 * consumer that rolled its own got some of these details right and some wrong:
 * the `app.asar.unpacked` rewrite, decoding stdout as UTF-8 so a multibyte
 * character never straddles a chunk boundary, excluding VCS metadata explicitly
 * because `--hidden` would otherwise list its internals, and — the subtle one
 * — only passing a positive `--glob` when the caller actually narrowed the
 * search, since in ripgrep a positive glob overrides the ignore files and would
 * silently defeat `core.excludeVcsIgnoredPaths`.
 *
 * @private
 */
module.exports = class RipgrepFileCrawler {
  #queue = new RipgrepProcessQueue();

  constructor() {
    this.rgPath = null;
  }

  /**
   * @public
   * @status public
   *
   * Lists the files under one or more directories.
   *
   * @param directoryPaths - an `Array` of absolute directory paths to crawl.
   * @param {Object} [options]
   * @param {Function} options.didFindPaths - called with an `Array` of absolute paths as they are found. Called several times over the life of one crawl.
   * @param {String} options.inclusion - glob scoping the crawl. `**` means "everything", and is treated as no restriction at all.
   * @param options.ignoredNames - an `Array` of `String` globs to exclude.
   * @param {Boolean} options.followSymlinks - whether to descend into symlinked directories (default: false).
   * @param {Boolean} options.excludeVcsIgnoredPaths - whether to honor VCS ignore files (default: true). ripgrep only consults `.gitignore` inside a repository, so a directory with no `.git` above it lists everything either way.
   * @param {Boolean} options.sort - whether to return paths in a stable order. Costs ripgrep its parallel walk, so only ask when the order is observable.
   * @returns {Promise} with a `cancel()` method that resolves the crawl early.
   */
  crawl(directoryPaths, options = {}) {
    // A single ripgrep walk receives one starting directory. Only separate
    // walks can reach the same absolute path through overlapping roots.
    const emittedPaths = directoryPaths.length > 1 ? new Set() : null;
    return this.#queue.run(directoryPaths, (directoryPath) =>
      this.crawlDirectory(directoryPath, options, emittedPaths),
    );
  }

  crawlDirectory(directoryPath, options, emittedPaths) {
    // Delay the require of @vscode/ripgrep to not mess with the snapshot creation.
    if (!this.rgPath) {
      this.rgPath = require("./ripgrep").rgPath;
    }

    const didFindPaths = options.didFindPaths || (() => {});
    // `--null` terminates each path with NUL instead of a newline. A newline is
    // a legal character in a POSIX filename, so splitting on one would break
    // such a path into two that do not exist.
    const args = ["--files", "--hidden", "--null"];

    if (options.sort) {
      args.push("--sort", "path");
    }

    // A positive glob overrides the ignore files, so only scope by the
    // inclusion when the caller actually narrowed it.
    if (options.inclusion && options.inclusion !== "**") {
      args.push("--glob", options.inclusion);
    }

    if (options.followSymlinks) {
      args.push("--follow");
    }

    if (options.excludeVcsIgnoredPaths === false) {
      // Disable only VCS ignore files; still honor `.ignore`/`.rgignore`,
      // matching project search's `--no-ignore-vcs` semantics.
      args.push("--no-ignore-vcs");
    }

    args.push(
      ...toRipgrepGlobArgs(merge(options.ignoredNames, AlwaysIgnoredNames), { exclude: true }),
    );

    // VCS metadata stays excluded through `AlwaysIgnoredNames`, regardless of
    // the VCS-ignore setting: `--hidden` would list its internals otherwise.

    // Normalize the common root once. A large walk can produce hundreds of
    // thousands of short names below a long root.
    const prefix = path.join(directoryPath, path.sep);
    let cancelled = false;
    const child = spawn(this.rgPath, args, { cwd: directoryPath });
    // Failure to start a walk (for example a missing root) should not
    // suppress other roots. Drain diagnostics without buffering them.
    const exited = new Promise((resolve) => {
      child.once("close", resolve);
      child.on("error", resolve);
    });
    child.stderr.resume();
    child.stdout.setEncoding("utf8");

    const promise = (async () => {
      let remainder = "";
      let batch = [];
      let count = 0;
      const found = (relativePath) => {
        if (!relativePath) return;
        const name = path.normalize(relativePath);
        const absolutePath =
          name === "." || name.startsWith("..") || path.isAbsolute(name)
            ? path.join(directoryPath, relativePath)
            : prefix + name;
        if (emittedPaths?.has(absolutePath)) return;
        emittedPaths?.add(absolutePath);
        batch.push(absolutePath);
        if (batch.length === PathsChunkSize) {
          didFindPaths(batch);
          batch = [];
        }
      };
      try {
        // Pulling chunks gives the process pipe backpressure while the UI
        // handles input, rather than buffering the whole tree in JS.
        for await (const chunk of child.stdout) {
          if (cancelled) break;
          const paths = (remainder + chunk).split("\0");
          remainder = paths.pop();
          for (const relativePath of paths) {
            found(relativePath);
            if (cancelled) break;
            if (++count === PathsChunkSize) {
              count = 0;
              const pause = this.#queue.checkpoint();
              if (pause) await pause;
              if (cancelled) break;
            }
          }
        }
        if (!cancelled) found(remainder);
        if (!cancelled && batch.length) didFindPaths(batch);
      } catch (error) {
        child.kill();
        if (!cancelled) throw error;
      } finally {
        await exited;
      }
    })();

    promise.cancel = () => {
      if (cancelled) return;
      cancelled = true;
      child.kill();
    };
    return promise;
  }
};
