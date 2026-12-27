const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const Package = require("../../../src/packages/package");

describe("workspace state capture", () => {
  it("waits for the saved digest without blocking edits or finishing the hash synchronously", async (t) => {
    const TextBuffer = require("../../../src/buffer/text-buffer");
    const directory = require("../../helpers/temp-directory")(t);
    const file = require("node:path").join(directory, "saved.txt");
    const source = "a".repeat(65535) + "😀\r\n";
    require("node:fs").writeFileSync(file, source);
    const buffer = await TextBuffer.load(file, {
      initialFileSize: 16 * 1024 * 1024,
      fileWatchClient: lumine.project.fileWatchClient,
    });
    buffer.retain();
    try {
      lumine.project.addBuffer(buffer);
      const digest = buffer.buffer.captureBaseDigest();
      const advance = digest.advance.bind(digest);
      const waiting = Promise.withResolvers();
      let blocked = true;
      t.mock.method(digest, "advance", (deadline) => {
        assert.ok(Number.isFinite(deadline));
        if (blocked) return false;
        return advance(deadline);
      });
      const pending = digest.whenPending.bind(digest);
      t.mock.method(digest, "whenPending", () => {
        waiting.resolve();
        return pending();
      });
      const capture = lumine.captureState({ retainTextSnapshots: true });
      await Promise.race([
        waiting.promise,
        capture.then(() => assert.fail("captured before digest readiness")),
      ]);
      buffer.append("draft");
      blocked = false;
      const state = (await capture).project.buffers.find((entry) => entry.id === buffer.id);
      assert.equal(state.textSnapshot.toString(), source + "draft");
      assert.equal(
        state.digestWhenLastPersisted,
        require("node:crypto").createHash("sha256").update(source, "utf16le").digest("hex"),
      );
    } finally {
      buffer.release();
    }
  });

  it("keeps public JSON exports portable while internal captures retain text roots", async (t) => {
    const editor = await lumine.workspace.open();
    editor.setText("first\nsecond\n");
    editor.insertText("edited ");
    const buffer = editor.getBuffer();
    const publicState = JSON.parse(JSON.stringify(await lumine.captureState()));
    const state = publicState.project.buffers.find((item) => item.id === buffer.id);
    const TextBuffer = require("../../../src/buffer/text-buffer");
    const restored = await TextBuffer.deserialize(state);
    try {
      assert.equal(restored.getText(), buffer.getText());
      restored.undo();
      assert.equal(restored.getText(), "first\nsecond\n");
      const chunks = t.mock.method(
        Object.getPrototypeOf(buffer.getTextSnapshot()),
        "chunks",
        () => {
          throw new Error("internal snapshot traversal");
        },
      );
      try {
        const internal = await lumine.captureState({ retainTextSnapshots: true });
        const retained = internal.project.buffers.find((item) => item.id === buffer.id);
        assert.equal(retained.textSnapshot, buffer.getTextSnapshot());
        assert.equal(chunks.mock.callCount(), 0);
      } finally {
        chunks.mock.restore();
      }
    } finally {
      restored.destroy();
    }
  });

  it("omits resource-only packages without document recovery modules", () => {
    assert.equal(
      Package.prototype.serializeSessionState.call({ mainInitialized: true, mainModule: null }),
      undefined,
    );
  });

  it("accepts document JSON with a plain then property", () => {
    const state = { then: "document metadata" };
    const pack = {
      mainInitialized: true,
      mainModule: {
        serializeSessionState: () => state,
        restoreSessionState: () => state,
      },
    };
    assert.deepEqual(Package.prototype.serializeSessionState.call(pack), state);
    assert.doesNotThrow(() => Package.prototype.restoreSessionState.call(pack, state));
  });
  it("awaits package payload preparation before serializing the layout", async (t) => {
    let finish;
    const ready = new Promise((resolve) => {
      finish = resolve;
    });
    let preparing;
    const started = new Promise((resolve) => (preparing = resolve));
    const pack = {
      name: "initialized-document-owner",
      mainInitialized: true,
      mainModule: {
        prepareToSerialize: () => {
          preparing();
          return ready;
        },
      },
    };
    const loadedPackages = [pack];
    t.mock.method(lumine.packages, "getLoadedPackages", () => loadedPackages);
    const preparedState = { prepared: true };
    const serialize = t.mock.method(lumine, "serialize", () => preparedState);
    const capture = lumine.captureState({ isUnloading: true });
    await started;
    assert.equal(serialize.mock.callCount(), 0);
    finish();
    assert.deepEqual(await capture, { prepared: true });
    assert.deepEqual(globalThis.callArgs(serialize), [
      [{ isUnloading: true, retainTextSnapshots: true }],
    ]);
  });

  it("prepares a replacement module even when its package object survives a reload", async (t) => {
    const prepare = t.mock.fn();
    const pack = {
      name: "test-owner",
      mainInitialized: true,
      mainModule: {
        prepareToSerialize() {
          pack.mainModule = { prepareToSerialize: prepare };
        },
      },
    };
    const loadedPackages = [pack];
    t.mock.method(lumine.packages, "getLoadedPackages", () => loadedPackages);
    t.mock.method(lumine, "serialize", () => ({ ready: prepare.mock.callCount() }));
    assert.deepEqual(await lumine.captureState(), { ready: 1 });
    assert.equal(lumine.serialize.mock.callCount(), 1);
  });

  it("waits for other document owners after a synchronous preparation failure", async (t) => {
    const started = Promise.withResolvers();
    const release = Promise.withResolvers();
    const error = new Error("failed preparation");
    const loadedPackages = [
      {
        name: "slow",
        mainInitialized: true,
        mainModule: { prepareToSerialize: () => release.promise },
      },
      {
        name: "failed",
        mainInitialized: true,
        mainModule: {
          prepareToSerialize() {
            started.resolve();
            throw error;
          },
        },
      },
    ];
    t.mock.method(lumine.packages, "getLoadedPackages", () => loadedPackages);
    let finished = false;
    const result = lumine.captureState().catch((failure) => {
      finished = true;
      return failure;
    });
    await started.promise;
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(finished, false);
    release.resolve();
    assert.equal(await result, error);
  });

  it("retries a cancelled preparation only when its module has been replaced", async (t) => {
    const failure = Object.assign(new Error("retired"), { code: "ABORT_ERR" });
    const next = { prepareToSerialize: t.mock.fn() };
    const pack = {
      name: "test-owner",
      mainInitialized: true,
      mainModule: {
        prepareToSerialize() {
          pack.mainModule = next;
          throw failure;
        },
      },
    };
    const loadedPackages = [pack];
    t.mock.method(lumine.packages, "getLoadedPackages", () => loadedPackages);
    const readyState = { ready: true };
    t.mock.method(lumine, "serialize", () => readyState);
    assert.deepEqual(await lumine.captureState(), { ready: true });
    assert.equal(next.prepareToSerialize.mock.callCount(), 1);
    next.prepareToSerialize.mock.mockImplementation(() => {
      throw failure;
    });
    await assert.rejects(lumine.captureState(), (thrown) => thrown === failure);
  });

  it("rechecks the package generation after the final JSON conversion", async (t) => {
    const pack = { name: "test-owner", mainInitialized: true, mainModule: {} };
    const current = {};
    const loadedPackages = [pack];
    t.mock.method(lumine.packages, "getLoadedPackages", () => loadedPackages);
    t.mock.method(lumine, "serialize", () => ({
      toJSON() {
        const ready = pack.mainModule === current;
        pack.mainModule = current;
        return { ready };
      },
    }));
    assert.deepEqual(await lumine.captureState(), { ready: true });
    assert.equal(lumine.serialize.mock.callCount(), 2);
  });

  it("retries a payload invalidated by another prepared package", async (t) => {
    const prepare = t.mock.fn();
    const loadedPackages = [
      {
        name: "initialized-document-owner",
        mainInitialized: true,
        mainModule: { prepareToSerialize: prepare },
      },
    ];
    t.mock.method(lumine.packages, "getLoadedPackages", () => loadedPackages);
    const changed = Object.assign(new Error("changed"), { code: "STATE_SNAPSHOT_CHANGED" });
    t.mock.method(lumine, "serialize", globalThis.mockResult.sequence([undefined]));
    lumine.serialize.mock.mockImplementation(() => {
      if (prepare.mock.callCount() === 1) throw changed;
      return { current: true };
    });
    assert.deepEqual(await lumine.captureState(), { current: true });
    assert.equal(prepare.mock.callCount(), 2);
  });

  it("detaches the completed snapshot from live arrays and future serialization", async (t) => {
    const state = { documentStates: { example: { documents: ["A"] } } };
    t.mock.method(lumine, "serialize", () => state);
    const snapshot = await lumine.captureState();
    state.documentStates.example.documents.push("B");
    assert.deepEqual(snapshot.documentStates.example.documents, ["A"]);
    assert.notEqual(snapshot, state);
    const later = await lumine.captureState();
    assert.deepEqual(later.documentStates.example.documents, ["A", "B"]);
    assert.deepEqual(snapshot.documentStates.example.documents, ["A"]);
  });

  it("keeps the native window open when its durable state cannot be written", async (t) => {
    t.mock.method(lumine, "saveState", async () => {
      throw new Error("disk full");
    });
    const confirm = t.mock.method(lumine.workspace, "confirmClose", () => {});
    const report = t.mock.method(lumine.notifications, "addError", () => {});
    t.mock.method(console, "error", () => {});
    assert.equal(await lumine.prepareToUnloadEditorWindow({ id: "close", reason: "close" }), false);
    assert.equal(confirm.mock.callCount(), 0);
    assert.notEqual(report.mock.callCount(), 0);
  });

  it("prepares an active package before capturing its unload state", async (t) => {
    const pack = await lumine.packages.activatePackage("package-with-serialization");
    let prepared = false;
    pack.mainModule.prepareToSerialize = async () => {
      await Promise.resolve();
      prepared = true;
    };
    t.mock.method(pack.mainModule, "serializeSessionState", () => ({ prepared }));
    await lumine.packages.deactivatePackage(pack.name);
    assert.deepEqual(lumine.packages.documentStates[pack.name], { prepared: true });
  });

  it("leaves transfer operations available after an ordinary snapshot", async () => {
    await lumine.captureState();
    assert.ok(!lumine.workspace.windowLifecycleChanging);
  });

  it("reinstalls project-history commands after the session command registry resets", async () => {
    await lumine.reset();
    const command = lumine.commands
      .findCommands({ target: lumine.workspace.getElement() })
      .find((entry) => entry.name === "application:clear-project-history");
    assert.equal(command.description, "Forget the projects offered by the Recent Projects menu.");
  });

  it("rejects asynchronous or failed package serialization instead of persisting an empty payload", () => {
    const pack = {
      name: "snapshot-test",
      mainInitialized: true,
      mainModule: { serializeSessionState: () => Promise.resolve({ unsafe: true }) },
    };
    assert.throws(() => Package.prototype.serializeSessionState.call(pack), TypeError);
    pack.mainModule.serializeSessionState = () => {
      throw new Error("unavailable pixels");
    };
    assert.throws(() => Package.prototype.serializeSessionState.call(pack), {
      message: "unavailable pixels",
    });
  });
});
