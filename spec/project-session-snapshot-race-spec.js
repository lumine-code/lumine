const fs = require("node:fs");
const path = require("node:path");
const Environment = require("../src/environment");
const { PieceTree } = require("../src/text-model");
const { conditionPromise } = require("./helpers/async-spec-helpers");

const deferred = () => {
  let resolve;
  const promise = new Promise((callback) => (resolve = callback));
  return { promise, resolve };
};

describe("Actual final window checkpoint", () => {
  let env, directory, projectPath, file, editor, commit;

  function createEnvironment(windowStateId) {
    const environment = new Environment({
      clipboard: { reset() {} },
      applicationDelegate: lumine.applicationDelegate,
      enablePersistence: true,
      windowStateId,
    });
    environment.initialize({
      configDirPath: directory,
      window: { requestIdleCallback() {}, addEventListener() {}, removeEventListener() {} },
      document: document.implementation.createHTMLDocument(),
    });
    return environment;
  }

  beforeEach(async () => {
    jasmine.useRealClock();
    directory = fs.mkdtempSync(path.join(lumine.getConfigDirPath(), "window-close-checkpoint-"));
    projectPath = path.join(directory, "project");
    fs.mkdirSync(projectPath);
    file = path.join(projectPath, "document.txt");
    fs.writeFileSync(file, "original disk text");
    env = createEnvironment();
    await env.packages.storage.ready;
    expect(await env.stateStore.connect()).toBe(true);
    env.project.setPaths([projectPath]);
    editor = await env.workspace.open(file);
    editor.setText("first unsaved text");
    spyOn(env.workspace, "confirmClose").and.resolveTo(true);
    commit = spyOn(env.applicationDelegate, "commitWindowUnload").and.resolveTo();
  });

  afterEach(async () => {
    env.destroy();
    await lumine.fileWatchClient.settlePendingTeardown();
  });

  async function expectRecoveredText(text, restoredPath = file) {
    const restored = createEnvironment(env.windowStateId);
    try {
      expect(await restored.stateStore.connect()).toBe(true);
      await restored.deserialize(await restored.loadState([projectPath]));
      expect(restored.workspace.getActiveTextEditor().getPath()).toBe(restoredPath);
      expect(restored.workspace.getActiveTextEditor().getText()).toBe(text);
      expect(fs.readFileSync(restoredPath, "utf8")).toBe("original disk text");
    } finally {
      restored.destroy();
    }
  }

  it("checkpoints a delayed programmatic edit once for the shared buffer without another input event", async () => {
    const idle = [];
    env.domWindow.requestIdleCallback = (callback) => idle.push(callback);
    env.saveStateDebounceInterval = 5;
    const save = spyOn(env, "saveState").and.callThrough();
    const pane = env.workspace.paneForItem(editor);
    pane.splitRight({ items: [editor.copy()] });
    const content = "edited by a deferred command";
    editor.setText(content);
    await conditionPromise(() => idle.length > 0, "a checkpoint for the changed buffer");
    const checkpoint = idle.shift();
    checkpoint();
    expect(save).toHaveBeenCalledOnceWith({ isUnloading: false });
    await save.calls.first().returnValue;
    expect(idle).toHaveLength(0);
    await expectRecoveredText(content);
  });

  it("does not commit an older close after the environment resets during confirmation", async () => {
    const started = deferred(),
      release = deferred();
    env.workspace.confirmClose.and.callFake(() => {
      started.resolve();
      return release.promise;
    });
    const saving = spyOn(env, "saveState").and.callThrough();
    const closing = env.prepareToUnloadEditorWindow({ id: "old-session" });
    try {
      await started.promise;
      await env.reset();
    } finally {
      release.resolve(true);
    }
    expect(await closing).toBeFalse();
    expect(commit).not.toHaveBeenCalled();
    expect(saving).toHaveBeenCalledTimes(1);
    expect(env.unloading).toBeFalse();
  });

  it("finishes an active save before the final checkpoint and native close", async () => {
    const release = deferred();
    const buffer = editor.getBuffer();
    buffer.onWillSave(() => release.promise);
    const saving = editor.save();
    const idle = spyOn(env.project.writes, "whenIdle").and.callThrough();
    const closing = env.prepareToUnloadEditorWindow({ id: "draining" });
    try {
      await conditionPromise(() => idle.calls.any(), "the pending document write");
      expect(commit).not.toHaveBeenCalled();
      expect(fs.readFileSync(file, "utf8")).toBe("original disk text");
    } finally {
      release.resolve();
    }
    await saving;
    expect(await closing).toBeTrue();
    expect(commit).toHaveBeenCalledOnceWith("draining");
    expect(fs.readFileSync(file, "utf8")).toBe("first unsaved text");
    expect(env.project.writes.pending).toBeFalse();
  });

  it("keeps the original project alive if a pending save hook requests a project switch", async () => {
    const directoryB = path.join(directory, "during-write");
    fs.mkdirSync(directoryB);
    editor.getBuffer().onWillSave(async () => {
      await expectAsync(env.project.setState([directoryB])).toBeRejectedWithError(
        /writes are in progress/,
      );
      expect(env.project.getPaths()).toEqual([projectPath]);
      expect(editor.isDestroyed()).toBeFalse();
    });
    await editor.save();
    expect(env.project.writes.pending).toBeFalse();
    expect(fs.readFileSync(file, "utf8")).toBe("first unsaved text");
  });

  it("captures the renamed document after a prepared move reaches workspace completion", async () => {
    const renamed = path.join(projectPath, "renamed.txt");
    const documents = env.workspace.beginFileMove([{ oldPath: file, newPath: renamed }]);
    await documents.ready;
    fs.renameSync(file, renamed);

    const serialize = spyOn(env, "serialize").and.callThrough();
    const capturing = env.captureState({ isUnloading: true });
    try {
      await new Promise((resolve) => setImmediate(resolve));
      expect(serialize).not.toHaveBeenCalled();
    } finally {
      await documents.complete([{ oldPath: file, newPath: renamed }]);
    }

    const state = await capturing;
    const restored = createEnvironment(env.windowStateId);
    try {
      await restored.deserialize(state);
      const restoredEditor = restored.workspace.getActiveTextEditor();
      expect(restoredEditor.getPath()).toBe(renamed);
      expect(restoredEditor.getText()).toBe("first unsaved text");
      restoredEditor.undo();
      expect(restoredEditor.getText()).toBe("original disk text");
    } finally {
      restored.destroy();
    }
  });

  it("retries the final checkpoint when a rename starts during SQLite preparation", async () => {
    const renamed = path.join(projectPath, "renamed.txt");
    const moved = [{ oldPath: file, newPath: renamed }];
    const entered = deferred();
    const released = deferred();
    const snapshots = env.stateStore.sql.textSnapshots;
    const prepare = snapshots.prepare.bind(snapshots);
    let attempts = 0;
    let transaction;
    spyOn(snapshots, "prepare").and.callFake(async (value) => {
      const prepared = await prepare(value);
      if (++attempts === 2) {
        transaction = env.workspace.beginFileMove(moved);
        await transaction.ready;
        fs.renameSync(file, renamed);
        entered.resolve();
        await released.promise;
      }
      return prepared;
    });

    const closing = env.prepareToUnloadEditorWindow({ id: "rename", reason: "reload" });
    try {
      await Promise.race([
        entered.promise,
        closing.then(() => {
          throw new Error("Final snapshot preparation was not reached");
        }),
      ]);
      released.resolve();
      await new Promise((resolve) => setImmediate(resolve));
      expect(commit).not.toHaveBeenCalled();
    } finally {
      released.resolve();
      await transaction?.complete(moved);
      expect(await closing).toBe(true);
    }

    expect(attempts).toBe(3);
    expect(commit).toHaveBeenCalledOnceWith("rename");
    await expectRecoveredText("first unsaved text", renamed);
  });

  it("recovers an unsaved edit made while preparing the last SQLite snapshot", async () => {
    const entered = deferred();
    const released = deferred();
    const snapshots = env.stateStore.sql.textSnapshots;
    const prepare = snapshots.prepare.bind(snapshots);
    const text = "new edit during final snapshot preparation";
    let attempts = 0;
    spyOn(snapshots, "prepare").and.callFake(async (value) => {
      const prepared = await prepare(value);
      if (++attempts === 2) {
        entered.resolve();
        await released.promise;
      }
      return prepared;
    });

    const closing = env.prepareToUnloadEditorWindow({ id: "recovery-test", reason: "reload" });
    try {
      await Promise.race([
        entered.promise,
        closing.then(() => {
          throw new Error("Final snapshot preparation was not reached");
        }),
      ]);
      expect(commit).not.toHaveBeenCalled();
      expect(env.unloading).toBe(false);
      editor.setText(text);
    } finally {
      released.resolve();
      expect(await closing).toBe(true);
    }

    expect(attempts).toBe(3);
    expect(commit).toHaveBeenCalledOnceWith("recovery-test");
    await expectRecoveredText(text);
  });

  it("keeps the editor open when the final snapshot keeps changing and permits a later close", async () => {
    const snapshots = env.stateStore.sql.textSnapshots;
    const prepare = snapshots.prepare.bind(snapshots);
    const report = spyOn(env.notifications, "addError");
    spyOn(console, "error");
    let attempts = 0;
    let changing = true;
    spyOn(snapshots, "prepare").and.callFake(async (value) => {
      const prepared = await prepare(value);
      if (++attempts > 1 && changing) editor.setText(`unsaved edit ${attempts}`);
      return prepared;
    });

    expect(await env.prepareToUnloadEditorWindow({ id: "unstable", reason: "close" })).toBe(false);
    expect(attempts).toBe(4);
    expect(commit).not.toHaveBeenCalled();
    expect(env.unloading).toBe(false);
    expect(env.workspace.windowLifecycleChanging).toBe(false);
    expect(editor.isDestroyed()).toBe(false);
    expect(editor.getText()).toBe("unsaved edit 4");
    expect(report).toHaveBeenCalledTimes(1);
    await expectRecoveredText("first unsaved text");

    changing = false;
    expect(await env.prepareToUnloadEditorWindow({ id: "retry", reason: "close" })).toBe(true);
    expect(commit).toHaveBeenCalledOnceWith("retry");
    await expectRecoveredText("unsaved edit 4");
  });

  it("accepts unchanged portable package text in the final checkpoint", async () => {
    const text = "unchanged portable package text";
    const packageState = { source: new PieceTree(text).serializeSnapshot(false) };
    const serialize = spyOn(env.packages, "serializeSessionState").and.returnValue({
      "portable-test": packageState,
    });

    expect(await env.prepareToUnloadEditorWindow({ id: "portable", reason: "reload" })).toBe(true);
    expect(serialize).toHaveBeenCalledTimes(3);
    expect(commit).toHaveBeenCalledOnceWith("portable");

    const restored = createEnvironment(env.windowStateId);
    try {
      expect(await restored.stateStore.connect()).toBe(true);
      const state = await restored.loadState([projectPath]);
      expect(state.documentStates["portable-test"].source.toString()).toBe(text);
    } finally {
      restored.destroy();
    }
  });
});

