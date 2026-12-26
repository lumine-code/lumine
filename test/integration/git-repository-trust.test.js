const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const { isDeepStrictEqual } = require("node:util");
const fs = require("node:fs");
const path = require("node:path");
const ChildProcess = require("node:child_process");
const temp = require("@lumine-code/fs-temp").track();
const GitHost = require("../../src/git-host");
const GitRepositoryTrust = require("../../src/git-repository-trust");
const { deferred } = require("../../src/file-watch-protocol");
const {
  assertRepositoryDescriptorAvailableAsync,
  discoverRepositoryDescriptorAsync,
} = require("../../src/git-repository-descriptor");

const globalConfigContents = [
  "[user]",
  "\tname = Lumine Specs",
  "\temail = specs@lumine.invalid",
  "",
].join("\n");

function normalized(filePath) {
  return filePath.replace(/\\/g, "/");
}

function withoutGitEnvironment(environment) {
  return Object.fromEntries(
    Object.entries(environment).filter(([name]) => !name.toUpperCase().startsWith("GIT_")),
  );
}

describe("Git repository ownership through the Git Host worker", () => {
  const gitProcessTimeout = Math.max(process.env.CI ? 120000 : 5000, 30_000);
  let directory;
  let globalConfigPath;
  let gitEnvironment;
  let repositories;

  function git(args, cwd = directory) {
    return ChildProcess.execFileSync("git", args, {
      cwd,
      env: gitEnvironment,
      encoding: "utf8",
      windowsHide: true,
    });
  }

  function initRepository(name) {
    const repositoryPath = path.join(directory, name);
    git(["init", "--quiet", "--initial-branch=main", repositoryPath]);
    return repositoryPath;
  }

  function trust(startPath, candidate, options) {
    return repositories.trustGitRepository(startPath, candidate.repositoryPath, {
      trustToken: candidate.trustToken,
      ...options,
    });
  }

  beforeEach(() => {
    directory = fs.realpathSync.native(temp.mkdirSync("git-repository-trust-"));
    globalConfigPath = path.join(directory, "global.gitconfig");
    fs.writeFileSync(globalConfigPath, globalConfigContents);
    gitEnvironment = withoutGitEnvironment(process.env);
    gitEnvironment.GIT_CONFIG_GLOBAL = globalConfigPath;
    gitEnvironment.GIT_CONFIG_NOSYSTEM = "1";
    repositories = lumine.repositories;
    GitHost.reset();
    GitHost.setForkModeForTesting(true);
    GitHost.setChildFactoryForTesting((modulePath, argv, options) =>
      ChildProcess.fork(modulePath, argv, {
        ...options,
        env: {
          ...withoutGitEnvironment(options.env),
          GIT_CONFIG_GLOBAL: gitEnvironment.GIT_CONFIG_GLOBAL,
          GIT_CONFIG_NOSYSTEM: gitEnvironment.GIT_CONFIG_NOSYSTEM,
          // Use Git's own ownership check without administrator access or chown.
          GIT_TEST_ASSUME_DIFFERENT_OWNER: "1",
        },
      }),
    );
  });

  afterEach(() => {
    GitHost.reset();
    GitHost.setChildFactoryForTesting(null);
    GitHost.setForkModeForTesting(null);
  });

  it(
    "blocks discovery and bound commands until one exact repository is trusted",
    { timeout: gitProcessTimeout },
    async () => {
      const repositoryPath = initRepository("selected repository");
      const filePath = path.join(repositoryPath, "index.txt");
      fs.writeFileSync(filePath, "content\n");
      const otherRepositoryPath = initRepository(path.join("selected repository", "nested"));
      const descriptor = await discoverRepositoryDescriptorAsync(filePath);
      const hostDescriptor = {
        gitDirectory: descriptor.getPath(),
        workingDirectory: descriptor.getWorkingDirectory(),
        worktreeGitMarker: descriptor.getWorktreeGitMarker(),
        gitDirectoryIdentity: descriptor.getGitDirectoryIdentity(),
        workingDirectoryIdentity: descriptor.getWorkingDirectoryIdentity(),
        commonDirectory: descriptor.getCommonDirectory(),
        commonDirectoryIdentity: descriptor.getCommonDirectoryIdentity(),
      };

      assert.deepEqual(await repositories.discoverGitRepository(directory), { status: "absent" });
      const candidate = await repositories.discoverGitRepository(filePath);
      assert.partialDeepStrictEqual(candidate, {
        status: "untrusted",
        repositoryPath: normalized(repositoryPath),
        workingDirectoryPath: normalized(repositoryPath),
        gitDirectoryPath: normalized(path.join(repositoryPath, ".git")),
      });
      assert.equal(typeof candidate.trustToken, "string");
      assert.equal(await repositories.resolveForPath(filePath), null);
      await assert.rejects(
        GitHost.instance().request("execRepository", {
          descriptor: hostDescriptor,
          args: ["status", "--short"],
          options: { repositoryRead: true },
        }),
        { code: "ERR_GIT_REPOSITORY_UNTRUSTED" },
      );

      const controller = new AbortController();
      const child = GitHost.instance().child;
      const send = child.send.bind(child);
      let dispatched = false;
      child.send = (message, ...args) => {
        const result = send(message, ...args);
        if (message.op === "trustRepository") {
          dispatched = true;
          controller.abort();
        }
        return result;
      };
      try {
        await assert.rejects(trust(filePath, candidate, { signal: controller.signal }), {
          name: "AbortError",
        });
      } finally {
        child.send = send;
      }
      assert.equal(dispatched, true);
      const stillBlocked = await repositories.discoverGitRepository(filePath);
      assert.equal(stillBlocked.status, "untrusted");

      assert.partialDeepStrictEqual(await trust(filePath, stillBlocked), {
        status: "present",
        repositoryPath: candidate.repositoryPath,
      });
      assert.equal(GitHost.instance().child, child);
      const repository = await repositories.resolveForPath(filePath);
      try {
        assert.equal(repository?.getWorkingDirectory(), candidate.workingDirectoryPath);
        const { exitCode } = await repositories.executeGit(
          ["add", "--", "index.txt"],
          repositoryPath,
        );
        assert.ok(exitCode === 0);
        assert.equal(git(["diff", "--cached", "--name-only"], repositoryPath).trim(), "index.txt");
        assert.equal(
          (await repositories.discoverGitRepository(otherRepositoryPath)).status,
          "untrusted",
        );
        assert.equal(fs.readFileSync(globalConfigPath, "utf8"), globalConfigContents);
      } finally {
        if (repository) repositories.forget(repository);
      }

      GitHost.reset();
      assert.equal((await repositories.discoverGitRepository(repositoryPath)).status, "untrusted");
      await assert.rejects(GitHost.instance().request("readHead", { descriptor: hostDescriptor }), {
        code: "ERR_GIT_REPOSITORY_UNTRUSTED",
      });
    },
  );

  it("shares only an in-flight ownership check for the same repository identity", async (t) => {
    const repositoryPath = initRepository("parallel-reads");
    const descriptor = await assertRepositoryDescriptorAvailableAsync(
      await discoverRepositoryDescriptorAsync(repositoryPath),
    );
    const workerTrust = new GitRepositoryTrust();
    const heldProbe = deferred();
    const probe = t.mock.method(
      workerTrust,
      "probe",
      ((value) => () => {
        return value;
      })(heldProbe.promise),
    );
    const controller = new AbortController();
    const first = workerTrust.assertTrusted(descriptor, { signal: controller.signal });
    const canceled = assert.rejects(first, { name: "AbortError" });
    const second = workerTrust.assertTrusted(descriptor);
    try {
      await conditionPromise(
        () => [...workerTrust.probes.inflight.values()].some((flight) => flight.waiters === 2),
        "both readers to join the ownership check",
      );
      assert.equal(probe.mock.callCount(), 1);
      controller.abort();
      await canceled;
      heldProbe.resolve(true);
      await second;

      await workerTrust.assertTrusted(descriptor);
      assert.equal(probe.mock.callCount(), 2);
    } finally {
      heldProbe.resolve(true);
      workerTrust.dispose();
    }
  });

  it("returns no discovery when Git loses its working directory before launch", async (t) => {
    const repositoryPath = initRepository("missing-checkout-during-probe");
    const runner = { runResult: t.mock.fn() };
    const workerTrust = new GitRepositoryTrust(runner);
    const missingDirectory = Object.assign(new Error("Git working directory no longer exists"), {
      code: "ERR_GIT_WORKING_DIRECTORY_NOT_FOUND",
    });
    const missingExecutable = Object.assign(new Error("Git executable could not be started"), {
      code: "ERR_GIT_EXECUTABLE_NOT_FOUND",
    });
    const aborted = Object.assign(new Error("Git operation was aborted"), {
      name: "AbortError",
      code: "ABORT_ERR",
    });
    try {
      runner.runResult.mock.mockImplementation(
        ((value) => () => {
          return Promise.reject(value);
        })(missingDirectory),
      );
      assert.deepEqual(await workerTrust.discover(repositoryPath), { status: "absent" });
      assert.equal(runner.runResult.mock.callCount(), 1);

      runner.runResult.mock.mockImplementation(
        ((value) => () => {
          return Promise.reject(value);
        })(missingExecutable),
      );
      await assert.rejects(
        workerTrust.discover(repositoryPath),
        (
          (expected) => (error) =>
            isDeepStrictEqual(error, expected)
        )(missingExecutable),
      );

      runner.runResult.mock.mockImplementation(
        ((value) => () => {
          return Promise.reject(value);
        })(aborted),
      );
      await assert.rejects(
        workerTrust.discover(repositoryPath),
        (
          (expected) => (error) =>
            isDeepStrictEqual(error, expected)
        )(aborted),
      );
    } finally {
      workerTrust.dispose();
    }
  });

  it(
    "rejects approval when a different repository takes over the displayed path",
    { timeout: gitProcessTimeout },
    async () => {
      const repositoryPath = initRepository("replaceable");
      const candidate = await repositories.discoverGitRepository(repositoryPath);
      assert.equal(candidate.status, "untrusted");

      fs.renameSync(repositoryPath, path.join(directory, "original"));
      initRepository("replaceable");

      await assert.rejects(trust(repositoryPath, candidate), {
        code: "ERR_GIT_REPOSITORY_TRUST_CHANGED",
      });
      const replacement = await repositories.discoverGitRepository(repositoryPath);
      assert.equal(replacement.status, "untrusted");
      assert.equal((await trust(repositoryPath, replacement)).status, "present");

      fs.renameSync(repositoryPath, path.join(directory, "approved"));
      initRepository("replaceable");
      assert.equal((await repositories.discoverGitRepository(repositoryPath)).status, "untrusted");
    },
  );

  it(
    "recognizes a directory already trusted in protected Git configuration",
    { timeout: gitProcessTimeout },
    async () => {
      const repositoryPath = initRepository("configured");
      git(["config", "--global", "--add", "safe.directory", normalized(repositoryPath)]);
      const contents = fs.readFileSync(globalConfigPath, "utf8");

      assert.partialDeepStrictEqual(await repositories.discoverGitRepository(repositoryPath), {
        status: "present",
        repositoryPath: normalized(repositoryPath),
      });
      assert.equal(fs.readFileSync(globalConfigPath, "utf8"), contents);
    },
  );

  it(
    "reports foreign ownership before reading malformed repository configuration",
    { timeout: gitProcessTimeout },
    async () => {
      const repositoryPath = initRepository("malformed-config");
      fs.writeFileSync(path.join(repositoryPath, ".git", "config"), "[unterminated\n");

      assert.partialDeepStrictEqual(await repositories.discoverGitRepository(repositoryPath), {
        status: "untrusted",
        repositoryPath: normalized(repositoryPath),
      });
    },
  );

  it(
    "uses the Git directory itself as the approval path for a bare repository",
    { timeout: gitProcessTimeout },
    async () => {
      const repositoryPath = path.join(directory, "bare.git");
      git(["init", "--quiet", "--bare", repositoryPath]);

      const candidate = await repositories.discoverGitRepository(repositoryPath);
      assert.partialDeepStrictEqual(candidate, {
        status: "untrusted",
        repositoryPath: normalized(repositoryPath),
        gitDirectoryPath: normalized(repositoryPath),
        workingDirectoryPath: null,
      });
      assert.equal((await trust(repositoryPath, candidate)).status, "present");
    },
  );

  if (process.platform !== "win32") {
    it(
      "does not grant approval to a directory Git would interpret as a wildcard",
      { timeout: gitProcessTimeout },
      async () => {
        const repositoryPath = initRepository("*");
        const candidate = await repositories.discoverGitRepository(repositoryPath);
        assert.partialDeepStrictEqual(candidate, {
          status: "untrusted",
          repositoryPath: normalized(repositoryPath),
          trustToken: null,
        });
        await assert.rejects(trust(repositoryPath, candidate), {
          code: "ERR_GIT_REPOSITORY_TRUST_CHANGED",
        });
      },
    );
  }

  it(
    "binds approval to the canonical target shown for a symlinked path",
    { timeout: gitProcessTimeout },
    async () => {
      const first = initRepository("first");
      const second = initRepository("second");
      const alias = path.join(directory, "linked");
      const linkType = process.platform === "win32" ? "junction" : "dir";
      fs.symlinkSync(first, alias, linkType);
      const candidate = await repositories.discoverGitRepository(alias);
      assert.equal(candidate.repositoryPath, normalized(first));

      fs.unlinkSync(alias);
      fs.symlinkSync(second, alias, linkType);

      await assert.rejects(trust(alias, candidate), { code: "ERR_GIT_REPOSITORY_TRUST_CHANGED" });
      assert.equal((await repositories.discoverGitRepository(first)).status, "untrusted");
      const current = await repositories.discoverGitRepository(alias);
      assert.partialDeepStrictEqual(current, {
        status: "untrusted",
        repositoryPath: normalized(second),
      });
      assert.equal((await trust(alias, current)).status, "present");
      assert.equal((await repositories.discoverGitRepository(second)).status, "present");
      assert.equal((await repositories.discoverGitRepository(first)).status, "untrusted");
    },
  );

  it(
    "scopes trust to a linked worktree without trusting the main checkout or its submodule",
    { timeout: gitProcessTimeout },
    async () => {
      const superproject = initRepository("superproject");
      const source = initRepository("submodule-source");
      git(["commit", "--quiet", "--allow-empty", "-m", "Initial"], source);
      git(
        ["-c", "protocol.file.allow=always", "submodule", "add", "--quiet", source, "module"],
        superproject,
      );
      git(["commit", "--quiet", "-m", "Add submodule"], superproject);
      const linked = path.join(directory, "linked-worktree");
      git(["worktree", "add", "--quiet", "--detach", linked], superproject);
      const submodule = path.join(superproject, "module");

      const candidate = await repositories.discoverGitRepository(linked);
      assert.partialDeepStrictEqual(candidate, {
        status: "untrusted",
        repositoryPath: normalized(linked),
      });
      assert.equal((await trust(linked, candidate)).status, "present");
      assert.equal((await repositories.discoverGitRepository(superproject)).status, "untrusted");
      const submoduleCandidate = await repositories.discoverGitRepository(submodule);
      assert.partialDeepStrictEqual(submoduleCandidate, {
        status: "untrusted",
        repositoryPath: normalized(submodule),
      });
      assert.equal((await trust(submodule, submoduleCandidate)).status, "present");
      assert.equal((await repositories.discoverGitRepository(superproject)).status, "untrusted");
    },
  );
});
