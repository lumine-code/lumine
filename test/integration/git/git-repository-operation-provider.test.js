const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const { isDeepStrictEqual } = require("node:util");
const fs = require("fs");
const path = require("path");

const GitRepositoryOperationProvider = require("../../../src/git/providers/operation-provider");
const GitRepository = require("../../../src/git/git-repository");
const { discoverRepositoryDescriptorAsync } = require("../../../src/git/git-repository-descriptor");

async function repositoryContext(workingDirectory, overrides = {}) {
  const gitDirectory = overrides.gitDirectory || path.join(workingDirectory, ".git");
  let discovered = null;
  try {
    discovered = await discoverRepositoryDescriptorAsync(workingDirectory);
  } catch {
    // Unit-only contexts may deliberately point at virtual paths.
  }
  const descriptor = Object.freeze(
    discovered && !overrides.gitDirectory && overrides.worktreeGitMarker === undefined
      ? {
          gitDirectory: discovered.getPath(),
          workingDirectory: discovered.getWorkingDirectory(),
          worktreeGitMarker: discovered.getWorktreeGitMarker(),
          gitDirectoryIdentity: discovered.getGitDirectoryIdentity(),
          workingDirectoryIdentity: discovered.getWorkingDirectoryIdentity(),
          commonDirectory: discovered.getCommonDirectory(),
          commonDirectoryIdentity: discovered.getCommonDirectoryIdentity(),
        }
      : {
          gitDirectory,
          workingDirectory,
          worktreeGitMarker:
            overrides.worktreeGitMarker === undefined
              ? { path: path.join(workingDirectory, ".git"), kind: "directory" }
              : overrides.worktreeGitMarker,
          gitDirectoryIdentity: overrides.gitDirectoryIdentity || null,
          workingDirectoryIdentity: overrides.workingDirectoryIdentity || null,
          commonDirectory: overrides.commonDirectory || gitDirectory,
          commonDirectoryIdentity: overrides.commonDirectoryIdentity || null,
        },
  );
  return {
    repository: { getHostDescriptor: () => descriptor },
    gitDirectory,
    workingDirectory,
  };
}

async function readGit(provider, args, workingDirectory, options = {}) {
  return (await provider.client.exec(args, workingDirectory, options, false)).stdout;
}

function withSessions(broker) {
  broker.createSession = async ({ workingDirectory, signing }) => {
    await broker.ensureStarted();
    const base = broker.getEnvironment?.({ workingDirectory }) || {};
    const signed = signing ? broker.getSigningEnvironment({ workingDirectory }) : {};
    return { ...signed, env: { ...base.env, ...signed.env }, dispose() {} };
  };
  return broker;
}

