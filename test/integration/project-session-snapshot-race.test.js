const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const Environment = require("../../src/environment");
const { PieceTree } = require("../../src/text-model");
const { conditionPromise } = require("../../spec/helpers/async-spec-helpers");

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

  beforeEach(async (t) => {
    directory = fs.mkdtempSync(path.join(lumine.getConfigDirPath(), "window-close-checkpoint-"));
    projectPath = path.join(directory, "project");
    fs.mkdirSync(projectPath);
    file = path.join(projectPath, "document.txt");
    fs.writeFileSync(file, "original disk text");
    env = createEnvironment();
    await env.packages.storage.ready;
    assert.equal(await env.stateStore.connect(), true);
    env.project.setPaths([projectPath]);
    editor = await env.workspace.open(file);
    editor.setText("first unsaved text");
    t.mock.method(env.workspace, "confirmClose", async () => true);
    commit = t.mock.method(env.applicationDelegate, "commitWindowUnload", async () => undefined);
  });

  afterEach(async () => {
    env.destroy();
    await lumine.fileWatchClient.settlePendingTeardown();
  });

  async function expectRecoveredText(text, restoredPath = file) {
    const restored = createEnvironment(env.windowStateId);
    try {
      assert.equal(await restored.stateStore.connect(), true);
      await restored.deserialize(await restored.loadState([projectPath]));
      assert.equal(restored.workspace.getActiveTextEditor().getPath(), restoredPath);
      assert.equal(restored.workspace.getActiveTextEditor().getText(), text);
      assert.equal(fs.readFileSync(restoredPath, "utf8"), "original disk text");
    } finally {
      restored.destroy();
    }
  }

  it("checkpoints a delayed programmatic edit once for the shared buffer without another input event", async (t) => {
    const idle = [];
    env.domWindow.requestIdleCallback = (callback) => idle.push(callback);
    env.saveStateDebounceInterval = 5;
    const save = t.mock.method(env, "saveState");
    const pane = env.workspace.paneForItem(editor);
    pane.splitRight({ items: [editor.copy()] });
    const content = "edited by a deferred command";
    editor.setText(content);
    await conditionPromise(() => idle.length > 0, "a checkpoint for the changed buffer");
    const checkpoint = idle.shift();
    checkpoint();
    assert.deepEqual(
      save.mock.calls.map((call) => call.arguments),
      [[{ isUnloading: false }]],
    );
    await save.mock.calls[0].result;
    assert.equal(idle.length, 0);
    await expectRecoveredText(content);
  });

  it("does not commit an older close after the environment resets during confirmation", async (t) => {
    const started = deferred(),
      release = deferred();
    env.workspace.confirmClose.mock.mockImplementation(() => {
      started.resolve();
      return release.promise;
    });
    const saving = t.mock.method(env, "saveState");
    const closing = env.prepareToUnloadEditorWindow({ id: "old-session" });
    try {
      await started.promise;
      await env.reset();
    } finally {
      release.resolve(true);
    }
    assert.equal(await closing, false);
    assert.equal(commit.mock.callCount(), 0);
    assert.equal(saving.mock.callCount(), 1);
    assert.equal(env.unloading, false);
  });

  it("finishes an active save before the final checkpoint and native close", async (t) => {
    const release = deferred();
    const buffer = editor.getBuffer();
    buffer.onWillSave(() => release.promise);
    const saving = editor.save();
    const idle = t.mock.method(env.project.writes, "whenIdle");
    const closing = env.prepareToUnloadEditorWindow({ id: "draining" });
    try {
      await conditionPromise(() => idle.mock.callCount() > 0, "the pending document write");
      assert.equal(commit.mock.callCount(), 0);
      assert.equal(fs.readFileSync(file, "utf8"), "original disk text");
    } finally {
      release.resolve();
    }
    await saving;
    assert.equal(await closing, true);
    assert.deepEqual(
      commit.mock.calls.map((call) => call.arguments),
      [["draining"]],
    );
    assert.equal(fs.readFileSync(file, "utf8"), "first unsaved text");
    assert.equal(env.project.writes.pending, false);
  });

  it("keeps the original project alive if a pending save hook requests a project switch", async () => {
    const directoryB = path.join(directory, "during-write");
    fs.mkdirSync(directoryB);
    editor.getBuffer().onWillSave(async () => {
      await assert.rejects(env.project.setState([directoryB]), {
        message: /writes are in progress/,
      });
      assert.deepEqual(env.project.getPaths(), [projectPath]);
      assert.equal(editor.isDestroyed(), false);
    });
    await editor.save();
    assert.equal(env.project.writes.pending, false);
    assert.equal(fs.readFileSync(file, "utf8"), "first unsaved text");
  });

  it("captures the renamed document after a prepared move reaches workspace completion", async (t) => {
    const renamed = path.join(projectPath, "renamed.txt");
    const documents = env.workspace.beginFileMove([{ oldPath: file, newPath: renamed }]);
    await documents.ready;
    fs.renameSync(file, renamed);

    const serialize = t.mock.method(env, "serialize");
    const capturing = env.captureState({ isUnloading: true });
    try {
      await new Promise((resolve) => setImmediate(resolve));
      assert.equal(serialize.mock.callCount(), 0);
    } finally {
      await documents.complete([{ oldPath: file, newPath: renamed }]);
    }

    const state = await capturing;
    const restored = createEnvironment(env.windowStateId);
    try {
      await restored.deserialize(state);
      const restoredEditor = restored.workspace.getActiveTextEditor();
      assert.equal(restoredEditor.getPath(), renamed);
      assert.equal(restoredEditor.getText(), "first unsaved text");
      restoredEditor.undo();
      assert.equal(restoredEditor.getText(), "original disk text");
    } finally {
      restored.destroy();
    }
  });

  it("retries the final checkpoint when a rename starts during SQLite preparation", async (t) => {
    const renamed = path.join(projectPath, "renamed.txt");
    const moved = [{ oldPath: file, newPath: renamed }];
    const entered = deferred();
    const released = deferred();
    const snapshots = env.stateStore.sql.textSnapshots;
    const prepare = snapshots.prepare.bind(snapshots);
    let attempts = 0;
    let transaction;
    t.mock.method(snapshots, "prepare", async (value) => {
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
      assert.equal(commit.mock.callCount(), 0);
    } finally {
      released.resolve();
      await transaction?.complete(moved);
      assert.equal(await closing, true);
    }

    assert.equal(attempts, 3);
    assert.deepEqual(
      commit.mock.calls.map((call) => call.arguments),
      [["rename"]],
    );
    await expectRecoveredText("first unsaved text", renamed);
  });

  it("recovers an unsaved edit made while preparing the last SQLite snapshot", async (t) => {
    const entered = deferred();
    const released = deferred();
    const snapshots = env.stateStore.sql.textSnapshots;
    const prepare = snapshots.prepare.bind(snapshots);
    const text = "new edit during final snapshot preparation";
    let attempts = 0;
    t.mock.method(snapshots, "prepare", async (value) => {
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
      assert.equal(commit.mock.callCount(), 0);
      assert.equal(env.unloading, false);
      editor.setText(text);
    } finally {
      released.resolve();
      assert.equal(await closing, true);
    }

    assert.equal(attempts, 3);
    assert.deepEqual(
      commit.mock.calls.map((call) => call.arguments),
      [["recovery-test"]],
    );
    await expectRecoveredText(text);
  });

  it("keeps the editor open when the final snapshot keeps changing and permits a later close", async (t) => {
    const snapshots = env.stateStore.sql.textSnapshots;
    const prepare = snapshots.prepare.bind(snapshots);
    const report = t.mock.method(env.notifications, "addError", () => {});
    t.mock.method(console, "error", () => {});
    let attempts = 0;
    let changing = true;
    t.mock.method(snapshots, "prepare", async (value) => {
      const prepared = await prepare(value);
      if (++attempts > 1 && changing) editor.setText(`unsaved edit ${attempts}`);
      return prepared;
    });

    assert.equal(await env.prepareToUnloadEditorWindow({ id: "unstable", reason: "close" }), false);
    assert.equal(attempts, 4);
    assert.equal(commit.mock.callCount(), 0);
    assert.equal(env.unloading, false);
    assert.equal(env.workspace.windowLifecycleChanging, false);
    assert.equal(editor.isDestroyed(), false);
    assert.equal(editor.getText(), "unsaved edit 4");
    assert.equal(report.mock.callCount(), 1);
    await expectRecoveredText("first unsaved text");

    changing = false;
    assert.equal(await env.prepareToUnloadEditorWindow({ id: "retry", reason: "close" }), true);
    assert.deepEqual(
      commit.mock.calls.map((call) => call.arguments),
      [["retry"]],
    );
    await expectRecoveredText("unsaved edit 4");
  });

  it("accepts unchanged portable package text in the final checkpoint", async (t) => {
    const text = "unchanged portable package text";
    const packageState = { source: new PieceTree(text).serializeSnapshot(false) };
    const serialize = t.mock.method(
      env.packages,
      "serializeSessionState",
      (
        (result) => () =>
          result
      )({
        "portable-test": packageState,
      }),
    );

    assert.equal(await env.prepareToUnloadEditorWindow({ id: "portable", reason: "reload" }), true);
    assert.equal(serialize.mock.callCount(), 3);
    assert.deepEqual(
      commit.mock.calls.map((call) => call.arguments),
      [["portable"]],
    );

    const restored = createEnvironment(env.windowStateId);
    try {
      assert.equal(await restored.stateStore.connect(), true);
      const state = await restored.loadState([projectPath]);
      assert.equal(state.documentStates["portable-test"].source.toString(), text);
    } finally {
      restored.destroy();
    }
  });
});

