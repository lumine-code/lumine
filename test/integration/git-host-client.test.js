const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const GitHost = require("../../src/git-host");
const GitHostClient = require("../../src/git-host-client");

describe("GitHostClient", () => {
  it("preserves line-diff missing-baseline policy across the worker boundary", async (t) => {
    const host = {
      request: t.mock.fn(
        ((value) => () => {
          return Promise.resolve(value);
        })([]),
      ),
    };
    const client = new GitHostClient(host);
    const descriptor = { gitDirectory: "repo/.git", workingDirectory: "repo" };
    const signal = new AbortController().signal;

    await client.getLineDiffs(descriptor, {
      relativePosixPath: "new.txt",
      base: "head",
      skipMissingBaseline: true,
      text: "unsaved\n",
      signal,
    });

    assert.ok(
      host.request.mock.calls.some((call) =>
        require("node:util").isDeepStrictEqual(call.arguments, [
          "lineDiff",
          {
            descriptor,
            relativePosixPath: "new.txt",
            base: "head",
            skipMissingBaseline: true,
            text: "unsaved\n",
          },
          { signal },
        ]),
      ),
    );
  });

  it("resolves the current GitHost singleton for every request", async (t) => {
    const descriptor = { gitDirectory: "repo/.git", workingDirectory: "repo" };
    const signal = new AbortController().signal;
    const firstHost = {
      request: t.mock.fn(
        ((value) => () => {
          return Promise.resolve(value);
        })("first"),
      ),
    };
    const secondHost = {
      request: t.mock.fn(
        ((value) => () => {
          return Promise.resolve(value);
        })("second"),
      ),
    };
    const resolveRealHost = GitHost.instance.bind(GitHost);
    let currentHost = firstHost;
    t.mock.method(GitHost, "instance", () => {
      const selectedHost = currentHost;
      return {
        request(operation, payload, options) {
          // Other repositories can still be doing background discovery or refresh.
          const host =
            operation === "describe" && options?.signal === signal
              ? selectedHost
              : resolveRealHost();
          return host.request(operation, payload, options);
        },
      };
    });
    const client = new GitHostClient();

    assert.equal(await client.getDescription(descriptor, { signal }), "first");
    currentHost = secondHost;
    assert.equal(await client.getDescription(descriptor, { signal }), "second");

    assert.deepEqual(
      firstHost.request.mock.calls.map((call) => call.arguments),
      [["describe", { descriptor }, { signal }]],
    );
    assert.deepEqual(
      secondHost.request.mock.calls.map((call) => call.arguments),
      [["describe", { descriptor }, { signal }]],
    );
  });

  it("asks the worker to decode object contents", async (t) => {
    const host = {
      request: t.mock.fn(
        ((value) => () => {
          return Promise.resolve(value);
        })([{ oid: "abc", type: "blob", size: 4, content: "text" }]),
      ),
    };
    const client = new GitHostClient(host);
    const descriptor = { gitDirectory: "repo/.git", workingDirectory: "repo" };

    assert.equal(await client.getBlob(descriptor, "abc", { encoding: "utf16le" }), "text");
    assert.ok(
      host.request.mock.calls.some((call) =>
        require("node:util").isDeepStrictEqual(call.arguments, [
          "readObjects",
          { descriptor, requests: [{ oid: "abc" }], encoding: "utf16le" },
          { signal: undefined },
        ]),
      ),
    );
  });

  it("sends output-to-file commands without a renderer buffer", async (t) => {
    const host = {
      request: t.mock.fn(
        ((value) => () => {
          return Promise.resolve(value);
        })({ exitCode: 0 }),
      ),
    };
    const client = new GitHostClient(host);
    const descriptor = {
      gitDirectory: "/repo/.git",
      workingDirectory: "/repo",
      worktreeGitMarker: { path: "/repo/.git", kind: "directory" },
    };

    await client.writeRepositoryCommandOutput(
      descriptor,
      ["cat-file", "blob", "abc"],
      "/repo/file.txt",
      {
        signal: "signal",
        allowedExitCodes: [0, 1],
      },
    );

    assert.ok(
      host.request.mock.calls.some((call) =>
        require("node:util").isDeepStrictEqual(call.arguments, [
          "writeRepositoryCommandOutput",
          {
            descriptor,
            args: ["cat-file", "blob", "abc"],
            destinationPath: "/repo/file.txt",
            options: { allowedExitCodes: [0, 1] },
          },
          { signal: "signal" },
        ]),
      ),
    );
  });

  it("sends repository commands with their exact descriptor", async (t) => {
    const host = {
      request: t.mock.fn(
        ((value) => () => {
          return Promise.resolve(value);
        })({ exitCode: 0, stdout: "", stderr: "" }),
      ),
    };
    const client = new GitHostClient(host);
    const descriptor = {
      gitDirectory: "/storage/repo.git",
      workingDirectory: "/work/repo",
      worktreeGitMarker: { path: "/work/repo/.git", kind: "gitfile" },
    };

    await client.execRepository(descriptor, ["status"], {
      signal: "signal",
      env: { EXAMPLE: "1" },
    });

    assert.ok(
      host.request.mock.calls.some((call) =>
        require("node:util").isDeepStrictEqual(call.arguments, [
          "execRepository",
          { descriptor, args: ["status"], options: { env: { EXAMPLE: "1" } } },
          { signal: "signal" },
        ]),
      ),
    );
  });
});