describe("GitRepositoryOperationProvider", () => {
  it("explicitly requests merging when the pull policy disables rebase", async () => {
    const calls = [];
    const provider = new GitRepositoryOperationProvider({
      exec: async (args) => {
        calls.push(args);
        return { exitCode: 0, stdout: "", stderr: "" };
      },
    });
    const operations = provider.createRepositoryOperations(
      await repositoryContext(globalThis.createTempDirectory("merge-pull-policy")),
    );
    await operations.pull("origin", "main", { rebase: false });
    assert.deepEqual(calls[0], ["pull", "--no-rebase", "origin", "main"]);
  });
  it("requires an exact descriptor even with an injected command transport", () => {
    const provider = new GitRepositoryOperationProvider({
      exec: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
    });

    assert.throws(
      () =>
        provider.createRepositoryOperations({
          gitDirectory: "/repo/.git",
          workingDirectory: "/repo",
        }),
      (error) =>
        error instanceof TypeError &&
        error.message === "Repository operations require an exact repository descriptor",
    );
  });

  it("routes named mutations and output requests through one GitHostClient", async (t) => {
    const gitHostClient = {
      exec: t.mock.fn(globalThis.mockResult.resolve({ exitCode: 0, stdout: "ok", stderr: "" })),
      performOperation: t.mock.fn(() => Promise.resolve("ok")),
    };
    const provider = new GitRepositoryOperationProvider({ gitHostClient });
    const workingDirectory = globalThis.createTempDirectory("git-client-transport");
    const context = await repositoryContext(workingDirectory, {
      gitDirectory: path.join(workingDirectory, "storage.git"),
      worktreeGitMarker: { path: path.join(workingDirectory, ".git"), kind: "gitfile" },
    });

    await provider.executeGit(["status"], workingDirectory);
    const operations = provider.createRepositoryOperations(context);
    await operations.stageFiles(["one.txt"]);
    await operations.expandBlobToFile("output.txt", "abc");

    globalThis.assertCalledWith(
      gitHostClient.exec,
      ["status"],
      workingDirectory,
      { priority: "interactive", allowedExitCodes: [0] },
      true,
    );
    globalThis.assertCalledWith(
      gitHostClient.performOperation,
      context.repository.getHostDescriptor(),
      "stageFiles",
      [["one.txt"], { priority: "interactive" }],
    );
    const [descriptor, name, args] = gitHostClient.performOperation.mock.calls.at(-1).arguments;
    assert.equal(descriptor, context.repository.getHostDescriptor());
    assert.equal(name, "expandBlobToFile");
    assert.deepEqual(args, ["output.txt", "abc", { priority: "interactive" }]);
  });

  it("marks read phases of composite mutations for postvalidation", async () => {
    const calls = [];
    const provider = new GitRepositoryOperationProvider({
      exec: async (args, workingDirectory, options) => {
        calls.push({ args, workingDirectory, options });
        return {
          exitCode: 0,
          stdout: args[0] === "ls-files" ? "100644 abc 0\tfile.txt\n" : "",
          stderr: "",
        };
      },
    });
    const workingDirectory = globalThis.createTempDirectory("git-composite-read");
    const operations = provider.createRepositoryOperations(
      await repositoryContext(workingDirectory),
    );

    await operations.stageFileModeChange("file.txt", "100755");

    assert.equal(calls[0].options.repositoryRead, true);
    assert.equal(calls[1].options.repositoryRead, undefined);
  });

  it("keeps executeGit, init, and clone on the unbound Git transport", async () => {
    const calls = [];
    const provider = new GitRepositoryOperationProvider({
      exec: async (args, workingDirectory, options, raw) => {
        calls.push({ args, workingDirectory, options, raw });
        return { exitCode: 0, stdout: "git version test", stderr: "" };
      },
    });
    const workingDirectory = globalThis.createTempDirectory("git-transport");
    const initializedDirectory = path.join(workingDirectory, "initialized");
    const clonedDirectory = path.join(workingDirectory, "cloned");

    const result = await provider.executeGit(["--version"], workingDirectory, { env: { A: "B" } });
    await provider.initializeRepository(initializedDirectory, { initialBranch: "main" });
    await provider.cloneRepository("https://example.test/repo.git", clonedDirectory);

    assert.equal(result.stdout, "git version test");
    assert.deepEqual(calls, [
      {
        args: ["--version"],
        workingDirectory,
        options: { priority: "interactive", allowedExitCodes: [0], env: { A: "B" } },
        raw: true,
      },
      {
        args: ["init", "--initial-branch=main", "."],
        workingDirectory: initializedDirectory,
        options: { priority: "interactive", initialBranch: "main" },
        raw: false,
      },
      {
        args: ["clone", "--", "https://example.test/repo.git", clonedDirectory],
        workingDirectory,
        options: { priority: "interactive" },
        raw: false,
      },
    ]);
  });

  it("injects the auth broker environment into remote operations only", async () => {
    const calls = [];
    const authBroker = {
      started: 0,
      ensureStarted() {
        this.started++;
        return Promise.resolve();
      },
      getEnvironment({ workingDirectory }) {
        return {
          env: { GIT_ASKPASS: "/tmp/askpass.sh", LUMINE_GIT_AUTH_WORKDIR: workingDirectory },
        };
      },
    };
    const provider = new GitRepositoryOperationProvider({
      exec: async (args, workingDirectory, options) => {
        calls.push({ command: args[0], options });
        return { exitCode: 0, stdout: "", stderr: "" };
      },
      authBroker: withSessions(authBroker),
    });
    const workingDirectory = globalThis.createTempDirectory("git-auth-env");
    const operations = provider.createRepositoryOperations(
      await repositoryContext(workingDirectory),
    );

    await operations.fetch("origin", "main");
    await operations.push("origin", "refs/heads/main");
    await operations.pull("origin", "main");
    await operations.stageFiles(["a.txt"]);

    const envFor = (command) => calls.find((call) => call.command === command).options.env;
    assert.equal(envFor("fetch").GIT_ASKPASS, "/tmp/askpass.sh");
    assert.equal(envFor("fetch").LUMINE_GIT_AUTH_WORKDIR, workingDirectory);
    assert.equal(envFor("push").GIT_ASKPASS, "/tmp/askpass.sh");
    assert.equal(envFor("pull").GIT_ASKPASS, "/tmp/askpass.sh");
    // A non-remote operation gets no auth environment.
    assert.equal(envFor("add"), undefined);
    assert.equal(authBroker.started, 3);
  });

  it("injects the GPG signing environment into commit and merge when enabled", async () => {
    const calls = [];
    const authBroker = {
      started: 0,
      ensureStarted() {
        this.started++;
        return Promise.resolve();
      },
      getSigningEnvironment({ workingDirectory }) {
        return {
          env: {
            GIT_ASKPASS: "/tmp/askpass.sh",
            LUMINE_GIT_AUTH_GPG_PROMPT: "1",
            LUMINE_GIT_AUTH_WORKDIR: workingDirectory,
          },
          config: { "gpg.program": "/tmp/gpg-wrapper.sh" },
        };
      },
    };
    const provider = new GitRepositoryOperationProvider({
      exec: async (args, workingDirectory, options) => {
        calls.push({ command: args[0], options });
        return { exitCode: 0, stdout: "", stderr: "" };
      },
      authBroker: withSessions(authBroker),
    });
    const workingDirectory = globalThis.createTempDirectory("git-signing-env");
    const operations = provider.createRepositoryOperations(
      await repositoryContext(workingDirectory),
    );

    lumine.config.set("git.promptForGpgPassphrase", true);
    try {
      await operations.commit("Subject");
      await operations.merge("topic");
      await operations.stageFiles(["a.txt"]);
    } finally {
      lumine.config.set("git.promptForGpgPassphrase", false);
    }

    const optionsFor = (command) => calls.find((call) => call.command === command).options;
    assert.equal(optionsFor("commit").env.LUMINE_GIT_AUTH_GPG_PROMPT, "1");
    assert.equal(optionsFor("commit").env.GIT_ASKPASS, "/tmp/askpass.sh");
    assert.equal(optionsFor("commit").config["gpg.program"], "/tmp/gpg-wrapper.sh");
    assert.equal(optionsFor("commit").allowPrompt, true);
    // The commit message still rides on stdin, not in the argument vector.
    assert.equal(optionsFor("commit").stdin, "Subject");
    assert.equal(optionsFor("merge").config["gpg.program"], "/tmp/gpg-wrapper.sh");
    assert.equal(optionsFor("merge").allowPrompt, true);
    // A non-signing operation gets no signing environment.
    assert.equal(optionsFor("add").config, undefined);
    assert.equal(authBroker.started, 2);
  });

  it("leaves commit and merge on the gpg-agent path when the passphrase prompt is disabled", async () => {
    const calls = [];
    const authBroker = {
      ensureStarted() {
        throw new Error("ensureStarted must not run when the passphrase prompt is disabled");
      },
      getSigningEnvironment() {
        throw new Error(
          "getSigningEnvironment must not run when the passphrase prompt is disabled",
        );
      },
    };
    const provider = new GitRepositoryOperationProvider({
      exec: async (args, workingDirectory, options) => {
        calls.push({ command: args[0], options });
        return { exitCode: 0, stdout: "", stderr: "" };
      },
      authBroker: withSessions(authBroker),
    });
    const workingDirectory = globalThis.createTempDirectory("git-signing-off");
    const operations = provider.createRepositoryOperations(
      await repositoryContext(workingDirectory),
    );

    lumine.config.set("git.promptForGpgPassphrase", false);
    await operations.commit("Subject");
    await operations.merge("topic");

    const optionsFor = (command) => calls.find((call) => call.command === command).options;
    assert.equal(optionsFor("commit").config, undefined);
    assert.equal(optionsFor("commit").allowPrompt, undefined);
    assert.equal(optionsFor("merge").config, undefined);
  });

  it("layers auth and signing environments onto pull", async () => {
    const calls = [];
    const authBroker = {
      ensureStarted() {
        return Promise.resolve();
      },
      getEnvironment({ workingDirectory }) {
        return {
          env: { GIT_ASKPASS: "/tmp/askpass.sh", LUMINE_GIT_AUTH_WORKDIR: workingDirectory },
        };
      },
      getSigningEnvironment() {
        return {
          env: { GIT_ASKPASS: "/tmp/askpass.sh", LUMINE_GIT_AUTH_GPG_PROMPT: "1" },
          config: { "gpg.program": "/tmp/gpg-wrapper.sh" },
        };
      },
    };
    const provider = new GitRepositoryOperationProvider({
      exec: async (args, workingDirectory, options) => {
        calls.push({ command: args[0], options });
        return { exitCode: 0, stdout: "", stderr: "" };
      },
      authBroker: withSessions(authBroker),
    });
    const workingDirectory = globalThis.createTempDirectory("git-pull-signing");
    const operations = provider.createRepositoryOperations(
      await repositoryContext(workingDirectory),
    );

    // A pull fetches (needs credentials) and may sign a merge/rebase commit.
    lumine.config.set("git.promptForGpgPassphrase", false);
    await operations.pull("origin", "main");
    lumine.config.set("git.promptForGpgPassphrase", true);
    try {
      await operations.pull("origin", "main");
    } finally {
      lumine.config.set("git.promptForGpgPassphrase", false);
    }

    const [disabled, enabled] = calls;
    // Disabled: the auth environment, but nothing GPG.
    assert.equal(disabled.options.env.GIT_ASKPASS, "/tmp/askpass.sh");
    assert.equal(disabled.options.config, undefined);
    assert.equal(disabled.options.allowPrompt, undefined);
    // Enabled: the auth environment plus the signing config.
    assert.equal(enabled.options.env.GIT_ASKPASS, "/tmp/askpass.sh");
    assert.equal(enabled.options.env.LUMINE_GIT_AUTH_GPG_PROMPT, "1");
    assert.equal(enabled.options.config["gpg.program"], "/tmp/gpg-wrapper.sh");
    assert.equal(enabled.options.allowPrompt, true);
  });

  it("maps repository operations to Git commands without placing commit messages in arguments", async () => {
    const calls = [];
    const provider = new GitRepositoryOperationProvider({
      exec: async (args, workingDirectory, options) => {
        calls.push({ args, workingDirectory, options });
        return { exitCode: 0, stdout: "", stderr: "" };
      },
    });
    const workingDirectory = path.join(
      globalThis.createTempDirectory("git-command-mapping"),
      "repo",
    );
    const operations = provider.createRepositoryOperations(
      await repositoryContext(workingDirectory),
    );

    await operations.stageFiles(["one.txt", "two.txt"]);
    await operations.commit("Subject", {
      amend: true,
      coAuthors: [{ name: "Example User", email: "user@example.com" }],
    });
    await operations.cherryPick("abc123", { noCommit: true });
    await operations.rebase("main", { autostash: true, rebaseMerges: true });
    await operations.stashPush({
      includeUntracked: true,
      keepIndex: true,
      message: "Work in progress",
      paths: ["one.txt"],
    });
    await operations.stashApply("stash@{2}", { index: true });
    await operations.stashPop("stash@{1}");
    await operations.stashDrop("stash@{0}");

    // The worker receives the bare argument vector; color/trust config and the
    // GIT_TERMINAL_PROMPT environment are applied by the worker's GitRunner.
    assert.deepEqual(calls[0].args, ["add", "--", "one.txt", "two.txt"]);
    assert.equal(calls[0].workingDirectory, workingDirectory);
    assert.deepEqual(calls[1].args, ["commit", "--file=-", "--amend"]);
    assert.equal(
      calls[1].options.stdin,
      "Subject\n\nCo-authored-by: Example User <user@example.com>",
    );
    assert.deepEqual(calls[2].args, ["cherry-pick", "--no-commit", "abc123"]);
    assert.deepEqual(calls[3].args, ["rebase", "--autostash", "--rebase-merges", "main"]);
    assert.deepEqual(calls[4].args, [
      "stash",
      "push",
      "--include-untracked",
      "--keep-index",
      "--message",
      "Work in progress",
      "--",
      "one.txt",
    ]);
    assert.deepEqual(calls[5].args, ["stash", "apply", "--index", "stash@{2}"]);
    assert.deepEqual(calls[6].args, ["stash", "pop", "stash@{1}"]);
    assert.deepEqual(calls[7].args, ["stash", "drop", "stash@{0}"]);
  });

  it("maps worktree operations to Git commands with the path last", async () => {
    const calls = [];
    const provider = new GitRepositoryOperationProvider({
      exec: async (args, workingDirectory, options) => {
        calls.push({ args, workingDirectory, options });
        return { exitCode: 0, stdout: "", stderr: "" };
      },
    });
    const workingDirectory = path.join(
      globalThis.createTempDirectory("git-worktree-mapping"),
      "repo",
    );
    const operations = provider.createRepositoryOperations(
      await repositoryContext(workingDirectory),
    );

    await operations.worktreeAdd("../feature");
    await operations.worktreeAdd("../feature", { branch: "feature", commitish: "origin/main" });
    await operations.worktreeAdd("../detached", { detach: true, commitish: "abc123" });
    await operations.worktreeAdd("../held", {
      force: true,
      checkout: false,
      lock: true,
      reason: "in use",
      forceBranch: true,
      branch: "feature",
      track: false,
    });
    await operations.worktreeRemove("../feature");
    await operations.worktreeRemove("../feature", { force: true });
    await operations.worktreeMove("../feature", "../renamed");
    await operations.worktreeLock("../feature", { reason: "on a slow disk" });
    await operations.worktreeUnlock("../feature");
    await operations.worktreePrune({ dryRun: true, expire: "3.days.ago" });

    assert.deepEqual(calls[0].args, ["worktree", "add", "../feature"]);
    assert.equal(calls[0].workingDirectory, workingDirectory);
    // `-b <name>` precedes the path, and the commit-ish trails it.
    assert.deepEqual(calls[1].args, [
      "worktree",
      "add",
      "-b",
      "feature",
      "../feature",
      "origin/main",
    ]);
    assert.deepEqual(calls[2].args, ["worktree", "add", "--detach", "../detached", "abc123"]);
    // `--reason` is only meaningful directly after `--lock`.
    assert.deepEqual(calls[3].args, [
      "worktree",
      "add",
      "--force",
      "--no-checkout",
      "--lock",
      "--reason",
      "in use",
      "-B",
      "feature",
      "--no-track",
      "../held",
    ]);
    assert.deepEqual(calls[4].args, ["worktree", "remove", "../feature"]);
    assert.deepEqual(calls[5].args, ["worktree", "remove", "--force", "../feature"]);
    assert.deepEqual(calls[6].args, ["worktree", "move", "../feature", "../renamed"]);
    assert.deepEqual(calls[7].args, [
      "worktree",
      "lock",
      "--reason",
      "on a slow disk",
      "../feature",
    ]);
    assert.deepEqual(calls[8].args, ["worktree", "unlock", "../feature"]);
    assert.deepEqual(calls[9].args, ["worktree", "prune", "--dry-run", "--expire", "3.days.ago"]);
  });

  it("orders `checkout -b <name>` before `--track` so the branch name survives", async () => {
    const calls = [];
    const provider = new GitRepositoryOperationProvider({
      exec: async (args, workingDirectory, options) => {
        calls.push({ args, workingDirectory, options });
        return { exitCode: 0, stdout: "", stderr: "" };
      },
    });
    const workingDirectory = path.join(
      globalThis.createTempDirectory("git-checkout-track"),
      "repo",
    );
    const operations = provider.createRepositoryOperations(
      await repositoryContext(workingDirectory),
    );

    await operations.checkout("pr-123/owner/feature", {
      createNew: true,
      track: true,
      startPoint: "refs/remotes/origin/feature",
    });

    // The new branch name must immediately follow `-b`; `--track` and the start
    // point come after. Emitting `--track` first made git read it as the branch
    // name ("fatal: '--track' is not a valid branch name").
    assert.deepEqual(calls[0].args, [
      "checkout",
      "-b",
      "pr-123/owner/feature",
      "--track",
      "refs/remotes/origin/feature",
    ]);
  });

  it("unstages with one reset whether or not HEAD exists", async () => {
    const calls = [];
    const provider = new GitRepositoryOperationProvider({
      exec: async (args) => {
        calls.push(args);
        return { exitCode: 0, stdout: "", stderr: "" };
      },
    });
    const workingDirectory = path.join(globalThis.createTempDirectory("git-unstage-shape"), "repo");
    const operations = provider.createRepositoryOperations(
      await repositoryContext(workingDirectory),
    );

    await operations.unstageFiles(["one.txt"]);
    await operations.unstageFiles(["two.txt"], { reference: "HEAD~" });

    // Naming no reference already resets against HEAD, or against the empty
    // tree when there is none, so neither a snapshot lookup nor a `rev-parse`
    // probe is needed to tell the two apart.
    assert.deepEqual(calls, [
      ["reset", "--", "one.txt"],
      ["reset", "HEAD~", "--", "two.txt"],
    ]);
  });

  it("unstages a file rewritten after staging in a repository with no commits", async () => {
    const provider = new GitRepositoryOperationProvider();
    const workingDirectory = globalThis.createTempDirectory("git-unstage-unborn");
    await provider.initializeRepository(workingDirectory, { initialBranch: "main" });
    const operations = provider.createRepositoryOperations(
      await repositoryContext(workingDirectory),
    );
    const filePath = path.join(workingDirectory, "report.log");

    fs.writeFileSync(filePath, "staged\n");
    await operations.stageFiles(["report.log"]);
    // Whatever generated the file writes it again, so the staged blob now
    // matches neither the working tree nor HEAD — and an unborn repository has
    // no HEAD for it to match. `rm --cached` refused exactly this.
    fs.writeFileSync(filePath, "rebuilt\n");

    await operations.unstageFiles(["report.log"]);

    assert.equal(
      (await readGit(provider, ["diff", "--cached", "--name-only"], workingDirectory)).trim(),
      "",
    );
    assert.equal(fs.readFileSync(filePath, "utf8"), "rebuilt\n");
  });

  it("classifies operations by the snapshots they can invalidate", async () => {
    const provider = new GitRepositoryOperationProvider({
      exec: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
    });
    const workingDirectory = globalThis.createTempDirectory("git-refresh-hints");
    const operations = provider.createRepositoryOperations(
      await repositoryContext(workingDirectory),
    );
    const hint = (name, ...args) => operations.getOperationRefreshHint(name, args);

    assert.equal(hint("stageFiles", ["a.txt"]), "status");
    assert.equal(hint("unstageFiles", ["a.txt"]), "status");
    assert.equal(hint("applyPatch", "patch"), "status");
    assert.equal(hint("checkoutFiles", ["a.txt"], "HEAD"), "status");
    assert.equal(hint("abortMerge"), "status");
    assert.equal(hint("stashPush"), "status");
    assert.equal(hint("stashApply"), "status");
    assert.equal(hint("stashPop"), "status");
    assert.equal(hint("stashDrop"), "none");
    assert.equal(hint("writeMergeConflictToIndex", "a.txt", null, "b", "c"), "status");
    assert.equal(hint("commit", "Subject"), "both");
    assert.equal(hint("cherryPick", "abc123"), "both");
    assert.equal(hint("rebase", "main"), "both");
    assert.equal(hint("checkout", "main"), "both");
    assert.equal(hint("reset", "soft", "HEAD~"), "both");
    assert.equal(hint("deleteRef", "HEAD"), "both");
    assert.equal(hint("fetch", "origin"), "both");
    assert.equal(hint("push", "origin", "main"), "both");
    assert.equal(hint("addRemote", "origin", "https://example.invalid/repo.git"), "refs");
    assert.equal(hint("setRemoteUrl", "origin", "https://example.invalid/repo.git"), "refs");
    assert.equal(hint("removeRemote", "origin"), "both");
    assert.equal(hint("createBlob", { stdin: "contents" }), "none");
    // Worktree operations act on another checkout, so only the refs snapshot —
    // which carries the worktree list — can have gone stale.
    assert.equal(hint("worktreeAdd", "../feature"), "refs");
    assert.equal(hint("worktreeRemove", "../feature"), "refs");
    assert.equal(hint("worktreeMove", "../feature", "../renamed"), "refs");
    assert.equal(hint("worktreeLock", "../feature"), "refs");
    assert.equal(hint("worktreeUnlock", "../feature"), "refs");
    assert.equal(hint("worktreePrune"), "refs");
    // An operation this provider does not know about refreshes everything.
    assert.equal(hint("someFutureOperation"), "both");

    // Config writes matter only for the keys the snapshots actually read.
    assert.equal(hint("setConfig", "user.name", "Someone"), "none");
    assert.equal(hint("setConfig", "lumineGithub.historySha", "abcdef"), "none");
    assert.equal(hint("setConfig", "branch.main.remote", "origin"), "both");
    assert.equal(hint("unsetConfig", "remote.origin.url"), "both");

    // Object-database reads written to disk refresh status only when the file
    // lands inside the working tree.
    const inside = path.join(workingDirectory, "restored.txt");
    const outside = path.join(
      globalThis.createTempDirectory("git-refresh-hints-out"),
      "restored.txt",
    );
    assert.equal(hint("expandBlobToFile", inside, "abcdef"), "status");
    assert.equal(hint("expandBlobToFile", outside, "abcdef"), "none");
    assert.equal(hint("mergeFile", "ours", "base", "theirs", "merged/result.txt"), "status");
    assert.equal(hint("mergeFile", "ours", "base", "theirs", outside), "none");
  });

  it("supports injected configuration, cleanup modes, and merge-file labels", async () => {
    const calls = [];
    const provider = new GitRepositoryOperationProvider({
      exec: async (args, workingDirectory, options) => {
        calls.push({ args, workingDirectory, options });
        if (args.includes("merge-file")) {
          return { exitCode: 1, stdout: "<<<<<<< current\n", stderr: "" };
        }
        return { exitCode: 0, stdout: "", stderr: "" };
      },
    });
    const workingDirectory = globalThis.createTempDirectory("git-option-mapping");
    const operations = provider.createRepositoryOperations(
      await repositoryContext(workingDirectory),
    );

    await operations.commit("Subject", {
      cleanup: "strip",
      config: { "gpg.program": "/tmp/wrapper.sh" },
    });
    const conflictCode = await operations.mergeFile(
      "ours.txt",
      "base.txt",
      "theirs.txt",
      "out.txt",
      {
        labels: ["current", "after discard", "before discard"],
      },
    );
    await operations.stageFileSymlinkChange("link.txt");

    // The per-command `-c` config is passed through in options and applied by the
    // worker's GitRunner, not baked into the argument vector here.
    assert.deepEqual(calls[0].args, ["commit", "--file=-", "--cleanup=strip"]);
    assert.deepEqual(calls[0].options.config, { "gpg.program": "/tmp/wrapper.sh" });
    assert.deepEqual(calls[1].args, [
      "merge-file",
      "--stdout",
      "-L",
      "current",
      "-L",
      "after discard",
      "-L",
      "before discard",
      "ours.txt",
      "base.txt",
      "theirs.txt",
    ]);
    assert.equal(calls[1].options.encoding, "buffer");
    assert.deepEqual(calls[2].args, ["rm", "--cached", "--force", "--", "link.txt"]);
    assert.equal(conflictCode, 1);
    assert.equal(
      fs.readFileSync(path.join(workingDirectory, "out.txt"), "utf8"),
      "<<<<<<< current\n",
    );
  });

  it("snapshots exact worktree bytes and reports a deleted file through GitHost", async () => {
    const provider = new GitRepositoryOperationProvider();
    const workingDirectory = globalThis.createTempDirectory("git-blob-source");
    await provider.initializeRepository(workingDirectory, { initialBranch: "main" });
    const operations = provider.createRepositoryOperations(
      await repositoryContext(workingDirectory),
    );
    const filePath = path.join(workingDirectory, "tracked.txt");
    const original = Buffer.from("file contents\r\n");
    fs.writeFileSync(path.join(workingDirectory, ".gitattributes"), "*.txt text eol=lf\n");
    fs.writeFileSync(filePath, original);
    await operations.stageFiles(["tracked.txt"]);

    const oid = await operations.createBlob({ filePath: "tracked.txt" });
    const checkedOutPath = path.join(workingDirectory, "snapshot.txt");
    await operations.expandBlobToFile(checkedOutPath, oid);
    assert.deepEqual(fs.readFileSync(checkedOutPath), original);
    fs.unlinkSync(filePath);
    await assert.rejects(operations.createBlob({ filePath: "tracked.txt" }), (error) => {
      assert.equal(error.code, "ERR_GIT_BLOB_SOURCE_MISSING");
      assert.equal(error.operation, "createBlob");
      assert.equal(error.cause.code, "ENOENT");
      return true;
    });
  });

  it("preserves English and localized Git read failures for an existing source", async (t) => {
    const workingDirectory = globalThis.createTempDirectory("git-blob-error");
    fs.writeFileSync(path.join(workingDirectory, "protected.txt"), "worktree data");
    const exec = t.mock.fn();
    const provider = new GitRepositoryOperationProvider({ exec });
    const operations = provider.createRepositoryOperations(
      await repositoryContext(workingDirectory),
    );

    for (const stderr of [
      "fatal: could not open 'protected.txt' for reading: Permission denied",
      "fatal: nie można otworzyć 'protected.txt' do odczytu: Brak dostępu",
    ]) {
      const failure = Object.assign(new Error("Git command failed"), {
        code: "ERR_GIT_COMMAND_FAILED",
        exitCode: 128,
        stderr,
      });
      exec.mock.mockImplementation(() => Promise.reject(failure));
      await assert.rejects(
        operations.createBlob({ filePath: "protected.txt" }),
        (
          (expected) => (error) =>
            isDeepStrictEqual(error, expected)
        )(failure),
      );
      assert.equal(failure.code, "ERR_GIT_COMMAND_FAILED");
    }
  });

  it("does not classify a filesystem access error as a missing source", async (t) => {
    const workingDirectory = globalThis.createTempDirectory("git-blob-access");
    const filePath = path.join(workingDirectory, "protected.txt");
    fs.writeFileSync(filePath, "worktree data");
    const exec = t.mock.fn();
    const provider = new GitRepositoryOperationProvider({ exec });
    const operations = provider.createRepositoryOperations(
      await repositoryContext(workingDirectory),
    );
    const lstat = fs.promises.lstat;
    const cause = Object.assign(new Error("Brak dostępu"), { code: "EACCES" });
    t.mock.method(fs.promises, "lstat", async (target, options) => {
      if (target === filePath) throw cause;
      return lstat(target, options);
    });

    await assert.rejects(operations.createBlob({ filePath: "protected.txt" }), {
      code: "ERR_GIT_BLOB_SOURCE_UNREADABLE",
      cause,
    });
    assert.equal(exec.mock.callCount(), 0);
  });

  it("does not accept a missing source beneath a dangling directory link", async (t) => {
    const workingDirectory = globalThis.createTempDirectory("git-blob-dangling-parent");
    fs.symlinkSync(
      path.join(workingDirectory, "missing-parent"),
      path.join(workingDirectory, "parent-link"),
      process.platform === "win32" ? "junction" : "dir",
    );
    const exec = t.mock.fn();
    const provider = new GitRepositoryOperationProvider({ exec });
    const operations = provider.createRepositoryOperations(
      await repositoryContext(workingDirectory),
    );

    await assert.rejects(operations.createBlob({ filePath: "parent-link/file.txt" }), {
      code: "ERR_GIT_BLOB_SOURCE_UNSUPPORTED",
    });
    assert.equal(exec.mock.callCount(), 0);
  });

  it("rejects a snapshot if its source disappears while Git hashes it", async () => {
    const workingDirectory = globalThis.createTempDirectory("git-blob-race");
    const filePath = path.join(workingDirectory, "vanishing.txt");
    fs.writeFileSync(filePath, "worktree data");
    const provider = new GitRepositoryOperationProvider({
      exec: async () => {
        fs.unlinkSync(filePath);
        return { exitCode: 0, stdout: "abc\n", stderr: "" };
      },
    });
    const operations = provider.createRepositoryOperations(
      await repositoryContext(workingDirectory),
    );

    await assert.rejects(operations.createBlob({ filePath: "vanishing.txt" }), {
      code: "ERR_GIT_BLOB_SOURCE_CHANGED",
    });
  });

  it("checks out only the literal file names requested", async () => {
    const provider = new GitRepositoryOperationProvider();
    const workingDirectory = globalThis.createTempDirectory("git-literal-checkout");
    await provider.initializeRepository(workingDirectory, { initialBranch: "main" });
    const operations = provider.createRepositoryOperations(
      await repositoryContext(workingDirectory),
    );
    const fileNames = ["[ab].txt", "a.txt", "b.txt", "--include"];
    for (const fileName of fileNames) {
      fs.writeFileSync(path.join(workingDirectory, fileName), "staged");
    }
    await operations.stageFiles(["."]);
    for (const fileName of fileNames) {
      fs.writeFileSync(path.join(workingDirectory, fileName), "modified");
    }

    await operations.checkoutFiles(["[ab].txt", "--include"]);

    assert.deepEqual(
      fileNames.map((fileName) => fs.readFileSync(path.join(workingDirectory, fileName), "utf8")),
      ["staged", "modified", "modified", "staged"],
    );
  });

  it("writes merge conflict stages to the index for a tracked file", async () => {
    const provider = new GitRepositoryOperationProvider();
    const workingDirectory = globalThis.createTempDirectory("git-conflict-index");
    await provider.initializeRepository(workingDirectory, { initialBranch: "main" });
    const operations = provider.createRepositoryOperations(
      await repositoryContext(workingDirectory),
    );
    await operations.setConfig("user.name", "Lumine Specs");
    await operations.setConfig("user.email", "specs@lumine.invalid");
    fs.writeFileSync(path.join(workingDirectory, "conflict.txt"), "committed\n");
    await operations.stageFiles(["conflict.txt"]);
    await operations.commit("Initial commit");

    const oursSha = await operations.createBlob({ stdin: "ours\n" });
    const theirsSha = await operations.createBlob({ stdin: "theirs\n" });
    await operations.writeMergeConflictToIndex("conflict.txt", null, oursSha, theirsSha);

    const stageLines = (
      await readGit(provider, ["ls-files", "-s", "--", "conflict.txt"], workingDirectory)
    )
      .trim()
      .split("\n");
    assert.deepEqual(
      stageLines.map((line) => line.split(/\s+/)[2]),
      ["2", "3"],
    );
    assert.ok(stageLines[0].includes(oursSha));
    assert.ok(stageLines[1].includes(theirsSha));
  });

  it("initializes, writes, and commits through the embedded Git distribution", async () => {
    const provider = new GitRepositoryOperationProvider();
    const workingDirectory = globalThis.createTempDirectory("git-real-repository");

    await provider.initializeRepository(workingDirectory, { initialBranch: "main" });
    const operations = provider.createRepositoryOperations(
      await repositoryContext(workingDirectory),
    );
    await operations.setConfig("user.name", "Lumine Specs");
    await operations.setConfig("user.email", "specs@lumine.invalid");
    fs.writeFileSync(path.join(workingDirectory, "README.md"), "# Test\n");
    await operations.stageFiles(["README.md"]);
    await operations.unstageFiles(["README.md"]);
    assert.equal(
      (await readGit(provider, ["diff", "--cached", "--name-only"], workingDirectory)).trim(),
      "",
    );
    await operations.stageFiles(["README.md"]);
    await operations.commit("Initial commit");

    assert.equal(
      (await readGit(provider, ["branch", "--show-current"], workingDirectory)).trim(),
      "main",
    );
    assert.equal(
      (await readGit(provider, ["log", "-1", "--format=%s"], workingDirectory)).trim(),
      "Initial commit",
    );
  });

  it("adds, lists, removes, and prunes worktrees through the embedded Git distribution", async () => {
    const provider = new GitRepositoryOperationProvider();
    const workingDirectory = globalThis.createTempDirectory("git-real-worktrees");
    const worktreePath = path.join(
      globalThis.createTempDirectory("git-real-worktrees-linked"),
      "feature",
    );

    await provider.initializeRepository(workingDirectory, { initialBranch: "main" });
    const operations = provider.createRepositoryOperations(
      await repositoryContext(workingDirectory),
    );
    await operations.setConfig("user.name", "Lumine Specs");
    await operations.setConfig("user.email", "specs@lumine.invalid");
    fs.writeFileSync(path.join(workingDirectory, "README.md"), "# Test\n");
    await operations.stageFiles(["README.md"]);
    await operations.commit("Initial commit");

    await operations.worktreeAdd(worktreePath, { branch: "feature" });
    assert.equal(fs.existsSync(path.join(worktreePath, "README.md")), true);
    assert.equal(
      (await readGit(provider, ["branch", "--show-current"], worktreePath)).trim(),
      "feature",
    );
    const linkedGitDirectory = (await discoverRepositoryDescriptorAsync(worktreePath)).getPath();
    const linkedDescriptor = await discoverRepositoryDescriptorAsync(linkedGitDirectory);
    const linkedRepository = new GitRepository(linkedDescriptor);
    assert.equal(
      linkedDescriptor.getWorkingDirectory(),
      fs.realpathSync.native(worktreePath).replace(/\\/g, "/"),
    );
    assert.equal(linkedDescriptor.getWorktreeGitMarker().kind, "gitfile");
    assert.equal(await linkedRepository.getDescription(), "feature");
    linkedRepository.destroy();

    const listed = await readGit(provider, ["worktree", "list", "--porcelain"], workingDirectory);
    assert.ok(listed.includes("branch refs/heads/feature"));

    // A branch held by another worktree cannot be checked out here — the very
    // failure the branch picker has to route around instead of attempting.
    let checkoutError;
    try {
      await operations.checkout("feature");
    } catch (caughtError) {
      checkoutError = caughtError;
    }
    assert.equal(checkoutError.name, "GitOperationError");

    await operations.worktreeLock(worktreePath, { reason: "spec" });
    assert.ok(
      (await readGit(provider, ["worktree", "list", "--porcelain"], workingDirectory)).includes(
        "locked spec",
      ),
    );
    await operations.worktreeUnlock(worktreePath);

    await operations.worktreeRemove(worktreePath);
    await operations.worktreePrune();
    assert.ok(
      !(await readGit(provider, ["worktree", "list", "--porcelain"], workingDirectory))
        .trim()
        .includes("refs/heads/feature"),
    );
  });

  it("uses a moved --separate-git-dir worktree through its exact descriptor", async () => {
    const provider = new GitRepositoryOperationProvider();
    const rootDirectory = globalThis.createTempDirectory("git-real-separate-dir");
    const originalWorkingDirectory = path.join(rootDirectory, "original worktree");
    const movedWorkingDirectory = path.join(rootDirectory, "moved worktree");
    const gitDirectory = path.join(rootDirectory, "metadata.git");
    fs.mkdirSync(originalWorkingDirectory);

    const initialized = await provider.executeGit(
      ["init", "--initial-branch=main", `--separate-git-dir=${gitDirectory}`, "."],
      originalWorkingDirectory,
    );
    assert.equal(initialized.exitCode, 0);
    fs.renameSync(originalWorkingDirectory, movedWorkingDirectory);
    const descriptor = await discoverRepositoryDescriptorAsync(movedWorkingDirectory);
    const repository = new GitRepository(descriptor);
    const operations = provider.createRepositoryOperations({ repository });

    assert.equal(
      descriptor.getWorkingDirectory(),
      fs.realpathSync.native(movedWorkingDirectory).replace(/\\/g, "/"),
    );
    assert.equal(descriptor.getWorktreeGitMarker().kind, "gitfile");
    await operations.setConfig("user.name", "Lumine Specs");
    await operations.setConfig("user.email", "specs@lumine.invalid");
    fs.writeFileSync(path.join(movedWorkingDirectory, "README.md"), "# Separate\n");
    await operations.stageFiles(["README.md"]);
    await operations.commit("Separate Git directory");

    assert.equal(await repository.getDescription(), "main");
    assert.equal(
      (await repository.getCommits({ limit: 1 })).commits[0].subject,
      "Separate Git directory",
    );
    repository.destroy();
  });

  it("clones a local repository through the embedded Git distribution", async () => {
    const provider = new GitRepositoryOperationProvider();
    const sourcePath = globalThis.createTempDirectory("git-clone-source");
    const destinationPath = path.join(
      globalThis.createTempDirectory("git-clone-parent"),
      "destination",
    );

    await provider.initializeRepository(sourcePath, { initialBranch: "main" });
    const sourceOperations = provider.createRepositoryOperations(
      await repositoryContext(sourcePath),
    );
    await sourceOperations.setConfig("user.name", "Lumine Specs");
    await sourceOperations.setConfig("user.email", "specs@lumine.invalid");
    fs.writeFileSync(path.join(sourcePath, "file.txt"), "content\n");
    await sourceOperations.stageFiles(["file.txt"]);
    await sourceOperations.commit("Clone source");

    await provider.cloneRepository(sourcePath, destinationPath, { noLocal: true });

    assert.equal(fs.readFileSync(path.join(destinationPath, "file.txt"), "utf8").trim(), "content");
    assert.equal(
      (await readGit(provider, ["log", "-1", "--format=%s"], destinationPath)).trim(),
      "Clone source",
    );
  });

  it("returns structured errors for failed Git commands", async () => {
    const provider = new GitRepositoryOperationProvider();
    const workingDirectory = globalThis.createTempDirectory("git-error-repository");
    await provider.initializeRepository(workingDirectory);

    let error;
    try {
      await readGit(provider, ["checkout", "missing-reference"], workingDirectory);
    } catch (caughtError) {
      error = caughtError;
    }

    assert.equal(error.name, "GitOperationError");
    assert.equal(error.code, "ERR_GIT_COMMAND_FAILED");
    assert.equal(error.command, "checkout");
    assert.ok(!(error.exitCode === 0));
    assert.ok(error.stderr.length > 0);
  });

  it("drives the public repository API through git-host", async () => {
    const workingDirectory = globalThis.createTempDirectory("git-public-repository-api");
    const repository = await lumine.repositories.initialize(workingDirectory, {
      initialBranch: "main",
    });

    try {
      assert.equal(repository.getOperations().isAvailable("commit"), true);
      await repository.getOperations().setConfig("user.name", "Lumine Specs");
      await repository.getOperations().setConfig("user.email", "specs@lumine.invalid");
      fs.writeFileSync(path.join(workingDirectory, "public-api.txt"), "public api\n");

      const untrackedSnapshot = await repository.refreshStatusSnapshot();
      assert.equal(repository.getStatusEntry("public-api.txt"), untrackedSnapshot.files[0]);
      assert.equal(repository.getStatusEntry("public-api.txt").untracked, true);

      await repository.getOperations().stageFiles(["public-api.txt"]);
      assert.equal(repository.getStatusEntry("public-api.txt").indexStatus, "A");
      await repository.getOperations().commit("Public API commit");

      assert.equal(repository.getShortHead(), "main");
      assert.equal(repository.isPathModified("public-api.txt"), false);
      assert.deepEqual(repository.getStatusSnapshot().files, []);
    } finally {
      lumine.repositories.forget(repository);
    }
  });
});
