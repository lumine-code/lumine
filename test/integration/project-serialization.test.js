const { describe, it, beforeEach } = require("node:test");
const assert = require("node:assert/strict");
const { isDeepStrictEqual } = require("node:util");
const path = require("node:path");
const { constant } = require("@lumine-code/underscore-plus");
const fs = require("@lumine-code/fs-plus");

const TextBuffer = require("../../src/buffer/text-buffer");
const { useProjectFactory, useFixtureDirectory } = require("../helpers/project");

describe("Project serialization", () => {
  const buildProject = useProjectFactory();
  const specRoot = path.resolve(__dirname, "../../spec");

  beforeEach(useFixtureDirectory);

  describe("::setState(projectPaths)", () => {
    // The environment supplies what actually restores the state, because only
    // it can reach the window state store and the workspace. A project built
    // without one has no window to change.
    it("resolves to false with no environment behind it", async () => {
      const detached = buildProject();

      assert.equal(await detached.setState([specRoot]), false);
      assert.deepEqual(detached.getPaths(), []);
    });
  });

  describe("serialization", () => {
    it("does not deserialize paths to directories that don't exist", async () => {
      const deserializedProject = buildProject({ confirm: lumine.window.confirm });
      const state = lumine.project.serialize();
      state.paths.push("/directory/that/does/not/exist");

      let err = null;
      await deserializedProject.deserialize(state, lumine.deserializers).catch((e) => (err = e));

      assert.deepEqual(deserializedProject.getPaths(), lumine.project.getPaths());
      assert.deepEqual(err.missingProjectPaths, ["/directory/that/does/not/exist"]);
    });

    it("does not deserialize paths that are now files", async () => {
      const childPath = path.join(globalThis.createTempDirectory("lumine-spec-project"), "child");
      fs.mkdirSync(childPath);

      const deserializedProject = buildProject({ confirm: lumine.window.confirm });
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

      const deserializedProject = buildProject({ confirm: lumine.window.confirm });

      await deserializedProject.deserialize(lumine.project.serialize({ isUnloading: false }));

      assert.equal(deserializedProject.getBuffers().length, 0);
    });

    it("listens for destroyed events on deserialized buffers and removes them when they are destroyed", async () => {
      await lumine.workspace.open("a");

      assert.equal(lumine.project.getBuffers().length, 1);
      const deserializedProject = buildProject({ confirm: lumine.window.confirm });

      await deserializedProject.deserialize(lumine.project.serialize({ isUnloading: false }));

      assert.equal(deserializedProject.getBuffers().length, 1);
      deserializedProject.getBuffers()[0].destroy();
      assert.equal(deserializedProject.getBuffers().length, 0);
    });

    it("reads restored text before grammar discovery and waits to publish its language mode", async (t) => {
      await lumine.workspace.open("a");
      const state = lumine.project.serialize({ isUnloading: false });
      const deserializedProject = buildProject();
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
        globalThis.assertCalledWith(maintain, buffer);
      } finally {
        grammar.resolve();
        await restoration;
      }
    });

    it("does not deserialize buffers when their path is now a directory", async () => {
      const pathToOpen = path.join(
        globalThis.createTempDirectory("lumine-spec-project"),
        "file.txt",
      );

      await lumine.workspace.open(pathToOpen);

      assert.equal(lumine.project.getBuffers().length, 1);
      fs.mkdirSync(pathToOpen);
      const deserializedProject = buildProject({ confirm: lumine.window.confirm });

      await deserializedProject.deserialize(lumine.project.serialize({ isUnloading: false }));

      assert.equal(deserializedProject.getBuffers().length, 0);
    });

    if (process.platform !== "win32") {
      it("does not deserialize buffers when their path is inaccessible", async () => {
        const pathToOpen = path.join(
          globalThis.createTempDirectory("lumine-spec-project"),
          "file.txt",
        );
        fs.writeFileSync(pathToOpen, "");

        await lumine.workspace.open(pathToOpen);

        assert.equal(lumine.project.getBuffers().length, 1);
        fs.chmodSync(pathToOpen, "000");
        const deserializedProject = buildProject({ confirm: lumine.window.confirm });

        await deserializedProject.deserialize(lumine.project.serialize({ isUnloading: false }));

        assert.equal(deserializedProject.getBuffers().length, 0);
      });
    }

    it("does not deserialize buffers with their path is no longer present", async () => {
      const pathToOpen = path.join(
        globalThis.createTempDirectory("lumine-spec-project"),
        "file.txt",
      );
      fs.writeFileSync(pathToOpen, "");

      await lumine.workspace.open(pathToOpen);

      assert.equal(lumine.project.getBuffers().length, 1);
      fs.unlinkSync(pathToOpen);
      const deserializedProject = buildProject({ confirm: lumine.window.confirm });

      await deserializedProject.deserialize(lumine.project.serialize({ isUnloading: false }));

      assert.equal(deserializedProject.getBuffers().length, 0);
    });

    it("deserializes buffers that have never been saved before", async () => {
      const pathToOpen = path.join(
        globalThis.createTempDirectory("lumine-spec-project"),
        "file.txt",
      );

      await lumine.workspace.open(pathToOpen);

      lumine.workspace.getActiveTextEditor().setText("unsaved\n");
      assert.equal(lumine.project.getBuffers().length, 1);

      const deserializedProject = buildProject({ confirm: lumine.window.confirm });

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
      const deserializedProject = buildProject();
      const retiredBufferIDs = deserializedProject.retiredBufferIDs;
      const retiredBufferPaths = deserializedProject.retiredBufferPaths;
      const aliases = deserializedProject.restoredBufferAliases;
      const cancelled = Object.assign(new Error("Restoration cancelled"), { code: "ABORT_ERR" });
      t.mock.method(TextBuffer, "deserialize", () => {});

      await assert.rejects(
        deserializedProject.deserialize(
          {
            paths: [specRoot],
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
      const deserializedProject = buildProject();

      await deserializedProject.deserialize({
        paths: [],
        buffers: [{ id: "unsupported", version: TextBuffer.version + 1 }],
      });

      assert.deepEqual(deserializedProject.getBuffers(), []);
      assert.deepEqual([...deserializedProject.retiredBufferIDs], []);
    });

    it("disposes obsolete buffer reads without changing reset roots, bookkeeping or retained buffers", async (t) => {
      const maintainRestoredLanguageMode = t.mock.fn();
      const deserializedProject = buildProject({
        grammarRegistry: { maintainRestoredLanguageMode },
      });
      deserializedProject.setPaths([specRoot]);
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
            paths: [path.join(specRoot, "fixtures")],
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
        assert.deepEqual(deserializedProject.getPaths(), [specRoot]);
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
      const deserializedProject = buildProject();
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
      const deserializedProject = buildProject({
        grammarRegistry: { maintainRestoredLanguageMode },
      });
      deserializedProject.setPaths([specRoot]);
      t.mock.method(TextBuffer, "deserialize", constant(Promise.resolve(buffer)));
      t.mock.method(deserializedProject, "subscribeToBuffer");
      t.mock.method(deserializedProject, "setPaths");
      const cancelled = Object.assign(new Error("Restoration cancelled"), { code: "ABORT_ERR" });

      try {
        await assert.rejects(
          deserializedProject.deserialize(
            {
              paths: [path.join(specRoot, "fixtures")],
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

        globalThis.assertCalledWith(maintainRestoredLanguageMode, buffer);
        assert.equal(deserializedProject.subscribeToBuffer.mock.callCount(), 0);
        assert.equal(deserializedProject.setPaths.mock.callCount(), 0);
        assert.deepEqual(deserializedProject.getPaths(), [specRoot]);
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
      const notQuittingProject = buildProject({ confirm: lumine.window.confirm });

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
      const quittingProject = buildProject({ confirm: lumine.window.confirm });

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
});
