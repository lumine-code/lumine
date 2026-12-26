const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");
const fs = require("@lumine-code/fs-plus");
const createGitHostOps = require("../../../src/git/host/operations");
const GitRunner = require("../../../src/git/host/git-runner");
const { discoverRepositoryDescriptorAsync } = require("../../../src/git/git-repository-descriptor");

async function hostDescriptorForPath(filePath) {
  const descriptor = await discoverRepositoryDescriptorAsync(filePath);
  return {
    gitDirectory: descriptor.getPath(),
    workingDirectory: descriptor.getWorkingDirectory(),
    worktreeGitMarker: descriptor.getWorktreeGitMarker(),
    gitDirectoryIdentity: descriptor.getGitDirectoryIdentity(),
    workingDirectoryIdentity: descriptor.getWorkingDirectoryIdentity(),
    commonDirectory: descriptor.getCommonDirectory(),
    commonDirectoryIdentity: descriptor.getCommonDirectoryIdentity(),
  };
}

async function copyRepository() {
  const workingDirectory = globalThis.createTempDirectory("git-host-cli-contract-");
  fs.copySync(
    path.join(__dirname, "../../../spec", "fixtures", "git", "working-dir"),
    workingDirectory,
  );
  fs.renameSync(path.join(workingDirectory, "git.git"), path.join(workingDirectory, ".git"));
  return await hostDescriptorForPath(workingDirectory);
}

