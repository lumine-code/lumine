const fs = require("fs");
const path = require("path");
const temp = require("@lumine-code/fs-temp").track();
const SystemGitService = require("../src/system-git-service");
const {
  assertRepositoryDescriptorAvailableAsync,
  ERR_GIT_REPOSITORY_UNAVAILABLE,
} = require("../src/git-repository-descriptor");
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

function createDirectoryMarkerDescriptor(workingDirectory = temp.mkdirSync("git-service-repo-")) {
  const gitDirectory = path.join(workingDirectory, ".git");
  fs.mkdirSync(gitDirectory, { recursive: true });
  workingDirectory = fs.realpathSync.native(workingDirectory);
  const canonicalGitDirectory = fs.realpathSync.native(gitDirectory);
  return completeDescriptor(canonicalGitDirectory, workingDirectory, {
    path: path.join(workingDirectory, ".git"),
    kind: "directory",
  });
}

function createGitfileDescriptor() {
  const rootDirectory = temp.mkdirSync("git-service-gitfile-");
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

function createBareDescriptor() {
  const gitDirectory = temp.mkdirSync("git-service-bare-");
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
    expect(objects[0].oid).toBe("abc");
    expect(objects[0].type).toBe("blob");
    expect(Buffer.compare(objects[0].content, content)).toBe(0);
    expect(objects[1]).toBeNull();
  });

  it("normalizes section and variable case without folding subsection names", async () => {
    expect(canonicalConfigKey("Remote.Origin.URL")).toBe("remote.Origin.url");
    expect(canonicalConfigKey("remote.origin.url")).toBe("remote.origin.url");

    const service = new SystemGitService({
      runner: {
        run: async () => "remote.Origin.url\nupper\0remote.origin.url\nlower\0",
      },
    });
    const descriptor = createDirectoryMarkerDescriptor();
    expect(
      await service.readConfig(descriptor, [
        "REMOTE.Origin.URL",
        "remote.origin.url",
        "missing.value",
      ]),
    ).toEqual({
      "REMOTE.Origin.URL": "upper",
      "remote.origin.url": "lower",
      "missing.value": null,
    });
  });

  it("distinguishes valueless configuration entries from missing keys", async () => {
    const service = new SystemGitService({
      runner: {
        run: async () => "feature.enabled\0feature.disabled\nfalse\0feature.empty\n\0",
      },
    });

    expect(
      await service.readConfig(createDirectoryMarkerDescriptor(), [
        "FEATURE.ENABLED",
        "feature.disabled",
        "feature.empty",
        "feature.missing",
      ]),
    ).toEqual({
      "FEATURE.ENABLED": "",
      "feature.disabled": "false",
      "feature.empty": "",
      "feature.missing": null,
    });
  });

  it("uses the resolved commit id when reading changed files", async () => {
    const resolved = "a".repeat(40);
    const parent = "b".repeat(40);
    const service = new SystemGitService({ runner: {} });
    service.historyProvider = {
      getLog: jasmine
        .createSpy("getLog")
        .and.resolveTo(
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
      getNameStatus: jasmine.createSpy("getNameStatus").and.resolveTo(""),
    };
    const descriptor = createDirectoryMarkerDescriptor();

    await service.commit(descriptor, { revision: "HEAD" }, {});

    const [workingDirectory, revision, options] =
      service.historyProvider.getNameStatus.calls.mostRecent().args;
    expect(workingDirectory).toBe(descriptor.workingDirectory);
    expect(revision).toBe(resolved);
    expect(options.parent).toBe(parent);
  });

  it("uses the portable line-delimited batch protocol", async () => {
    const runner = {
      runResult: jasmine.createSpy("runResult").and.resolveTo({
        exitCode: 0,
        stdout: Buffer.from("abc blob 3\nraw\n"),
      }),
    };
    const service = new SystemGitService({ runner });

    const [object] = await service.readObjects(createBareDescriptor(), [{ oid: "abc" }], {});

    expect(object.content.toString()).toBe("raw");
    expect(runner.runResult.calls.mostRecent().args[0]).toEqual(["cat-file", "--batch"]);
    expect(runner.runResult.calls.mostRecent().args[2].stdin).toBe("abc\n");
  });

  it("spells stage zero explicitly for index paths", async () => {
    const runner = {
      runResult: jasmine.createSpy("runResult").and.resolveTo({
        exitCode: 0,
        stdout: Buffer.from("abc blob 3\nraw\n"),
      }),
    };
    const service = new SystemGitService({ runner });

    await service.readObjects(
      createDirectoryMarkerDescriptor(),
      [{ source: "index", path: "1:file.txt" }],
      {},
    );

    expect(runner.runResult.calls.mostRecent().args[2].stdin).toBe(":0:1:file.txt\n");
  });

  it("adds cached submodule paths to status snapshots in the worker", async () => {
    const workingDirectory = temp.mkdirSync("git-status-submodules-");
    fs.writeFileSync(
      path.join(workingDirectory, ".gitmodules"),
      '[submodule "module"]\n\tpath = vendor/module\n\turl = ../module.git\n',
    );
    const runner = {
      run: jasmine.createSpy("run").and.resolveTo("# branch.oid abc\0# branch.head main\0"),
      runResult: jasmine.createSpy("runResult").and.resolveTo({
        exitCode: 0,
        stdout: "submodule.module.path\nvendor/module\0",
      }),
    };
    const service = new SystemGitService({ runner });
    const descriptor = createDirectoryMarkerDescriptor(workingDirectory);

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

    expect(first.status.value.submodulePaths).toEqual(["vendor/module"]);
    expect(second.status.value.submodulePaths).toEqual(["vendor/module"]);
    expect(runner.runResult.calls.count()).toBe(1);
  });

  it("passes one exact validated descriptor to every command in a logical snapshot", async () => {
    const descriptor = createDirectoryMarkerDescriptor();
    fs.writeFileSync(
      path.join(descriptor.workingDirectory, ".gitmodules"),
      '[submodule "module"]\n\tpath = vendor/module\n',
    );
    const validatedDescriptor = Object.freeze({
      ...descriptor,
      worktreeGitMarker: Object.freeze({ ...descriptor.worktreeGitMarker }),
    });
    const assertRepositoryDescriptorAvailable = jasmine
      .createSpy("assertRepositoryDescriptorAvailable")
      .and.resolveTo(validatedDescriptor);
    const runner = {
      run: jasmine.createSpy("run").and.callFake(async (args) => {
        if (args[0] === "status") {
          return "# branch.oid (initial)\0# branch.head main\0";
        }
        if (args[0] === "symbolic-ref") return "refs/heads/main\n";
        return "";
      }),
      runResult: jasmine.createSpy("runResult").and.resolveTo({
        exitCode: 1,
        stdout: "",
      }),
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

    expect(assertRepositoryDescriptorAvailable.calls.count()).toBe(2);
    expect(
      assertRepositoryDescriptorAvailable.calls.allArgs().map(([, options]) => options.operation),
    ).toEqual(["snapshot", "snapshot"]);
    const commandCalls = [...runner.run.calls.allArgs(), ...runner.runResult.calls.allArgs()];
    expect(commandCalls.length).toBeGreaterThan(1);
    for (const [, workingDirectory, options] of commandCalls) {
      expect(workingDirectory).toBe(descriptor.workingDirectory);
      expect(options.repositoryDescriptor).toBe(validatedDescriptor);
    }
  });

  it("changes the status fingerprint when index content changes with the same status", async () => {
    const descriptor = createDirectoryMarkerDescriptor();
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

    expect(second.status.unchanged).toBe(false);
    expect(second.status.fingerprint).not.toBe(first.status.fingerprint);
    expect(second.status.value.files[0].indexBlobOid).toBe(index);
    const unchanged = await service.snapshot(descriptor, {
      ...request,
      knownFingerprints: { status: second.status.fingerprint },
      generations: { status: 5 },
    });
    expect(unchanged.status.unchanged).toBe(true);
  });

  it("lets git-host defer a read postflight without changing direct read validation", async () => {
    const descriptor = createDirectoryMarkerDescriptor();
    const assertRepositoryDescriptorAvailable = jasmine
      .createSpy("assertRepositoryDescriptorAvailable")
      .and.resolveTo(descriptor);
    const runner = {
      run: jasmine.createSpy("run").and.resolveTo("core.filemode\ntrue\0"),
    };
    const service = new SystemGitService({ runner, assertRepositoryDescriptorAvailable });

    await service.readConfig(descriptor, ["core.filemode"], {
      [DEFER_REPOSITORY_READ_POSTFLIGHT]: true,
    });
    expect(assertRepositoryDescriptorAvailable.calls.count())
      .withContext("the worker owns the deferred publication postflight")
      .toBe(1);

    await service.readConfig(descriptor, ["core.filemode"]);
    expect(assertRepositoryDescriptorAvailable.calls.count())
      .withContext("direct service reads retain preflight and postflight")
      .toBe(3);
  });

  it("rejects a read when its gitfile is retargeted before publication", async () => {
    const { descriptor, markerPath, rootDirectory } = createGitfileDescriptor();
    const otherGitDirectory = path.join(rootDirectory, "other.git");
    fs.mkdirSync(otherGitDirectory);
    const assertRepositoryDescriptorAvailable = jasmine
      .createSpy("assertRepositoryDescriptorAvailable")
      .and.callFake(assertRepositoryDescriptorAvailableAsync);
    const runner = {
      run: jasmine.createSpy("run").and.callFake(async () => {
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

    expect(runner.run).toHaveBeenCalled();
    expect(assertRepositoryDescriptorAvailable.calls.count()).toBe(2);
    expect(error.code).toBe(ERR_GIT_REPOSITORY_UNAVAILABLE);
    expect(error.reason).toBe("worktree-marker-mismatch");
    expect(error.operation).toBe("readConfig");
    expect(path.normalize(error.gitDirectory)).toBe(descriptor.gitDirectory);
    expect(path.normalize(error.workingDirectory)).toBe(descriptor.workingDirectory);
  });

  it("classifies a command failure as unavailable when the repository moved", async () => {
    const { descriptor, markerPath } = createGitfileDescriptor();
    const originalError = new Error("Git command failed");
    const assertRepositoryDescriptorAvailable = jasmine
      .createSpy("assertRepositoryDescriptorAvailable")
      .and.callFake(assertRepositoryDescriptorAvailableAsync);
    const runner = {
      run: jasmine.createSpy("run").and.callFake(async () => {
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

    expect(assertRepositoryDescriptorAvailable.calls.count()).toBe(2);
    expect(error).not.toBe(originalError);
    expect(error.code).toBe(ERR_GIT_REPOSITORY_UNAVAILABLE);
    expect(error.reason).toBe("worktree-marker-missing");
    expect(error.operation).toBe("readConfig");
  });

  it("preserves a cancelled read instead of reclassifying a subsequent repository move", async () => {
    const { descriptor, markerPath } = createGitfileDescriptor();
    const controller = new AbortController();
    const cancellation = Object.assign(new Error("read cancelled"), {
      name: "AbortError",
      code: "ABORT_ERR",
    });
    const assertRepositoryDescriptorAvailable = jasmine
      .createSpy("assertRepositoryDescriptorAvailable")
      .and.callFake(assertRepositoryDescriptorAvailableAsync);
    const runner = {
      run: jasmine.createSpy("run").and.callFake(async () => {
        controller.abort(cancellation);
        fs.unlinkSync(markerPath);
        throw controller.signal.reason;
      }),
    };
    const service = new SystemGitService({ runner, assertRepositoryDescriptorAvailable });

    await expectAsync(
      service.readConfig(descriptor, ["core.filemode"], { signal: controller.signal }),
    ).toBeRejectedWith(cancellation);
    expect(assertRepositoryDescriptorAvailable.calls.count()).toBe(1);
  });

  it("classifies partial Git metadata removal as unavailable before the directory disappears", async () => {
    const descriptor = createDirectoryMarkerDescriptor();
    fs.writeFileSync(path.join(descriptor.gitDirectory, "HEAD"), "ref: refs/heads/main\n");
    fs.mkdirSync(path.join(descriptor.gitDirectory, "objects"));
    fs.mkdirSync(path.join(descriptor.gitDirectory, "refs"));
    const originalError = new Error("Git status failed: fatal: not a git repository");
    const runner = {
      run: jasmine.createSpy("run").and.callFake(async () => {
        fs.unlinkSync(path.join(descriptor.gitDirectory, "HEAD"));
        throw originalError;
      }),
    };
    const service = new SystemGitService({ runner });

    await expectAsync(service.readConfig(descriptor, ["core.filemode"])).toBeRejectedWith(
      jasmine.objectContaining({
        code: ERR_GIT_REPOSITORY_UNAVAILABLE,
        reason: "git-metadata-missing",
        operation: "readConfig",
      }),
    );
    expect(fs.statSync(descriptor.gitDirectory).isDirectory()).toBe(true);
  });

  it("preserves a Git failure when its required repository metadata is intact", async () => {
    const descriptor = createDirectoryMarkerDescriptor();
    fs.writeFileSync(path.join(descriptor.gitDirectory, "HEAD"), "ref: refs/heads/main\n");
    fs.mkdirSync(path.join(descriptor.gitDirectory, "objects"));
    fs.mkdirSync(path.join(descriptor.gitDirectory, "refs"));
    const originalError = new Error("Git config failed: invalid key");
    const runner = { run: jasmine.createSpy("run").and.rejectWith(originalError) };
    const service = new SystemGitService({ runner });

    await expectAsync(service.readConfig(descriptor, ["invalid key"])).toBeRejectedWith(
      originalError,
    );
  });

  it("does not turn a successful repository mutation into a later move failure", async () => {
    const { descriptor, markerPath } = createGitfileDescriptor();
    const assertRepositoryDescriptorAvailable = jasmine
      .createSpy("assertRepositoryDescriptorAvailable")
      .and.callFake(assertRepositoryDescriptorAvailableAsync);
    const result = { exitCode: 0, stdout: "", stderr: "" };
    const runner = {
      runResult: jasmine.createSpy("runResult").and.callFake(async () => {
        fs.unlinkSync(markerPath);
        return result;
      }),
    };
    const service = new SystemGitService({
      runner,
      assertRepositoryDescriptorAvailable,
    });

    await expectAsync(
      service.execRepository({ descriptor, args: ["config", "core.filemode", "true"] }),
    ).toBeResolvedTo(result);

    expect(assertRepositoryDescriptorAvailable.calls.count()).toBe(1);
  });

  it("rejects only waiting writes to the same metadata after an unverified stop", async () => {
    const descriptor = createDirectoryMarkerDescriptor();
    const linked = {
      ...createDirectoryMarkerDescriptor(),
      commonDirectory: descriptor.commonDirectory,
    };
    const other = createDirectoryMarkerDescriptor();
    const active = Promise.withResolvers();
    const success = { exitCode: 0, stdout: "", stderr: "" };
    const runResult = jasmine
      .createSpy("runResult")
      .and.callFake(async ([command]) => (command === "commit" ? active.promise : success));
    const service = new SystemGitService({
      runner: { runResult },
      assertRepositoryDescriptorAvailable: async (target) => target,
    });
    const initial = service.execRepository({ descriptor, args: ["commit"] });
    const waiting = [
      service.execRepository({ descriptor, args: ["update-index"] }),
      service.performOperation({ descriptor: linked, name: "stageFiles", args: [["a.txt"]] }),
    ];
    await expectAsync(
      service.execRepository({ descriptor: other, args: ["add", "b.txt"] }),
    ).toBeResolvedTo(success);
    await expectAsync(
      service.execRepository({ descriptor, args: ["status"], options: { repositoryRead: true } }),
    ).toBeResolvedTo(success);

    const failure = Object.assign(new Error("Unable to verify the command's process tree."), {
      code: "ABORT_ERR",
      terminationUnverified: true,
    });
    active.reject(failure);
    await expectAsync(initial).toBeRejectedWith(failure);
    for (const queued of waiting) {
      await expectAsync(queued).toBeRejectedWith(
        jasmine.objectContaining({
          code: "ERR_GIT_HOST_UNVERIFIED_TERMINATION",
          outcome: "not-started",
          retriable: false,
          cause: failure,
        }),
      );
    }
    expect(runResult).toHaveBeenCalledTimes(3);
    await expectAsync(
      service.execRepository({ descriptor: linked, args: ["add", "a.txt"] }),
    ).toBeResolvedTo(success);
    expect(runResult).toHaveBeenCalledTimes(4);
  });

  it("lets a queued write proceed after ordinary cancellation", async () => {
    const descriptor = createDirectoryMarkerDescriptor();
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
    await expectAsync(initial).toBeRejectedWith(failure);
    await expectAsync(next).toBeResolvedTo(success);
  });

  it("postvalidates a repository read used inside a composite mutation", async () => {
    const { descriptor, markerPath } = createGitfileDescriptor();
    const result = { exitCode: 0, stdout: "100644 abc 0\tfile.txt\n", stderr: "" };
    const runner = {
      runResult: jasmine.createSpy("runResult").and.callFake(async () => {
        fs.unlinkSync(markerPath);
        return result;
      }),
    };
    const service = new SystemGitService({ runner });

    await expectAsync(
      service.execRepository({
        descriptor,
        args: ["ls-files", "-s", "--", "file.txt"],
        options: { repositoryRead: true },
      }),
    ).toBeRejectedWith(
      jasmine.objectContaining({
        code: ERR_GIT_REPOSITORY_UNAVAILABLE,
        operation: "execRepository",
      }),
    );
  });

  it("reinspects a failed repository mutation and reports a concurrent move", async () => {
    const { descriptor, markerPath } = createGitfileDescriptor();
    const assertRepositoryDescriptorAvailable = jasmine
      .createSpy("assertRepositoryDescriptorAvailable")
      .and.callFake(assertRepositoryDescriptorAvailableAsync);
    const commandError = new Error("Git command failed");
    const runner = {
      runResult: jasmine.createSpy("runResult").and.callFake(async () => {
        fs.unlinkSync(markerPath);
        throw commandError;
      }),
    };
    const service = new SystemGitService({ runner, assertRepositoryDescriptorAvailable });

    await expectAsync(
      service.execRepository({ descriptor, args: ["update-index", "--refresh"] }),
    ).toBeRejectedWith(
      jasmine.objectContaining({
        code: ERR_GIT_REPOSITORY_UNAVAILABLE,
        reason: "worktree-marker-missing",
        operation: "repository-command",
      }),
    );

    expect(assertRepositoryDescriptorAvailable.calls.count()).toBe(2);
  });

  it("does not invoke a mutation command when descriptor preflight fails", async () => {
    const { descriptor, markerPath } = createGitfileDescriptor();
    fs.unlinkSync(markerPath);
    const runner = {
      runResult: jasmine.createSpy("runResult"),
    };
    const service = new SystemGitService({ runner });

    await expectAsync(
      service.execRepository({ descriptor, args: ["update-index", "--refresh"] }),
    ).toBeRejectedWith(
      jasmine.objectContaining({
        code: ERR_GIT_REPOSITORY_UNAVAILABLE,
        reason: "worktree-marker-missing",
      }),
    );

    expect(runner.runResult).not.toHaveBeenCalled();
  });

  it("binds repository commands while keeping raw execution unbound", async () => {
    const descriptor = createDirectoryMarkerDescriptor();
    const validatedDescriptor = Object.freeze({ ...descriptor });
    const runner = {
      runResult: jasmine.createSpy("runResult").and.resolveTo({ exitCode: 0 }),
      runRawResult: jasmine.createSpy("runRawResult").and.resolveTo({ exitCode: 0 }),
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

    expect(runner.runResult.calls.mostRecent().args[2].repositoryDescriptor).toBe(
      validatedDescriptor,
    );
    expect(runner.runRawResult.calls.mostRecent().args[2].repositoryDescriptor).toBeUndefined();
  });

  it("does not replace command output when repository postflight fails", async () => {
    const { descriptor, markerPath } = createGitfileDescriptor();
    const destinationDirectory = temp.mkdirSync("git-repository-output-");
    const destinationPath = path.join(destinationDirectory, "file.txt");
    fs.writeFileSync(destinationPath, "original");
    const runner = {
      runResult: jasmine.createSpy("runResult").and.callFake(async () => {
        fs.unlinkSync(markerPath);
        return {
          exitCode: 0,
          stdout: Buffer.from("replacement"),
          stderr: "",
        };
      }),
    };
    const service = new SystemGitService({ runner });

    await expectAsync(
      service.writeRepositoryCommandOutput({
        descriptor,
        args: ["cat-file", "blob", "abc"],
        destinationPath,
      }),
    ).toBeRejectedWith(
      jasmine.objectContaining({
        code: ERR_GIT_REPOSITORY_UNAVAILABLE,
        reason: "worktree-marker-missing",
      }),
    );

    expect(fs.readFileSync(destinationPath, "utf8")).toBe("original");
    expect(fs.readdirSync(destinationDirectory)).toEqual(["file.txt"]);
  });

  it("classifies an output write failure after a worktree move as unavailable", async () => {
    const descriptor = createDirectoryMarkerDescriptor();
    const movedDirectory = `${descriptor.workingDirectory}-moved`;
    const destinationPath = path.join(descriptor.workingDirectory, "file.txt");
    const runner = {
      runResult: jasmine.createSpy("runResult").and.callFake(async () => {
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
      await expectAsync(
        service.writeRepositoryCommandOutput({
          descriptor,
          args: ["cat-file", "blob", "abc"],
          destinationPath,
        }),
      ).toBeRejectedWith(
        jasmine.objectContaining({
          code: ERR_GIT_REPOSITORY_UNAVAILABLE,
          reason: "working-directory-missing",
        }),
      );
    } finally {
      if (fs.existsSync(movedDirectory)) {
        fs.renameSync(movedDirectory, descriptor.workingDirectory);
      }
    }
  });

  it("writes command output before returning across IPC", async () => {
    const runner = {
      runResult: jasmine.createSpy("runResult").and.resolveTo({
        exitCode: 0,
        stdout: Buffer.from("contents"),
        stderr: "",
      }),
    };
    const service = new SystemGitService({ runner });
    const descriptor = createDirectoryMarkerDescriptor();
    const destinationPath = path.join(temp.mkdirSync("git-output-"), "file.txt");

    const result = await service.writeRepositoryCommandOutput(
      {
        descriptor,
        args: ["cat-file", "blob", "abc"],
        destinationPath,
      },
      {},
    );

    expect(result).toEqual({ exitCode: 0, stderr: "" });
    expect(fs.readFileSync(destinationPath, "utf8")).toBe("contents");
  });

  it("keeps the previous destination when an output write is cancelled", async () => {
    const runner = {
      runResult: jasmine.createSpy("runResult").and.resolveTo({
        exitCode: 0,
        stdout: Buffer.from("replacement"),
        stderr: "",
      }),
    };
    const service = new SystemGitService({ runner });
    const descriptor = createDirectoryMarkerDescriptor();
    const directoryPath = temp.mkdirSync("git-cancelled-output-");
    const destinationPath = path.join(directoryPath, "file.txt");
    fs.writeFileSync(destinationPath, "original");
    const controller = new AbortController();
    const writeFile = fs.promises.writeFile.bind(fs.promises);
    spyOn(fs.promises, "writeFile").and.callFake(async (...args) => {
      await writeFile(...args);
      controller.abort();
    });

    await expectAsync(
      service.writeRepositoryCommandOutput(
        {
          descriptor,
          args: ["cat-file", "blob", "abc"],
          destinationPath,
        },
        { signal: controller.signal },
      ),
    ).toBeRejected();

    expect(fs.readFileSync(destinationPath, "utf8")).toBe("original");
    expect(fs.readdirSync(directoryPath)).toEqual(["file.txt"]);
  });

  it("uses a bounded temporary basename for a long destination name", async () => {
    const runner = {
      runResult: jasmine.createSpy("runResult").and.resolveTo({
        exitCode: 0,
        stdout: Buffer.from("contents"),
        stderr: "",
      }),
    };
    const service = new SystemGitService({ runner });
    const descriptor = createDirectoryMarkerDescriptor();
    const directoryPath = temp.mkdirSync("git-long-output-name-");
    const destinationPath = path.join(directoryPath, `${"x".repeat(220)}.txt`);

    await service.writeRepositoryCommandOutput(
      {
        descriptor,
        args: ["cat-file", "blob", "abc"],
        destinationPath,
      },
      {},
    );

    expect(fs.readFileSync(destinationPath, "utf8")).toBe("contents");
    expect(fs.readdirSync(directoryPath)).toEqual([path.basename(destinationPath)]);
  });
});