describe("Actual outgoing project snapshot ordering", () => {
  let env, directory, roots, file, editor, releases, transition;

  beforeEach(async () => {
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
    assert.equal(await env.stateStore.connect(), true);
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
    assert.equal(await transition, true);
    assert.equal(editor.isDestroyed(), true);
    assert.equal(await env.project.setState([roots[0]]), true);
    const restored = env.workspace.getActiveTextEditor();
    assert.equal(restored.getPath(), file);
    assert.equal(restored.getText(), text);
    assert.equal(fs.readFileSync(file, "utf8"), "original disk text");
  }

  it("retains an edit made while the target project snapshot is being read", async (t) => {
    const started = deferred(),
      finish = deferred();
    releases.push(finish.resolve);
    const load = env.loadProjectState.bind(env);
    let held = false;
    t.mock.method(env, "loadProjectState", async (paths) => {
      if (!held && paths[0] === roots[1]) {
        held = true;
        started.resolve();
        await finish.promise;
      }
      return load(paths);
    });
    const will = t.mock.fn();
    const observation = env.project.onWillChangeState(will);
    transition = env.project.setState([roots[1]]);
    await started.promise;
    assert.equal(will.mock.callCount(), 0);
    const text = "late unsaved edit during target read";
    editor.setText(text);
    assert.equal(editor.getText(), text);
    finish.resolve();
    try {
      await returnToAAndExpect(text);
    } finally {
      observation.dispose();
    }
  });

  it("retains an edit made after the outgoing capture while its final durable write is pending", async (t) => {
    const started = deferred(),
      finish = deferred();
    releases.push(finish.resolve);
    const persist = env.persistState.bind(env);
    let held = false;
    t.mock.method(env, "persistState", async (options, snapshot, assertCurrent) => {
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
    assert.equal(editor.getText(), text);
    finish.resolve();
    await returnToAAndExpect(text);
  });

  it("already retains an edit made after close confirmation but before the final capture", async (t) => {
    const started = deferred(),
      finish = deferred();
    releases.push(finish.resolve);
    const confirm = env.workspace.confirmClose.bind(env.workspace);
    t.mock.method(env.workspace, "confirmClose", async (...args) => {
      const allowed = await confirm(...args);
      started.resolve();
      await finish.promise;
      return allowed;
    });
    transition = env.project.setState([roots[1]]);
    await started.promise;
    const text = "late unsaved edit before final capture";
    editor.setText(text);
    assert.equal(editor.getText(), text);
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
    assert.equal(editor.isDestroyed(), false);
    assert.equal(other.isDestroyed(), false);
    editor.setText("first edit during close listener");
    other.setText("second edit during close listener");
    finish.resolve();
    await transition;
    listener.dispose();
    assert.equal(await env.project.setState([roots[0]]), true);
    const restored = env.workspace.getTextEditors();
    assert.equal(
      restored.find((item) => item.getPath() === file).getText(),
      "first edit during close listener",
    );
    assert.equal(
      restored.find((item) => item.getPath() === otherFile).getText(),
      "second edit during close listener",
    );
  });

  it("refreshes an edit during the durable write immediately before teardown", async (t) => {
    const persist = env.persistState.bind(env);
    let writes = 0;
    t.mock.method(env, "persistState", async (options, snapshot, assertCurrent) => {
      await persist(options, snapshot, assertCurrent);
      if (snapshot?.project?.paths?.[0] === roots[0]) {
        assert.equal(editor.isDestroyed(), false);
        if (++writes === 1) editor.setText("latest edit before teardown");
      }
    });
    transition = env.project.setState([roots[1]]);
    await returnToAAndExpect("latest edit before teardown");
    assert.equal(writes, 2);
  });

  it("preserves the live outgoing session when its final write fails", async (t) => {
    const persist = env.persistState.bind(env);
    const failure = new Error("Final state write failed");
    t.mock.method(env, "persistState", async (options, snapshot, assertCurrent) => {
      if (snapshot) {
        editor.setText("edit before a failed final write");
        throw failure;
      }
      return persist(options, snapshot, assertCurrent);
    });
    transition = env.project.setState([roots[1]]);
    await assert.rejects(transition, (thrown) => thrown === failure);
    assert.deepEqual(env.project.getPaths(), [roots[0]]);
    assert.equal(editor.isDestroyed(), false);
    assert.equal(editor.getText(), "edit before a failed final write");
  });

  it("keeps the original editor and its undo history if the refreshed write fails", async (t) => {
    const persist = env.persistState.bind(env);
    const failure = new Error("Refreshed state write failed");
    let writes = 0;
    t.mock.method(env, "persistState", async (options, snapshot, assertCurrent) => {
      if (snapshot) {
        if (++writes === 2) {
          assert.equal(editor.isDestroyed(), false);
          throw failure;
        }
        await persist(options, snapshot, assertCurrent);
        editor.setText("latest unsaved text");
        return;
      }
      return persist(options, snapshot, assertCurrent);
    });
    transition = env.project.setState([roots[1]]);
    await assert.rejects(transition, (thrown) => thrown === failure);
    assert.deepEqual(env.project.getPaths(), [roots[0]]);
    assert.equal(env.workspace.getActiveTextEditor(), editor);
    assert.equal(editor.isDestroyed(), false);
    assert.equal(editor.getPath(), file);
    assert.equal(editor.getText(), "latest unsaved text");
    editor.undo();
    assert.equal(editor.getText(), "original disk text");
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

  it("allows a retained dock buffer to keep changing during the outgoing writes", async (t) => {
    const { retainedFile, retained, dockItem } = await openDockDocument();
    const persist = env.persistState.bind(env);
    let writes = 0;
    t.mock.method(env, "persistState", async (options, snapshot, assertCurrent) => {
      await persist(options, snapshot, assertCurrent);
      if (snapshot) retained.setText(`retained revision ${++writes}`);
    });
    transition = env.project.setState([roots[1]]);
    assert.equal(await transition, true);
    assert.equal(retained.isDestroyed(), false);
    assert.equal(retained.getText(), "retained revision 2");
    assert.equal(env.workspace.paneForItem(dockItem).getContainer().getLocation(), "right");
    const saved = await env.loadState([roots[0]]);
    const draft = saved.project.buffers.find((buffer) => buffer.filePath === retainedFile);
    assert.equal(draft.textSnapshot.toString(), "retained revision 1");
  });

  it("still checkpoints center edits when a retained dock changes on every write", async (t) => {
    const { retained } = await openDockDocument();
    const persist = env.persistState.bind(env);
    let writes = 0;
    t.mock.method(env, "persistState", async (options, snapshot, assertCurrent) => {
      await persist(options, snapshot, assertCurrent);
      if (snapshot?.project.paths[0] !== roots[0]) return;
      retained.setText(`dock edit ${++writes}`);
      if (writes === 2) editor.setText("center edit during refresh");
    });
    transition = env.project.setState([roots[1]]);
    await returnToAAndExpect("center edit during refresh");
    assert.equal(writes, 3);
    assert.equal(retained.isDestroyed(), false);
    assert.equal(retained.getText(), "dock edit 3");
  });

  it("refuses unrelated opens during the refreshed write and releases the gate afterwards", async (t) => {
    const persist = env.persistState.bind(env);
    let writes = 0;
    t.mock.method(env, "persistState", async (options, snapshot, assertCurrent) => {
      if (snapshot && ++writes === 2) {
        assert.equal(editor.isDestroyed(), false);
        assert.equal(await env.workspace.open(null), undefined);
        assert.deepEqual(env.workspace.getCenter().getPaneItems(), [editor]);
      }
      await persist(options, snapshot, assertCurrent);
      if (snapshot && writes === 1) editor.setText("late edit requiring refresh");
    });
    transition = env.project.setState([roots[1]]);
    assert.equal(await transition, true);
    assert.equal(writes, 2);
    assert.equal(editor.isDestroyed(), true);
    assert.notEqual(await env.workspace.open(null), undefined);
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
    assert.equal(settled, false);
    assert.equal(editor.isDestroyed(), false);
    assert.equal(other.isDestroyed(), false);
    finish.resolve();
    assert.equal(await rejection, failure);
    assert.deepEqual(env.project.getPaths(), [roots[0]]);
    assert.equal(editor.isDestroyed(), false);
    assert.equal(other.isDestroyed(), false);
  });

  it("refuses new center opens until incoming restoration has finished", async (t) => {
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
    t.mock.method(env, "restoreStateIntoThisEnvironment", async (...args) => {
      if (!held && args[0].project.paths[0] === roots[1]) {
        held = true;
        started.resolve();
        await finish.promise;
      }
      return restore(...args);
    });
    transition = env.project.setState([roots[1]]);
    await started.promise;
    assert.deepEqual(env.workspace.getCenter().getPaneItems(), []);
    assert.equal(await env.workspace.open(file), undefined);
    finish.resolve();
    await returnToAAndExpect("outgoing edit before incoming restore");
    assert.notEqual(await env.workspace.open(null), undefined);
  });

  it("permits only saved host restoration through the project gate and still respects cleanup", async (t) => {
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
    const nativeOpen = t.mock.method(workspace.editorWindowHost, "open", async () => host);
    const warning = t.mock.method(env.notifications, "addWarning", () => {});
    const gate = workspace.beginProjectStateChange();
    try {
      await assert.rejects(workspace.openEditorWindow({ show: false }));
      assert.equal(nativeOpen.mock.callCount(), 0);
      const restored = await workspace.prepareEditorWindowRestore(state, { locations: ["center"] });
      assert.deepEqual(
        restored.windows.map(({ window }) => window),
        [host],
      );
      assert.equal(nativeOpen.mock.callCount(), 1);
      assert.equal(warning.mock.callCount(), 0);
      const cleanup = workspace.beginWindowCleanup();
      try {
        const refused = await workspace.prepareEditorWindowRestore(state, {
          locations: ["center"],
        });
        assert.deepEqual(refused.windows, []);
        assert.equal(nativeOpen.mock.callCount(), 1);
        assert.equal(warning.mock.callCount(), 1);
      } finally {
        cleanup.dispose();
      }
    } finally {
      gate.dispose();
    }
  });
});
