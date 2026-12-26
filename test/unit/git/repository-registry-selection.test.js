const { describe, it, before, after, beforeEach, afterEach } = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const { setImmediate: nextTurn } = require("node:timers/promises");
const { Emitter } = require("@lumine-code/event-kit");
const GitHost = require("../../../src/git/host/git-host");
const temporaryDirectory = require("../../helpers/temp-directory");

const {
  createRegistry,
  FakeRepository,
  directoryFor,
} = require("../../helpers/repository-registry");

describe("RepositoryRegistry selection", () => {
  // An item outside the fake project can fall back to Git discovery. Use the
  // same in-process host as the editor's test window and retire it here.
  before(() => GitHost.setForkModeForTesting(false));
  after(() => {
    GitHost.reset();
    GitHost.setForkModeForTesting(null);
  });

  let registry, repositories, project;
  beforeEach(() => {
    ({ registry, repositories, project } = createRegistry());
  });
  afterEach(() => {
    if (!registry.destroyed) registry.destroy();
  });

  describe("active repository", () => {
    class FakeWorkspace {
      constructor() {
        this.emitter = new Emitter();
        this.activeItem = null;
        this.center = {
          onDidChangeActivePaneItem: (callback) =>
            this.emitter.on("did-change-active-pane-item", callback),
          getActivePaneItem: () => this.activeItem,
        };
      }

      getCenter() {
        return this.center;
      }

      onDidChangePaneItemURI(callback) {
        return this.emitter.on("did-change-pane-item-uri", callback);
      }

      setActiveItem(item) {
        this.activeItem = item;
        this.emitter.emit("did-change-active-pane-item", item);
      }
    }

    function itemFor(filePath) {
      return { getPath: () => filePath };
    }

    let workspace;
    let workdirA;
    let workdirB;
    let repoA;
    let repoB;

    beforeEach((t) => {
      workspace = new FakeWorkspace();
      workdirA = temporaryDirectory(t, "active-repository-a");
      workdirB = temporaryDirectory(t, "active-repository-b");
      repoA = new FakeRepository(workdirA);
      repoB = new FakeRepository(workdirB);
      repositories.push(repoA, repoB);
      registry.setProjectRoots([directoryFor(workdirA), directoryFor(workdirB)]);
    });

    it("follows the active pane item, including paths outside every repository", (t) => {
      const events = [];
      registry.onDidChangeActiveRepository((event) => events.push(event));
      registry.attachWorkspace(workspace);

      // Registering the project roots already adopted the first repository.
      assert.equal(registry.getActiveRepository(), repoA);
      assert.equal(registry.isActiveRepositoryPinned(), false);
      assert.equal(registry.getActiveRepositoryContext().workingDirectory, workdirA);

      workspace.setActiveItem(itemFor(path.join(workdirB, "file.txt")));
      assert.equal(registry.getActiveRepository(), repoB);

      // Items without a path (settings tabs) keep the current selection.
      workspace.setActiveItem({});
      assert.equal(registry.getActiveRepository(), repoB);

      // A path outside every repository clears the repository but keeps a
      // working directory, so consumers can offer initialize and clone.
      const outsideDir = temporaryDirectory(t, "active-outside");
      workspace.setActiveItem(itemFor(path.join(outsideDir, "loose.txt")));
      assert.equal(registry.getActiveRepository(), null);
      assert.equal(registry.getActiveRepositoryContext().workingDirectory, outsideDir);

      // Path-less items also keep a null-repository context.
      workspace.setActiveItem({});
      assert.equal(registry.getActiveRepository(), null);
      assert.equal(registry.getActiveRepositoryContext().workingDirectory, outsideDir);

      // Directory-backed items use their working directory as-is.
      const terminalDir = temporaryDirectory(t, "active-terminal");
      workspace.setActiveItem({ getWorkingDirectory: () => terminalDir });
      assert.equal(registry.getActiveRepositoryContext().workingDirectory, terminalDir);

      workspace.setActiveItem(itemFor(path.join(workdirA, "back.txt")));
      assert.equal(registry.getActiveRepository(), repoA);

      assert.deepEqual(
        events.map((event) => [event.repository, event.workingDirectory]),
        [
          [repoB, workdirB],
          [null, outsideDir],
          [null, terminalDir],
          [repoA, workdirA],
        ],
      );
    });

    it("follows a new resource in the same active item and ignores inactive resources", () => {
      registry.attachWorkspace(workspace);
      let filePath = path.join(workdirA, "first.png");
      const item = { getPath: () => filePath };
      workspace.setActiveItem(item);
      assert.equal(registry.getActiveRepository(), repoA);

      const oldURI = filePath;
      filePath = path.join(workdirB, "second.png");
      workspace.emitter.emit("did-change-pane-item-uri", { item, oldURI, newURI: filePath });
      assert.equal(registry.getActiveRepository(), repoB);
      assert.equal(registry.getActiveRepositoryContext().workingDirectory, workdirB);

      workspace.emitter.emit("did-change-pane-item-uri", {
        item: itemFor(path.join(workdirA, "inactive.png")),
      });
      assert.equal(registry.getActiveRepository(), repoB);
    });

    it("anchors an out-of-repository path inside a project root to that root", (t) => {
      registry.attachWorkspace(workspace);
      const bareRoot = temporaryDirectory(t, "active-bare-root");
      registry.setProjectRoots([directoryFor(workdirA), directoryFor(bareRoot)]);

      workspace.setActiveItem(itemFor(path.join(bareRoot, "nested", "file.txt")));
      assert.equal(registry.getActiveRepository(), null);
      assert.equal(registry.getActiveRepositoryContext().workingDirectory, bareRoot);
    });

    it("pins a manual selection until it is cleared", () => {
      registry.attachWorkspace(workspace);
      workspace.setActiveItem(itemFor(path.join(workdirA, "file.txt")));

      registry.setActiveRepository(repoB, { pin: true });
      assert.equal(registry.getActiveRepository(), repoB);
      assert.equal(registry.isActiveRepositoryPinned(), true);

      workspace.setActiveItem(itemFor(path.join(workdirA, "other.txt")));
      assert.equal(registry.getActiveRepository(), repoB);

      registry.setActiveRepository(null);
      assert.equal(registry.isActiveRepositoryPinned(), false);
      // Recomputed from the workspace's current active item.
      assert.equal(registry.getActiveRepository(), repoA);
    });

    it("releases a pin and emits the change when the focused item keeps the same repository", () => {
      registry.attachWorkspace(workspace);
      workspace.setActiveItem(itemFor(path.join(workdirA, "file.txt")));
      registry.setActiveRepository(repoA, { pin: true });
      const events = [];
      registry.onDidChangeActiveRepository((event) => events.push(event));

      registry.setActiveRepository(null);

      assert.equal(registry.getActiveRepository(), repoA);
      assert.deepEqual(events, [{ repository: repoA, workingDirectory: workdirA, pinned: false }]);
      registry.setProjectRoots([]);
      assert.equal(repoA.isDestroyed(), true);
    });

    it("does not reselect a repository pruned when its active pin is released", async (t) => {
      registry.attachWorkspace(workspace);
      workspace.setActiveItem({});
      const repository = new FakeRepository(temporaryDirectory(t, "active-repository-pin-only"));
      registry.setActiveRepository(repository, { pin: true });
      const events = [];
      registry.onDidChangeActiveRepository((event) => events.push(event));

      registry.setActiveRepository(null);
      await nextTurn();

      assert.equal(repository.isDestroyed(), true);
      assert.ok(!registry.getRepositories().includes(repository));
      assert.equal(registry.getActiveRepository(), null);
      assert.deepEqual(events, [{ repository: null, workingDirectory: null, pinned: false }]);
    });

    it("allows an unpinned manual selection to be superseded by the next item change", () => {
      registry.attachWorkspace(workspace);

      registry.setActiveRepository(repoB);
      assert.equal(registry.getActiveRepository(), repoB);
      assert.equal(registry.isActiveRepositoryPinned(), false);

      workspace.setActiveItem(itemFor(path.join(workdirA, "file.txt")));
      assert.equal(registry.getActiveRepository(), repoA);
    });

    it("moves the active context when a deeper repository is registered", () => {
      const nestedPath = path.join(workdirA, "nested");
      const nested = new FakeRepository(nestedPath);
      registry.attachWorkspace(workspace);
      workspace.setActiveItem(itemFor(path.join(nestedPath, "file.txt")));
      assert.equal(registry.getActiveRepository(), repoA);

      repositories.push(nested);
      registry.register(nested);

      assert.equal(registry.getActiveRepository(), nested);
    });

    it("ignores an asynchronous repository result for a stale active item", async (t) => {
      const firstPath = path.join(temporaryDirectory(t, "stale-active-first"), "file.txt");
      const secondPath = path.join(temporaryDirectory(t, "stale-active-second"), "file.txt");
      const firstRepository = new FakeRepository(path.dirname(firstPath));
      const secondRepository = new FakeRepository(path.dirname(secondPath));
      const resolvers = new Map();
      project.repositoryForPathFromProviders = (filePath) =>
        new Promise((resolve) => resolvers.set(filePath, resolve));
      registry.attachWorkspace(workspace);

      workspace.setActiveItem(itemFor(firstPath));
      workspace.setActiveItem(itemFor(secondPath));
      resolvers.get(firstPath)(firstRepository);
      await nextTurn();

      assert.equal(registry.getActiveRepository(), null);
      assert.ok(!registry.getRepositories().includes(firstRepository));

      resolvers.get(secondPath)(secondRepository);
      await nextTurn();
      assert.equal(registry.getActiveRepository(), secondRepository);
    });

    it("does not destroy a shared repository returned by stale and current discovery", async (t) => {
      const firstPath = path.join(temporaryDirectory(t, "shared-active-first"), "file.txt");
      const secondPath = path.join(temporaryDirectory(t, "shared-active-second"), "file.txt");
      const sharedRepository = new FakeRepository(path.dirname(secondPath));
      const resolvers = new Map();
      project.repositoryForPathFromProviders = (filePath) =>
        new Promise((resolve) => resolvers.set(filePath, resolve));
      registry.attachWorkspace(workspace);

      workspace.setActiveItem(itemFor(firstPath));
      workspace.setActiveItem(itemFor(secondPath));
      resolvers.get(firstPath)(sharedRepository);
      await nextTurn();
      assert.equal(sharedRepository.isDestroyed(), false);

      resolvers.get(secondPath)(sharedRepository);
      await nextTurn();
      assert.equal(registry.getActiveRepository(), sharedRepository);
      assert.equal(sharedRepository.isDestroyed(), false);
    });

    it("ignores an asynchronous repository result after the project is detached", async (t) => {
      const filePath = path.join(temporaryDirectory(t, "detached-active-project"), "file.txt");
      const repository = new FakeRepository(path.dirname(filePath));
      let resolveRepository;
      project.repositoryForPathFromProviders = () =>
        new Promise((resolve) => (resolveRepository = resolve));
      registry.attachWorkspace(workspace);

      workspace.setActiveItem(itemFor(filePath));
      registry.detachProject(project);
      resolveRepository(repository);
      await nextTurn();

      assert.deepEqual(registry.getRepositories(), []);
      assert.equal(registry.getActiveRepository(), null);
    });

    it("keeps a null-repository context on the focused item when its repository is removed", async () => {
      const events = [];
      registry.attachWorkspace(workspace);
      workspace.setActiveItem(itemFor(path.join(workdirB, "file.txt")));
      assert.equal(registry.getActiveRepository(), repoB);
      registry.onDidChangeActiveRepository((event) => events.push(event));

      repositories.splice(repositories.indexOf(repoB), 1);
      repoB.destroy();
      await nextTurn();

      // The focused file is still inside workdirB, so the context stays there
      // instead of jumping to an unrelated repository.
      assert.equal(registry.getActiveRepository(), null);
      assert.equal(registry.getActiveRepositoryContext().workingDirectory, workdirB);
      assert.equal(events.at(-1).repository, null);
      assert.equal(events.at(-1).workingDirectory, workdirB);
    });

    it("clears the active repository when the active one is removed and a path-less item is focused", async () => {
      registry.attachWorkspace(workspace);
      workspace.setActiveItem(itemFor(path.join(workdirB, "file.txt")));
      workspace.setActiveItem({});
      assert.equal(registry.getActiveRepository(), repoB);

      repositories.splice(repositories.indexOf(repoB), 1);
      repoB.destroy();
      await nextTurn();

      // A focused path-less item means the workspace center is not empty, so the
      // registry does not adopt an unrelated repository; it goes neutral. A
      // repository is only adopted as a default when the center is empty.
      assert.equal(registry.getActiveRepository(), null);
      assert.equal(registry.getActiveRepositoryContext().workingDirectory, null);
    });

    it("adopts a repository when the active one is removed and the center is empty", async () => {
      registry.attachWorkspace(workspace);
      workspace.setActiveItem(itemFor(path.join(workdirB, "file.txt")));
      workspace.setActiveItem(null);
      assert.equal(registry.getActiveRepository(), repoB);

      repositories.splice(repositories.indexOf(repoB), 1);
      repoB.destroy();
      await nextTurn();

      assert.equal(registry.getActiveRepository(), repoA);
    });

    it("gives a window whose roots hold no repositories an initialize context", async (t) => {
      registry.attachWorkspace(workspace);
      const bareRoot = temporaryDirectory(t, "active-initialize-root");
      registry.setProjectRoots([directoryFor(bareRoot)]);
      await registry.scanProjectRoots({ depth: 0, generation: registry.scanGeneration });
      await nextTurn();

      assert.equal(registry.getActiveRepository(), null);
      assert.equal(registry.getActiveRepositoryContext().workingDirectory, bareRoot);

      // A repository appearing at the context directory becomes active, as
      // after an initialize or clone operation completes there.
      const created = new FakeRepository(bareRoot);
      repositories.push(created);
      const registration = await registry.add(path.join(bareRoot, "file.txt"));
      await nextTurn();

      assert.equal(registration.repository, created);
      assert.equal(registry.getActiveRepository(), created);
      assert.equal(registry.getActiveRepositoryContext().workingDirectory, bareRoot);
    });

    it("keeps a pinned out-of-project repository alive until it is deactivated", (t) => {
      registry.attachWorkspace(workspace);
      const workdirC = temporaryDirectory(t, "active-repository-c");
      const repoC = new FakeRepository(workdirC);
      repositories.push(repoC);
      registry.register(repoC);

      registry.setActiveRepository(repoC, { pin: true });
      assert.ok(registry.getRepositories().includes(repoC));

      registry.setActiveRepository(repoA);
      assert.equal(repoC.isDestroyed(), true);
    });

    it("resolves and activates a repository by path", async () => {
      registry.attachWorkspace(workspace);
      const repository = await registry.setActiveRepositoryForPath(
        path.join(workdirB, "deep", "file.txt"),
        { pin: true },
      );
      assert.equal(repository, repoB);
      assert.equal(registry.getActiveRepository(), repoB);
      assert.equal(registry.isActiveRepositoryPinned(), true);
    });
  });
});
