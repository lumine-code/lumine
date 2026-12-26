const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const v8 = require("v8");
const {
  GIT_HOST_REQUEST_STREAM_MAX_LENGTH,
  GIT_HOST_ERROR_MAX_CAUSE_DEPTH,
  GIT_HOST_ERROR_TEXT_MAX_BYTES,
  GIT_HOST_ERROR_TOTAL_MAX_BYTES,
  GIT_HOST_PROTOCOL_VERSION,
  GitHostMessageEvents,
  GitHostOperations,
  assertKnownOperation,
  reviveError,
  serializeError,
} = require("../../../src/git/host/protocol");
const {
  GIT_HOST_STREAM_MAX_BYTES,
  GIT_HOST_STREAM_MAX_RECORDS,
  GIT_HOST_STREAM_MAX_STRING_BYTES,
  appendReplyChunk,
  initializeReplyStream,
  nextReplyChunk,
  prepareRequestStream,
  prepareReplyStream,
  prepareSnapshotStream,
  streamManifest,
  validateRequestStreamManifest,
} = require("../../../src/git/host/stream");

function reassemble(plan) {
  const descriptors = plan.streams.map(streamManifest);
  const initialized = new Set();
  for (const descriptor of descriptors) {
    const state = initializeReplyStream(plan.result, descriptor);
    plan.result = state.result;
    if (state.initialized) initialized.add(descriptor.name);
  }
  for (let streamIndex = 0; streamIndex < plan.streams.length; streamIndex++) {
    const stream = plan.streams[streamIndex];
    const descriptor = descriptors[streamIndex];
    for (let offset = 0; offset < stream.length;) {
      if (!initialized.has(descriptor.name)) {
        const state = initializeReplyStream(plan.result, descriptor);
        assert.equal(state.initialized, true);
        plan.result = state.result;
        initialized.add(descriptor.name);
      }
      const chunk = nextReplyChunk(stream, offset);
      assert.ok(chunk.length > 0);
      if (stream.kind !== "array" || chunk.length > 1) {
        assert.ok(v8.serialize(chunk).byteLength <= GIT_HOST_STREAM_MAX_BYTES);
      }
      plan.result = appendReplyChunk(plan.result, descriptor, offset, chunk);
      offset += chunk.length;
    }
  }
  return plan.result;
}

