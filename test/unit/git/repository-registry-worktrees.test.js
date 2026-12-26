const { describe, it, beforeEach, afterEach } = require("node:test");
const assert = require("node:assert/strict");
const temporaryDirectory = require("../../helpers/temp-directory");

const {
  createRegistry,
  FakeRepository,
  directoryFor,
} = require("../../helpers/repository-registry");

describe("RepositoryRegistry worktrees", () => {
  let registry, repositories;
  beforeEach(() => {
    ({ registry, repositories } = createRegistry());
  });
  afterEach(() => {
    if (!registry.destroyed) registry.destroy();
  });

  it("serializes linked worktrees sharing metadata while an unrelated repository remains parallel", async (t) => {
    const firstPath = temporaryDirectory(t, "shared-metadata-first");
    const secondPath = temporaryDirectory(t, "shared-metadata-second");
    const thirdPath = temporaryDirectory(t, "unrelated-metadata-third");
    const first = new FakeRepository(firstPath);
    const second = new FakeRepository(secondPath);
    const third = new FakeRepository(thirdPath);
    const common = first.getPath();
    first.getCommonDirectory = () => common;
    second.getCommonDirectory = () => common;
    repositories.push(first, second, third);
    registry.setProjectRoots([
      directoryFor(firstPath),
      directoryFor(secondPath),
      directoryFor(thirdPath),
    ]);
    const entered = Promise.withResolvers();
    const firstFinished = Promise.withResolvers();
    const thirdFinished = Promise.withResolvers();
    const started = [];
    registry.addOperationProvider({
      createRepositoryOperations: ({ workingDirectory }) => ({
        commit: () => {
          started.push(workingDirectory);
          if (started.length === 2) entered.resolve();
          if (workingDirectory === firstPath) return firstFinished.promise;
          if (workingDirectory === thirdPath) return thirdFinished.promise;
          return Promise.resolve("second");
        },
      }),
    });
    const one = first.getOperations().commit("first");
    const two = second.getOperations().commit("second");
    const three = third.getOperations().commit("third");
    await entered.promise;
    assert.deepEqual(started, [firstPath, thirdPath]);
    firstFinished.resolve("first");
    assert.equal(await one, "first");
    assert.equal(await two, "second");
    assert.deepEqual(started, [firstPath, thirdPath, secondPath]);
    thirdFinished.resolve("third");
    assert.equal(await three, "third");
  });

  it("refreshes initialized peer worktrees after a shared ref mutation", async (t) => {
    const first = new FakeRepository(temporaryDirectory(t, "peer-refresh-first"));
    const second = new FakeRepository(temporaryDirectory(t, "peer-refresh-second"));
    const unrelated = new FakeRepository(temporaryDirectory(t, "peer-refresh-unrelated"));
    first.getCommonDirectory = () => first.getPath();
    second.getCommonDirectory = () => first.getPath();
    repositories.push(first, second, unrelated);
    registry.setProjectRoots(
      repositories.map((repository) => directoryFor(repository.getWorkingDirectory())),
    );
    let hint = "refs";
    registry.addOperationProvider({
      createRepositoryOperations: () => ({
        fetch: async () => "fetched",
        stageFiles: async () => "staged",
        getOperationRefreshHint: () => hint,
      }),
    });
    await first.getOperations().fetch("origin", "main");
    assert.equal(first.refreshRefsSnapshotCount, 1);
    assert.equal(second.refreshRefsSnapshotCount, 1);
    assert.equal(second.refreshStatusSnapshotCount, 0);
    assert.equal(unrelated.refreshRefsSnapshotCount, 0);
    hint = "both";
    await first.getOperations().fetch("origin", "main");
    assert.equal(second.refreshRefsSnapshotCount, 2);
    assert.equal(second.refreshStatusSnapshotCount, 1);
    second.refsSnapshot.initialized = false;
    second.statusSnapshot.initialized = false;
    await first.getOperations().fetch("origin", "main");
    assert.equal(second.refreshRefsSnapshotCount, 2);
    assert.equal(second.refreshStatusSnapshotCount, 1);
    hint = "status";
    second.refsSnapshot.initialized = true;
    second.statusSnapshot.initialized = true;
    await first.getOperations().stageFiles(["a.txt"]);
    assert.equal(second.refreshRefsSnapshotCount, 2);
    assert.equal(second.refreshStatusSnapshotCount, 1);
  });

  it("keeps primary snapshot readiness without waiting on peer worktree refreshes", async (t) => {
    const primary = new FakeRepository(temporaryDirectory(t, "primary-operation-refresh"));
    const peer = new FakeRepository(temporaryDirectory(t, "background-peer-operation-refresh"));
    peer.getCommonDirectory = () => primary.getPath();
    repositories.push(primary, peer);
    registry.setProjectRoots(
      repositories.map((repository) => directoryFor(repository.getWorkingDirectory())),
    );
    const primaryRefreshStarted = Promise.withResolvers();
    const primaryRefreshed = Promise.withResolvers();
    const peerRefreshed = Promise.withResolvers();
    const primaryRefs = t.mock.method(primary, "refreshRefsSnapshot", () => {
      primaryRefreshStarted.resolve();
      return primaryRefreshed.promise;
    });
    const peerRefs = t.mock.method(peer, "refreshRefsSnapshot", () => peerRefreshed.promise);
    const peerStatus = t.mock.method(peer, "refreshStatusSnapshot", () => peerRefreshed.promise);
    const stageFiles = t.mock.fn(async () => "staged");
    registry.addOperationProvider({
      createRepositoryOperations: () => ({
        fetch: async () => "fetched",
        stageFiles,
        getOperationRefreshHint: (name) => (name === "fetch" ? "both" : "none"),
      }),
    });

    const first = primary.getOperations().fetch("origin", "main");
    try {
      await primaryRefreshStarted.promise;
      const second = peer.getOperations().stageFiles(["a.txt"]);
      assert.equal(stageFiles.mock.callCount(), 0);
      assert.deepEqual(
        primaryRefs.mock.calls.map((call) => call.arguments),
        [[{ priority: "interactive" }]],
      );
      const backgroundOptions = { priority: "background", debounce: true };
      assert.deepEqual(
        peerRefs.mock.calls.map((call) => call.arguments),
        [[backgroundOptions]],
      );
      assert.deepEqual(
        peerStatus.mock.calls.map((call) => call.arguments),
        [[backgroundOptions]],
      );

      primaryRefreshed.resolve();
      assert.equal(await first, "fetched");
      assert.equal(await second, "staged");
    } finally {
      primaryRefreshed.resolve();
      peerRefreshed.resolve();
    }
  });
});
