const { spawn, fork } = require("child_process");
const { lstat, stat } = require("node:fs/promises");
const path = require("path");
const { AlwaysIgnoredNames, merge, toRipgrepGlobArgs } = require("../directories/ignored-names");
const RipgrepProcessQueue = require("./ripgrep-process-queue");

// How many paths to accumulate before handing a batch to the caller. Streaming
// in batches keeps a crawl of a large project from turning into one callback
// per file while still letting consumers render results before the crawl ends.
const PathsChunkSize = 100;
const DiagnosticLimit = 1024 * 1024;

// Unlike --json, --files has no final summary. Exit 2 also covers invalid
// arguments and inaccessible directories, so accept only link diagnostics
// that we can verify on disk. Never use a diagnostic as an absolute path.
async function skippedLinks(root, diagnostics, cancelled) {
  const links = new Set();
  for (const line of diagnostics.split(/\r?\n/)) {
    if (cancelled()) return;
    if (line.startsWith("rg: File system loop found: ")) continue;
    const match = /^rg: \.[/\\](.+?): /.exec(line);
    if (!match) return;
    const file = path.resolve(root, match[1]);
    const relative = path.relative(root, file);
    if (
      !relative ||
      path.isAbsolute(relative) ||
      relative === ".." ||
      relative.startsWith(".." + path.sep)
    )
      return;
    const info = await lstat(file).catch(() => null);
    if (!info?.isSymbolicLink()) return;
    links.add(file);
  }
  return links;
}

/**
 * Lists the files under a set of directories.
 *
 * This is the file-listing counterpart to `RipgrepDirectorySearcher`, which
 * searches file *contents*. Ordinary listings use ripgrep. When the live index
 * follows links, a Node worker reads directory entries and reports link kinds
 * in the same NUL-delimited stream as the file paths.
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

  startListing(directoryPath, options) {
    const ignoredNames = merge(options.ignoredNames, AlwaysIgnoredNames);
    if (options.linkScan) {
      const child = fork(require.resolve("./file-index-worker"), [], {
        cwd: directoryPath,
        env: { ...process.env, ELECTRON_RUN_AS_NODE: "1", ELECTRON_NO_ATTACH_CONSOLE: "1" },
        execArgv: [],
        silent: true,
        windowsHide: true,
      });
      child.once("spawn", () => {
        if (!child.killed && child.connected)
          child.send({
            ignoredNames,
            excludeVcsIgnoredPaths: options.excludeVcsIgnoredPaths,
            scopes: options.linkScan.scopes,
          });
      });
      return child;
    }

    this.rgPath ??= require("./ripgrep").rgPath;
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

    args.push(...toRipgrepGlobArgs(ignoredNames, { exclude: true }));
    return spawn(this.rgPath, args, { cwd: directoryPath, windowsHide: true });
  }

  crawlDirectory(directoryPath, options, emittedPaths) {
    const scan = options.linkScan;
    const didFindPaths = options.didFindPaths || (() => {});

    // Normalize the common root once. A large walk can produce hundreds of
    // thousands of short names below a long root.
    const prefix = path.join(directoryPath, path.sep);
    let cancelled = false;
    const child = this.startListing(directoryPath, options);
    let processError;
    let diagnostics = "";
    const exited = new Promise((resolve) => child.once("close", resolve));
    child.on("error", (error) => (processError = error));
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk) => {
      if (cancelled || processError) return;
      if (diagnostics.length + chunk.length > DiagnosticLimit) {
        processError = new Error("File discovery produced more than 1 MiB of diagnostics.");
        child.kill();
      } else diagnostics += chunk;
    });
    child.stdout.setEncoding("utf8");

    const promise = (async () => {
      let remainder = "";
      let batch = [];
      let count = 0;
      const found = (record) => {
        if (!record) return;
        let absolutePath;
        if (scan) {
          if (record === "i") {
            scan.needsPolicyCheck = true;
            return;
          }
          // The worker emits native relative components without a ./ prefix.
          // Keep the regular file fast path free of normalization and stats.
          absolutePath = prefix + record.slice(1);
          if (record[0] !== "f") {
            const kind = { l: "file", d: "directory", m: "missing" }[record[0]];
            if (!kind) throw new Error("Unrecognized file discovery record.");
            scan.links.set(absolutePath, kind);
            if (kind !== "file") return;
          }
        } else {
          const name = path.normalize(record);
          absolutePath =
            name === "." || name.startsWith("..") || path.isAbsolute(name)
              ? path.join(directoryPath, record)
              : prefix + name;
        }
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
          if (cancelled || processError) break;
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
        const code = await exited;
        if (cancelled) return;
        if (processError) {
          // A removed root is empty. ENOENT for the executable itself is a
          // failed refresh and must not replace the last known listing.
          if (
            processError.code === "ENOENT" &&
            !(await stat(directoryPath, { throwIfNoEntry: false }))
          )
            return;
          throw processError;
        }
        if (remainder) throw new Error("File discovery ended with a truncated path.");
        if (code !== 0 && (scan || code !== 1)) {
          const detail = diagnostics.trimEnd();
          const links =
            !scan && code === 2 && options.followSymlinks && detail
              ? await skippedLinks(directoryPath, detail, () => cancelled)
              : null;
          if (cancelled) return;
          if (!links) throw new Error(detail || "File discovery ended unexpectedly.");
          for (const link of links) options.didSkipLink?.(link);
        }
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
