const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const temporaryDirectory = require("../../helpers/temp-directory");
const SystemGitService = require("../../../src/git/host/system-git-service");
const {
  assertRepositoryDescriptorAvailableAsync,
  ERR_GIT_REPOSITORY_UNAVAILABLE,
} = require("../../../src/git/git-repository-descriptor");
const { canonicalConfigKey, parseBatchObjects, DEFER_REPOSITORY_READ_POSTFLIGHT } =
  SystemGitService;

function filesystemIdentity(filePath) {
  const stats = fs.statSync(filePath, { bigint: true });
  return { device: String(stats.dev), inode: String(stats.ino) };
}

function completeDescriptor(gitDirectory, workingDirectory, worktreeGitMarker) {
  return {
    gitDirectory,
    workingDirectory,
    worktreeGitMarker,
    gitDirectoryIdentity: filesystemIdentity(gitDirectory),
    workingDirectoryIdentity: workingDirectory ? filesystemIdentity(workingDirectory) : null,
    commonDirectory: gitDirectory,
    commonDirectoryIdentity: filesystemIdentity(gitDirectory),
  };
}

function createDirectoryMarkerDescriptor(
  t,
  workingDirectory = temporaryDirectory(t, "git-service-repo-"),
) {
  const gitDirectory = path.join(workingDirectory, ".git");
  fs.mkdirSync(gitDirectory, { recursive: true });
  workingDirectory = fs.realpathSync.native(workingDirectory);
  const canonicalGitDirectory = fs.realpathSync.native(gitDirectory);
  return completeDescriptor(canonicalGitDirectory, workingDirectory, {
    path: path.join(workingDirectory, ".git"),
    kind: "directory",
  });
}

function writeGitMetadata(directory) {
  fs.writeFileSync(path.join(directory, "HEAD"), "ref: refs/heads/main\n");
  fs.mkdirSync(path.join(directory, "objects"));
  fs.mkdirSync(path.join(directory, "refs"));
}

function createGitfileDescriptor(t) {
  const rootDirectory = temporaryDirectory(t, "git-service-gitfile-");
  const workingDirectory = path.join(rootDirectory, "worktree");
  const gitDirectory = path.join(rootDirectory, "repository.git");
  const markerPath = path.join(workingDirectory, ".git");
  fs.mkdirSync(workingDirectory);
  fs.mkdirSync(gitDirectory);
  fs.writeFileSync(markerPath, `gitdir: ${path.relative(workingDirectory, gitDirectory)}\n`);
  const canonicalWorkingDirectory = fs.realpathSync.native(workingDirectory);
  const canonicalGitDirectory = fs.realpathSync.native(gitDirectory);
  const canonicalMarkerPath = path.join(canonicalWorkingDirectory, ".git");
  return {
    descriptor: completeDescriptor(canonicalGitDirectory, canonicalWorkingDirectory, {
      path: canonicalMarkerPath,
      kind: "gitfile",
    }),
    markerPath: canonicalMarkerPath,
    rootDirectory: fs.realpathSync.native(rootDirectory),
  };
}

function createBareDescriptor(t) {
  const gitDirectory = temporaryDirectory(t, "git-service-bare-");
  return completeDescriptor(fs.realpathSync.native(gitDirectory), null, null);
}

