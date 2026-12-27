const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");

const { EMPTY_REFS_SNAPSHOT, parseRefsSnapshot } = require("../../../src/git/snapshots/refs");
const GitRepositoryRefsProvider = require("../../../src/git/providers/refs-provider");
const GitRepositoryOperationProvider = require("../../../src/git/providers/operation-provider");
const GitRepository = require("../../../src/git/git-repository");
const { discoverRepositoryDescriptorAsync } = require("../../../src/git/git-repository-descriptor");

function refRecord({
  ref,
  shortName,
  oid = "1111111111111111111111111111111111111111",
  objectType = "commit",
  peeledOid = "",
  upstreamRef = "",
  upstreamShort = "",
  upstreamTrack = "",
  pushRef = "",
  pushShort = "",
  pushTrack = "",
  headMarker = "",
  symref = "",
  parents = "",
  peeledParents = "",
  authorName = "",
  peeledAuthorName = "",
  committerDate = "",
  peeledCommitterDate = "",
  subject = "",
  peeledSubject = "",
}) {
  return [
    ref,
    shortName,
    oid,
    objectType,
    peeledOid,
    upstreamRef,
    upstreamShort,
    upstreamTrack,
    pushRef,
    pushShort,
    pushTrack,
    headMarker,
    symref,
    parents,
    peeledParents,
    authorName,
    peeledAuthorName,
    committerDate,
    peeledCommitterDate,
    subject,
    peeledSubject,
  ].join("\0");
}

function rawBundle(overrides = {}) {
  return {
    forEachRef: "",
    remotes: "",
    worktrees: "",
    symbolicHead: "refs/heads/main\n",
    headOid: "1111111111111111111111111111111111111111\n",
    ...overrides,
  };
}

async function runFixtureGit(provider, args, workingDirectory, options) {
  const result = await provider.executeGit(args, workingDirectory, options);
  if (result.exitCode !== 0) throw new Error(result.stderr || "Git fixture command failed");
  return result.stdout;
}

