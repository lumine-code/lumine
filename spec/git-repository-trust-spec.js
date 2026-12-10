const fs = require("node:fs");
const path = require("node:path");
const ChildProcess = require("node:child_process");
const temp = require("@lumine-code/fs-temp").track();
const GitHost = require("../src/git-host");
const GitRepositoryTrust = require("../src/git-repository-trust");
const { deferred } = require("../src/file-watch-protocol");
const {
  assertRepositoryDescriptorAvailableAsync,
  discoverRepositoryDescriptorAsync,
} = require("../src/git-repository-descriptor");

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
  const gitProcessTimeout = Math.max(jasmine.DEFAULT_TIMEOUT_INTERVAL, 30_000);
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

      expect(await repositories.discoverGitRepository(directory)).toEqual({ status: "absent" });
      const candidate = await repositories.discoverGitRepository(filePath);
      expect(candidate).toEqual(
        jasmine.objectContaining({
          status: "untrusted",
          repositoryPath: normalized(repositoryPath),
          workingDirectoryPath: normalized(repositoryPath),
          gitDirectoryPath: normalized(path.join(repositoryPath, ".git")),
          trustToken: jasmine.any(String),
        }),
      );
      expect(await repositories.resolveForPath(filePath)).toBeNull();
      await expectAsync(
        GitHost.instance().request("execRepository", {
          descriptor: hostDescriptor,
          args: ["status", "--short"],
          options: { repositoryRead: true },
        }),
      ).toBeRejectedWith(jasmine.objectContaining({ code: "ERR_GIT_REPOSITORY_UNTRUSTED" }));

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
        await expectAsync(
          trust(filePath, candidate, { signal: controller.signal }),
        ).toBeRejectedWith(jasmine.objectContaining({ name: "AbortError" }));
      } finally {
        child.send = send;
      }
      expect(dispatched).toBe(true);
      const stillBlocked = await repositories.discoverGitRepository(filePath);
      expect(stillBlocked.status).toBe("untrusted");

      expect(await trust(filePath, stillBlocked)).toEqual(
        jasmine.objectContaining({ status: "present", repositoryPath: candidate.repositoryPath }),
      );
      expect(GitHost.instance().child).toBe(child);
      const repository = await repositories.resolveForPath(filePath);
      try {
        expect(repository?.getWorkingDirectory()).toBe(candidate.workingDirectoryPath);
        const { exitCode } = await repositories.executeGit(
          ["add", "--", "index.txt"],
          repositoryPath,
        );
        expect(exitCode).toBe(0);
        expect(git(["diff", "--cached", "--name-only"], repositoryPath).trim()).toBe("index.txt");
        expect((await repositories.discoverGitRepository(otherRepositoryPath)).status).toBe(
          "untrusted",
        );
        expect(fs.readFileSync(globalConfigPath, "utf8")).toBe(globalConfigContents);
      } finally {
        if (repository) repositories.forget(repository);
      }

      GitHost.reset();
      expect((await repositories.discoverGitRepository(repositoryPath)).status).toBe("untrusted");
      await expectAsync(
        GitHost.instance().request("readHead", { descriptor: hostDescriptor }),
      ).toBeRejectedWith(jasmine.objectContaining({ code: "ERR_GIT_REPOSITORY_UNTRUSTED" }));
    },
    gitProcessTimeout,
  );

  it("shares only an in-flight ownership check for the same repository identity", async () => {
    const repositoryPath = initRepository("parallel-reads");
    const descriptor = await assertRepositoryDescriptorAvailableAsync(
      await discoverRepositoryDescriptorAsync(repositoryPath),
    );
    const workerTrust = new GitRepositoryTrust();
    const heldProbe = deferred();
    const probe = spyOn(workerTrust, "probe").and.returnValue(heldProbe.promise);
    const controller = new AbortController();
    const first = workerTrust.assertTrusted(descriptor, { signal: controller.signal });
    const canceled = expectAsync(first).toBeRejectedWith(
      jasmine.objectContaining({ name: "AbortError" }),
    );
    const second = workerTrust.assertTrusted(descriptor);
    try {
      await conditionPromise(
        () => [...workerTrust.probes.inflight.values()].some((flight) => flight.waiters === 2),
        "both readers to join the ownership check",
      );
      expect(probe).toHaveBeenCalledTimes(1);
      controller.abort();
      await canceled;
      heldProbe.resolve(true);
      await second;

      await workerTrust.assertTrusted(descriptor);
      expect(probe).toHaveBeenCalledTimes(2);
    } finally {
      heldProbe.resolve(true);
      workerTrust.dispose();
    }
  });

  it("returns no discovery when Git loses its working directory before launch", async () => {
    const repositoryPath = initRepository("missing-checkout-during-probe");
    const runner = { runResult: jasmine.createSpy("Git launch") };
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
      runner.runResult.and.rejectWith(missingDirectory);
      expect(await workerTrust.discover(repositoryPath)).toEqual({ status: "absent" });
      expect(runner.runResult).toHaveBeenCalledTimes(1);

      runner.runResult.and.rejectWith(missingExecutable);
      await expectAsync(workerTrust.discover(repositoryPath)).toBeRejectedWith(missingExecutable);

      runner.runResult.and.rejectWith(aborted);
      await expectAsync(workerTrust.discover(repositoryPath)).toBeRejectedWith(aborted);
    } finally {
      workerTrust.dispose();
    }
  });

  it(
    "rejects approval when a different repository takes over the displayed path",
    async () => {
      const repositoryPath = initRepository("replaceable");
      const candidate = await repositories.discoverGitRepository(repositoryPath);
      expect(candidate.status).toBe("untrusted");

      fs.renameSync(repositoryPath, path.join(directory, "original"));
      initRepository("replaceable");

      await expectAsync(trust(repositoryPath, candidate)).toBeRejectedWith(
        jasmine.objectContaining({ code: "ERR_GIT_REPOSITORY_TRUST_CHANGED" }),
      );
      const replacement = await repositories.discoverGitRepository(repositoryPath);
      expect(replacement.status).toBe("untrusted");
      expect((await trust(repositoryPath, replacement)).status).toBe("present");

      fs.renameSync(repositoryPath, path.join(directory, "approved"));
      initRepository("replaceable");
      expect((await repositories.discoverGitRepository(repositoryPath)).status).toBe("untrusted");
    },
    gitProcessTimeout,
  );

  it(
    "recognizes a directory already trusted in protected Git configuration",
    async () => {
      const repositoryPath = initRepository("configured");
      git(["config", "--global", "--add", "safe.directory", normalized(repositoryPath)]);
      const contents = fs.readFileSync(globalConfigPath, "utf8");

      expect(await repositories.discoverGitRepository(repositoryPath)).toEqual(
        jasmine.objectContaining({ status: "present", repositoryPath: normalized(repositoryPath) }),
      );
      expect(fs.readFileSync(globalConfigPath, "utf8")).toBe(contents);
    },
    gitProcessTimeout,
  );

  it(
    "reports foreign ownership before reading malformed repository configuration",
    async () => {
      const repositoryPath = initRepository("malformed-config");
      fs.writeFileSync(path.join(repositoryPath, ".git", "config"), "[unterminated\n");

      expect(await repositories.discoverGitRepository(repositoryPath)).toEqual(
        jasmine.objectContaining({
          status: "untrusted",
          repositoryPath: normalized(repositoryPath),
        }),
      );
    },
    gitProcessTimeout,
  );

  it(
    "uses the Git directory itself as the approval path for a bare repository",
    async () => {
      const repositoryPath = path.join(directory, "bare.git");
      git(["init", "--quiet", "--bare", repositoryPath]);

      const candidate = await repositories.discoverGitRepository(repositoryPath);
      expect(candidate).toEqual(
        jasmine.objectContaining({
          status: "untrusted",
          repositoryPath: normalized(repositoryPath),
          gitDirectoryPath: normalized(repositoryPath),
          workingDirectoryPath: null,
        }),
      );
      expect((await trust(repositoryPath, candidate)).status).toBe("present");
    },
    gitProcessTimeout,
  );

  if (process.platform !== "win32") {
    it(
      "does not grant approval to a directory Git would interpret as a wildcard",
      async () => {
        const repositoryPath = initRepository("*");
        const candidate = await repositories.discoverGitRepository(repositoryPath);
        expect(candidate).toEqual(
          jasmine.objectContaining({
            status: "untrusted",
            repositoryPath: normalized(repositoryPath),
            trustToken: null,
          }),
        );
        await expectAsync(trust(repositoryPath, candidate)).toBeRejectedWith(
          jasmine.objectContaining({ code: "ERR_GIT_REPOSITORY_TRUST_CHANGED" }),
        );
      },
      gitProcessTimeout,
    );
  }

  it(
    "binds approval to the canonical target shown for a symlinked path",
    async () => {
      const first = initRepository("first");
      const second = initRepository("second");
      const alias = path.join(directory, "linked");
      const linkType = process.platform === "win32" ? "junction" : "dir";
      fs.symlinkSync(first, alias, linkType);
      const candidate = await repositories.discoverGitRepository(alias);
      expect(candidate.repositoryPath).toBe(normalized(first));

      fs.unlinkSync(alias);
      fs.symlinkSync(second, alias, linkType);

      await expectAsync(trust(alias, candidate)).toBeRejectedWith(
        jasmine.objectContaining({ code: "ERR_GIT_REPOSITORY_TRUST_CHANGED" }),
      );
      expect((await repositories.discoverGitRepository(first)).status).toBe("untrusted");
      const current = await repositories.discoverGitRepository(alias);
      expect(current).toEqual(
        jasmine.objectContaining({ status: "untrusted", repositoryPath: normalized(second) }),
      );
      expect((await trust(alias, current)).status).toBe("present");
      expect((await repositories.discoverGitRepository(second)).status).toBe("present");
      expect((await repositories.discoverGitRepository(first)).status).toBe("untrusted");
    },
    gitProcessTimeout,
  );

  it(
    "scopes trust to a linked worktree without trusting the main checkout or its submodule",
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
      expect(candidate).toEqual(
        jasmine.objectContaining({ status: "untrusted", repositoryPath: normalized(linked) }),
      );
      expect((await trust(linked, candidate)).status).toBe("present");
      expect((await repositories.discoverGitRepository(superproject)).status).toBe("untrusted");
      const submoduleCandidate = await repositories.discoverGitRepository(submodule);
      expect(submoduleCandidate).toEqual(
        jasmine.objectContaining({ status: "untrusted", repositoryPath: normalized(submodule) }),
      );
      expect((await trust(submodule, submoduleCandidate)).status).toBe("present");
      expect((await repositories.discoverGitRepository(superproject)).status).toBe("untrusted");
    },
    gitProcessTimeout,
  );
});