describe("SystemGitService", () => {
  it("parses binary cat-file batches and missing objects", () => {
    const content = Buffer.from([0, 10, 255]);
    const output = Buffer.concat([
      Buffer.from("abc blob 3\n"),
      content,
      Buffer.from("\nmissing missing\n"),
    ]);

    const objects = parseBatchObjects(output, 2);
    assert.equal(objects[0].oid, "abc");
    assert.equal(objects[0].type, "blob");
    assert.equal(Buffer.compare(objects[0].content, content), 0);
    assert.equal(objects[1], null);
  });

  it("normalizes section and variable case without folding subsection names", async (t) => {
    assert.equal(canonicalConfigKey("Remote.Origin.URL"), "remote.Origin.url");
    assert.equal(canonicalConfigKey("remote.origin.url"), "remote.origin.url");

    const service = new SystemGitService({
      runner: {
        run: async () => "remote.Origin.url\nupper\0remote.origin.url\nlower\0",
      },
    });
    const descriptor = createDirectoryMarkerDescriptor(t);
    assert.deepEqual(
      await service.readConfig(descriptor, [
        "REMOTE.Origin.URL",
        "remote.origin.url",
        "missing.value",
      ]),
      {
        "REMOTE.Origin.URL": "upper",
        "remote.origin.url": "lower",
        "missing.value": null,
      },
    );
  });

  it("distinguishes valueless configuration entries from missing keys", async (t) => {
    const service = new SystemGitService({
      runner: {
        run: async () => "feature.enabled\0feature.disabled\nfalse\0feature.empty\n\0",
      },
    });

    assert.deepEqual(
      await service.readConfig(createDirectoryMarkerDescriptor(t), [
        "FEATURE.ENABLED",
        "feature.disabled",
        "feature.empty",
        "feature.missing",
      ]),
      {
        "FEATURE.ENABLED": "",
        "feature.disabled": "false",
        "feature.empty": "",
        "feature.missing": null,
      },
    );
  });

  it("uses the resolved commit id when reading changed files", async (t) => {
    const resolved = "a".repeat(40);
    const parent = "b".repeat(40);
    const service = new SystemGitService({ runner: {} });
    service.historyProvider = {
      getLog: t.mock.fn(async () =>
        [
          resolved,
          parent,
          "Author",
          "author@example.com",
          "2026-09-04T10:00:00Z",
          "Committer",
          "committer@example.com",
          "2026-09-04T10:00:00Z",
          "subject",
          "",
          "",
        ].join("\0"),
      ),
      getNameStatus: t.mock.fn(async () => ""),
    };
    const descriptor = createDirectoryMarkerDescriptor(t);

    await service.commit(descriptor, { revision: "HEAD" }, {});

    const [workingDirectory, revision, options] =
      service.historyProvider.getNameStatus.mock.calls.at(-1).arguments;
    assert.equal(workingDirectory, descriptor.workingDirectory);
    assert.equal(revision, resolved);
    assert.equal(options.parent, parent);
  });

  it("uses the portable line-delimited batch protocol", async (t) => {
    const runner = {
      runResult: t.mock.fn(async () => ({
        exitCode: 0,
        stdout: Buffer.from("abc blob 3\nraw\n"),
      })),
    };
    const service = new SystemGitService({ runner });

    const [object] = await service.readObjects(createBareDescriptor(t), [{ oid: "abc" }], {});

    assert.equal(object.content.toString(), "raw");
    assert.deepEqual(runner.runResult.mock.calls.at(-1).arguments[0], ["cat-file", "--batch"]);
    assert.equal(runner.runResult.mock.calls.at(-1).arguments[2].stdin, "abc\n");
  });

  it("spells stage zero explicitly for index paths", async (t) => {
    const runner = {
      runResult: t.mock.fn(async () => ({
        exitCode: 0,
        stdout: Buffer.from("abc blob 3\nraw\n"),
      })),
    };
    const service = new SystemGitService({ runner });

    await service.readObjects(
      createDirectoryMarkerDescriptor(t),
      [{ source: "index", path: "1:file.txt" }],
      {},
    );

    assert.equal(runner.runResult.mock.calls.at(-1).arguments[2].stdin, ":0:1:file.txt\n");
  });

  it("adds cached submodule paths to status snapshots in the worker", async (t) => {
    const workingDirectory = temporaryDirectory(t, "git-status-submodules-");
    fs.writeFileSync(
      path.join(workingDirectory, ".gitmodules"),
      '[submodule "module"]\n\tpath = vendor/module\n\turl = ../module.git\n',
    );
    const runner = {
      run: t.mock.fn(async () => "# branch.oid abc\0# branch.head main\0"),
      runResult: t.mock.fn(async () => ({
        exitCode: 0,
        stdout: "submodule.module.path\nvendor/module\0",
      })),
    };
    const service = new SystemGitService({ runner });
    const descriptor = createDirectoryMarkerDescriptor(t, workingDirectory);

    const first = await service.snapshot(descriptor, {
      status: true,
      refs: false,
      generations: { status: 1 },
    });
    const second = await service.snapshot(descriptor, {
      status: true,
      refs: false,
      generations: { status: 2 },
    });

    assert.deepEqual(first.status.value.submodulePaths, ["vendor/module"]);
    assert.deepEqual(second.status.value.submodulePaths, ["vendor/module"]);
    assert.equal(runner.runResult.mock.callCount(), 1);
  });

  it("passes one exact validated descriptor to every command in a logical snapshot", async (t) => {
    const descriptor = createDirectoryMarkerDescriptor(t);
    fs.writeFileSync(
      path.join(descriptor.workingDirectory, ".gitmodules"),
      '[submodule "module"]\n\tpath = vendor/module\n',
    );
    const validatedDescriptor = Object.freeze({
      ...descriptor,
      worktreeGitMarker: Object.freeze({ ...descriptor.worktreeGitMarker }),
    });
    const assertRepositoryDescriptorAvailable = t.mock.fn(async () => validatedDescriptor);
    const runner = {
      run: t.mock.fn(async (args) => {
        if (args[0] === "status") {
          return "# branch.oid (initial)\0# branch.head main\0";
        }
        if (args[0] === "symbolic-ref") return "refs/heads/main\n";
        return "";
      }),
      runResult: t.mock.fn(async () => ({
        exitCode: 1,
        stdout: "",
      })),
    };
    const service = new SystemGitService({
      runner,
      assertRepositoryDescriptorAvailable,
    });

    await service.snapshot(descriptor, {
      status: true,
      refs: true,
      generations: { status: 1, refs: 1 },
    });

    assert.equal(assertRepositoryDescriptorAvailable.mock.callCount(), 2);
    assert.deepEqual(
      assertRepositoryDescriptorAvailable.mock.calls
        .map((call) => call.arguments)
        .map(([, options]) => options.operation),
      ["snapshot", "snapshot"],
    );
    const commandCalls = [
      ...runner.run.mock.calls.map((call) => call.arguments),
      ...runner.runResult.mock.calls.map((call) => call.arguments),
    ];
    assert.ok(commandCalls.length > 1);
    for (const [, workingDirectory, options] of commandCalls) {
      assert.equal(workingDirectory, descriptor.workingDirectory);
      assert.equal(options.repositoryDescriptor, validatedDescriptor);
    }
  });

  it("can reuse a large status only after Git returns the same complete result", async (t) => {
    const descriptor = createDirectoryMarkerDescriptor(t);
    writeGitMetadata(descriptor.gitDirectory);
    const files = Array.from(
      { length: 3000 },
      (_, i) => "? app/large-package/entry-" + i + ".js\0",
    );
    let output = files.join("");
    const run = t.mock.fn(async () => output);
    const service = new SystemGitService({ runner: { run } });
    t.after(() => service.dispose());
    const read = async (known, includeIgnored = false) =>
      (
        await service.snapshot(descriptor, {
          status: true,
          refs: false,
          includeIgnored,
          knownFingerprints: { status: known },
          generations: { status: run.mock.callCount() + 1 },
        })
      ).status;

    const first = await read();
    assert.equal(first.value.files.length, files.length);
    assert.deepEqual(await read(first.fingerprint), {
      fingerprint: first.fingerprint,
      unchanged: true,
    });
    const copy = await read();
    assert.equal(copy.unchanged, false);
    assert.equal(copy.value.generation, 3);
    assert.equal(copy.fingerprint, first.fingerprint);

    const ignored = await read(first.fingerprint, true);
    assert.equal(ignored.unchanged, false);
    assert.equal(ignored.value.includesIgnored, true);
    t.mock.method(service, "cachedSubmodulePaths", async () => ["submodule"]);
    const changed = await read(ignored.fingerprint, true);
    assert.equal(changed.unchanged, false);
    assert.deepEqual(changed.value.submodulePaths, ["submodule"]);
    output = files.toReversed().join("");
    assert.equal((await read(changed.fingerprint, true)).unchanged, true);

    output = output.replace("entry-0.js", "moved-0.js");
    const moved = await read(changed.fingerprint, true);
    assert.equal(moved.unchanged, false);
    assert.ok(moved.value.files.some((entry) => entry.path.endsWith("moved-0.js")));
    output += "invalid record\0";
    await assert.rejects(read(moved.fingerprint, true), /Unsupported Git status record/);
    assert.equal(run.mock.callCount(), 8);
  });

  it("changes the status fingerprint when index content changes with the same status", async (t) => {
    const descriptor = createDirectoryMarkerDescriptor(t);
    const head = "a".repeat(40);
    let index = "b".repeat(40);
    const runner = {
      run: async () =>
        `# branch.oid ${head}\0# branch.head main\0` +
        `1 MM N... 100644 100644 100644 ${head} ${index} file.txt\0`,
    };
    const service = new SystemGitService({ runner });
    const request = { status: true, refs: false };
    const first = await service.snapshot(descriptor, request);
    index = "c".repeat(40);
    const second = await service.snapshot(descriptor, {
      ...request,
      knownFingerprints: { status: first.status.fingerprint },
    });

    assert.equal(second.status.unchanged, false);
    assert.notEqual(second.status.fingerprint, first.status.fingerprint);
    assert.equal(second.status.value.files[0].indexBlobOid, index);
    const unchanged = await service.snapshot(descriptor, {
      ...request,
      knownFingerprints: { status: second.status.fingerprint },
      generations: { status: 5 },
    });
    assert.equal(unchanged.status.unchanged, true);
  });

  it("lets git-host defer a read postflight without changing direct read validation", async (t) => {
    const descriptor = createDirectoryMarkerDescriptor(t);
    const assertRepositoryDescriptorAvailable = t.mock.fn(async () => descriptor);
    const runner = {
      run: t.mock.fn(async () => "core.filemode\ntrue\0"),
    };
    const service = new SystemGitService({ runner, assertRepositoryDescriptorAvailable });

    await service.readConfig(descriptor, ["core.filemode"], {
      [DEFER_REPOSITORY_READ_POSTFLIGHT]: true,
    });
    assert.equal(
      assertRepositoryDescriptorAvailable.mock.callCount(),
      1,
      "the worker owns the deferred publication postflight",
    );

    await service.readConfig(descriptor, ["core.filemode"]);
    assert.equal(
      assertRepositoryDescriptorAvailable.mock.callCount(),
      3,
      "direct service reads retain preflight and postflight",
    );
  });

  it("rejects a read when its gitfile is retargeted before publication", async (t) => {
    const { descriptor, markerPath, rootDirectory } = createGitfileDescriptor(t);
    const otherGitDirectory = path.join(rootDirectory, "other.git");
    fs.mkdirSync(otherGitDirectory);
    const assertRepositoryDescriptorAvailable = t.mock.fn(assertRepositoryDescriptorAvailableAsync);
    const runner = {
      run: t.mock.fn(async () => {
        fs.writeFileSync(
          markerPath,
          `gitdir: ${path.relative(descriptor.workingDirectory, otherGitDirectory)}\n`,
        );
        return "core.filemode\ntrue\0";
      }),
    };
    const service = new SystemGitService({
      runner,
      assertRepositoryDescriptorAvailable,
    });

    let error;
    try {
      await service.readConfig(descriptor, ["core.filemode"]);
    } catch (caughtError) {
      error = caughtError;
    }

    assert.notEqual(runner.run.mock.callCount(), 0);
    assert.equal(assertRepositoryDescriptorAvailable.mock.callCount(), 2);
    assert.equal(error.code, ERR_GIT_REPOSITORY_UNAVAILABLE);
    assert.equal(error.reason, "worktree-marker-mismatch");
    assert.equal(error.operation, "readConfig");
    assert.equal(path.normalize(error.gitDirectory), descriptor.gitDirectory);
    assert.equal(path.normalize(error.workingDirectory), descriptor.workingDirectory);
  });

  it("classifies a command failure as unavailable when the repository moved", async (t) => {
    const { descriptor, markerPath } = createGitfileDescriptor(t);
    const originalError = new Error("Git command failed");
    const assertRepositoryDescriptorAvailable = t.mock.fn(assertRepositoryDescriptorAvailableAsync);
    const runner = {
      run: t.mock.fn(async () => {
        fs.unlinkSync(markerPath);
        throw originalError;
      }),
    };
    const service = new SystemGitService({
      runner,
      assertRepositoryDescriptorAvailable,
    });

    let error;
    try {
      await service.readConfig(descriptor, ["core.filemode"]);
    } catch (caughtError) {
      error = caughtError;
    }

    assert.equal(assertRepositoryDescriptorAvailable.mock.callCount(), 2);
    assert.notEqual(error, originalError);
    assert.equal(error.code, ERR_GIT_REPOSITORY_UNAVAILABLE);
    assert.equal(error.reason, "worktree-marker-missing");
    assert.equal(error.operation, "readConfig");
  });

  it("preserves a cancelled read instead of reclassifying a subsequent repository move", async (t) => {
    const { descriptor, markerPath } = createGitfileDescriptor(t);
    const controller = new AbortController();
    const cancellation = Object.assign(new Error("read cancelled"), {
      name: "AbortError",
      code: "ABORT_ERR",
    });
    const assertRepositoryDescriptorAvailable = t.mock.fn(assertRepositoryDescriptorAvailableAsync);
    const runner = {
      run: t.mock.fn(async () => {
        controller.abort(cancellation);
        fs.unlinkSync(markerPath);
        throw controller.signal.reason;
      }),
    };
    const service = new SystemGitService({ runner, assertRepositoryDescriptorAvailable });

    await assert.rejects(
      service.readConfig(descriptor, ["core.filemode"], { signal: controller.signal }),
      (thrown) => thrown === cancellation,
    );
    assert.equal(assertRepositoryDescriptorAvailable.mock.callCount(), 1);
  });

  it("classifies partial Git metadata removal as unavailable before the directory disappears", async (t) => {
    const descriptor = createDirectoryMarkerDescriptor(t);
    writeGitMetadata(descriptor.gitDirectory);
    const originalError = new Error("Git status failed: fatal: not a git repository");
    const runner = {
      run: t.mock.fn(async () => {
        fs.unlinkSync(path.join(descriptor.gitDirectory, "HEAD"));
        throw originalError;
      }),
    };
    const service = new SystemGitService({ runner });

    await assert.rejects(service.readConfig(descriptor, ["core.filemode"]), {
      code: ERR_GIT_REPOSITORY_UNAVAILABLE,
      reason: "git-metadata-missing",
      operation: "readConfig",
    });
    assert.equal(fs.statSync(descriptor.gitDirectory).isDirectory(), true);
  });

  it("preserves a Git failure when its required repository metadata is intact", async (t) => {
    const descriptor = createDirectoryMarkerDescriptor(t);
    writeGitMetadata(descriptor.gitDirectory);
    const originalError = new Error("Git config failed: invalid key");
    const runner = {
      run: t.mock.fn(async () => {
        throw originalError;
      }),
    };
    const service = new SystemGitService({ runner });

    await assert.rejects(
      service.readConfig(descriptor, ["invalid key"]),
      (thrown) => thrown === originalError,
    );
  });

  it("does not turn a successful repository mutation into a later move failure", async (t) => {
    const { descriptor, markerPath } = createGitfileDescriptor(t);
    const assertRepositoryDescriptorAvailable = t.mock.fn(assertRepositoryDescriptorAvailableAsync);
    const result = { exitCode: 0, stdout: "", stderr: "" };
    const runner = {
      runResult: t.mock.fn(async () => {
        fs.unlinkSync(markerPath);
        return result;
      }),
    };
    const service = new SystemGitService({
      runner,
      assertRepositoryDescriptorAvailable,
    });

    const actual = await service.execRepository({
      descriptor,
      args: ["config", "core.filemode", "true"],
    });
    assert.deepEqual(actual, result);

    assert.equal(assertRepositoryDescriptorAvailable.mock.callCount(), 1);
  });

  it("rejects only waiting writes to the same metadata after an unverified stop", async (t) => {
    const descriptor = createDirectoryMarkerDescriptor(t);
    const linked = {
      ...createDirectoryMarkerDescriptor(t),
      commonDirectory: descriptor.commonDirectory,
    };
    const other = createDirectoryMarkerDescriptor(t);
    const active = Promise.withResolvers();
    const success = { exitCode: 0, stdout: "", stderr: "" };
    const runResult = t.mock.fn(async ([command]) =>
      command === "commit" ? active.promise : success,
    );
    const service = new SystemGitService({
      runner: { runResult },
      assertRepositoryDescriptorAvailable: async (target) => target,
    });
    const initial = service.execRepository({ descriptor, args: ["commit"] });
    const waiting = [
      service.execRepository({ descriptor, args: ["update-index"] }),
      service.performOperation({ descriptor: linked, name: "stageFiles", args: [["a.txt"]] }),
    ];
    await Promise.resolve(
      service.execRepository({ descriptor: other, args: ["add", "b.txt"] }),
    ).then((result) => assert.deepEqual(result, success));
    await Promise.resolve(
      service.execRepository({ descriptor, args: ["status"], options: { repositoryRead: true } }),
    ).then((result) => assert.deepEqual(result, success));

    const failure = Object.assign(new Error("Unable to verify the command's process tree."), {
      code: "ABORT_ERR",
      terminationUnverified: true,
    });
    active.reject(failure);
    await assert.rejects(initial, (thrown) => thrown === failure);
    for (const queued of waiting) {
      await assert.rejects(queued, {
        code: "ERR_GIT_HOST_UNVERIFIED_TERMINATION",
        outcome: "not-started",
        retriable: false,
        cause: failure,
      });
    }
    assert.equal(runResult.mock.callCount(), 3);
    await Promise.resolve(
      service.execRepository({ descriptor: linked, args: ["add", "a.txt"] }),
    ).then((result) => assert.deepEqual(result, success));
    assert.equal(runResult.mock.callCount(), 4);
  });

  it("lets a queued write proceed after ordinary cancellation", async (t) => {
    const descriptor = createDirectoryMarkerDescriptor(t);
    const failure = Object.assign(new Error("Cancelled"), { code: "ABORT_ERR" });
    const success = { exitCode: 0, stdout: "", stderr: "" };
    const runner = {
      runResult: async ([command]) => {
        if (command === "commit") throw failure;
        return success;
      },
    };
    const service = new SystemGitService({ runner });
    const initial = service.execRepository({ descriptor, args: ["commit"] });
    const next = service.execRepository({ descriptor, args: ["add", "a.txt"] });
    await assert.rejects(initial, (thrown) => thrown === failure);
    await Promise.resolve(next).then((result) => assert.deepEqual(result, success));
  });

  it("postvalidates a repository read used inside a composite mutation", async (t) => {
    const { descriptor, markerPath } = createGitfileDescriptor(t);
    const result = { exitCode: 0, stdout: "100644 abc 0\tfile.txt\n", stderr: "" };
    const runner = {
      runResult: t.mock.fn(async () => {
        fs.unlinkSync(markerPath);
        return result;
      }),
    };
    const service = new SystemGitService({ runner });

    await assert.rejects(
      service.execRepository({
        descriptor,
        args: ["ls-files", "-s", "--", "file.txt"],
        options: { repositoryRead: true },
      }),
      {
        code: ERR_GIT_REPOSITORY_UNAVAILABLE,
        operation: "execRepository",
      },
    );
  });

  it("reinspects a failed repository mutation and reports a concurrent move", async (t) => {
    const { descriptor, markerPath } = createGitfileDescriptor(t);
    const assertRepositoryDescriptorAvailable = t.mock.fn(assertRepositoryDescriptorAvailableAsync);
    const commandError = new Error("Git command failed");
    const runner = {
      runResult: t.mock.fn(async () => {
        fs.unlinkSync(markerPath);
        throw commandError;
      }),
    };
    const service = new SystemGitService({ runner, assertRepositoryDescriptorAvailable });

    await assert.rejects(
      service.execRepository({ descriptor, args: ["update-index", "--refresh"] }),
      {
        code: ERR_GIT_REPOSITORY_UNAVAILABLE,
        reason: "worktree-marker-missing",
        operation: "repository-command",
      },
    );

    assert.equal(assertRepositoryDescriptorAvailable.mock.callCount(), 2);
  });

  it("does not invoke a mutation command when descriptor preflight fails", async (t) => {
    const { descriptor, markerPath } = createGitfileDescriptor(t);
    fs.unlinkSync(markerPath);
    const runner = {
      runResult: t.mock.fn(),
    };
    const service = new SystemGitService({ runner });

    await assert.rejects(
      service.execRepository({ descriptor, args: ["update-index", "--refresh"] }),
      {
        code: ERR_GIT_REPOSITORY_UNAVAILABLE,
        reason: "worktree-marker-missing",
      },
    );

    assert.equal(runner.runResult.mock.callCount(), 0);
  });

  it("binds repository commands while keeping raw execution unbound", async (t) => {
    const descriptor = createDirectoryMarkerDescriptor(t);
    const validatedDescriptor = Object.freeze({ ...descriptor });
    const runner = {
      runResult: t.mock.fn(async () => ({ exitCode: 0 })),
      runRawResult: t.mock.fn(async () => ({ exitCode: 0 })),
    };
    const service = new SystemGitService({
      runner,
      assertRepositoryDescriptorAvailable: async () => validatedDescriptor,
    });

    await service.execRepository({ descriptor, args: ["update-index", "--refresh"] });
    await service.exec({
      workingDirectory: descriptor.workingDirectory,
      args: ["status"],
      raw: true,
    });

    assert.equal(
      runner.runResult.mock.calls.at(-1).arguments[2].repositoryDescriptor,
      validatedDescriptor,
    );
    assert.equal(
      runner.runRawResult.mock.calls.at(-1).arguments[2].repositoryDescriptor,
      undefined,
    );
  });

  it("does not replace command output when repository postflight fails", async (t) => {
    const { descriptor, markerPath } = createGitfileDescriptor(t);
    const destinationDirectory = temporaryDirectory(t, "git-repository-output-");
    const destinationPath = path.join(destinationDirectory, "file.txt");
    fs.writeFileSync(destinationPath, "original");
    const runner = {
      runResult: t.mock.fn(async () => {
        fs.unlinkSync(markerPath);
        return {
          exitCode: 0,
          stdout: Buffer.from("replacement"),
          stderr: "",
        };
      }),
    };
    const service = new SystemGitService({ runner });

    await assert.rejects(
      service.writeRepositoryCommandOutput({
        descriptor,
        args: ["cat-file", "blob", "abc"],
        destinationPath,
      }),
      {
        code: ERR_GIT_REPOSITORY_UNAVAILABLE,
        reason: "worktree-marker-missing",
      },
    );

    assert.equal(fs.readFileSync(destinationPath, "utf8"), "original");
    assert.deepEqual(fs.readdirSync(destinationDirectory), ["file.txt"]);
  });

  it("classifies an output write failure after a worktree move as unavailable", async (t) => {
    const parent = temporaryDirectory(t, "git-service-move-");
    const descriptor = createDirectoryMarkerDescriptor(t, path.join(parent, "checkout"));
    const movedDirectory = `${descriptor.workingDirectory}-moved`;
    const destinationPath = path.join(descriptor.workingDirectory, "file.txt");
    const runner = {
      runResult: t.mock.fn(async () => {
        fs.renameSync(descriptor.workingDirectory, movedDirectory);
        return {
          exitCode: 0,
          stdout: Buffer.from("replacement"),
          stderr: "",
        };
      }),
    };
    const service = new SystemGitService({ runner });

    try {
      await assert.rejects(
        service.writeRepositoryCommandOutput({
          descriptor,
          args: ["cat-file", "blob", "abc"],
          destinationPath,
        }),
        {
          code: ERR_GIT_REPOSITORY_UNAVAILABLE,
          reason: "working-directory-missing",
        },
      );
    } finally {
      if (fs.existsSync(movedDirectory)) {
        fs.renameSync(movedDirectory, descriptor.workingDirectory);
      }
    }
  });

  it("writes command output before returning across IPC", async (t) => {
    const runner = {
      runResult: t.mock.fn(async () => ({
        exitCode: 0,
        stdout: Buffer.from("contents"),
        stderr: "",
      })),
    };
    const service = new SystemGitService({ runner });
    const descriptor = createDirectoryMarkerDescriptor(t);
    const destinationPath = path.join(temporaryDirectory(t, "git-output-"), "file.txt");

    const result = await service.writeRepositoryCommandOutput(
      {
        descriptor,
        args: ["cat-file", "blob", "abc"],
        destinationPath,
      },
      {},
    );

    assert.deepEqual(result, { exitCode: 0, stderr: "" });
    assert.equal(fs.readFileSync(destinationPath, "utf8"), "contents");
  });

  it("keeps the previous destination when an output write is cancelled", async (t) => {
    const runner = {
      runResult: t.mock.fn(async () => ({
        exitCode: 0,
        stdout: Buffer.from("replacement"),
        stderr: "",
      })),
    };
    const service = new SystemGitService({ runner });
    const descriptor = createDirectoryMarkerDescriptor(t);
    const directoryPath = temporaryDirectory(t, "git-cancelled-output-");
    const destinationPath = path.join(directoryPath, "file.txt");
    fs.writeFileSync(destinationPath, "original");
    const controller = new AbortController();
    const writeFile = fs.promises.writeFile.bind(fs.promises);
    t.mock.method(fs.promises, "writeFile", async (...args) => {
      await writeFile(...args);
      controller.abort();
    });

    await assert.rejects(
      service.writeRepositoryCommandOutput(
        {
          descriptor,
          args: ["cat-file", "blob", "abc"],
          destinationPath,
        },
        { signal: controller.signal },
      ),
    );

    assert.equal(fs.readFileSync(destinationPath, "utf8"), "original");
    assert.deepEqual(fs.readdirSync(directoryPath), ["file.txt"]);
  });

  it("uses a bounded temporary basename for a long destination name", async (t) => {
    const runner = {
      runResult: t.mock.fn(async () => ({
        exitCode: 0,
        stdout: Buffer.from("contents"),
        stderr: "",
      })),
    };
    const service = new SystemGitService({ runner });
    const descriptor = createDirectoryMarkerDescriptor(t);
    const directoryPath = temporaryDirectory(t, "git-long-output-name-");
    const destinationPath = path.join(directoryPath, `${"x".repeat(220)}.txt`);

    await service.writeRepositoryCommandOutput(
      {
        descriptor,
        args: ["cat-file", "blob", "abc"],
        destinationPath,
      },
      {},
    );

    assert.equal(fs.readFileSync(destinationPath, "utf8"), "contents");
    assert.deepEqual(fs.readdirSync(directoryPath), [path.basename(destinationPath)]);
  });
});
