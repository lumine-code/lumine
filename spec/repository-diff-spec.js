const fs = require("fs");
const path = require("path");

const temp = require("@lumine-code/fs-temp").track();

const { parseDiffFileStatuses, parseDiffPatch } = require("../src/repository-diff");
const GitRepositoryDiffProvider = require("../src/git-repository-diff-provider");
const SystemGitService = require("../src/system-git-service");
const GitRepositoryOperationProvider = require("../src/git-repository-operation-provider");
const CoreGitRepository = require("../src/git-repository");
const { discoverRepositoryDescriptorAsync } = require("../src/git-repository-descriptor");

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
    expect(await lumine.repositories.compareText(before, after, { algorithm: "patience" })).toEqual(
      [
        { oldStart: 1, oldLines: 1, newStart: 1, newLines: 1 },
        { oldStart: 30002, oldLines: 0, newStart: 30002, newLines: 1 },
      ],
    );
    const controller = new AbortController();
    controller.abort();
    await expectAsync(
      lumine.repositories.compareText(before, after, { signal: controller.signal }),
    ).toBeRejected();
  });

  it("rejects oversized or invalid standalone requests before dispatch", async () => {
    const repository = { repositoryHostRequest: jasmine.createSpy("request") };
    await expectAsync(
      lumine.repositories.compareText("x".repeat(32 * 1024 * 1024 + 1), "", { repository }),
    ).toBeRejectedWith(jasmine.objectContaining({ code: "ERR_GIT_LINE_DIFF_TOO_LARGE" }));
    await expectAsync(
      lumine.repositories.compareText("a", "a", { repository, algorithm: "unknown" }),
    ).toBeRejectedWithError(TypeError);
    await expectAsync(
      lumine.repositories.compareText("a", "b", { repository, timeoutMs: -1 }),
    ).toBeRejectedWithError(RangeError);
    expect(repository.repositoryHostRequest).not.toHaveBeenCalled();
  });

  it("only sends anonymous line identities to Git for unsaved text", async () => {
    const service = new SystemGitService({});
    const compare = spyOn(service.diffProvider, "getBufferHunks").and.resolveTo([]);
    try {
      await service.compareText(
        null,
        "old draft\n  common\n\nold draft\n",
        "new draft\n  common\n\nnew draft\n",
        { algorithm: "histogram" },
      );
      expect(compare.calls.mostRecent().args.slice(0, 4)).toEqual([
        null,
        "0\n  1\n\n0\n",
        "2\n  1\n\n2\n",
        "histogram",
      ]);
    } finally {
      service.dispose();
    }
  });

  it("reuses multi-hunk Git results across typing without mixing algorithms or baselines", async () => {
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
    const git = spyOn(service.diffProvider, "getBufferHunks").and.resolveTo(expected);
    try {
      for (let i = 0; i < 6; i++) expect(await compare("second replacement" + i)).toEqual(expected);
      expect(git).toHaveBeenCalledTimes(1);
      await compare("second replacement6", baseline, "myers");
      expect(git).toHaveBeenCalledTimes(2);
      await compare("second replacement7", Buffer.from(baseline), "myers");
      expect(git).toHaveBeenCalledTimes(3);
      service.invalidateDiffs(descriptor.gitDirectory);
      await compare("second replacement8", baseline, "myers");
      expect(git).toHaveBeenCalledTimes(4);
      expect(await compare("const row_37000 = compute(value, 200);", baseline, "myers")).toEqual([
        expected[0],
      ]);
    } finally {
      service.dispose();
    }
  });

  it("uses patience as the auto fallback and respects explicit algorithm choices", async () => {
    const service = new SystemGitService({});
    const config = spyOn(service, "readConfig").and.resolveTo({ "diff.algorithm": null });
    try {
      const repo = { gitDirectory: "repo" };
      expect(await service.resolveDiffAlgorithm(repo, "auto")).toBe("patience");
      expect(await service.resolveDiffAlgorithm(repo, "auto")).toBe("patience");
      expect(await service.resolveDiffAlgorithm(repo, "default")).toBe("default");
      expect(await service.resolveDiffAlgorithm(repo, "minimal")).toBe("minimal");
      expect(config).toHaveBeenCalledTimes(1);
      config.and.resolveTo({ "diff.algorithm": "myers" });
      expect(await service.resolveDiffAlgorithm({ gitDirectory: "other" }, "auto")).toBe("default");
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

    expect(parseDiffFileStatuses(output)).toEqual([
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

      expect(files.length).toBe(1);
      const file = files[0];
      expect(file.oldPath).toBe("src/app.js");
      expect(file.newPath).toBe("src/app.js");
      expect(file.status).toBe("modified");
      expect(file.oldMode).toBe("100644");
      expect(file.binary).toBe(false);
      expect(file.hunks.length).toBe(1);
      const hunk = file.hunks[0];
      expect(hunk.oldStart).toBe(10);
      expect(hunk.oldLines).toBe(7);
      expect(hunk.newStart).toBe(10);
      expect(hunk.newLines).toBe(8);
      expect(hunk.heading).toBe("function main() {");
      expect(hunk.lines.map((line) => line.kind)).toEqual([
        "context",
        "deleted",
        "added",
        "added",
        "context",
      ]);
      expect(hunk.lines[1].text).toBe("removed line");
      expect(Object.isFrozen(file)).toBe(true);
      expect(Object.isFrozen(hunk.lines)).toBe(true);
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

      expect(files[0].status).toBe("added");
      expect(files[0].oldPath).toBeNull();
      expect(files[0].newPath).toBe("new.txt");
      expect(files[0].newMode).toBe("100644");
      expect(files[1].status).toBe("deleted");
      expect(files[1].oldPath).toBe("gone.txt");
      expect(files[1].newPath).toBeNull();
    });

    it("retains diff-header paths for empty files without marker headers", () => {
      const patch = [
        "diff --git a/empty name.txt b/empty name.txt",
        "deleted file mode 100644",
        "index e69de29..0000000",
        "",
      ].join("\n");

      const { files } = parseDiffPatch(patch);
      expect(files.length).toBe(1);
      expect(files[0].oldPath).toBe("empty name.txt");
      expect(files[0].newPath).toBeNull();
      expect(files[0].status).toBe("deleted");
      expect(files[0].oldMode).toBe("100644");
    });

    it("does not confuse delimiter-looking text inside ordinary paths", () => {
      const patch = [
        "diff --git a/x b/foo.bin b/x b/foo.bin",
        "index 1111111..2222222 100644",
        "Binary files a/x b/foo.bin and b/x b/foo.bin differ",
        "",
      ].join("\n");

      const { files } = parseDiffPatch(patch);
      expect(files[0].oldPath).toBe("x b/foo.bin");
      expect(files[0].newPath).toBe("x b/foo.bin");
      expect(files[0].binary).toBe(true);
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

      expect(files[0].status).toBe("renamed");
      expect(files[0].similarity).toBe(95);
      expect(files[0].oldPath).toBe("old name.txt");
      expect(files[0].newPath).toBe("new name.txt");
      expect(files[1].status).toBe("copied");
      expect(files[1].similarity).toBe(100);
      expect(files[1].hunks).toEqual([]);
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

      expect(files[0].oldPath).toBe('café "old".txt');
      expect(files[0].newPath).toBe("café.txt");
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

      expect(files[0].binary).toBe(true);
      expect(files[0].hunks).toEqual([]);
      expect(files[1].status).toBe("modified");
      expect(files[1].oldMode).toBe("100644");
      expect(files[1].newMode).toBe("100755");
      expect(files[2].status).toBe("typechange");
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

      expect(files[0].hunks[0].lines.map((line) => line.kind)).toEqual([
        "deleted",
        "nonewline",
        "added",
        "nonewline",
      ]);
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

      expect(calls[0].args.slice(2)).toEqual([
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
      expect(calls[1].args).toContain("--cached");
      expect(calls[1].args).toContain("HEAD");
      expect(calls[1].args).toContain("--unified=1");
      expect(calls[2].args.slice(-4)).toEqual(["abc", "def", "--", "src"]);
      expect(calls[2].args).toContain("--ignore-all-space");
      expect(calls[3].args.slice(-4)).toEqual(["--no-index", "--", NULL_DEVICE, "untracked.txt"]);
      expect(calls[4].args).toContain("rev-parse");
      expect(calls[5].args).toContain("hash-object");
      expect(calls[6].args).toContain("--cached");
      expect(calls[6].args).toContain("4b825dc642cb6eb9a060e54bf8d69288fbee4904");
      expect(calls[5].options.env.GIT_OBJECT_DIRECTORY).toBe(
        calls[6].options.env.GIT_OBJECT_DIRECTORY,
      );
      expect(fs.existsSync(calls[5].options.env.GIT_OBJECT_DIRECTORY)).toBe(false);
    });

    it("keeps live text on stdin and cleans up the baseline even when Git fails", async () => {
      let baseline;
      const run = jasmine.createSpy("run").and.callFake(async (args, _cwd, options) => {
        baseline = args.at(-2);
        expect(args.at(-1)).toBe("-");
        expect(args).toContain("--diff-algorithm=histogram");
        expect(fs.readFileSync(baseline, "utf8")).toBe("original\n");
        expect(options.stdin).toBe("live\ntext\n");
        throw new Error("comparison failed");
      });
      const comparison = new GitRepositoryDiffProvider({ runner: { run } });
      await expectAsync(
        comparison.getBufferHunks("/repo", "original\n", "live\ntext\n", "histogram", {}),
      ).toBeRejectedWithError("comparison failed");
      expect(run).toHaveBeenCalledTimes(1);
      expect(fs.existsSync(path.dirname(baseline))).toBeFalse();
    });

    it("passes only supported algorithm overrides to Git", async () => {
      const endpoints = { from: { type: "index" }, to: { type: "worktree" } };
      for (const algorithm of ["myers", "minimal", "patience", "histogram"]) {
        await provider.getDiffOutput("/repo", { ...endpoints, algorithm });
        expect(calls.at(-1).args).toContain(`--diff-algorithm=${algorithm}`);
      }
      await expectAsync(
        provider.getDiffOutput("/repo", { ...endpoints, algorithm: "invalid" }),
      ).toBeRejectedWithError(TypeError);
      expect(calls.length).toBe(4);
    });

    it("disables rename detection when detectRenames is false", async () => {
      await provider.getDiffOutput("/repo", {
        from: { type: "index" },
        to: { type: "worktree" },
        detectRenames: false,
      });
      expect(calls[0].args).toContain("--no-renames");
      expect(calls[0].args).not.toContain("--find-renames");
      expect(calls[0].args).not.toContain("--find-copies");
    });

    it("passes a diff filter through when requested", async () => {
      await provider.getDiffOutput("/repo", {
        from: { type: "index" },
        to: { type: "worktree" },
        diffFilter: "u",
      });
      expect(calls[0].args).toContain("--diff-filter=u");
    });

    it("supports reverse and identical endpoints and rejects invalid pairs", async () => {
      await provider.getDiffOutput("/repo", {
        from: { type: "worktree" },
        to: { type: "index" },
      });
      expect(calls[0].args).toContain("--reverse");
      expect(
        await provider.getDiffOutput("/repo", {
          from: { type: "empty" },
          to: { type: "empty" },
        }),
      ).toBe("");
      await expectAsyncTypeError(() =>
        provider.getDiffOutput("/repo", {
          from: { type: "file", path: "file.txt" },
          to: { type: "index" },
        }),
      );
      await expectAsyncTypeError(() =>
        provider.getDiffOutput("/repo", { from: { type: "commit" }, to: { type: "worktree" } }),
      );
      expect(calls.length).toBe(1);

      async function expectAsyncTypeError(operation) {
        let error = null;
        try {
          await operation();
        } catch (caughtError) {
          error = caughtError;
        }
        expect(error instanceof TypeError).toBe(true);
      }
    });

    it("keeps empty-tree reads out of the repository object database", async () => {
      const operationProvider = new GitRepositoryOperationProvider();
      const workingDirectory = temp.mkdirSync("empty-tree-read-only-diff");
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
      expect(fs.existsSync(repositoryObject)).toBe(false);

      const realProvider = new GitRepositoryDiffProvider();
      const patch = await realProvider.getDiffOutput(workingDirectory, {
        from: { type: "empty" },
        to: { type: "index" },
      });
      expect(patch).toContain("staged.txt");
      expect(fs.existsSync(repositoryObject)).toBe(false);
      repository.destroy();
    });

    it("does not refresh the index when reading a metadata-only worktree change", async () => {
      const operationProvider = new GitRepositoryOperationProvider();
      const workingDirectory = temp.mkdirSync("metadata-only-read-only-diff");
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
      expect(await dirtyPaths()).toContain("M\tfile.txt");
      const indexPath = path.join(workingDirectory, ".git", "index");
      const indexBefore = fs.readFileSync(indexPath);

      const realProvider = new GitRepositoryDiffProvider();
      const patch = await realProvider.getDiffOutput(workingDirectory, {
        from: { type: "index" },
        to: { type: "worktree" },
      });

      expect(patch).toBe("");
      expect(fs.readFileSync(indexPath)).toEqual(indexBefore);
      expect(await dirtyPaths()).toContain("M\tfile.txt");
    });

    it("does not replace a diff result when temporary ODB cleanup fails", async () => {
      const remove = fs.promises.rm.bind(fs.promises);
      const warning = spyOn(console, "warn");
      spyOn(fs.promises, "rm").and.rejectWith(new Error("temporary directory is locked"));

      expect(
        await provider.getDiffOutput("/repo", {
          from: { type: "empty" },
          to: { type: "index" },
        }),
      ).toBe("");
      expect(warning).toHaveBeenCalled();

      const temporaryObjects = calls.find((call) => call.args.includes("hash-object")).options.env
        .GIT_OBJECT_DIRECTORY;
      await remove(temporaryObjects, { recursive: true, force: true });
    });
  });

  describe("GitRepository.getDiff", () => {
    let repo, workingDirectory, operations, operationProvider;

    beforeEach(async () => {
      operationProvider = new GitRepositoryOperationProvider();
      workingDirectory = temp.mkdirSync("repository-diff-repo");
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
          expect(await lumine.repositories.compareText(original, text, { repository: repo }))
            .withContext(algorithm)
            .toEqual(hunks);
          expect(hunks)
            .withContext(algorithm)
            .toEqual(
              patch.files[0].hunks.map(({ oldStart, oldLines, newStart, newLines }) => ({
                oldStart: oldStart + (oldLines === 0 ? 1 : 0),
                oldLines,
                newStart,
                newLines,
              })),
            );
          if (algorithm === "histogram" || algorithm === "patience") {
            expect(hunks[0]).toEqual({ oldStart: 3, oldLines: 0, newStart: 3, newLines: 32 });
          } else {
            expect(hunks[0].oldLines).toBeGreaterThan(0);
          }
        }
        expect(await repo.getLineDiffsAsync(file, original, { base: "index" })).toEqual([]);
        expect(
          await repo.getLineDiffsAsync(file, "unsaved\n" + original, { base: "index" }),
        ).toEqual([{ oldStart: 1, oldLines: 0, newStart: 1, newLines: 1 }]);
        expect(fs.readFileSync(file, "utf8")).toBe(text);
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

      expect(result.files).toEqual([
        { path: filePath, originalPath: null, status: "modified", similarity: null },
      ]);
      expect(result.rawPatch).toBeUndefined();
    });

    it("reports statuses for file endpoints at the supplied path", async () => {
      const file = { type: "file", path: "./file.txt" };
      const other = { type: "file", path: "./untracked.txt" };
      const empty = { type: "empty" };
      const options = { format: "name-status" };

      const changed = await repo.getDiff({ from: file, to: other, ...options });
      const added = await repo.getDiff({ from: empty, to: other, ...options });
      const deleted = await repo.getDiff({ from: file, to: empty, ...options });

      expect(changed.files).toEqual([
        { path: other.path, originalPath: null, status: "modified", similarity: null },
      ]);
      expect(added.files).toEqual([
        { path: other.path, originalPath: null, status: "added", similarity: null },
      ]);
      expect(deleted.files).toEqual([
        { path: file.path, originalPath: null, status: "deleted", similarity: null },
      ]);
    });

    it("diffs the supported endpoint pairs of a real repository", async () => {
      const indexToWorktree = await repo.getDiff();
      expect(indexToWorktree.files.length).toBe(1);
      expect(indexToWorktree.files[0].newPath).toBe("file.txt");
      expect(
        indexToWorktree.files[0].hunks[0].lines.some(
          (line) => line.kind === "added" && line.text === "three",
        ),
      ).toBe(true);
      expect(indexToWorktree.rawPatch).toBeUndefined();
      expect(Object.isFrozen(indexToWorktree)).toBe(true);

      const withPatch = await repo.getDiff({ format: "both" });
      expect(withPatch.rawPatch).toContain("+three");
      expect(withPatch.files.length).toBe(1);
      const patchOnly = await repo.getDiff({ format: "patch" });
      expect(patchOnly.rawPatch).toContain("+three");
      expect(patchOnly.files).toEqual([]);

      const commitToCommit = await repo.getDiff({
        from: { type: "commit", revision: "HEAD~1" },
        to: { type: "commit", revision: "HEAD" },
      });
      const commitLines = commitToCommit.files[0].hunks[0].lines;
      expect(commitLines.some((line) => line.kind === "deleted" && line.text === "two")).toBe(true);
      expect(commitLines.some((line) => line.kind === "added" && line.text === "TWO")).toBe(true);

      const commitToWorktree = await repo.getDiff({
        from: { type: "commit", revision: "HEAD" },
        to: { type: "worktree" },
      });
      expect(
        commitToWorktree.files[0].hunks[0].lines.some(
          (line) => line.kind === "added" && line.text === "three",
        ),
      ).toBe(true);

      const untracked = await repo.getDiff({
        from: { type: "empty" },
        to: { type: "file", path: "untracked.txt" },
      });
      expect(untracked.files.length).toBe(1);
      expect(untracked.files[0].status).toBe("added");
      expect(untracked.files[0].oldPath).toBeNull();
      expect(
        untracked.files[0].hunks[0].lines.some(
          (line) => line.kind === "added" && line.text === "hey",
        ),
      ).toBe(true);

      const filtered = await repo.getDiff({
        from: { type: "commit", revision: "HEAD~1" },
        to: { type: "commit", revision: "HEAD" },
        paths: ["nothing-here"],
      });
      expect(filtered.files).toEqual([]);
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
      expect(result.files.map((file) => file.newPath)).toEqual(["file[1].txt"]);
      const missing = await repo.getDiff({ paths: ["file[12].txt"] });
      expect(missing.files).toEqual([]);
    });

    it("supports whitespace-insensitive diffs", async () => {
      fs.writeFileSync(path.join(workingDirectory, "file.txt"), "one\nTWO   \n");

      const sensitive = await repo.getDiff();
      expect(sensitive.files.length).toBe(1);
      const insensitive = await repo.getDiff({ ignoreWhitespace: true });
      expect(insensitive.files).toEqual([]);
    });

    it("detects renames between commits", async () => {
      await runFixtureGit(operationProvider, ["mv", "file.txt", "moved.txt"], workingDirectory);
      await operations.commit("rename");

      const renamed = await repo.getDiff({
        from: { type: "commit", revision: "HEAD~1" },
        to: { type: "commit", revision: "HEAD" },
      });
      expect(renamed.files[0].status).toBe("renamed");
      expect(renamed.files[0].oldPath).toBe("file.txt");
      expect(renamed.files[0].newPath).toBe("moved.txt");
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
      expect(copied).toBeDefined();
      expect(copied.oldPath).toBe("file.txt");
      expect(copied.newPath).toBe("copy.txt");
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
      expect(binary).toBeDefined();
      expect(binary.oldPath).toBe(relativePath);
      expect(binary.binary).toBe(true);
    });

    it("uses authoritative endpoints for binary file-to-file diffs", async () => {
      const oldPath = path.join(temp.mkdirSync("old-binary-endpoint-"), "old b", "one.bin");
      const newPath = path.join(temp.mkdirSync("new-binary-endpoint-"), "new b", "two.bin");
      fs.mkdirSync(path.dirname(oldPath));
      fs.mkdirSync(path.dirname(newPath));
      fs.writeFileSync(oldPath, Buffer.from([0, 1, 2]));
      fs.writeFileSync(newPath, Buffer.from([0, 1, 3]));

      const result = await repo.getDiff({
        from: { type: "file", path: oldPath },
        to: { type: "file", path: newPath },
      });

      expect(result.files.length).toBe(1);
      expect(result.files[0].oldPath).toBe(oldPath);
      expect(result.files[0].newPath).toBe(newPath);
      expect(result.files[0].binary).toBe(true);
    });

    it("rejects oversized diffs with ERR_GIT_DIFF_TOO_LARGE", async () => {
      let error = null;
      try {
        await repo.getDiff({ maxBytes: 16 });
      } catch (caughtError) {
        error = caughtError;
      }
      expect(error?.code).toBe("ERR_GIT_DIFF_TOO_LARGE");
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
      expect(error).not.toBeNull();
      expect(error.code === "ABORT_ERR" || error.name === "AbortError").toBe(true);
    });
  });
});
