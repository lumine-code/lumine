const temp = require("@lumine-code/fs-temp").track();
const TextBuffer = require("../src/text-buffer");
const Project = require("../src/project");
const RepositoryDiscovery = require("../src/repository-discovery");
const fs = require("@lumine-code/fs-plus");
const path = require("path");
const ProjectDirectory = require("../src/project-directory");
const GitRepository = require("../src/git-repository");
const RepositoryRegistry = require("../src/repository-registry");
const { Disposable } = require("@lumine-code/event-kit");

describe("Project", () => {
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

      expect(await detached.setState([__dirname])).toBe(false);
      expect(detached.getPaths()).toEqual([]);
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

      expect(deserializedProject.getPaths()).toEqual(lumine.project.getPaths());
      expect(err.missingProjectPaths).toEqual(["/directory/that/does/not/exist"]);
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

      expect(deserializedProject.getPaths()).toEqual([]);
      expect(err.missingProjectPaths).toEqual([childPath]);
    });

    it("does not include unretained buffers in the serialized state", async () => {
      await lumine.project.bufferForPath("a");

      expect(lumine.project.getBuffers().length).toBe(1);

      deserializedProject = buildProject({
        notificationManager: lumine.notifications,
        packageManager: lumine.packages,
        confirm: lumine.window.confirm,
        grammarRegistry: lumine.grammars,
      });

      await deserializedProject.deserialize(lumine.project.serialize({ isUnloading: false }));

      expect(deserializedProject.getBuffers().length).toBe(0);
    });

    it("listens for destroyed events on deserialized buffers and removes them when they are destroyed", async () => {
      await lumine.workspace.open("a");

      expect(lumine.project.getBuffers().length).toBe(1);
      deserializedProject = buildProject({
        notificationManager: lumine.notifications,
        packageManager: lumine.packages,
        confirm: lumine.window.confirm,
        grammarRegistry: lumine.grammars,
      });

      await deserializedProject.deserialize(lumine.project.serialize({ isUnloading: false }));

      expect(deserializedProject.getBuffers().length).toBe(1);
      deserializedProject.getBuffers()[0].destroy();
      expect(deserializedProject.getBuffers().length).toBe(0);
    });

    it("reads restored text before grammar discovery and waits to publish its language mode", async () => {
      await lumine.workspace.open("a");
      const state = lumine.project.serialize({ isUnloading: false });
      deserializedProject = buildProject({
        notificationManager: lumine.notifications,
        packageManager: lumine.packages,
        grammarRegistry: lumine.grammars,
      });
      const grammar = Promise.withResolvers();
      spyOn(lumine.packages, "getPendingInitialActivation").and.returnValue(grammar.promise);
      const read = Promise.withResolvers();
      const deserialize = TextBuffer.deserialize.bind(TextBuffer);
      spyOn(TextBuffer, "deserialize").and.callFake(async (...args) => {
        const buffer = await deserialize(...args);
        read.resolve(buffer);
        return buffer;
      });
      const maintain = spyOn(lumine.grammars, "maintainLanguageMode").and.callThrough();

      const restoration = deserializedProject.deserialize(state);
      try {
        const buffer = await read.promise;
        expect(deserializedProject.getBuffers()).toEqual([]);
        expect(maintain).not.toHaveBeenCalledWith(buffer);
        grammar.resolve();
        await restoration;
        expect(deserializedProject.getBuffers()).toEqual([buffer]);
        expect(maintain).toHaveBeenCalledWith(buffer);
      } finally {
        grammar.resolve();
        await restoration;
      }
    });

    it("does not deserialize buffers when their path is now a directory", async () => {
      const pathToOpen = path.join(temp.mkdirSync("lumine-spec-project"), "file.txt");

      await lumine.workspace.open(pathToOpen);

      expect(lumine.project.getBuffers().length).toBe(1);
      fs.mkdirSync(pathToOpen);
      deserializedProject = buildProject({
        notificationManager: lumine.notifications,
        packageManager: lumine.packages,
        confirm: lumine.window.confirm,
        grammarRegistry: lumine.grammars,
      });

      await deserializedProject.deserialize(lumine.project.serialize({ isUnloading: false }));

      expect(deserializedProject.getBuffers().length).toBe(0);
    });

    if (process.platform !== "win32") {
      it("does not deserialize buffers when their path is inaccessible", async () => {
        const pathToOpen = path.join(temp.mkdirSync("lumine-spec-project"), "file.txt");
        fs.writeFileSync(pathToOpen, "");

        await lumine.workspace.open(pathToOpen);

        expect(lumine.project.getBuffers().length).toBe(1);
        fs.chmodSync(pathToOpen, "000");
        deserializedProject = buildProject({
          notificationManager: lumine.notifications,
          packageManager: lumine.packages,
          confirm: lumine.window.confirm,
          grammarRegistry: lumine.grammars,
        });

        await deserializedProject.deserialize(lumine.project.serialize({ isUnloading: false }));

        expect(deserializedProject.getBuffers().length).toBe(0);
      });
    }

    it("does not deserialize buffers with their path is no longer present", async () => {
      const pathToOpen = path.join(temp.mkdirSync("lumine-spec-project"), "file.txt");
      fs.writeFileSync(pathToOpen, "");

      await lumine.workspace.open(pathToOpen);

      expect(lumine.project.getBuffers().length).toBe(1);
      fs.unlinkSync(pathToOpen);
      deserializedProject = buildProject({
        notificationManager: lumine.notifications,
        packageManager: lumine.packages,
        confirm: lumine.window.confirm,
        grammarRegistry: lumine.grammars,
      });

      await deserializedProject.deserialize(lumine.project.serialize({ isUnloading: false }));

      expect(deserializedProject.getBuffers().length).toBe(0);
    });

    it("deserializes buffers that have never been saved before", async () => {
      const pathToOpen = path.join(temp.mkdirSync("lumine-spec-project"), "file.txt");

      await lumine.workspace.open(pathToOpen);

      lumine.workspace.getActiveTextEditor().setText("unsaved\n");
      expect(lumine.project.getBuffers().length).toBe(1);

      deserializedProject = buildProject({
        notificationManager: lumine.notifications,
        packageManager: lumine.packages,
        confirm: lumine.window.confirm,
        grammarRegistry: lumine.grammars,
      });

      await deserializedProject.deserialize(lumine.project.serialize({ isUnloading: false }));

      expect(deserializedProject.getBuffers().length).toBe(1);
      expect(deserializedProject.getBuffers()[0].getPath()).toBe(pathToOpen);
      expect(deserializedProject.getBuffers()[0].getText()).toBe("unsaved\n");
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

      expect(lumine.project.getBuffers()).toEqual([buffer]);
      expect(lumine.project.bufferForIdSync(savedId)).toBe(buffer);
    });

    it("refuses obsolete restoration before starting buffer reads", async () => {
      deserializedProject = buildProject({
        notificationManager: lumine.notifications,
        packageManager: lumine.packages,
        grammarRegistry: lumine.grammars,
      });
      const retiredBufferIDs = deserializedProject.retiredBufferIDs;
      const retiredBufferPaths = deserializedProject.retiredBufferPaths;
      const aliases = deserializedProject.restoredBufferAliases;
      const cancelled = Object.assign(new Error("Restoration cancelled"), { code: "ABORT_ERR" });
      spyOn(TextBuffer, "deserialize");

      await expectAsync(
        deserializedProject.deserialize(
          { paths: [__dirname], buffers: [{ id: "obsolete" }] },
          lumine.deserializers,
          {},
          () => {
            throw cancelled;
          },
        ),
      ).toBeRejectedWith(cancelled);

      expect(TextBuffer.deserialize).not.toHaveBeenCalled();
      expect(deserializedProject.getPaths()).toEqual([]);
      expect(deserializedProject.retiredBufferIDs).toBe(retiredBufferIDs);
      expect(deserializedProject.retiredBufferPaths).toBe(retiredBufferPaths);
      expect(deserializedProject.restoredBufferAliases).toBe(aliases);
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

      expect(deserializedProject.getBuffers()).toEqual([]);
      expect([...deserializedProject.retiredBufferIDs]).toEqual([]);
    });

    it("disposes obsolete buffer reads without changing reset roots, bookkeeping or retained buffers", async () => {
      const maintainRestoredLanguageMode = jasmine.createSpy("maintainRestoredLanguageMode");
      deserializedProject = buildProject({
        notificationManager: lumine.notifications,
        packageManager: lumine.packages,
        grammarRegistry: { maintainRestoredLanguageMode },
      });
      deserializedProject.setPaths([__dirname]);
      const retained = new TextBuffer({ text: "retained by a dock" });
      retained.retain();
      deserializedProject.buffers = [retained];
      const completedBuffer = new TextBuffer({ text: "completed obsolete read" });
      const lateBuffer = new TextBuffer({ text: "late obsolete read" });
      const currentBuffer = new TextBuffer({ text: "new generation" });
      spyOn(completedBuffer, "destroy").and.callThrough();
      spyOn(lateBuffer, "destroy").and.callThrough();
      const completedDestroyed = new Promise((resolve) => completedBuffer.onDidDestroy(resolve));
      let rejectRead, completeLateRead, completeUnsupportedRead;
      const failedRead = new Promise((_resolve, reject) => (rejectRead = reject));
      const lateRead = new Promise((resolve) => (completeLateRead = resolve));
      const lateUnsupportedRead = new Promise((resolve) => (completeUnsupportedRead = resolve));
      spyOn(TextBuffer, "deserialize").and.callFake(({ id }) => {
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
            paths: [path.join(__dirname, "fixtures")],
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
      spyOn(deserializedProject, "subscribeToBuffer").and.callThrough();
      spyOn(deserializedProject, "setPaths").and.callThrough();
      rejectRead(new Error("Old read failed after reset"));

      try {
        await completedDestroyed;
        expect(completedBuffer.destroy).toHaveBeenCalledTimes(1);
        expect(lateBuffer.isDestroyed()).toBe(false);
        completeUnsupportedRead(undefined);
        completeLateRead(lateBuffer);
        expect(await restoration).toBe(cancelled);

        expect(lateBuffer.destroy).toHaveBeenCalledTimes(1);
        expect(deserializedProject.getPaths()).toEqual([__dirname]);
        expect(deserializedProject.getBuffers()).toEqual([retained, currentBuffer]);
        expect(deserializedProject.retiredBufferIDs).toBe(retiredBufferIDs);
        expect([...retiredBufferIDs]).toEqual(["current-id"]);
        expect(deserializedProject.retiredBufferPaths).toBe(retiredBufferPaths);
        expect([...retiredBufferPaths]).toEqual(["current-path"]);
        expect(deserializedProject.restoredBufferAliases).toBe(aliases);
        expect([...aliases.keys()]).toEqual(["current-alias"]);
        expect(maintainRestoredLanguageMode).not.toHaveBeenCalled();
        expect(deserializedProject.subscribeToBuffer).not.toHaveBeenCalled();
        expect(deserializedProject.setPaths).not.toHaveBeenCalled();
        expect(retained.isDestroyed()).toBe(false);
        expect(currentBuffer.isDestroyed()).toBe(false);
      } finally {
        completeUnsupportedRead(undefined);
        completeLateRead(lateBuffer);
        completedBuffer.destroy();
        lateBuffer.destroy();
      }
    });

    it("observes late cleanup failures and disposes every owned buffer while preserving cancellation", async () => {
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
        destroy: jasmine.createSpy("first buffer destroy").and.throwError(firstCleanupError),
      };
      const secondBuffer = {
        destroy: jasmine.createSpy("second buffer destroy").and.callFake(() => cleanupStarted()),
      };
      const lateBuffer = {
        destroy: jasmine.createSpy("late buffer destroy").and.throwError(lateCleanupError),
      };
      spyOn(TextBuffer, "deserialize").and.callFake(({ id }) => {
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
      expect(error instanceof AggregateError).toBe(true);
      expect(error.errors).toEqual([cancelled, firstCleanupError, lateCleanupError]);
      expect(error.cause).toBe(cancelled);
      expect(firstBuffer.destroy).toHaveBeenCalledTimes(1);
      expect(secondBuffer.destroy).toHaveBeenCalledTimes(1);
      expect(lateBuffer.destroy).toHaveBeenCalledTimes(1);
      expect(deserializedProject.getBuffers()).toEqual([]);
    });

    it("stops subscribing or changing roots when grammar maintenance invalidates restoration", async () => {
      const buffer = new TextBuffer({ text: "obsolete" });
      const replacement = new TextBuffer({ text: "current" });
      let current = true;
      const maintainRestoredLanguageMode = jasmine
        .createSpy("maintainRestoredLanguageMode")
        .and.callFake(() => {
          current = false;
          deserializedProject.buffers = [replacement];
        });
      deserializedProject = buildProject({
        notificationManager: lumine.notifications,
        packageManager: lumine.packages,
        grammarRegistry: { maintainRestoredLanguageMode },
      });
      deserializedProject.setPaths([__dirname]);
      spyOn(TextBuffer, "deserialize").and.returnValue(Promise.resolve(buffer));
      spyOn(deserializedProject, "subscribeToBuffer").and.callThrough();
      spyOn(deserializedProject, "setPaths").and.callThrough();
      const cancelled = Object.assign(new Error("Restoration cancelled"), { code: "ABORT_ERR" });

      try {
        await expectAsync(
          deserializedProject.deserialize(
            { paths: [path.join(__dirname, "fixtures")], buffers: [{ id: "obsolete" }] },
            lumine.deserializers,
            {},
            () => {
              if (!current) throw cancelled;
            },
          ),
        ).toBeRejectedWith(cancelled);

        expect(maintainRestoredLanguageMode).toHaveBeenCalledWith(buffer);
        expect(deserializedProject.subscribeToBuffer).not.toHaveBeenCalled();
        expect(deserializedProject.setPaths).not.toHaveBeenCalled();
        expect(deserializedProject.getPaths()).toEqual([__dirname]);
        expect(deserializedProject.getBuffers()).toEqual([replacement]);
        expect(buffer.isDestroyed()).toBe(true);
        expect(replacement.isDestroyed()).toBe(false);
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
      expect(autosave.buffers[0].markerLayers[ephemeral.id]).toBeUndefined();
      await notQuittingProject.deserialize(autosave);

      expect(
        notQuittingProject
          .getBuffers()[0]
          .getMarkerLayer(layerA.id)
          ?.getMarker(markerA.id)
          ?.getStartPosition(),
      ).toEqual(markerA.getStartPosition());
      expect(notQuittingProject.getBuffers()[0].undo()).toBe(true);
      quittingProject = buildProject({
        notificationManager: lumine.notifications,
        packageManager: lumine.packages,
        confirm: lumine.window.confirm,
        grammarRegistry: lumine.grammars,
      });

      const shutdown = lumine.project.serialize({ isUnloading: true });
      expect(shutdown.buffers[0].markerLayers[ephemeral.id]).toBeUndefined();
      await quittingProject.deserialize(shutdown);

      expect(
        quittingProject
          .getBuffers()[0]
          .getMarkerLayer(layerA.id)
          ?.getMarker(markerA.id)
          ?.getStartPosition(),
      ).toEqual(markerA.getStartPosition());
      expect(quittingProject.getBuffers()[0].undo()).toBe(true);
    });
  });

  describe("when an editor is saved and the project has no path", () => {
    it("sets the project's path to the saved file's parent directory", async () => {
      const tempFile = temp.openSync().path;
      lumine.project.setPaths([]);
      expect(lumine.project.getPaths()[0]).toBeUndefined();
      let editor = await lumine.workspace.open();

      await editor.saveAs(tempFile);

      expect(lumine.project.getPaths()[0]).toBe(path.dirname(tempFile));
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
      expect(lumine.config.get("baz")).toBeUndefined();
      lumine.project.replace(projectSpecification);
      expect(lumine.project.getPaths()).toEqual([projectPath1, projectPath2]);
      expect(lumine.config.get("baz")).toBe("buzz");
    });

    it("clears a project through replace with no params", () => {
      expect(lumine.config.get("baz")).toBeUndefined();
      lumine.project.replace(projectSpecification);
      expect(lumine.config.get("baz")).toBe("buzz");
      expect(lumine.project.getPaths()).toEqual([projectPath1, projectPath2]);
      lumine.project.replace();
      expect(lumine.config.get("baz")).toBeUndefined();
      expect(lumine.project.getPaths()).toEqual([]);
    });

    it("responds to change of project specification", () => {
      let wasCalled = false;
      const callback = () => {
        wasCalled = true;
      };
      lumine.project.onDidReplace(callback);
      lumine.project.replace(projectSpecification);
      expect(wasCalled).toBe(true);
      wasCalled = false;
      lumine.project.replace();
      expect(wasCalled).toBe(true);
    });
  });

  describe("before and after saving a buffer", () => {
    let buffer;
    beforeEach(async () => {
      buffer = await lumine.project.bufferForPath(path.join(__dirname, "fixtures", "sample.js"));
      buffer.retain();
    });

    afterEach(() => buffer.release());

    it("emits save events on the main process", async () => {
      spyOn(lumine.project.applicationDelegate, "emitDidSavePath");
      spyOn(lumine.project.applicationDelegate, "emitWillSavePath").and.resolveTo(1);

      await buffer.save();

      expect(lumine.project.applicationDelegate.emitDidSavePath.calls.count()).toBe(1);
      expect(lumine.project.applicationDelegate.emitDidSavePath).toHaveBeenCalledWith(
        buffer.getPath(),
        1,
      );
      expect(lumine.project.applicationDelegate.emitWillSavePath.calls.count()).toBe(1);
      expect(lumine.project.applicationDelegate.emitWillSavePath).toHaveBeenCalledWith(
        buffer.getPath(),
      );
    });
  });

  describe("when a watch error is thrown from the TextBuffer", () => {
    let editor = null;
    beforeEach(async () => {
      editor = await lumine.workspace.open(require.resolve("./fixtures/dir/a"));
    });

    it("creates a warning notification", () => {
      let noteSpy;
      lumine.notifications.onDidAddNotification((noteSpy = jasmine.createSpy()));

      const error = new Error("SomeError");
      error.eventType = "resurrect";
      editor.buffer.emitter.emit("will-throw-watch-error", {
        handle: jasmine.createSpy(),
        error,
      });

      expect(noteSpy).toHaveBeenCalled();

      const notification = noteSpy.calls.mostRecent().args[0];
      expect(notification.getType()).toBe("warning");
      expect(notification.getMessage()).toBe("Unable to read file after a filesystem event");
      expect(notification.getDetail()).toBe(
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
      expect(lumine.repositories.getForPath(projectPath)).toBeNull();

      lumine.packages.serviceHub.provide(
        "project.repository-provider",
        "1.0.0",
        fakeRepositoryProvider,
      );
      expect(await lumine.repositories.resolveForPath(projectPath)).toBe(fakeRepository);
    });

    it("allows a newly provided repository to become the nearest repository", async () => {
      const projectPath = lumine.project.getPaths()[0];
      const repository = await lumine.repositories.resolveForPath(projectPath);
      expect(repository).toBeTruthy();

      lumine.packages.serviceHub.provide(
        "project.repository-provider",
        "1.0.0",
        fakeRepositoryProvider,
      );
      expect(await lumine.repositories.resolveForPath(projectPath)).toBe(fakeRepository);
      expect(repository.isDestroyed()).toBe(false);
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
      expect(lumine.repositories.getForPath(projectPath)).toBeNull();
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

      expect(await pending).toBeNull();
      await Promise.resolve();
      expect(lumine.repositories.getRepositories()).not.toContain(fakeRepository);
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
      expect(directories[0].getPath()).toBe(localPath);
      expect(directories[0] instanceof ProjectDirectory).toBe(true);
      expect(directories[1].getPath()).toBe(remotePath);
      expect(directories[1] instanceof DummyDirectory).toBe(true);

      // It does not add new remote paths that do not exist
      const nonExistentRemotePath = "ssh://another-directory:8080/does-not-exist";
      lumine.project.addPath(nonExistentRemotePath);
      expect(lumine.project.getDirectories().length).toBe(2);

      // It adds new remote paths if their directories exist.
      const newRemotePath = "ssh://another-directory:8080/does-exist";
      lumine.project.addPath(newRemotePath);
      directories = lumine.project.getDirectories();
      expect(directories[2].getPath()).toBe(newRemotePath);
      expect(directories[2] instanceof DummyDirectory).toBe(true);
    });

    it("stops using the provider when the service is removed", () => {
      serviceDisposable.dispose();
      lumine.project.setPaths(["ssh://foreign-directory:8080/does-exist"]);
      expect(lumine.project.getDirectories().length).toBe(0);
    });

    it("uses the custom onDidChangeFiles as the watcher if available", async () => {
      // Ensure that all preexisting watchers are stopped
      await lumine.fileWatchClient.disposeAll();

      const remotePath = "ssh://another-directory:8080/does-exist";
      lumine.project.setPaths([remotePath]);
      await lumine.project.getWatcherPromise(remotePath);

      expect(onDidChangeFilesCallback).not.toBeNull();

      const changeSpy = jasmine.createSpy("lumine.project.onDidChangeFiles");
      const disposable = lumine.project.onDidChangeFiles(changeSpy);

      const events = [{ action: "created", path: remotePath + "/test.txt" }];
      onDidChangeFilesCallback(events);

      expect(changeSpy).toHaveBeenCalledWith(events);
      disposable.dispose();
    });
  });

  describe(".open(path)", () => {
    let absolutePath, newBufferHandler;

    beforeEach(() => {
      absolutePath = require.resolve("./fixtures/dir/a");
      newBufferHandler = jasmine.createSpy("newBufferHandler");
      lumine.project.onDidAddBuffer(newBufferHandler);
    });

    describe("when given an absolute path that isn't currently open", () => {
      it("returns a new edit session for the given path and emits 'buffer-created'", async () => {
        let editor = await lumine.workspace.open(absolutePath);

        expect(editor.buffer.getPath()).toBe(absolutePath);
        expect(newBufferHandler).toHaveBeenCalledWith(editor.buffer);
      });
    });

    describe("when given a relative path that isn't currently opened", () => {
      it("returns a new edit session for the given path (relative to the project root) and emits 'buffer-created'", async () => {
        let editor = await lumine.workspace.open(absolutePath);

        expect(editor.buffer.getPath()).toBe(absolutePath);
        expect(newBufferHandler).toHaveBeenCalledWith(editor.buffer);
      });
    });

    describe("when passed the path to a buffer that is currently opened", () => {
      it("returns a new edit session containing currently opened buffer", async () => {
        let editor = await lumine.workspace.open(absolutePath);
        let buffer;

        newBufferHandler.calls.reset();

        buffer = (await lumine.workspace.open(absolutePath)).buffer;
        expect(buffer).toBe(editor.buffer);

        buffer = (await lumine.workspace.open("a")).buffer;
        expect(buffer).toBe(editor.buffer);
        expect(newBufferHandler).not.toHaveBeenCalled();
      });
    });

    describe("when not passed a path", () => {
      it("returns a new edit session and emits 'buffer-created'", async () => {
        let editor = await lumine.workspace.open();

        expect(editor.buffer.getPath()).toBeUndefined();
        expect(newBufferHandler).toHaveBeenCalledWith(editor.buffer);
      });
    });
  });

  describe(".bufferForPath(path)", () => {
    let buffer = null;

    beforeEach(async () => {
      buffer = await lumine.project.bufferForPath("a");
      buffer.retain();
    });

    afterEach(() => buffer.release());

    describe("when opening a previously opened path", () => {
      it("does not create a new buffer", async () => {
        expect(await lumine.project.bufferForPath("a")).toBe(buffer);
        expect(await lumine.project.bufferForPath("b")).not.toBe(buffer);

        const [buffer1, buffer2] = await Promise.all([
          lumine.project.bufferForPath("c"),
          lumine.project.bufferForPath("c"),
        ]);

        expect(buffer1).toBe(buffer2);
      });

      it("retries loading the buffer if it previously failed", async () => {
        const error = new Error("Could not open file");
        spyOn(TextBuffer, "load").and.callFake(() => Promise.reject(error));
        await lumine.project.bufferForPath("b").catch((e) => expect(e).toBe(error));

        TextBuffer.load.and.callThrough();
        await lumine.project.bufferForPath("b");
      });

      it("creates a new buffer if the previous buffer was destroyed", async () => {
        buffer.release();
        expect(await lumine.project.bufferForPath("b")).not.toBe(buffer);
      });
    });
  });

  describe("asynchronous buffer load ownership", () => {
    const filePath = path.join(__dirname, "fixtures", "sample.js");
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
      spyOn(buffer, "getPath").and.returnValue(filePath);
      spyOn(buffer, "destroy").and.callThrough();
      buffers.push(buffer);
      return buffer;
    };

    beforeEach(() => {
      buffers = [];
      grammarRegistry = {
        autoAssignLanguageMode: jasmine.createSpy("autoAssignLanguageMode"),
        maintainLanguageMode: jasmine
          .createSpy("maintainLanguageMode")
          .and.callFake(() => new Disposable()),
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
      it(`keeps the new same-path load when an obsolete load ends with ${oldResult}`, async () => {
        const oldRead = deferred();
        const newRead = deferred();
        const oldBuffer = createBuffer();
        const newBuffer = createBuffer();
        const readError = new Error("Old load failed");
        spyOn(TextBuffer, "load").and.returnValues(oldRead.promise, newRead.promise);
        spyOn(project, "addBuffer").and.callThrough();
        const added = jasmine.createSpy("buffer added");
        const previous = project.bufferForPath(filePath).catch((error) => error);
        const oldLoads = project.loadPromisesByPath;
        project.reset(lumine.packages);
        project.onDidAddBuffer(added);
        const current = project.bufferForPath(filePath);
        const currentSlot = project.loadPromisesByPath[filePath];
        expect(project.loadPromisesByPath).not.toBe(oldLoads);
        if (oldResult === "success") oldRead.resolve(oldBuffer);
        else oldRead.reject(readError);

        const cancellation = await previous;
        expect(cancellation.code).toBe("ABORT_ERR");
        if (oldResult === "failure") expect(cancellation.cause).toBe(readError);
        else expect(oldBuffer.destroy).toHaveBeenCalledTimes(1);
        expect(project.loadPromisesByPath[filePath]).toBe(currentSlot);
        expect(project.getBuffers()).toEqual([]);
        expect(project.getPaths()).toEqual([]);
        expect(grammarRegistry.autoAssignLanguageMode).not.toHaveBeenCalled();
        const concurrent = project.bufferForPath(filePath);
        expect(TextBuffer.load).toHaveBeenCalledTimes(2);
        newRead.resolve(newBuffer);

        expect(await current).toBe(newBuffer);
        expect(await concurrent).toBe(newBuffer);
        expect(project.getBuffers()).toEqual([newBuffer]);
        expect(project.addBuffer).toHaveBeenCalledTimes(1);
        expect(grammarRegistry.autoAssignLanguageMode).not.toHaveBeenCalled();
        expect(grammarRegistry.maintainLanguageMode).toHaveBeenCalledTimes(1);
        expect(added).toHaveBeenCalledTimes(1);
        expect(added).toHaveBeenCalledWith(newBuffer);
        expect(project.loadPromisesByPath[filePath]).toBeUndefined();
      });
    }

    it("disposes a late buffer after destruction and rejects future loads without starting them", async () => {
      const read = deferred();
      const buffer = createBuffer();
      spyOn(TextBuffer, "load").and.returnValue(read.promise);
      const loading = project.bufferForPath(filePath).catch((error) => error);
      const oldLoads = project.loadPromisesByPath;
      project.destroy();
      expect(project.loadPromisesByPath).not.toBe(oldLoads);
      read.resolve(buffer);

      expect((await loading).code).toBe("ABORT_ERR");
      expect(buffer.destroy).toHaveBeenCalledTimes(1);
      expect(project.getBuffers()).toEqual([]);
      expect(project.getPaths()).toEqual([]);
      expect(grammarRegistry.autoAssignLanguageMode).not.toHaveBeenCalled();
      expect(grammarRegistry.maintainLanguageMode).not.toHaveBeenCalled();
      const future = await project.bufferForPath(filePath).catch((error) => error);
      expect(future.code).toBe("ABORT_ERR");
      expect(TextBuffer.load).toHaveBeenCalledTimes(1);
    });

    it("publishes a buffer once for concurrent consumers in the current generation", async () => {
      const read = deferred();
      const buffer = createBuffer();
      spyOn(TextBuffer, "load").and.returnValue(read.promise);
      spyOn(project, "addBuffer").and.callThrough();
      const added = jasmine.createSpy("buffer added");
      project.onDidAddBuffer(added);
      const first = project.bufferForPath(filePath);
      const second = project.bufferForPath(filePath);
      expect(TextBuffer.load).toHaveBeenCalledTimes(1);
      read.resolve(buffer);

      expect(await first).toBe(buffer);
      expect(await second).toBe(buffer);
      expect(project.getBuffers()).toEqual([buffer]);
      expect(project.addBuffer).toHaveBeenCalledTimes(1);
      expect(grammarRegistry.autoAssignLanguageMode).not.toHaveBeenCalled();
      expect(grammarRegistry.maintainLanguageMode).toHaveBeenCalledTimes(1);
      expect(added).toHaveBeenCalledTimes(1);
    });

    it("does not subscribe or publish a buffer when grammar maintenance resets its project", async () => {
      const buffer = createBuffer();
      const disposeGrammar = jasmine.createSpy("dispose obsolete grammar observation");
      grammarRegistry.maintainLanguageMode.and.callFake(() => {
        project.reset(lumine.packages);
        return new Disposable(disposeGrammar);
      });
      spyOn(TextBuffer, "load").and.returnValue(Promise.resolve(buffer));
      spyOn(project, "subscribeToBuffer").and.callThrough();
      const added = jasmine.createSpy("buffer added");
      project.onDidAddBuffer(added);

      const cancellation = await project.bufferForPath(filePath).catch((error) => error);

      expect(cancellation.code).toBe("ABORT_ERR");
      expect(buffer.destroy).toHaveBeenCalledTimes(1);
      expect(disposeGrammar).toHaveBeenCalledTimes(1);
      expect(project.subscribeToBuffer).not.toHaveBeenCalled();
      expect(added).not.toHaveBeenCalled();
      expect(project.getBuffers()).toEqual([]);
      expect(project.getPaths()).toEqual([]);
    });
  });

  describe(".repositoryForDirectory(directory)", () => {
    it("resolves to null when the directory does not have a repository", async () => {
      const directory = new ProjectDirectory("/tmp");
      const result = await lumine.project.repositoryForDirectory(directory);

      expect(result).toBeNull();
      expect(lumine.project.repositoryDiscovery.repositoryProviders.length).toBeGreaterThan(0);
      expect(
        lumine.project.repositoryDiscovery.repositoryPromisesByPath.has(
          path.resolve(directory.getPath()),
        ),
      ).toBe(false);
    });

    it("resolves to a GitRepository and is cached when the given directory is a Git repo", async () => {
      const directory = new ProjectDirectory(path.join(__dirname, ".."));

      const promise = lumine.project.repositoryForDirectory(directory);
      const result = await promise;

      expect(result).toEqual(jasmine.any(GitRepository));
      const dirPath = directory.getRealPathSync();
      expect(result.getPath()).toBe(path.join(dirPath, ".git"));

      // Verify that the repository identity is cached.
      expect(await lumine.project.repositoryForDirectory(directory)).toBe(result);
    });

    it("creates a new repository if a previous one with the same directory had been destroyed", async () => {
      let repository;
      const directory = new ProjectDirectory(path.join(__dirname, ".."));

      repository = await lumine.project.repositoryForDirectory(directory);

      expect(repository.isDestroyed()).toBe(false);
      repository.destroy();
      expect(repository.isDestroyed()).toBe(true);

      repository = await lumine.project.repositoryForDirectory(directory);

      expect(repository.isDestroyed()).toBe(false);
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
      expect(await lumine.project.repositoryForPath("")).toBeNull();
      expect(await lumine.project.repositoryForPath(null)).toBeNull();
    });

    it("resolves to null when the path is not inside a repository", async () => {
      const dir = temp.mkdirSync("linter-no-repo");
      expect(await lumine.project.repositoryForPath(path.join(dir, "file.txt"))).toBeNull();
    });

    it("resolves the repository that contains a given file path", async () => {
      // The caller passes a file path (not a Directory); it resolves to the
      // repository containing that file, mirroring repositoryForDirectory.
      const filePath = path.join(__dirname, "project-spec.js");
      const result = await lumine.project.repositoryForPath(filePath);

      expect(result).toEqual(jasmine.any(GitRepository));
      const dirPath = new ProjectDirectory(path.join(__dirname, "..")).getRealPathSync();
      expect(result.getPath()).toBe(path.join(dirPath, ".git"));
    });

    it("does not construct a Directory on the built-in asynchronous path", async () => {
      spyOn(lumine.project, "getDirectoryForProjectPath").and.throwError(
        "synchronous directory lookup",
      );

      const result = await lumine.project.repositoryForPath(
        path.join(__dirname, "project-spec.js"),
      );

      expect(result).toEqual(jasmine.any(GitRepository));
      expect(lumine.project.getDirectoryForProjectPath).not.toHaveBeenCalled();
    });

    it("waits for every provider before sweeping unregistered built-in results", async () => {
      let resolveSlowProvider;
      const repository = {};
      const fastProvider = {
        repositoryForPath: async () => repository,
        sweepUnregisteredRepositories: jasmine.createSpy("sweep unregistered repositories"),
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
      expect(fastProvider.sweepUnregisteredRepositories).not.toHaveBeenCalled();

      resolveSlowProvider(null);
      expect(await pending).toBe(repository);
      await new Promise((resolve) => setImmediate(resolve));
      await new Promise((resolve) => setImmediate(resolve));
      expect(fastProvider.sweepUnregisteredRepositories).toHaveBeenCalled();
    });

    it("waits for slower discovery before sweeping after another provider rejects", async () => {
      let resolveSlowProvider;
      const sweepingProvider = {
        repositoryForPath: () =>
          new Promise((resolve) => {
            resolveSlowProvider = resolve;
          }),
        sweepUnregisteredRepositories: jasmine.createSpy("sweep unregistered repositories"),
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
      await expectAsync(pending).toBeRejectedWithError(/provider failed/);
      await new Promise((resolve) => setImmediate(resolve));
      expect(sweepingProvider.sweepUnregisteredRepositories).not.toHaveBeenCalled();

      resolveSlowProvider({});
      await new Promise((resolve) => setImmediate(resolve));
      await new Promise((resolve) => setImmediate(resolve));
      expect(sweepingProvider.sweepUnregisteredRepositories).toHaveBeenCalled();
    });
  });

  describe(".setPaths(paths, options)", () => {
    it("reports normalized roots without duplicate file inputs", () => {
      const filePath = require.resolve("./fixtures/dir/a");
      const didChangePaths = jasmine.createSpy("didChangePaths");
      const subscription = lumine.project.onDidChangePaths(didChangePaths);
      try {
        lumine.project.setPaths([filePath, filePath]);

        expect(didChangePaths).toHaveBeenCalledOnceWith([path.dirname(filePath)]);
        expect(didChangePaths.calls.mostRecent().args[0]).toEqual(lumine.project.getPaths());
      } finally {
        subscription.dispose();
      }
    });

    it("reports accepted roots before rejecting missing paths", () => {
      const root = temp.mkdirSync("exists");
      const missing = path.join(root, "missing", "child");
      const didChangePaths = jasmine.createSpy("didChangePaths");
      const subscription = lumine.project.onDidChangePaths(didChangePaths);
      try {
        expect(() =>
          lumine.project.setPaths([root, missing], { mustExist: true, exact: true }),
        ).toThrowError("One or more project directories do not exist");

        expect(didChangePaths).toHaveBeenCalledOnceWith([root]);
        expect(didChangePaths.calls.mostRecent().args[0]).toEqual(lumine.project.getPaths());
      } finally {
        subscription.dispose();
      }
    });

    describe("when path is a file", () => {
      it("sets its path to the file's parent directory and updates the root directory", () => {
        const filePath = require.resolve("./fixtures/dir/a");
        lumine.project.setPaths([filePath]);
        expect(lumine.project.getPaths()[0]).toEqual(path.dirname(filePath));
        expect(lumine.project.getDirectories()[0].path).toEqual(path.dirname(filePath));
      });
    });

    describe("when path is a directory", () => {
      it("assigns the directories and repositories", async () => {
        const directory1 = temp.mkdirSync("non-git-repo");
        const directory2 = temp.mkdirSync("git-repo1");
        const directory3 = temp.mkdirSync("git-repo2");

        const gitDirPath = fs.absolute(path.join(__dirname, "fixtures", "git", "master.git"));
        fs.copySync(gitDirPath, path.join(directory2, ".git"));
        fs.copySync(gitDirPath, path.join(directory3, ".git"));

        lumine.project.setPaths([directory1, directory2, directory3]);

        const repo1 = lumine.repositories.getForPath(directory1);
        const [repo2, repo3] = await Promise.all([
          lumine.repositories.resolveForPath(directory2),
          lumine.repositories.resolveForPath(directory3),
        ]);
        expect(repo1).toBeNull();
        // The short head is read from the refs snapshot, loaded on demand.
        await repo2.ensureRefsSnapshot();
        await repo3.ensureRefsSnapshot();
        expect(repo2.getShortHead()).toBe("master");
        // `realpathSync.native` canonicalizes 8.3 short path segments (e.g. a
        // shortened temp dir) to their long form, matching how the repository
        // resolves its path. Plain `realpathSync` leaves them short.
        expect(repo2.getPath()).toBe(fs.realpathSync.native(path.join(directory2, ".git")));
        expect(repo3.getShortHead()).toBe("master");
        expect(repo3.getPath()).toBe(fs.realpathSync.native(path.join(directory3, ".git")));
      });

      it("calls callbacks registered with ::onDidChangePaths", () => {
        const onDidChangePathsSpy = jasmine.createSpy("onDidChangePaths spy");
        lumine.project.onDidChangePaths(onDidChangePathsSpy);

        const paths = [temp.mkdirSync("dir1"), temp.mkdirSync("dir2")];
        lumine.project.setPaths(paths);

        expect(onDidChangePathsSpy.calls.count()).toBe(1);
        expect(onDidChangePathsSpy.calls.mostRecent().args[0]).toEqual(paths);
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
          expect("no exception thrown").toBeUndefined();
        } catch (e) {
          expect(e.missingProjectPaths).toEqual([paths[1], paths[3]]);
        }

        expect(lumine.project.getPaths()).toEqual([paths[0], paths[2]]);
      });
    });

    describe("when no paths are given", () => {
      it("clears its path", () => {
        lumine.project.setPaths([]);
        expect(lumine.project.getPaths()).toEqual([]);
        expect(lumine.project.getDirectories()).toEqual([]);
      });
    });

    it("normalizes the path to remove consecutive slashes, ., and .. segments", () => {
      lumine.project.setPaths([
        `${require.resolve("./fixtures/dir/a")}${path.sep}b${path.sep}${path.sep}..`,
      ]);
      expect(lumine.project.getPaths()[0]).toEqual(
        path.dirname(require.resolve("./fixtures/dir/a")),
      );
      expect(lumine.project.getDirectories()[0].path).toEqual(
        path.dirname(require.resolve("./fixtures/dir/a")),
      );
    });
  });

  describe(".addPath(path, options)", () => {
    it("calls callbacks registered with ::onDidChangePaths", () => {
      const onDidChangePathsSpy = jasmine.createSpy("onDidChangePaths spy");
      lumine.project.onDidChangePaths(onDidChangePathsSpy);

      const [oldPath] = lumine.project.getPaths();

      const newPath = temp.mkdirSync("dir");
      lumine.project.addPath(newPath);

      expect(onDidChangePathsSpy.calls.count()).toBe(1);
      expect(onDidChangePathsSpy.calls.mostRecent().args[0]).toEqual([oldPath, newPath]);
    });

    it("doesn't add redundant paths", () => {
      const onDidChangePathsSpy = jasmine.createSpy("onDidChangePaths spy");
      lumine.project.onDidChangePaths(onDidChangePathsSpy);
      const [oldPath] = lumine.project.getPaths();

      // Doesn't re-add an existing root directory
      lumine.project.addPath(oldPath);
      expect(lumine.project.getPaths()).toEqual([oldPath]);
      expect(onDidChangePathsSpy).not.toHaveBeenCalled();

      // Doesn't add an entry for a file-path within an existing root directory
      lumine.project.addPath(path.join(oldPath, "some-file.txt"));
      expect(lumine.project.getPaths()).toEqual([oldPath]);
      expect(onDidChangePathsSpy).not.toHaveBeenCalled();

      // Does add an entry for a directory within an existing directory
      const newPath = path.join(oldPath, "a-dir");
      lumine.project.addPath(newPath);
      expect(lumine.project.getPaths()).toEqual([oldPath, newPath]);
      expect(onDidChangePathsSpy).toHaveBeenCalled();
    });

    it("doesn't add non-existent directories", () => {
      const previousPaths = lumine.project.getPaths();
      lumine.project.addPath("/this-definitely/does-not-exist");
      expect(lumine.project.getPaths()).toEqual(previousPaths);
    });

    it("optionally throws on non-existent directories", () => {
      expect(() =>
        lumine.project.addPath("/this-definitely/does-not-exist", {
          mustExist: true,
        }),
      ).toThrow();
    });
  });

  describe(".addPaths(projectPaths, options)", () => {
    it("adds multiple paths and emits a single did-change-paths event", () => {
      const onDidChangePathsSpy = jasmine.createSpy("onDidChangePaths spy");
      lumine.project.onDidChangePaths(onDidChangePathsSpy);

      const [oldPath] = lumine.project.getPaths();
      const newPath1 = temp.mkdirSync("dir1");
      const newPath2 = temp.mkdirSync("dir2");
      lumine.project.addPaths([newPath1, newPath2]);

      expect(lumine.project.getPaths()).toEqual([oldPath, newPath1, newPath2]);
      expect(onDidChangePathsSpy.calls.count()).toBe(1);
      expect(onDidChangePathsSpy.calls.mostRecent().args[0]).toEqual([oldPath, newPath1, newPath2]);
    });

    it("does not fire an event if all paths are already project paths", () => {
      const onDidChangePathsSpy = jasmine.createSpy("onDidChangePaths spy");
      lumine.project.onDidChangePaths(onDidChangePathsSpy);

      const [oldPath] = lumine.project.getPaths();
      lumine.project.addPaths([oldPath]);

      expect(onDidChangePathsSpy).not.toHaveBeenCalled();
    });

    it("fires an event if only some paths are already project paths", () => {
      const onDidChangePathsSpy = jasmine.createSpy("onDidChangePaths spy");
      lumine.project.onDidChangePaths(onDidChangePathsSpy);

      const [oldPath] = lumine.project.getPaths();
      const newPath = temp.mkdirSync("dir");
      lumine.project.addPaths([oldPath, newPath]);

      expect(lumine.project.getPaths()).toEqual([oldPath, newPath]);
      expect(onDidChangePathsSpy.calls.count()).toBe(1);
    });
  });

  describe(".removePath(path)", () => {
    let onDidChangePathsSpy = null;

    beforeEach(() => {
      onDidChangePathsSpy = jasmine.createSpy("onDidChangePaths listener");
      lumine.project.onDidChangePaths(onDidChangePathsSpy);
    });

    it("removes the directory and repository for the path", () => {
      const result = lumine.project.removePath(lumine.project.getPaths()[0]);
      expect(lumine.project.getDirectories()).toEqual([]);
      expect(lumine.repositories.getRepositories()).toEqual([]);
      expect(lumine.project.getPaths()).toEqual([]);
      expect(result).toBe(true);
      expect(onDidChangePathsSpy).toHaveBeenCalled();
    });

    it("does nothing if the path is not one of the project's root paths", () => {
      const originalPaths = lumine.project.getPaths();
      const result = lumine.project.removePath(originalPaths[0] + "xyz");
      expect(result).toBe(false);
      expect(lumine.project.getPaths()).toEqual(originalPaths);
      expect(onDidChangePathsSpy).not.toHaveBeenCalled();
    });

    it("doesn't destroy the repository if it is shared by another root directory", async () => {
      lumine.project.setPaths([__dirname, path.join(__dirname, "..", "src")]);
      const repository = await lumine.repositories.resolveForPath(__dirname);
      lumine.project.removePath(__dirname);
      expect(lumine.project.getPaths()).toEqual([path.join(__dirname, "..", "src")]);
      expect(repository.isDestroyed()).toBe(false);
      expect(repository.isSubmodule("src")).toBe(false);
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
      expect(lumine.project.getPaths()).toEqual([ftpURI]);

      lumine.project.removePath(ftpURI);
      expect(lumine.project.getPaths()).toEqual([]);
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

    afterEach(() => sub.dispose());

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
      async () => {
        jasmine.useRealClock();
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

        expect(lumine.project.watchersByPath.get(dirTwo)).toEqual(undefined);
        fs.writeFileSync(fileThree, "three\n");
        fs.writeFileSync(fileTwo, "two\n");
        fs.writeFileSync(fileOne, "one\n");
        await waitForEvents([fileOne, fileTwo]);
        expect(events.some((event) => event.path === fileThree)).toBeFalsy();
      },
      CHANGE_NOTIFICATION_DEADLINE,
    );

    it(
      "removes and rediscovers a real repository moved by the recursive watcher",
      async () => {
        jasmine.useRealClock();
        const rootPath = temp.mkdirSync("lumine-real-repository-move");
        const originalPath = path.join(rootPath, "packages", "original");
        const movedPath = path.join(rootPath, "packages", "renamed");
        fs.copySync(path.join(__dirname, "fixtures", "git", "working-dir"), originalPath);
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

          expect(events).toContain(
            jasmine.objectContaining({ action: "deleted", path: originalPath }),
          );
          expect(events).toContain(
            jasmine.objectContaining({ action: "created", path: movedPath }),
          );
          expect(removed.filter((repository) => repository === original)).toHaveSize(1);
          expect(added.filter((repository) => repository === moved)).toHaveSize(1);
          expect(moved).toEqual(jasmine.any(GitRepository));
          expect(fs.realpathSync.native(moved.getWorkingDirectory())).toBe(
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
      CHANGE_NOTIFICATION_DEADLINE,
    );

    // POSIX only: creating a symlink on Windows needs elevation or Developer
    // Mode, so the fixture cannot be built there reliably.
    if (process.platform !== "win32") {
      it(
        "reports paths spelled the way the root was registered, not resolved",
        async () => {
          jasmine.useRealClock();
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
          expect(events.every((event) => !event.path.startsWith(realDir))).toBe(true);
        },
        CHANGE_NOTIFICATION_DEADLINE,
      );
    }
  });

  describe(".onDidAddBuffer()", () => {
    it("invokes the callback with added text buffers", async () => {
      const buffers = [];
      const added = [];

      buffers.push(await lumine.project.buildBuffer(require.resolve("./fixtures/dir/a")));

      expect(buffers.length).toBe(1);
      lumine.project.onDidAddBuffer((buffer) => added.push(buffer));

      buffers.push(await lumine.project.buildBuffer(require.resolve("./fixtures/dir/b")));

      expect(buffers.length).toBe(2);
      expect(added).toEqual([buffers[1]]);
    });
  });

  describe(".observeBuffers()", () => {
    it("invokes the observer with current and future text buffers", async () => {
      const buffers = [];
      const observed = [];

      buffers.push(await lumine.project.buildBuffer(require.resolve("./fixtures/dir/a")));
      buffers.push(await lumine.project.buildBuffer(require.resolve("./fixtures/dir/b")));

      expect(buffers.length).toBe(2);
      lumine.project.observeBuffers((buffer) => observed.push(buffer));
      expect(observed).toEqual(buffers);

      buffers.push(await lumine.project.buildBuffer(require.resolve("./fixtures/dir/b")));

      expect(observed.length).toBe(3);
      expect(buffers.length).toBe(3);
      expect(observed).toEqual(buffers);
    });
  });

  describe("lumine.repositories.observeRepositories() driven by project roots", () => {
    it("invokes the observer with current and future repositories", async () => {
      const observed = [];

      const directory1 = temp.mkdirSync("git-repo1");
      const gitDirPath1 = fs.absolute(path.join(__dirname, "fixtures", "git", "master.git"));
      fs.copySync(gitDirPath1, path.join(directory1, ".git"));

      const directory2 = temp.mkdirSync("git-repo2");
      const gitDirPath2 = fs.absolute(
        path.join(__dirname, "fixtures", "git", "repo-with-submodules", "git.git"),
      );
      fs.copySync(gitDirPath2, path.join(directory2, ".git"));

      lumine.project.setPaths([directory1]);
      await lumine.repositories.resolveForPath(directory1);

      const disposable = lumine.repositories.observeRepositories((repo) => observed.push(repo));
      const firstRepository = lumine.repositories.getForPath(directory1);
      expect(observed).toContain(firstRepository);
      await firstRepository.ensureRefsSnapshot();
      expect(firstRepository.getReferenceTarget("refs/heads/master")).toBe(
        "ef046e9eecaa5255ea5e9817132d4001724d6ae1",
      );

      lumine.project.addPath(directory2);
      const secondRepository = await lumine.repositories.resolveForPath(directory2);
      expect(observed).toContain(secondRepository);
      await secondRepository.ensureRefsSnapshot();
      expect(secondRepository.getReferenceTarget("refs/heads/master")).toBe(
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
      const fixtureRepoPath = fs.absolute(path.join(__dirname, "fixtures", "git", "master.git"));
      fs.copySync(fixtureRepoPath, path.join(projectRootPath, ".git"));

      lumine.project.addPath(projectRootPath);
      const repository = await lumine.repositories.resolveForPath(projectRootPath);
      expect(observed).toContain(repository);
      await repository.ensureRefsSnapshot();
      expect(repository.getOriginURL()).toEqual("https://github.com/example-user/example-repo.git");

      disposable.dispose();
    });

    it("invokes callback when a path is added and the path is subdirectory of a repository", async () => {
      const observed = [];
      const disposable = lumine.repositories.onDidAddRepository((repo) => observed.push(repo));

      const projectRootPath = temp.mkdirSync();
      const fixtureRepoPath = fs.absolute(path.join(__dirname, "fixtures", "git", "master.git"));
      fs.copySync(fixtureRepoPath, path.join(projectRootPath, ".git"));

      const projectSubDirPath = path.join(projectRootPath, "sub-dir");
      fs.mkdirSync(projectSubDirPath);

      lumine.project.addPath(projectSubDirPath);
      const repository = await lumine.repositories.resolveForPath(projectSubDirPath);
      expect(observed).toContain(repository);
      await repository.ensureRefsSnapshot();
      expect(repository.getOriginURL()).toEqual("https://github.com/example-user/example-repo.git");

      disposable.dispose();
    });

    it("does not invoke callback when a path is added and the path is not part of a repository", async () => {
      const observed = [];
      const disposable = lumine.repositories.onDidAddRepository((repo) => observed.push(repo));

      const projectPath = temp.mkdirSync("not-a-repository");
      lumine.project.addPath(projectPath);
      expect(await lumine.repositories.resolveForPath(projectPath)).toBeNull();
      expect(observed.some((repository) => repository.getWorkingDirectory() === projectPath)).toBe(
        false,
      );

      disposable.dispose();
    });
  });

  describe("the file index", () => {
    let project;

    beforeEach(() => {
      project = buildProject({
        notificationManager: lumine.notifications,
        packageManager: lumine.packages,
        config: lumine.config,
        grammarRegistry: lumine.grammars,
      });
      spyOn(project, "crawl").and.callFake(() => {
        const promise = Promise.resolve();
        promise.cancel = () => {};
        return promise;
      });
    });

    afterEach(() => project.destroy());

    // The guarantee the whole design rests on, and the one most likely to
    // regress silently when someone adds an innocuous-looking call to a
    // package's `activate()`.
    it("is not built, and crawls nothing, until something asks", () => {
      project.setPaths([__dirname]);
      expect(project.fileIndex).toBe(null);
      expect(project.crawl).not.toHaveBeenCalled();
    });

    it("is built by the first request and reused by later ones", () => {
      project.setPaths([__dirname]);

      expect(project.getFilePaths()).toEqual([]);
      expect(project.fileIndex).not.toBe(null);
      expect(project.crawl.calls.count()).toBe(1);

      const built = project.fileIndex;
      project.getFilePathCount();
      project.hasFilePath(__filename);
      project.observeFilePaths(() => {}).dispose();
      expect(project.fileIndex).toBe(built);
      expect(project.crawl.calls.count()).toBe(1);
    });

    it("reports that it is indexing until the first crawl settles", async () => {
      project.setPaths([__dirname]);
      expect(project.isIndexing()).toBe(true);
      await project.refreshFilePaths();
      expect(project.isIndexing()).toBe(false);
    });

    it("drops the index on reset, and rebuilds it against the new emitter", () => {
      project.setPaths([__dirname]);
      project.getFilePaths();
      expect(project.fileIndex).not.toBe(null);

      project.reset(lumine.packages);
      expect(project.fileIndex).toBe(null);

      // `reset` replaces the emitter, so a rebuilt index has to subscribe to the
      // new one — proved by a root change reaching it.
      project.getFilePaths();
      const rebuilt = project.fileIndex;
      project.setPaths([__dirname]);
      expect(rebuilt.getRootPaths()).toEqual([__dirname]);
    });

    it("drops the index when the project is destroyed", () => {
      project.setPaths([__dirname]);
      project.getFilePaths();
      project.destroy();
      expect(project.fileIndex).toBe(null);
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

      expect(matcher.patterns).toEqual(["core-only", "shared", "package-only"]);
      expect(matcher.matches("src/core-only/file.js")).toBe(true);
      expect(matcher.matches("src/package-only/file.js")).toBe(true);
      expect(matcher.matches("changed-later/file.js")).toBe(false);
    });

    it("can compile package names without the core list", () => {
      const matcher = project.compileIgnoredNames(["package-only"], {
        useCoreIgnoredNames: false,
      });

      expect(matcher.patterns).toEqual(["package-only"]);
      expect(matcher.matches("core-only/file.js")).toBe(false);
      expect(matcher.matches("package-only/file.js")).toBe(true);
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

      expect(
        project.crawl({
          ignoredNames: ["package-only"],
          excludeVcsIgnoredPaths: false,
        }),
      ).toBe(completed);
      expect(receivedOptions.ignoredNames).toEqual(["core-only", "shared", "package-only"]);
      expect(receivedOptions.excludeVcsIgnoredPaths).toBe(false);

      project.crawl({
        ignoredNames: ["package-only"],
        useCoreIgnoredNames: false,
      });
      expect(receivedOptions.ignoredNames).toEqual(["package-only"]);
      expect(receivedOptions.excludeVcsIgnoredPaths).toBe(true);
    });
  });

  describe(".reset()", () => {
    it("revives a destroyed project and re-attaches its repository registry", async () => {
      lumine.project.destroy();
      expect(lumine.project.isDestroyed()).toBe(true);
      expect(() => lumine.project.reset(lumine.packages)).not.toThrow();
      expect(lumine.project.isAlive()).toBe(true);

      lumine.project.setPaths([__dirname]);
      expect(await lumine.repositories.resolveForPath(__dirname)).toBeTruthy();
    });
  });

  describe(".relativize(path)", () => {
    it("returns the path, relative to whichever root directory it is inside of", () => {
      lumine.project.addPath(temp.mkdirSync("another-path"));

      let rootPath = lumine.project.getPaths()[0];
      let childPath = path.join(rootPath, "some", "child", "directory");
      expect(lumine.project.relativize(childPath)).toBe(path.join("some", "child", "directory"));

      rootPath = lumine.project.getPaths()[1];
      childPath = path.join(rootPath, "some", "child", "directory");
      expect(lumine.project.relativize(childPath)).toBe(path.join("some", "child", "directory"));
    });

    it("returns the given path if it is not in any of the root directories", () => {
      const randomPath = path.join("some", "random", "path");
      expect(lumine.project.relativize(randomPath)).toBe(randomPath);
    });
  });

  describe(".relativizePath(path)", () => {
    it("returns the root path that contains the given path, and the path relativized to that root path", () => {
      lumine.project.addPath(temp.mkdirSync("another-path"));

      let rootPath = lumine.project.getPaths()[0];
      let childPath = path.join(rootPath, "some", "child", "directory");
      expect(lumine.project.relativizePath(childPath)).toEqual([
        rootPath,
        path.join("some", "child", "directory"),
      ]);

      rootPath = lumine.project.getPaths()[1];
      childPath = path.join(rootPath, "some", "child", "directory");
      expect(lumine.project.relativizePath(childPath)).toEqual([
        rootPath,
        path.join("some", "child", "directory"),
      ]);
    });

    describe("when the given path isn't inside of any of the project's path", () => {
      it("returns null for the root path, and the given path unchanged", () => {
        const randomPath = path.join("some", "random", "path");
        expect(lumine.project.relativizePath(randomPath)).toEqual([null, randomPath]);
      });
    });

    describe("when the given path is a URL", () => {
      it("returns null for the root path, and the given path unchanged", () => {
        const url = "http://the-path";
        expect(lumine.project.relativizePath(url)).toEqual([null, url]);
      });
    });

    describe("when the given path is inside more than one root folder", () => {
      it("uses the root folder that is closest to the given path", () => {
        lumine.project.addPath(path.join(lumine.project.getPaths()[0], "a-dir"));

        const inputPath = path.join(lumine.project.getPaths()[1], "somewhere/something.txt");

        expect(lumine.project.getDirectories()[0].contains(inputPath)).toBe(true);
        expect(lumine.project.getDirectories()[1].contains(inputPath)).toBe(true);
        expect(lumine.project.relativizePath(inputPath)).toEqual([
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
      expect(lumine.project.contains(childPath)).toBe(true);

      const randomPath = path.join("some", "random", "path");
      expect(lumine.project.contains(randomPath)).toBe(false);
    });
  });

  if (process.platform === "win32") {
    describe(".resolvePath(uri)", () => {
      it("normalizes disk drive letter in passed path on win32", () => {
        expect(lumine.project.resolvePath("d:\\file.txt")).toEqual("D:\\file.txt");
      });
    });
  }
});
