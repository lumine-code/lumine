const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const mockResults = require("../../../spec/helpers/mock-results");
const GitRepositoryStatusProvider = require("../../../src/git/providers/status-provider");
const { EMPTY_STATUS_SNAPSHOT, parseStatusSnapshot } = require("../../../src/git/snapshots/status");

describe("Repository status snapshots", () => {
  it("starts with an immutable uninitialized snapshot", () => {
    assert.equal(EMPTY_STATUS_SNAPSHOT.initialized, false);
    assert.equal(EMPTY_STATUS_SNAPSHOT.generation, 0);
    assert.deepEqual(EMPTY_STATUS_SNAPSHOT.files, []);
    assert.equal(Object.isFrozen(EMPTY_STATUS_SNAPSHOT), true);
    assert.equal(Object.isFrozen(EMPTY_STATUS_SNAPSHOT.files), true);
    assert.equal(Object.isFrozen(EMPTY_STATUS_SNAPSHOT.counts), true);
  });

  it("parses branch, tracked, renamed, conflicted, untracked, and ignored status", () => {
    const output = [
      "# branch.oid abc123",
      "# branch.head main",
      "# branch.upstream origin/main",
      "# branch.ab +2 -3",
      "1 M. N... 100644 100644 100644 head index staged file.txt",
      "1 .M SCMU 160000 160000 160000 head index vendor/module",
      "2 R. N... 100644 100644 100644 head index R087 renamed file.txt",
      "original file.txt",
      "u UU N... 100644 100644 100644 100644 one two three conflict.txt",
      "? new file.txt",
      "! ignored directory/",
      "",
    ].join("\0");

    const snapshot = parseStatusSnapshot(output, {
      generation: 4,
      includesIgnored: true,
      submodulePaths: ["vendor/module"],
    });

    assert.equal(snapshot.generation, 4);
    assert.equal(snapshot.initialized, true);
    assert.equal(snapshot.includesIgnored, true);
    assert.deepEqual(snapshot.head, {
      oid: "abc123",
      name: "main",
      detached: false,
      unborn: false,
    });
    assert.deepEqual(snapshot.upstream, { name: "origin/main", ahead: 2, behind: 3 });
    assert.deepEqual(snapshot.submodulePaths, ["vendor/module"]);
    assert.equal(Object.isFrozen(snapshot.submodulePaths), true);
    assert.deepEqual(snapshot.counts, {
      total: 6,
      staged: 3,
      unstaged: 3,
      conflicted: 1,
      untracked: 1,
      ignored: 1,
    });

    assert.partialDeepStrictEqual(snapshot.files[0], {
      path: "staged file.txt",
      kind: "ordinary",
      indexStatus: "M",
      worktreeStatus: null,
      headBlobOid: "head",
      indexBlobOid: "index",
      staged: true,
      unstaged: false,
    });
    assert.deepEqual(snapshot.files[1].submodule, {
      isSubmodule: true,
      commitChanged: true,
      modified: true,
      hasUntrackedChanges: true,
    });
    assert.partialDeepStrictEqual(snapshot.files[2], {
      path: "renamed file.txt",
      originalPath: "original file.txt",
      kind: "renamed",
      similarity: 87,
      headBlobOid: "head",
      indexBlobOid: "index",
    });
    assert.equal(snapshot.files[3].conflicted, true);
    assert.equal(snapshot.files[4].untracked, true);
    assert.equal(snapshot.files[5].ignored, true);
    assert.equal(Object.isFrozen(snapshot), true);
    assert.equal(Object.isFrozen(snapshot.files[0]), true);
    assert.equal(Object.isFrozen(snapshot.files[1].submodule), true);
  });

  it("represents unborn and detached heads explicitly", () => {
    const unborn = parseStatusSnapshot("# branch.oid (initial)\0# branch.head main\0");
    assert.deepEqual(unborn.head, {
      oid: null,
      name: "main",
      detached: false,
      unborn: true,
    });

    const detached = parseStatusSnapshot("# branch.oid deadbeef\0# branch.head (detached)\0");
    assert.deepEqual(detached.head, {
      oid: "deadbeef",
      name: null,
      detached: true,
      unborn: false,
    });
  });

  it("retains immutable blob identities and normalizes missing baselines", () => {
    const zero = "0".repeat(40);
    const head = "a".repeat(40);
    const index = "b".repeat(40);
    const snapshot = parseStatusSnapshot(
      [
        `1 MM N... 100644 100644 100644 ${head} ${index} changed.txt`,
        `1 A. N... 000000 100644 100644 ${zero} ${index} added.txt`,
        `1 D. N... 100644 000000 000000 ${head} ${zero} deleted.txt`,
        "u UU N... 100644 100644 100644 100644 one two three conflict.txt",
        "? new.txt",
        "",
      ].join("\0"),
    );

    assert.deepEqual(
      snapshot.files.map(({ headBlobOid, indexBlobOid }) => [headBlobOid, indexBlobOid]),
      [
        [head, index],
        [null, index],
        [head, null],
        [null, null],
        [null, null],
      ],
    );
  });

  it("uses the whole repository and only includes ignored files on request", async (t) => {
    const runner = {
      run: t.mock.fn(mockResults.resolves("status")),
    };
    const provider = new GitRepositoryStatusProvider({ runner });

    await provider.getStatus("C:\\repository");
    await provider.getStatus("C:\\repository", { includeIgnored: true, signal: "signal" });

    assert.deepEqual(runner.run.mock.calls[0].arguments[0], [
      "status",
      "--porcelain=v2",
      "--branch",
      "--ahead-behind",
      "-z",
      "--untracked-files=all",
      "--ignore-submodules=none",
      "--renames",
    ]);
    assert.deepEqual(runner.run.mock.calls[1].arguments[0], [
      "status",
      "--porcelain=v2",
      "--branch",
      "--ahead-behind",
      "-z",
      "--untracked-files=all",
      "--ignore-submodules=none",
      "--renames",
      "--ignored=matching",
    ]);
    assert.equal(runner.run.mock.calls[1].arguments[2].signal, "signal");
  });

  const mmapFailure = {
    exitCode: 128,
    stdout: "",
    stderr: "fatal: mmap failed: Invalid argument\n",
  };

  it("retries a stale file mapping with the filesystem cache off for one status only", async (t) => {
    const success = { exitCode: 0, stdout: "? new.txt\0", stderr: "" };
    const execute = t.mock.fn(mockResults.resolves(success));
    execute.mock.mockImplementationOnce(mockResults.resolves(mmapFailure));
    const provider = new GitRepositoryStatusProvider({ execute });
    const options = { includeIgnored: true, config: { "status.renames": "true" } };

    assert.equal(await provider.getStatus("repo", options), success.stdout);
    assert.equal(await provider.getStatus("repo", options), success.stdout);

    const [first, retry, next] = execute.mock.calls.map((call) => call.arguments[0]);
    assert.equal(execute.mock.callCount(), 3);
    assert.ok(first.includes("--ignored=matching"));
    assert.ok(first.includes("status.renames=true"));
    assert.ok(!first.includes("core.fscache=false"));
    const status = first.indexOf("status");
    assert.deepEqual(retry, [
      ...first.slice(0, status),
      "-c",
      "core.fscache=false",
      ...first.slice(status),
    ]);
    assert.deepEqual(next, first);
  });

  it("reports a persistent mapping failure after one retry", async (t) => {
    const execute = t.mock.fn(mockResults.resolves(mmapFailure));
    const provider = new GitRepositoryStatusProvider({ execute });
    await assert.rejects(provider.getStatus("repo"), {
      code: "ERR_GIT_COMMAND_FAILED",
      stderr: mmapFailure.stderr,
    });
    assert.equal(execute.mock.callCount(), 2);
  });

  it("does not retry unrelated status failures", async (t) => {
    const stderr = "fatal: mmap failed: Cannot allocate memory\n";
    const execute = t.mock.fn(mockResults.resolves({ ...mmapFailure, stderr }));
    const provider = new GitRepositoryStatusProvider({ execute });
    await assert.rejects(provider.getStatus("repo"), { stderr });
    assert.equal(execute.mock.callCount(), 1);
  });

  it("honors cancellation before retrying a failed mapping", async (t) => {
    const controller = new AbortController();
    const execute = t.mock.fn(async () => {
      controller.abort();
      return mmapFailure;
    });
    const provider = new GitRepositoryStatusProvider({ execute });
    await assert.rejects(provider.getStatus("repo", { signal: controller.signal }), {
      name: "AbortError",
    });
    assert.equal(execute.mock.callCount(), 1);
  });

  it("flags a gone upstream only when a committed HEAD has no ahead/behind header", () => {
    const head = "# branch.oid abc123\0# branch.head main\0# branch.upstream origin/main\0";
    assert.deepEqual(parseStatusSnapshot(head).upstream, {
      name: "origin/main",
      ahead: 0,
      behind: 0,
      gone: true,
    });
    assert.deepEqual(parseStatusSnapshot(`${head}# branch.ab +0 -0\0`).upstream, {
      name: "origin/main",
      ahead: 0,
      behind: 0,
    });
    const unborn = "# branch.oid (initial)\0# branch.head main\0# branch.upstream origin/main\0";
    assert.equal(parseStatusSnapshot(unborn).upstream.gone, undefined);
    assert.equal(
      parseStatusSnapshot("# branch.head main\0# branch.upstream origin/main\0").upstream.gone,
      undefined,
    );
  });
});
