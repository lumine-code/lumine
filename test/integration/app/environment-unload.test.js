const { describe, it, beforeEach, afterEach } = require("node:test");
const assert = require("node:assert/strict");
const Environment = require("../../../src/app/renderer/environment");
const {
  calledWith,
  returns,
  resolvesWith,
  rejectsWith,
  matchesError,
} = require("../../helpers/environment");

describe("Environment unload", () => {
  let persistence;
  beforeEach(() => {
    persistence = lumine.enablePersistence;
    lumine.enablePersistence = true;
  });
  afterEach(() => {
    lumine.enablePersistence = persistence;
  });

  // Every orderly unload deactivates, reload included — that is what lets a
  // package tear down while the workspace it reaches for is still there. The
  // wait is bounded so that a package which never finishes cannot hold the
  // window open, which is what skipping deactivation used to buy.
  it("bounds package deactivation when preparing to unload", async (testContext) => {
    const lumineEnv = new Environment({
      applicationDelegate: global.lumine.applicationDelegate,
    });
    lumineEnv.initialize({
      window: {
        requestIdleCallback() {},
        addEventListener() {},
        removeEventListener() {},
      },
      document: document.implementation.createHTMLDocument(),
    });

    testContext.mock.method(lumineEnv, "saveState", () => {});
    testContext.mock.method(lumineEnv.applicationDelegate, "commitWindowUnload", async () => {});
    const beginGrammarUnload = testContext.mock.method(lumineEnv.grammars, "beginWindowUnload");
    let unloadingClassWasSetBeforeDeactivation = false;
    testContext.mock.method(lumineEnv.packages, "deactivatePackages", () => {
      assert.equal(beginGrammarUnload.mock.callCount(), 1);
      assert.equal(lumineEnv.unloading, true);
      unloadingClassWasSetBeforeDeactivation =
        lumineEnv.document.body.classList.contains("is-unloading");
      return Promise.resolve();
    });
    testContext.mock.method(lumineEnv.stateStore, "close", () => {});
    testContext.mock.method(lumineEnv.projectStateIndex, "close", () => {});
    testContext.mock.method(lumineEnv.workspace, "closeStateStore", () => {});

    const shouldUnload = await lumineEnv.prepareToUnloadEditorWindow({
      id: "close",
      reason: "close",
    });

    assert.equal(shouldUnload, true);
    assert.ok(calledWith(lumineEnv.saveState, { isUnloading: true }));
    assert.ok(lumineEnv.packages.deactivatePackages.mock.callCount() > 0);
    assert.equal(unloadingClassWasSetBeforeDeactivation, true);
    const [{ timeout }] = lumineEnv.packages.deactivatePackages.mock.calls[0].arguments;
    assert.equal(typeof timeout, "number");
    assert.ok(timeout > 0);
    assert.ok(lumineEnv.stateStore.close.mock.callCount() > 0);
    assert.ok(lumineEnv.projectStateIndex.close.mock.callCount() > 0);
    assert.ok(lumineEnv.workspace.closeStateStore.mock.callCount() > 0);

    lumineEnv.destroy();
  });

  it("conceals editor content before deactivation and through stylesheet teardown", async (testContext) => {
    const frame = document.createElement("iframe");
    attachToDOM(frame);
    const frameDocument = frame.contentDocument;
    const environment = new Environment({ applicationDelegate: lumine.applicationDelegate });
    environment.initialize({
      window: { requestIdleCallback() {}, addEventListener() {}, removeEventListener() {} },
      document: frameDocument,
    });
    const styles = frameDocument.createElement("style");
    styles.textContent =
      "body { opacity: 1 !important; transition: opacity 60s !important; }" +
      "lumine-text-editor { display: block; width: 200px; height: 100px; visibility: visible; }";
    frameDocument.head.appendChild(styles);
    const editor = frameDocument.createElement("lumine-text-editor");
    editor.textContent = "Text that must never fill the window during reload";
    frameDocument.body.appendChild(editor);
    const bodyStyle = () => frame.contentWindow.getComputedStyle(frameDocument.body);
    const expectConcealed = () => {
      assert.equal(bodyStyle().opacity, "0");
      assert.equal(bodyStyle().transitionDuration, "0s");
    };
    testContext.mock.method(environment, "saveState", async () => {});
    testContext.mock.method(environment.applicationDelegate, "commitWindowUnload", async () => {});
    testContext.mock.method(environment.packages, "deactivatePackages", async () => {
      expectConcealed();
      assert.equal(editor.getBoundingClientRect().width, 200);
      frameDocument.head.replaceChildren();
      await new Promise((resolve) => requestAnimationFrame(resolve));
      expectConcealed();
    });
    try {
      assert.equal(bodyStyle().opacity, "1");
      assert.equal(
        await environment.prepareToUnloadEditorWindow({ id: "reload", reason: "reload" }),
        true,
      );
      environment.destroy();
      expectConcealed();
    } finally {
      environment.destroy();
      frame.remove();
    }
  });

  for (const failFinalSave of [false, true]) {
    it(`captures Save and Save As changes before unload${failFinalSave ? " and keeps the window open if that capture fails" : ""}`, async (testContext) => {
      const environment = new Environment({ applicationDelegate: lumine.applicationDelegate });
      environment.initialize({
        window: { requestIdleCallback() {}, addEventListener() {}, removeEventListener() {} },
        document: document.implementation.createHTMLDocument(),
      });
      const snapshots = [];
      const operations = [];
      let documentPath = "before-save-as";
      testContext.mock.method(environment, "saveState", async () => {
        operations.push("save");
        snapshots.push(documentPath);
        if (failFinalSave && snapshots.length === 2) throw new Error("Final capture failed");
      });
      testContext.mock.method(environment.workspace, "confirmClose", async () => {
        operations.push("confirm");
        documentPath = "after-save-as";
        return true;
      });
      const commit = testContext.mock.method(
        environment.applicationDelegate,
        "commitWindowUnload",
        async () => operations.push("commit"),
      );
      const originalBeginGrammarUnload = environment.grammars.beginWindowUnload;
      const beginGrammarUnload = testContext.mock.method(
        environment.grammars,
        "beginWindowUnload",
        () => {
          assert.equal(environment.unloading, true);
          operations.push("grammar-unload");
          originalBeginGrammarUnload.call(environment.grammars);
        },
      );
      const deactivate = testContext.mock.method(environment.packages, "deactivatePackages", () => {
        operations.push("deactivate");
        return Promise.resolve();
      });
      testContext.mock.method(environment.notifications, "addError", () => {});
      testContext.mock.method(console, "error", () => {});
      try {
        assert.equal(
          await environment.prepareToUnloadEditorWindow({ id: "saved-close", reason: "close" }),
          !failFinalSave,
        );
        assert.deepEqual(snapshots, ["before-save-as", "after-save-as"]);
        assert.deepEqual(operations, [
          "save",
          "confirm",
          "save",
          ...(failFinalSave ? [] : ["commit", "grammar-unload", "deactivate"]),
        ]);
        assert.equal(commit.mock.callCount(), failFinalSave ? 0 : 1);
        if (!failFinalSave) assert.ok(calledWith(commit, "saved-close"));
        assert.equal(beginGrammarUnload.mock.callCount(), failFinalSave ? 0 : 1);
        assert.equal(deactivate.mock.callCount(), failFinalSave ? 0 : 1);
        assert.equal(environment.unloading, !failFinalSave);
        assert.equal(environment.document.body.style.opacity, failFinalSave ? "" : "0");
      } finally {
        environment.destroy();
      }
    });
  }

  for (const initialSaveFails of [false, true]) {
    it(`keeps grammar maintenance active when ${initialSaveFails ? "the initial save fails" : "closing is cancelled"}`, async (testContext) => {
      const environment = new Environment({ applicationDelegate: lumine.applicationDelegate });
      environment.initialize({
        window: { requestIdleCallback() {}, addEventListener() {}, removeEventListener() {} },
        document: document.implementation.createHTMLDocument(),
      });
      const save = testContext.mock.method(environment, "saveState", async () => {});
      const commit = testContext.mock.method(
        environment.applicationDelegate,
        "commitWindowUnload",
        async () => {},
      );
      if (initialSaveFails)
        save.mock.mockImplementation(rejectsWith(new Error("Initial capture failed")));
      testContext.mock.method(environment.workspace, "confirmClose", resolvesWith(false));
      const beginGrammarUnload = testContext.mock.method(environment.grammars, "beginWindowUnload");
      const deactivate = testContext.mock.method(
        environment.packages,
        "deactivatePackages",
        async () => {},
      );
      testContext.mock.method(environment.notifications, "addError", () => {});
      testContext.mock.method(console, "error", () => {});
      try {
        assert.equal(
          await environment.prepareToUnloadEditorWindow({ id: "refused-close", reason: "close" }),
          false,
        );
        assert.equal(commit.mock.callCount(), 0);
        assert.equal(beginGrammarUnload.mock.callCount(), 0);
        assert.equal(deactivate.mock.callCount(), 0);
        assert.equal(environment.unloading, false);
        assert.equal(environment.document.body.style.opacity, "");
        assert.equal(environment.workspace.windowLifecycleChanging, false);
      } finally {
        environment.destroy();
      }
    });
  }

  for (const fails of [false, true]) {
    it(`waits for package retirement before committing close${fails ? " and keeps the window open on failure" : ""}`, async (testContext) => {
      const environment = new Environment({ applicationDelegate: lumine.applicationDelegate });
      environment.initialize({
        window: { requestIdleCallback() {}, addEventListener() {}, removeEventListener() {} },
        document: document.implementation.createHTMLDocument(),
      });
      let enter, finish, refuse;
      const entered = new Promise((resolve) => (enter = resolve));
      const retirement = new Promise((resolve, reject) => {
        finish = resolve;
        refuse = reject;
      });
      const save = testContext.mock.method(environment, "saveState", async () => {});
      testContext.mock.method(environment.workspace, "confirmClose", resolvesWith(true));
      testContext.mock.method(
        environment.packages,
        "getActivePackages",
        returns([
          {
            mainModule: {
              prepareToUnloadWindow(signal) {
                enter(signal);
                return retirement;
              },
            },
          },
        ]),
      );
      testContext.mock.method(environment.packages, "deactivatePackages", async () => {});
      const commit = testContext.mock.method(
        environment.applicationDelegate,
        "commitWindowUnload",
        async () => {},
      );
      const report = testContext.mock.method(environment.notifications, "addError", () => {});
      const log = testContext.mock.method(console, "error", () => {});
      const closing = environment.prepareToUnloadEditorWindow({ id: "close", reason: "close" });
      try {
        const signal = await entered;
        assert.equal(save.mock.callCount(), 1);
        assert.equal(commit.mock.callCount(), 0);
        assert.equal(environment.unloading, false);
        if (fails) refuse(new Error("Compiler still writing"));
        else finish();

        assert.equal(await closing, !fails);
        assert.equal(signal.aborted, fails);
        assert.equal(commit.mock.callCount(), fails ? 0 : 1);
        assert.equal(save.mock.callCount(), fails ? 1 : 2);
        assert.equal(report.mock.callCount(), fails ? 1 : 0);
        assert.equal(log.mock.callCount(), fails ? 1 : 0);
        assert.equal(environment.workspace.windowLifecycleChanging, !fails);
      } finally {
        finish();
        await closing;
        environment.destroy();
      }
    });
  }

  it("waits for the saved session's main-process acknowledgement before teardown", async (testContext) => {
    const environment = new Environment({ applicationDelegate: lumine.applicationDelegate });
    environment.initialize({
      window: { requestIdleCallback() {}, addEventListener() {}, removeEventListener() {} },
      document: document.implementation.createHTMLDocument(),
    });
    const save = testContext.mock.method(environment, "saveState", async () => {
      assert.equal(environment.document.body.inert, false);
    });
    let acknowledge, entered;
    const committing = new Promise((resolve) => (entered = resolve));
    const acknowledged = new Promise((resolve) => (acknowledge = resolve));
    testContext.mock.method(environment.applicationDelegate, "commitWindowUnload", () => {
      entered();
      return acknowledged;
    });
    const deactivate = testContext.mock.method(
      environment.packages,
      "deactivatePackages",
      async () => {},
    );
    const preparation = environment.prepareToUnloadEditorWindow({ id: "saved", reason: "close" });
    try {
      await committing;
      assert.equal(save.mock.callCount(), 2);
      assert.equal(deactivate.mock.callCount(), 0);
      assert.equal(environment.unloading, true);
      assert.equal(environment.document.body.inert, true);
      assert.equal(environment.document.body.style.opacity, "");
      acknowledge();
      assert.equal(await preparation, true);
      assert.ok(deactivate.mock.callCount() > 0);
    } finally {
      acknowledge();
      await preparation;
      environment.destroy();
    }
  });

  it("keeps the saved document usable when the native unload commit is rejected", async (testContext) => {
    const environment = new Environment({ applicationDelegate: lumine.applicationDelegate });
    environment.initialize({
      window: { requestIdleCallback() {}, addEventListener() {}, removeEventListener() {} },
      document: document.implementation.createHTMLDocument(),
    });
    testContext.mock.method(environment, "saveState", async () => {});
    const failure = new Error("Native commit refused");
    const auxiliary = document.implementation.createHTMLDocument();
    const previouslyInert = document.implementation.createHTMLDocument();
    previouslyInert.body.inert = true;
    const { set: setInert } = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "inert");
    testContext.mock.setter(environment.document.body, "inert", function (inert) {
      if (inert) assert.equal(environment.window.isUnloading(), true);
      setInert.call(this, inert);
    });
    const windows = environment.workspace.getWindows();
    const presentations = testContext.mock.method(
      environment.workspace,
      "getWindows",
      returns([
        ...windows,
        { getDocument: () => auxiliary },
        { getDocument: () => previouslyInert },
      ]),
    );
    testContext.mock.method(environment.applicationDelegate, "commitWindowUnload", async () => {
      assert.equal(environment.document.body.inert, true);
      assert.equal(auxiliary.body.inert, true);
      throw failure;
    });
    const begin = testContext.mock.method(environment.grammars, "beginWindowUnload");
    const deactivate = testContext.mock.method(
      environment.packages,
      "deactivatePackages",
      async () => {},
    );
    try {
      await assert.rejects(
        environment.prepareToUnloadEditorWindow({ id: "close", reason: "close" }),
        matchesError(failure),
      );
      assert.equal(environment.unloading, false);
      assert.equal(environment.workspace.windowLifecycleChanging, false);
      assert.equal(environment.document.body.inert, false);
      assert.equal(auxiliary.body.inert, false);
      assert.equal(previouslyInert.body.inert, true);
      assert.equal(environment.document.body.style.opacity, "");
      assert.equal(begin.mock.callCount(), 0);
      assert.equal(deactivate.mock.callCount(), 0);
    } finally {
      presentations.mock.restore();
      environment.destroy();
    }
  });

  it("finishes an accepted unload after cleanup failures instead of restoring a concealed document", async (testContext) => {
    const environment = new Environment({ applicationDelegate: lumine.applicationDelegate });
    environment.initialize({
      window: { requestIdleCallback() {}, addEventListener() {}, removeEventListener() {} },
      document: document.implementation.createHTMLDocument(),
    });
    testContext.mock.method(environment, "saveState", async () => {});
    testContext.mock.method(environment.applicationDelegate, "commitWindowUnload", async () => {});
    testContext.mock.method(
      environment.packages,
      "deactivatePackages",
      rejectsWith(new Error("Package cleanup")),
    );
    const storage = testContext.mock.method(
      environment.packages.storage,
      "close",
      rejectsWith(new Error("Storage cleanup")),
    );
    const watchers = testContext.mock.method(
      environment.fileWatchClient,
      "close",
      rejectsWith(new Error("Watcher cleanup")),
    );
    const state = testContext.mock.method(environment.stateStore, "close", () => {
      throw new Error("State cleanup");
    });
    const index = testContext.mock.method(environment.projectStateIndex, "close", () => {});
    const workspace = testContext.mock.method(environment.workspace, "closeStateStore", () => {});
    const report = testContext.mock.method(console, "error", () => {});
    try {
      assert.equal(
        await environment.prepareToUnloadEditorWindow({ id: "saved", reason: "reload" }),
        true,
      );
      assert.ok(storage.mock.callCount() > 0);
      assert.ok(watchers.mock.callCount() > 0);
      assert.ok(state.mock.callCount() > 0);
      assert.ok(index.mock.callCount() > 0);
      assert.ok(workspace.mock.callCount() > 0);
      assert.equal(report.mock.callCount(), 4);
      assert.equal(environment.unloading, true);
      assert.equal(environment.document.body.style.opacity, "0");
    } finally {
      storage.mock.mockImplementation(async () => {});
      watchers.mock.mockImplementation(async () => {});
      state.mock.mockImplementation(() => {});
      environment.destroy();
    }
  });

  describe("::unloadEditorWindow()", () => {
    it("finishes native unload when the watcher or state store fails without an orderly close", async (t) => {
      const env = new Environment({
        applicationDelegate: lumine.applicationDelegate,
        enablePersistence: true,
      });
      const save = t.mock.fn();
      const reported = t.mock.method(console, "error", () => {});
      const watch = new Error("failed watcher close");
      const storage = new Error("failed store close");
      env.initialize({
        configDirPath: globalThis.createTempDirectory("native-unload-"),
        blobStore: { save },
        window,
        document: document.implementation.createHTMLDocument(),
      });
      const closeWatcher = t.mock.method(env.fileWatchClient, "close", async () => {
        throw watch;
      });
      const closeStore = t.mock.method(env.stateStore, "close", () => {
        throw storage;
      });
      const closeIndex = t.mock.method(env.projectStateIndex, "close");
      const closeWorkspace = t.mock.method(env.workspace, "closeStateStore");
      try {
        assert.throws(
          () => env.unloadEditorWindow(),
          (error) => error === storage,
        );
        await Promise.resolve();
        assert.equal(env.unloading, true);
        assert.equal(closeIndex.mock.callCount(), 1);
        assert.equal(closeWorkspace.mock.callCount(), 1);
        assert.equal(save.mock.callCount(), 1);
        assert.ok(reported.mock.calls.some((call) => call.arguments[1] === watch));
      } finally {
        closeWatcher.mock.restore();
        closeStore.mock.restore();
        env.destroy();
      }
    });

    it("saves the BlobStore so it can be loaded after reload", (testContext) => {
      const configDirPath = globalThis.createTempDirectory("lumine-spec-environment");
      const fakeBlobStore = { save: testContext.mock.fn() };
      const lumineEnvironment = new Environment({
        applicationDelegate: lumine.applicationDelegate,
        enablePersistence: true,
      });
      lumineEnvironment.initialize({
        configDirPath,
        blobStore: fakeBlobStore,
        window,
        document: document.implementation.createHTMLDocument(),
      });
      // Observe the real closes so the temporary session database is released.
      testContext.mock.method(lumineEnvironment.stateStore, "close");
      testContext.mock.method(lumineEnvironment.projectStateIndex, "close");
      testContext.mock.method(lumineEnvironment.workspace, "closeStateStore");

      lumineEnvironment.unloadEditorWindow();

      assert.equal(lumineEnvironment.document.body.style.opacity, "0");
      assert.ok(fakeBlobStore.save.mock.callCount() > 0);
      assert.ok(lumineEnvironment.stateStore.close.mock.callCount() > 0);
      assert.ok(lumineEnvironment.projectStateIndex.close.mock.callCount() > 0);
      assert.ok(lumineEnvironment.workspace.closeStateStore.mock.callCount() > 0);

      lumineEnvironment.destroy();
    });
  });
});
