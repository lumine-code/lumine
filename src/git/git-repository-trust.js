const fs = require("node:fs/promises");
const path = require("node:path");
const { createHmac, randomBytes } = require("node:crypto");
const GitBlobCache = require("./host/git-blob-cache");
const GitOperationError = require("./operations/operation-error");
const { REPOSITORY_SAFE_DIRECTORY } = require("./host/git-runner");
const {
  assertRepositoryDescriptorAvailableAsync,
  discoverRepositoryDescriptorAsync,
} = require("./git-repository-descriptor");

const OWNERSHIP_ERROR_FORMAT = "detected dubious ownership in repository at '%s'\n";
const STALE_PATH_CODES = new Set(["ENOENT", "ENOTDIR", "ERR_GIT_REPOSITORY_UNAVAILABLE"]);

function ownershipRefused({ exitCode, stderr }) {
  if (exitCode !== 128) return false;
  return stderr.split("\n").some((line) => {
    if (!line.startsWith("{")) return false;
    try {
      const event = JSON.parse(line);
      return event.event === "error" && event.fmt?.startsWith(OWNERSHIP_ERROR_FORMAT);
    } catch {
      return false;
    }
  });
}

function scopePath(descriptor) {
  // Git's implicit discovery checks the worktree root when it has a .git
  // marker and the Git directory for a bare or separately addressed repo.
  return descriptor.worktreeGitMarker ? descriptor.workingDirectory : descriptor.gitDirectory;
}

function trustChanged() {
  const error = new Error(
    "The Git repository changed. Review its current location before trusting it.",
  );
  error.code = "ERR_GIT_REPOSITORY_TRUST_CHANGED";
  return error;
}

function blocked(descriptor) {
  const error = new Error(`Git refused the ownership of ${scopePath(descriptor)}.`);
  error.code = "ERR_GIT_REPOSITORY_UNTRUSTED";
  error.workingDirectory = descriptor.workingDirectory;
  error.gitDirectory = descriptor.gitDirectory;
  return error;
}

function discoveryResult(status, descriptor) {
  return {
    status,
    repositoryPath: scopePath(descriptor),
    gitDirectoryPath: descriptor.gitDirectory,
    workingDirectoryPath: descriptor.workingDirectory,
  };
}

