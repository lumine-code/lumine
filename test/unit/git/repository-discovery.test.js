const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const { isDeepStrictEqual } = require("node:util");
const RepositoryDiscovery = require("../../../src/git/registry/repository-discovery");

describe("Repository discovery transactions", () => {
  it("abandons candidates returned by providers that did not win", async (t) => {
    const selected = {};
    const unused = {};
    const first = {
      repositoryForPath: async () => selected,
      abandonRepositoryForPath: t.mock.fn(),
    };
    const second = {
      repositoryForPath: async () => unused,
      abandonRepositoryForPath: t.mock.fn(),
    };
    const discovery = new RepositoryDiscovery({ providers: [first, second] });
    assert.equal(await discovery.repositoryForPathFromProviders(__filename), selected);
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(first.abandonRepositoryForPath.mock.callCount(), 0);
    assert.deepEqual(
      second.abandonRepositoryForPath.mock.calls.map((call) => call.arguments),
      [[unused, __filename]],
    );
  });

  it("releases candidates when another provider throws synchronously", async (t) => {
    const candidate = {};
    const first = {
      repositoryForPath: () => candidate,
      abandonRepositoryForPath: t.mock.fn(),
    };
    const failure = new Error("Discovery failed");
    const second = {
      repositoryForPath: () => {
        throw failure;
      },
    };
    const discovery = new RepositoryDiscovery({ providers: [first, second] });
    await assert.rejects(
      discovery.repositoryForPathFromProviders(__filename),
      (
        (expected) => (error) =>
          isDeepStrictEqual(error, expected)
      )(failure),
    );
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(
      first.abandonRepositoryForPath.mock.calls.map((call) => call.arguments),
      [[candidate, __filename]],
    );
    assert.equal(discovery.repositoryPromisesByPath.size, 0);
  });
});