describe("Actual outgoing project snapshot ordering", () => {
  let env, directory, roots, file, editor, releases, transition;

  beforeEach(async () => {
    jasmine.useRealClock();
    directory = fs.mkdtempSync(path.join(lumine.getConfigDirPath(), "outgoing-snapshot-race-"));
    roots = [path.join(directory, "a"), path.join(directory, "b")];
    for (const root of roots) fs.mkdirSync(root);
    file = path.join(roots[0], "source.txt");
    fs.writeFileSync(file, "original disk text");
    env = new Environment({
      applicationDelegate: lumine.applicationDelegate,
      enablePersistence: true,
    });
    env.config.saveCallback = () => {};
    env.stateStore.initialize({ configDirPath: directory });
    env.projectStateIndex.initialize({ configDirPath: directory });
    env.workspace.initialize({ configDirPath: directory });
    expect(await env.stateStore.connect()).toBe(true);
    env.config.set("core.openEmptyEditorOnStart", false);
    env.project.setPaths([roots[0]]);
    editor = await env.workspace.open(file);
    releases = [];
  });

  afterEach(async () => {
    for (const release of releases) release();
    await transition?.catch(() => {});
    await env.stateStore.close();
    env.destroy();
    await lumine.fileWatchClient.settlePendingTeardown();
  });

  async function returnToAAndExpect(text) {
    expect(await transition).toBe(true);
    expect(editor.isDestroyed()).toBe(true);
    expect(await env.project.setState([roots[0]])).toBe(true);
    const restored = env.workspace.getActiveTextEditor();
    expect(restored.getPath()).toBe(file);
    expect(restored.getText()).toBe(text);
    expect(fs.readFileSync(file, "utf8")).toBe("original disk text");
  }

  it("retains an edit made while the target project snapshot is being read", async () => {
    const started = deferred(),
      finish = deferred();
    releases.push(finish.resolve);
    const load = env.loadProjectState.bind(env);
    let held = false;
    spyOn(env, "loadProjectState").and.callFake(async (paths) => {
      if (!held && paths[0] === roots[1]) {
        held = true;
        started.resolve();
        await finish.promise;
      }
      return load(paths);
    });
    const will = jasmine.createSpy("willChangeState");
    const observation = env.project.onWillChangeState(will);
    transition = env.project.setState([roots[1]]);
    await started.promise;
    expect(will).not.toHaveBeenCalled();
    const text = "late unsaved edit during target read";
    editor.setText(text);
    expect(editor.getText()).toBe(text);
    finish.resolve();
    try {
      await returnToAAndExpect(text);
    } finally {
      observation.dispose();
    }
  });

  it("retains an edit made after the outgoing capture while its final durable write is pending", async () => {
    const started = deferred(),
      finish = deferred();
    releases.push(finish.resolve);
    const persist = env.persistState.bind(env);
    let held = false;
    spyOn(env, "persistState").and.callFake(async (options, snapshot, assertCurrent) => {
      if (!held && snapshot?.project?.paths?.[0] === roots[0]) {
        held = true;
        started.resolve();
        await finish.promise;
      }
      return persist(options, snapshot, assertCurrent);
    });
    transition = env.project.setState([roots[1]]);
    await started.promise;
    const text = "late unsaved edit during final persistence";
    editor.setText(text);
    expect(editor.getText()).toBe(text);
    finish.resolve();
    await returnToAAndExpect(text);
  });

  it("already retains an edit made after close confirmation but before the final capture", async () => {
    const started = deferred(),
      finish = deferred();
    releases.push(finish.resolve);
    const confirm = env.workspace.confirmClose.bind(env.workspace);
    spyOn(env.workspace, "confirmClose").and.callFake(async (...args) => {
      const allowed = await confirm(...args);
      started.resolve();
      await finish.promise;
      return allowed;
    });
    transition = env.project.setState([roots[1]]);
    await started.promise;
    const text = "late unsaved edit before final capture";
    editor.setText(text);
    expect(editor.getText()).toBe(text);
    finish.resolve();
    await returnToAAndExpect(text);
  });

  it("keeps every outgoing editor alive through asynchronous close listeners and saves their final text", async () => {
    const otherFile = path.join(roots[0], "other.txt");
    fs.writeFileSync(otherFile, "other disk text");
    const other = await env.workspace.open(otherFile);
    const started = deferred(),
      finish = deferred();
    releases.push(finish.resolve);
    const listener = env.workspace.onWillDestroyPaneItem(async ({ item }) => {
      if (item !== other) return;
      started.resolve();
      await finish.promise;
    });
    transition = env.project.setState([roots[1]]);
    await started.promise;
    expect(editor.isDestroyed()).toBe(false);
    expect(other.isDestroyed()).toBe(false);
    editor.setText("first edit during close listener");
    other.setText("second edit during close listener");
    finish.resolve();
    await transition;
    listener.dispose();
    expect(await env.project.setState([roots[0]])).toBe(true);
    const restored = env.workspace.getTextEditors();
    expect(restored.find((item) => item.getPath() === file).getText()).toBe(
      "first edit during close listener",
    );
    expect(restored.find((item) => item.getPath() === otherFile).getText()).toBe(
      "second edit during close listener",
    );
  });

  it("refreshes an edit during the durable write immediately before teardown", async () => {
    const persist = env.persistState.bind(env);
    let writes = 0;
    spyOn(env, "persistState").and.callFake(async (options, snapshot, assertCurrent) => {
      await persist(options, snapshot, assertCurrent);
      if (snapshot?.project?.paths?.[0] === roots[0]) {
        expect(editor.isDestroyed()).toBeFalse();
        if (++writes === 1) editor.setText("latest edit before teardown");
      }
    });
    transition = env.project.setState([roots[1]]);
    await returnToAAndExpect("latest edit before teardown");
    expect(writes).toBe(2);
  });

  it("preserves the live outgoing session when its final write fails", async () => {
    const persist = env.persistState.bind(env);
    const failure = new Error("Final state write failed");
    spyOn(env, "persistState").and.callFake(async (options, snapshot, assertCurrent) => {
      if (snapshot) {
        editor.setText("edit before a failed final write");
        throw failure;
      }
      return persist(options, snapshot, assertCurrent);
    });
    transition = env.project.setState([roots[1]]);
    await expectAsync(transition).toBeRejectedWith(failure);
    expect(env.project.getPaths()).toEqual([roots[0]]);
    expect(editor.isDestroyed()).toBe(false);
    expect(editor.getText()).toBe("edit before a failed final write");
  });

  it("keeps the original editor and its undo history if the refreshed write fails", async () => {
    const persist = env.persistState.bind(env);
    const failure = new Error("Refreshed state write failed");
    let writes = 0;
    spyOn(env, "persistState").and.callFake(async (options, snapshot, assertCurrent) => {
      if (snapshot) {
        if (++writes === 2) {
          expect(editor.isDestroyed()).toBeFalse();
          throw failure;
        }
        await persist(options, snapshot, assertCurrent);
        editor.setText("latest unsaved text");
        return;
      }
      return persist(options, snapshot, assertCurrent);
    });
    transition = env.project.setState([roots[1]]);
    await expectAsync(transition).toBeRejectedWith(failure);
    expect(env.project.getPaths()).toEqual([roots[0]]);
    expect(env.workspace.getActiveTextEditor()).toBe(editor);
    expect(editor.isDestroyed()).toBeFalse();
    expect(editor.getPath()).toBe(file);
    expect(editor.getText()).toBe("latest unsaved text");
    editor.undo();
    expect(editor.getText()).toBe("original disk text");
  });

  async function openDockDocument() {
    const retainedFile = path.join(roots[0], "retained.txt");
    fs.writeFileSync(retainedFile, "retained disk text");
    const retained = await env.workspace.open(retainedFile);
    env.workspace.paneForItem(retained).removeItem(retained, true);
    env.textEditors.add(retained, { role: "document" });
    const element = document.createElement("div");
    element.append(retained.getElement());
    const dockItem = {
      getElement: () => element,
      getTitle: () => "Retained source",
      getAllowedLocations: () => ["right"],
      destroy: () => retained.destroy(),
    };
    env.workspace.getRightDock().getActivePane().addItem(dockItem);
    return { retainedFile, retained, dockItem };
  }

  it("allows a retained dock buffer to keep changing during the outgoing writes", async () => {
    const { retainedFile, retained, dockItem } = await openDockDocument();
    const persist = env.persistState.bind(env);
    let writes = 0;
    spyOn(env, "persistState").and.callFake(async (options, snapshot, assertCurrent) => {
      await persist(options, snapshot, assertCurrent);
      if (snapshot) retained.setText(`retained revision ${++writes}`);
    });
    transition = env.project.setState([roots[1]]);
    expect(await transition).toBe(true);
    expect(retained.isDestroyed()).toBe(false);
    expect(retained.getText()).toBe("retained revision 2");
    expect(env.workspace.paneForItem(dockItem).getContainer().getLocation()).toBe("right");
    const saved = await env.loadState([roots[0]]);
    const draft = saved.project.buffers.find((buffer) => buffer.filePath === retainedFile);
    expect(draft.textSnapshot.toString()).toBe("retained revision 1");
  });

  it("still checkpoints center edits when a retained dock changes on every write", async () => {
    const { retained } = await openDockDocument();
    const persist = env.persistState.bind(env);
    let writes = 0;
    spyOn(env, "persistState").and.callFake(async (options, snapshot, assertCurrent) => {
      await persist(options, snapshot, assertCurrent);
      if (snapshot?.project.paths[0] !== roots[0]) return;
      retained.setText(`dock edit ${++writes}`);
      if (writes === 2) editor.setText("center edit during refresh");
    });
    transition = env.project.setState([roots[1]]);
    await returnToAAndExpect("center edit during refresh");
    expect(writes).toBe(3);
    expect(retained.isDestroyed()).toBeFalse();
    expect(retained.getText()).toBe("dock edit 3");
  });

  it("refuses unrelated opens during the refreshed write and releases the gate afterwards", async () => {
    const persist = env.persistState.bind(env);
    let writes = 0;
    spyOn(env, "persistState").and.callFake(async (options, snapshot, assertCurrent) => {
      if (snapshot && ++writes === 2) {
        expect(editor.isDestroyed()).toBeFalse();
        expect(await env.workspace.open(null)).toBeUndefined();
        expect(env.workspace.getCenter().getPaneItems()).toEqual([editor]);
      }
      await persist(options, snapshot, assertCurrent);
      if (snapshot && writes === 1) editor.setText("late edit requiring refresh");
    });
    transition = env.project.setState([roots[1]]);
    expect(await transition).toBe(true);
    expect(writes).toBe(2);
    expect(editor.isDestroyed()).toBeTrue();
    expect(await env.workspace.open(null)).toBeDefined();
  });

  it("drains every item close preparation before rejecting a failed transition", async () => {
    const otherFile = path.join(roots[0], "other.txt");
    fs.writeFileSync(otherFile, "other disk text");
    const other = await env.workspace.open(otherFile);
    const started = deferred(),
      finish = deferred();
    releases.push(finish.resolve);
    const failure = new Error("Close preparation failed");
    const listener = env.workspace.onWillDestroyPaneItem(async ({ item }) => {
      if (item === editor) throw failure;
      if (item === other) {
        started.resolve();
        await finish.promise;
      }
    });
    releases.push(() => listener.dispose());
    transition = env.project.setState([roots[1]]);
    let settled = false;
    const rejection = transition.catch((error) => {
      settled = true;
      return error;
    });
    await started.promise;
    await Promise.resolve();
    await Promise.resolve();
    expect(settled).toBe(false);
    expect(editor.isDestroyed()).toBe(false);
    expect(other.isDestroyed()).toBe(false);
    finish.resolve();
    expect(await rejection).toBe(failure);
    expect(env.project.getPaths()).toEqual([roots[0]]);
    expect(editor.isDestroyed()).toBe(false);
    expect(other.isDestroyed()).toBe(false);
  });

  it("refuses new center opens until incoming restoration has finished", async () => {
    const incomingFile = path.join(roots[1], "incoming.txt");
    fs.writeFileSync(incomingFile, "incoming disk text");
    await env.project.setState([roots[1]]);
    await env.workspace.open(incomingFile);
    await env.project.setState([roots[0]]);
    editor = env.workspace.getActiveTextEditor();
    editor.setText("outgoing edit before incoming restore");
    const started = deferred(),
      finish = deferred();
    releases.push(finish.resolve);
    const restore = env.restoreStateIntoThisEnvironment.bind(env);
    let held = false;
    spyOn(env, "restoreStateIntoThisEnvironment").and.callFake(async (...args) => {
      if (!held && args[0].project.paths[0] === roots[1]) {
        held = true;
        started.resolve();
        await finish.promise;
      }
      return restore(...args);
    });
    transition = env.project.setState([roots[1]]);
    await started.promise;
    expect(env.workspace.getCenter().getPaneItems()).toEqual([]);
    expect(await env.workspace.open(file)).toBeUndefined();
    finish.resolve();
    await returnToAAndExpect("outgoing edit before incoming restore");
    expect(await env.workspace.open(null)).toBeDefined();
  });

  it("permits only saved host restoration through the project gate and still respects cleanup", async () => {
    const workspace = env.workspace;
    const state = workspace.serialize();
    state.paneContainers.center.windows = [
      {
        id: "saved-auxiliary-window",
        bounds: { x: 40, y: 40, width: 700, height: 500 },
        container: structuredClone(state.paneContainers.center.main),
      },
    ];
    const host = { id: "restored-host" };
    const nativeOpen = spyOn(workspace.editorWindowHost, "open").and.resolveTo(host);
    const warning = spyOn(env.notifications, "addWarning");
    const gate = workspace.beginProjectStateChange();
    try {
      await expectAsync(workspace.openEditorWindow({ show: false })).toBeRejected();
      expect(nativeOpen).not.toHaveBeenCalled();
      const restored = await workspace.prepareEditorWindowRestore(state, { locations: ["center"] });
      expect(restored.windows.map(({ window }) => window)).toEqual([host]);
      expect(nativeOpen).toHaveBeenCalledTimes(1);
      expect(warning).not.toHaveBeenCalled();
      const cleanup = workspace.beginWindowCleanup();
      try {
        const refused = await workspace.prepareEditorWindowRestore(state, {
          locations: ["center"],
        });
        expect(refused.windows).toEqual([]);
        expect(nativeOpen).toHaveBeenCalledTimes(1);
        expect(warning).toHaveBeenCalledTimes(1);
      } finally {
        cleanup.dispose();
      }
    } finally {
      gate.dispose();
    }
  });
});