describe("git-host protocol", () => {
  it("keeps chunked replies in protocol v1", () => {
    assert.equal(GIT_HOST_PROTOCOL_VERSION, 1);
    assert.partialDeepStrictEqual(GitHostMessageEvents, {
      REQUEST_START: "git:request-start",
      REQUEST_CHUNK: "git:request-chunk",
      REQUEST_CHUNK_ACK: "git:request-chunk-ack",
      REQUEST_END: "git:request-end",
      REPLY: "git:reply",
      REPLY_START: "git:reply-start",
      REPLY_CHUNK: "git:reply-chunk",
      CHUNK_ACK: "git:chunk-ack",
      REPLY_END: "git:reply-end",
    });
  });

  it("streams large line-diff text and command stdin without changing their payloads", () => {
    const text = `first\n${"zażółć".repeat(GIT_HOST_STREAM_MAX_BYTES)}`;
    const lineDiffPayload = {
      descriptor: { gitDirectory: "/repo/.git", workingDirectory: "/repo" },
      relativePosixPath: "large.txt",
      headOid: "a".repeat(40),
      text,
    };
    const textPlan = prepareRequestStream("lineDiff", lineDiffPayload);
    assert.equal(textPlan.payload.text, "");
    assert.equal(lineDiffPayload.text, text);
    assert.deepEqual(textPlan.streams.map(streamManifest), [
      {
        name: "lineDiff.text",
        path: ["text"],
        kind: "string",
        length: text.length,
      },
    ]);

    const stdin = Buffer.alloc(GIT_HOST_STREAM_MAX_BYTES * 3 + 17, 0xab);
    const execPayload = {
      workingDirectory: "/repo",
      args: ["hash-object", "--stdin"],
      options: { stdin },
    };
    const stdinPlan = prepareRequestStream("exec", execPayload);
    assert.equal(stdinPlan.payload.options.stdin, null);
    assert.equal(execPayload.options.stdin, stdin);
    assert.partialDeepStrictEqual(stdinPlan.streams[0], {
      name: "exec.options.stdin",
      path: ["options", "stdin"],
      kind: "buffer",
      length: stdin.length,
    });

    for (const plan of [textPlan, stdinPlan]) {
      const descriptor = streamManifest(plan.streams[0]);
      let reconstructed = initializeReplyStream(plan.payload, descriptor).result;
      for (let offset = 0; offset < descriptor.length;) {
        const chunk = nextReplyChunk(plan.streams[0], offset);
        assert.ok(v8.serialize(chunk).byteLength <= GIT_HOST_STREAM_MAX_BYTES);
        reconstructed = appendReplyChunk(reconstructed, descriptor, offset, chunk);
        offset += chunk.length;
      }
      const expected = plan === textPlan ? text : stdin;
      const actual = plan === textPlan ? reconstructed.text : reconstructed.options.stdin;
      assert.deepEqual(actual, expected);
    }
  });

  it("keeps ordinary requests inline and validates request stream manifests", () => {
    assert.equal(prepareRequestStream("lineDiff", { text: "small" }), null);
    assert.equal(prepareRequestStream("snapshot", { text: "x".repeat(100000) }), null);

    const valid = {
      name: "execRepository.options.stdin",
      path: ["options", "stdin"],
      kind: "string",
      length: 10,
    };
    assert.equal(validateRequestStreamManifest("execRepository", valid), true);
    assert.equal(validateRequestStreamManifest("exec", valid), false);
    assert.equal(
      validateRequestStreamManifest("execRepository", { ...valid, kind: "array" }),
      false,
    );
    assert.equal(
      validateRequestStreamManifest("execRepository", {
        ...valid,
        path: ["options", "__proto__"],
      }),
      false,
    );
    assert.equal(
      validateRequestStreamManifest("execRepository", {
        ...valid,
        length: GIT_HOST_REQUEST_STREAM_MAX_LENGTH + 1,
      }),
      false,
    );
  });

  it("streams both sides of standalone text comparisons", () => {
    const text = "a".repeat(2 * 1024 * 1024);
    const plan = prepareRequestStream("compareText", { oldText: text, newText: text + "b" });
    assert.deepEqual(
      plan.streams.map((s) => s.name),
      ["compareText.oldText", "compareText.newText"],
    );
    assert.equal(plan.payload.oldText, "");
    assert.equal(plan.payload.newText, "");
  });

  it("keeps one explicit registry of supported operations", () => {
    assert.deepEqual(
      Object.keys(GitHostOperations).sort(),
      [
        "blame",
        "branchesContaining",
        "checkIgnoredPaths",
        "commit",
        "describe",
        "diff",
        "discoverRepository",
        "exec",
        "execRepository",
        "fileMode",
        "history",
        "lineDiff",
        "compareText",
        "operation",
        "initialize",
        "clone",
        "readConfig",
        "readHead",
        "readObjects",
        "readRemotes",
        "snapshot",
        "submodulePaths",
        "trustRepository",
        "writeRepositoryCommandOutput",
      ].sort(),
    );
    for (const operation of ["snapshot", "discoverRepository", "trustRepository"]) {
      assert.equal(assertKnownOperation(operation), operation);
    }
    assert.throws(() => assertKnownOperation("obsolete"), /Unknown git-host op: obsolete/);
  });

  it("round-trips command errors and their causes", () => {
    const cause = Object.assign(new Error("spawn detail"), {
      code: "ENOENT",
      command: "git",
    });
    const error = Object.assign(new Error("Git diff failed"), {
      code: "ERR_GIT_DIFF",
      operation: "diff",
      gitCode: "ERR_GIT_COMMAND_FAILED",
      cause,
    });

    const revived = reviveError(serializeError(error));
    assert.equal(revived.message, "Git diff failed");
    assert.equal(revived.code, "ERR_GIT_DIFF");
    assert.equal(revived.gitCode, "ERR_GIT_COMMAND_FAILED");
    assert.equal(revived.cause.message, "spawn detail");
    assert.equal(revived.cause.command, "git");
  });

  it("preserves write outcomes and completed workflow steps through IPC", () => {
    for (const outcome of ["not-started", "partial", "unknown"]) {
      const error = Object.assign(new Error("Write interrupted"), {
        outcome,
        retriable: false,
        completedSteps: ["commit", "createTag"],
      });
      assert.partialDeepStrictEqual(
        { ...reviveError(serializeError(error)) },
        {
          outcome,
          retriable: false,
          completedSteps: ["commit", "createTag"],
        },
      );
    }
  });

  it("streams large messages and patches for named repository writes", () => {
    const value = "large input\n".repeat(GIT_HOST_STREAM_MAX_BYTES);
    for (const [name, args] of [
      ["commit", [value, {}]],
      ["applyPatch", [value, { index: true }]],
      ["createBlob", [{ stdin: value }]],
    ]) {
      const payload = { name, descriptor: { gitDirectory: "/repo/.git" }, args };
      const plan = prepareRequestStream("operation", payload);
      assert.equal(plan.streams.length, 1);
      const descriptor = streamManifest(plan.streams[0]);
      assert.equal(validateRequestStreamManifest("operation", descriptor), true);
      let reconstructed = initializeReplyStream(plan.payload, descriptor).result;
      for (let offset = 0; offset < descriptor.length;) {
        const chunk = nextReplyChunk(plan.streams[0], offset);
        reconstructed = appendReplyChunk(reconstructed, descriptor, offset, chunk);
        offset += chunk.length;
      }
      assert.deepEqual(reconstructed, payload);
    }
  });

  it("preserves repository identity error fields, including a bare worktree", () => {
    const error = Object.assign(new Error("Git repository is unavailable"), {
      code: "ERR_GIT_REPOSITORY_UNAVAILABLE",
      operation: "snapshot",
      reason: "git-directory-missing",
      gitDirectory: "/repositories/project.git",
      workingDirectory: null,
    });

    const revived = reviveError(serializeError(error));

    assert.partialDeepStrictEqual(
      { ...revived },
      {
        code: "ERR_GIT_REPOSITORY_UNAVAILABLE",
        operation: "snapshot",
        reason: "git-directory-missing",
        gitDirectory: "/repositories/project.git",
        workingDirectory: null,
      },
    );
  });

  it("bounds error diagnostics before they cross IPC", () => {
    const error = Object.assign(new Error("m".repeat(200000)), {
      stdout: "o".repeat(200000),
      stderr: "ę".repeat(200000),
    });

    const serialized = serializeError(error);
    for (const field of ["message", "stack", "stdout", "stderr"]) {
      assert.ok(Buffer.byteLength(serialized[field]) <= GIT_HOST_ERROR_TEXT_MAX_BYTES);
      assert.equal(serialized[`${field}Truncated`], true);
    }

    const revived = reviveError(serialized);
    assert.equal(revived.messageTruncated, true);
    assert.equal(revived.stderrTruncated, true);
    assert.equal(revived.stdoutTruncated, true);
  });

  it("bounds the complete error graph and truncates cyclic or deep causes", () => {
    const root = Object.assign(new Error("root".repeat(50000)), {
      code: "ERR_GIT_NATIVE_TEST",
      command: "git status",
      operation: "snapshot",
      stdout: "output".repeat(50000),
      stderr: "failure".repeat(50000),
      exitCode: { oversized: "x".repeat(200000) },
      structuredBytes: ["x".repeat(200000)],
      messageTruncated: false,
    });
    let current = root;
    for (let depth = 0; depth < GIT_HOST_ERROR_MAX_CAUSE_DEPTH + 2; depth++) {
      current.cause = new Error(`cause-${depth}-${"x".repeat(50000)}`);
      current = current.cause;
    }
    current.cause = root;

    const serialized = serializeError(root);

    assert.ok(v8.serialize(serialized).byteLength <= GIT_HOST_ERROR_TOTAL_MAX_BYTES);
    assert.equal(serialized.code, "ERR_GIT_NATIVE_TEST");
    assert.equal(serialized.command, "git status");
    assert.equal(serialized.operation, "snapshot");
    assert.equal(serialized.exitCode, undefined);
    assert.equal(serialized.structuredBytes, undefined);
    assert.equal(serialized.messageTruncated, true);
    let deepest = serialized;
    while (deepest.cause) deepest = deepest.cause;
    assert.equal(deepest.causeTruncated, true);
  });

  it("keeps small snapshots inline and prepares large snapshots for bounded chunks", () => {
    const small = {
      status: {
        fingerprint: "small",
        unchanged: false,
        value: { files: [{ path: "small.txt" }], submodulePaths: [] },
      },
    };
    assert.equal(prepareSnapshotStream(small), null);
    assert.equal(prepareSnapshotStream({ status: { fingerprint: "same", unchanged: true } }), null);

    const files = Array.from({ length: 1001 }, (_, index) => ({
      path: `directory/file-${index}.txt`,
      kind: "untracked",
    }));
    const submodulePaths = Array.from({ length: 12 }, (_, index) => `module-${index}`);
    const source = {
      status: {
        fingerprint: "large",
        unchanged: false,
        value: { files, submodulePaths },
      },
      refs: {
        fingerprint: "refs",
        unchanged: false,
        value: {
          branches: [{ name: "main" }],
          remoteBranches: [],
          tags: [],
          remotes: [],
          worktrees: [],
        },
      },
    };
    const plan = prepareSnapshotStream(source);

    assert.deepEqual(plan.result.status.value.files, []);
    assert.deepEqual(plan.result.status.value.submodulePaths, []);
    assert.deepEqual(plan.result.refs.value.branches, []);
    assert.equal(source.status.value.files, files);
    assert.deepEqual(
      plan.streams.map(({ name }) => name),
      ["status.files", "status.submodulePaths", "refs.branches"],
    );

    for (const stream of plan.streams) {
      for (let offset = 0; offset < stream.length;) {
        const chunk = nextReplyChunk(stream, offset);
        assert.ok(chunk.length <= GIT_HOST_STREAM_MAX_RECORDS);
        if (chunk.length > 1) {
          assert.ok(v8.serialize(chunk).byteLength <= GIT_HOST_STREAM_MAX_BYTES);
        }
        offset += chunk.length;
      }
    }
    assert.deepEqual(reassemble(plan), source);
  });

  it("streams oversized commit metadata nested inside refs snapshot records", () => {
    const subject = `subject-${"s".repeat(GIT_HOST_STREAM_MAX_BYTES * 2)}`;
    const authorName = `author-${"a".repeat(GIT_HOST_STREAM_MAX_BYTES)}`;
    const parents = Array.from({ length: 4000 }, (_, index) =>
      index.toString(16).padStart(64, "0"),
    );
    const source = {
      refs: {
        fingerprint: "large-commit",
        unchanged: false,
        value: {
          head: null,
          branches: [
            {
              name: "main",
              ref: "refs/heads/main",
              oid: "a".repeat(64),
              isHead: true,
              upstream: null,
              push: null,
              lastCommit: {
                oid: "a".repeat(64),
                parents,
                authorName,
                committerDate: new Date(0),
                subject,
              },
            },
          ],
          remoteBranches: [],
          tags: [],
          remotes: [],
          worktrees: [],
        },
      },
    };

    const plan = prepareSnapshotStream(source);

    assert.deepEqual(
      plan.streams.map(({ name }) => name),
      [
        "refs.branches",
        "refs.branches.0.lastCommit.subject",
        "refs.branches.0.lastCommit.authorName",
        "refs.branches.0.lastCommit.parents",
      ],
    );
    assert.deepEqual(reassemble(plan), source);
  });

  it("streams top-level arrays and large object contents without changing their values", () => {
    const history = Array.from({ length: 300 }, (_, index) => ({
      sha: String(index).padStart(40, "0"),
      subject: `Commit ${index}`,
    }));
    assert.deepEqual(reassemble(prepareReplyStream("history", history)), history);

    const buffer = Buffer.alloc(400 * 1024, 0xab);
    const text = "Zażółć gęślą jaźń\n".repeat(8000);
    const objects = [
      { oid: "a".repeat(40), type: "blob", size: buffer.length, content: buffer },
      { oid: "b".repeat(40), type: "blob", size: text.length, content: text },
    ];
    const reconstructed = reassemble(prepareReplyStream("readObjects", objects));
    assert.deepEqual(reconstructed[0].content, buffer);
    assert.equal(reconstructed[1].content, text);

    const execution = { exitCode: 0, stdout: "x".repeat(200 * 1024), stderr: "" };
    assert.deepEqual(reassemble(prepareReplyStream("exec", execution)), execution);
  });

  it("streams large history messages and blame summaries from metadata-root arrays", () => {
    const subject = `subject-${"s".repeat(GIT_HOST_STREAM_MAX_BYTES * 2)}`;
    const body = `body-${"Zażółć".repeat(60000)}`;
    const history = [
      {
        sha: "a".repeat(40),
        parents: [],
        author: { name: "Author", email: "author@example.test", date: new Date(0) },
        committer: { name: "Committer", email: "committer@example.test", date: new Date(0) },
        subject,
        body,
      },
    ];
    const historyPlan = prepareReplyStream("history", history);
    const historyManifest = historyPlan.streams.map(streamManifest);
    assert.deepEqual(
      historyManifest.map(({ name }) => name),
      ["result", "history.0.subject", "history.0.body"],
    );
    assert.ok(v8.serialize(historyManifest).byteLength < 4096);
    assert.deepEqual(reassemble(historyPlan), history);

    const summary = `summary-${"m".repeat(GIT_HOST_STREAM_MAX_BYTES * 2)}`;
    const blame = [
      {
        line: 1,
        originalLine: 1,
        sha: "b".repeat(40),
        author: { name: "Author", email: "author@example.test", date: new Date(0) },
        summary,
      },
    ];
    const blamePlan = prepareReplyStream("blame", blame);
    const blameManifest = blamePlan.streams.map(streamManifest);
    assert.deepEqual(
      blameManifest.map(({ name }) => name),
      ["result", "blame.0.summary"],
    );
    assert.ok(v8.serialize(blameManifest).byteLength < 4096);
    assert.deepEqual(reassemble(blamePlan), blame);
  });

  it("rejects strings too large to expose without a renderer flattening risk", () => {
    let error;
    try {
      prepareReplyStream("exec", {
        exitCode: 0,
        stdout: "x".repeat(GIT_HOST_STREAM_MAX_STRING_BYTES + 1),
        stderr: "",
      });
    } catch (caught) {
      error = caught;
    }
    assert.equal(error.code, "ERR_GIT_HOST_RESULT_TOO_LARGE");
    assert.equal(error.maxBytes, GIT_HOST_STREAM_MAX_STRING_BYTES);
    assert.equal(error.resultBytes, GIT_HOST_STREAM_MAX_STRING_BYTES + 1);
  });

  it("streams one large structured diff file through dependent file, hunk, and line streams", () => {
    const lines = Array.from({ length: 4000 }, (_, index) => ({
      kind: index % 2 === 0 ? "added" : "deleted",
      text: `line-${index}-${"x".repeat(80)}`,
    }));
    const diff = {
      schemaVersion: 1,
      files: [
        {
          oldPath: "large.txt",
          newPath: "large.txt",
          status: "modified",
          similarity: null,
          binary: false,
          oldMode: "100644",
          newMode: "100644",
          hunks: [
            {
              oldStart: 1,
              oldLines: 2000,
              newStart: 1,
              newLines: 2000,
              heading: null,
              lines,
            },
          ],
        },
      ],
      rawPatch: `diff --git a/large.txt b/large.txt\n${"+patch line\n".repeat(30000)}`,
    };
    const plan = prepareReplyStream("diff", diff);
    assert.deepEqual(
      plan.streams.map(({ name }) => name),
      ["diff.files", "diff.files.0.hunks", "diff.files.0.hunks.0.lines", "diff.rawPatch"],
    );
    assert.deepEqual(reassemble(plan), diff);
  });

  it("keeps small lines inline when a diff has thousands of small hunks", () => {
    const hunks = Array.from({ length: 1000 }, (_, index) => ({
      oldStart: index + 1,
      oldLines: 1,
      newStart: index + 1,
      newLines: 1,
      heading: null,
      lines: [{ kind: "context", text: `line ${index}` }],
    }));
    const diff = {
      schemaVersion: 1,
      files: [
        {
          oldPath: "many-hunks.txt",
          newPath: "many-hunks.txt",
          status: "modified",
          similarity: null,
          binary: false,
          oldMode: "100644",
          newMode: "100644",
          hunks,
        },
      ],
    };

    const plan = prepareReplyStream("diff", diff);
    const manifest = plan.streams.map(streamManifest);
    assert.deepEqual(
      manifest.map(({ name }) => name),
      ["diff.files", "diff.files.0.hunks"],
    );
    assert.ok(v8.serialize(manifest).byteLength < 4096);
    assert.deepEqual(reassemble(plan), diff);
  });

  it("streams large individual diff line text and hunk headings byte-for-byte", () => {
    const heading = `function ${"heading".repeat(50000)}`;
    const text = `const sourceMap = "${"x".repeat(GIT_HOST_STREAM_MAX_BYTES * 2)}";`;
    const diff = {
      schemaVersion: 1,
      files: [
        {
          oldPath: "large.txt",
          newPath: "large.txt",
          hunks: [
            {
              oldStart: 1,
              oldLines: 1,
              newStart: 1,
              newLines: 1,
              heading,
              lines: [{ kind: "context", text }],
            },
          ],
        },
      ],
    };
    const plan = prepareReplyStream("diff", diff);
    assert.ok(plan.streams.map(({ name }) => name).includes("diff.files.0.hunks.0.heading"));
    assert.ok(plan.streams.map(({ name }) => name).includes("diff.files.0.hunks.0.lines.0.text"));
    assert.deepEqual(reassemble(plan), diff);
  });
});