describe("repository refs snapshot", () => {
  describe("parseRefsSnapshot", () => {
    it("starts from an immutable uninitialized snapshot", () => {
      assert.equal(EMPTY_REFS_SNAPSHOT.initialized, false);
      assert.equal(EMPTY_REFS_SNAPSHOT.generation, 0);
      assert.equal(Object.isFrozen(EMPTY_REFS_SNAPSHOT), true);
      assert.equal(Object.isFrozen(EMPTY_REFS_SNAPSHOT.branches), true);
    });

    it("parses a named head and freezes the result", () => {
      const snapshot = parseRefsSnapshot(rawBundle(), { generation: 3 });

      assert.equal(snapshot.initialized, true);
      assert.equal(snapshot.generation, 3);
      assert.equal(snapshot.head.name, "main");
      assert.equal(snapshot.head.ref, "refs/heads/main");
      assert.equal(snapshot.head.oid, "1111111111111111111111111111111111111111");
      assert.equal(snapshot.head.detached, false);
      assert.equal(snapshot.head.unborn, false);
      assert.equal(Object.isFrozen(snapshot), true);
      assert.equal(Object.isFrozen(snapshot.head), true);
      assert.equal(Object.isFrozen(snapshot.branches), true);
    });

    it("recognizes detached and unborn heads exactly", () => {
      const detached = parseRefsSnapshot(rawBundle({ symbolicHead: "" }));
      assert.equal(detached.head.detached, true);
      assert.equal(detached.head.name, null);
      assert.equal(detached.head.unborn, false);

      const unborn = parseRefsSnapshot(rawBundle({ headOid: "" }));
      assert.equal(unborn.head.unborn, true);
      assert.equal(unborn.head.oid, null);
      assert.equal(unborn.head.name, "main");
      assert.equal(unborn.head.detached, false);
    });

    it("classifies branches with every upstream tracking state", () => {
      const forEachRef = [
        refRecord({
          ref: "refs/heads/main",
          shortName: "main",
          upstreamRef: "refs/remotes/origin/main",
          upstreamShort: "origin/main",
          upstreamTrack: "",
          headMarker: "*",
        }),
        refRecord({
          ref: "refs/heads/feature",
          shortName: "feature",
          upstreamRef: "refs/remotes/origin/feature",
          upstreamShort: "origin/feature",
          upstreamTrack: "ahead 2, behind 1",
          pushRef: "refs/remotes/fork/feature",
          pushShort: "fork/feature",
          pushTrack: "ahead 3",
        }),
        refRecord({
          ref: "refs/heads/orphaned",
          shortName: "orphaned",
          upstreamRef: "refs/remotes/origin/gone-branch",
          upstreamShort: "origin/gone-branch",
          upstreamTrack: "gone",
        }),
        refRecord({ ref: "refs/heads/local-only", shortName: "local-only" }),
      ].join("\n");

      const { branches } = parseRefsSnapshot(rawBundle({ forEachRef }));

      assert.deepEqual(
        branches.map((branch) => branch.name),
        ["main", "feature", "orphaned", "local-only"],
      );
      assert.equal(branches[0].isHead, true);
      assert.partialDeepStrictEqual(branches[0].upstream, {
        name: "origin/main",
        ahead: 0,
        behind: 0,
        gone: false,
      });
      assert.equal(branches[1].isHead, false);
      assert.partialDeepStrictEqual(branches[1].upstream, { ahead: 2, behind: 1, gone: false });
      assert.equal(branches[2].upstream.gone, true);
      assert.equal(branches[3].upstream, null);

      // Push tracking is parsed independently of upstream.
      assert.equal(branches[0].push, null);
      assert.partialDeepStrictEqual(branches[1].push, {
        ref: "refs/remotes/fork/feature",
        name: "fork/feature",
      });
      assert.equal(branches[1].push.ahead, undefined);
      assert.equal(branches[3].push, null);
    });

    it("derives auxiliary ref names with Git lstrip semantics", () => {
      const forEachRef = refRecord({
        ref: "refs/heads/main",
        shortName: "main",
        headMarker: "*",
      });
      const upstreamRefs = [
        "refs/heads/main",
        "1111111111111111111111111111111111111111",
        "refs/custom",
        "",
      ].join("\0");
      const pushRefs = [
        "refs/heads/main",
        "1111111111111111111111111111111111111111",
        "refs/remotes/origin/main",
      ].join("\0");

      const { branches } = parseRefsSnapshot(rawBundle({ forEachRef, upstreamRefs, pushRefs }));

      assert.equal(branches[0].upstream.name, "");
      assert.equal(branches[0].push.name, "origin/main");

      const staleUpstreamRefs = upstreamRefs.replace(
        "1111111111111111111111111111111111111111",
        "2222222222222222222222222222222222222222",
      );
      const stale = parseRefsSnapshot(
        rawBundle({ forEachRef, upstreamRefs: staleUpstreamRefs, pushRefs }),
      );
      assert.equal(stale.branches[0].upstream, null);
      const stalePushRefs = pushRefs.replace(
        "1111111111111111111111111111111111111111",
        "2222222222222222222222222222222222222222",
      );
      const stalePush = parseRefsSnapshot(
        rawBundle({ forEachRef, upstreamRefs, pushRefs: stalePushRefs }),
      );
      assert.equal(stalePush.branches[0].push, null);
    });

    it("distinguishes annotated tags from lightweight tags", () => {
      const forEachRef = [
        refRecord({
          ref: "refs/tags/v1",
          shortName: "v1",
          oid: "2222222222222222222222222222222222222222",
        }),
        refRecord({
          ref: "refs/tags/lightweight",
          shortName: "lightweight",
          oid: "4444444444444444444444444444444444444444",
        }),
      ].join("\n");
      const tagObjects = [
        [
          "2222222222222222222222222222222222222222",
          "tag",
          "raw:2222222222222222222222222222222222222222",
        ].join("\t"),
        [
          "3333333333333333333333333333333333333333",
          "commit",
          "peeled:2222222222222222222222222222222222222222",
        ].join("\t"),
        [
          "4444444444444444444444444444444444444444",
          "commit",
          "raw:4444444444444444444444444444444444444444",
        ].join("\t"),
        [
          "4444444444444444444444444444444444444444",
          "commit",
          "peeled:4444444444444444444444444444444444444444",
        ].join("\t"),
      ].join("\n");
      const commitMetadata = [
        [
          "3333333333333333333333333333333333333333",
          "1111111111111111111111111111111111111111",
          "Commit Author",
          "1710000000",
          "Release commit",
        ].join("\0"),
        [
          "4444444444444444444444444444444444444444",
          "",
          "Commit Author",
          "1720000000",
          "Lightweight release commit",
        ].join("\0"),
      ].join("\n");

      const { tags } = parseRefsSnapshot(rawBundle({ forEachRef, tagObjects, commitMetadata }));

      assert.equal(tags[0].annotated, true);
      assert.equal(tags[0].targetOid, "3333333333333333333333333333333333333333");
      assert.deepEqual(tags[0].lastCommit, {
        oid: "3333333333333333333333333333333333333333",
        parents: ["1111111111111111111111111111111111111111"],
        authorName: "Commit Author",
        committerDate: new Date(1710000000 * 1000),
        subject: "Release commit",
      });
      assert.equal(tags[1].annotated, false);
      assert.equal(tags[1].targetOid, "4444444444444444444444444444444444444444");
      assert.equal(tags[1].lastCommit.authorName, "Commit Author");
      assert.equal(Object.isFrozen(tags[0].lastCommit), true);
      assert.equal(Object.isFrozen(tags[0].lastCommit.parents), true);
    });

    it("classifies remote branches and the origin/HEAD symref", () => {
      const forEachRef = [
        refRecord({
          ref: "refs/remotes/origin/HEAD",
          shortName: "origin/HEAD",
          symref: "refs/remotes/origin/main",
        }),
        refRecord({ ref: "refs/remotes/origin/main", shortName: "origin/main" }),
        refRecord({ ref: "refs/remotes/fork/topic", shortName: "fork/topic" }),
      ].join("\n");

      const { remoteBranches } = parseRefsSnapshot(rawBundle({ forEachRef }));

      assert.equal(remoteBranches[0].symrefTarget, "refs/remotes/origin/main");
      assert.equal(remoteBranches[0].remoteName, "origin");
      assert.equal(remoteBranches[1].symrefTarget, null);
      assert.equal(remoteBranches[2].remoteName, "fork");
    });

    it("merges fetch and push URLs per remote", () => {
      const remotes = [
        "origin\thttps://example.com/fetch.git (fetch)",
        "origin\thttps://example.com/push.git (push)",
        "upstream\tgit@example.com:c.git (fetch)",
        "upstream\tgit@example.com:c.git (push)",
        "",
      ].join("\n");

      const snapshot = parseRefsSnapshot(rawBundle({ remotes }));

      assert.deepEqual(snapshot.remotes, [
        {
          name: "origin",
          fetchUrl: "https://example.com/fetch.git",
          pushUrl: "https://example.com/push.git",
        },
        { name: "upstream", fetchUrl: "git@example.com:c.git", pushUrl: "git@example.com:c.git" },
      ]);
    });

    it("parses worktrees including bare, detached, and locked entries", () => {
      const worktrees = [
        "worktree /repos/main",
        "HEAD 1111111111111111111111111111111111111111",
        "branch refs/heads/main",
        "",
        "worktree /repos/hotfix",
        "HEAD 2222222222222222222222222222222222222222",
        "detached",
        "locked being repaired",
        "",
        "worktree /repos/bare",
        "bare",
        "",
        "",
      ].join("\0");

      const snapshot = parseRefsSnapshot(rawBundle({ worktrees }));

      assert.equal(snapshot.worktrees.length, 3);
      assert.partialDeepStrictEqual(snapshot.worktrees[0], {
        path: "/repos/main",
        branch: "refs/heads/main",
      });
      assert.partialDeepStrictEqual(snapshot.worktrees[1], {
        detached: true,
        locked: true,
        lockedReason: "being repaired",
      });
      assert.equal(snapshot.worktrees[2].bare, true);
    });

    it("rejects malformed for-each-ref records", () => {
      assert.throws(() => parseRefsSnapshot(rawBundle({ forEachRef: "refs/heads/main\0main" })));
    });
  });

  describe("GitRepositoryRefsProvider", () => {
    it("keeps branch routing atoms out of the all-ref metadata scan", async () => {
      const calls = [];
      const refsProvider = new GitRepositoryRefsProvider({
        execute: async (args) => {
          calls.push(args);
          return { exitCode: 0, stdout: "", stderr: "" };
        },
      });

      await refsProvider.getRefs("repository");

      const forEachRefArgs = calls.find((args) => args.includes("for-each-ref"));
      const format = forEachRefArgs.find((argument) => argument.startsWith("--format="));
      assert.ok(format.includes("%(refname)"));
      assert.ok(!format.includes("%(upstream)"));
      assert.ok(!format.includes("%(push)"));
      assert.ok(!format.includes(":short)"));
      const refCalls = calls.filter((args) => args.includes("for-each-ref"));
      assert.equal(refCalls.length, 1);
      assert.ok(!format.includes("%(objecttype)"));
      assert.ok(!format.includes("%(parent)"));
    });

    it("batches commit metadata and tag peeling by unique object id", async () => {
      const oid = "1111111111111111111111111111111111111111";
      const baseOutput = [
        refRecord({ ref: "refs/heads/main", oid }),
        refRecord({ ref: "refs/tags/v1", oid }),
      ].join("\n");
      const calls = [];
      const refsProvider = new GitRepositoryRefsProvider({
        execute: async (args, _workingDirectory, options) => {
          calls.push({ args, stdin: options.stdin });
          const format = args.find((argument) => argument.startsWith("--format=")) || "";
          const isBaseScan =
            args.includes("for-each-ref") &&
            format.includes("%(HEAD)") &&
            args.includes("refs/remotes");
          return { exitCode: 0, stdout: isBaseScan ? baseOutput : "", stderr: "" };
        },
      });

      await refsProvider.getRefs("repository");

      const logCall = calls.find(({ args }) => args.includes("log"));
      assert.equal(logCall.stdin, `${oid}\n`);
      assert.ok(logCall.args.includes("--ignore-missing"));
      assert.ok(logCall.args.includes("--no-show-signature"));
      assert.ok(logCall.args.includes("--no-decorate"));
      assert.ok(logCall.args.includes("--no-use-mailmap"));
      assert.ok(logCall.args.includes("--encoding=UTF-8"));
      const catFileCall = calls.find(({ args }) => args.includes("cat-file"));
      assert.equal(catFileCall.stdin, `${oid} raw:${oid}\n${oid}^{} peeled:${oid}\n`);
    });

    it("queries configured upstreams and possible push targets separately", async () => {
      const calls = [];
      const refsProvider = new GitRepositoryRefsProvider({
        execute: async (args, _workingDirectory, options) => {
          calls.push({ args, stdin: options.stdin });
          const command = args.find((argument) =>
            ["config", "remote", "for-each-ref"].includes(argument),
          );
          if (command === "config") {
            return {
              exitCode: 0,
              stdout:
                "branch.topic.with.dots.remote\0branch.topic.with.dots.merge\0" +
                "remote.origin.url\0",
              stderr: "",
            };
          }
          if (command === "remote") {
            return {
              exitCode: 0,
              stdout: "origin\thttps://example.test/repo.git (push)\n",
              stderr: "",
            };
          }
          return { exitCode: 0, stdout: "", stderr: "" };
        },
      });

      await refsProvider.getRefs("repository");

      const refCalls = calls.filter(({ args }) => args.includes("for-each-ref"));
      assert.equal(refCalls.length, 3);
      const upstreamCall = refCalls.find(({ args }) =>
        args.some(
          (argument) =>
            argument.startsWith("--format=") && argument.includes("%(upstream:track,nobracket)"),
        ),
      );
      assert.equal(upstreamCall.stdin, undefined);
      assert.ok(upstreamCall.args.includes("refs/heads/topic.with.dots"));
      assert.ok(!upstreamCall.args.includes("--stdin"));
      assert.ok(upstreamCall.args.join(" ").includes("%(upstream:track,nobracket)"));
      const pushCall = refCalls.find(({ args }) =>
        args.some((argument) => argument.startsWith("--format=") && argument.includes("%(push)")),
      );
      assert.ok(pushCall.args.join(" ").includes("%(push)"));
      assert.ok(!pushCall.args.join(" ").includes("%(push:track"));
    });

    it("skips all-branch push resolution when push.default is nothing", async () => {
      const calls = [];
      const refsProvider = new GitRepositoryRefsProvider({
        execute: async (args) => {
          calls.push(args);
          if (args.includes("config")) {
            return {
              exitCode: 0,
              stdout: "push.default\nnothing\0remote.origin.url\nhttps://example.test/repo.git\0",
              stderr: "",
            };
          }
          if (args.includes("remote")) {
            return {
              exitCode: 0,
              stdout: "origin\thttps://example.test/repo.git (push)\n",
              stderr: "",
            };
          }
          return { exitCode: 0, stdout: "", stderr: "" };
        },
      });

      await refsProvider.getRefs("repository");

      assert.equal(
        calls.some(
          (args) =>
            args.includes("for-each-ref") &&
            args.some(
              (argument) => argument.startsWith("--format=") && argument.includes("%(push)"),
            ),
        ),
        false,
      );
    });

    it("falls back to one heads scan before configured upstream arguments grow too large", async () => {
      const branchNames = Array.from(
        { length: 400 },
        (_, index) => `branch-${index}-${"x".repeat(32)}`,
      );
      const configuration = branchNames
        .flatMap((branch) => [`branch.${branch}.remote`, `branch.${branch}.merge`])
        .join("\0");
      const calls = [];
      const refsProvider = new GitRepositoryRefsProvider({
        execute: async (args) => {
          calls.push(args);
          return {
            exitCode: 0,
            stdout: args.includes("config") ? `${configuration}\0` : "",
            stderr: "",
          };
        },
      });

      await refsProvider.getRefs("repository");

      const upstreamCall = calls.find(
        (args) =>
          args.includes("for-each-ref") &&
          args.some(
            (argument) =>
              argument.startsWith("--format=") && argument.includes("%(upstream:track,nobracket)"),
          ),
      );
      assert.deepEqual(
        upstreamCall.filter((argument) => argument === "refs/heads"),
        ["refs/heads"],
      );
      assert.ok(!upstreamCall.includes(`refs/heads/${branchNames[0]}`));
    });

    it("reads refs, remotes, worktrees, and head state from a real repository", async () => {
      const operationProvider = new GitRepositoryOperationProvider();
      const workingDirectory = globalThis.createTempDirectory("refs-provider-repo");
      const worktreePath = path.join(
        globalThis.createTempDirectory("refs-provider-worktrees"),
        "feature",
      );

      await operationProvider.initializeRepository(workingDirectory, { initialBranch: "main" });
      const repository = new GitRepository(
        await discoverRepositoryDescriptorAsync(workingDirectory),
      );
      const operations = operationProvider.createRepositoryOperations({
        repository,
        gitDirectory: repository.getPath(),
        workingDirectory,
      });
      await operations.setConfig("user.name", "Lumine Specs");
      await operations.setConfig("user.email", "specs@lumine.invalid");
      fs.writeFileSync(path.join(workingDirectory, "file.txt"), "content\n");
      await operations.stageFiles(["file.txt"]);
      await operations.commit("Initial café");
      await operations.setConfig("i18n.logOutputEncoding", "ISO-8859-1");
      await operations.setConfig("log.showSignature", "true");
      const blobOid = (
        await runFixtureGit(operationProvider, ["rev-parse", "HEAD:file.txt"], workingDirectory)
      ).trim();
      await runFixtureGit(operationProvider, ["branch", "feature"], workingDirectory);
      await runFixtureGit(
        operationProvider,
        ["tag", "-a", "v1", "-m", "release"],
        workingDirectory,
      );
      await runFixtureGit(
        operationProvider,
        ["tag", "-a", "blob-v1", blobOid, "-m", "blob release"],
        workingDirectory,
      );
      await runFixtureGit(operationProvider, ["tag", "lightweight"], workingDirectory);
      await runFixtureGit(operationProvider, ["tag", "feature"], workingDirectory);
      await operations.addRemote("origin", "https://example.com/repo.git");
      await runFixtureGit(
        operationProvider,
        ["update-ref", "refs/remotes/origin/main", "HEAD"],
        workingDirectory,
      );
      await operations.setConfig("branch.main.remote", "origin");
      await operations.setConfig("branch.main.merge", "refs/heads/main");
      await operations.setConfig("branch.feature.remote", ".");
      await operations.setConfig("branch.feature.merge", "refs/heads/main");
      await operations.setConfig("branch.feature.pushRemote", "origin");
      await operations.setConfig("push.default", "current");
      await runFixtureGit(
        operationProvider,
        ["worktree", "add", worktreePath, "feature"],
        workingDirectory,
      );

      const refsProvider = new GitRepositoryRefsProvider();
      const snapshot = parseRefsSnapshot(await refsProvider.getRefs(workingDirectory));

      assert.equal(snapshot.head.name, "main");
      assert.equal(snapshot.head.detached, false);
      assert.equal(snapshot.head.unborn, false);
      assert.match(snapshot.head.oid, /^[0-9a-f]{40}$/);

      const branchNames = snapshot.branches.map((branch) => branch.name).sort();
      assert.deepEqual(branchNames, ["feature", "main"]);
      const mainBranch = snapshot.branches.find((branch) => branch.ref === "refs/heads/main");
      const featureBranch = snapshot.branches.find((branch) => branch.ref === "refs/heads/feature");
      assert.equal(mainBranch.isHead, true);
      assert.partialDeepStrictEqual(mainBranch.upstream, {
        ref: "refs/remotes/origin/main",
        name: "origin/main",
        ahead: 0,
        behind: 0,
        gone: false,
      });
      assert.partialDeepStrictEqual(mainBranch.push, {
        ref: "refs/remotes/origin/main",
        name: "origin/main",
      });
      assert.partialDeepStrictEqual(featureBranch.upstream, {
        ref: "refs/heads/main",
        name: "main",
        ahead: 0,
        behind: 0,
        gone: false,
      });
      assert.partialDeepStrictEqual(featureBranch.push, {
        ref: "refs/remotes/origin/feature",
        name: "origin/feature",
      });
      assert.equal(featureBranch.push.gone, undefined);

      // The full ref is the stable identity. A branch and tag with the same
      // display name remain distinct without Git's quadratic ambiguity scan.
      const featureTag = snapshot.tags.find((tag) => tag.ref === "refs/tags/feature");
      assert.equal(featureBranch.name, "feature");
      assert.equal(featureTag.name, "feature");
      assert.notEqual(featureBranch.ref, featureTag.ref);

      const annotated = snapshot.tags.find((tag) => tag.name === "v1");
      assert.equal(annotated.annotated, true);
      assert.equal(annotated.targetOid, snapshot.head.oid);
      assert.notEqual(annotated.oid, annotated.targetOid);
      assert.equal(annotated.lastCommit.oid, snapshot.head.oid);
      assert.equal(annotated.lastCommit.authorName, "Lumine Specs");
      assert.equal(annotated.lastCommit.subject, "Initial café");
      assert.equal(annotated.lastCommit.committerDate instanceof Date, true);
      const lightweight = snapshot.tags.find((tag) => tag.name === "lightweight");
      assert.equal(lightweight.annotated, false);
      assert.equal(lightweight.targetOid, snapshot.head.oid);
      assert.equal(lightweight.lastCommit.oid, snapshot.head.oid);
      const blobTag = snapshot.tags.find((tag) => tag.name === "blob-v1");
      assert.equal(blobTag.annotated, true);
      assert.equal(blobTag.targetOid, blobOid);
      assert.equal(blobTag.lastCommit, null);

      assert.equal(mainBranch.lastCommit.subject, "Initial café");

      assert.deepEqual(snapshot.remotes, [
        {
          name: "origin",
          fetchUrl: "https://example.com/repo.git",
          pushUrl: "https://example.com/repo.git",
        },
      ]);

      assert.equal(snapshot.worktrees.length, 2);
      const featureWorktree = snapshot.worktrees.find(
        (worktree) => worktree.branch === "refs/heads/feature",
      );
      assert.notEqual(featureWorktree, undefined);

      // A user-supplied branch pattern is an operand even when it resembles a
      // command-line option.
      assert.deepEqual(
        await refsProvider.getBranchesContaining(workingDirectory, snapshot.head.oid, {
          pattern: "--format=oops",
        }),
        [],
      );

      // A detached checkout is reported as detached, not as a branch head.
      await runFixtureGit(operationProvider, ["checkout", "--detach"], workingDirectory);
      const detachedSnapshot = parseRefsSnapshot(await refsProvider.getRefs(workingDirectory));
      assert.equal(detachedSnapshot.head.detached, true);
      assert.equal(detachedSnapshot.head.name, null);
      assert.equal(detachedSnapshot.head.oid, snapshot.head.oid);
      repository.destroy();
    });

    it("reports an unborn branch in a freshly initialized repository", async () => {
      const operationProvider = new GitRepositoryOperationProvider();
      const workingDirectory = globalThis.createTempDirectory("refs-provider-unborn");
      await operationProvider.initializeRepository(workingDirectory, { initialBranch: "main" });

      const refsProvider = new GitRepositoryRefsProvider();
      const snapshot = parseRefsSnapshot(await refsProvider.getRefs(workingDirectory));

      assert.equal(snapshot.head.unborn, true);
      assert.equal(snapshot.head.oid, null);
      assert.equal(snapshot.head.name, "main");
      assert.deepEqual(snapshot.branches, []);
    });
  });
});
