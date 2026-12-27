const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const GitRepositoryStatusProvider = require("../providers/status-provider");
const GitRepositoryRefsProvider = require("../providers/refs-provider");
const GitRepositoryDiffProvider = require("../providers/diff-provider");
const GitRepositoryHistoryProvider = require("../providers/history-provider");
const {
  applyFileEndpointPaths,
  parseDiffFileStatuses,
  parseDiffPatch,
} = require("../diff/repository-diff");
const {
  parseBlamePorcelain,
  parseCommitRecords,
  parseNameStatusTokens,
} = require("../repository-history");
const { parseHead, parseRefsSnapshot, parseRemotes } = require("../snapshots/refs");
const { parseStatusSnapshot } = require("../snapshots/status");
const GitLineDiffWorker = require("../diff/line-diff-worker-client");
const { AUTO_FALLBACK } = require("../diff/diff-options");
const { assertGitRevision } = require("../revision");
const RepositoryResourceQueue = require("../operations/resource-queue");
const { REPOSITORY_SAFE_DIRECTORY } = require("./git-runner");
const {
  assertRepositoryDescriptorAvailableAsync,
  discoverRepositoryDescriptorAsync,
  ERR_GIT_REPOSITORY_UNAVAILABLE,
} = require("../git-repository-descriptor");

const MAX_OBJECT_BYTES = 256 * 1024 * 1024;
const WORKER_WRITE_TURN = Symbol("worker-write-turn");

function writeDomain(descriptor, fallback) {
  const directory = path.resolve(
    descriptor?.commonDirectory || descriptor?.gitDirectory || fallback || process.cwd(),
  );
  return process.platform === "win32" ? directory.toLowerCase() : directory;
}

function errorForPendingWrite(failure) {
  if (!failure.terminationUnverified) return;
  const error = new Error(
    `A previous Git command may still be writing to this repository. ${failure.message}`,
    { cause: failure },
  );
  error.code = "ERR_GIT_HOST_UNVERIFIED_TERMINATION";
  error.outcome = "not-started";
  error.retriable = false;
  return error;
}

const MAX_SUBMODULE_CACHE_ENTRIES = 1000;
// At most one large response per host, up to 16 MiB in UTF-16 storage.
const MIN_STATUS_CACHE_UNITS = 64 * 1024;
const MAX_STATUS_CACHE_UNITS = 8 * 1024 * 1024;
const EMPTY_SUBMODULE_PATHS = Object.freeze([]);
const VALIDATED_REPOSITORY_DESCRIPTOR = Symbol("validated-repository-descriptor");
const DEFER_REPOSITORY_READ_POSTFLIGHT = Symbol("defer-repository-read-postflight");

function workingDirectoryFor(descriptor) {
  return descriptor.workingDirectory || descriptor.gitDirectory;
}

function snapshotFingerprint(value) {
  const { generation: _generation, ...stableValue } = value;
  return crypto.createHash("sha256").update(JSON.stringify(stableValue)).digest("hex");
}

function snapshotSection(value, knownFingerprint) {
  const fingerprint = snapshotFingerprint(value);
  return fingerprint === knownFingerprint
    ? { fingerprint, unchanged: true }
    : { fingerprint, unchanged: false, value };
}

function compareStatusEntries(left, right) {
  if (left.path < right.path) return -1;
  if (left.path > right.path) return 1;
  return 0;
}

function canonicalStatusSnapshot(snapshot) {
  return Object.freeze({
    ...snapshot,
    submodulePaths: Object.freeze([...snapshot.submodulePaths].sort()),
    files: Object.freeze([...snapshot.files].sort(compareStatusEntries)),
  });
}

function canonicalRefsSnapshot(snapshot) {
  return Object.freeze({
    ...snapshot,
    worktrees: Object.freeze(
      snapshot.worktrees.map((worktree) =>
        Object.freeze({ ...worktree, path: path.normalize(worktree.path) }),
      ),
    ),
  });
}

function bareStatusSnapshot(refs, { generation, includesIgnored }) {
  const currentBranch = refs.branches.find((branch) => branch.isHead);
  return Object.freeze({
    schemaVersion: 1,
    generation,
    initialized: true,
    includesIgnored,
    head: refs.head
      ? Object.freeze({
          oid: refs.head.oid,
          name: refs.head.name,
          detached: refs.head.detached,
          unborn: refs.head.unborn,
        })
      : null,
    upstream: currentBranch?.upstream
      ? Object.freeze({
          name: currentBranch.upstream.name,
          ahead: currentBranch.upstream.ahead,
          behind: currentBranch.upstream.behind,
        })
      : null,
    submodulePaths: EMPTY_SUBMODULE_PATHS,
    files: Object.freeze([]),
    counts: Object.freeze({
      total: 0,
      staged: 0,
      unstaged: 0,
      conflicted: 0,
      untracked: 0,
      ignored: 0,
    }),
  });
}