describe("git-host system Git contract", () => {
  let descriptor;
  let ops;

  beforeEach(async () => {
    descriptor = await copyRepository();
    fs.writeFileSync(path.join(descriptor.workingDirectory, "a.txt"), "changed\n");
    ops = createGitHostOps(new GitRunner());
  });

  afterEach(() => ops?.[Symbol.dispose]());

  it(
    "runs the complete repository facade through system Git",
    { timeout: Math.max(process.env.CI ? 120000 : 5000, 30_000) },
    async () => {
      const snapshot = await ops.snapshot(
        {
          descriptor,
          request: {
            status: true,
            refs: true,
            includeIgnored: true,
            generations: { status: 1, refs: 1 },
          },
        },
        {},
      );
      assert.equal(snapshot.status.value.initialized, true);
      assert.equal(snapshot.refs.value.initialized, true);

      const diff = await ops.diff(
        {
          descriptor,
          request: {
            from: { type: "commit", revision: "HEAD" },
            to: { type: "worktree" },
            format: "structured",
          },
          maxBytes: 1024 * 1024,
        },
        {},
      );
      assert.ok(diff.files.length > 0);

      const emptyIndexDiff = await ops.diff(
        {
          descriptor,
          request: { from: { type: "empty" }, to: { type: "index" }, format: "structured" },
          maxBytes: 1024 * 1024,
        },
        {},
      );
      assert.ok(emptyIndexDiff.files.length > 0);

      const history = await ops.history(
        { descriptor, request: { revision: "HEAD", limit: 10, skip: 0 } },
        {},
      );
      const head = history[0].sha;
      assert.notEqual(await ops.commit({ descriptor, revision: head }, {}), null);
      assert.equal(await ops.commit({ descriptor, revision: "missing-ref" }, {}), null);
      assert.equal(typeof (await ops.describe({ descriptor }, {})), "string");
      assert.ok(
        (
          await ops.branchesContaining(
            { descriptor, request: { commit: head, showLocal: true, showRemote: true } },
            {},
          )
        ).includes("refs/heads/master"),
      );
      assert.equal(await ops.fileMode({ descriptor, path: "a.txt" }, {}), "100644");
      assert.deepEqual(await ops.submodulePaths({ descriptor }, {}), []);
      assert.deepEqual(
        await ops.readConfig({ descriptor, keys: ["core.repositoryformatversion"] }, {}),
        { "core.repositoryformatversion": "0" },
      );

      const [object] = await ops.readObjects(
        { descriptor, requests: [{ revision: "HEAD", path: "a.txt" }] },
        {},
      );
      assert.equal(object.type, "blob");
      assert.equal(Buffer.isBuffer(object.content), true);
      assert.deepEqual(
        await ops.blame({ descriptor, request: { path: "a.txt", revision: "HEAD" } }, {}),
        [],
      );
      assert.ok(
        (await ops.history(
          {
            descriptor,
            request: { revision: "HEAD", path: "a.txt", limit: 10, skip: 0 },
          },
          {},
        )) instanceof Array,
      );
      assert.deepEqual(
        await ops.lineDiff(
          {
            descriptor,
            relativePosixPath: "a.txt",
            headOid: head,
            text: "changed\n",
            ignoreCrAtEol: false,
          },
          {},
        ),
        [{ oldStart: 1, oldLines: 0, newStart: 1, newLines: 1 }],
      );

      const execution = await ops.exec(
        { workingDirectory: descriptor.workingDirectory, args: ["status"], options: {} },
        {},
      );
      assert.equal(execution.exitCode, 0);
    },
  );

  it("can omit missing baselines while retaining additions to a committed empty file", async () => {
    const { stdout } = await ops.execRepository(
      { descriptor, args: ["rev-parse", "HEAD"], options: {} },
      {},
    );
    const payload = { descriptor, headOid: stdout.trim(), text: "new\n" };
    const addition = { oldStart: 1, oldLines: 0, newStart: 1, newLines: 1 };

    assert.deepEqual(
      await ops.lineDiff(
        { ...payload, relativePosixPath: "missing.txt", skipMissingBaseline: true },
        {},
      ),
      [],
    );
    assert.deepEqual(await ops.lineDiff({ ...payload, relativePosixPath: "missing.txt" }, {}), [
      addition,
    ]);
    assert.deepEqual(
      await ops.lineDiff({ ...payload, relativePosixPath: "a.txt", skipMissingBaseline: true }, {}),
      [addition],
    );
  });

  it("reads refs and an empty status from a bare repository", async () => {
    const gitDirectory = globalThis.createTempDirectory("git-host-bare-");
    const runner = new GitRunner();
    await runner.run(["init", "--bare", "--initial-branch=main"], gitDirectory);
    const bareOps = createGitHostOps(runner);
    const bareDescriptor = await hostDescriptorForPath(gitDirectory);

    const snapshot = await bareOps.snapshot(
      {
        descriptor: bareDescriptor,
        request: {
          status: true,
          refs: true,
          generations: { status: 3, refs: 4 },
        },
      },
      {},
    );

    assert.partialDeepStrictEqual(snapshot.status.value, {
      generation: 3,
      initialized: true,
      files: [],
      head: { name: "main", unborn: true },
    });
    assert.partialDeepStrictEqual(snapshot.refs.value, {
      generation: 4,
      initialized: true,
      head: { name: "main", unborn: true },
    });
  });

  it("compares both baselines through real Git while the index changes with the same status", async () => {
    const filePath = path.join(descriptor.workingDirectory, "a.txt");
    const run = (args) => ops.execRepository({ descriptor, args, options: {} }, {});
    const snapshot = (knownFingerprint) =>
      ops.snapshot(
        {
          descriptor,
          request: {
            status: true,
            refs: false,
            knownFingerprints: { status: knownFingerprint },
          },
        },
        {},
      );
    await run(["add", "--", "a.txt"]);
    fs.writeFileSync(filePath, "working\n");
    const first = await snapshot();
    const entry = first.status.value.files.find(({ path: filePath }) => filePath === "a.txt");
    assert.equal(entry.indexStatus, "M");
    assert.equal(entry.worktreeStatus, "M");
    const payload = { descriptor, relativePosixPath: "a.txt", text: "changed\nunsaved\n" };

    assert.deepEqual(
      await ops.lineDiff({ ...payload, base: "index", baselineOid: entry.indexBlobOid }, {}),
      [{ oldStart: 2, oldLines: 0, newStart: 2, newLines: 1 }],
    );
    assert.deepEqual(
      await ops.lineDiff({ ...payload, base: "head", baselineOid: entry.headBlobOid }, {}),
      [{ oldStart: 1, oldLines: 0, newStart: 1, newLines: 2 }],
    );

    fs.writeFileSync(filePath, "new staged\n");
    await run(["add", "--", "a.txt"]);
    fs.writeFileSync(filePath, "working\n");
    const second = await snapshot(first.status.fingerprint);
    assert.equal(second.status.unchanged, false);
    const nextEntry = second.status.value.files.find(({ path: filePath }) => filePath === "a.txt");
    assert.equal(nextEntry.indexStatus, "M");
    assert.equal(nextEntry.worktreeStatus, "M");
    assert.notEqual(nextEntry.indexBlobOid, entry.indexBlobOid);
    assert.deepEqual(
      await ops.lineDiff({ ...payload, base: "index", baselineOid: nextEntry.indexBlobOid }, {}),
      [{ oldStart: 1, oldLines: 1, newStart: 1, newLines: 2 }],
    );
  });
});