// One instance per Git Host. A grant is bound to the canonical directory and
// its repository metadata. In particular a linked worktree or submodule does
// not grant trust to any other checkout sharing its common Git directory.
module.exports = class GitRepositoryTrust {
  constructor(runner) {
    this.runner = runner;
    this.grants = new Map();
    // Concurrent discovery and repository operations can share a native check.
    // A completed decision is never retained.
    this.probes = new GitBlobCache({ maxEntries: 0 });
    this.secret = randomBytes(32);
    this.disposed = false;
  }

  dispose() {
    this.disposed = true;
    this.grants.clear();
    this.probes.clear();
  }

  async repositoryIdentity(descriptor, { includeChangeTime = false } = {}) {
    const repositoryPath = scopePath(descriptor);
    const paths = [
      repositoryPath,
      descriptor.gitDirectory,
      descriptor.commonDirectory,
      descriptor.worktreeGitMarker?.path,
    ];
    const expectedIdentities = new Map([
      [descriptor.workingDirectory, descriptor.workingDirectoryIdentity],
      [descriptor.gitDirectory, descriptor.gitDirectoryIdentity],
      [descriptor.commonDirectory, descriptor.commonDirectoryIdentity],
    ]);
    const identities = await Promise.all(
      [...new Set(paths.filter(Boolean))].map(async (target) => {
        const stats = await fs.lstat(target, { bigint: true });
        const expected = expectedIdentities.get(target);
        if (
          expected &&
          (String(stats.dev) !== expected.device ||
            String(stats.ino) !== expected.inode ||
            (expected.birthtime && String(stats.birthtimeNs) !== expected.birthtime))
        ) {
          throw trustChanged();
        }
        if (stats.ino === 0n) return null;
        const identity = [target, stats.dev, stats.ino, stats.birthtimeNs, stats.uid, stats.gid];
        if (includeChangeTime) identity.push(stats.ctimeNs);
        return identity.map(String);
      }),
    );
    return identities.includes(null)
      ? null
      : [paths, descriptor.worktreeGitMarker?.kind, identities];
  }

  async fingerprint(descriptor) {
    const repositoryPath = scopePath(descriptor);
    // Git interprets a trailing /* as a recursive pattern, including when a
    // POSIX directory's actual basename is an asterisk.
    if (!path.isAbsolute(repositoryPath) || repositoryPath.endsWith("/*")) return null;
    const identity = await this.repositoryIdentity(descriptor);
    if (!identity) return null;
    return createHmac("sha256", this.secret).update(JSON.stringify(identity)).digest("base64url");
  }

  async locate(startPath, signal, inspectLocation) {
    signal?.throwIfAborted();
    const discovered = await discoverRepositoryDescriptorAsync(startPath, { inspectLocation });
    signal?.throwIfAborted();
    if (!discovered) return null;
    const descriptor = await assertRepositoryDescriptorAvailableAsync(discovered, { signal });
    return { descriptor, discovered };
  }

  async probe(descriptor, { signal, safeDirectory, priority } = {}) {
    // Explicit --git-dir bypasses Git's implicit ownership check. Enable
    // Trace2 only on failure to avoid its process-ancestry cost on Windows.
    // The diagnostic format is localized, so request the C locale.
    const args = ["rev-parse", "--absolute-git-dir"];
    const run = (traceLevel) =>
      this.runner.runResult(args, scopePath(descriptor), {
        allowedExitCodes: [0, 128],
        env: { GIT_TRACE2_EVENT: traceLevel, LC_ALL: "C", LANGUAGE: "C" },
        signal,
        priority,
        [REPOSITORY_SAFE_DIRECTORY]: safeDirectory,
      });
    let result = await run("0");
    if (result.exitCode === 128) result = await run("2");
    signal?.throwIfAborted();
    if (ownershipRefused(result)) return false;
    if (result.exitCode !== 0) {
      const stderr = result.stderr.split("\n").filter((line) => !line.startsWith("{"));
      throw new GitOperationError(args[0], { ...result, stderr: stderr.join("\n") });
    }

    const gitDirectory = await fs.realpath(result.stdout.replace(/\r?\n$/, ""));
    if (path.normalize(gitDirectory) !== path.normalize(descriptor.gitDirectory))
      throw trustChanged();
    signal?.throwIfAborted();
    return true;
  }

  async probeOnce(descriptor, { signal, safeDirectory, priority = "background" } = {}) {
    // Joining callers must observe the same physical directories and marker,
    // including recorded ownership and metadata changes while a probe is live.
    const identity = await this.repositoryIdentity(descriptor, { includeChangeTime: true });
    if (!identity) return this.probe(descriptor, { signal, safeDirectory, priority });
    const key = JSON.stringify([identity, safeDirectory, priority]);
    return this.probes.getOrLoad(
      key,
      ({ signal: sharedSignal }) =>
        this.probe(descriptor, { signal: sharedSignal, safeDirectory, priority }),
      { signal },
    );
  }

  async approvedDirectory(descriptor) {
    const repositoryPath = scopePath(descriptor);
    const approved = this.grants.get(repositoryPath);
    if (!approved) return undefined;
    const current = await this.fingerprint(descriptor);
    if (this.grants.get(repositoryPath) !== approved) return undefined;
    if (current === approved) return repositoryPath;
    this.grants.delete(repositoryPath);
    return undefined;
  }

  async approvedDirectoryForPath(startPath, signal) {
    if (this.grants.size === 0) return undefined;
    const candidate = await this.locate(startPath, signal, (location) =>
      this.approvedDirectory(location),
    );
    return candidate ? this.approvedDirectory(candidate.descriptor) : undefined;
  }

  async assertTrusted(descriptor, { signal, priority } = {}) {
    const safeDirectory = await this.approvedDirectory(descriptor);
    if (!(await this.probeOnce(descriptor, { signal, safeDirectory, priority }))) {
      throw blocked(descriptor);
    }
    if (safeDirectory && (await this.approvedDirectory(descriptor)) !== safeDirectory) {
      throw trustChanged();
    }
    return safeDirectory;
  }

  async discover(startPath, { signal } = {}) {
    try {
      let rejected;
      let safeDirectory;
      const candidate = await this.locate(startPath, signal, async (location) => {
        safeDirectory = await this.approvedDirectory(location);
        const allowed = await this.probeOnce(location, { signal, safeDirectory });
        if (allowed) return true;
        const trustToken = await this.fingerprint(location);
        signal?.throwIfAborted();
        rejected = { ...discoveryResult("untrusted", location), trustToken };
        return false;
      });
      if (rejected) return rejected;
      if (candidate) {
        const { descriptor, discovered } = candidate;
        if (safeDirectory && (await this.approvedDirectory(descriptor)) !== safeDirectory) {
          throw trustChanged();
        }
        return { ...discoveryResult("present", descriptor), descriptor: discovered };
      }
    } catch (error) {
      signal?.throwIfAborted();
      if (
        !STALE_PATH_CODES.has(error.code) &&
        error.code !== "ERR_GIT_REPOSITORY_TRUST_CHANGED" &&
        error.code !== "ERR_GIT_WORKING_DIRECTORY_NOT_FOUND"
      ) {
        throw error;
      }
    }
    return { status: "absent" };
  }

  async trust({ startPath, expectedRepositoryPath, trustToken }, { signal } = {}) {
    const revalidate = async (probe) => {
      try {
        const candidate = await this.locate(startPath, signal, async (location) => {
          if (
            scopePath(location) !== expectedRepositoryPath ||
            !trustToken ||
            (await this.fingerprint(location)) !== trustToken
          )
            throw trustChanged();
          if (
            probe &&
            !(await this.probe(location, {
              signal,
              safeDirectory: expectedRepositoryPath,
              priority: "interactive",
            }))
          )
            throw blocked(location);
          return true;
        });
        if (!candidate || (await this.fingerprint(candidate.descriptor)) !== trustToken) {
          throw trustChanged();
        }
        return candidate.descriptor;
      } catch (error) {
        if (STALE_PATH_CODES.has(error.code)) {
          throw trustChanged();
        }
        throw error;
      }
    };
    await revalidate(true);
    const descriptor = await revalidate(false);
    signal?.throwIfAborted();
    if (this.disposed) throw trustChanged();
    this.grants.set(expectedRepositoryPath, trustToken);
    return discoveryResult("present", descriptor);
  }
};