function diffResultBytes(result) {
  let structured = 0;
  let patch = 0;
  if (Array.isArray(result?.files) && result.files.length > 0) {
    structured = Buffer.byteLength(JSON.stringify(result.files));
  }
  if (typeof result?.rawPatch === "string") patch = Buffer.byteLength(result.rawPatch);
  else if (Buffer.isBuffer(result?.rawPatch)) patch = result.rawPatch.length;
  return { structured, patch };
}

function assertDiffWithinLimit(result, maxBytes) {
  if (maxBytes == null) return result;
  const { structured, patch } = diffResultBytes(result);
  if (structured <= maxBytes && patch <= maxBytes) return result;

  const error = new Error(
    `Git diff output exceeded the ${maxBytes} byte limit; raise maxBytes or narrow paths`,
  );
  error.name = "GitDiffTooLargeError";
  error.code = "ERR_GIT_DIFF_TOO_LARGE";
  error.operation = "diff";
  error.maxBytes = maxBytes;
  error.structuredBytes = structured;
  error.patchBytes = patch;
  throw error;
}

function objectExpression(request) {
  // Spell stage 0 explicitly. Without it, a path beginning with `1:`, `2:`,
  // or `3:` is parsed as a conflict-stage selector rather than path text.
  if (request.source === "index") return `:0:${request.path}`;
  if (request.oid) return request.oid;
  return `${request.revision || "HEAD"}:${request.path}`;
}

function canonicalConfigKey(key) {
  const parts = String(key).split(".");
  if (parts.length < 2) return String(key).toLowerCase();
  parts[0] = parts[0].toLowerCase();
  parts[parts.length - 1] = parts.at(-1).toLowerCase();
  return parts.join(".");
}

function parseBatchObjects(output, expectedCount) {
  const objects = [];
  let cursor = 0;
  while (objects.length < expectedCount) {
    const headerEnd = output.indexOf(0x0a, cursor);
    if (headerEnd === -1) throw new Error("Git cat-file returned an invalid batch header");
    const header = output.subarray(cursor, headerEnd).toString("utf8");
    cursor = headerEnd + 1;
    if (header.endsWith(" missing")) {
      objects.push(null);
      continue;
    }

    const match = /^([^ ]+) ([^ ]+) (\d+)$/.exec(header);
    if (!match) throw new Error(`Git cat-file returned an invalid batch header: ${header}`);
    const size = Number(match[3]);
    if (output.length < cursor + size + 1 || output[cursor + size] !== 0x0a) {
      throw new Error("Git cat-file returned a truncated object");
    }
    objects.push({
      oid: match[1],
      type: match[2],
      size,
      content: output.subarray(cursor, cursor + size),
    });
    cursor += size + 1;
  }
  return objects;
}

async function resolveLineUnsafeObjectExpression(runner, expression, workingDirectory, options) {
  const result = await runner.runResult(
    ["rev-parse", "--verify", "--end-of-options", expression],
    workingDirectory,
    { ...options, allowedExitCodes: [0, 128] },
  );
  return result.exitCode === 0 ? String(result.stdout).trim() : null;
}

