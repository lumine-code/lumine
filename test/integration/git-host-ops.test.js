const { describe, mock, beforeEach, it } = require("node:test");
const assert = require("node:assert/strict");
const { isDeepStrictEqual } = require("node:util");
const createGitHostOps = require("../../src/git-host-ops");
const { GitHostOperations } = require("../../src/git-host-protocol");
const { DEFER_REPOSITORY_READ_POSTFLIGHT } = require("../../src/system-git-service");

describe("git-host ops", () => {
  const descriptor = { gitDirectory: "/repo/.git", workingDirectory: "/repo" };
  let service;
  let ops;

  function method(_name, result) {
    return mock.fn((...args) =>
      typeof result === "function" ? result(...args) : Promise.resolve(result),
    );
  }

  beforeEach(() => {
    service = {
      snapshot: method("snapshot", { status: { fingerprint: "status", unchanged: true } }),
      diff: method("diff", { schemaVersion: 1, files: [] }),
      history: method("history", []),
      commit: method("commit", null),
      describe: method("describe", "main"),
      branchesContaining: method("branchesContaining", []),
      fileMode: method("fileMode", "100644"),
      submodulePaths: method("submodulePaths", []),
      readObjects: method("readObjects", []),
      blame: method("blame", []),
      readConfig: method("readConfig", {}),
      lineDiff: method("lineDiff", []),
      exec: method("exec", { exitCode: 0, stdout: "", stderr: "" }),
      execRepository: method("execRepository", { exitCode: 0, stdout: "", stderr: "" }),
      writeRepositoryCommandOutput: method("writeRepositoryCommandOutput", {
        exitCode: 0,
        stderr: "",
      }),
    };
    ops = createGitHostOps(null, { systemGitService: service });
  });

  it("implements every operation in the shared protocol registry", () => {
    assert.deepEqual(Object.keys(ops).sort(), Object.keys(GitHostOperations).sort());
  });

  it("passes a combined snapshot request and execution options to system Git", async () => {
    const controller = new AbortController();
    const request = {
      status: true,
      refs: true,
      includeIgnored: true,
      knownFingerprints: {},
      generations: { status: 7, refs: 4 },
    };
    const result = await ops.snapshot(
      { descriptor, request, options: { priority: "interactive" } },
      { signal: controller.signal },
    );

    assert.equal(result.status.unchanged, true);
    assert.ok(
      ((calls, expected) => calls.some((call) => isDeepStrictEqual(call.arguments, expected)))(
        service.snapshot.mock.calls,
        [
          descriptor,
          request,
          {
            priority: "interactive",
            signal: controller.signal,
            [DEFER_REPOSITORY_READ_POSTFLIGHT]: false,
          },
        ],
      ),
    );
  });

  it("passes every repository read through the system Git service", async () => {
    const context = { signal: new AbortController().signal };
    const request = { revision: "HEAD" };
    const calls = [
      ["history", { descriptor, request }, [descriptor, request, context]],
      ["commit", { descriptor, revision: "HEAD" }, [descriptor, { revision: "HEAD" }, context]],
      ["describe", { descriptor }, [descriptor, context]],
      [
        "branchesContaining",
        { descriptor, request: { commit: "HEAD" } },
        [descriptor, { commit: "HEAD" }, context],
      ],
      ["fileMode", { descriptor, path: "a.txt" }, [descriptor, "a.txt", context]],
      ["submodulePaths", { descriptor }, [descriptor, context]],
      [
        "readObjects",
        { descriptor, requests: [{ revision: "HEAD", path: "a.txt" }] },
        [descriptor, [{ revision: "HEAD", path: "a.txt" }], context],
      ],
      [
        "blame",
        { descriptor, request: { path: "a.txt" } },
        [descriptor, { path: "a.txt" }, context],
      ],
      ["readConfig", { descriptor, keys: ["user.name"] }, [descriptor, ["user.name"], context]],
    ];

    for (const [operation, payload, expectedArgs] of calls) {
      await ops[operation](payload, context);
      assert.equal(
        service[operation].mock.calls
          .map((call) => call.arguments)
          .some((args) => isDeepStrictEqual(args, expectedArgs)),
        true,
      );
    }
  });

  it("passes the diff size limit to the system Git service", async () => {
    service.diff.mock.mockImplementation(
      ((value) => () => {
        return Promise.resolve(value);
      })({
        schemaVersion: 1,
        files: [{ oldPath: "a", newPath: "a", hunks: [{ lines: [{ text: "changed" }] }] }],
      }),
    );
    const request = { format: "structured" };

    const result = await ops.diff({ descriptor, request, maxBytes: 1024 }, {});
    assert.equal(result.files.length, 1);
    assert.ok(
      ((calls, expected) => calls.some((call) => isDeepStrictEqual(call.arguments, expected)))(
        service.diff.mock.calls,
        [
          descriptor,
          request,
          {
            maxBytes: 1024,
            signal: undefined,
            [DEFER_REPOSITORY_READ_POSTFLIGHT]: false,
          },
        ],
      ),
    );
  });

  it("normalizes CLI read failures to stable operation codes", async () => {
    const failure = Object.assign(new Error("history failed"), {
      code: "ERR_GIT_COMMAND_FAILED",
    });
    service.history.mock.mockImplementation(
      ((value) => () => {
        return Promise.reject(value);
      })(failure),
    );

    let error;
    try {
      await ops.history({ descriptor, request: { revision: "HEAD" } }, {});
    } catch (caught) {
      error = caught;
    }

    assert.equal(error, failure);
    assert.equal(error.code, "ERR_GIT_HISTORY");
    assert.equal(error.gitCode, "ERR_GIT_COMMAND_FAILED");
    assert.equal(error.operation, "history");
  });

  it("caches a HEAD blob and line-diffs subsequent buffer text", async () => {
    service.readObjects.mock.mockImplementation(
      ((value) => () => {
        return Promise.resolve(value);
      })([{ oid: "blob", type: "blob", size: 4, content: Buffer.from("a\nb\n") }]),
    );
    service.lineDiff.mock.mockImplementation(
      ((value) => () => {
        return Promise.resolve(value);
      })([{ oldStart: 2, oldLines: 1, newStart: 2, newLines: 1 }]),
    );
    const payload = {
      descriptor,
      relativePosixPath: "f.txt",
      headOid: "abc",
      text: "a\nB\n",
      ignoreCrAtEol: true,
    };

    assert.deepEqual(await ops.lineDiff(payload, {}), [
      { oldStart: 2, oldLines: 1, newStart: 2, newLines: 1 },
    ]);
    await ops.lineDiff({ ...payload, text: "a\nC\n" }, {});

    assert.equal(service.readObjects.mock.callCount(), 1);
    assert.equal(service.lineDiff.mock.callCount(), 2);
    assert.equal(service.lineDiff.mock.calls[1].arguments[1], "a\nC\n");
  });

  it("caches index blobs by identity and reloads a changed staged version", async () => {
    service.readObjects.mock.mockImplementation(async (_descriptor, [{ oid }]) => [
      { oid, type: "blob", content: Buffer.from(`${oid}\n`) },
    ]);
    const payload = {
      descriptor,
      relativePosixPath: "f.txt",
      base: "index",
      baselineOid: "first-index",
      text: "buffer\n",
    };

    await ops.lineDiff(payload, {});
    await ops.lineDiff({ ...payload, text: "edited\n" }, {});
    await ops.lineDiff({ ...payload, baselineOid: "second-index" }, {});

    assert.equal(service.readObjects.mock.callCount(), 2);
    assert.deepEqual(service.readObjects.mock.calls[0].arguments[1], [{ oid: "first-index" }]);
    assert.deepEqual(service.readObjects.mock.calls[1].arguments[1], [{ oid: "second-index" }]);
    assert.deepEqual(service.lineDiff.mock.calls[1].arguments.slice(0, 2), [
      Buffer.from("first-index\n"),
      "edited\n",
    ]);
  });

  it("shares one immutable blob between HEAD and index comparisons", async () => {
    service.readObjects.mock.mockImplementation(
      ((value) => () => {
        return Promise.resolve(value);
      })([{ oid: "same", content: Buffer.from("baseline\n") }]),
    );
    const payload = { descriptor, baselineOid: "same", text: "buffer\n" };

    await ops.lineDiff({ ...payload, base: "head" }, {});
    await ops.lineDiff({ ...payload, base: "index" }, {});

    assert.equal(service.readObjects.mock.callCount(), 1);
    assert.equal(service.lineDiff.mock.callCount(), 2);
  });

  it("uses the original HEAD path for a renamed file", async () => {
    await ops.lineDiff(
      {
        descriptor,
        relativePosixPath: "new.txt",
        baselinePath: "old.txt",
        headOid: "commit",
        text: "buffer\n",
      },
      {},
    );

    assert.deepEqual(service.readObjects.mock.calls[0].arguments[1], [
      { revision: "commit", path: "old.txt" },
    ]);
  });

  it("does not cache the mutable index fallback before a snapshot is available", async () => {
    const payload = { descriptor, relativePosixPath: "f.txt", base: "index", text: "buffer\n" };
    await ops.lineDiff(payload, {});
    await ops.lineDiff(payload, {});

    assert.equal(service.readObjects.mock.callCount(), 2);
    assert.deepEqual(service.readObjects.mock.calls[0].arguments[1], [
      { source: "index", path: "f.txt" },
    ]);
  });

  it("compares a known missing baseline as empty text without reading Git", async () => {
    await ops.lineDiff({ descriptor, base: "head", baselineKnownMissing: true, text: "new\n" }, {});

    assert.ok(!(service.readObjects.mock.callCount() > 0));
    assert.deepEqual(service.lineDiff.mock.calls[0].arguments.slice(0, 2), ["", "new\n"]);
  });

  it("omits a known missing baseline when requested without reading Git", async () => {
    assert.deepEqual(
      await ops.lineDiff(
        { descriptor, baselineKnownMissing: true, skipMissingBaseline: true, text: "new\n" },
        {},
      ),
      [],
    );

    assert.ok(!(service.readObjects.mock.callCount() > 0));
    assert.ok(!(service.lineDiff.mock.callCount() > 0));
  });

  it("can skip a discovered missing baseline without changing the cached default result", async () => {
    service.readObjects.mock.mockImplementation(
      ((value) => () => {
        return Promise.resolve(value);
      })([null]),
    );
    const addition = { oldStart: 1, oldLines: 0, newStart: 1, newLines: 1 };
    service.lineDiff.mock.mockImplementation(
      ((value) => () => {
        return Promise.resolve(value);
      })([addition]),
    );
    const payload = {
      descriptor,
      relativePosixPath: "missing.txt",
      headOid: "commit",
      text: "new\n",
    };

    assert.deepEqual(await ops.lineDiff({ ...payload, skipMissingBaseline: true }, {}), []);
    assert.ok(!(service.lineDiff.mock.callCount() > 0));
    assert.deepEqual(await ops.lineDiff(payload, {}), [addition]);
    assert.equal(service.readObjects.mock.callCount(), 1);
    assert.deepEqual(service.lineDiff.mock.calls[0].arguments.slice(0, 2), ["", "new\n"]);
  });

  it("checks cancellation even for a known missing baseline", async () => {
    const controller = new AbortController();
    controller.abort();

    await assert.rejects(
      ops.lineDiff(
        { descriptor, baselineKnownMissing: true, text: "new\n" },
        { signal: controller.signal },
      ),
    );
    assert.ok(!(service.lineDiff.mock.callCount() > 0));
  });

  it("decodes requested object contents before crossing IPC", async () => {
    service.readObjects.mock.mockImplementation(
      ((value) => () => {
        return Promise.resolve(value);
      })([{ oid: "blob", type: "blob", size: 5, content: Buffer.from("tekst") }]),
    );

    const [object] = await ops.readObjects(
      { descriptor, requests: [{ oid: "blob" }], encoding: "utf8" },
      {},
    );

    assert.equal(object.content, "tekst");
  });

  it("keeps raw command results and errors intact", async () => {
    const payload = {
      workingDirectory: "/repo",
      args: ["commit", "--file=-"],
      options: { stdin: "message" },
    };
    assert.deepEqual(await ops.exec(payload, {}), { exitCode: 0, stdout: "", stderr: "" });
    assert.ok(
      ((calls, expected) => calls.some((call) => isDeepStrictEqual(call.arguments, expected)))(
        service.exec.mock.calls,
        [payload, {}],
      ),
    );

    const failure = Object.assign(new Error("commit failed"), {
      code: "ERR_GIT_COMMAND_FAILED",
      command: "commit",
    });
    service.exec.mock.mockImplementation(
      ((value) => () => {
        return Promise.reject(value);
      })(failure),
    );
    await assert.rejects(
      ops.exec(payload, {}),
      (
        (expected) => (error) =>
          isDeepStrictEqual(error, expected)
      )(failure),
    );
  });

  it("passes descriptor-bound command results and errors through intact", async () => {
    const context = { signal: new AbortController().signal };
    const payload = {
      descriptor,
      args: ["commit", "--file=-"],
      options: { stdin: "message" },
    };

    assert.deepEqual(await ops.execRepository(payload, context), {
      exitCode: 0,
      stdout: "",
      stderr: "",
    });
    assert.ok(
      ((calls, expected) => calls.some((call) => isDeepStrictEqual(call.arguments, expected)))(
        service.execRepository.mock.calls,
        [payload, context],
      ),
    );

    const failure = Object.assign(new Error("commit failed"), {
      code: "ERR_GIT_COMMAND_FAILED",
      command: "commit",
    });
    service.execRepository.mock.mockImplementation(
      ((value) => () => {
        return Promise.reject(value);
      })(failure),
    );
    await assert.rejects(
      ops.execRepository(payload, context),
      (
        (expected) => (error) =>
          isDeepStrictEqual(error, expected)
      )(failure),
    );
  });

  it("writes command output inside the worker", async () => {
    const payload = {
      descriptor,
      args: ["cat-file", "blob", "abc"],
      destinationPath: "/repo/file.txt",
      options: {},
    };

    assert.deepEqual(await ops.writeRepositoryCommandOutput(payload, {}), {
      exitCode: 0,
      stderr: "",
    });
    assert.ok(
      ((calls, expected) => calls.some((call) => isDeepStrictEqual(call.arguments, expected)))(
        service.writeRepositoryCommandOutput.mock.calls,
        [payload, {}],
      ),
    );
  });
});
