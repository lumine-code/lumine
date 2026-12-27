const { describe, it, beforeEach, afterEach } = require("node:test");
const assert = require("node:assert/strict");
const { isDeepStrictEqual } = require("node:util");
const fs = require("node:fs");
const path = require("node:path");
const { Disposable } = require("@lumine-code/event-kit");

const TextBuffer = require("../../../src/buffer/text-buffer");
const { useProjectFactory, useFixtureDirectory } = require("../../helpers/project");

describe("Project buffers", () => {
  const buildProject = useProjectFactory();
  const specRoot = path.resolve(__dirname, "../../../spec");

  beforeEach(useFixtureDirectory);

  describe("when an editor is saved and the project has no path", () => {
    it("sets the project's path to the saved file's parent directory", async () => {
      const tempFile = path.join(globalThis.createTempDirectory("project-buffer-"), "file");
      fs.writeFileSync(tempFile, "", { flag: "wx", mode: 0o600 });
      lumine.project.setPaths([]);
      assert.equal(lumine.project.getPaths()[0], undefined);
      let editor = await lumine.workspace.open();

      await editor.saveAs(tempFile);

      assert.equal(lumine.project.getPaths()[0], path.dirname(tempFile));
    });
  });

  describe("before and after saving a buffer", () => {
    let buffer;
    beforeEach(async () => {
      buffer = await lumine.project.bufferForPath(path.join(specRoot, "fixtures", "sample.js"));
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
      editor = await lumine.workspace.open(require.resolve("../../../spec/fixtures/dir/a"));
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

  describe(".open(path)", () => {
    let absolutePath, newBufferHandler;

    beforeEach((t) => {
      absolutePath = require.resolve("../../../spec/fixtures/dir/a");
      newBufferHandler = t.mock.fn();
      const subscription = lumine.project.onDidAddBuffer(newBufferHandler);
      t.after(() => subscription.dispose());
    });

    for (const input of ["absolute", "relative"]) {
      it(`opens a new buffer from a previously unopened ${input} path and emits the buffer event`, async () => {
        const editor = await lumine.workspace.open(input === "absolute" ? absolutePath : "a");
        assert.equal(editor.buffer.getPath(), absolutePath);
        globalThis.assertCalledWith(newBufferHandler, editor.buffer);
      });
    }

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
      it("returns a new edit session and notifies onDidAddBuffer observers", async () => {
        let editor = await lumine.workspace.open();

        assert.equal(editor.buffer.getPath(), undefined);
        globalThis.assertCalledWith(newBufferHandler, editor.buffer);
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
    const filePath = path.join(specRoot, "fixtures", "sample.js");
    let project, grammarRegistry, buffers;
    const createBuffer = (t) => {
      const buffer = new TextBuffer({ text: "loaded contents" });
      t.mock.method(buffer, "getPath", () => filePath);
      t.mock.method(buffer, "destroy");
      buffers.push(buffer);
      return buffer;
    };

    beforeEach((t) => {
      buffers = [];
      grammarRegistry = {
        autoAssignLanguageMode: t.mock.fn(),
        maintainLanguageMode: t.mock.fn(() => new Disposable()),
      };
      project = buildProject({ grammarRegistry });
    });

    afterEach(() => {
      for (const buffer of buffers) {
        if (!buffer.isDestroyed()) buffer.destroy();
      }
    });

    for (const oldResult of ["success", "failure"]) {
      it(`keeps the new same-path load when an obsolete load ends with ${oldResult}`, async (t) => {
        const oldRead = Promise.withResolvers();
        const newRead = Promise.withResolvers();
        const oldBuffer = createBuffer(t);
        const newBuffer = createBuffer(t);
        const readError = new Error("Old load failed");
        const reads = [oldRead.promise, newRead.promise];
        t.mock.method(TextBuffer, "load", () => reads.shift());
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
        globalThis.assertCalledWith(added, newBuffer);
        assert.equal(project.loadPromisesByPath[filePath], undefined);
      });
    }

    it("disposes a late buffer after destruction and rejects future loads without starting them", async (t) => {
      const read = Promise.withResolvers();
      const buffer = createBuffer(t);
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
      const read = Promise.withResolvers();
      const buffer = createBuffer(t);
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
      const buffer = createBuffer(t);
      const disposeGrammar = t.mock.fn();
      grammarRegistry.maintainLanguageMode.mock.mockImplementation(() => {
        project.reset(lumine.packages);
        return new Disposable(disposeGrammar);
      });
      const loadedBuffer = Promise.resolve(buffer);
      t.mock.method(TextBuffer, "load", () => loadedBuffer);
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

  describe(".onDidAddBuffer()", () => {
    it("invokes the callback with added text buffers", async () => {
      const buffers = [];
      const added = [];

      buffers.push(
        await lumine.project.buildBuffer(require.resolve("../../../spec/fixtures/dir/a")),
      );

      assert.equal(buffers.length, 1);
      lumine.project.onDidAddBuffer((buffer) => added.push(buffer));

      buffers.push(
        await lumine.project.buildBuffer(require.resolve("../../../spec/fixtures/dir/b")),
      );

      assert.equal(buffers.length, 2);
      assert.deepEqual(added, [buffers[1]]);
    });
  });

  describe(".observeBuffers()", () => {
    it("invokes the observer with current and future text buffers", async () => {
      const buffers = [];
      const observed = [];

      buffers.push(
        await lumine.project.buildBuffer(require.resolve("../../../spec/fixtures/dir/a")),
      );
      buffers.push(
        await lumine.project.buildBuffer(require.resolve("../../../spec/fixtures/dir/b")),
      );

      assert.equal(buffers.length, 2);
      lumine.project.observeBuffers((buffer) => observed.push(buffer));
      assert.deepEqual(observed, buffers);

      buffers.push(
        await lumine.project.buildBuffer(require.resolve("../../../spec/fixtures/dir/b")),
      );

      assert.equal(observed.length, 3);
      assert.equal(buffers.length, 3);
      assert.deepEqual(observed, buffers);
    });
  });
});
