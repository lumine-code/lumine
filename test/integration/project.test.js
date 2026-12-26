const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const { isDeepStrictEqual } = require("node:util");
const { constant } = require("@lumine-code/underscore-plus");
const temp = require("@lumine-code/fs-temp").track();
const TextBuffer = require("../../src/text-buffer");
const Project = require("../../src/project");
const RepositoryDiscovery = require("../../src/repository-discovery");
const fs = require("@lumine-code/fs-plus");
const path = require("path");
const ProjectDirectory = require("../../src/project-directory");
const GitRepository = require("../../src/git-repository");
const RepositoryRegistry = require("../../src/repository-registry");
const { Disposable } = require("@lumine-code/event-kit");

describe("Project", () => {
  let testMocks;
  beforeEach((t) => {
    testMocks = t.mock;
  });
  const standaloneRegistries = [];
  const standaloneProjects = [];
  const buildProject = (options) => {
    const repositoryRegistry = new RepositoryRegistry({
      config: lumine.config,
      notificationManager: lumine.notifications,
    });
    standaloneRegistries.push(repositoryRegistry);
    const project = new Project({ ...options, repositoryRegistry });
    standaloneProjects.push(project);
    return project;
  };

  beforeEach(() => {
    const directory = lumine.project.getDirectories()[0];
    const paths = directory ? [directory.resolve("dir")] : [null];
    lumine.project.setPaths(paths);
  });

  afterEach(() => {
    for (const project of standaloneProjects.splice(0)) project.destroy();
    for (const registry of standaloneRegistries.splice(0)) registry.destroy();
  });

  describe("::setState(projectPaths)", () => {
    // The environment supplies what actually restores the state, because only
    // it can reach the window state store and the workspace. A project built
    // without one has no window to change.
    it("resolves to false with no environment behind it", async () => {
      const detached = buildProject({
        notificationManager: lumine.notifications,
        packageManager: lumine.packages,
        grammarRegistry: lumine.grammars,
      });

      assert.equal(
        await detached.setState([require("node:path").resolve(__dirname, "../../spec")]),
        false,
      );
      assert.deepEqual(detached.getPaths(), []);
    });
  });

  describe("serialization", () => {
    let deserializedProject = null;
    let notQuittingProject = null;
    let quittingProject = null;

    afterEach(() => {
      if (deserializedProject != null) {
        deserializedProject.destroy();
      }
      if (notQuittingProject != null) {
        notQuittingProject.destroy();
      }
      if (quittingProject != null) {
        quittingProject.destroy();
      }
    });

    it("does not deserialize paths to directories that don't exist", async () => {
      deserializedProject = buildProject({
        notificationManager: lumine.notifications,
        packageManager: lumine.packages,
        confirm: lumine.window.confirm,
        grammarRegistry: lumine.grammars,
      });
      const state = lumine.project.serialize();
      state.paths.push("/directory/that/does/not/exist");

      let err = null;
      await deserializedProject.deserialize(state, lumine.deserializers).catch((e) => (err = e));

      assert.deepEqual(deserializedProject.getPaths(), lumine.project.getPaths());
      assert.deepEqual(err.missingProjectPaths, ["/directory/that/does/not/exist"]);
    });

    it("does not deserialize paths that are now files", async () => {
      const childPath = path.join(temp.mkdirSync("lumine-spec-project"), "child");
      fs.mkdirSync(childPath);

      deserializedProject = buildProject({
        notificationManager: lumine.notifications,
        packageManager: lumine.packages,
        confirm: lumine.window.confirm,
        grammarRegistry: lumine.grammars,
      });
      lumine.project.setPaths([childPath]);
      const state = lumine.project.serialize();

      fs.rmdirSync(childPath);
      fs.writeFileSync(childPath, "surprise!\n");

      let err = null;
      await deserializedProject.deserialize(state, lumine.deserializers).catch((e) => (err = e));

      assert.deepEqual(deserializedProject.getPaths(), []);
      assert.deepEqual(err.missingProjectPaths, [childPath]);
    });

    it("does not include unretained buffers in the serialized state", async () => {
      await lumine.project.bufferForPath("a");

      assert.equal(lumine.project.getBuffers().length, 1);

      deserializedProject = buildProject({
        notificationManager: lumine.notifications,
        packageManager: lumine.packages,
        confirm: lumine.window.confirm,
        grammarRegistry: lumine.grammars,
      });

      await deserializedProject.deserialize(lumine.project.serialize({ isUnloading: false }));

      assert.equal(deserializedProject.getBuffers().length, 0);
    });

    it("listens for destroyed events on deserialized buffers and removes them when they are destroyed", async () => {
      await lumine.workspace.open("a");

      assert.equal(lumine.project.getBuffers().length, 1);
      deserializedProject = buildProject({
        notificationManager: lumine.notifications,
        packageManager: lumine.packages,
        confirm: lumine.window.confirm,
        grammarRegistry: lumine.grammars,
      });

      await deserializedProject.deserialize(lumine.project.serialize({ isUnloading: false }));

      assert.equal(deserializedProject.getBuffers().length, 1);
      deserializedProject.getBuffers()[0].destroy();
      assert.equal(deserializedProject.getBuffers().length, 0);
    });

    it("reads restored text before grammar discovery and waits to publish its language mode", async (t) => {
      await lumine.workspace.open("a");
      const state = lumine.project.serialize({ isUnloading: false });
      deserializedProject = buildProject({
        notificationManager: lumine.notifications,
        packageManager: lumine.packages,
        grammarRegistry: lumine.grammars,
      });
      const grammar = Promise.withResolvers();
      t.mock.method(lumine.packages, "getPendingInitialActivation", () => grammar.promise);
      const read = Promise.withResolvers();
      const deserialize = TextBuffer.deserialize.bind(TextBuffer);
      t.mock.method(TextBuffer, "deserialize", async (...args) => {
        const buffer = await deserialize(...args);
        read.resolve(buffer);
        return buffer;
      });
      const maintain = t.mock.method(lumine.grammars, "maintainLanguageMode");

      const restoration = deserializedProject.deserialize(state);
      try {
        const buffer = await read.promise;
        assert.deepEqual(deserializedProject.getBuffers(), []);
        assert.ok(!maintain.mock.calls.some((call) => isDeepStrictEqual(call.arguments, [buffer])));
        grammar.resolve();
        await restoration;
        assert.deepEqual(deserializedProject.getBuffers(), [buffer]);
        assert.ok(maintain.mock.calls.some((call) => isDeepStrictEqual(call.arguments, [buffer])));
      } finally {
        grammar.resolve();
        await restoration;
      }
    });

    it("does not deserialize buffers when their path is now a directory", async () => {
      const pathToOpen = path.join(temp.mkdirSync("lumine-spec-project"), "file.txt");

      await lumine.workspace.open(pathToOpen);

      assert.equal(lumine.project.getBuffers().length, 1);
      fs.mkdirSync(pathToOpen);
      deserializedProject = buildProject({
        notificationManager: lumine.notifications,
        packageManager: lumine.packages,
        confirm: lumine.window.confirm,
        grammarRegistry: lumine.grammars,
      });

      await deserializedProject.deserialize(lumine.project.serialize({ isUnloading: false }));

      assert.equal(deserializedProject.getBuffers().length, 0);
    });

    if (process.platform !== "win32") {
      it("does not deserialize buffers when their path is inaccessible", async () => {
        const pathToOpen = path.join(temp.mkdirSync("lumine-spec-project"), "file.txt");
        fs.writeFileSync(pathToOpen, "");

        await lumine.workspace.open(pathToOpen);

        assert.equal(lumine.project.getBuffers().length, 1);
        fs.chmodSync(pathToOpen, "000");
        deserializedProject = buildProject({
          notificationManager: lumine.notifications,
          packageManager: lumine.packages,
          confirm: lumine.window.confirm,
          grammarRegistry: lumine.grammars,
        });

        await deserializedProject.deserialize(lumine.project.serialize({ isUnloading: false }));

        assert.equal(deserializedProject.getBuffers().length, 0);
      });
    }

    it("does not deserialize buffers with their path is no longer present", async () => {
      const pathToOpen = path.join(temp.mkdirSync("lumine-spec-project"), "file.txt");
      fs.writeFileSync(pathToOpen, "");

      await lumine.workspace.open(pathToOpen);

      assert.equal(lumine.project.getBuffers().length, 1);
      fs.unlinkSync(pathToOpen);
      deserializedProject = buildProject({
        notificationManager: lumine.notifications,
        packageManager: lumine.packages,
        confirm: lumine.window.confirm,
        grammarRegistry: lumine.grammars,
      });

      await deserializedProject.deserialize(lumine.project.serialize({ isUnloading: false }));

      assert.equal(deserializedProject.getBuffers().length, 0);
    });

    it("deserializes buffers that have never been saved before", async () => {
      const pathToOpen = path.join(temp.mkdirSync("lumine-spec-project"), "file.txt");

      await lumine.workspace.open(pathToOpen);

      lumine.workspace.getActiveTextEditor().setText("unsaved\n");
      assert.equal(lumine.project.getBuffers().length, 1);

      deserializedProject = buildProject({
        notificationManager: lumine.notifications,
        packageManager: lumine.packages,
        confirm: lumine.window.confirm,
        grammarRegistry: lumine.grammars,
      });

      await deserializedProject.deserialize(lumine.project.serialize({ isUnloading: false }));

      assert.equal(deserializedProject.getBuffers().length, 1);
      assert.equal(deserializedProject.getBuffers()[0].getPath(), pathToOpen);
      assert.equal(deserializedProject.getBuffers()[0].getText(), "unsaved\n");
    });

    it("resolves saved buffer identities to a retained live buffer for the same path", async () => {
      const editor = await lumine.workspace.open("a");
      const buffer = editor.getBuffer();
      const state = lumine.project.serialize({ isUnloading: true });
      const savedId = `${buffer.getId()}-other-session`;
      state.buffers[0].id = savedId;

      await lumine.project.deserialize(state, lumine.deserializers, {
        preserveRetainedBuffers: true,
      });

      assert.deepEqual(lumine.project.getBuffers(), [buffer]);
      assert.equal(lumine.project.bufferForIdSync(savedId), buffer);
    });

    it("refuses obsolete restoration before starting buffer reads", async (t) => {
      deserializedProject = buildProject({
        notificationManager: lumine.notifications,
        packageManager: lumine.packages,
        grammarRegistry: lumine.grammars,
      });
      const retiredBufferIDs = deserializedProject.retiredBufferIDs;
      const retiredBufferPaths = deserializedProject.retiredBufferPaths;
      const aliases = deserializedProject.restoredBufferAliases;
      const cancelled = Object.assign(new Error("Restoration cancelled"), { code: "ABORT_ERR" });
      t.mock.method(TextBuffer, "deserialize", () => {});

      await assert.rejects(
        deserializedProject.deserialize(
          {
            paths: [require("node:path").resolve(__dirname, "../../spec")],
            buffers: [{ id: "obsolete" }],
          },
          lumine.deserializers,
          {},
          () => {
            throw cancelled;
          },
        ),
        (thrown) => thrown === cancelled,
      );

      assert.equal(TextBuffer.deserialize.mock.callCount(), 0);
      assert.deepEqual(deserializedProject.getPaths(), []);
      assert.equal(deserializedProject.retiredBufferIDs, retiredBufferIDs);
      assert.equal(deserializedProject.retiredBufferPaths, retiredBufferPaths);
      assert.equal(deserializedProject.restoredBufferAliases, aliases);
    });

    it("ignores buffers serialized with an unsupported version", async () => {
      deserializedProject = buildProject({
        notificationManager: lumine.notifications,
        packageManager: lumine.packages,
        grammarRegistry: lumine.grammars,
      });

      await deserializedProject.deserialize({
        paths: [],
        buffers: [{ id: "unsupported", version: TextBuffer.version + 1 }],
      });

      assert.deepEqual(deserializedProject.getBuffers(), []);
      assert.deepEqual([...deserializedProject.retiredBufferIDs], []);
    });

    it("disposes obsolete buffer reads without changing reset roots, bookkeeping or retained buffers", async (t) => {
      const maintainRestoredLanguageMode = t.mock.fn();
      deserializedProject = buildProject({
        notificationManager: lumine.notifications,
        packageManager: lumine.packages,
        grammarRegistry: { maintainRestoredLanguageMode },
      });
      deserializedProject.setPaths([require("node:path").resolve(__dirname, "../../spec")]);
      const retained = new TextBuffer({ text: "retained by a dock" });
      retained.retain();
      deserializedProject.buffers = [retained];
      const completedBuffer = new TextBuffer({ text: "completed obsolete read" });
      const lateBuffer = new TextBuffer({ text: "late obsolete read" });
      const currentBuffer = new TextBuffer({ text: "new generation" });
      t.mock.method(completedBuffer, "destroy");
      t.mock.method(lateBuffer, "destroy");
      const completedDestroyed = new Promise((resolve) => completedBuffer.onDidDestroy(resolve));
      let rejectRead, completeLateRead, completeUnsupportedRead;
      const failedRead = new Promise((_resolve, reject) => (rejectRead = reject));
      const lateRead = new Promise((resolve) => (completeLateRead = resolve));
      const lateUnsupportedRead = new Promise((resolve) => (completeUnsupportedRead = resolve));
      t.mock.method(TextBuffer, "deserialize", ({ id }) => {
        if (id === "completed") return Promise.resolve(completedBuffer);
        if (id === "unsupported") return Promise.resolve(undefined);
        if (id === "late-unsupported") return lateUnsupportedRead;
        if (id === "failed") return failedRead;
        return lateRead;
      });
      let current = true;
      const cancelled = Object.assign(new Error("Restoration cancelled"), { code: "ABORT_ERR" });
      const restoration = deserializedProject
        .deserialize(
          {
            paths: [path.join(require("node:path").resolve(__dirname, "../../spec"), "fixtures")],
            buffers: [
              { id: retained.getId() },
              { id: "completed" },
              { id: "unsupported", version: TextBuffer.version + 1 },
              { id: "failed", filePath: "obsolete-path" },
              { id: "late" },
              { id: "late-unsupported", version: TextBuffer.version + 1 },
            ],
          },
          lumine.deserializers,
          { preserveRetainedBuffers: true },
          () => {
            if (!current) throw cancelled;
          },
        )
        .catch((error) => error);
      await Promise.resolve();

      const retiredBufferIDs = new Set(["current-id"]);
      const retiredBufferPaths = new Set(["current-path"]);
      const aliases = new Map([["current-alias", { buffer: currentBuffer }]]);
      current = false;
      deserializedProject.buffers = [retained, currentBuffer];
      deserializedProject.retiredBufferIDs = retiredBufferIDs;
      deserializedProject.retiredBufferPaths = retiredBufferPaths;
      deserializedProject.restoredBufferAliases = aliases;
      t.mock.method(deserializedProject, "subscribeToBuffer");
      t.mock.method(deserializedProject, "setPaths");
      rejectRead(new Error("Old read failed after reset"));

      try {
        await completedDestroyed;
        assert.equal(completedBuffer.destroy.mock.callCount(), 1);
        assert.equal(lateBuffer.isDestroyed(), false);
        completeUnsupportedRead(undefined);
        completeLateRead(lateBuffer);
        assert.equal(await restoration, cancelled);

        assert.equal(lateBuffer.destroy.mock.callCount(), 1);
        assert.deepEqual(deserializedProject.getPaths(), [
          require("node:path").resolve(__dirname, "../../spec"),
        ]);
        assert.deepEqual(deserializedProject.getBuffers(), [retained, currentBuffer]);
        assert.equal(deserializedProject.retiredBufferIDs, retiredBufferIDs);
        assert.deepEqual([...retiredBufferIDs], ["current-id"]);
        assert.equal(deserializedProject.retiredBufferPaths, retiredBufferPaths);
        assert.deepEqual([...retiredBufferPaths], ["current-path"]);
        assert.equal(deserializedProject.restoredBufferAliases, aliases);
        assert.deepEqual([...aliases.keys()], ["current-alias"]);
        assert.equal(maintainRestoredLanguageMode.mock.callCount(), 0);
        assert.equal(deserializedProject.subscribeToBuffer.mock.callCount(), 0);
        assert.equal(deserializedProject.setPaths.mock.callCount(), 0);
        assert.equal(retained.isDestroyed(), false);
        assert.equal(currentBuffer.isDestroyed(), false);
      } finally {
        completeUnsupportedRead(undefined);
        completeLateRead(lateBuffer);
        completedBuffer.destroy();
        lateBuffer.destroy();
      }
    });

    it("observes late cleanup failures and disposes every owned buffer while preserving cancellation", async (t) => {
      deserializedProject = buildProject({
        notificationManager: lumine.notifications,
        packageManager: lumine.packages,
        grammarRegistry: lumine.grammars,
      });
      const cancelled = Object.assign(new Error("Restoration cancelled"), { code: "ABORT_ERR" });
      const firstCleanupError = new Error("First buffer disposal failed");
      const lateCleanupError = new Error("Late buffer disposal failed");
      let cleanupStarted, rejectRead, completeLateRead;
      const cleaning = new Promise((resolve) => (cleanupStarted = resolve));
      const failedRead = new Promise((_resolve, reject) => (rejectRead = reject));
      const lateRead = new Promise((resolve) => (completeLateRead = resolve));
      const firstBuffer = {
        destroy: t.mock.fn(() => {
          throw firstCleanupError;
        }),
      };
      const secondBuffer = {
        destroy: t.mock.fn(() => cleanupStarted()),
      };
      const lateBuffer = {
        destroy: t.mock.fn(() => {
          throw lateCleanupError;
        }),
      };
      t.mock.method(TextBuffer, "deserialize", ({ id }) => {
        if (id === "first") return Promise.resolve(firstBuffer);
        if (id === "second") return Promise.resolve(secondBuffer);
        if (id === "failed") return failedRead;
        return lateRead;
      });
      let current = true;
      const restoration = deserializedProject
        .deserialize(
          {
            paths: [],
            buffers: [{ id: "first" }, { id: "second" }, { id: "failed" }, { id: "late" }],
          },
          lumine.deserializers,
          {},
          () => {
            if (!current) throw cancelled;
          },
        )
        .catch((error) => error);
      await Promise.resolve();
      current = false;
      rejectRead(new Error("Old read failed"));
      await cleaning;
      completeLateRead(lateBuffer);

      const error = await restoration;
      assert.equal(error instanceof AggregateError, true);
      assert.deepEqual(error.errors, [cancelled, firstCleanupError, lateCleanupError]);
      assert.equal(error.cause, cancelled);
      assert.equal(firstBuffer.destroy.mock.callCount(), 1);
      assert.equal(secondBuffer.destroy.mock.callCount(), 1);
      assert.equal(lateBuffer.destroy.mock.callCount(), 1);
      assert.deepEqual(deserializedProject.getBuffers(), []);
    });

    it("stops subscribing or changing roots when grammar maintenance invalidates restoration", async (t) => {
      const buffer = new TextBuffer({ text: "obsolete" });
      const replacement = new TextBuffer({ text: "current" });
      let current = true;
      const maintainRestoredLanguageMode = t.mock.fn(() => {
        current = false;
        deserializedProject.buffers = [replacement];
      });
      deserializedProject = buildProject({
        notificationManager: lumine.notifications,
        packageManager: lumine.packages,
        grammarRegistry: { maintainRestoredLanguageMode },
      });
      deserializedProject.setPaths([require("node:path").resolve(__dirname, "../../spec")]);
      t.mock.method(TextBuffer, "deserialize", constant(Promise.resolve(buffer)));
      t.mock.method(deserializedProject, "subscribeToBuffer");
      t.mock.method(deserializedProject, "setPaths");
      const cancelled = Object.assign(new Error("Restoration cancelled"), { code: "ABORT_ERR" });

      try {
        await assert.rejects(
          deserializedProject.deserialize(
            {
              paths: [path.join(require("node:path").resolve(__dirname, "../../spec"), "fixtures")],
              buffers: [{ id: "obsolete" }],
            },
            lumine.deserializers,
            {},
            () => {
              if (!current) throw cancelled;
            },
          ),
          (thrown) => thrown === cancelled,
        );

        assert.ok(
          maintainRestoredLanguageMode.mock.calls.some((call) =>
            isDeepStrictEqual(call.arguments, [buffer]),
          ),
        );
        assert.equal(deserializedProject.subscribeToBuffer.mock.callCount(), 0);
        assert.equal(deserializedProject.setPaths.mock.callCount(), 0);
        assert.deepEqual(deserializedProject.getPaths(), [
          require("node:path").resolve(__dirname, "../../spec"),
        ]);
        assert.deepEqual(deserializedProject.getBuffers(), [replacement]);
        assert.equal(buffer.isDestroyed(), true);
        assert.equal(replacement.isDestroyed(), false);
      } finally {
        buffer.destroy();
      }
    });

    it("preserves persistent markers and undo history in autosave and unloading snapshots", async () => {
      await lumine.workspace.open("a");

      let bufferA = lumine.project.getBuffers()[0];
      let layerA = bufferA.addMarkerLayer({ persistent: true });
      let markerA = layerA.markPosition([0, 3]);
      const ephemeral = bufferA.addMarkerLayer({ persistent: false });
      ephemeral.markPosition([0, 1]);

      bufferA.append("!");
      notQuittingProject = buildProject({
        notificationManager: lumine.notifications,
        packageManager: lumine.packages,
        confirm: lumine.window.confirm,
        grammarRegistry: lumine.grammars,
      });

      const autosave = lumine.project.serialize({ isUnloading: false });
      assert.equal(autosave.buffers[0].markerLayers[ephemeral.id], undefined);
      await notQuittingProject.deserialize(autosave);

      assert.deepEqual(
        notQuittingProject
          .getBuffers()[0]
          .getMarkerLayer(layerA.id)
          ?.getMarker(markerA.id)
          ?.getStartPosition(),
        markerA.getStartPosition(),
      );
      assert.equal(notQuittingProject.getBuffers()[0].undo(), true);
      quittingProject = buildProject({
        notificationManager: lumine.notifications,
        packageManager: lumine.packages,
        confirm: lumine.window.confirm,
        grammarRegistry: lumine.grammars,
      });

      const shutdown = lumine.project.serialize({ isUnloading: true });
      assert.equal(shutdown.buffers[0].markerLayers[ephemeral.id], undefined);
      await quittingProject.deserialize(shutdown);

      assert.deepEqual(
        quittingProject
          .getBuffers()[0]
          .getMarkerLayer(layerA.id)
          ?.getMarker(markerA.id)
          ?.getStartPosition(),
        markerA.getStartPosition(),
      );
      assert.equal(quittingProject.getBuffers()[0].undo(), true);
    });
  });

  describe("when an editor is saved and the project has no path", () => {
    it("sets the project's path to the saved file's parent directory", async () => {
      const tempFile = temp.openSync().path;
      lumine.project.setPaths([]);
      assert.equal(lumine.project.getPaths()[0], undefined);
      let editor = await lumine.workspace.open();

      await editor.saveAs(tempFile);

      assert.equal(lumine.project.getPaths()[0], path.dirname(tempFile));
    });
  });

  describe(".replace", () => {
    let projectSpecification, projectPath1, projectPath2;
    beforeEach(() => {
      lumine.project.replace(null);
      projectPath1 = temp.mkdirSync("project-path1");
      projectPath2 = temp.mkdirSync("project-path2");
      projectSpecification = {
        paths: [projectPath1, projectPath2],
        originPath: "originPath",
        config: {
          baz: "buzz",
        },
      };
    });
    it("sets a project specification", () => {
      assert.equal(lumine.config.get("baz"), undefined);
      lumine.project.replace(projectSpecification);
      assert.deepEqual(lumine.project.getPaths(), [projectPath1, projectPath2]);
      assert.equal(lumine.config.get("baz"), "buzz");
    });

    it("clears a project through replace with no params", () => {
      assert.equal(lumine.config.get("baz"), undefined);
      lumine.project.replace(projectSpecification);
      assert.equal(lumine.config.get("baz"), "buzz");
      assert.deepEqual(lumine.project.getPaths(), [projectPath1, projectPath2]);
      lumine.project.replace();
      assert.equal(lumine.config.get("baz"), undefined);
      assert.deepEqual(lumine.project.getPaths(), []);
    });

    it("responds to change of project specification", () => {
      let wasCalled = false;
      const callback = () => {
        wasCalled = true;
      };
      lumine.project.onDidReplace(callback);
      lumine.project.replace(projectSpecification);
      assert.equal(wasCalled, true);
      wasCalled = false;
      lumine.project.replace();
      assert.equal(wasCalled, true);
    });
  });

  describe("before and after saving a buffer", () => {
    let buffer;
    beforeEach(async () => {
      buffer = await lumine.project.bufferForPath(
        path.join(require("node:path").resolve(__dirname, "../../spec"), "fixtures", "sample.js"),
      );
      buffer.retain();
    });

    afterEach(() => {
      return buffer.release();
    });

    it("emits save events on the main process", async (t) => {
      t.mock.method(lumine.project.applicationDelegate, "emitDidSavePath", () => {});
      t.mock.method(lumine.project.applicationDelegate, "emitWillSavePath", async () => 1);

      await buffer.save();

      assert.equal(lumine.project.applicationDelegate.emitDidSavePath.mock.callCount(), 1);
      assert.ok(
        lumine.project.applicationDelegate.emitDidSavePath.mock.calls.some((call) =>
          isDeepStrictEqual(call.arguments, [buffer.getPath(), 1]),
        ),
      );
      assert.equal(lumine.project.applicationDelegate.emitWillSavePath.mock.callCount(), 1);
      assert.ok(
        lumine.project.applicationDelegate.emitWillSavePath.mock.calls.some((call) =>
          isDeepStrictEqual(call.arguments, [buffer.getPath()]),
        ),
      );
    });
  });

  describe("when a watch error is thrown from the TextBuffer", () => {
    let editor = null;
    beforeEach(async () => {
      editor = await lumine.workspace.open(require.resolve("../../spec/fixtures/dir/a"));
    });

    it("creates a warning notification", (t) => {
      let noteSpy;
      lumine.notifications.onDidAddNotification((noteSpy = t.mock.fn()));

      const error = new Error("SomeError");
      error.eventType = "resurrect";
      editor.buffer.emitter.emit("will-throw-watch-error", {
        handle: t.mock.fn(),
        error,
      });

      assert.notEqual(noteSpy.mock.callCount(), 0);

      const notification = noteSpy.mock.calls.at(-1).arguments[0];
      assert.equal(notification.getType(), "warning");
      assert.equal(notification.getMessage(), "Unable to read file after a filesystem event");
      assert.equal(
        notification.getDetail(),
        `Path: ${editor.getPath()}\nEvent: resurrect\nSomeError`,
      );
    });
  });

  describe("when a custom repository-provider service is provided", () => {
    let fakeRepositoryProvider, fakeRepository;

    beforeEach(() => {
      fakeRepository = {
        workingDirectory: null,
        destroyed: false,
        getWorkingDirectory() {
          return this.workingDirectory;
        },
        getPath() {
          return path.join(this.workingDirectory, ".git");
        },
        isDestroyed() {
          return this.destroyed;
        },
        onDidDestroy() {
          return { dispose() {} };
        },
        destroy() {
          this.destroyed = true;
        },
      };
      fakeRepositoryProvider = {
        repositoryForPath(filePath) {
          fakeRepository.workingDirectory = filePath;
          return Promise.resolve(fakeRepository);
        },
        getRepositoryForPath(filePath) {
          fakeRepository.workingDirectory = filePath;
          return fakeRepository;
        },
      };
    });

    it("uses it to create repositories for any paths that need one", async () => {
      const projectPath = temp.mkdirSync("lumine-project");
      lumine.project.setPaths([projectPath]);
      assert.equal(lumine.repositories.getForPath(projectPath), null);

      lumine.packages.serviceHub.provide(
        "project.repository-provider",
        "1.0.0",
        fakeRepositoryProvider,
      );
      assert.equal(await lumine.repositories.resolveForPath(projectPath), fakeRepository);
    });

    it("allows a newly provided repository to become the nearest repository", async () => {
      const projectPath = lumine.project.getPaths()[0];
      const repository = await lumine.repositories.resolveForPath(projectPath);
      assert.ok(repository);

      lumine.packages.serviceHub.provide(
        "project.repository-provider",
        "1.0.0",
        fakeRepositoryProvider,
      );
      assert.equal(await lumine.repositories.resolveForPath(projectPath), fakeRepository);
      assert.equal(repository.isDestroyed(), false);
    });

    it("stops using it to create repositories when the service is removed", () => {
      lumine.project.setPaths([]);

      const disposable = lumine.packages.serviceHub.provide(
        "project.repository-provider",
        "1.0.0",
        fakeRepositoryProvider,
      );

      disposable.dispose();
      const projectPath = temp.mkdirSync("lumine-project");
      lumine.project.addPath(projectPath);
      assert.equal(lumine.repositories.getForPath(projectPath), null);
    });

    it("discards an in-flight result from a provider that was removed", async () => {
      lumine.project.setPaths([]);
      const projectPath = temp.mkdirSync("removed-repository-provider");
      let resolveRepository;
      const disposable = lumine.packages.serviceHub.provide(
        "project.repository-provider",
        "1.0.0",
        {
          repositoryForPath: () =>
            new Promise((resolve) => {
              resolveRepository = resolve;
            }),
        },
      );

      const pending = lumine.repositories.resolveForPath(projectPath);
      await Promise.resolve();
      disposable.dispose();
      resolveRepository(fakeRepository);

      assert.equal(await pending, null);
      await Promise.resolve();
      assert.ok(!lumine.repositories.getRepositories().includes(fakeRepository));
    });
  });

  describe("when a custom directory-provider service is provided", () => {
    class DummyDirectory {
      constructor(aPath) {
        this.path = aPath;
      }
      getPath() {
        return this.path;
      }
      getFile() {
        return {
          existsSync() {
            return false;
          },
        };
      }
      getSubdirectory() {
        return {
          existsSync() {
            return false;
          },
        };
      }
      isRoot() {
        return true;
      }
      existsSync() {
        return this.path.endsWith("does-exist");
      }
      contains(filePath) {
        return filePath.startsWith(this.path);
      }
      onDidChangeFiles(callback) {
        onDidChangeFilesCallback = callback;
        return { dispose: () => {} };
      }
    }

    let serviceDisposable = null;
    let onDidChangeFilesCallback = null;

    beforeEach(() => {
      serviceDisposable = lumine.packages.serviceHub.provide(
        "project.directory-provider",
        "1.0.0",
        {
          directoryForURISync(uri) {
            if (uri.startsWith("ssh://")) {
              return new DummyDirectory(uri);
            } else {
              return null;
            }
          },
        },
      );
      onDidChangeFilesCallback = null;
    });

    it("uses the provider's custom directories for any paths that it handles", () => {
      const localPath = temp.mkdirSync("local-path");
      const remotePath = "ssh://foreign-directory:8080/does-exist";

      lumine.project.setPaths([localPath, remotePath]);

      let directories = lumine.project.getDirectories();
      assert.equal(directories[0].getPath(), localPath);
      assert.equal(directories[0] instanceof ProjectDirectory, true);
      assert.equal(directories[1].getPath(), remotePath);
      assert.equal(directories[1] instanceof DummyDirectory, true);

      // It does not add new remote paths that do not exist
      const nonExistentRemotePath = "ssh://another-directory:8080/does-not-exist";
      lumine.project.addPath(nonExistentRemotePath);
      assert.equal(lumine.project.getDirectories().length, 2);

      // It adds new remote paths if their directories exist.
      const newRemotePath = "ssh://another-directory:8080/does-exist";
      lumine.project.addPath(newRemotePath);
      directories = lumine.project.getDirectories();
      assert.equal(directories[2].getPath(), newRemotePath);
      assert.equal(directories[2] instanceof DummyDirectory, true);
    });

    it("stops using the provider when the service is removed", () => {
      serviceDisposable.dispose();
      lumine.project.setPaths(["ssh://foreign-directory:8080/does-exist"]);
      assert.equal(lumine.project.getDirectories().length, 0);
    });

    it("uses the custom onDidChangeFiles as the watcher if available", async (t) => {
      // Ensure that all preexisting watchers are stopped
      await lumine.fileWatchClient.disposeAll();

      const remotePath = "ssh://another-directory:8080/does-exist";
      lumine.project.setPaths([remotePath]);
      await lumine.project.getWatcherPromise(remotePath);

      assert.notEqual(onDidChangeFilesCallback, null);

      const changeSpy = t.mock.fn();
      const disposable = lumine.project.onDidChangeFiles(changeSpy);

      const events = [{ action: "created", path: remotePath + "/test.txt" }];
      onDidChangeFilesCallback(events);

      assert.ok(changeSpy.mock.calls.some((call) => isDeepStrictEqual(call.arguments, [events])));
      disposable.dispose();
    });
  });

  describe(".open(path)", () => {
    let absolutePath, newBufferHandler;

    beforeEach((t) => {
      absolutePath = require.resolve("../../spec/fixtures/dir/a");
      newBufferHandler = t.mock.fn();
      lumine.project.onDidAddBuffer(newBufferHandler);
    });

    describe("when given an absolute path that isn't currently open", () => {
      it("returns a new edit session for the given path and emits 'buffer-created'", async () => {
        let editor = await lumine.workspace.open(absolutePath);

        assert.equal(editor.buffer.getPath(), absolutePath);
        assert.ok(
          newBufferHandler.mock.calls.some((call) =>
            isDeepStrictEqual(call.arguments, [editor.buffer]),
          ),
        );
      });
    });

    describe("when given a relative path that isn't currently opened", () => {
      it("returns a new edit session for the given path (relative to the project root) and emits 'buffer-created'", async () => {
        let editor = await lumine.workspace.open(absolutePath);

        assert.equal(editor.buffer.getPath(), absolutePath);
        assert.ok(
          newBufferHandler.mock.calls.some((call) =>
            isDeepStrictEqual(call.arguments, [editor.buffer]),
          ),
        );
      });
    });

    describe("when passed the path to a buffer that is currently opened", () => {
      it("returns a new edit session containing currently opened buffer", async () => {
        let editor = await lumine.workspace.open(absolutePath);
        let buffer;

        newBufferHandler.mock.resetCalls();

        buffer = (await lumine.workspace.open(absolutePath)).buffer;
        assert.equal(buffer, editor.buffer);

        buffer = (await lumine.workspace.open("a")).buffer;
        assert.equal(buffer, editor.buffer);
        assert.equal(newBufferHandler.mock.callCount(), 0);
      });
    });

    describe("when not passed a path", () => {
      it("returns a new edit session and emits 'buffer-created'", async () => {
        let editor = await lumine.workspace.open();

        assert.equal(editor.buffer.getPath(), undefined);
        assert.ok(
          newBufferHandler.mock.calls.some((call) =>
            isDeepStrictEqual(call.arguments, [editor.buffer]),
          ),
        );
      });
    });
  });

  describe(".bufferForPath(path)", () => {
    let buffer = null;

    beforeEach(async () => {
      buffer = await lumine.project.bufferForPath("a");
      buffer.retain();
    });

    afterEach(() => {
      return buffer.release();
    });

    describe("when opening a previously opened path", () => {
      it("does not create a new buffer", async () => {
        assert.equal(await lumine.project.bufferForPath("a"), buffer);
        assert.notEqual(await lumine.project.bufferForPath("b"), buffer);

        const [buffer1, buffer2] = await Promise.all([
          lumine.project.bufferForPath("c"),
          lumine.project.bufferForPath("c"),
        ]);

        assert.equal(buffer1, buffer2);
      });

      it("retries loading the buffer if it previously failed", async (t) => {
        const error = new Error("Could not open file");
        t.mock.method(TextBuffer, "load", () => Promise.reject(error));
        await lumine.project.bufferForPath("b").catch((e) => assert.equal(e, error));

        TextBuffer.load.mock.restore();
        await lumine.project.bufferForPath("b");
      });

      it("creates a new buffer if the previous buffer was destroyed", async () => {
        buffer.release();
        assert.notEqual(await lumine.project.bufferForPath("b"), buffer);
      });
    });
  });

  describe("asynchronous buffer load ownership", () => {
    const filePath = path.join(
      require("node:path").resolve(__dirname, "../../spec"),
      "fixtures",
      "sample.js",
    );
    let project, grammarRegistry, buffers;
    const deferred = () => {
      let resolve, reject;
      const promise = new Promise((resolvePromise, rejectPromise) => {
        resolve = resolvePromise;
        reject = rejectPromise;
      });
      return { promise, resolve, reject };
    };
    const createBuffer = () => {
      const buffer = new TextBuffer({ text: "loaded contents" });
      testMocks.method(buffer, "getPath", () => filePath);
      testMocks.method(buffer, "destroy");
      buffers.push(buffer);
      return buffer;
    };

    beforeEach((t) => {
      buffers = [];
      grammarRegistry = {
        autoAssignLanguageMode: t.mock.fn(),
        maintainLanguageMode: t.mock.fn(() => new Disposable()),
      };
      project = buildProject({
        notificationManager: lumine.notifications,
        packageManager: lumine.packages,
        grammarRegistry,
      });
    });

    afterEach(() => {
      for (const buffer of buffers) {
        if (!buffer.isDestroyed()) buffer.destroy();
      }
    });

    for (const oldResult of ["success", "failure"]) {
      it(`keeps the new same-path load when an obsolete load ends with ${oldResult}`, async (t) => {
        const oldRead = deferred();
        const newRead = deferred();
        const oldBuffer = createBuffer();
        const newBuffer = createBuffer();
        const readError = new Error("Old load failed");
        t.mock.method(
          TextBuffer,
          "load",
          (
            (values) => () =>
              values.shift()
          )([oldRead.promise, newRead.promise]),
        );
        t.mock.method(project, "addBuffer");
        const added = t.mock.fn();
        const previous = project.bufferForPath(filePath).catch((error) => error);
        const oldLoads = project.loadPromisesByPath;
        project.reset(lumine.packages);
        project.onDidAddBuffer(added);
        const current = project.bufferForPath(filePath);
        const currentSlot = project.loadPromisesByPath[filePath];
        assert.notEqual(project.loadPromisesByPath, oldLoads);
        if (oldResult === "success") oldRead.resolve(oldBuffer);
        else oldRead.reject(readError);

        const cancellation = await previous;
        assert.equal(cancellation.code, "ABORT_ERR");
        if (oldResult === "failure") assert.equal(cancellation.cause, readError);
        else assert.equal(oldBuffer.destroy.mock.callCount(), 1);
        assert.equal(project.loadPromisesByPath[filePath], currentSlot);
        assert.deepEqual(project.getBuffers(), []);
        assert.deepEqual(project.getPaths(), []);
        assert.equal(grammarRegistry.autoAssignLanguageMode.mock.callCount(), 0);
        const concurrent = project.bufferForPath(filePath);
        assert.equal(TextBuffer.load.mock.callCount(), 2);
        newRead.resolve(newBuffer);

        assert.equal(await current, newBuffer);
        assert.equal(await concurrent, newBuffer);
        assert.deepEqual(project.getBuffers(), [newBuffer]);
        assert.equal(project.addBuffer.mock.callCount(), 1);
        assert.equal(grammarRegistry.autoAssignLanguageMode.mock.callCount(), 0);
        assert.equal(grammarRegistry.maintainLanguageMode.mock.callCount(), 1);
        assert.equal(added.mock.callCount(), 1);
        assert.ok(added.mock.calls.some((call) => isDeepStrictEqual(call.arguments, [newBuffer])));
        assert.equal(project.loadPromisesByPath[filePath], undefined);
      });
    }

    it("disposes a late buffer after destruction and rejects future loads without starting them", async (t) => {
      const read = deferred();
      const buffer = createBuffer();
      t.mock.method(TextBuffer, "load", () => read.promise);
      const loading = project.bufferForPath(filePath).catch((error) => error);
      const oldLoads = project.loadPromisesByPath;
      project.destroy();
      assert.notEqual(project.loadPromisesByPath, oldLoads);
      read.resolve(buffer);

      assert.equal((await loading).code, "ABORT_ERR");
      assert.equal(buffer.destroy.mock.callCount(), 1);
      assert.deepEqual(project.getBuffers(), []);
      assert.deepEqual(project.getPaths(), []);
      assert.equal(grammarRegistry.autoAssignLanguageMode.mock.callCount(), 0);
      assert.equal(grammarRegistry.maintainLanguageMode.mock.callCount(), 0);
      const future = await project.bufferForPath(filePath).catch((error) => error);
      assert.equal(future.code, "ABORT_ERR");
      assert.equal(TextBuffer.load.mock.callCount(), 1);
    });

    it("publishes a buffer once for concurrent consumers in the current generation", async (t) => {
      const read = deferred();
      const buffer = createBuffer();
      t.mock.method(TextBuffer, "load", () => read.promise);
      t.mock.method(project, "addBuffer");
      const added = t.mock.fn();
      project.onDidAddBuffer(added);
      const first = project.bufferForPath(filePath);
      const second = project.bufferForPath(filePath);
      assert.equal(TextBuffer.load.mock.callCount(), 1);
      read.resolve(buffer);

      assert.equal(await first, buffer);
      assert.equal(await second, buffer);
      assert.deepEqual(project.getBuffers(), [buffer]);
      assert.equal(project.addBuffer.mock.callCount(), 1);
      assert.equal(grammarRegistry.autoAssignLanguageMode.mock.callCount(), 0);
      assert.equal(grammarRegistry.maintainLanguageMode.mock.callCount(), 1);
      assert.equal(added.mock.callCount(), 1);
    });

    it("does not subscribe or publish a buffer when grammar maintenance resets its project", async (t) => {
      const buffer = createBuffer();
      const disposeGrammar = t.mock.fn();
      grammarRegistry.maintainLanguageMode.mock.mockImplementation(() => {
        project.reset(lumine.packages);
        return new Disposable(disposeGrammar);
      });
      t.mock.method(TextBuffer, "load", constant(Promise.resolve(buffer)));
      t.mock.method(project, "subscribeToBuffer");
      const added = t.mock.fn();
      project.onDidAddBuffer(added);

      const cancellation = await project.bufferForPath(filePath).catch((error) => error);

      assert.equal(cancellation.code, "ABORT_ERR");
      assert.equal(buffer.destroy.mock.callCount(), 1);
      assert.equal(disposeGrammar.mock.callCount(), 1);
      assert.equal(project.subscribeToBuffer.mock.callCount(), 0);
      assert.equal(added.mock.callCount(), 0);
      assert.deepEqual(project.getBuffers(), []);
      assert.deepEqual(project.getPaths(), []);
    });
  });

  describe(".repositoryForDirectory(directory)", () => {
    it("resolves to null when the directory does not have a repository", async () => {
      const directory = new ProjectDirectory("/tmp");
      const result = await lumine.project.repositoryForDirectory(directory);

      assert.equal(result, null);
      assert.ok(lumine.project.repositoryDiscovery.repositoryProviders.length > 0);
      assert.equal(
        lumine.project.repositoryDiscovery.repositoryPromisesByPath.has(
          path.resolve(directory.getPath()),
        ),
        false,
      );
    });

    it("resolves to a GitRepository and is cached when the given directory is a Git repo", async () => {
      const directory = new ProjectDirectory(
        path.join(require("node:path").resolve(__dirname, "../../spec"), ".."),
      );

      const promise = lumine.project.repositoryForDirectory(directory);
      const result = await promise;

      assert.ok(result instanceof GitRepository);
      const dirPath = directory.getRealPathSync();
      assert.equal(result.getPath(), path.join(dirPath, ".git"));

      // Verify that the repository identity is cached.
      assert.equal(await lumine.project.repositoryForDirectory(directory), result);
    });

    it("creates a new repository if a previous one with the same directory had been destroyed", async () => {
      let repository;
      const directory = new ProjectDirectory(
        path.join(require("node:path").resolve(__dirname, "../../spec"), ".."),
      );

      repository = await lumine.project.repositoryForDirectory(directory);

      assert.equal(repository.isDestroyed(), false);
      repository.destroy();
      assert.equal(repository.isDestroyed(), true);

      repository = await lumine.project.repositoryForDirectory(directory);

      assert.equal(repository.isDestroyed(), false);
    });
  });

  describe(".repositoryForPath(filePath)", () => {
    const projectWithRepositoryProviders = (repositoryProviders) => {
      const project = Object.create(Project.prototype);
      project.alive = true;
      project.repositoryDiscovery = new RepositoryDiscovery({
        providers: repositoryProviders,
        isAvailable: () => !project.isDestroyed(),
      });
      return project;
    };

    it("resolves to null for a falsy path", async () => {
      assert.equal(await lumine.project.repositoryForPath(""), null);
      assert.equal(await lumine.project.repositoryForPath(null), null);
    });

    it("resolves to null when the path is not inside a repository", async () => {
      const dir = temp.mkdirSync("linter-no-repo");
      assert.equal(await lumine.project.repositoryForPath(path.join(dir, "file.txt")), null);
    });

    it("resolves the repository that contains a given file path", async () => {
      // The caller passes a file path (not a Directory); it resolves to the
      // repository containing that file, mirroring repositoryForDirectory.
      const filePath = path.join(
        require("node:path").resolve(__dirname, "../../spec"),
        "project-spec.js",
      );
      const result = await lumine.project.repositoryForPath(filePath);

      assert.ok(result instanceof GitRepository);
      const dirPath = new ProjectDirectory(
        path.join(require("node:path").resolve(__dirname, "../../spec"), ".."),
      ).getRealPathSync();
      assert.equal(result.getPath(), path.join(dirPath, ".git"));
    });

    it("does not construct a Directory on the built-in asynchronous path", async (t) => {
      t.mock.method(lumine.project, "getDirectoryForProjectPath", () => {
        throw new Error("synchronous directory lookup");
      });

      const result = await lumine.project.repositoryForPath(
        path.join(require("node:path").resolve(__dirname, "../../spec"), "project-spec.js"),
      );

      assert.ok(result instanceof GitRepository);
      assert.equal(lumine.project.getDirectoryForProjectPath.mock.callCount(), 0);
    });

    it("waits for every provider before sweeping unregistered built-in results", async (t) => {
      let resolveSlowProvider;
      const repository = {};
      const fastProvider = {
        repositoryForPath: async () => repository,
        sweepUnregisteredRepositories: t.mock.fn(),
      };
      const slowProvider = {
        repositoryForPath: () =>
          new Promise((resolve) => {
            resolveSlowProvider = resolve;
          }),
      };
      const project = projectWithRepositoryProviders([slowProvider, fastProvider]);
      const pending = project.repositoryForPathFromProviders(
        path.join(temp.mkdirSync("provider-aggregate"), "file.txt"),
        { refresh: true },
      );
      await new Promise((resolve) => setImmediate(resolve));
      assert.equal(fastProvider.sweepUnregisteredRepositories.mock.callCount(), 0);

      resolveSlowProvider(null);
      assert.equal(await pending, repository);
      await new Promise((resolve) => setImmediate(resolve));
      await new Promise((resolve) => setImmediate(resolve));
      assert.notEqual(fastProvider.sweepUnregisteredRepositories.mock.callCount(), 0);
    });

    it("waits for slower discovery before sweeping after another provider rejects", async (t) => {
      let resolveSlowProvider;
      const sweepingProvider = {
        repositoryForPath: () =>
          new Promise((resolve) => {
            resolveSlowProvider = resolve;
          }),
        sweepUnregisteredRepositories: t.mock.fn(),
      };
      const rejectingProvider = {
        repositoryForPath: async () => {
          throw new Error("provider failed");
        },
      };
      const project = projectWithRepositoryProviders([rejectingProvider, sweepingProvider]);
      const pending = project.repositoryForPathFromProviders(
        path.join(temp.mkdirSync("rejecting-provider-aggregate"), "file.txt"),
        { refresh: true },
      );
      await assert.rejects(pending, { message: /provider failed/ });
      await new Promise((resolve) => setImmediate(resolve));
      assert.equal(sweepingProvider.sweepUnregisteredRepositories.mock.callCount(), 0);

      resolveSlowProvider({});
      await new Promise((resolve) => setImmediate(resolve));
      await new Promise((resolve) => setImmediate(resolve));
      assert.notEqual(sweepingProvider.sweepUnregisteredRepositories.mock.callCount(), 0);
    });
  });

  describe(".setPaths(paths, options)", () => {
    it("reports normalized roots without duplicate file inputs", (t) => {
      const filePath = require.resolve("../../spec/fixtures/dir/a");
      const didChangePaths = t.mock.fn();
      const subscription = lumine.project.onDidChangePaths(didChangePaths);
      try {
        lumine.project.setPaths([filePath, filePath]);

        assert.deepEqual(
          didChangePaths.mock.calls.map((call) => call.arguments),
          [[[path.dirname(filePath)]]],
        );
        assert.deepEqual(didChangePaths.mock.calls.at(-1).arguments[0], lumine.project.getPaths());
      } finally {
        subscription.dispose();
      }
    });

    it("reports accepted roots before rejecting missing paths", (t) => {
      const root = temp.mkdirSync("exists");
      const missing = path.join(root, "missing", "child");
      const didChangePaths = t.mock.fn();
      const subscription = lumine.project.onDidChangePaths(didChangePaths);
      try {
        assert.throws(
          () => lumine.project.setPaths([root, missing], { mustExist: true, exact: true }),
          { message: "One or more project directories do not exist" },
        );

        assert.deepEqual(
          didChangePaths.mock.calls.map((call) => call.arguments),
          [[[root]]],
        );
        assert.deepEqual(didChangePaths.mock.calls.at(-1).arguments[0], lumine.project.getPaths());
      } finally {
        subscription.dispose();
      }
    });

    describe("when path is a file", () => {
      it("sets its path to the file's parent directory and updates the root directory", () => {
        const filePath = require.resolve("../../spec/fixtures/dir/a");
        lumine.project.setPaths([filePath]);
        assert.deepEqual(lumine.project.getPaths()[0], path.dirname(filePath));
        assert.deepEqual(lumine.project.getDirectories()[0].path, path.dirname(filePath));
      });
    });

    describe("when path is a directory", () => {
      it("assigns the directories and repositories", async () => {
        const directory1 = temp.mkdirSync("non-git-repo");
        const directory2 = temp.mkdirSync("git-repo1");
        const directory3 = temp.mkdirSync("git-repo2");

        const gitDirPath = fs.absolute(
          path.join(
            require("node:path").resolve(__dirname, "../../spec"),
            "fixtures",
            "git",
            "master.git",
          ),
        );
        fs.copySync(gitDirPath, path.join(directory2, ".git"));
        fs.copySync(gitDirPath, path.join(directory3, ".git"));

        lumine.project.setPaths([directory1, directory2, directory3]);

        const repo1 = lumine.repositories.getForPath(directory1);
        const [repo2, repo3] = await Promise.all([
          lumine.repositories.resolveForPath(directory2),
          lumine.repositories.resolveForPath(directory3),
        ]);
        assert.equal(repo1, null);
        // The short head is read from the refs snapshot, loaded on demand.
        await repo2.ensureRefsSnapshot();
        await repo3.ensureRefsSnapshot();
        assert.equal(repo2.getShortHead(), "master");
        // `realpathSync.native` canonicalizes 8.3 short path segments (e.g. a
        // shortened temp dir) to their long form, matching how the repository
        // resolves its path. Plain `realpathSync` leaves them short.
        assert.equal(repo2.getPath(), fs.realpathSync.native(path.join(directory2, ".git")));
        assert.equal(repo3.getShortHead(), "master");
        assert.equal(repo3.getPath(), fs.realpathSync.native(path.join(directory3, ".git")));
      });

      it("calls callbacks registered with ::onDidChangePaths", (t) => {
        const onDidChangePathsSpy = t.mock.fn();
        lumine.project.onDidChangePaths(onDidChangePathsSpy);

        const paths = [temp.mkdirSync("dir1"), temp.mkdirSync("dir2")];
        lumine.project.setPaths(paths);

        assert.equal(onDidChangePathsSpy.mock.callCount(), 1);
        assert.deepEqual(onDidChangePathsSpy.mock.calls.at(-1).arguments[0], paths);
      });

      it("optionally throws an error with any paths that did not exist", () => {
        const paths = [
          temp.mkdirSync("exists0"),
          "/doesnt-exists/0",
          temp.mkdirSync("exists1"),
          "/doesnt-exists/1",
        ];

        try {
          lumine.project.setPaths(paths, { mustExist: true });
          assert.equal("no exception thrown", undefined);
        } catch (e) {
          assert.deepEqual(e.missingProjectPaths, [paths[1], paths[3]]);
        }

        assert.deepEqual(lumine.project.getPaths(), [paths[0], paths[2]]);
      });
    });

    describe("when no paths are given", () => {
      it("clears its path", () => {
        lumine.project.setPaths([]);
        assert.deepEqual(lumine.project.getPaths(), []);
        assert.deepEqual(lumine.project.getDirectories(), []);
      });
    });

    it("normalizes the path to remove consecutive slashes, ., and .. segments", () => {
      lumine.project.setPaths([
        `${require.resolve("../../spec/fixtures/dir/a")}${path.sep}b${path.sep}${path.sep}..`,
      ]);
      assert.deepEqual(
        lumine.project.getPaths()[0],
        path.dirname(require.resolve("../../spec/fixtures/dir/a")),
      );
      assert.deepEqual(
        lumine.project.getDirectories()[0].path,
        path.dirname(require.resolve("../../spec/fixtures/dir/a")),
      );
    });
  });

  describe(".addPath(path, options)", () => {
    it("calls callbacks registered with ::onDidChangePaths", (t) => {
      const onDidChangePathsSpy = t.mock.fn();
      lumine.project.onDidChangePaths(onDidChangePathsSpy);

      const [oldPath] = lumine.project.getPaths();

      const newPath = temp.mkdirSync("dir");
      lumine.project.addPath(newPath);

      assert.equal(onDidChangePathsSpy.mock.callCount(), 1);
      assert.deepEqual(onDidChangePathsSpy.mock.calls.at(-1).arguments[0], [oldPath, newPath]);
    });

    it("doesn't add redundant paths", (t) => {
      const onDidChangePathsSpy = t.mock.fn();
      lumine.project.onDidChangePaths(onDidChangePathsSpy);
      const [oldPath] = lumine.project.getPaths();

      // Doesn't re-add an existing root directory
      lumine.project.addPath(oldPath);
      assert.deepEqual(lumine.project.getPaths(), [oldPath]);
      assert.equal(onDidChangePathsSpy.mock.callCount(), 0);

      // Doesn't add an entry for a file-path within an existing root directory
      lumine.project.addPath(path.join(oldPath, "some-file.txt"));
      assert.deepEqual(lumine.project.getPaths(), [oldPath]);
      assert.equal(onDidChangePathsSpy.mock.callCount(), 0);

      // Does add an entry for a directory within an existing directory
      const newPath = path.join(oldPath, "a-dir");
      lumine.project.addPath(newPath);
      assert.deepEqual(lumine.project.getPaths(), [oldPath, newPath]);
      assert.notEqual(onDidChangePathsSpy.mock.callCount(), 0);
    });

    it("doesn't add non-existent directories", () => {
      const previousPaths = lumine.project.getPaths();
      lumine.project.addPath("/this-definitely/does-not-exist");
      assert.deepEqual(lumine.project.getPaths(), previousPaths);
    });

    it("optionally throws on non-existent directories", () => {
      assert.throws(() =>
        lumine.project.addPath("/this-definitely/does-not-exist", {
          mustExist: true,
        }),
      );
    });
  });

  describe(".addPaths(projectPaths, options)", () => {
    it("adds multiple paths and emits a single did-change-paths event", (t) => {
      const onDidChangePathsSpy = t.mock.fn();
      lumine.project.onDidChangePaths(onDidChangePathsSpy);

      const [oldPath] = lumine.project.getPaths();
      const newPath1 = temp.mkdirSync("dir1");
      const newPath2 = temp.mkdirSync("dir2");
      lumine.project.addPaths([newPath1, newPath2]);

      assert.deepEqual(lumine.project.getPaths(), [oldPath, newPath1, newPath2]);
      assert.equal(onDidChangePathsSpy.mock.callCount(), 1);
      assert.deepEqual(onDidChangePathsSpy.mock.calls.at(-1).arguments[0], [
        oldPath,
        newPath1,
        newPath2,
      ]);
    });

    it("does not fire an event if all paths are already project paths", (t) => {
      const onDidChangePathsSpy = t.mock.fn();
      lumine.project.onDidChangePaths(onDidChangePathsSpy);

      const [oldPath] = lumine.project.getPaths();
      lumine.project.addPaths([oldPath]);

      assert.equal(onDidChangePathsSpy.mock.callCount(), 0);
    });

    it("fires an event if only some paths are already project paths", (t) => {
      const onDidChangePathsSpy = t.mock.fn();
      lumine.project.onDidChangePaths(onDidChangePathsSpy);

      const [oldPath] = lumine.project.getPaths();
      const newPath = temp.mkdirSync("dir");
      lumine.project.addPaths([oldPath, newPath]);

      assert.deepEqual(lumine.project.getPaths(), [oldPath, newPath]);
      assert.equal(onDidChangePathsSpy.mock.callCount(), 1);
    });
  });

  describe(".removePath(path)", () => {
    let onDidChangePathsSpy = null;

    beforeEach((t) => {
      onDidChangePathsSpy = t.mock.fn();
      lumine.project.onDidChangePaths(onDidChangePathsSpy);
    });

    it("removes the directory and repository for the path", () => {
      const result = lumine.project.removePath(lumine.project.getPaths()[0]);
      assert.deepEqual(lumine.project.getDirectories(), []);
      assert.deepEqual(lumine.repositories.getRepositories(), []);
      assert.deepEqual(lumine.project.getPaths(), []);
      assert.equal(result, true);
      assert.notEqual(onDidChangePathsSpy.mock.callCount(), 0);
    });

    it("does nothing if the path is not one of the project's root paths", () => {
      const originalPaths = lumine.project.getPaths();
      const result = lumine.project.removePath(originalPaths[0] + "xyz");
      assert.equal(result, false);
      assert.deepEqual(lumine.project.getPaths(), originalPaths);
      assert.equal(onDidChangePathsSpy.mock.callCount(), 0);
    });

    it("doesn't destroy the repository if it is shared by another root directory", async () => {
      lumine.project.setPaths([
        require("node:path").resolve(__dirname, "../../spec"),
        path.join(require("node:path").resolve(__dirname, "../../spec"), "..", "src"),
      ]);
      const repository = await lumine.repositories.resolveForPath(
        require("node:path").resolve(__dirname, "../../spec"),
      );
      lumine.project.removePath(require("node:path").resolve(__dirname, "../../spec"));
      assert.deepEqual(lumine.project.getPaths(), [
        path.join(require("node:path").resolve(__dirname, "../../spec"), "..", "src"),
      ]);
      assert.equal(repository.isDestroyed(), false);
      assert.equal(repository.isSubmodule("src"), false);
    });

    it("removes a path that is represented as a URI", () => {
      lumine.packages.serviceHub.provide("project.directory-provider", "1.0.0", {
        directoryForURISync(uri) {
          return {
            getPath() {
              return uri;
            },
            getSubdirectory() {
              return {};
            },
            isRoot() {
              return true;
            },
            existsSync() {
              return true;
            },
            off() {},
          };
        },
      });

      const ftpURI = "ftp://example.com/some/folder";

      lumine.project.setPaths([ftpURI]);
      assert.deepEqual(lumine.project.getPaths(), [ftpURI]);

      lumine.project.removePath(ftpURI);
      assert.deepEqual(lumine.project.getPaths(), []);
    });
  });

  describe(".onDidChangeFiles()", () => {
    let sub;
    let events;
    let checkCallback = () => {};

    beforeEach(() => {
      events = [];
      sub = lumine.project.onDidChangeFiles((incoming) => {
        events.push(...incoming);
        checkCallback();
      });
    });

    afterEach(() => {
      return sub.dispose();
    });

    // Watcher-event round-trips on a loaded CI runner can far exceed the
    // default spec deadline.
    const CHANGE_NOTIFICATION_DEADLINE = 30000;

    const waitForEvents = (paths) => {
      // No `realpathSync` here: project watchers are armed with
      // `realPaths: false`, so an event names the file the way its root was
      // registered. On macOS the temp directory is a symlink (`/var` ->
      // `/private/var`), which is exactly the case that used to force a
      // conversion on this side.
      const remaining = new Set(paths);
      return new Promise((resolve, reject) => {
        let expireTimeoutId;
        checkCallback = () => {
          for (let event of events) {
            remaining.delete(event.path);
          }
          if (remaining.size === 0) {
            clearTimeout(expireTimeoutId);
            resolve();
          }
        };

        const expire = () => {
          checkCallback = () => {};
          console.error("Paths not seen:", remaining);
          reject(new Error("Expired before all expected events were delivered."));
        };

        expireTimeoutId = setTimeout(expire, 10000);
        checkCallback();
      });
    };

    it(
      "reports filesystem changes within project paths",
      { timeout: CHANGE_NOTIFICATION_DEADLINE },
      async () => {
        const dirOne = temp.mkdirSync("lumine-spec-project-one");
        const fileOne = path.join(dirOne, "file-one.txt");
        const fileTwo = path.join(dirOne, "file-two.txt");
        const dirTwo = temp.mkdirSync("lumine-spec-project-two");
        const fileThree = path.join(dirTwo, "file-three.txt");

        // Ensure that all preexisting watchers are stopped
        await lumine.fileWatchClient.disposeAll();

        lumine.project.setPaths([dirOne]);
        await lumine.project.getWatcherPromise(dirOne);

        // The watcher promise confirms the subscription exists, but events can
        // still be dropped in the watcher's start-up window. Prove the watch is
        // delivering before the real writes: touch a probe file (with fresh
        // content each attempt) until its event arrives.
        const probeFile = path.join(dirOne, "probe.txt");
        await new Promise((resolve) => {
          let probeCount = 0;
          let probeTimer;
          checkCallback = () => {
            if (events.some((event) => event.path === probeFile)) {
              clearInterval(probeTimer);
              resolve();
            }
          };
          const probe = () => {
            probeCount++;
            fs.writeFileSync(probeFile, `probe ${probeCount}`);
          };
          probeTimer = setInterval(probe, 500);
          probe();
        });
        events = [];

        assert.deepEqual(lumine.project.watchersByPath.get(dirTwo), undefined);
        fs.writeFileSync(fileThree, "three\n");
        fs.writeFileSync(fileTwo, "two\n");
        fs.writeFileSync(fileOne, "one\n");
        await waitForEvents([fileOne, fileTwo]);
        assert.ok(!events.some((event) => event.path === fileThree));
      },
    );

    it(
      "removes and rediscovers a real repository moved by the recursive watcher",
      { timeout: CHANGE_NOTIFICATION_DEADLINE },
      async () => {
        const rootPath = temp.mkdirSync("lumine-real-repository-move");
        const originalPath = path.join(rootPath, "packages", "original");
        const movedPath = path.join(rootPath, "packages", "renamed");
        fs.copySync(
          path.join(
            require("node:path").resolve(__dirname, "../../spec"),
            "fixtures",
            "git",
            "working-dir",
          ),
          originalPath,
        );
        fs.renameSync(path.join(originalPath, "git.git"), path.join(originalPath, ".git"));
        const previousWatchDiscovery = lumine.config.get("git.watchDiscovery");
        const previousWatchDepth = lumine.config.get("git.watchDepth");

        await lumine.fileWatchClient.disposeAll();
        lumine.project.setPaths([rootPath]);
        await lumine.project.getWatcherPromise(rootPath);
        const probeFile = path.join(rootPath, "probe.txt");
        await new Promise((resolve) => {
          let probeCount = 0;
          let probeTimer;
          checkCallback = () => {
            if (events.some((event) => event.path === probeFile)) {
              clearInterval(probeTimer);
              resolve();
            }
          };
          const probe = () => {
            probeCount++;
            fs.writeFileSync(probeFile, `probe ${probeCount}`);
          };
          probeTimer = setInterval(probe, 500);
          probe();
        });
        events = [];

        const original = await lumine.repositories.resolveForPath(originalPath, {
          refresh: true,
        });
        const added = [];
        const removed = [];
        const addedSubscription = lumine.repositories.onDidAddRepository((repository) =>
          added.push(repository),
        );
        const removedSubscription = lumine.repositories.onDidRemoveRepository((repository) =>
          removed.push(repository),
        );
        lumine.config.set("git.watchDiscovery", false);
        lumine.config.set("git.watchDepth", 1);
        try {
          fs.renameSync(originalPath, movedPath);
          const moved = await new Promise((resolve, reject) => {
            let poll;
            const timeout = setTimeout(() => {
              clearInterval(poll);
              reject(
                new Error(
                  `Timed out waiting for moved repository discovery: ${JSON.stringify(events)}`,
                ),
              );
            }, 20000);
            poll = setInterval(() => {
              const repository = lumine.repositories.getForPath(movedPath);
              if (!original.isDestroyed() || !repository || repository === original) return;
              clearTimeout(timeout);
              clearInterval(poll);
              resolve(repository);
            }, 50);
          });

          assert.equal(
            events.some((event) => event.action === "deleted" && event.path === originalPath),
            true,
          );
          assert.equal(
            events.some((event) => event.action === "created" && event.path === movedPath),
            true,
          );
          assert.equal(removed.filter((repository) => repository === original).length, 1);
          assert.equal(added.filter((repository) => repository === moved).length, 1);
          assert.ok(moved instanceof GitRepository);
          assert.equal(
            fs.realpathSync.native(moved.getWorkingDirectory()),
            fs.realpathSync.native(movedPath),
          );
        } finally {
          addedSubscription.dispose();
          removedSubscription.dispose();
          lumine.project.setPaths([]);
          if (previousWatchDiscovery === undefined) lumine.config.unset("git.watchDiscovery");
          else lumine.config.set("git.watchDiscovery", previousWatchDiscovery);
          if (previousWatchDepth === undefined) lumine.config.unset("git.watchDepth");
          else lumine.config.set("git.watchDepth", previousWatchDepth);
        }
      },
    );

    // POSIX only: creating a symlink on Windows needs elevation or Developer
    // Mode, so the fixture cannot be built there reliably.
    if (process.platform !== "win32") {
      it(
        "reports paths spelled the way the root was registered, not resolved",
        { timeout: CHANGE_NOTIFICATION_DEADLINE },
        async () => {
          const realDir = fs.realpathSync(temp.mkdirSync("lumine-spec-project-real"));
          const linkDir = path.join(temp.mkdirSync("lumine-spec-project-link"), "link");
          fs.symlinkSync(realDir, linkDir);

          await lumine.fileWatchClient.disposeAll();

          lumine.project.setPaths([linkDir]);
          await lumine.project.getWatcherPromise(linkDir);

          const probeFile = path.join(linkDir, "probe.txt");
          await new Promise((resolve) => {
            let probeCount = 0;
            let probeTimer;
            checkCallback = () => {
              if (events.some((event) => event.path === probeFile)) {
                clearInterval(probeTimer);
                resolve();
              }
            };
            const probe = () => {
              probeCount++;
              fs.writeFileSync(probeFile, `probe ${probeCount}`);
            };
            probeTimer = setInterval(probe, 500);
            probe();
          });
          events = [];

          const linkedFile = path.join(linkDir, "under-link.txt");
          fs.writeFileSync(linkedFile, "hello\n");
          await waitForEvents([linkedFile]);
          // The whole point: a consumer can compare an event path against a path
          // it stored. Reporting the resolved spelling here is what silently
          // broke icon invalidation and every package-side path cache.
          assert.equal(
            events.every((event) => !event.path.startsWith(realDir)),
            true,
          );
        },
      );
    }
  });

  describe(".onDidAddBuffer()", () => {
    it("invokes the callback with added text buffers", async () => {
      const buffers = [];
      const added = [];

      buffers.push(await lumine.project.buildBuffer(require.resolve("../../spec/fixtures/dir/a")));

      assert.equal(buffers.length, 1);
      lumine.project.onDidAddBuffer((buffer) => added.push(buffer));

      buffers.push(await lumine.project.buildBuffer(require.resolve("../../spec/fixtures/dir/b")));

      assert.equal(buffers.length, 2);
      assert.deepEqual(added, [buffers[1]]);
    });
  });

  describe(".observeBuffers()", () => {
    it("invokes the observer with current and future text buffers", async () => {
      const buffers = [];
      const observed = [];

      buffers.push(await lumine.project.buildBuffer(require.resolve("../../spec/fixtures/dir/a")));
      buffers.push(await lumine.project.buildBuffer(require.resolve("../../spec/fixtures/dir/b")));

      assert.equal(buffers.length, 2);
      lumine.project.observeBuffers((buffer) => observed.push(buffer));
      assert.deepEqual(observed, buffers);

      buffers.push(await lumine.project.buildBuffer(require.resolve("../../spec/fixtures/dir/b")));

      assert.equal(observed.length, 3);
      assert.equal(buffers.length, 3);
      assert.deepEqual(observed, buffers);
    });
  });

  describe("lumine.repositories.observeRepositories() driven by project roots", () => {
    it("invokes the observer with current and future repositories", async () => {
      const observed = [];

      const directory1 = temp.mkdirSync("git-repo1");
      const gitDirPath1 = fs.absolute(
        path.join(
          require("node:path").resolve(__dirname, "../../spec"),
          "fixtures",
          "git",
          "master.git",
        ),
      );
      fs.copySync(gitDirPath1, path.join(directory1, ".git"));

      const directory2 = temp.mkdirSync("git-repo2");
      const gitDirPath2 = fs.absolute(
        path.join(
          require("node:path").resolve(__dirname, "../../spec"),
          "fixtures",
          "git",
          "repo-with-submodules",
          "git.git",
        ),
      );
      fs.copySync(gitDirPath2, path.join(directory2, ".git"));

      lumine.project.setPaths([directory1]);
      await lumine.repositories.resolveForPath(directory1);

      const disposable = lumine.repositories.observeRepositories((repo) => observed.push(repo));
      const firstRepository = lumine.repositories.getForPath(directory1);
      assert.ok(observed.includes(firstRepository));
      await firstRepository.ensureRefsSnapshot();
      assert.equal(
        firstRepository.getReferenceTarget("refs/heads/master"),
        "ef046e9eecaa5255ea5e9817132d4001724d6ae1",
      );

      lumine.project.addPath(directory2);
      const secondRepository = await lumine.repositories.resolveForPath(directory2);
      assert.ok(observed.includes(secondRepository));
      await secondRepository.ensureRefsSnapshot();
      assert.equal(
        secondRepository.getReferenceTarget("refs/heads/master"),
        "d2b0ad9cbc6f6c4372e8956e5cc5af771b2342e5",
      );

      disposable.dispose();
    });
  });

  describe("lumine.repositories.onDidAddRepository() driven by project roots", () => {
    it("invokes callback when a path is added and the path is the root of a repository", async () => {
      const observed = [];
      const disposable = lumine.repositories.onDidAddRepository((repo) => observed.push(repo));

      const projectRootPath = temp.mkdirSync();
      const fixtureRepoPath = fs.absolute(
        path.join(
          require("node:path").resolve(__dirname, "../../spec"),
          "fixtures",
          "git",
          "master.git",
        ),
      );
      fs.copySync(fixtureRepoPath, path.join(projectRootPath, ".git"));

      lumine.project.addPath(projectRootPath);
      const repository = await lumine.repositories.resolveForPath(projectRootPath);
      assert.ok(observed.includes(repository));
      await repository.ensureRefsSnapshot();
      assert.deepEqual(
        repository.getOriginURL(),
        "https://github.com/example-user/example-repo.git",
      );

      disposable.dispose();
    });

    it("invokes callback when a path is added and the path is subdirectory of a repository", async () => {
      const observed = [];
      const disposable = lumine.repositories.onDidAddRepository((repo) => observed.push(repo));

      const projectRootPath = temp.mkdirSync();
      const fixtureRepoPath = fs.absolute(
        path.join(
          require("node:path").resolve(__dirname, "../../spec"),
          "fixtures",
          "git",
          "master.git",
        ),
      );
      fs.copySync(fixtureRepoPath, path.join(projectRootPath, ".git"));

      const projectSubDirPath = path.join(projectRootPath, "sub-dir");
      fs.mkdirSync(projectSubDirPath);

      lumine.project.addPath(projectSubDirPath);
      const repository = await lumine.repositories.resolveForPath(projectSubDirPath);
      assert.ok(observed.includes(repository));
      await repository.ensureRefsSnapshot();
      assert.deepEqual(
        repository.getOriginURL(),
        "https://github.com/example-user/example-repo.git",
      );

      disposable.dispose();
    });

    it("does not invoke callback when a path is added and the path is not part of a repository", async () => {
      const observed = [];
      const disposable = lumine.repositories.onDidAddRepository((repo) => observed.push(repo));

      const projectPath = temp.mkdirSync("not-a-repository");
      lumine.project.addPath(projectPath);
      assert.equal(await lumine.repositories.resolveForPath(projectPath), null);
      assert.equal(
        observed.some((repository) => repository.getWorkingDirectory() === projectPath),
        false,
      );

      disposable.dispose();
    });
  });

  describe("the file index", () => {
    let project;

    beforeEach((t) => {
      project = buildProject({
        notificationManager: lumine.notifications,
        packageManager: lumine.packages,
        config: lumine.config,
        grammarRegistry: lumine.grammars,
      });
      t.mock.method(project, "crawl", () => {
        const promise = Promise.resolve();
        promise.cancel = () => {};
        return promise;
      });
    });

    afterEach(() => {
      return project.destroy();
    });

    // The guarantee the whole design rests on, and the one most likely to
    // regress silently when someone adds an innocuous-looking call to a
    // package's `activate()`.
    it("is not built, and crawls nothing, until something asks", () => {
      project.setPaths([require("node:path").resolve(__dirname, "../../spec")]);
      assert.equal(project.fileIndex, null);
      assert.equal(project.crawl.mock.callCount(), 0);
    });

    it("is built by the first request and reused by later ones", () => {
      project.setPaths([require("node:path").resolve(__dirname, "../../spec")]);

      assert.deepEqual(project.getFilePaths(), []);
      assert.notEqual(project.fileIndex, null);
      assert.equal(project.crawl.mock.callCount(), 1);

      const built = project.fileIndex;
      project.getFilePathCount();
      project.hasFilePath(__filename);
      project.observeFilePaths(() => {}).dispose();
      assert.equal(project.fileIndex, built);
      assert.equal(project.crawl.mock.callCount(), 1);
    });

    it("reports that it is indexing until the first crawl settles", async () => {
      project.setPaths([require("node:path").resolve(__dirname, "../../spec")]);
      assert.equal(project.isIndexing(), true);
      await project.refreshFilePaths();
      assert.equal(project.isIndexing(), false);
    });

    it("drops the index on reset, and rebuilds it against the new emitter", () => {
      project.setPaths([require("node:path").resolve(__dirname, "../../spec")]);
      project.getFilePaths();
      assert.notEqual(project.fileIndex, null);

      project.reset(lumine.packages);
      assert.equal(project.fileIndex, null);

      // `reset` replaces the emitter, so a rebuilt index has to subscribe to the
      // new one — proved by a root change reaching it.
      project.getFilePaths();
      const rebuilt = project.fileIndex;
      project.setPaths([require("node:path").resolve(__dirname, "../../spec")]);
      assert.deepEqual(rebuilt.getRootPaths(), [
        require("node:path").resolve(__dirname, "../../spec"),
      ]);
    });

    it("drops the index when the project is destroyed", () => {
      project.setPaths([require("node:path").resolve(__dirname, "../../spec")]);
      project.getFilePaths();
      project.destroy();
      assert.equal(project.fileIndex, null);
    });
  });

  describe("ignored-name discovery policy", () => {
    let project;
    let originalIgnoredNames;
    let originalExcludeVcsIgnoredPaths;

    beforeEach(() => {
      originalIgnoredNames = lumine.config.get("core.ignoredNames");
      originalExcludeVcsIgnoredPaths = lumine.config.get("core.excludeVcsIgnoredPaths");
      lumine.config.set("core.ignoredNames", ["core-only", "shared"]);
      lumine.config.set("core.excludeVcsIgnoredPaths", true);
      project = buildProject({
        notificationManager: lumine.notifications,
        packageManager: lumine.packages,
        config: lumine.config,
        grammarRegistry: lumine.grammars,
      });
    });

    afterEach(() => {
      project.destroy();
      lumine.config.set("core.ignoredNames", originalIgnoredNames);
      lumine.config.set("core.excludeVcsIgnoredPaths", originalExcludeVcsIgnoredPaths);
    });

    it("compiles core and additional names into a snapshot", () => {
      const matcher = project.compileIgnoredNames(["package-only", "shared"]);
      lumine.config.set("core.ignoredNames", ["changed-later"]);

      assert.deepEqual(matcher.patterns, ["core-only", "shared", "package-only"]);
      assert.equal(matcher.matches("src/core-only/file.js"), true);
      assert.equal(matcher.matches("src/package-only/file.js"), true);
      assert.equal(matcher.matches("changed-later/file.js"), false);
    });

    it("can compile package names without the core list", () => {
      const matcher = project.compileIgnoredNames(["package-only"], {
        useCoreIgnoredNames: false,
      });

      assert.deepEqual(matcher.patterns, ["package-only"]);
      assert.equal(matcher.matches("core-only/file.js"), false);
      assert.equal(matcher.matches("package-only/file.js"), true);
    });

    it("passes merged names and resolved VCS policy to the crawler", () => {
      let receivedOptions;
      const completed = Promise.resolve();
      completed.cancel = () => {};
      project.fileCrawler = {
        crawl(_directoryPaths, options) {
          receivedOptions = options;
          return completed;
        },
      };

      assert.equal(
        project.crawl({
          ignoredNames: ["package-only"],
          excludeVcsIgnoredPaths: false,
        }),
        completed,
      );
      assert.deepEqual(receivedOptions.ignoredNames, ["core-only", "shared", "package-only"]);
      assert.equal(receivedOptions.excludeVcsIgnoredPaths, false);

      project.crawl({
        ignoredNames: ["package-only"],
        useCoreIgnoredNames: false,
      });
      assert.deepEqual(receivedOptions.ignoredNames, ["package-only"]);
      assert.equal(receivedOptions.excludeVcsIgnoredPaths, true);
    });
  });

  describe(".reset()", () => {
    it("revives a destroyed project and re-attaches its repository registry", async () => {
      lumine.project.destroy();
      assert.equal(lumine.project.isDestroyed(), true);
      assert.doesNotThrow(() => lumine.project.reset(lumine.packages));
      assert.equal(lumine.project.isAlive(), true);

      lumine.project.setPaths([require("node:path").resolve(__dirname, "../../spec")]);
      assert.ok(
        await lumine.repositories.resolveForPath(
          require("node:path").resolve(__dirname, "../../spec"),
        ),
      );
    });
  });

  describe(".relativize(path)", () => {
    it("returns the path, relative to whichever root directory it is inside of", () => {
      lumine.project.addPath(temp.mkdirSync("another-path"));

      let rootPath = lumine.project.getPaths()[0];
      let childPath = path.join(rootPath, "some", "child", "directory");
      assert.equal(lumine.project.relativize(childPath), path.join("some", "child", "directory"));

      rootPath = lumine.project.getPaths()[1];
      childPath = path.join(rootPath, "some", "child", "directory");
      assert.equal(lumine.project.relativize(childPath), path.join("some", "child", "directory"));
    });

    it("returns the given path if it is not in any of the root directories", () => {
      const randomPath = path.join("some", "random", "path");
      assert.equal(lumine.project.relativize(randomPath), randomPath);
    });
  });

  describe(".relativizePath(path)", () => {
    it("returns the root path that contains the given path, and the path relativized to that root path", () => {
      lumine.project.addPath(temp.mkdirSync("another-path"));

      let rootPath = lumine.project.getPaths()[0];
      let childPath = path.join(rootPath, "some", "child", "directory");
      assert.deepEqual(lumine.project.relativizePath(childPath), [
        rootPath,
        path.join("some", "child", "directory"),
      ]);

      rootPath = lumine.project.getPaths()[1];
      childPath = path.join(rootPath, "some", "child", "directory");
      assert.deepEqual(lumine.project.relativizePath(childPath), [
        rootPath,
        path.join("some", "child", "directory"),
      ]);
    });

    describe("when the given path isn't inside of any of the project's path", () => {
      it("returns null for the root path, and the given path unchanged", () => {
        const randomPath = path.join("some", "random", "path");
        assert.deepEqual(lumine.project.relativizePath(randomPath), [null, randomPath]);
      });
    });

    describe("when the given path is a URL", () => {
      it("returns null for the root path, and the given path unchanged", () => {
        const url = "http://the-path";
        assert.deepEqual(lumine.project.relativizePath(url), [null, url]);
      });
    });

    describe("when the given path is inside more than one root folder", () => {
      it("uses the root folder that is closest to the given path", () => {
        lumine.project.addPath(path.join(lumine.project.getPaths()[0], "a-dir"));

        const inputPath = path.join(lumine.project.getPaths()[1], "somewhere/something.txt");

        assert.equal(lumine.project.getDirectories()[0].contains(inputPath), true);
        assert.equal(lumine.project.getDirectories()[1].contains(inputPath), true);
        assert.deepEqual(lumine.project.relativizePath(inputPath), [
          lumine.project.getPaths()[1],
          path.join("somewhere", "something.txt"),
        ]);
      });
    });
  });

  describe(".contains(path)", () => {
    it("returns whether or not the given path is in one of the root directories", () => {
      const rootPath = lumine.project.getPaths()[0];
      const childPath = path.join(rootPath, "some", "child", "directory");
      assert.equal(lumine.project.contains(childPath), true);

      const randomPath = path.join("some", "random", "path");
      assert.equal(lumine.project.contains(randomPath), false);
    });
  });

  if (process.platform === "win32") {
    describe(".resolvePath(uri)", () => {
      it("normalizes disk drive letter in passed path on win32", () => {
        assert.deepEqual(lumine.project.resolvePath("d:\\file.txt"), "D:\\file.txt");
      });
    });
  }
});