// System Git service. It owns all command construction and parsing inside
// git-host, so GitRepository and packages consume domain structures rather
// than CLI output.
module.exports = class SystemGitService {
  #previousStatus;

  constructor({
    runner,
    repositoryTrust,
    assertRepositoryDescriptorAvailable = assertRepositoryDescriptorAvailableAsync,
  }) {
    this.runner = runner;
    this.repositoryTrust = repositoryTrust;
    this.writeQueue = new RepositoryResourceQueue({ errorForPending: errorForPendingWrite });
    this.assertRepositoryDescriptorAvailable = assertRepositoryDescriptorAvailable;
    this.statusProvider = new GitRepositoryStatusProvider({ runner });
    this.refsProvider = new GitRepositoryRefsProvider({ runner });
    this.diffProvider = new GitRepositoryDiffProvider({ runner });
    this.historyProvider = new GitRepositoryHistoryProvider({ runner });
    this.submodulePathsByWorkingDirectory = new Map();
    this.lineDiffWorker = new GitLineDiffWorker();
    this.diffAlgorithms = new Map();
    this.recentLineDiffs = new Map();
    this.diffGeneration = 0;
  }

  dispose() {
    this.#previousStatus = null;
    this.invalidateDiffs();
    this.lineDiffWorker.dispose();
  }

  invalidateDiffs(directory) {
    // A read already in flight must not repopulate invalidated entries.
    this.diffGeneration++;
    if (directory == null) {
      this.diffAlgorithms.clear();
      this.recentLineDiffs.clear();
      return;
    }
    this.diffAlgorithms.delete(directory);
    for (const [source, entry] of this.recentLineDiffs) {
      if (entry.directory === directory) this.recentLineDiffs.delete(source);
    }
  }

  async validatedRepositoryOptions(descriptor, operation, options) {
    const validatedDescriptor =
      (await this.assertRepositoryDescriptorAvailable(descriptor, {
        operation,
        signal: options.signal,
      })) || descriptor;
    let safeDirectory;
    try {
      safeDirectory = await this.repositoryTrust?.assertTrusted(validatedDescriptor, options);
    } catch (error) {
      throw await this.repositoryFailure(error, descriptor, operation);
    }
    return {
      ...options,
      repositoryDescriptor: validatedDescriptor,
      [REPOSITORY_SAFE_DIRECTORY]: safeDirectory,
      [VALIDATED_REPOSITORY_DESCRIPTOR]: true,
    };
  }

  async repositoryFailure(error, descriptor, operation) {
    if (
      error?.terminationUnverified ||
      error?.code === ERR_GIT_REPOSITORY_UNAVAILABLE ||
      error?.code === "ERR_GIT_REPOSITORY_UNTRUSTED" ||
      error?.name === "AbortError" ||
      error?.code === "ABORT_ERR"
    )
      return error;
    try {
      await this.assertRepositoryDescriptorAvailable(descriptor, {
        operation,
        checkGitMetadata: true,
      });
    } catch (validationError) {
      if (validationError?.code === ERR_GIT_REPOSITORY_UNAVAILABLE) return validationError;
    }
    return error;
  }

  async readRepository(descriptor, operation, options, callback) {
    const validatedOptions = await this.validatedRepositoryOptions(descriptor, operation, options);
    let result;
    try {
      result = await callback(validatedOptions);
    } catch (error) {
      throw await this.repositoryFailure(error, descriptor, operation);
    }
    if (!options[DEFER_REPOSITORY_READ_POSTFLIGHT]) {
      await this.assertRepositoryDescriptorAvailable(descriptor, {
        operation,
        signal: options.signal,
      });
    }
    return result;
  }

  async mutateRepository(descriptor, operation, options, callback) {
    const validatedOptions = await this.validatedRepositoryOptions(descriptor, operation, options);
    try {
      return await callback(validatedOptions);
    } catch (error) {
      throw await this.repositoryFailure(error, descriptor, operation);
    }
  }

  async cachedSubmodulePaths(descriptor, options = {}) {
    if (!descriptor.workingDirectory) return EMPTY_SUBMODULE_PATHS;
    const workingDirectory = workingDirectoryFor(descriptor);
    const manifestPath = path.join(workingDirectory, ".gitmodules");
    let stat;
    try {
      stat = await fs.promises.stat(manifestPath, { bigint: true });
    } catch {
      this.submodulePathsByWorkingDirectory.delete(workingDirectory);
      return EMPTY_SUBMODULE_PATHS;
    }

    const signature = `${stat.dev}\0${stat.ino}\0${stat.size}\0${stat.mtimeNs}\0${stat.ctimeNs}`;
    const cached = this.submodulePathsByWorkingDirectory.get(workingDirectory);
    if (cached?.signature === signature) return cached.paths;

    const paths = Object.freeze(
      [...(await this.statusProvider.getSubmodulePaths(workingDirectory, options))].sort(),
    );
    if (this.submodulePathsByWorkingDirectory.size >= MAX_SUBMODULE_CACHE_ENTRIES) {
      this.submodulePathsByWorkingDirectory.clear();
    }
    this.submodulePathsByWorkingDirectory.set(workingDirectory, { signature, paths });
    return paths;
  }

  readHead(descriptor, options = {}) {
    return this.readRepository(descriptor, "readHead", options, async (validated) => {
      const { symbolicHead, headOid } = await this.refsProvider.readHead(
        workingDirectoryFor(descriptor),
        validated,
      );
      return parseHead(symbolicHead, headOid);
    });
  }

  async snapshot(descriptor, request, requestOptions = {}) {
    if (!requestOptions[VALIDATED_REPOSITORY_DESCRIPTOR]) {
      return this.readRepository(descriptor, "snapshot", requestOptions, (validatedOptions) =>
        this.snapshot(descriptor, request, validatedOptions),
      );
    }
    this.invalidateDiffs(descriptor.gitDirectory);
    const { signal, ...options } = requestOptions;
    const workingDirectory = workingDirectoryFor(descriptor);
    const bare = descriptor.workingDirectory == null;
    const statusRequested = request.status !== false;
    const refsRequested = request.refs !== false;
    const refsNeeded = refsRequested || (bare && statusRequested);
    const includeIgnored = request.includeIgnored === true;
    const [statusOutput, refsOutput, submodulePaths] = await Promise.all([
      statusRequested && !bare
        ? this.statusProvider.getStatus(workingDirectory, {
            ...options,
            includeIgnored,
            signal,
          })
        : null,
      refsNeeded ? this.refsProvider.getRefs(workingDirectory, { ...options, signal }) : null,
      statusRequested && !bare
        ? this.cachedSubmodulePaths(descriptor, { ...options, signal })
        : EMPTY_SUBMODULE_PATHS,
    ]);
    const refsValue = refsNeeded
      ? canonicalRefsSnapshot(
          parseRefsSnapshot(refsOutput, {
            generation: request.generations?.refs ?? 1,
          }),
        )
      : null;
    const result = {};
    if (statusRequested) {
      const known = request.knownFingerprints?.status;
      const statusOptions = {
        generation: request.generations?.status ?? 1,
        includesIgnored: includeIgnored,
        submodulePaths,
      };
      result.status = bare
        ? snapshotSection(
            canonicalStatusSnapshot(bareStatusSnapshot(refsValue, statusOptions)),
            known,
          )
        : this.#statusSection(statusOutput, statusOptions, known);
    }
    if (refsRequested) {
      result.refs = snapshotSection(refsValue, request.knownFingerprints?.refs);
    }
    return result;
  }

  #statusSection(output, options, known) {
    // Always read Git, including any content checks. Only skip parsing,
    // sorting and serialization when the client still has the exact result
    // of this normalized listing. A changed listing uses the canonical
    // fingerprint as usual, including when only record order changed.
    const large =
      typeof output === "string" &&
      output.length >= MIN_STATUS_CACHE_UNITS &&
      output.length <= MAX_STATUS_CACHE_UNITS;
    const metadata = large && JSON.stringify([options.includesIgnored, options.submodulePaths]);
    const previous = large && this.#previousStatus;
    if (
      known &&
      previous &&
      known === previous.fingerprint &&
      previous.metadata === metadata &&
      previous.output === output
    )
      return { fingerprint: known, unchanged: true };
    const value = canonicalStatusSnapshot(parseStatusSnapshot(output, options));
    const section = snapshotSection(value, known);
    if (large && output.length + metadata.length <= MAX_STATUS_CACHE_UNITS)
      this.#previousStatus = { output, metadata, fingerprint: section.fingerprint };
    return section;
  }

  async resolveDiffAlgorithm(descriptor, algorithm, options) {
    if (algorithm !== "auto") return algorithm;
    // Both comparisons run in the repository. Omit the override when Git
    // already has a preference, including one set through an included file.
    const key = descriptor.gitDirectory;
    const cached = this.diffAlgorithms.get(key);
    if (cached) return cached;
    const generation = this.diffGeneration;
    const config = await this.readConfig(descriptor, ["diff.algorithm"], options);
    const result = config["diff.algorithm"] == null ? AUTO_FALLBACK : "default";
    if (generation !== this.diffGeneration) return result;
    if (this.diffAlgorithms.size >= 128) this.diffAlgorithms.clear();
    this.diffAlgorithms.set(key, result);
    return result;
  }

  async diff(descriptor, request, requestOptions = {}) {
    if (!requestOptions[VALIDATED_REPOSITORY_DESCRIPTOR]) {
      return this.readRepository(descriptor, "diff", requestOptions, (validatedOptions) =>
        this.diff(descriptor, request, validatedOptions),
      );
    }
    const { signal, maxBytes } = requestOptions;
    const format = request.format || "structured";
    const algorithm =
      format === "name-status"
        ? undefined
        : await this.resolveDiffAlgorithm(descriptor, request.algorithm, requestOptions);
    const output = await this.diffProvider.getDiffOutput(
      workingDirectoryFor(descriptor),
      { ...request, algorithm },
      {
        signal,
        maxBuffer: maxBytes,
        repositoryDescriptor: requestOptions.repositoryDescriptor,
      },
    );
    if (format === "name-status") {
      return assertDiffWithinLimit(
        { schemaVersion: 1, files: parseDiffFileStatuses(output, request) },
        maxBytes,
      );
    }
    const result = {
      schemaVersion: 1,
      files:
        format === "patch" ? [] : applyFileEndpointPaths(parseDiffPatch(output).files, request),
      ...(format === "structured" ? {} : { rawPatch: output }),
    };
    return assertDiffWithinLimit(result, maxBytes);
  }

  async history(descriptor, request, requestOptions = {}) {
    if (!requestOptions[VALIDATED_REPOSITORY_DESCRIPTOR]) {
      return this.readRepository(descriptor, "history", requestOptions, (validatedOptions) =>
        this.history(descriptor, request, validatedOptions),
      );
    }
    const { signal, ...options } = requestOptions;
    if (!request.allRefs) assertGitRevision(request.revision);
    const output = await this.historyProvider.getLog(workingDirectoryFor(descriptor), request, {
      ...options,
      signal,
    });
    return parseCommitRecords(output);
  }

  async commit(descriptor, { revision }, requestOptions = {}) {
    if (!requestOptions[VALIDATED_REPOSITORY_DESCRIPTOR]) {
      return this.readRepository(descriptor, "commit", requestOptions, (validatedOptions) =>
        this.commit(descriptor, { revision }, validatedOptions),
      );
    }
    const { signal, ...options } = requestOptions;
    assertGitRevision(revision);
    const workingDirectory = workingDirectoryFor(descriptor);
    const logOutput = await this.historyProvider.getLog(
      workingDirectory,
      { revision, limit: 1 },
      { ...options, signal },
    );
    const [commit] = parseCommitRecords(logOutput);
    if (!commit) return null;
    const nameStatusOutput = await this.historyProvider.getNameStatus(
      workingDirectory,
      commit.sha,
      {
        ...options,
        signal,
        parent: commit.parents[0] || null,
      },
    );
    return { ...commit, files: parseNameStatusTokens(nameStatusOutput) };
  }

  async blame(descriptor, request, requestOptions = {}) {
    if (!requestOptions[VALIDATED_REPOSITORY_DESCRIPTOR]) {
      return this.readRepository(descriptor, "blame", requestOptions, (validatedOptions) =>
        this.blame(descriptor, request, validatedOptions),
      );
    }
    const { signal, ...options } = requestOptions;
    assertGitRevision(request.revision, { allowNull: true });
    const output = await this.historyProvider.getBlame(
      workingDirectoryFor(descriptor),
      request.path,
      request,
      { ...options, signal },
    );
    return parseBlamePorcelain(output);
  }

  describe(descriptor, requestOptions = {}) {
    if (!requestOptions[VALIDATED_REPOSITORY_DESCRIPTOR]) {
      return this.readRepository(descriptor, "describe", requestOptions, (validatedOptions) =>
        this.describe(descriptor, validatedOptions),
      );
    }
    const { signal, ...options } = requestOptions;
    return this.refsProvider.getDescription(workingDirectoryFor(descriptor), {
      ...options,
      signal,
    });
  }

  branchesContaining(descriptor, request, requestOptions = {}) {
    if (!requestOptions[VALIDATED_REPOSITORY_DESCRIPTOR]) {
      return this.readRepository(
        descriptor,
        "branchesContaining",
        requestOptions,
        (validatedOptions) => this.branchesContaining(descriptor, request, validatedOptions),
      );
    }
    const { signal, ...options } = requestOptions;
    const { commit, ...params } = request;
    assertGitRevision(commit, { label: "commit" });
    return this.refsProvider.getBranchesContaining(
      workingDirectoryFor(descriptor),
      commit,
      params,
      { ...options, signal },
    );
  }

  fileMode(descriptor, relativePosixPath, requestOptions = {}) {
    if (!requestOptions[VALIDATED_REPOSITORY_DESCRIPTOR]) {
      return this.readRepository(descriptor, "fileMode", requestOptions, (validatedOptions) =>
        this.fileMode(descriptor, relativePosixPath, validatedOptions),
      );
    }
    const { signal, ...options } = requestOptions;
    return this.statusProvider.getFileMode(workingDirectoryFor(descriptor), relativePosixPath, {
      ...options,
      signal,
    });
  }

  submodulePaths(descriptor, requestOptions = {}) {
    if (!requestOptions[VALIDATED_REPOSITORY_DESCRIPTOR]) {
      return this.readRepository(descriptor, "submodulePaths", requestOptions, (validatedOptions) =>
        this.submodulePaths(descriptor, validatedOptions),
      );
    }
    const { signal, ...options } = requestOptions;
    return this.cachedSubmodulePaths(descriptor, { ...options, signal });
  }

  async readObjects(descriptor, requests, requestOptions = {}) {
    if (!requestOptions[VALIDATED_REPOSITORY_DESCRIPTOR]) {
      return this.readRepository(descriptor, "readObjects", requestOptions, (validatedOptions) =>
        this.readObjects(descriptor, requests, validatedOptions),
      );
    }
    const { signal, ...options } = requestOptions;
    if (requests.length === 0) return [];
    const workingDirectory = workingDirectoryFor(descriptor);
    // Plain --batch is supported by the older system Git versions still
    // shipped by macOS and long-term-support Linux distributions. Its protocol
    // is LF-delimited, so resolve the rare CR/LF-bearing object expression via
    // argv first, then batch the resulting hexadecimal oid.
    const expressions = await Promise.all(
      requests.map((request) => {
        const expression = objectExpression(request);
        return /[\r\n]/.test(expression)
          ? resolveLineUnsafeObjectExpression(this.runner, expression, workingDirectory, {
              ...options,
              signal,
            })
          : expression;
      }),
    );
    const batchExpressions = expressions.filter((expression) => expression != null);
    if (batchExpressions.length === 0) return requests.map(() => null);
    const result = await this.runner.runResult(["cat-file", "--batch"], workingDirectory, {
      ...options,
      signal,
      stdin: `${batchExpressions.join("\n")}\n`,
      encoding: "buffer",
      maxBuffer: options.maxBuffer ?? MAX_OBJECT_BYTES,
    });
    const batchObjects = parseBatchObjects(result.stdout, batchExpressions.length);
    let batchIndex = 0;
    return expressions.map((expression) =>
      expression == null ? null : batchObjects[batchIndex++],
    );
  }

  async checkIgnoredPaths(descriptor, paths, requestOptions = {}) {
    return this.readRepository(descriptor, "checkIgnoredPaths", requestOptions, (options) => {
      if (!descriptor.workingDirectory) return [];
      return this.statusProvider.checkIgnoredPaths(descriptor.workingDirectory, paths, options);
    });
  }

  async readConfig(descriptor, keys, requestOptions = {}) {
    if (!requestOptions[VALIDATED_REPOSITORY_DESCRIPTOR]) {
      return this.readRepository(descriptor, "readConfig", requestOptions, (validatedOptions) =>
        this.readConfig(descriptor, keys, validatedOptions),
      );
    }
    const { signal, ...options } = requestOptions;
    const requested = new Map();
    for (const key of keys) {
      const original = String(key);
      const canonical = canonicalConfigKey(original);
      const aliases = requested.get(canonical) || [];
      aliases.push(original);
      requested.set(canonical, aliases);
    }
    const values = Object.fromEntries(keys.map((key) => [String(key), null]));
    if (requested.size === 0) return values;

    const output = await this.runner.run(
      ["config", "--null", "--list"],
      workingDirectoryFor(descriptor),
      {
        ...options,
        signal,
      },
    );
    for (const record of output.split("\0")) {
      if (!record) continue;
      const separator = record.indexOf("\n");
      const key = separator === -1 ? record : record.slice(0, separator);
      const value = separator === -1 ? "" : record.slice(separator + 1);
      const requestedKeys = requested.get(canonicalConfigKey(key));
      if (requestedKeys) {
        for (const requestedKey of requestedKeys) {
          values[requestedKey] = value;
        }
      }
    }
    return values;
  }

  async readRemotes(descriptor, requestOptions = {}) {
    const output = await this.readRepository(descriptor, "readRemotes", requestOptions, (options) =>
      this.refsProvider.getRemotes(workingDirectoryFor(descriptor), options),
    );
    return parseRemotes(output);
  }

  async compareText(descriptor, oldText, newText, { algorithm, timeoutMs, signal }) {
    const result = await this.lineDiffWorker.request(oldText, newText, {
      signal,
      encodeLines: true,
    });
    signal?.throwIfAborted();
    if (Array.isArray(result)) return result;
    const compare = (directory, selected, options) =>
      this.diffProvider.getBufferHunks(directory, result.before, result.after, selected, {
        ...options,
        timeoutMs,
      });
    if (!descriptor) return compare(null, algorithm, { signal });
    return this.readRepository(descriptor, "compareText", { signal }, async (validated) =>
      compare(
        workingDirectoryFor(descriptor),
        await this.resolveDiffAlgorithm(descriptor, algorithm, validated),
        validated,
      ),
    );
  }

  async lineDiff(oldSource, newSource, { descriptor, algorithm = "auto", ...options }) {
    // Let the worker reject oversized input and handle unambiguous edits
    // before starting Git. Empty sides can always be compared in memory.
    const directory = descriptor.gitDirectory;
    const generation = this.diffGeneration;
    const cached = this.recentLineDiffs.get(oldSource);
    const previous =
      cached &&
      cached.directory === directory &&
      cached.algorithm === algorithm &&
      cached.ignoreCrAtEol === options.ignoreCrAtEol
        ? cached.text
        : undefined;
    const simple = await this.lineDiffWorker.request(oldSource, newSource, {
      ...options,
      previous,
    });
    options.signal?.throwIfAborted();
    if (simple === "reuse") {
      if (this.recentLineDiffs.get(oldSource) === cached) return cached.hunks;
    } else if (simple !== false) return simple;
    const hunks = await this.readRepository(descriptor, "lineDiff", options, async (validated) => {
      const selected = await this.resolveDiffAlgorithm(descriptor, algorithm, validated);
      return this.diffProvider.getBufferHunks(
        workingDirectoryFor(descriptor),
        oldSource,
        newSource,
        selected,
        validated,
      );
    });
    // Keep at most one HEAD/index pair. Immutable blob identity comes from
    // GitBlobCache. Never keep a large one-off API response or failed read.
    options.signal?.throwIfAborted();
    if (
      generation === this.diffGeneration &&
      Buffer.isBuffer(oldSource) &&
      oldSource.length <= 4 * 1024 * 1024 &&
      newSource.length <= 2 * 1024 * 1024 &&
      hunks.length <= 8192
    ) {
      this.recentLineDiffs.delete(oldSource);
      if (this.recentLineDiffs.size >= 2)
        this.recentLineDiffs.delete(this.recentLineDiffs.keys().next().value);
      this.recentLineDiffs.set(oldSource, {
        directory,
        algorithm,
        ignoreCrAtEol: options.ignoreCrAtEol,
        text: newSource,
        hunks,
      });
    }
    return hunks;
  }

  async exec({ workingDirectory, args, options = {}, raw }, { signal } = {}) {
    if (!options.readOnly && !options[WORKER_WRITE_TURN]) {
      let location;
      await discoverRepositoryDescriptorAsync(workingDirectory || process.cwd(), {
        inspectLocation(candidate) {
          location = candidate;
          return false;
        },
      });
      return this.writeQueue.run(writeDomain(location, workingDirectory), () =>
        this.exec(
          { workingDirectory, args, options: { ...options, [WORKER_WRITE_TURN]: true }, raw },
          { signal },
        ),
      );
    }
    const safeDirectory = await this.repositoryTrust?.approvedDirectoryForPath(
      workingDirectory || process.cwd(),
      signal,
    );
    const commandOptions = { ...options, signal, [REPOSITORY_SAFE_DIRECTORY]: safeDirectory };
    return raw
      ? this.runner.runRawResult(args, workingDirectory, commandOptions)
      : this.runner.runResult(args, workingDirectory, commandOptions);
  }

  execRepository({ descriptor, args, options = {}, raw = false }, context = {}) {
    if (!options.repositoryRead && !options[WORKER_WRITE_TURN]) {
      return this.writeQueue.run(writeDomain(descriptor), () =>
        this.execRepository(
          { descriptor, args, options: { ...options, [WORKER_WRITE_TURN]: true }, raw },
          context,
        ),
      );
    }
    const { signal } = context;
    const { repositoryRead = false, ...commandOptions } = options;
    const execute = repositoryRead
      ? this.readRepository.bind(this)
      : this.mutateRepository.bind(this);
    return execute(
      descriptor,
      repositoryRead ? "execRepository" : "repository-command",
      {
        ...commandOptions,
        signal,
        [DEFER_REPOSITORY_READ_POSTFLIGHT]: context[DEFER_REPOSITORY_READ_POSTFLIGHT] === true,
      },
      (validatedOptions) =>
        raw
          ? this.runner.runRawResult(args, workingDirectoryFor(descriptor), validatedOptions)
          : this.runner.runResult(args, workingDirectoryFor(descriptor), validatedOptions),
    );
  }

  performOperation({ descriptor, name, args }, { signal } = {}) {
    const GitRepositoryOperations = require("../operations/git-repository-operations");
    const { OPERATION_OPTION_INDEX } = require("../operations/operation-metadata");
    if (!Object.hasOwn(OPERATION_OPTION_INDEX, name) || !Array.isArray(args)) {
      throw new TypeError(`Unknown repository operation: ${name}`);
    }
    const optionIndex = OPERATION_OPTION_INDEX[name];
    const options = args[optionIndex] || {};
    if (!options.readOnly && !options[WORKER_WRITE_TURN]) {
      const queuedArgs = args.slice();
      queuedArgs[optionIndex] = { ...options, [WORKER_WRITE_TURN]: true };
      return this.writeQueue.run(writeDomain(descriptor), () =>
        this.performOperation({ descriptor, name, args: queuedArgs }, { signal }),
      );
    }
    const operationArgs = args.slice();
    operationArgs[optionIndex] = { ...operationArgs[optionIndex], signal };
    const backend = {
      runRepository: async (command, boundDescriptor, options) =>
        (
          await this.execRepository(
            { descriptor: boundDescriptor, args: command, options },
            { signal },
          )
        ).stdout,
      runRepositoryRaw: (command, boundDescriptor, options) =>
        this.execRepository(
          {
            descriptor: boundDescriptor,
            args: command,
            options: { ...options, repositoryRead: options.readOnly === true },
            raw: true,
          },
          { signal },
        ),
      runRepositoryToFile: (command, boundDescriptor, destinationPath, options) =>
        this.writeRepositoryCommandOutput(
          { descriptor: boundDescriptor, args: command, destinationPath, options },
          { signal },
        ),
    };
    const result = new GitRepositoryOperations(backend, descriptor)[name](...operationArgs);
    if (name === "setConfig" || name === "unsetConfig") {
      return result.finally(() => this.invalidateDiffs());
    }
    return result;
  }

  initializeRepository({ directoryPath, options }, { signal } = {}) {
    const GitWorkspaceOperations = require("../operations/workspace-operations");
    return this.writeQueue.run(writeDomain(null, directoryPath), () =>
      new GitWorkspaceOperations(this.runner).initialize(directoryPath, {
        ...options,
        signal,
      }),
    );
  }

  cloneRepository({ remoteUrl, destinationPath, options }, { signal } = {}) {
    const GitWorkspaceOperations = require("../operations/workspace-operations");
    return this.writeQueue.run(writeDomain(null, destinationPath), () =>
      new GitWorkspaceOperations(this.runner).clone(remoteUrl, destinationPath, {
        ...options,
        signal,
      }),
    );
  }

  async writeRepositoryCommandOutput(
    { descriptor, args, options = {}, destinationPath },
    { signal } = {},
  ) {
    const operation = "writeRepositoryCommandOutput";
    if (!options[WORKER_WRITE_TURN]) {
      return this.writeQueue.run(writeDomain(descriptor), () =>
        this.writeRepositoryCommandOutput(
          { descriptor, args, options: { ...options, [WORKER_WRITE_TURN]: true }, destinationPath },
          { signal },
        ),
      );
    }
    const requestOptions = { ...options, signal };
    const validatedOptions = await this.validatedRepositoryOptions(
      descriptor,
      operation,
      requestOptions,
    );
    let result;
    try {
      result = await this.runner.runResult(args, workingDirectoryFor(descriptor), {
        ...validatedOptions,
        encoding: "buffer",
      });
    } catch (error) {
      throw await this.repositoryFailure(error, descriptor, operation);
    }
    try {
      return await this.replaceCommandOutput(result, destinationPath, signal, () =>
        this.assertRepositoryDescriptorAvailable(descriptor, { operation, signal }),
      );
    } catch (error) {
      throw await this.repositoryFailure(error, descriptor, operation);
    }
  }

  async replaceCommandOutput(result, destinationPath, signal, beforeReplace = null) {
    signal?.throwIfAborted();

    // Never expose a partially-written blob or merge result. The temporary
    // file lives beside the destination so the final rename stays on one
    // filesystem and is atomic. Cancellation or any write error leaves the
    // previous destination intact.
    const temporaryPath = path.join(
      path.dirname(destinationPath),
      `.lumine-git-${process.pid}-${crypto.randomUUID()}.tmp`,
    );
    let replaced = false;
    try {
      let mode;
      try {
        mode = (await fs.promises.stat(destinationPath)).mode;
      } catch {
        // A new destination uses the process's normal creation mode.
      }
      await fs.promises.writeFile(temporaryPath, result.stdout, {
        signal,
        flag: "wx",
        ...(mode == null ? {} : { mode }),
      });
      signal?.throwIfAborted();
      await beforeReplace?.();
      signal?.throwIfAborted();
      await fs.promises.rename(temporaryPath, destinationPath);
      replaced = true;
      return { exitCode: result.exitCode, stderr: result.stderr };
    } finally {
      if (!replaced) await fs.promises.rm(temporaryPath, { force: true }).catch(() => {});
    }
  }
};

module.exports.canonicalConfigKey = canonicalConfigKey;
module.exports.parseBatchObjects = parseBatchObjects;
module.exports.DEFER_REPOSITORY_READ_POSTFLIGHT = DEFER_REPOSITORY_READ_POSTFLIGHT;
