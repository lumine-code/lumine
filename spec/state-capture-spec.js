const Package = require("../src/package");

describe("workspace state capture", () => {
  it("keeps public JSON exports portable while internal captures retain text roots", async () => {
    const editor = await lumine.workspace.open();
    editor.setText("first\nsecond\n");
    editor.insertText("edited ");
    const buffer = editor.getBuffer();
    const publicState = JSON.parse(JSON.stringify(await lumine.captureState()));
    const state = publicState.project.buffers.find((item) => item.id === buffer.id);
    const TextBuffer = require("../src/text-buffer");
    const restored = await TextBuffer.deserialize(state);
    try {
      expect(restored.getText()).toBe(buffer.getText());
      restored.undo();
      expect(restored.getText()).toBe("first\nsecond\n");
      const chunks = spyOn(
        Object.getPrototypeOf(buffer.getTextSnapshot()),
        "chunks",
      ).and.throwError("internal snapshot traversal");
      try {
        const internal = await lumine.captureState({ retainTextSnapshots: true });
        const retained = internal.project.buffers.find((item) => item.id === buffer.id);
        expect(retained.textSnapshot).toBe(buffer.getTextSnapshot());
        expect(chunks).not.toHaveBeenCalled();
      } finally {
        chunks.and.callThrough();
      }
    } finally {
      restored.destroy();
    }
  });

  it("omits resource-only packages without document recovery modules", () => {
    expect(
      Package.prototype.serializeSessionState.call({ mainInitialized: true, mainModule: null }),
    ).toBeUndefined();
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
    expect(Package.prototype.serializeSessionState.call(pack)).toEqual(state);
    expect(() => Package.prototype.restoreSessionState.call(pack, state)).not.toThrow();
  });
  it("awaits package payload preparation before serializing the layout", async () => {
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
    spyOn(lumine.packages, "getLoadedPackages").and.returnValue([pack]);
    const serialize = spyOn(lumine, "serialize").and.returnValue({ prepared: true });
    const capture = lumine.captureState({ isUnloading: true });
    await started;
    expect(serialize).not.toHaveBeenCalled();
    finish();
    expect(await capture).toEqual({ prepared: true });
    expect(serialize).toHaveBeenCalledOnceWith({ isUnloading: true, retainTextSnapshots: true });
  });

  it("prepares a replacement module even when its package object survives a reload", async () => {
    const prepare = jasmine.createSpy("prepare current");
    const pack = {
      name: "test-owner",
      mainInitialized: true,
      mainModule: {
        prepareToSerialize() {
          pack.mainModule = { prepareToSerialize: prepare };
        },
      },
    };
    spyOn(lumine.packages, "getLoadedPackages").and.returnValue([pack]);
    spyOn(lumine, "serialize").and.callFake(() => ({ ready: prepare.calls.count() }));
    expect(await lumine.captureState()).toEqual({ ready: 1 });
    expect(lumine.serialize).toHaveBeenCalledTimes(1);
  });

  it("waits for other document owners after a synchronous preparation failure", async () => {
    const started = Promise.withResolvers();
    const release = Promise.withResolvers();
    const error = new Error("failed preparation");
    spyOn(lumine.packages, "getLoadedPackages").and.returnValue([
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
    ]);
    let finished = false;
    const result = lumine.captureState().catch((failure) => {
      finished = true;
      return failure;
    });
    await started.promise;
    await new Promise((resolve) => setImmediate(resolve));
    expect(finished).toBeFalse();
    release.resolve();
    expect(await result).toBe(error);
  });

  it("retries a cancelled preparation only when its module has been replaced", async () => {
    const failure = Object.assign(new Error("retired"), { code: "ABORT_ERR" });
    const next = { prepareToSerialize: jasmine.createSpy("next") };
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
    spyOn(lumine.packages, "getLoadedPackages").and.returnValue([pack]);
    spyOn(lumine, "serialize").and.returnValue({ ready: true });
    expect(await lumine.captureState()).toEqual({ ready: true });
    expect(next.prepareToSerialize).toHaveBeenCalledTimes(1);
    next.prepareToSerialize.and.throwError(failure);
    await expectAsync(lumine.captureState()).toBeRejectedWith(failure);
  });

  it("rechecks the package generation after the final JSON conversion", async () => {
    const pack = { name: "test-owner", mainInitialized: true, mainModule: {} };
    const current = {};
    spyOn(lumine.packages, "getLoadedPackages").and.returnValue([pack]);
    spyOn(lumine, "serialize").and.callFake(() => ({
      toJSON() {
        const ready = pack.mainModule === current;
        pack.mainModule = current;
        return { ready };
      },
    }));
    expect(await lumine.captureState()).toEqual({ ready: true });
    expect(lumine.serialize).toHaveBeenCalledTimes(2);
  });

  it("retries a payload invalidated by another prepared package", async () => {
    const prepare = jasmine.createSpy("prepare");
    spyOn(lumine.packages, "getLoadedPackages").and.returnValue([
      {
        name: "initialized-document-owner",
        mainInitialized: true,
        mainModule: { prepareToSerialize: prepare },
      },
    ]);
    const changed = Object.assign(new Error("changed"), { code: "STATE_SNAPSHOT_CHANGED" });
    spyOn(lumine, "serialize").and.returnValues(undefined);
    lumine.serialize.and.callFake(() => {
      if (prepare.calls.count() === 1) throw changed;
      return { current: true };
    });
    expect(await lumine.captureState()).toEqual({ current: true });
    expect(prepare.calls.count()).toBe(2);
  });

  it("detaches the completed snapshot from live arrays and future serialization", async () => {
    const state = { documentStates: { example: { documents: ["A"] } } };
    spyOn(lumine, "serialize").and.returnValue(state);
    const snapshot = await lumine.captureState();
    state.documentStates.example.documents.push("B");
    expect(snapshot.documentStates.example.documents).toEqual(["A"]);
    expect(snapshot).not.toBe(state);
    const later = await lumine.captureState();
    expect(later.documentStates.example.documents).toEqual(["A", "B"]);
    expect(snapshot.documentStates.example.documents).toEqual(["A"]);
  });

  it("keeps the native window open when its durable state cannot be written", async () => {
    spyOn(lumine, "saveState").and.rejectWith(new Error("disk full"));
    const confirm = spyOn(lumine.workspace, "confirmClose");
    const report = spyOn(lumine.notifications, "addError");
    spyOn(console, "error");
    expect(await lumine.prepareToUnloadEditorWindow({ id: "close", reason: "close" })).toBe(false);
    expect(confirm).not.toHaveBeenCalled();
    expect(report).toHaveBeenCalled();
  });

  it("prepares an active package before capturing its unload state", async () => {
    const pack = await lumine.packages.activatePackage("package-with-serialization");
    let prepared = false;
    pack.mainModule.prepareToSerialize = async () => {
      await Promise.resolve();
      prepared = true;
    };
    spyOn(pack.mainModule, "serializeSessionState").and.callFake(() => ({ prepared }));
    await lumine.packages.deactivatePackage(pack.name);
    expect(lumine.packages.documentStates[pack.name]).toEqual({ prepared: true });
  });

  it("leaves transfer operations available after an ordinary snapshot", async () => {
    await lumine.captureState();
    expect(lumine.workspace.windowLifecycleChanging).toBeFalsy();
  });

  it("reinstalls project-history commands after the session command registry resets", async () => {
    await lumine.reset();
    const command = lumine.commands
      .findCommands({ target: lumine.workspace.getElement() })
      .find((entry) => entry.name === "application:clear-project-history");
    expect(command.description).toBe("Forget the projects offered by the Recent Projects menu.");
  });

  it("rejects asynchronous or failed package serialization instead of persisting an empty payload", () => {
    const pack = {
      name: "snapshot-test",
      mainInitialized: true,
      mainModule: { serializeSessionState: () => Promise.resolve({ unsafe: true }) },
    };
    expect(() => Package.prototype.serializeSessionState.call(pack)).toThrowError(TypeError);
    pack.mainModule.serializeSessionState = () => {
      throw new Error("unavailable pixels");
    };
    expect(() => Package.prototype.serializeSessionState.call(pack)).toThrowError(
      "unavailable pixels",
    );
  });
});
