const { describe, it, beforeEach, afterEach } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");

const { parseDiffFileStatuses, parseDiffPatch } = require("../../../src/git/diff/repository-diff");
const GitRepositoryDiffProvider = require("../../../src/git/providers/diff-provider");
const SystemGitService = require("../../../src/git/host/system-git-service");
const GitRepositoryOperationProvider = require("../../../src/git/providers/operation-provider");
const CoreGitRepository = require("../../../src/git/git-repository");
const { discoverRepositoryDescriptorAsync } = require("../../../src/git/git-repository-descriptor");

async function createGitRepository(filePath, options) {
  return new CoreGitRepository(await discoverRepositoryDescriptorAsync(filePath), options);
}

const COLOR_CONFIG_ARGUMENT_COUNT = 8;
const NULL_DEVICE = process.platform === "win32" ? "NUL" : "/dev/null";

async function runFixtureGit(provider, args, workingDirectory, options) {
  const result = await provider.executeGit(args, workingDirectory, options);
  if (result.exitCode !== 0) throw new Error(result.stderr || "Git fixture command failed");
  return result.stdout;
}

describe("repository diff", () => {
  it("compares standalone text across the streaming threshold and supports cancellation", async () => {
    const shared = "unchanged\n".repeat(30000);
    const before = "old\n" + shared + "end\n";
    const after = "new\n" + shared + "more\nend\n";
    assert.deepEqual(
      await lumine.repositories.compareText(before, after, { algorithm: "patience" }),
      [
        { oldStart: 1, oldLines: 1, newStart: 1, newLines: 1 },
        { oldStart: 30002, oldLines: 0, newStart: 30002, newLines: 1 },
      ],
    );
    const controller = new AbortController();
    controller.abort();
    await assert.rejects(
      lumine.repositories.compareText(before, after, { signal: controller.signal }),
    );
  });

  it("rejects oversized or invalid standalone requests before dispatch", async (t) => {
    const repository = { repositoryHostRequest: t.mock.fn() };
    await assert.rejects(
      lumine.repositories.compareText("x".repeat(32 * 1024 * 1024 + 1), "", { repository }),
      { code: "ERR_GIT_LINE_DIFF_TOO_LARGE" },
    );
    await assert.rejects(
      lumine.repositories.compareText("a", "a", { repository, algorithm: "unknown" }),
      TypeError,
    );
    await assert.rejects(
      lumine.repositories.compareText("a", "b", { repository, timeoutMs: -1 }),
      RangeError,
    );
    assert.equal(repository.repositoryHostRequest.mock.callCount(), 0);
  });

  it("only sends anonymous line identities to Git for unsaved text", async (t) => {
    const service = new SystemGitService({});
    const compare = t.mock.method(service.diffProvider, "getBufferHunks", async () => []);
    try {
      await service.compareText(
        null,
        "old draft\n  common\n\nold draft\n",
        "new draft\n  common\n\nnew draft\n",
        { algorithm: "histogram" },
      );
      assert.deepEqual(compare.mock.calls.at(-1).arguments.slice(0, 4), [
        null,
        "0\n  1\n\n0\n",
        "2\n  1\n\n2\n",
        "histogram",
      ]);
    } finally {
      service.dispose();
    }
  });

  it("reuses multi-hunk Git results across typing without mixing algorithms or baselines", async (t) => {
    const descriptor = { gitDirectory: "/repo/.git", workingDirectory: "/repo" };
    const service = new SystemGitService({
      assertRepositoryDescriptorAvailable: async () => descriptor,
    });
    const rows = Array.from({ length: 40000 }, (_, i) => `const row_${i} = compute(value, 200);\n`);
    const baseline = Buffer.from(rows.join(""));
    rows[2] = "first replacement\n";
    const compare = (text, source = baseline, algorithm = "patience") => {
      rows[37000] = text + "\n";
      return service.lineDiff(source, rows.join(""), { descriptor, algorithm });
    };
    const expected = [3, 37001].map((line) => ({
      oldStart: line,
      oldLines: 1,
      newStart: line,
      newLines: 1,
    }));
    const git = t.mock.method(service.diffProvider, "getBufferHunks", async () => expected);
    try {
      for (let i = 0; i < 6; i++)
        assert.deepEqual(await compare("second replacement" + i), expected);
      assert.equal(git.mock.callCount(), 1);
      await compare("second replacement6", baseline, "myers");
      assert.equal(git.mock.callCount(), 2);
      await compare("second replacement7", Buffer.from(baseline), "myers");
      assert.equal(git.mock.callCount(), 3);
      service.invalidateDiffs(descriptor.gitDirectory);
      await compare("second replacement8", baseline, "myers");
      assert.equal(git.mock.callCount(), 4);
      assert.deepEqual(await compare("const row_37000 = compute(value, 200);", baseline, "myers"), [
        expected[0],
      ]);
    } finally {
      service.dispose();
    }
  });

  it("uses patience as the auto fallback and respects explicit algorithm choices", async (t) => {
    const service = new SystemGitService({});
    const config = t.mock.method(service, "readConfig", async () => ({ "diff.algorithm": null }));
    try {
      const repo = { gitDirectory: "repo" };
      assert.equal(await service.resolveDiffAlgorithm(repo, "auto"), "patience");
      assert.equal(await service.resolveDiffAlgorithm(repo, "auto"), "patience");
      assert.equal(await service.resolveDiffAlgorithm(repo, "default"), "default");
      assert.equal(await service.resolveDiffAlgorithm(repo, "minimal"), "minimal");
      assert.equal(config.mock.callCount(), 1);
      config.mock.mockImplementation(async () => ({ "diff.algorithm": "myers" }));
      assert.equal(
        await service.resolveDiffAlgorithm({ gitDirectory: "other" }, "auto"),
        "default",
      );
    } finally {
      service.dispose();
    }
  });

  it("ignores stat-only changes while keeping literal paths, binary changes and renames", () => {
    const output = [
      ":100644 100644 1111111 0000000 M",
      "unchanged",
      ":100644 100755 2222222 0000000 M",
      "script",
      ":100644 100644 3333333 0000000 M",
      "binary\tfile",
      ":100644 100644 4444444 4444444 R100",
      "old\npath",
      "new\npath",
      "0\t0\tscript",
      "-\t-\tbinary\tfile",
      "0\t0\t",
      "old\npath",
      "new\npath",
      "",
    ].join("\0");

    assert.deepEqual(parseDiffFileStatuses(output), [
      { path: "script", originalPath: null, status: "modified", similarity: null },
      { path: "binary\tfile", originalPath: null, status: "modified", similarity: null },
      { path: "new\npath", originalPath: "old\npath", status: "renamed", similarity: 100 },
    ]);
  });

  describe("parseDiffPatch", () => {
    it("parses a modified file with hunk headings and classified lines", () => {
      const patch = [
        "diff --git a/src/app.js b/src/app.js",
        "index 1111111..2222222 100644",
        "--- a/src/app.js",
        "+++ b/src/app.js",
        "@@ -10,7 +10,8 @@ function main() {",
        " context line",
        "-removed line",
        "+added line",
        "+another added",
        " more context",
        "",
      ].join("\n");

      const { files } = parseDiffPatch(patch);

      assert.equal(files.length, 1);
      const file = files[0];
      assert.equal(file.oldPath, "src/app.js");
      assert.equal(file.newPath, "src/app.js");
      assert.equal(file.status, "modified");
      assert.equal(file.oldMode, "100644");
      assert.equal(file.binary, false);
      assert.equal(file.hunks.length, 1);
      const hunk = file.hunks[0];
      assert.equal(hunk.oldStart, 10);
      assert.equal(hunk.oldLines, 7);
      assert.equal(hunk.newStart, 10);
      assert.equal(hunk.newLines, 8);
      assert.equal(hunk.heading, "function main() {");
      assert.deepEqual(
        hunk.lines.map((line) => line.kind),
        ["context", "deleted", "added", "added", "context"],
      );
      assert.equal(hunk.lines[1].text, "removed line");
      assert.equal(Object.isFrozen(file), true);
      assert.equal(Object.isFrozen(hunk.lines), true);
    });

    it("parses added and deleted files with null path sides", () => {
      const patch = [
        "diff --git a/new.txt b/new.txt",
        "new file mode 100644",
        "index 0000000..e69de29",
        "--- /dev/null",
        "+++ b/new.txt",
        "@@ -0,0 +1 @@",
        "+hello",
        "diff --git a/gone.txt b/gone.txt",
        "deleted file mode 100644",
        "index e69de29..0000000",
        "--- a/gone.txt",
        "+++ /dev/null",
        "@@ -1 +0,0 @@",
        "-goodbye",
        "",
      ].join("\n");

      const { files } = parseDiffPatch(patch);

      assert.equal(files[0].status, "added");
      assert.equal(files[0].oldPath, null);
      assert.equal(files[0].newPath, "new.txt");
      assert.equal(files[0].newMode, "100644");
      assert.equal(files[1].status, "deleted");
      assert.equal(files[1].oldPath, "gone.txt");
      assert.equal(files[1].newPath, null);
    });

    it("retains diff-header paths for empty files without marker headers", () => {
      const patch = [
        "diff --git a/empty name.txt b/empty name.txt",
        "deleted file mode 100644",
        "index e69de29..0000000",
        "",
      ].join("\n");

      const { files } = parseDiffPatch(patch);
      assert.equal(files.length, 1);
      assert.equal(files[0].oldPath, "empty name.txt");
      assert.equal(files[0].newPath, null);
      assert.equal(files[0].status, "deleted");
      assert.equal(files[0].oldMode, "100644");
    });

    it("does not confuse delimiter-looking text inside ordinary paths", () => {
      const patch = [
        "diff --git a/x b/foo.bin b/x b/foo.bin",
        "index 1111111..2222222 100644",
        "Binary files a/x b/foo.bin and b/x b/foo.bin differ",
        "",
      ].join("\n");

      const { files } = parseDiffPatch(patch);
      assert.equal(files[0].oldPath, "x b/foo.bin");
      assert.equal(files[0].newPath, "x b/foo.bin");
      assert.equal(files[0].binary, true);
    });

    it("parses renames and copies including paths with spaces", () => {
      const patch = [
        "diff --git a/old name.txt b/new name.txt",
        "similarity index 95%",
        "rename from old name.txt",
        "rename to new name.txt",
        "index 1111111..2222222 100644",
        "--- a/old name.txt\t",
        "+++ b/new name.txt\t",
        "@@ -1 +1 @@",
        "-before",
        "+after",
        "diff --git a/base.txt b/copy.txt",
        "similarity index 100%",
        "copy from base.txt",
        "copy to copy.txt",
        "",
      ].join("\n");

      const { files } = parseDiffPatch(patch);

      assert.equal(files[0].status, "renamed");
      assert.equal(files[0].similarity, 95);
      assert.equal(files[0].oldPath, "old name.txt");
      assert.equal(files[0].newPath, "new name.txt");
      assert.equal(files[1].status, "copied");
      assert.equal(files[1].similarity, 100);
      assert.deepEqual(files[1].hunks, []);
    });

    it("unquotes C-quoted paths", () => {
      const patch = [
        'diff --git "a/caf\\303\\251.txt" "b/caf\\303\\251.txt"',
        "similarity index 100%",
        'rename from "caf\\303\\251 \\"old\\".txt"',
        'rename to "caf\\303\\251.txt"',
        "",
      ].join("\n");

      const { files } = parseDiffPatch(patch);

      assert.equal(files[0].oldPath, 'café "old".txt');
      assert.equal(files[0].newPath, "café.txt");
    });

    it("flags binary files and mode-only changes", () => {
      const patch = [
        "diff --git a/img.png b/img.png",
        "index 1111111..2222222 100644",
        "Binary files a/img.png and b/img.png differ",
        "diff --git a/script.sh b/script.sh",
        "old mode 100644",
        "new mode 100755",
        "diff --git a/link b/link",
        "old mode 100644",
        "new mode 120000",
        "index 1111111..2222222",
        "--- a/link",
        "+++ b/link",
        "@@ -1 +1 @@",
        "-content",
        "+target",
        "",
      ].join("\n");

      const { files } = parseDiffPatch(patch);

      assert.equal(files[0].binary, true);
      assert.deepEqual(files[0].hunks, []);
      assert.equal(files[1].status, "modified");
      assert.equal(files[1].oldMode, "100644");
      assert.equal(files[1].newMode, "100755");
      assert.equal(files[2].status, "typechange");
    });

    it("records missing trailing newlines on both sides", () => {
      const patch = [
        "diff --git a/end.txt b/end.txt",
        "index 1111111..2222222 100644",
        "--- a/end.txt",
        "+++ b/end.txt",
        "@@ -1 +1 @@",
        "-old",
        "\\ No newline at end of file",
        "+new",
        "\\ No newline at end of file",
        "",
      ].join("\n");

      const { files } = parseDiffPatch(patch);

      assert.deepEqual(
        files[0].hunks[0].lines.map((line) => line.kind),
        ["deleted", "nonewline", "added", "nonewline"],
      );
    });
  });

  describe("GitRepositoryDiffProvider", () => {
    let calls, provider;

    beforeEach(() => {
      calls = [];
      provider = new GitRepositoryDiffProvider({
        execute: async (args, workingDirectory, options) => {
          calls.push({ args: args.slice(COLOR_CONFIG_ARGUMENT_COUNT), workingDirectory, options });
          return {
            exitCode: options.__exitCode ?? 0,
            stdout: args.includes("hash-object")
              ? "4b825dc642cb6eb9a060e54bf8d69288fbee4904\n"
              : "",
            stderr: "",
          };
        },
      });
    });

    it("maps endpoint pairs onto git diff invocations", async () => {
      await provider.getDiffOutput("/repo", { from: { type: "index" }, to: { type: "worktree" } });
      await provider.getDiffOutput("/repo", {
        from: { type: "commit", revision: "HEAD" },
        to: { type: "index" },
        context: 1,
      });
      await provider.getDiffOutput("/repo", {
        from: { type: "commit", revision: "abc" },
        to: { type: "commit", revision: "def" },
        paths: ["src"],
        ignoreWhitespace: true,
      });
      await provider.getDiffOutput("/repo", {
        from: { type: "empty" },
        to: { type: "file", path: "untracked.txt" },
      });
      await provider.getDiffOutput("/repo", {
        from: { type: "empty" },
        to: { type: "index" },
      });

      assert.deepEqual(calls[0].args.slice(2), [
        "-c",
        "diff.autoRefreshIndex=false",
        "diff",
        "--patch",
        "--no-ext-diff",
        "--no-textconv",
        "--no-color",
        "--find-renames",
        "--find-copies",
        "--src-prefix=a/",
        "--dst-prefix=b/",
        "--unified=3",
      ]);
      assert.ok(calls[1].args.includes("--cached"));
      assert.ok(calls[1].args.includes("HEAD"));
      assert.ok(calls[1].args.includes("--unified=1"));
      assert.deepEqual(calls[2].args.slice(-4), ["abc", "def", "--", "src"]);
      assert.ok(calls[2].args.includes("--ignore-all-space"));
      assert.deepEqual(calls[3].args.slice(-4), ["--no-index", "--", NULL_DEVICE, "untracked.txt"]);
      assert.ok(calls[4].args.includes("rev-parse"));
      assert.ok(calls[5].args.includes("hash-object"));
      assert.ok(calls[6].args.includes("--cached"));
      assert.ok(calls[6].args.includes("4b825dc642cb6eb9a060e54bf8d69288fbee4904"));
      assert.equal(
        calls[5].options.env.GIT_OBJECT_DIRECTORY,
        calls[6].options.env.GIT_OBJECT_DIRECTORY,
      );
      assert.equal(fs.existsSync(calls[5].options.env.GIT_OBJECT_DIRECTORY), false);
    });

    it("keeps live text on stdin and cleans up the baseline even when Git fails", async (t) => {
      let baseline;
      const run = t.mock.fn(async (args, _cwd, options) => {
        baseline = args.at(-2);
        assert.equal(args.at(-1), "-");
        assert.ok(args.includes("--diff-algorithm=histogram"));
        assert.equal(fs.readFileSync(baseline, "utf8"), "original\n");
        assert.equal(options.stdin, "live\ntext\n");
        throw new Error("comparison failed");
      });
      const comparison = new GitRepositoryDiffProvider({ runner: { run } });
      await assert.rejects(
        comparison.getBufferHunks("/repo", "original\n", "live\ntext\n", "histogram", {}),
        { message: "comparison failed" },
      );
      assert.equal(run.mock.callCount(), 1);
      assert.equal(fs.existsSync(path.dirname(baseline)), false);
    });

    it("passes only supported algorithm overrides to Git", async () => {
      const endpoints = { from: { type: "index" }, to: { type: "worktree" } };
      for (const algorithm of ["myers", "minimal", "patience", "histogram"]) {
        await provider.getDiffOutput("/repo", { ...endpoints, algorithm });
        assert.ok(calls.at(-1).args.includes(`--diff-algorithm=${algorithm}`));
      }
      await assert.rejects(
        provider.getDiffOutput("/repo", { ...endpoints, algorithm: "invalid" }),
        TypeError,
      );
      assert.equal(calls.length, 4);
    });

    it("disables rename detection when detectRenames is false", async () => {
      await provider.getDiffOutput("/repo", {
        from: { type: "index" },
        to: { type: "worktree" },
        detectRenames: false,
      });
      assert.ok(calls[0].args.includes("--no-renames"));
      assert.ok(!calls[0].args.includes("--find-renames"));
      assert.ok(!calls[0].args.includes("--find-copies"));
    });

    it("passes a diff filter through when requested", async () => {
      await provider.getDiffOutput("/repo", {
        from: { type: "index" },
        to: { type: "worktree" },
        diffFilter: "u",
      });
      assert.ok(calls[0].args.includes("--diff-filter=u"));
    });

    it("supports reverse and identical endpoints and rejects invalid pairs", async () => {
      await provider.getDiffOutput("/repo", {
        from: { type: "worktree" },
        to: { type: "index" },
      });
      assert.ok(calls[0].args.includes("--reverse"));
      assert.equal(
        await provider.getDiffOutput("/repo", {
          from: { type: "empty" },
          to: { type: "empty" },
        }),
        "",
      );
      await expectAsyncTypeError(() =>
        provider.getDiffOutput("/repo", {
          from: { type: "file", path: "file.txt" },
          to: { type: "index" },
        }),
      );
      await expectAsyncTypeError(() =>
        provider.getDiffOutput("/repo", { from: { type: "commit" }, to: { type: "worktree" } }),
      );
      assert.equal(calls.length, 1);

      async function expectAsyncTypeError(operation) {
        let error = null;
        try {
          await operation();
        } catch (caughtError) {
          error = caughtError;
        }
        assert.equal(error instanceof TypeError, true);
      }
    });

    it("keeps empty-tree reads out of the repository object database", async () => {
      const operationProvider = new GitRepositoryOperationProvider();
      const workingDirectory = globalThis.createTempDirectory("empty-tree-read-only-diff");
      await operationProvider.initializeRepository(workingDirectory, { initialBranch: "main" });
      fs.writeFileSync(path.join(workingDirectory, "staged.txt"), "staged\n");
      const repository = await createGitRepository(workingDirectory);
      const operations = operationProvider.createRepositoryOperations({
        repository,
        gitDirectory: repository.getPath(),
        workingDirectory,
      });
      await operations.stageFiles(["staged.txt"]);
      const emptyOid = (
        await runFixtureGit(
          operationProvider,
          ["hash-object", "-t", "tree", "--stdin"],
          workingDirectory,
          {
            stdin: "",
          },
        )
      ).trim();
      const repositoryObject = path.join(
        workingDirectory,
        ".git",
        "objects",
        emptyOid.slice(0, 2),
        emptyOid.slice(2),
      );
      assert.equal(fs.existsSync(repositoryObject), false);

      const realProvider = new GitRepositoryDiffProvider();
      const patch = await realProvider.getDiffOutput(workingDirectory, {
        from: { type: "empty" },
        to: { type: "index" },
      });
      assert.ok(patch.includes("staged.txt"));
      assert.equal(fs.existsSync(repositoryObject), false);
      repository.destroy();
    });

    it("does not refresh the index when reading a metadata-only worktree change", async () => {
      const operationProvider = new GitRepositoryOperationProvider();
      const workingDirectory = globalThis.createTempDirectory("metadata-only-read-only-diff");
      await operationProvider.initializeRepository(workingDirectory, { initialBranch: "main" });
      await runFixtureGit(
        operationProvider,
        ["config", "core.autocrlf", "false"],
        workingDirectory,
      );
      await runFixtureGit(
        operationProvider,
        ["config", "diff.autoRefreshIndex", "true"],
        workingDirectory,
      );
      const filePath = path.join(workingDirectory, "file.txt");
      fs.writeFileSync(filePath, "unchanged\n");
      await runFixtureGit(operationProvider, ["add", "--", "file.txt"], workingDirectory);
      const previousTimestamp = new Date("2000-01-01T00:00:00Z");
      fs.utimesSync(filePath, previousTimestamp, previousTimestamp);
      const dirtyPaths = () =>
        runFixtureGit(
          operationProvider,
          ["diff-files", "--raw", "--", "file.txt"],
          workingDirectory,
        );
      assert.ok((await dirtyPaths()).includes("M\tfile.txt"));
      const indexPath = path.join(workingDirectory, ".git", "index");
      const indexBefore = fs.readFileSync(indexPath);

      const realProvider = new GitRepositoryDiffProvider();
      const patch = await realProvider.getDiffOutput(workingDirectory, {
        from: { type: "index" },
        to: { type: "worktree" },
      });

      assert.equal(patch, "");
      assert.deepEqual(fs.readFileSync(indexPath), indexBefore);
      assert.ok((await dirtyPaths()).includes("M\tfile.txt"));
    });

    it("does not replace a diff result when temporary ODB cleanup fails", async (t) => {
      const remove = fs.promises.rm.bind(fs.promises);
      const warning = t.mock.method(console, "warn", () => {});
      t.mock.method(fs.promises, "rm", async () => {
        throw new Error("temporary directory is locked");
      });

      assert.equal(
        await provider.getDiffOutput("/repo", {
          from: { type: "empty" },
          to: { type: "index" },
        }),
        "",
      );
      assert.notEqual(warning.mock.callCount(), 0);

      const temporaryObjects = calls.find((call) => call.args.includes("hash-object")).options.env
        .GIT_OBJECT_DIRECTORY;
      await remove(temporaryObjects, { recursive: true, force: true });
    });
  });

  describe("GitRepository.getDiff", () => {
    let repo, workingDirectory, operations, operationProvider;

    beforeEach(async () => {
      operationProvider = new GitRepositoryOperationProvider();
      workingDirectory = globalThis.createTempDirectory("repository-diff-repo");
      await operationProvider.initializeRepository(workingDirectory, { initialBranch: "main" });
      repo = await createGitRepository(workingDirectory);
      operations = operationProvider.createRepositoryOperations({
        repository: repo,
        gitDirectory: repo.getPath(),
        workingDirectory,
      });
      await operations.setConfig("user.name", "Lumine Specs");
      await operations.setConfig("user.email", "specs@lumine.invalid");

      fs.writeFileSync(path.join(workingDirectory, "file.txt"), "one\ntwo\n");
      await operations.stageFiles(["file.txt"]);
      await operations.commit("first");
      fs.writeFileSync(path.join(workingDirectory, "file.txt"), "one\nTWO\n");
      await operations.stageFiles(["file.txt"]);
      await operations.commit("second");

      fs.appendFileSync(path.join(workingDirectory, "file.txt"), "three\n");
      fs.writeFileSync(path.join(workingDirectory, "untracked.txt"), "hey\n");
    });

    afterEach(() => {
      if (repo && !repo.isDestroyed()) repo.destroy();
    });

    it("uses the same algorithm for index patches and live editor hunks", async () => {
      const blocks = (count, label) =>
        Array.from({ length: count }, (_, i) => ["", "text(", label + i, ")"]).flat();
      const section = Array.from({ length: 10 }, (_, i) => "section " + i);
      const file = path.join(workingDirectory, "file.txt");
      const start = ["preamble", "start"];
      const original = [...start, ...section, ...blocks(8, "old"), "last", ""].join("\n");
      const text = [
        ...start,
        ...blocks(8, "inserted"),
        ...section,
        ...blocks(2, "new"),
        "last",
        "",
      ].join("\n");
      fs.writeFileSync(file, original);
      await operations.stageFiles(["file.txt"]);
      fs.writeFileSync(file, text);
      await operations.setConfig("diff.algorithm", "myers");
      await repo.refreshStatusSnapshot();
      const previous = lumine.config.get("git.diffAlgorithm");
      try {
        for (const algorithm of ["auto", "default", "myers", "minimal", "patience", "histogram"]) {
          lumine.config.set("git.diffAlgorithm", algorithm);
          const patch = await repo.getDiff({ paths: ["file.txt"], context: 0 });
          const hunks = await repo.getLineDiffsAsync(file, text, { base: "index" });
          assert.deepEqual(
            await lumine.repositories.compareText(original, text, { repository: repo }),
            hunks,
            algorithm,
          );
          assert.deepEqual(
            hunks,
            patch.files[0].hunks.map(({ oldStart, oldLines, newStart, newLines }) => ({
              oldStart: oldStart + (oldLines === 0 ? 1 : 0),
              oldLines,
              newStart,
              newLines,
            })),
            algorithm,
          );
          if (algorithm === "histogram" || algorithm === "patience") {
            assert.deepEqual(hunks[0], { oldStart: 3, oldLines: 0, newStart: 3, newLines: 32 });
          } else {
            assert.ok(hunks[0].oldLines > 0);
          }
        }
        assert.deepEqual(await repo.getLineDiffsAsync(file, original, { base: "index" }), []);
        assert.deepEqual(
          await repo.getLineDiffsAsync(file, "unsaved\n" + original, { base: "index" }),
          [{ oldStart: 1, oldLines: 0, newStart: 1, newLines: 1 }],
        );
        assert.equal(fs.readFileSync(file, "utf8"), text);
      } finally {
        lumine.config.set("git.diffAlgorithm", previous);
      }
    });

    it("reads only names and statuses for literal paths with large changes", async () => {
      const filePath = "literal[1].txt";
      fs.renameSync(path.join(workingDirectory, "file.txt"), path.join(workingDirectory, filePath));
      await operations.stageFiles(["file.txt", filePath]);
      const changedText = "large changed line\n".repeat(100);
      fs.writeFileSync(path.join(workingDirectory, filePath), changedText);
      fs.writeFileSync(path.join(workingDirectory, "file1.txt"), changedText);
      await operations.stageFiles(["file1.txt"]);
      fs.appendFileSync(path.join(workingDirectory, "file1.txt"), "more\n");

      const result = await repo.getDiff({
        paths: [filePath],
        format: "name-status",
        maxBytes: 512,
      });

      assert.deepEqual(result.files, [
        { path: filePath, originalPath: null, status: "modified", similarity: null },
      ]);
      assert.equal(result.rawPatch, undefined);
    });

    it("reports statuses for file endpoints at the supplied path", async () => {
      const file = { type: "file", path: "./file.txt" };
      const other = { type: "file", path: "./untracked.txt" };
      const empty = { type: "empty" };
      const options = { format: "name-status" };

      const changed = await repo.getDiff({ from: file, to: other, ...options });
      const added = await repo.getDiff({ from: empty, to: other, ...options });
      const deleted = await repo.getDiff({ from: file, to: empty, ...options });

      assert.deepEqual(changed.files, [
        { path: other.path, originalPath: null, status: "modified", similarity: null },
      ]);
      assert.deepEqual(added.files, [
        { path: other.path, originalPath: null, status: "added", similarity: null },
      ]);
      assert.deepEqual(deleted.files, [
        { path: file.path, originalPath: null, status: "deleted", similarity: null },
      ]);
    });

    it("diffs the supported endpoint pairs of a real repository", async () => {
      const indexToWorktree = await repo.getDiff();
      assert.equal(indexToWorktree.files.length, 1);
      assert.equal(indexToWorktree.files[0].newPath, "file.txt");
      assert.equal(
        indexToWorktree.files[0].hunks[0].lines.some(
          (line) => line.kind === "added" && line.text === "three",
        ),
        true,
      );
      assert.equal(indexToWorktree.rawPatch, undefined);
      assert.equal(Object.isFrozen(indexToWorktree), true);

      const withPatch = await repo.getDiff({ format: "both" });
      assert.ok(withPatch.rawPatch.includes("+three"));
      assert.equal(withPatch.files.length, 1);
      const patchOnly = await repo.getDiff({ format: "patch" });
      assert.ok(patchOnly.rawPatch.includes("+three"));
      assert.deepEqual(patchOnly.files, []);

      const commitToCommit = await repo.getDiff({
        from: { type: "commit", revision: "HEAD~1" },
        to: { type: "commit", revision: "HEAD" },
      });
      const commitLines = commitToCommit.files[0].hunks[0].lines;
      assert.equal(
        commitLines.some((line) => line.kind === "deleted" && line.text === "two"),
        true,
      );
      assert.equal(
        commitLines.some((line) => line.kind === "added" && line.text === "TWO"),
        true,
      );

      const commitToWorktree = await repo.getDiff({
        from: { type: "commit", revision: "HEAD" },
        to: { type: "worktree" },
      });
      assert.equal(
        commitToWorktree.files[0].hunks[0].lines.some(
          (line) => line.kind === "added" && line.text === "three",
        ),
        true,
      );

      const untracked = await repo.getDiff({
        from: { type: "empty" },
        to: { type: "file", path: "untracked.txt" },
      });
      assert.equal(untracked.files.length, 1);
      assert.equal(untracked.files[0].status, "added");
      assert.equal(untracked.files[0].oldPath, null);
      assert.equal(
        untracked.files[0].hunks[0].lines.some(
          (line) => line.kind === "added" && line.text === "hey",
        ),
        true,
      );

      const filtered = await repo.getDiff({
        from: { type: "commit", revision: "HEAD~1" },
        to: { type: "commit", revision: "HEAD" },
        paths: ["nothing-here"],
      });
      assert.deepEqual(filtered.files, []);
    });

    it("filters diffs by literal file names containing glob metacharacters", async () => {
      for (const name of ["file[1].txt", "file1.txt"]) {
        fs.writeFileSync(path.join(workingDirectory, name), "before\n");
      }
      await operations.stageFiles(["file[1].txt", "file1.txt"]);
      await operations.commit("add ambiguous file names");
      for (const name of ["file[1].txt", "file1.txt"]) {
        fs.writeFileSync(path.join(workingDirectory, name), "after\n");
      }

      const result = await repo.getDiff({ paths: ["file[1].txt"] });
      assert.deepEqual(
        result.files.map((file) => file.newPath),
        ["file[1].txt"],
      );
      const missing = await repo.getDiff({ paths: ["file[12].txt"] });
      assert.deepEqual(missing.files, []);
    });

    it("supports whitespace-insensitive diffs", async () => {
      fs.writeFileSync(path.join(workingDirectory, "file.txt"), "one\nTWO   \n");

      const sensitive = await repo.getDiff();
      assert.equal(sensitive.files.length, 1);
      const insensitive = await repo.getDiff({ ignoreWhitespace: true });
      assert.deepEqual(insensitive.files, []);
    });

    it("detects renames between commits", async () => {
      await runFixtureGit(operationProvider, ["mv", "file.txt", "moved.txt"], workingDirectory);
      await operations.commit("rename");

      const renamed = await repo.getDiff({
        from: { type: "commit", revision: "HEAD~1" },
        to: { type: "commit", revision: "HEAD" },
      });
      assert.equal(renamed.files[0].status, "renamed");
      assert.equal(renamed.files[0].oldPath, "file.txt");
      assert.equal(renamed.files[0].newPath, "moved.txt");
    });

    it("detects copies from changed source files", async () => {
      fs.copyFileSync(
        path.join(workingDirectory, "file.txt"),
        path.join(workingDirectory, "copy.txt"),
      );
      fs.appendFileSync(path.join(workingDirectory, "file.txt"), "source changed\n");
      await operations.stageFiles(["file.txt", "copy.txt"]);

      const result = await repo.getDiff({
        from: { type: "commit", revision: "HEAD" },
        to: { type: "index" },
      });
      const copied = result.files.find((file) => file.status === "copied");
      assert.notEqual(copied, undefined);
      assert.equal(copied.oldPath, "file.txt");
      assert.equal(copied.newPath, "copy.txt");
    });

    it("preserves binary paths containing the diff-header delimiter", async () => {
      const relativePath = "x b/foo.bin";
      fs.mkdirSync(path.join(workingDirectory, "x b"));
      fs.writeFileSync(path.join(workingDirectory, relativePath), Buffer.from([0, 1, 2]));
      await operations.stageFiles([relativePath]);
      await operations.commit("binary path");
      fs.writeFileSync(path.join(workingDirectory, relativePath), Buffer.from([0, 1, 3]));

      const result = await repo.getDiff();
      const binary = result.files.find((file) => file.newPath === relativePath);
      assert.notEqual(binary, undefined);
      assert.equal(binary.oldPath, relativePath);
      assert.equal(binary.binary, true);
    });

    it("uses authoritative endpoints for binary file-to-file diffs", async () => {
      const oldPath = path.join(
        globalThis.createTempDirectory("old-binary-endpoint-"),
        "old b",
        "one.bin",
      );
      const newPath = path.join(
        globalThis.createTempDirectory("new-binary-endpoint-"),
        "new b",
        "two.bin",
      );
      fs.mkdirSync(path.dirname(oldPath));
      fs.mkdirSync(path.dirname(newPath));
      fs.writeFileSync(oldPath, Buffer.from([0, 1, 2]));
      fs.writeFileSync(newPath, Buffer.from([0, 1, 3]));

      const result = await repo.getDiff({
        from: { type: "file", path: oldPath },
        to: { type: "file", path: newPath },
      });

      assert.equal(result.files.length, 1);
      assert.equal(result.files[0].oldPath, oldPath);
      assert.equal(result.files[0].newPath, newPath);
      assert.equal(result.files[0].binary, true);
    });

    it("rejects oversized diffs with ERR_GIT_DIFF_TOO_LARGE", async () => {
      let error = null;
      try {
        await repo.getDiff({ maxBytes: 16 });
      } catch (caughtError) {
        error = caughtError;
      }
      assert.equal(error?.code, "ERR_GIT_DIFF_TOO_LARGE");
    });

    it("rejects immediately when the abort signal is already aborted", async () => {
      const controller = new AbortController();
      controller.abort();

      let error = null;
      try {
        await repo.getDiff({ signal: controller.signal });
      } catch (caughtError) {
        error = caughtError;
      }
      assert.notEqual(error, null);
      assert.equal(error.code === "ABORT_ERR" || error.name === "AbortError", true);
    });
  });
});
