const { describe, it, beforeEach, afterEach, mock } = require("node:test");
const assert = require("node:assert/strict");
const { isDeepStrictEqual } = require("node:util");
const { conditionPromise } = require("../../spec/helpers/async-spec-helpers");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const temp = require("@lumine-code/fs-temp").track();
const Environment = require("../../src/environment");
const Clipboard = require("../../src/clipboard");
const { Disposable, Emitter } = require("@lumine-code/event-kit");
const { combineLifecycleErrors } = require("../../src/package-lifecycle-errors");
const { timeoutPromise: wait } = require("../../spec/helpers/async-spec-helpers");
const { getProjectStateKey, getWindowProjectStateKey } = require("../../src/project-state-keys");

function calledWith(fn, ...args) {
  return fn.mock.calls.some((call) => isDeepStrictEqual(call.arguments, args));
}

// Capture the return value now, so repeated calls see the same object.
const returns = (value) => () => value;
const resolvesWith = (value) => () => Promise.resolve(value);
const rejectsWith = (reason) => () => Promise.reject(reason);
const matchesError = (expected) => (error) => isDeepStrictEqual(error, expected);

describe("Environment", () => {
  it("is exposed only through the Lumine renderer global", () => {
    assert.equal(global.lumine, lumine);
    assert.equal(lumine.constructor.name, "Environment");
    assert.equal(global.atom, undefined);
    assert.equal(lumine.FileState, undefined);
  });

  describe("native application menu tooltip suppression", () => {
    let suspension;
    const emitVisibility = (visible, windowId) =>
      lumine.applicationDelegate
        .ipcMessageEmitter()
        .emit("did-change-application-menu-visibility", { visible, windowId });

    beforeEach((testContext) => {
      emitVisibility(false);
      suspension = { dispose: testContext.mock.fn() };
      testContext.mock.method(lumine.tooltips, "suspend", returns(suspension));
    });

    afterEach(() => emitVisibility(false));

    it("suspends the focused presentation once and releases that same suspension", (testContext) => {
      const focusedDocument = document.implementation.createHTMLDocument();
      testContext.mock.method(
        lumine.workspace,
        "getFocusedWindow",
        returns({
          getDocument: () => focusedDocument,
        }),
      );
      emitVisibility(true);
      emitVisibility(true);
      assert.deepEqual(
        lumine.tooltips.suspend.mock.calls.map((call) => call.arguments),
        [[focusedDocument]],
      );

      lumine.workspace.getFocusedWindow.mock.mockImplementation(() => null);
      emitVisibility(false);
      emitVisibility(false);
      assert.equal(suspension.dispose.mock.callCount(), 1);
    });

    it("uses the main document when the native menu has taken document focus", (testContext) => {
      testContext.mock.method(lumine.workspace, "getFocusedWindow", () => null);
      emitVisibility(true);
      assert.deepEqual(
        lumine.tooltips.suspend.mock.calls.map((call) => call.arguments),
        [[lumine.document]],
      );
    });

    it("uses the addressed auxiliary document even when no document has focus", (testContext) => {
      const focusedDocument = document.implementation.createHTMLDocument();
      testContext.mock.method(lumine.workspace, "getFocusedWindow", () => null);
      const presentations = testContext.mock.method(
        lumine.workspace,
        "getWindows",
        returns([{ getId: () => -23, getDocument: () => focusedDocument }]),
      );
      try {
        emitVisibility(true, -23);
        assert.deepEqual(
          lumine.tooltips.suspend.mock.calls.map((call) => call.arguments),
          [[focusedDocument]],
        );
      } finally {
        presentations.mock.restore();
      }
    });
  });

  describe("native application menu command targets", () => {
    let original, other, registration, dispatched;
    const visibility = (visible) =>
      lumine.applicationDelegate
        .ipcMessageEmitter()
        .emit("did-change-application-menu-visibility", {
          visible,
          windowId: lumine.workspace.getMainWindow().getId(),
        });

    beforeEach((testContext) => {
      original = document.createElement("button");
      original.className = "native-menu-command-target";
      other = document.createElement("button");
      document.body.append(original, other);
      dispatched = testContext.mock.fn();
      registration = lumine.commands.add(
        ".native-menu-command-target",
        "native-menu-spec:run",
        dispatched,
      );
      original.focus();
    });

    afterEach(() => {
      visibility(false);
      registration.dispose();
      lumine.dispatchApplicationMenuCommand("native-menu-spec:run", null, {
        applicationMenu: true,
      });
      original.remove();
      other.remove();
    });

    it("dispatches at the opening target after menu focus changes and close notification", () => {
      visibility(true);
      other.focus();
      visibility(false);
      const detail = { source: "native-menu" };
      lumine.dispatchApplicationMenuCommand("native-menu-spec:run", detail, {
        applicationMenu: true,
        scope: ".native-menu-command-target",
      });
      assert.equal(dispatched.mock.callCount(), 1);
      const [event] = dispatched.mock.calls.at(-1).arguments;
      assert.equal(event.target, original);
      assert.equal(event.detail, detail);
    });

    it("revalidates scope and registration on that same target before dispatch", () => {
      visibility(true);
      original.className = "changed-context";
      other.focus();
      lumine.dispatchApplicationMenuCommand("native-menu-spec:run", null, {
        applicationMenu: true,
        scope: ".native-menu-command-target",
      });
      assert.ok(!(dispatched.mock.callCount() > 0));

      original.className = "native-menu-command-target";
      original.focus();
      visibility(false);
      visibility(true);
      registration.dispose();
      lumine.dispatchApplicationMenuCommand("native-menu-spec:run", null, {
        applicationMenu: true,
      });
      assert.ok(!(dispatched.mock.callCount() > 0));
    });

    it("keeps the addressed document even if another presentation becomes focused", (testContext) => {
      visibility(true);
      const otherDocument = document.implementation.createHTMLDocument();
      testContext.mock.method(
        lumine.workspace,
        "getFocusedWindow",
        returns({
          getDocument: () => otherDocument,
        }),
      );
      lumine.dispatchApplicationMenuCommand("native-menu-spec:run", null, {
        applicationMenu: true,
      });
      assert.equal(dispatched.mock.callCount(), 1);
      assert.equal(dispatched.mock.calls.at(-1).arguments[0].target, original);
    });
  });

  describe("namespaced process APIs", () => {
    it("does not expose the removed top-level API", () => {
      for (const method of [
        "onWillDestroy",
        "onDidBeep",
        "onWillThrowError",
        "onDidThrowError",
        "whenShellEnvironmentLoaded",
        "whenWindowLoaded",
        "inDevMode",
        "inSafeMode",
        "inSpecMode",
        "isFirstLoad",
        "getAppName",
        "getVersion",
        "versionSatisfies",
        "getReleaseChannel",
        "isReleasedVersion",
        "getWindowLoadTime",
        "getStartupMarkers",
        "getLoadSettings",
        "open",
        "trashItem",
        "showItemInFolder",
        "openPath",
        "openExternal",
        "beep",
        "confirm",
        "pickFolder",
        "showOpenDialog",
        "showSaveDialog",
        "downloadURL",
        "getPrimaryDisplayWorkAreaSize",
        "getCurrentWindow",
        "close",
        "getSize",
        "setSize",
        "getPosition",
        "setPosition",
        "center",
        "focus",
        "show",
        "hide",
        "reload",
        "minimize",
        "maximize",
        "unmaximize",
        "isMaximized",
        "isFullScreen",
        "isVisible",
        "setFullScreen",
        "toggleFullScreen",
        "openDevTools",
        "closeDevTools",
        "toggleDevTools",
        "executeJavaScriptInDevTools",
        "restartApplication",
      ]) {
        assert.equal(lumine[method], undefined);
      }
    });

    it("exposes cached application and window metadata through typed services", () => {
      const loadSettings = lumine.applicationDelegate.getWindowLoadSettings();
      assert.equal(lumine.application.getName(), loadSettings.appName);
      assert.equal(lumine.application.getVersion(), loadSettings.appVersion);
      assert.equal(lumine.application.getResourcePath(), loadSettings.resourcePath);
      assert.equal(lumine.window.isDevMode(), Boolean(loadSettings.devMode));
      assert.equal(lumine.window.isSafeMode(), Boolean(loadSettings.safeMode));
      assert.equal(lumine.window.isSpecMode(), Boolean(loadSettings.isSpec));
      assert.deepEqual(lumine.window.getInitialPaths(), loadSettings.initialPaths || []);
    });

    it("owns beep events on the notification service", (testContext) => {
      const callback = testContext.mock.fn();
      const subscription = lumine.notifications.onDidBeep(callback);
      lumine.notifications.beep();
      assert.ok(callback.mock.callCount() > 0);
      subscription.dispose();
    });

    it("validates external URLs before renderer IPC", async (testContext) => {
      testContext.mock.method(lumine.applicationDelegate, "openExternalDirect", async () => {});

      await lumine.shell.openExternal("https://example.com");
      await lumine.shell.openExternal("mailto:issues@example.com");
      assert.deepEqual(
        lumine.applicationDelegate.openExternalDirect.mock.calls.map((call) => call.arguments),
        [["https://example.com/"], ["mailto:issues@example.com"]],
      );

      let error;
      try {
        await lumine.shell.openExternal("error: Please specify a URL");
      } catch (caught) {
        error = caught;
      }
      assert.equal(error instanceof TypeError, true);
      assert.equal(error.code, "ERR_UNSUPPORTED_EXTERNAL_PROTOCOL");
      assert.equal(lumine.applicationDelegate.openExternalDirect.mock.callCount(), 2);
    });
  });

  describe("window sizing methods", () => {
    describe("::getPosition and ::setPosition", () => {
      let originalPosition = null;
      beforeEach(async () => (originalPosition = await lumine.window.getPosition()));

      afterEach(() => lumine.window.setPosition(originalPosition.x, originalPosition.y));

      it("sets the position of the window, and can retrieve the position just set", async () => {
        await lumine.window.setPosition(22, 45);
        assert.deepEqual(await lumine.window.getPosition(), { x: 22, y: 45 });
      });
    });

    describe("::getSize and ::setSize", () => {
      let originalSize = null;
      beforeEach(async () => (originalSize = await lumine.window.getSize()));

      afterEach(async () => {
        await lumine.window.setSize(originalSize.width, originalSize.height);
      });

      it("sets the size of the window, and can retrieve the size just set", async () => {
        const newWidth = originalSize.width - 12;
        const newHeight = originalSize.height - 23;
        await lumine.window.setSize(newWidth, newHeight);
        assert.deepEqual(await lumine.window.getSize(), { width: newWidth, height: newHeight });
      });
    });
  });

  describe(".isReleasedVersion()", () => {
    it("returns false if the version is a SHA and true otherwise", (testContext) => {
      let version = "0.1.0";
      testContext.mock.method(lumine.application, "getVersion", () => version);
      assert.equal(lumine.application.isReleasedVersion(), true);
      version = "36b5518";
      assert.equal(lumine.application.isReleasedVersion(), false);
    });

    it("counts every channel that went through the release pipeline", (testContext) => {
      let version = "1.1.0";
      testContext.mock.method(lumine.application, "getVersion", () => version);
      for (version of ["1.1.0", "1.1.0-beta.1", "1.1.0-rc.1", "1.1.0-nightly1"]) {
        assert.equal(lumine.application.isReleasedVersion(), true);
      }
      version = "1.1.0-dev";
      assert.equal(lumine.application.isReleasedVersion(), false);
    });
  });

  describe(".versionSatisfies()", () => {
    it("returns appropriately for provided range", (testContext) => {
      let testLumineVersion = "0.1.0";
      testContext.mock.method(lumine.application, "getVersion", () => testLumineVersion);
      assert.equal(lumine.application.versionSatisfies(">0.2.0"), false);
      assert.equal(lumine.application.versionSatisfies(">=0.x.x <=2.x.x"), true);
      assert.equal(lumine.application.versionSatisfies("^0.1.x"), true);
    });

    // Every package declares an `engines.lumine` range, so a prerelease build
    // rejecting its own version line would report the whole fleet incompatible.
    it("measures a prerelease build against the release it precedes", (testContext) => {
      testContext.mock.method(lumine.application, "getVersion", () => "1.1.0-rc.1");
      assert.equal(lumine.application.versionSatisfies("^1.0.0"), true);
      assert.equal(lumine.application.versionSatisfies("^1.1.0"), true);
      assert.equal(lumine.application.versionSatisfies("^1.2.0"), false);
    });
  });

  describe("loading default config", () => {
    it("loads the default core config schema", () => {
      assert.equal(lumine.config.get("core.excludeVcsIgnoredPaths"), true);
      assert.equal(lumine.config.get("core.followSymlinks"), true);
      assert.equal(lumine.config.get("core.titleBar"), undefined);
      assert.equal(lumine.config.get("editor.showInvisibles"), false);
    });
  });

  describe("the repository platform", () => {
    it("installs Git as the default operation provider", () => {
      assert.deepEqual(lumine.repositories.getWorkspaceOperationCapabilities(), [
        "initialize",
        "clone",
      ]);
    });
  });

  describe("the icon registry", () => {
    it("resolves every vocabulary from the built-in providers", () => {
      assert.deepEqual(lumine.icons.iconFor({ path: "/a/b.png" }).classes, ["icon-file-media"]);
      assert.deepEqual(lumine.icons.iconFor({ name: "gear" }).classes, ["icon-gear"]);
      assert.deepEqual(lumine.icons.iconFor({ kind: "class" }).classes, ["icon-puzzle"]);
    });
  });

  describe("uncaught error handlers", () => {
    let devToolsPromise = null;
    beforeEach((testContext) => {
      devToolsPromise = Promise.resolve();
      testContext.mock.method(lumine.window, "openDevTools", returns(devToolsPromise));
      testContext.mock.method(lumine.window, "executeJavaScriptInDevTools", () => {});
    });

    it("will open the dev tools when an error is triggered", async () => {
      try {
        a + 1; // eslint-disable-line no-undef
      } catch (e) {
        window.onerror(e.toString(), "abc", 2, 3, e);
      }

      await devToolsPromise;
      assert.ok(lumine.window.openDevTools.mock.callCount() > 0);
      assert.ok(lumine.window.executeJavaScriptInDevTools.mock.callCount() > 0);
    });

    describe("event listener exceptions", () => {
      let registration;
      let subscription;
      let environment;

      afterEach(() => {
        registration?.dispose();
        subscription?.dispose();
        environment?.destroy();
        registration = subscription = environment = null;
      });

      it("keeps synchronous listener failures in spec mode by default", (testContext) => {
        const emitter = new Emitter();
        const error = new Error("Spec listener failure");
        const laterListener = testContext.mock.fn();
        emitter.on("change", () => {
          throw error;
        });
        emitter.on("change", laterListener);

        assert.throws(() => emitter.emit("change", 42), matchesError(error));
        assert.ok(!(laterListener.mock.callCount() > 0));
      });

      it("reports an opted-in listener failure and still calls later listeners", async (testContext) => {
        const emitter = new Emitter();
        const error = new Error("Reported listener failure");
        const didThrow = testContext.mock.fn();
        const laterListener = testContext.mock.fn();
        // Let Chromium deliver the deliberate exception to the application's
        // handler in its own document. The test window still reports unrelated errors.
        const frame = document.createElement("iframe");
        attachToDOM(frame);
        frame.contentWindow.onerror = window.onerror;
        const report = testContext.mock.method(window, "reportError", (failure) =>
          frame.contentWindow.reportError(failure),
        );
        try {
          registration = lumine.installEventHandlerExceptionHandler();
          subscription = lumine.runtime.onDidThrowError(didThrow);
          emitter.on("change", () => {
            throw error;
          });
          emitter.on("change", laterListener);

          assert.doesNotThrow(() => emitter.emit("change", 42));
          assert.deepEqual(
            laterListener.mock.calls.map((call) => call.arguments),
            [[42]],
          );
          await conditionPromise(() => didThrow.mock.callCount() === 1, "the browser error report");
          assert.equal(report.mock.callCount(), 1);
          assert.equal(didThrow.mock.calls.at(-1).arguments[0].originalError, error);
        } finally {
          report.mock.restore();
          frame.remove();
        }
      });

      it("owns production listener reporting until the environment is destroyed", (testContext) => {
        const domWindow = {
          requestIdleCallback() {},
          addEventListener() {},
          removeEventListener() {},
          reportError: testContext.mock.fn(),
        };
        environment = new Environment({ applicationDelegate: lumine.applicationDelegate });
        testContext.mock.method(environment.window, "isSpecMode", () => false);
        environment.initialize({
          window: domWindow,
          document: document.implementation.createHTMLDocument(),
        });
        const emitter = new Emitter();
        const error = new Error("Production listener failure");
        const laterListener = testContext.mock.fn();
        emitter.on("change", () => {
          throw error;
        });
        emitter.on("change", laterListener);

        assert.doesNotThrow(() => emitter.emit("change", 42));
        assert.deepEqual(
          domWindow.reportError.mock.calls.map((call) => call.arguments),
          [[error]],
        );
        assert.deepEqual(
          laterListener.mock.calls.map((call) => call.arguments),
          [[42]],
        );

        environment.destroy();
        environment = null;
        laterListener.mock.resetCalls();
        assert.throws(() => emitter.emit("change", 43), matchesError(error));
        assert.ok(!(laterListener.mock.callCount() > 0));
      });
    });

    describe("::onWillThrowError", () => {
      let willThrowSpy = null;
      // These outlive their spec otherwise, and one of them calls
      // preventDefault() — every later spec would find the dev tools suppressed.
      let subscription = null;

      beforeEach((testContext) => {
        willThrowSpy = testContext.mock.fn();
      });

      afterEach(() => subscription?.dispose());

      it("is called when there is an error", () => {
        let error = null;
        subscription = lumine.runtime.onWillThrowError(willThrowSpy);
        try {
          a + 1; // eslint-disable-line no-undef
        } catch (e) {
          error = e;
          window.onerror(e.toString(), "abc", 2, 3, e);
        }

        delete willThrowSpy.mock.calls.at(-1).arguments[0].preventDefault;
        assert.ok(
          calledWith(willThrowSpy, {
            message: error.toString(),
            url: "abc",
            line: 2,
            column: 3,
            originalError: error,
          }),
        );
      });

      // Chromium hands over no error object at all for one it could not
      // marshal, and every handler downstream — the notifications package
      // first — reads `originalError` without asking.
      it("stands an Error in when the browser reports none", () => {
        subscription = lumine.runtime.onWillThrowError(willThrowSpy);
        assert.doesNotThrow(() => window.onerror("Uncaught Error: nope", "abc", 2, 3, null));

        const { originalError } = willThrowSpy.mock.calls.at(-1).arguments[0];
        assert.equal(originalError instanceof Error, true);
        assert.equal(originalError.message, "Uncaught Error: nope");
        // Reporting this file's own stack would read as a fault in core.
        assert.equal(originalError.stack, undefined);
      });

      it("passes on a thrown non-Error untouched", () => {
        subscription = lumine.runtime.onWillThrowError(willThrowSpy);
        const thrown = { name: "BufferedProcessError" };
        window.onerror("Uncaught BufferedProcessError: nope", "abc", 2, 3, thrown);

        assert.equal(willThrowSpy.mock.calls.at(-1).arguments[0].originalError, thrown);
      });

      // A ResizeObserver that still had observations to deliver at the end of a
      // delivery cycle. The browser breaks the cycle itself and delivers the
      // rest next frame, so nothing was lost and there is nothing to act on —
      // and it arrives with no error, no position and no console output, so
      // reporting it opened the dev tools on an empty console. Any editor
      // holding block decorations raised it on every resize.
      it("ignores a ResizeObserver delivery notification", () => {
        subscription = lumine.runtime.onWillThrowError(willThrowSpy);

        window.onerror(
          "ResizeObserver loop completed with undelivered notifications.",
          "abc",
          2,
          3,
          null,
        );
        window.onerror("ResizeObserver loop limit exceeded", "abc", 2, 3, null);

        assert.ok(!(willThrowSpy.mock.callCount() > 0));
        assert.ok(!(lumine.window.openDevTools.mock.callCount() > 0));
      });

      it("still reports an error that merely mentions a ResizeObserver", () => {
        subscription = lumine.runtime.onWillThrowError(willThrowSpy);
        const error = new Error("Cannot read properties of undefined (reading 'ResizeObserver')");

        window.onerror(error.toString(), "abc", 2, 3, error);

        assert.ok(willThrowSpy.mock.callCount() > 0);
      });

      it("will not show the devtools when preventDefault() is called", () => {
        willThrowSpy.mock.mockImplementation((errorObject) => errorObject.preventDefault());
        subscription = lumine.runtime.onWillThrowError(willThrowSpy);

        try {
          a + 1; // eslint-disable-line no-undef
        } catch (e) {
          window.onerror(e.toString(), "abc", 2, 3, e);
        }

        assert.ok(willThrowSpy.mock.callCount() > 0);
        assert.ok(!(lumine.window.openDevTools.mock.callCount() > 0));
        assert.ok(!(lumine.window.executeJavaScriptInDevTools.mock.callCount() > 0));
      });
    });

    describe("::onDidThrowError", () => {
      let didThrowSpy = null;
      let subscription = null;
      beforeEach((testContext) => (didThrowSpy = testContext.mock.fn()));
      afterEach(() => subscription?.dispose());

      it("is called when there is an error", () => {
        let error = null;
        subscription = lumine.runtime.onDidThrowError(didThrowSpy);
        try {
          a + 1; // eslint-disable-line no-undef
        } catch (e) {
          error = e;
          window.onerror(e.toString(), "abc", 2, 3, e);
        }
        assert.ok(
          calledWith(didThrowSpy, {
            message: error.toString(),
            url: "abc",
            line: 2,
            column: 3,
            originalError: error,
          }),
        );
      });
    });

    // A rejected promise carries no position of its own, so the report has to
    // be reconstructed from its stack.
    describe("unhandled promise rejections", () => {
      let willThrowSpy = null;
      let subscription = null;

      beforeEach((testContext) => {
        willThrowSpy = testContext.mock.fn();
        subscription = lumine.runtime.onWillThrowError(willThrowSpy);
      });

      afterEach(() => subscription.dispose());

      const reject = (reason) => window.onunhandledrejection({ reason });

      it("reports one the same way as a thrown error", () => {
        const error = new Error("write EPIPE");
        error.stack = "Error: write EPIPE\n    at doWrite (C:\\app\\src\\writer.js:596:12)";
        reject(error);

        const event = willThrowSpy.mock.calls.at(-1).arguments[0];
        assert.equal(event.message, "Uncaught (in promise) Error: write EPIPE");
        assert.equal(event.originalError, error);
        assert.equal(event.url, "C:\\app\\src\\writer.js");
        assert.equal(event.line, 596);
        assert.equal(event.column, 12);
      });

      it("reads the frame of a stack whose first line is bare", () => {
        const error = new Error("nope");
        error.stack = "Error: nope\n    at /app/lib/thing.js:12:5";
        reject(error);

        const event = willThrowSpy.mock.calls.at(-1).arguments[0];
        assert.equal(event.url, "/app/lib/thing.js");
        assert.equal(event.line, 12);
      });

      it("wraps a rejection that carries no Error, and blames no file for it", () => {
        reject("just a string");

        const event = willThrowSpy.mock.calls.at(-1).arguments[0];
        assert.equal(
          event.message,
          "Uncaught (in promise) Error: Promise rejected with 'just a string'",
        );
        // Reporting this file's own stack would read as a fault in core.
        assert.equal(event.originalError.stack, undefined);
        assert.equal(event.url, undefined);
        assert.equal(event.line, undefined);
      });

      it("survives a rejection with no reason at all", () => {
        assert.doesNotThrow(() => reject(undefined));
        assert.ok(willThrowSpy.mock.calls.at(-1).arguments[0].message.includes("undefined"));
      });

      it("ignores a deliberately aborted operation", (testContext) => {
        const preventDefault = testContext.mock.fn();
        const error = new Error("The git operation was aborted");
        error.name = "AbortError";
        error.code = "ABORT_ERR";

        window.onunhandledrejection({ reason: error, preventDefault });

        assert.ok(preventDefault.mock.callCount() > 0);
        assert.ok(!(willThrowSpy.mock.callCount() > 0));
        assert.ok(!(lumine.window.openDevTools.mock.callCount() > 0));
      });

      // The reporter opens the dev tools through a promise. Left unhandled,
      // that promise's own rejection arrives back here and opens them again.
      it("does not feed itself when opening the dev tools fails", async () => {
        // The loop this guards runs on the event loop, not on microtasks.
        lumine.window.openDevTools.mock.mockImplementation(
          returns(Promise.reject(new Error("no dev tools"))),
        );
        reject(new Error("first"));
        await wait(100);
        assert.equal(lumine.window.openDevTools.mock.callCount(), 1);
      });

      it("opens the dev tools unless a handler prevents it", () => {
        reject(new Error("shown"));
        assert.ok(lumine.window.openDevTools.mock.callCount() > 0);

        lumine.window.openDevTools.mock.resetCalls();
        willThrowSpy.mock.mockImplementation((event) => event.preventDefault());
        reject(new Error("hidden"));
        assert.ok(!(lumine.window.openDevTools.mock.callCount() > 0));
      });
    });
  });

  describe(".assert(condition, message, callback)", () => {
    let errors = null;

    beforeEach((testContext) => {
      errors = [];
      // Stand in for a build a user is running: neither dev mode nor the spec
      // runner, so a failed assertion reports instead of throwing.
      testContext.mock.method(lumine.window, "isDevMode", () => false);
      testContext.mock.method(lumine.window, "isSpecMode", () => false);
      lumine.onDidFailAssertion((error) => errors.push(error));
    });

    describe("if the condition is false", () => {
      it("notifies onDidFailAssertion handlers with an error object based on the call site of the assertion", () => {
        const result = lumine.assert(false, "a == b");
        assert.equal(result, false);
        assert.equal(errors.length, 1);
        assert.equal(errors[0].message, "Assertion failed: a == b");
        assert.ok(errors[0].stack.includes("environment.test.js"));
      });

      describe("if passed a callback function", () => {
        it("calls the callback with the assertion failure's error object", () => {
          let error = null;
          lumine.assert(false, "a == b", (e) => (error = e));
          assert.equal(error, errors[0]);
        });
      });

      describe("if passed metadata", () => {
        it("assigns the metadata on the assertion failure's error object", () => {
          lumine.assert(false, "a == b", { foo: "bar" });
          assert.deepEqual(errors[0].metadata, { foo: "bar" });
        });
      });

      // Whether a broken invariant is fatal depends on who is at the keyboard,
      // never on the version string: a release carrying no prerelease suffix
      // must not silence assertions for the person developing against it.
      describe("when running in dev mode", () => {
        it("throws an error", () => {
          lumine.window.isDevMode.mock.mockImplementation(() => true);
          assert.throws(
            () => lumine.assert(false, "testing"),
            (error) => error instanceof Error && error.message === "Assertion failed: testing",
          );
        });
      });

      describe("when running under the spec runner", () => {
        it("throws an error", () => {
          lumine.window.isSpecMode.mock.mockImplementation(() => true);
          assert.throws(
            () => lumine.assert(false, "testing"),
            (error) => error instanceof Error && error.message === "Assertion failed: testing",
          );
        });
      });
    });

    describe("if the condition is true", () => {
      it("does nothing", () => {
        const result = lumine.assert(true, "a == b");
        assert.equal(result, true);
        assert.deepEqual(errors, []);
      });
    });
  });

  describe("saving and loading", () => {
    const extraEnvironments = [];

    const buildPersistentEnvironment = (windowStateId, { adoptionAllowed = true } = {}) => {
      const delegate = Object.create(lumine.applicationDelegate);
      delegate.reserveProjectStateAdoption = mock.fn(
        returns(Promise.resolve({ allowed: adoptionAllowed, reservationId: null })),
      );
      delegate.releaseProjectStateAdoption = mock.fn();
      const environment = new Environment({
        applicationDelegate: delegate,
        enablePersistence: true,
        windowStateId,
      });
      const configDirPath = lumine.getConfigDirPath();
      environment.stateStore.initialize({ configDirPath });
      environment.projectStateIndex.initialize({ configDirPath });
      extraEnvironments.push(environment);
      return environment;
    };

    it("reports an automatic settings write failure without leaving an unhandled rejection", async (testContext) => {
      const environment = buildPersistentEnvironment(crypto.randomUUID());
      const error = new Error("Cannot save settings");
      const configPath = path.join(lumine.getConfigDirPath(), "config.json");
      testContext.mock.method(environment.config, "getUserConfigPath", returns(configPath));
      environment.applicationDelegate.setUserSettings = testContext.mock.fn(rejectsWith(error));
      testContext.mock.method(console, "error", () => {});
      const settings = { "*": { example: true } };

      await environment.config.saveCallback(settings);

      assert.ok(calledWith(environment.applicationDelegate.setUserSettings, settings, configPath));
      assert.ok(calledWith(console.error, "Failed to save user settings", error));
    });

    beforeEach(() => {
      lumine.enablePersistence = true;
    });

    afterEach(() => {
      lumine.enablePersistence = false;
      for (const environment of extraEnvironments.splice(0)) environment.destroy();
    });

    it("selects the state based on the current project paths", async (testContext) => {
      const [dir1, dir2] = [temp.mkdirSync("dir1-"), temp.mkdirSync("dir2-")];

      const loadSettings = Object.assign(lumine.applicationDelegate.getWindowLoadSettings(), {
        initialProjectRoots: [dir1],
        windowState: null,
      });

      testContext.mock.method(
        lumine.applicationDelegate,
        "getWindowLoadSettings",
        () => loadSettings,
      );
      testContext.mock.method(lumine, "serialize", returns({ stuff: "cool" }));

      lumine.project.setPaths([dir1, dir2]);

      // State persistence will fail if other Lumine instances are running
      assert.equal(await lumine.stateStore.connect(), true);

      await lumine.saveState();
      assert.ok(!(await lumine.loadState()));

      loadSettings.initialProjectRoots = [dir2, dir1];
      assert.deepEqual(await lumine.loadState(), { stuff: "cool" });
    });

    it("keeps independent states for two windows with the same project", async (testContext) => {
      const projectPath = temp.mkdirSync("shared-project-");
      const first = buildPersistentEnvironment("11111111-1111-4111-8111-111111111111");
      const second = buildPersistentEnvironment("22222222-2222-4222-8222-222222222222", {
        adoptionAllowed: false,
      });
      first.project.setPaths([projectPath]);
      second.project.setPaths([projectPath]);
      testContext.mock.method(first, "serialize", returns({ window: "first" }));
      testContext.mock.method(second, "serialize", returns({ window: "second" }));

      await first.saveState();
      await second.saveState();

      assert.deepEqual((await first.loadProjectState([projectPath])).state, { window: "first" });
      assert.deepEqual((await second.loadProjectState([projectPath])).state, { window: "second" });
      assert.equal(
        await first.projectStateIndex.load(getProjectStateKey([projectPath])),
        getWindowProjectStateKey(second.windowStateId, [projectPath]),
      );
    });

    it("persists empty sessions across environment restarts without sharing unrelated windows", async (testContext) => {
      const identity = crypto.randomUUID();
      const first = buildPersistentEnvironment(identity);
      testContext.mock.method(
        first,
        "serialize",
        returns({ workspace: { recovery: "untitled document" } }),
      );
      await first.saveState();
      first.stateStore.close();
      const restored = buildPersistentEnvironment(identity);
      const unrelated = buildPersistentEnvironment(crypto.randomUUID());
      assert.deepEqual((await restored.loadProjectState([])).state, {
        workspace: { recovery: "untitled document" },
      });
      assert.equal((await unrelated.loadProjectState([])).state, null);
    });

    it("rejects an empty-session save when durable storage is unavailable", async (testContext) => {
      const environment = buildPersistentEnvironment(crypto.randomUUID());
      testContext.mock.method(
        environment,
        "serialize",
        returns({ workspace: { recovery: "unsaved" } }),
      );
      testContext.mock.method(environment.stateStore, "save", resolvesWith(null));
      await assert.rejects(
        environment.saveState(),
        (error) => error instanceof Error && error.message === "Session storage is unavailable",
      );
    });

    it("uses the captured snapshot's roots if direct path changes occur during preparation", async (testContext) => {
      const first = temp.mkdirSync("capture-first-");
      const second = temp.mkdirSync("capture-second-");
      const environment = buildPersistentEnvironment(crypto.randomUUID());
      environment.project.setPaths([first]);
      const snapshot = {
        project: { paths: [second], buffers: [] },
        workspace: { documents: ["second"] },
      };
      testContext.mock.method(environment, "captureState", async () => {
        environment.project.setPaths([second]);
        return snapshot;
      });
      await environment.saveState();
      assert.equal((await environment.loadProjectState([first])).state, null);
      assert.deepEqual((await environment.loadProjectState([second])).state, snapshot);
    });

    it("adopts the latest project state into a window with no private history", async (testContext) => {
      const projectPath = temp.mkdirSync("adopted-project-");
      const source = buildPersistentEnvironment("33333333-3333-4333-8333-333333333333");
      const target = buildPersistentEnvironment("44444444-4444-4444-8444-444444444444");
      source.project.setPaths([projectPath]);
      testContext.mock.method(source, "serialize", returns({ source: true }));
      await source.saveState();

      const loaded = await target.loadProjectState([projectPath]);

      assert.deepEqual(loaded.state, { source: true });
      assert.deepEqual(
        await target.stateStore.load(getWindowProjectStateKey(target.windowStateId, [projectPath])),
        { source: true },
      );
    });

    it("does not adopt another window's state when coordination refuses it", async (testContext) => {
      const projectPath = temp.mkdirSync("active-project-");
      const source = buildPersistentEnvironment("55555555-5555-4555-8555-555555555555");
      const target = buildPersistentEnvironment("66666666-6666-4666-8666-666666666666", {
        adoptionAllowed: false,
      });
      source.project.setPaths([projectPath]);
      testContext.mock.method(source, "serialize", returns({ source: true }));
      await source.saveState();

      assert.equal((await target.loadProjectState([projectPath])).state, null);
    });

    it("removes an index entry that points at missing state", async () => {
      const projectPath = temp.mkdirSync("missing-project-state-");
      const environment = buildPersistentEnvironment("77777777-7777-4777-8777-777777777777");
      const projectKey = getProjectStateKey([projectPath]);
      await environment.projectStateIndex.save(projectKey, "missing-private-state");

      assert.equal((await environment.loadProjectState([projectPath])).state, null);
      assert.equal(await environment.projectStateIndex.load(projectKey), null);
    });

    it("preserves a delegated project-state read failure when releasing its reservation also fails", async (testContext) => {
      const projectPath = temp.mkdirSync("failed-project-adoption-");
      const environment = buildPersistentEnvironment(crypto.randomUUID());
      const readError = new Error("Could not read adopted project state");
      const releaseError = new Error("Could not release project-state reservation");
      environment.applicationDelegate.reserveProjectStateAdoption.mock.mockImplementation(
        returns(Promise.resolve({ allowed: true, reservationId: "failed-adoption" })),
      );
      testContext.mock.method(environment.stateStore, "load", returns(Promise.resolve(null)));
      testContext.mock.method(environment.projectStateIndex, "load", async () => {
        throw readError;
      });
      environment.applicationDelegate.releaseProjectStateAdoption.mock.mockImplementation(
        async () => {
          throw releaseError;
        },
      );
      let failure;

      await environment.loadProjectState([projectPath]).catch((error) => (failure = error));

      assert.equal(failure instanceof AggregateError, true);
      assert.deepEqual(failure.errors, [readError, releaseError]);
      assert.equal(failure.errors[0], readError);
      assert.equal(failure.cause, readError);
      assert.deepEqual(
        environment.applicationDelegate.releaseProjectStateAdoption.mock.calls.map(
          (call) => call.arguments,
        ),
        [["failed-adoption"]],
      );
    });

    it("saves state when the CPU is idle after a keydown or mousedown event", async (testContext) => {
      const lumineEnv = new Environment({
        applicationDelegate: global.lumine.applicationDelegate,
      });
      const idleCallbacks = [];
      lumineEnv.initialize({
        window: {
          requestIdleCallback(callback) {
            idleCallbacks.push(callback);
          },
          addEventListener() {},
          removeEventListener() {},
        },
        document: document.implementation.createHTMLDocument(),
      });

      testContext.mock.method(lumineEnv, "saveState", () => {});

      const keydown = new KeyboardEvent("keydown");
      lumineEnv.document.dispatchEvent(keydown);
      await conditionPromise(
        () => idleCallbacks.length > 0,
        "the workspace snapshot idle callback",
      );
      idleCallbacks.shift()?.();
      assert.ok(calledWith(lumineEnv.saveState, { isUnloading: false }));
      assert.ok(!calledWith(lumineEnv.saveState, { isUnloading: true }));

      lumineEnv.saveState.mock.resetCalls();
      const mousedown = new MouseEvent("mousedown");
      lumineEnv.document.dispatchEvent(mousedown);
      await conditionPromise(
        () => idleCallbacks.length > 0,
        "the workspace snapshot idle callback",
      );
      idleCallbacks.shift()?.();
      assert.ok(calledWith(lumineEnv.saveState, { isUnloading: false }));
      assert.ok(!calledWith(lumineEnv.saveState, { isUnloading: true }));

      lumineEnv.destroy();
    });

    it("ignores mousedown/keydown events happening after calling prepareToUnloadEditorWindow", async (testContext) => {
      const lumineEnv = new Environment({
        applicationDelegate: global.lumine.applicationDelegate,
      });
      const idleCallbacks = [];
      lumineEnv.initialize({
        window: {
          requestIdleCallback(callback) {
            idleCallbacks.push(callback);
          },
          addEventListener() {},
          removeEventListener() {},
        },
        document: document.implementation.createHTMLDocument(),
      });

      testContext.mock.method(lumineEnv, "saveState", () => {});
      lumineEnv.saveStateDebounceInterval = 5;

      let mousedown = new MouseEvent("mousedown");
      lumineEnv.document.dispatchEvent(mousedown);
      await conditionPromise(() => idleCallbacks.length > 0, "a queued snapshot");
      assert.ok(!(lumineEnv.saveState.mock.callCount() > 0));
      testContext.mock.method(lumineEnv.applicationDelegate, "commitWindowUnload", async () => {});
      await lumineEnv.prepareToUnloadEditorWindow({ id: "close", reason: "close" });
      assert.ok(calledWith(lumineEnv.saveState, { isUnloading: true }));

      idleCallbacks.shift()();
      assert.equal(lumineEnv.saveState.mock.callCount(), 2);

      mousedown = new MouseEvent("mousedown");
      lumineEnv.document.dispatchEvent(mousedown);
      await wait(25);
      assert.equal(idleCallbacks.length, 0);
      assert.equal(lumineEnv.saveState.mock.callCount(), 2);

      lumineEnv.destroy();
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
      testContext.mock.method(
        environment.applicationDelegate,
        "commitWindowUnload",
        async () => {},
      );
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
        const deactivate = testContext.mock.method(
          environment.packages,
          "deactivatePackages",
          () => {
            operations.push("deactivate");
            return Promise.resolve();
          },
        );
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
        const beginGrammarUnload = testContext.mock.method(
          environment.grammars,
          "beginWindowUnload",
        );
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
          assert.ok(!(commit.mock.callCount() > 0));
          assert.ok(!(beginGrammarUnload.mock.callCount() > 0));
          assert.ok(!(deactivate.mock.callCount() > 0));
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
          assert.ok(!(commit.mock.callCount() > 0));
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
        assert.ok(!(deactivate.mock.callCount() > 0));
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
        assert.ok(!(begin.mock.callCount() > 0));
        assert.ok(!(deactivate.mock.callCount() > 0));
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
      testContext.mock.method(
        environment.applicationDelegate,
        "commitWindowUnload",
        async () => {},
      );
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

    it("serializes the project state with all the options supplied in saveState", async (testContext) => {
      testContext.mock.method(lumine.project, "serialize", returns({ foo: 42 }));

      await lumine.saveState({ anyOption: "any option" });
      assert.equal(lumine.project.serialize.mock.callCount(), 1);
      assert.deepEqual(lumine.project.serialize.mock.calls.at(-1).arguments[0], {
        anyOption: "any option",
        retainTextSnapshots: true,
      });
    });

    it("serializes assigned language modes", async () => {
      const languagePackage = await lumine.packages.activatePackage("language-javascript");
      await languagePackage.resourceLoadPromise;
      const editor = await lumine.workspace.open("sample.js");
      assert.equal(lumine.grammars.assignLanguageMode(editor, "source.js"), true);

      const lumine2 = new Environment({
        applicationDelegate: lumine.applicationDelegate,
        window: document.createElement("div"),
        document: Object.assign(document.createElement("div"), {
          body: document.createElement("div"),
          head: document.createElement("div"),
        }),
      });
      lumine2.initialize({ document, window });

      const languagePackage2 = await lumine2.packages.activatePackage("language-javascript");
      await languagePackage2.resourceLoadPromise;
      await lumine2.deserialize(lumine.serialize());
      const editor2 = lumine2.workspace.getActiveTextEditor();
      assert.equal(editor2.getBuffer().getLanguageMode().getLanguageId(), "source.js");
      lumine2.destroy();
    });

    it("keeps local configuration out of serialized and restored window state", async (testContext) => {
      const first = new Environment({
        applicationDelegate: lumine.applicationDelegate,
        enablePersistence: false,
      });
      const restored = new Environment({
        applicationDelegate: lumine.applicationDelegate,
        enablePersistence: false,
      });
      const userSettings = { "*": { windowLocalTest: "persisted" } };
      for (const environment of [first, restored]) {
        environment.config.setSchema("windowLocalTest", { type: "string", default: "default" });
        environment.config.resetUserSettings(userSettings);
      }
      testContext.mock.method(restored.window, "setFullScreen", async () => {});

      try {
        const initialState = first.serialize();
        assert.equal(first.config.set("windowLocalTest", "window-only", { local: true }), true);
        const state = first.serialize();
        assert.deepEqual(state, initialState);

        await restored.deserialize(state);
        assert.equal(restored.config.get("windowLocalTest"), "persisted");
        assert.equal(
          restored.config.inspect("windowLocalTest", { local: true }).hasOverride,
          false,
        );
        assert.equal(first.config.get("windowLocalTest"), "window-only");
      } finally {
        first.destroy();
        restored.destroy();
      }
    });

    describe("deserialization failures", () => {
      it("propagates unrecognized project state restoration failures", async (testContext) => {
        let err;
        testContext.mock.method(lumine.project, "deserialize", () => {
          err = new Error("deserialization failure");
          return Promise.reject(err);
        });
        testContext.mock.method(lumine.notifications, "addError", () => {});

        await lumine.deserialize({ project: "should work" });
        assert.ok(
          calledWith(lumine.notifications.addError, "Unable to deserialize project", {
            detail: "deserialization failure",
            stack: err.stack,
          }),
        );
      });

      it("disregards missing project folder errors", async (testContext) => {
        testContext.mock.method(lumine.project, "deserialize", () => {
          const err = new Error("deserialization failure");
          err.missingProjectPaths = ["nah"];
          return Promise.reject(err);
        });
        testContext.mock.method(lumine.notifications, "addError", () => {});

        await lumine.deserialize({ project: "should work" });
        assert.ok(!(lumine.notifications.addError.mock.callCount() > 0));
      });
    });
  });

  describe("openInitialEmptyEditorIfNecessary", () => {
    describe("when there are no paths set", () => {
      beforeEach((testContext) => {
        const loadSettings = {
          ...lumine.applicationDelegate.getWindowLoadSettings(),
          hasOpenFiles: false,
        };
        testContext.mock.method(
          lumine.applicationDelegate,
          "getWindowLoadSettings",
          returns(loadSettings),
        );
      });

      it("opens an empty buffer", (testContext) => {
        testContext.mock.method(lumine.workspace, "open", () => {});
        lumine.openInitialEmptyEditorIfNecessary();
        assert.ok(
          calledWith(lumine.workspace.open, null, {
            pending: true,
          }),
        );
      });

      it("does not open an empty buffer when a buffer is already open", async (testContext) => {
        await lumine.workspace.open();
        testContext.mock.method(lumine.workspace, "open", () => {});
        lumine.openInitialEmptyEditorIfNecessary();
        assert.ok(!(lumine.workspace.open.mock.callCount() > 0));
      });

      it("does not open an empty buffer when core.openEmptyEditorOnStart is false", (testContext) => {
        lumine.config.set("core.openEmptyEditorOnStart", false);
        testContext.mock.method(lumine.workspace, "open", () => {});
        lumine.openInitialEmptyEditorIfNecessary();
        assert.ok(!(lumine.workspace.open.mock.callCount() > 0));
      });
    });

    describe("when the project has a path", () => {
      beforeEach((testContext) => {
        const loadSettings = {
          ...lumine.applicationDelegate.getWindowLoadSettings(),
          hasOpenFiles: true,
        };
        testContext.mock.method(
          lumine.applicationDelegate,
          "getWindowLoadSettings",
          returns(loadSettings),
        );
        testContext.mock.method(lumine.workspace, "open", () => {});
      });

      it("does not open an empty buffer", () => {
        lumine.openInitialEmptyEditorIfNecessary();
        assert.ok(!(lumine.workspace.open.mock.callCount() > 0));
      });
    });
  });

  describe("adding a project folder", () => {
    it("does nothing if the user dismisses the file picker", async (testContext) => {
      const projectRoots = lumine.project.getPaths();
      testContext.mock.method(lumine.window, "pickFolder", returns(Promise.resolve(null)));
      await lumine.addProjectFolder();
      assert.deepEqual(lumine.project.getPaths(), projectRoots);
    });

    describe("when there is no saved state for the added folders", () => {
      beforeEach((testContext) => {
        testContext.mock.method(
          lumine,
          "loadProjectState",
          returns(Promise.resolve({ state: null, reservationId: null })),
        );
        testContext.mock.method(lumine, "attemptRestoreProjectStateForPaths", () => {});
      });

      it("adds the selected folder to the project", async (testContext) => {
        lumine.project.setPaths([]);
        const tempDirectory = temp.mkdirSync("a-new-directory");
        testContext.mock.method(
          lumine.window,
          "pickFolder",
          returns(Promise.resolve([tempDirectory])),
        );
        await lumine.addProjectFolder();
        assert.deepEqual(lumine.project.getPaths(), [tempDirectory]);
        assert.ok(!(lumine.attemptRestoreProjectStateForPaths.mock.callCount() > 0));
      });
    });

    describe("when there is saved state for the relevant directories", () => {
      const state = Symbol("savedState");

      beforeEach((testContext) => {
        testContext.mock.method(lumine, "loadProjectState", (dirs) =>
          Promise.resolve({
            state:
              dirs.join(":") === require("node:path").resolve(__dirname, "../../spec")
                ? state
                : null,
            reservationId: null,
          }),
        );
        testContext.mock.method(lumine, "attemptRestoreProjectStateForPaths", () => {});
        testContext.mock.method(
          lumine.window,
          "pickFolder",
          returns(Promise.resolve([require("node:path").resolve(__dirname, "../../spec")])),
        );
        lumine.project.setPaths([]);
      });

      describe("when there are no project folders", () => {
        it("attempts to restore the project state", async () => {
          await lumine.addProjectFolder();
          assert.ok(
            calledWith(lumine.attemptRestoreProjectStateForPaths, state, [
              require("node:path").resolve(__dirname, "../../spec"),
            ]),
          );
          assert.deepEqual(lumine.project.getPaths(), []);
        });
      });

      describe("when there are already project folders", () => {
        const openedPath = path.join(__dirname, "../../spec", "fixtures");

        beforeEach(() => lumine.project.setPaths([openedPath]));

        it("does not attempt to restore the project state, instead adding the project paths", async () => {
          await lumine.addProjectFolder();
          assert.ok(!(lumine.attemptRestoreProjectStateForPaths.mock.callCount() > 0));
          assert.deepEqual(lumine.project.getPaths(), [
            openedPath,
            require("node:path").resolve(__dirname, "../../spec"),
          ]);
        });
      });
    });
  });

  describe("attemptRestoreProjectStateForPaths(state, projectPaths, filesToOpen)", () => {
    describe("when the window is clean (empty or has only unnamed, unmodified buffers)", () => {
      beforeEach(async () => {
        // Unnamed, unmodified buffer doesn't count toward "clean"-ness
        await lumine.workspace.open();
      });

      it("automatically restores the saved state into the current environment", async () => {
        const projectPath = temp.mkdirSync();
        const filePath1 = path.join(projectPath, "file-1");
        const filePath2 = path.join(projectPath, "file-2");
        const filePath3 = path.join(projectPath, "file-3");
        fs.writeFileSync(filePath1, "abc");
        fs.writeFileSync(filePath2, "def");
        fs.writeFileSync(filePath3, "ghi");

        const env1 = new Environment({
          applicationDelegate: lumine.applicationDelegate,
        });
        env1.project.setPaths([projectPath]);
        await env1.workspace.open(filePath1);
        await env1.workspace.open(filePath2);
        await env1.workspace.open(filePath3);
        const env1State = env1.serialize();
        env1.destroy();

        const env2 = new Environment({
          applicationDelegate: lumine.applicationDelegate,
        });
        await env2.attemptRestoreProjectStateForPaths(env1State, [projectPath], [filePath2]);
        const restoredURIs = env2.workspace.getPaneItems().map((p) => p.getURI());
        assert.deepEqual(restoredURIs, [filePath1, filePath2, filePath3]);
        env2.destroy();
      });

      it("keeps persistent items open when restoring the saved state into the current environment", async () => {
        const projectPath = temp.mkdirSync();

        const env1 = new Environment({
          applicationDelegate: lumine.applicationDelegate,
        });
        env1.project.setPaths([projectPath]);
        const env1State = env1.serialize();
        env1.destroy();

        const env2 = new Environment({
          applicationDelegate: lumine.applicationDelegate,
        });
        const persistentItem = {
          element: document.createElement("div"),
          getTitle: () => "Persistent Item",
          getURI: () => "lumine://persistent-item",
          getDefaultLocation: () => "left",
          isPersistentDockItem: () => true,
        };
        await env2.workspace.open(persistentItem, { activatePane: false });
        env2.workspace.getLeftDock().show();

        await env2.attemptRestoreProjectStateForPaths(env1State, [projectPath]);

        assert.ok(env2.workspace.paneForURI("lumine://persistent-item"));
        assert.equal(env2.workspace.getLeftDock().isVisible(), true);
        env2.destroy();
      });

      describe("when a dock has a non-text editor", () => {
        it("doesn't prompt the user to restore state", async (testContext) => {
          const dock = lumine.workspace.getLeftDock();
          dock.getActivePane().addItem({
            getAllowedLocations: () => ["left"],
            getTitle() {
              return "title";
            },
            element: document.createElement("div"),
          });
          const state = {};
          testContext.mock.method(lumine.window, "confirm", () => {});
          await lumine.attemptRestoreProjectStateForPaths(
            state,
            [require("node:path").resolve(__dirname, "../../spec")],
            [path.resolve(__dirname, "../../spec/fixtures/sample.js")],
          );
          assert.ok(!(lumine.window.confirm.mock.callCount() > 0));
        });
      });
    });

    describe("when the window is dirty", () => {
      let editor;

      beforeEach(async () => {
        editor = await lumine.workspace.open();
        editor.setText("new editor");
      });

      describe("when a dock has a modified editor", () => {
        it("prompts the user to restore the state", async (testContext) => {
          const dock = lumine.workspace.getLeftDock();
          editor.getAllowedLocations = () => ["center", "left"];
          lumine.workspace.paneForItem(editor).moveItemToPane(editor, dock.getActivePane());
          testContext.mock.method(lumine.window, "confirm", returns(Promise.resolve(1)));
          testContext.mock.method(lumine.project, "addPath", () => {});
          testContext.mock.method(lumine.workspace, "open", () => {});
          const state = Symbol("state");
          await lumine.attemptRestoreProjectStateForPaths(
            state,
            [require("node:path").resolve(__dirname, "../../spec")],
            [path.resolve(__dirname, "../../spec/fixtures/sample.js")],
          );
          assert.ok(lumine.window.confirm.mock.callCount() > 0);
        });
      });

      it("prompts the user to restore the state in a new window, discarding it and adding folder to current window", async (testContext) => {
        testContext.mock.method(lumine.window, "confirm", returns(Promise.resolve(1)));
        testContext.mock.method(lumine.project, "addPaths", () => {});
        testContext.mock.method(lumine.workspace, "open", () => {});
        const state = Symbol("state");

        await lumine.attemptRestoreProjectStateForPaths(
          state,
          [require("node:path").resolve(__dirname, "../../spec")],
          [path.resolve(__dirname, "../../spec/fixtures/sample.js")],
        );
        assert.ok(lumine.window.confirm.mock.callCount() > 0);
        await conditionPromise(() => lumine.project.addPaths.mock.callCount() === 1);

        assert.ok(
          calledWith(lumine.project.addPaths, [
            require("node:path").resolve(__dirname, "../../spec"),
          ]),
        );
        assert.equal(lumine.workspace.open.mock.callCount(), 1);
        assert.ok(
          calledWith(
            lumine.workspace.open,
            path.resolve(__dirname, "../../spec/fixtures/sample.js"),
          ),
        );
      });

      it("prompts the user to restore the state in a new window, opening a new window", async (testContext) => {
        testContext.mock.method(lumine.window, "confirm", returns(Promise.resolve(0)));
        testContext.mock.method(lumine.application, "openWindow", () => {});
        const state = Symbol("state");

        await lumine.attemptRestoreProjectStateForPaths(
          state,
          [require("node:path").resolve(__dirname, "../../spec")],
          [path.resolve(__dirname, "../../spec/fixtures/sample.js")],
        );
        assert.ok(lumine.window.confirm.mock.callCount() > 0);
        await conditionPromise(() => lumine.application.openWindow.mock.callCount() === 1);
        assert.ok(
          calledWith(lumine.application.openWindow, {
            pathsToOpen: [
              require("node:path").resolve(__dirname, "../../spec"),
              path.resolve(__dirname, "../../spec/fixtures/sample.js"),
            ],
            newWindow: true,
            devMode: lumine.window.isDevMode(),
            safeMode: lumine.window.isSafeMode(),
          }),
        );
      });
    });
  });

  describe("project.setState(projectPaths)", () => {
    let env, dirA, dirB, fileA, fileB;

    // A window of its own, so setting project state can tear down a whole
    // workspace without taking the spec runner's `lumine` with it. Persistence is
    // on and the state store points at the spec home, because this is nothing
    // but a state store round trip.
    const buildEnvironment = () => {
      const built = new Environment({
        applicationDelegate: lumine.applicationDelegate,
        enablePersistence: true,
      });
      // This synthetic window has no user config file; keep its settings local
      // rather than sending an undefined config path to the real main process.
      built.config.saveCallback = () => {};
      const configDirPath = lumine.getConfigDirPath();
      built.stateStore.initialize({ configDirPath });
      built.projectStateIndex.initialize({ configDirPath });
      // The workspace keeps a store of its own for remembered item locations,
      // which ::open consults whenever persistence is on.
      built.workspace.initialize({ configDirPath });
      return built;
    };

    const openPaths = (environment) =>
      environment.workspace.getTextEditors().map((editor) => editor.getPath());

    const prepareForReset = () => {
      const { resourcePath, devMode } = env.applicationDelegate.getWindowLoadSettings();
      env.clipboard = new Clipboard();
      env.initialStyleElements = env.styles.getSnapshot();
      env.keymaps.resourcePath = resourcePath;
      env.keymaps.devMode = devMode;
      env.menu.resourcePath = resourcePath;
      env.contextMenu.initialize({ resourcePath, devMode });
    };

    const savedIncomingState = async () => {
      await env.workspace.open(fileA);
      assert.equal(await env.project.setState([dirB]), true);
      await env.workspace.open(fileB);
      const state = env.serialize({ isUnloading: true });
      state.uriHistory = {
        version: 1,
        history: [{ id: 91, uri: "lumine://core/obsolete-project", handled: true, host: "core" }],
        nextId: 91,
      };
      assert.equal(await env.project.setState([dirA]), true);
      return state;
    };

    const addDockEditor = async (filePath) => {
      const buffer = await env.project.bufferForPath(filePath);
      const dockEditor = env.workspace.buildTextEditor({ buffer });
      const dockItem = {
        element: dockEditor.getElement(),
        getTitle: () => "Dock Editor",
        getURI: () => "lumine://dock-editor",
        getDefaultLocation: () => "bottom",
        destroy: () => dockEditor.destroy(),
      };
      await env.workspace.open(dockItem, { activatePane: false });
      return { buffer, dockEditor, dockItem };
    };

    const addDocumentStatePackage = (state) => {
      const mainModule = {
        state,
        restoreSessionState: mock.fn(function (incoming) {
          this.state = structuredClone(incoming);
        }),
      };
      const pack = {
        name: "project-state-package",
        mainModule,
        serializeSessionState: () => structuredClone(mainModule.state),
        restoreSessionState: (incoming) => mainModule.restoreSessionState(incoming),
        mainInitialized: true,
      };
      env.packages.activePackages[pack.name] = pack;
      env.packages.loadedPackages[pack.name] = pack;
      env.packages.packageLifecycles.set(pack.name, { pack, state: "active" });
      return pack;
    };

    beforeEach(async () => {
      // `temp` hands back a path that may be shortened or symlinked; the
      // project resolves what it is given, so settle both sides on the real one
      // up front.
      dirA = fs.realpathSync.native(temp.mkdirSync("state-a-"));
      dirB = fs.realpathSync.native(temp.mkdirSync("state-b-"));
      fileA = path.join(dirA, "a.txt");
      fileB = path.join(dirB, "b.txt");
      fs.writeFileSync(fileA, "aaa");
      fs.writeFileSync(fileB, "bbb");

      env = buildEnvironment();
      // State persistence will fail if other Lumine instances are running
      assert.equal(await env.stateStore.connect(), true);
      // Off by default here so an untitled editor does not stand in the way of
      // asserting what was restored; the spec below turns it back on.
      env.config.set("core.openEmptyEditorOnStart", false);
      env.project.setPaths([dirA]);
    });

    afterEach(() => {
      env.stateStore.close();
      env.destroy();
    });

    it("saves the state of the outgoing project and restores the incoming one's", async () => {
      await env.workspace.open(fileA);

      assert.equal(await env.project.setState([dirB]), true);
      assert.deepEqual(env.project.getPaths(), [dirB]);
      assert.deepEqual(openPaths(env), []);

      await env.workspace.open(fileB);

      assert.equal(await env.project.setState([dirA]), true);
      assert.deepEqual(env.project.getPaths(), [dirA]);
      assert.deepEqual(openPaths(env), [fileA]);

      assert.equal(await env.project.setState([dirB]), true);
      assert.deepEqual(openPaths(env), [fileB]);
    });

    it("carries unsaved changes across and back", async () => {
      const editor = await env.workspace.open(fileA);
      editor.setText("edited but never saved");

      assert.equal(await env.project.setState([dirB]), true);
      assert.equal(await env.project.setState([dirA]), true);

      assert.deepEqual(openPaths(env), [fileA]);
      assert.equal(env.workspace.getActiveTextEditor().getText(), "edited but never saved");
      assert.equal(env.workspace.getActiveTextEditor().getFileState(), "modified");
    });

    it("starts clean when the incoming project has no saved state", async () => {
      await env.workspace.open(fileA);

      assert.equal(await env.project.setState([dirB]), true);
      assert.deepEqual(env.project.getPaths(), [dirB]);
      assert.deepEqual(env.workspace.getCenter().getPaneItems(), []);
    });

    it("opens an empty editor for a project with no saved state when configured to", async () => {
      env.config.set("core.openEmptyEditorOnStart", true);
      await env.workspace.open(fileA);

      assert.equal(await env.project.setState([dirB]), true);
      assert.deepEqual(openPaths(env), [undefined]);
    });

    it("destroys the outgoing project's buffers", async () => {
      await env.workspace.open(fileA);
      const buffer = env.project.getBuffers()[0];

      assert.equal(await env.project.setState([dirB]), true);

      assert.equal(buffer.isDestroyed(), true);
      assert.deepEqual(env.project.getBuffers(), []);
    });

    // The docks belong to the window, not to the project: a tree view, a
    // terminal or a panel must keep running across a project change.
    it("leaves the docks alone", async (testContext) => {
      const dockItem = {
        element: document.createElement("div"),
        getTitle: () => "Dock Item",
        getURI: () => "lumine://dock-item",
        getDefaultLocation: () => "bottom",
        shouldPromptToSave: testContext.mock.fn(() => true),
        save: testContext.mock.fn(),
      };
      testContext.mock.method(env.applicationDelegate, "confirm", returns(Promise.resolve(1)));
      await env.workspace.open(dockItem, { activatePane: false });
      env.workspace.getBottomDock().show();
      await env.workspace.open(fileA);

      assert.equal(await env.project.setState([dirB]), true);

      assert.equal(
        env.workspace.paneForURI("lumine://dock-item"),
        env.workspace.getBottomDock().getActivePane(),
      );
      assert.equal(env.workspace.getBottomDock().isVisible(), true);
      assert.deepEqual(env.workspace.getCenter().getPaneItems(), []);
      assert.ok(!(dockItem.shouldPromptToSave.mock.callCount() > 0));
      assert.ok(!(dockItem.save.mock.callCount() > 0));
    });

    it("does nothing when the paths are already open", async () => {
      await env.workspace.open(fileA);

      assert.equal(await env.project.setState([dirA]), false);
      assert.deepEqual(env.project.getPaths(), [dirA]);
      assert.deepEqual(openPaths(env), [fileA]);
    });

    it("does nothing when given no paths", async () => {
      await env.workspace.open(fileA);

      assert.equal(await env.project.setState([]), false);
      assert.deepEqual(env.project.getPaths(), [dirA]);
      assert.deepEqual(openPaths(env), [fileA]);
    });

    it("leaves the window alone when the user cancels at the save prompt", async (testContext) => {
      await env.workspace.open(fileA);
      testContext.mock.method(env.workspace, "confirmClose", returns(Promise.resolve(false)));

      assert.equal(await env.project.setState([dirB]), false);
      assert.deepEqual(env.project.getPaths(), [dirA]);
      assert.deepEqual(openPaths(env), [fileA]);
    });

    it("runs overlapping switches in order against the project each one leaves open", async (testContext) => {
      const editor = await env.workspace.open(fileA);
      editor.setText("unsaved outgoing text");
      let confirm;
      const confirmation = new Promise((resolve) => {
        confirm = resolve;
      });
      testContext.mock.method(env.workspace, "confirmClose", returns(confirmation));

      const toB = env.project.setState([dirB]);
      await conditionPromise(() => env.workspace.confirmClose.mock.callCount() === 1);
      const backToA = env.project.setState([dirA]);
      await Promise.resolve();
      assert.equal(env.workspace.confirmClose.mock.callCount(), 1);
      confirm(true);

      assert.equal(await toB, true);
      assert.equal(await backToA, true);
      assert.deepEqual(env.project.getPaths(), [dirA]);
      assert.equal(env.workspace.getActiveTextEditor().getText(), "unsaved outgoing text");
    });

    it("invalidates pending and queued switches on destruction and releases a late reservation", async (testContext) => {
      await env.workspace.open(fileA);
      const project = env.project;
      let startLoad, finishLoad;
      const loadStarted = new Promise((resolve) => (startLoad = resolve));
      testContext.mock.method(env, "loadProjectState", () => {
        startLoad();
        return new Promise((resolve) => (finishLoad = resolve));
      });
      testContext.mock.method(env, "restoreStateIntoThisEnvironment");
      testContext.mock.method(
        env,
        "releaseUnusedProjectStateReservation",
        returns(Promise.resolve()),
      );
      const pending = project.setState([dirB]).catch((error) => error);
      await loadStarted;
      const queued = project.setState([dirA]).catch((error) => error);
      env.destroy();
      const future = project.setState([dirB]).catch((error) => error);
      finishLoad({ state: { project: { paths: [dirB] } }, reservationId: "late-adoption" });

      for (const result of [pending, queued, future])
        assert.equal((await result).code, "ABORT_ERR");
      assert.equal(env.loadProjectState.mock.callCount(), 1);
      assert.ok(!(env.restoreStateIntoThisEnvironment.mock.callCount() > 0));
      assert.deepEqual(
        env.releaseUnusedProjectStateReservation.mock.calls.map((call) => call.arguments),
        [["late-adoption", [dirB]]],
      );
    });

    it("restores documents without reading or overriding the native display mode", async (testContext) => {
      const incoming = await savedIncomingState();
      testContext.mock.method(env.window, "isFullScreen");
      testContext.mock.method(env.window, "setFullScreen");
      testContext.mock.method(env, "deserialize");
      await env.restoreStateIntoThisEnvironment(incoming);
      assert.ok(env.deserialize.mock.callCount() > 0);
      assert.ok(!(env.window.isFullScreen.mock.callCount() > 0));
      assert.ok(!(env.window.setFullScreen.mock.callCount() > 0));
      assert.equal(incoming.fullScreen, undefined);
    });

    for (const invalidation of ["reset", "destroy"]) {
      it(`does not deserialize URI, project, or workspace state after ${invalidation} during project storage restoration`, async (testContext) => {
        const incoming = await savedIncomingState();
        if (invalidation === "reset") prepareForReset();
        testContext.mock.method(
          env,
          "loadProjectState",
          returns(Promise.resolve({ state: incoming, reservationId: null })),
        );
        testContext.mock.method(env.window, "isFullScreen", resolvesWith(false));
        testContext.mock.method(env.window, "setFullScreen", async () => {});
        let startPackages, finishPackages;
        let firstStorageSwitch = true;
        const packagesStarted = new Promise((resolve) => (startPackages = resolve));
        testContext.mock.method(env.packages.storage, "switchProject", () => {
          if (!firstStorageSwitch) return Promise.resolve();
          firstStorageSwitch = false;
          startPackages();
          return new Promise((resolve) => (finishPackages = resolve));
        });
        const project = env.project;
        const workspace = env.workspace;
        const uriHandlers = env.uriHandlers;
        testContext.mock.method(uriHandlers, "deserialize");
        testContext.mock.method(project, "deserialize");
        testContext.mock.method(workspace, "deserialize");
        const transition = project.setState([dirB]).catch((error) => error);
        await packagesStarted;
        let editor;
        if (invalidation === "reset") {
          await env.reset();
          env.config.set("core.openEmptyEditorOnStart", false);
          project.setPaths([dirA]);
          editor = await workspace.open(fileA);
          editor.setText("Current generation after package reset");
        } else {
          env.destroy();
        }
        const currentHistory = uriHandlers.serialize();
        const currentPaths = project.getPaths();
        finishPackages();

        assert.equal((await transition).code, "ABORT_ERR");
        assert.ok(!(uriHandlers.deserialize.mock.callCount() > 0));
        assert.ok(!(project.deserialize.mock.callCount() > 0));
        assert.ok(!(workspace.deserialize.mock.callCount() > 0));
        assert.deepEqual(uriHandlers.serialize(), currentHistory);
        assert.deepEqual(project.getPaths(), currentPaths);
        if (invalidation === "reset") {
          assert.deepEqual(openPaths(env), [fileA]);
          assert.equal(workspace.getActiveTextEditor(), editor);
          assert.equal(editor.getText(), "Current generation after package reset");
          assert.equal(editor.isDestroyed(), false);
        }
      });
    }

    it("refuses a new project switch while an environment reset is still pending", async (testContext) => {
      await env.workspace.open(fileA);
      prepareForReset();
      let startReset, finishReset;
      const resetStarted = new Promise((resolve) => (startReset = resolve));
      const unwatch = env.themes.unwatchUserStylesheet.bind(env.themes);
      const unwatchSpy = testContext.mock.method(env.themes, "unwatchUserStylesheet", async () => {
        startReset();
        await new Promise((resolve) => (finishReset = resolve));
        await unwatch();
      });
      testContext.mock.method(env, "saveState");
      testContext.mock.method(env, "loadProjectState");
      const resetting = env.reset();
      await resetStarted;
      const transition = await env.project.setState([dirB]).catch((error) => error);

      assert.equal(transition.code, "ABORT_ERR");
      assert.ok(!(env.saveState.mock.callCount() > 0));
      assert.ok(!(env.loadProjectState.mock.callCount() > 0));
      finishReset();
      await resetting;
      unwatchSpy.mock.restore();
    });

    it("rejects files and missing folders before changing the outgoing session", async (testContext) => {
      const editor = await env.workspace.open(fileA);
      testContext.mock.method(env, "saveState");
      for (const requested of [fileB, path.join(dirB, "missing"), null]) {
        await assert.rejects(env.project.setState([requested]));
        assert.deepEqual(env.project.getPaths(), [dirA]);
        assert.equal(env.workspace.getActiveTextEditor(), editor);
      }
      assert.ok(!(env.saveState.mock.callCount() > 0));
    });

    it("allows a later switch after an earlier one rejects", async () => {
      await env.workspace.open(fileA);
      const rejected = env.project.setState([fileB]);
      const valid = env.project.setState([dirB]);
      await assert.rejects(rejected);
      assert.equal(await valid, true);
      assert.deepEqual(env.project.getPaths(), [dirB]);
    });

    it("leaves editors open when the target disappears during the save prompt", async (testContext) => {
      const editor = await env.workspace.open(fileA);
      testContext.mock.method(env.workspace, "confirmClose", async () => {
        fs.unlinkSync(fileB);
        fs.rmdirSync(dirB);
        return true;
      });

      await assert.rejects(env.project.setState([dirB]));
      assert.deepEqual(env.project.getPaths(), [dirA]);
      assert.equal(env.workspace.getActiveTextEditor(), editor);
      assert.equal(editor.isDestroyed(), false);
    });

    it("leaves editors open when the target disappears during its state read", async (testContext) => {
      const editor = await env.workspace.open(fileA);
      testContext.mock.method(env, "loadProjectState", async () => {
        fs.unlinkSync(fileB);
        fs.rmdirSync(dirB);
        return { state: null, reservationId: null };
      });

      await assert.rejects(env.project.setState([dirB]));
      assert.deepEqual(env.project.getPaths(), [dirA]);
      assert.equal(env.workspace.getActiveTextEditor(), editor);
    });

    it("persists the result of saving during confirmation", async (testContext) => {
      const editor = await env.workspace.open(fileA);
      editor.setText("saved during confirmation");
      testContext.mock.method(env.workspace, "confirmClose", async () => {
        await editor.save();
        return true;
      });

      assert.equal(await env.project.setState([dirB]), true);
      env.workspace.confirmClose.mock.mockImplementation(returns(Promise.resolve(true)));
      assert.equal(await env.project.setState([dirA]), true);
      assert.equal(env.workspace.getActiveTextEditor().getText(), "saved during confirmation");
      assert.equal(env.workspace.getActiveTextEditor().getFileState(), "unmodified");
    });

    it("persists a new path chosen by Save As during confirmation", async (testContext) => {
      const editor = await env.workspace.open(fileA);
      const renamed = path.join(dirA, "renamed.txt");
      testContext.mock.method(env.workspace, "confirmClose", async () => {
        await editor.saveAs(renamed);
        return true;
      });

      assert.equal(await env.project.setState([dirB]), true);
      env.workspace.confirmClose.mock.mockImplementation(returns(Promise.resolve(true)));
      assert.equal(await env.project.setState([dirA]), true);
      assert.deepEqual(openPaths(env), [renamed]);
    });

    it("keeps retained dock editor buffers registered and shares them with restored editors", async () => {
      const { buffer, dockEditor, dockItem } = await addDockEditor(fileA);
      await env.workspace.open(fileA);
      assert.equal(await env.project.setState([dirB]), true);
      dockEditor.setText("edited from the retained dock");
      assert.equal(await env.project.setState([dirA]), true);

      assert.deepEqual(env.project.getBuffers(), [buffer]);
      assert.equal(buffer.isDestroyed(), false);
      assert.equal(env.workspace.getActiveTextEditor().getBuffer(), buffer);
      assert.equal(env.workspace.getActiveTextEditor().getText(), "edited from the retained dock");
      assert.equal(
        env.workspace.paneForItem(dockItem),
        env.workspace.getBottomDock().getActivePane(),
      );
      env.workspace.getActiveTextEditor().undo();
      assert.equal(dockEditor.getText(), "aaa");
    });

    it("restores retained-buffer center selections and folds with independent layers", async () => {
      fs.writeFileSync(fileA, "one\ntwo\nthree\nfour\nfive\n");
      const { dockEditor } = await addDockEditor(fileA);
      const editor = await env.workspace.open(fileA);
      editor.setSelectedBufferRange(
        [
          [1, 1],
          [1, 3],
        ],
        { reversed: true },
      );
      editor.foldBufferRange([
        [2, 0],
        [4, 0],
      ]);
      const folds = editor.displayLayer.foldRangesSnapshot().map((range) => range.serialize());

      assert.equal(await env.project.setState([dirB]), true);
      assert.equal(await env.project.setState([dirA]), true);
      const restored = env.workspace.getActiveTextEditor();
      assert.deepEqual(restored.getSelectedBufferRange().serialize(), [
        [1, 1],
        [1, 3],
      ]);
      assert.equal(restored.getLastSelection().isReversed(), true);
      assert.deepEqual(
        restored.displayLayer.foldRangesSnapshot().map((range) => range.serialize()),
        folds,
      );
      assert.notEqual(restored.displayLayer, dockEditor.displayLayer);
      assert.notEqual(restored.selectionsMarkerLayer, dockEditor.selectionsMarkerLayer);
      await env.workspace.paneForItem(restored).destroyItem(restored, true);
      assert.equal(dockEditor.displayLayer.isDestroyed(), false);
      dockEditor.insertText("still editable");
      assert.ok(dockEditor.getText().includes("still editable"));
    });

    it("adopts another window's saved center without reusing a live dock's layer identities", async (testContext) => {
      fs.writeFileSync(fileB, "one\ntwo\nthree\nfour\nfive\n");
      const { buffer, dockEditor } = await addDockEditor(fileB);
      dockEditor.setCursorBufferPosition([0, 1]);
      const source = buildEnvironment();
      try {
        source.project.setPaths([dirB]);
        const editor = await source.workspace.open(fileB);
        assert.equal(editor.displayLayer.id, dockEditor.displayLayer.id);
        editor.setSelectedBufferRange([
          [1, 1],
          [1, 3],
        ]);
        editor.foldBufferRange([
          [2, 0],
          [4, 0],
        ]);
        const state = source.serialize({ isUnloading: true });
        const removePortableViews = (node) => {
          if (!node || typeof node !== "object") return;
          if (node.deserializer === "TextEditor") {
            delete node.viewState;
            delete node.foldedBufferRanges;
          }
          for (const child of Object.values(node)) removePortableViews(child);
        };
        removePortableViews(state.workspace);
        const stateKey = getWindowProjectStateKey(source.windowStateId, [dirB]);
        await source.stateStore.save(stateKey, state);
        await source.projectStateIndex.save(getProjectStateKey([dirB]), stateKey);
      } finally {
        source.stateStore.close();
        source.destroy();
      }
      testContext.mock.method(
        env.applicationDelegate,
        "reserveProjectStateAdoption",
        returns(Promise.resolve({ allowed: true, reservationId: null })),
      );

      assert.equal(await env.project.setState([dirB]), true);
      const restored = env.workspace.getActiveTextEditor();
      assert.equal(restored.getBuffer(), buffer);
      assert.deepEqual(restored.getSelectedBufferRange().serialize(), [
        [1, 1],
        [1, 3],
      ]);
      assert.equal(restored.isFoldedAtBufferRow(2), true);
      assert.notEqual(restored.displayLayer, dockEditor.displayLayer);
      assert.notEqual(restored.selectionsMarkerLayer, dockEditor.selectionsMarkerLayer);
      assert.deepEqual(dockEditor.getCursorBufferPosition().serialize(), [0, 1]);
      await env.workspace.paneForItem(restored).destroyItem(restored, true);
      assert.equal(dockEditor.displayLayer.isDestroyed(), false);
      assert.equal(dockEditor.selectionsMarkerLayer.isDestroyed(), false);
    });

    it("recovers the outgoing session if incoming project deserialization fails", async (testContext) => {
      await env.workspace.open(fileA);
      assert.equal(await env.project.setState([dirB]), true);
      const editor = await env.workspace.open(fileB);
      editor.setText("unsaved B");
      const projectFile = path.join(dirB, "project.json");
      env.config.resetProjectSettings(
        {
          "*": { editor: { tabLength: 7 } },
          ".source.js": { editor: { tabLength: 5 } },
        },
        projectFile,
      );
      const deserialize = env.project.deserialize.bind(env.project);
      let failed = false;
      testContext.mock.method(env.project, "deserialize", async (...args) => {
        await deserialize(...args);
        if (!failed) {
          failed = true;
          throw new Error("Incoming project failed");
        }
      });

      await assert.rejects(
        env.project.setState([dirA]),
        (error) => error instanceof Error && error.message === "Incoming project failed",
      );
      assert.deepEqual(env.project.getPaths(), [dirB]);
      assert.deepEqual(openPaths(env), [fileB]);
      assert.equal(env.workspace.getActiveTextEditor().getText(), "unsaved B");
      assert.equal(env.config.get("editor.tabLength"), 7);
      assert.equal(env.config.get("editor.tabLength", { scope: ["source.js"] }), 5);
      assert.equal(env.config.projectFile, projectFile);
    });

    it("preserves project configuration and both errors when incoming and outgoing restoration fail", async (testContext) => {
      await env.workspace.open(fileA);
      const projectFile = path.join(dirA, "project.json");
      env.config.resetProjectSettings(
        {
          "*": { editor: { tabLength: 7 } },
          ".source.js": { editor: { tabLength: 5 } },
        },
        projectFile,
      );
      testContext.mock.method(
        env,
        "loadProjectState",
        returns(Promise.resolve({ state: { project: { paths: [dirB] } }, reservationId: null })),
      );
      const incomingError = new Error("Incoming project restoration failed");
      const outgoingError = new Error("Outgoing project rollback failed");
      let restoration = 0;
      testContext.mock.method(env, "restoreStateIntoThisEnvironment", async () => {
        throw ++restoration === 1 ? incomingError : outgoingError;
      });
      let failure;

      await env.project.setState([dirB]).catch((error) => (failure = error));

      assert.equal(failure instanceof AggregateError, true);
      assert.deepEqual(failure.errors, [incomingError, outgoingError]);
      assert.equal(failure.errors[0], incomingError);
      assert.equal(failure.cause, incomingError);
      assert.equal(env.restoreStateIntoThisEnvironment.mock.callCount(), 2);
      assert.equal(env.config.get("editor.tabLength"), 7);
      assert.equal(env.config.get("editor.tabLength", { scope: ["source.js"] }), 5);
      assert.equal(env.config.projectFile, projectFile);
    });

    it("replaces inactive document recovery data when changing sessions", async () => {
      await env.workspace.open(fileA);
      env.packages.documentStates = { "inactive-package": { value: "saved A" } };
      assert.equal(await env.project.setState([dirB]), true);
      const windowPackageStates = { "inactive-package": { value: "current window" } };
      env.packages.documentStates = windowPackageStates;
      assert.equal(await env.project.setState([dirA]), true);
      assert.notEqual(env.packages.documentStates, windowPackageStates);
      assert.deepEqual(env.packages.getDocumentState("inactive-package"), { value: "saved A" });
    });

    it("restores package-owned documents across projects while preserving its live dock", async (testContext) => {
      const stateA = { documents: [{ filePath: fileA, text: "unsaved A" }] };
      const stateB = { documents: [{ filePath: fileB, text: "unsaved B" }] };
      const pack = addDocumentStatePackage(stateA);
      const dockItem = {
        element: document.createElement("div"),
        getTitle: () => "Live Package Panel",
        getURI: () => "lumine://project-state-package-panel",
        getDefaultLocation: () => "bottom",
      };
      await env.workspace.open(dockItem, { activatePane: false });
      env.workspace.getBottomDock().show();
      await env.workspace.open(fileA);
      const dockPane = env.workspace.paneForItem(dockItem);
      const activate = testContext.mock.method(env.packages, "activatePackage");

      assert.equal(await env.project.setState([dirB]), true);
      assert.ok(calledWith(pack.mainModule.restoreSessionState, {}));
      assert.deepEqual(pack.mainModule.state, {});
      pack.mainModule.state = stateB;
      await env.workspace.open(fileB);
      const windowStates = { "inactive-package": { value: "window" } };
      env.packages.documentStates = windowStates;
      const deserializeWorkspace = env.workspace.deserialize.bind(env.workspace);
      testContext.mock.method(env.workspace, "deserialize", (...args) => {
        assert.deepEqual(pack.mainModule.state, stateA);
        return deserializeWorkspace(...args);
      });

      assert.equal(await env.project.setState([dirA]), true);
      assert.ok(calledWith(pack.mainModule.restoreSessionState, stateA));
      assert.deepEqual(pack.mainModule.state, stateA);
      assert.equal(env.packages.getActivePackage(pack.name), pack);
      assert.ok(!(activate.mock.callCount() > 0));
      assert.notEqual(env.packages.documentStates, windowStates);
      assert.equal(env.packages.getDocumentState("inactive-package"), undefined);
      assert.equal(env.workspace.paneForItem(dockItem), dockPane);
      assert.equal(dockPane.getActiveItem(), dockItem);
      assert.equal(env.workspace.getBottomDock().isVisible(), true);
      assert.deepEqual(openPaths(env), [fileA]);
    });

    it("rolls active package state back when an incoming restore hook rejects", async () => {
      const stateA = { documents: [{ filePath: fileA, text: "unsaved A" }] };
      const stateB = { documents: [{ filePath: fileB, text: "unsaved B" }] };
      const pack = addDocumentStatePackage(stateA);
      await env.workspace.open(fileA);
      assert.equal(await env.project.setState([dirB]), true);
      pack.mainModule.state = stateB;
      await env.workspace.open(fileB);
      let rejectIncoming = true;
      pack.mainModule.restoreSessionState.mock.mockImplementation(function (state) {
        this.state = structuredClone(state);
        if (rejectIncoming) {
          rejectIncoming = false;
          throw new Error("Package state restoration failed");
        }
      });

      await assert.rejects(
        env.project.setState([dirA]),
        (error) => error instanceof Error && error.message === "Package state restoration failed",
      );
      assert.deepEqual(pack.mainModule.restoreSessionState.mock.calls.at(-1).arguments, [stateB]);
      assert.deepEqual(pack.mainModule.state, stateB);
      assert.equal(env.packages.getActivePackage(pack.name), pack);
      assert.deepEqual(env.project.getPaths(), [dirB]);
      assert.deepEqual(openPaths(env), [fileB]);
    });
  });

  describe("::unloadEditorWindow()", () => {
    it("saves the BlobStore so it can be loaded after reload", (testContext) => {
      const configDirPath = temp.mkdirSync("lumine-spec-environment");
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

  describe("::startEditorWindow()", () => {
    let environment;

    const buildEnvironment = ({
      initialProjectRoots,
      hasOpenFiles = false,
      state = null,
      clearWindowState = false,
    }) => {
      const loadSettings = {
        ...lumine.applicationDelegate.getWindowLoadSettings(),
        initialProjectRoots,
        hasOpenFiles,
        safeMode: true,
        clearWindowState,
      };
      mock.method(lumine.applicationDelegate, "getWindowLoadSettings", returns(loadSettings));

      environment = new Environment({
        applicationDelegate: lumine.applicationDelegate,
        enablePersistence: false,
        updateProcessEnv: () => Promise.resolve(),
      });
      environment.initialize({
        window,
        document: document.implementation.createHTMLDocument(),
      });
      mock.method(environment, "loadState", returns(Promise.resolve(state)));
      mock.method(environment, "displayWindow", returns(Promise.resolve()));
      mock.method(environment.packages, "loadPackages", () => {});
      mock.method(environment.history, "loadState", returns(Promise.resolve()));
      mock.method(environment, "openInitialEmptyEditorIfNecessary", () => {});
      return environment;
    };

    afterEach(() => environment?.destroy());

    it("keeps a partial restore out of automatic saves, project switches and native close", async (testContext) => {
      const env = buildEnvironment({ initialProjectRoots: [] });
      env.saveStateDebounceInterval = 5;
      const restoring = Promise.withResolvers();
      const release = Promise.withResolvers();
      testContext.mock.method(env.packages, "activate", async () => {});
      testContext.mock.method(env, "deserialize", () => {
        restoring.resolve();
        return release.promise;
      });
      const write = testContext.mock.method(env, "persistState", async () => {});
      const opening = env.startEditorWindow();
      try {
        await restoring.promise;
        env.document.dispatchEvent(new KeyboardEvent("keydown"));
        await wait(25);
        assert.equal(await env.prepareToUnloadEditorWindow({ id: "partial" }), false);
        await assert.rejects(env.saveState(), { code: "ABORT_ERR" });
        await assert.rejects(
          env.project.setState([require("node:path").resolve(__dirname, "../../spec")]),
          { code: "ABORT_ERR" },
        );
        assert.ok(!(write.mock.callCount() > 0));
      } finally {
        release.resolve();
        await opening;
      }
      await conditionPromise(() => write.mock.callCount() === 1, "the deferred checkpoint");
    });

    for (const alreadyInitialized of [false, true]) {
      const initialization = alreadyInitialized ? "already initialized" : "initialized at startup";
      it(`restores a package ${initialization} once before activation`, async (testContext) => {
        const name = "package-with-serialization";
        const recovered = { someNumber: 40 };
        const env = buildEnvironment({
          initialProjectRoots: [],
          state: { documentStates: { [name]: recovered } },
        });
        const pack = env.packages.loadPackage(
          path.join(__dirname, "../../spec", "fixtures", "packages", name),
        );
        pack.requireMainModule();
        const main = (pack.mainModule = {
          ...pack.mainModule,
          activate() {
            assert.equal(this.someNumber, 40);
            this.someNumber += 2;
          },
        });
        if (alreadyInitialized) pack.initializeForExternalUse("preloaded package");
        const restore = testContext.mock.method(main, "restoreSessionState");
        env.packages.loadPackages.mock.mockImplementation(() =>
          pack.initializeForExternalUse("initial package bootstrap"),
        );

        await env.startEditorWindow();

        assert.deepEqual(
          restore.mock.calls.map((call) => call.arguments),
          [[recovered]],
        );
        assert.notEqual(restore.mock.calls.at(0).arguments[0], recovered);
        assert.equal(main.someNumber, 42);

        restore.mock.resetCalls();
        await env.deserialize({ documentStates: { [name]: { someNumber: 17 } } });
        assert.deepEqual(
          restore.mock.calls.map((call) => call.arguments),
          [[{ someNumber: 17 }]],
        );
        assert.equal(main.someNumber, 17);
      });
    }

    it("adds launch roots before packages activate and does not announce them twice", async (testContext) => {
      const projectRoot = temp.mkdirSync("startup-project-");
      const env = buildEnvironment({ initialProjectRoots: [projectRoot] });
      testContext.mock.method(env.packages, "activate", async () => {
        assert.deepEqual(env.project.getPaths(), [projectRoot]);
        await Promise.resolve();
      });

      await env.startEditorWindow();

      const didChangePaths = testContext.mock.fn();
      const subscription = env.project.onDidChangePaths(didChangePaths);
      await env.openLocations([{ pathToOpen: projectRoot, isDirectory: true }]);
      subscription.dispose();

      assert.ok(env.packages.activate.mock.callCount() > 0);
      assert.ok(!(didChangePaths.mock.callCount() > 0));
    });

    it("keeps restored project order and appends launch roots before opening docks", async (testContext) => {
      const firstRestoredRoot = temp.mkdirSync("startup-restored-first-");
      const secondRestoredRoot = temp.mkdirSync("startup-restored-second-");
      const addedRoot = temp.mkdirSync("startup-added-");
      const env = buildEnvironment({
        initialProjectRoots: [secondRestoredRoot, addedRoot, firstRestoredRoot],
        state: {
          project: {
            buffers: [],
            paths: [firstRestoredRoot, secondRestoredRoot],
          },
        },
      });
      testContext.mock.method(env.packages, "activate", async () => {
        assert.deepEqual(env.project.getPaths(), [
          secondRestoredRoot,
          addedRoot,
          firstRestoredRoot,
        ]);
        await Promise.resolve();
      });
      testContext.mock.method(env.workspace, "openDefaultDockItems", async () => {
        assert.deepEqual(env.project.getPaths(), [
          firstRestoredRoot,
          secondRestoredRoot,
          addedRoot,
        ]);
      });

      await env.startEditorWindow();

      assert.ok(env.packages.activate.mock.callCount() > 0);
      assert.ok(env.workspace.openDefaultDockItems.mock.callCount() > 0);
      assert.deepEqual(env.project.getPaths(), [firstRestoredRoot, secondRestoredRoot, addedRoot]);
    });

    it("restores launch roots before opening docks when saved project paths are empty", async (testContext) => {
      const projectRoot = temp.mkdirSync("startup-empty-saved-project-");
      const env = buildEnvironment({
        initialProjectRoots: [projectRoot],
        state: { project: { buffers: [], paths: [] } },
      });
      testContext.mock.method(env.packages, "activate", async () => {});
      testContext.mock.method(env.workspace, "openDefaultDockItems", async () => {
        assert.deepEqual(env.project.getPaths(), [projectRoot]);
      });
      const endInitialDockRestore = env.workspace.endInitialDockRestore.bind(env.workspace);
      testContext.mock.method(env.workspace, "endInitialDockRestore", () => {
        assert.deepEqual(env.project.getPaths(), [projectRoot]);
        endInitialDockRestore();
      });

      await env.startEditorWindow();

      assert.ok(env.workspace.openDefaultDockItems.mock.callCount() > 0);
      assert.ok(env.workspace.endInitialDockRestore.mock.callCount() > 0);
      const didChangePaths = testContext.mock.fn();
      const subscription = env.project.onDidChangePaths(didChangePaths);
      try {
        await env.openLocations([{ pathToOpen: projectRoot, isDirectory: true }]);
      } finally {
        subscription.dispose();
      }
      assert.deepEqual(env.project.getPaths(), [projectRoot]);
      assert.ok(!(didChangePaths.mock.callCount() > 0));
    });

    it("ignores a missing launch root without opening its parent or aborting startup", async (testContext) => {
      const parent = temp.mkdirSync("startup-missing-parent-");
      const missingRoot = path.join(parent, "missing");
      const env = buildEnvironment({ initialProjectRoots: [missingRoot] });
      testContext.mock.method(env.packages, "activate", async () => {
        assert.deepEqual(env.project.getPaths(), []);
        await Promise.resolve();
      });

      await env.startEditorWindow();

      assert.ok(env.packages.activate.mock.callCount() > 0);
      assert.deepEqual(env.project.getPaths(), []);
    });

    it("restores an empty saved window while grammar discovery is pending", async (testContext) => {
      const state = {
        workspace: {
          paneContainers: {
            center: { main: { root: { deserializer: "Pane", items: [] } }, windows: [] },
          },
        },
      };
      const env = buildEnvironment({ initialProjectRoots: [], state });
      testContext.mock.method(env.window, "isSafeMode", () => true);
      const restore = testContext.mock.method(env.workspace, "deserialize", () => {});
      const grammar = Promise.withResolvers();
      testContext.mock.method(env.packages, "activate", returns(grammar.promise));
      testContext.mock.method(
        env.packages,
        "getPendingInitialActivation",
        returns(grammar.promise),
      );
      const shell = Promise.withResolvers();
      testContext.mock.method(env.packages, "getInitialShellReadiness", returns(shell.promise));
      const opened = testContext.mock.method(env.workspace, "openDefaultDockItems", async () => {});
      const start = env.startEditorWindow();
      try {
        assert.ok(!(opened.mock.callCount() > 0));
        shell.resolve();
        await start;
        assert.equal(restore.mock.callCount(), 1);
        assert.equal(opened.mock.callCount(), 1);
      } finally {
        grammar.resolve();
      }
    });

    it("keeps pane item deserialization behind document readiness", async (testContext) => {
      const state = { workspace: null };
      const env = buildEnvironment({ initialProjectRoots: [], state });
      testContext.mock.method(env.window, "isSafeMode", () => true);
      state.workspace = env.workspace.serialize();
      state.workspace.paneContainers.center.main.root.items.push({ deserializer: "PackageView" });
      const grammar = Promise.withResolvers();
      testContext.mock.method(env.packages, "activate", returns(grammar.promise));
      testContext.mock.method(env.packages, "getInitialShellReadiness", async () => {});
      const documentReadiness = testContext.mock.method(
        env.packages,
        "getPendingInitialActivation",
        returns(grammar.promise),
      );
      const deserialize = testContext.mock.method(env.workspace, "deserialize", () => {});
      const start = env.startEditorWindow();
      try {
        await conditionPromise(() => documentReadiness.mock.callCount() > 0);
        assert.ok(!(deserialize.mock.callCount() > 0));
      } finally {
        grammar.resolve();
        await start;
      }
      assert.equal(deserialize.mock.callCount(), 1);
    });

    it("holds the initial dock restore open through activation and deserialization", async (testContext) => {
      const workspaceState = { paneContainers: {} };
      const env = buildEnvironment({
        initialProjectRoots: [],
        state: { workspace: workspaceState },
      });
      testContext.mock.method(env.workspace, "beginInitialDockRestore");
      testContext.mock.method(env.workspace, "endInitialDockRestore");
      testContext.mock.method(env.packages, "activate", async () => {
        assert.ok(calledWith(env.workspace.beginInitialDockRestore, workspaceState));
        assert.ok(!(env.workspace.endInitialDockRestore.mock.callCount() > 0));
      });
      testContext.mock.method(env, "deserialize", async () => {
        assert.ok(!(env.workspace.endInitialDockRestore.mock.callCount() > 0));
      });
      testContext.mock.method(env.workspace, "openDefaultDockItems", async () => {
        assert.ok(env.deserialize.mock.callCount() > 0);
        assert.ok(!(env.workspace.endInitialDockRestore.mock.callCount() > 0));
      });

      await env.startEditorWindow();

      assert.ok(env.packages.activate.mock.callCount() > 0);
      assert.ok(env.deserialize.mock.callCount() > 0);
      assert.ok(env.workspace.openDefaultDockItems.mock.callCount() > 0);
      assert.ok(env.workspace.endInitialDockRestore.mock.callCount() > 0);
    });

    it("reserves default dock geometry before awaiting package resources or painting center", async (testContext) => {
      const env = buildEnvironment({
        initialProjectRoots: [temp.mkdirSync("reserved-dock-project-")],
        hasOpenFiles: true,
      });
      env.document = document;
      const element = env.workspace.getElement();
      element.style.cssText = "position:fixed;inset:0;width:1000px;height:600px;";
      const item = {
        element: document.createElement("div"),
        getTitle: () => "Reserved default panel",
        getURI: () => "lumine://reserved-startup-panel",
        getDefaultLocation: () => "left",
        getDefaultVisibility: () => "project-or-empty",
        getPreferredWidth: () => 233,
      };
      let release, entered;
      const resources = new Promise((resolve) => (release = resolve));
      const bootstrapped = new Promise((resolve) => (entered = resolve));
      testContext.mock.method(env.packages, "activate", () => {
        env.workspace.addDefaultDockItem(() => item);
        entered();
        return resources;
      });

      const starting = env.startEditorWindow();
      let initialCenter;
      try {
        await bootstrapped;
        attachToDOM(element);
        await new Promise(requestAnimationFrame);
        const dock = env.workspace.getLeftDock();
        assert.equal(dock.isVisible(), true);
        assert.equal(dock.getElement().getBoundingClientRect().width, 233);
        assert.equal(env.workspace.paneForItem(item), undefined);
        initialCenter = env.workspace
          .getCenter()
          .paneContainer.getElement()
          .getBoundingClientRect();
        assert.ok(initialCenter.width > 0);
      } finally {
        release();
        await starting;
      }

      await new Promise(requestAnimationFrame);
      const finalCenter = env.workspace
        .getCenter()
        .paneContainer.getElement()
        .getBoundingClientRect();
      assert.equal(finalCenter.left, initialCenter.left);
      assert.equal(finalCenter.width, initialCenter.width);
      assert.equal(env.workspace.getLeftDock().getElement().getBoundingClientRect().width, 233);
      assert.equal(env.workspace.getLeftDock().getActivePaneItem(), item);
    });

    for (const [launch, hasProject, hasOpenFiles, visible] of [
      ["a project", true, false, true],
      ["a project with an initial file", true, true, true],
      ["only an initial file", false, true, false],
      ["an empty window", false, false, true],
    ]) {
      it(`resolves default dock visibility when starting ${launch}`, async (testContext) => {
        const env = buildEnvironment({
          initialProjectRoots: hasProject ? [temp.mkdirSync("default-dock-project-")] : [],
          hasOpenFiles,
        });
        const item = {
          element: document.createElement("div"),
          getTitle: () => "Default panel",
          getURI: () => "lumine://default-startup-panel",
          getDefaultLocation: () => "left",
          getDefaultVisibility: () => "project-or-empty",
        };
        testContext.mock.method(env.packages, "activate", async () => {
          env.workspace.addDefaultDockItem(() => item);
        });

        await env.startEditorWindow();

        assert.equal(env.workspace.getLeftDock().isVisible(), visible);
        assert.equal(Boolean(env.workspace.paneForItem(item)), visible);
      });
    }

    it("clears private states and the project index together", async (testContext) => {
      const env = buildEnvironment({ initialProjectRoots: [], clearWindowState: true });
      testContext.mock.method(env.stateStore, "clear", returns(Promise.resolve()));
      testContext.mock.method(env.projectStateIndex, "clear", returns(Promise.resolve()));

      await env.startEditorWindow();

      assert.ok(env.stateStore.clear.mock.callCount() > 0);
      assert.ok(env.projectStateIndex.clear.mock.callCount() > 0);
    });
  });

  describe("environment lifecycle cleanup", () => {
    let environment;

    beforeEach(() => {
      environment = new Environment({
        applicationDelegate: lumine.applicationDelegate,
        clipboard: new Clipboard(),
      });
      const { resourcePath, devMode } = environment.applicationDelegate.getWindowLoadSettings();
      environment.configDirPath = lumine.getConfigDirPath();
      environment.initialStyleElements = environment.styles.getSnapshot();
      environment.keymaps.resourcePath = resourcePath;
      environment.keymaps.devMode = devMode;
      environment.menu.resourcePath = resourcePath;
      environment.contextMenu.initialize({ resourcePath, devMode });
      environment.workspace.initialize({ configDirPath: environment.configDirPath });
    });

    afterEach(() => environment.destroy());

    it("waits for a surviving window operation before resetting packages or main panes", async (testContext) => {
      const workspace = environment.workspace;
      const main = workspace.getMainWindow();
      const pane = workspace.getActivePane();
      const editor = await workspace.open();
      let release, entered;
      const gate = new Promise((resolve) => (release = resolve));
      const started = new Promise((resolve) => (entered = resolve));
      const operation = workspace.runWindowOperation([main], async () => {
        entered();
        await gate;
        // The cleanup gate excludes new external operations, while the existing
        // owner is still allowed to finish its synchronous mutation phase.
        workspace.runWindowMutation(() => pane.moveItem(editor, 0));
      });
      await started;
      const packages = testContext.mock.method(environment.packages, "reset");
      const resetWorkspace = testContext.mock.method(workspace, "reset");
      const resetting = environment.reset();
      try {
        await flushMicrotasks();
        assert.ok(!(packages.mock.callCount() > 0));
        assert.ok(!(resetWorkspace.mock.callCount() > 0));
        assert.equal(pane.isDestroyed(), false);
        await assert.rejects(
          workspace.runWindowOperation([main], () => {}),
          (error) =>
            error instanceof Error &&
            error.message === "The workspace windows are preparing to unload.",
        );
      } finally {
        release();
        await operation;
        await resetting;
      }
      assert.ok(packages.mock.callCount() > 0);
      assert.ok(resetWorkspace.mock.callCount() > 0);
      assert.equal(pane.isDestroyed(), true);
      assert.ok(workspace.windowOperations.size === 0);
      assert.equal(workspace.windowLifecycleChanging, false);
    });

    it("releases the reset window barrier when package cleanup rejects and permits another operation", async (testContext) => {
      const workspace = environment.workspace;
      const failure = new Error("Held reset failure");
      testContext.mock.method(environment.packages, "reset", rejectsWith(failure));
      await assert.rejects(environment.reset(), matchesError(failure));
      assert.equal(workspace.windowLifecycleChanging, false);
      await assert.deepEqual(
        await workspace.runWindowOperation([workspace.getMainWindow()], () => "ready"),
        "ready",
      );
    });

    it("disconnects presentation observers and pending frames when the environment is destroyed", (testContext) => {
      const root = document.createElement("div");
      attachToDOM(root);
      environment.views.addWindowParticipant(root, {});
      const views = environment.views;
      const observer = views.participantObservers.get(document);
      const disconnect = testContext.mock.method(observer, "disconnect");
      const update = testContext.mock.fn();
      views.updateDocument(update);
      environment.destroy();
      assert.ok(disconnect.mock.callCount() > 0);
      assert.ok(views.participantObservers.size === 0);
      views.performDocumentUpdate();
      assert.ok(!(update.mock.callCount() > 0));
      root.remove();
    });

    it("resets the workspace, project, editor factory and registries after package reset rejects, then permits retry", async (testContext) => {
      const editor = await environment.workspace.open();
      const buffer = editor.getBuffer();
      const previousPane = environment.workspace.getCenter().getActivePane();
      environment.pathsWithWaitSessions.add("previous-session");
      const failure = Object.freeze(new Error("Package reset failed"));
      const packageReset = testContext.mock.method(
        environment.packages,
        "reset",
        rejectsWith(failure),
      );
      const factory = testContext.mock.method(environment.textEditorFactory, "clear");
      const editors = testContext.mock.method(environment.textEditors, "clear");
      const attach = testContext.mock.method(environment.repositories, "attachWorkspace");
      const providers = testContext.mock.method(environment.repositories, "consumeServices");
      const icons = testContext.mock.method(environment.icons, "clear");
      const views = testContext.mock.method(environment.views, "clear");

      await assert.rejects(environment.reset(), matchesError(failure));

      assert.equal(previousPane.isDestroyed(), true);
      assert.equal(editor.isDestroyed(), true);
      assert.equal(buffer.isDestroyed(), true);
      assert.deepEqual(environment.workspace.getPaneItems(), []);
      assert.deepEqual(environment.project.getBuffers(), []);
      assert.deepEqual(environment.project.getPaths(), []);
      assert.ok(environment.textEditorFactory.managedEditors.size === 0);
      assert.deepEqual(environment.textEditors.getEditors(), []);
      for (const stage of [factory, editors, attach, providers, icons, views]) {
        assert.ok(stage.mock.callCount() > 0);
      }
      assert.ok(environment.pathsWithWaitSessions.size === 0);
      assert.equal(await environment.project.setState([]), false);

      packageReset.mock.restore();
      const currentEditor = await environment.workspace.open();
      await environment.reset();
      assert.equal(currentEditor.isDestroyed(), true);
      assert.deepEqual(environment.workspace.getPaneItems(), []);
      assert.deepEqual(environment.project.getBuffers(), []);
    });

    it("retains errors from early and late reset stages while still running final cleanup", async (testContext) => {
      const first = Object.freeze(new Error("Theme cleanup failed"));
      const second = new Error("First package reset failure");
      const third = new Error("Second package reset failure");
      const last = new Error("Workspace reset callback failed");
      const stopObserving = environment.themes.stopObservingThemeChanges.bind(environment.themes);
      const themes = testContext.mock.method(
        environment.themes,
        "stopObservingThemeChanges",
        () => {
          stopObserving();
          throw first;
        },
      );
      testContext.mock.method(
        environment.packages,
        "reset",
        rejectsWith(combineLifecycleErrors([second, third], "Package reset failed")),
      );
      const resetWorkspace = environment.workspace.reset.bind(environment.workspace);
      testContext.mock.method(environment.workspace, "reset", (...args) => {
        resetWorkspace(...args);
        throw last;
      });
      const views = testContext.mock.method(environment.views, "clear");
      const paste = testContext.mock.method(environment.pasteProviders, "clear");
      environment.pathsWithWaitSessions.add("previous-session");
      const failure = await environment.reset().catch((error) => error);
      themes.mock.restore();

      assert.equal(failure instanceof AggregateError, true);
      assert.deepEqual(failure.errors, [first, second, third, last]);
      assert.equal(failure.cause, first);
      assert.ok(views.mock.callCount() > 0);
      assert.ok(paste.mock.callCount() > 0);
      assert.ok(environment.pathsWithWaitSessions.size === 0);
      assert.equal(await environment.project.setState([]), false);
    });

    it("does not resume reset stages or revive models after destruction during package reset", async (testContext) => {
      let started, finishReset;
      const entered = new Promise((resolve) => (started = resolve));
      const pending = new Promise((resolve) => (finishReset = resolve));
      testContext.mock.method(environment.packages, "reset", () => {
        started();
        return pending;
      });
      const workspace = environment.workspace;
      const project = environment.project;
      const factory = environment.textEditorFactory;
      const resetWorkspace = testContext.mock.method(workspace, "reset");
      const resetProject = testContext.mock.method(project, "reset");
      const clearFactory = testContext.mock.method(factory, "clear");
      const reset = environment.reset().catch((error) => error);
      await entered;
      environment.destroy();
      finishReset();

      assert.equal((await reset).code, "ABORT_ERR");
      assert.ok(!(resetWorkspace.mock.callCount() > 0));
      assert.ok(!(resetProject.mock.callCount() > 0));
      assert.ok(!(clearFactory.mock.callCount() > 0));
      assert.equal(workspace.isDestroyed(), true);
      assert.equal(project.isDestroyed(), true);
      assert.equal(factory.destroyed, true);
      assert.equal(environment.workspace, null);
      assert.equal(environment.project, null);
      await assert.rejects(
        environment.reset(),
        (error) => error instanceof Error && error.message === "Environment reset was cancelled",
      );
    });

    for (const failDisposables of [false, true]) {
      it(`destroys every owned surface after a reentrant will-destroy failure${failDisposables ? " and composite cleanup failure" : ""}`, async (testContext) => {
        const editor = await environment.workspace.open();
        const buffer = editor.getBuffer();
        const workspace = environment.workspace;
        const project = environment.project;
        const factory = environment.textEditorFactory;
        const registry = environment.repositories;
        const primary = Object.freeze(new Error("Will-destroy callback failed"));
        const cleanup = new Error("Subscription cleanup failed");
        const willDestroy = testContext.mock.fn(() => {
          assert.equal(environment.workspace, workspace);
          assert.equal(environment.project, project);
          environment.destroy();
          throw primary;
        });
        environment.emitter.on("will-destroy", willDestroy);
        if (failDisposables) {
          environment.disposables.add(
            new Disposable(() => {
              throw cleanup;
            }),
          );
        }
        const remaining = testContext.mock.fn();
        environment.disposables.add(new Disposable(remaining));
        const stages = [
          testContext.mock.method(workspace, "destroy"),
          testContext.mock.method(project, "destroy"),
          testContext.mock.method(factory, "destroy"),
          testContext.mock.method(registry, "destroy"),
          testContext.mock.method(environment.fileWatchClient, "close"),
          testContext.mock.method(environment.stateStore, "close"),
          testContext.mock.method(environment.projectStateIndex, "close"),
          testContext.mock.method(environment, "uninstallWindowEventHandler"),
        ];
        let failure;
        try {
          environment.destroy();
        } catch (error) {
          failure = error;
        }

        if (failDisposables) {
          assert.equal(failure instanceof AggregateError, true);
          assert.deepEqual(failure.errors, [primary, cleanup]);
          assert.equal(failure.cause, primary);
        } else {
          assert.equal(failure, primary);
        }
        assert.equal(willDestroy.mock.callCount(), 1);
        assert.equal(remaining.mock.callCount(), 1);
        assert.equal(editor.isDestroyed(), true);
        assert.equal(buffer.isDestroyed(), true);
        assert.equal(workspace.isDestroyed(), true);
        assert.equal(project.isDestroyed(), true);
        assert.equal(factory.destroyed, true);
        assert.equal(registry.destroyed, true);
        assert.equal(environment.workspace, null);
        assert.equal(environment.project, null);
        assert.equal(environment.isDestroying, true);
        assert.doesNotThrow(() => environment.destroy());
        for (const stage of stages) assert.equal(stage.mock.callCount(), 1);
      });
    }
  });

  describe("::destroy()", () => {
    it("does not throw exceptions when unsubscribing from ipc events (regression)", async (testContext) => {
      const fakeDocument = {
        addEventListener() {},
        removeEventListener() {},
        head: document.createElement("head"),
        body: document.createElement("body"),
      };
      const lumineEnvironment = new Environment({
        applicationDelegate: lumine.applicationDelegate,
      });
      lumineEnvironment.initialize({ window, document: fakeDocument });
      testContext.mock.method(
        lumineEnvironment.packages,
        "loadPackages",
        returns(Promise.resolve()),
      );
      testContext.mock.method(lumineEnvironment.packages, "activate", () => Promise.resolve());
      testContext.mock.method(lumineEnvironment, "displayWindow", returns(Promise.resolve()));
      await lumineEnvironment.startEditorWindow();
      const themeManager = lumineEnvironment.themes;
      testContext.mock.method(themeManager, "destroy");
      lumineEnvironment.unloadEditorWindow();
      lumineEnvironment.destroy();
      assert.ok(themeManager.destroy.mock.callCount() > 0);
      assert.equal(lumineEnvironment.themes, null);
    });
  });

  describe("RuntimeService::whenShellEnvironmentLoaded()", () => {
    let lumineEnvironment, envLoaded;

    beforeEach(() => {
      let resolvePromise = null;
      const promise = new Promise((resolve) => {
        resolvePromise = resolve;
      });
      envLoaded = () => {
        resolvePromise();
        return promise;
      };
      lumineEnvironment = new Environment({
        applicationDelegate: lumine.applicationDelegate,
        updateProcessEnv() {
          return promise;
        },
      });
      lumineEnvironment.initialize({ window, document });
    });

    afterEach(() => lumineEnvironment.destroy());

    it("is triggered once the shell environment is loaded", async () => {
      const loaded = lumineEnvironment.runtime.whenShellEnvironmentLoaded();
      lumineEnvironment.updateProcessEnvAndTriggerHooks();
      await envLoaded();
      await loaded;
    });

    it("resolves immediately if the shell environment is already loaded", async () => {
      lumineEnvironment.updateProcessEnvAndTriggerHooks();
      await envLoaded();
      await lumineEnvironment.runtime.whenShellEnvironmentLoaded();
    });

    it("does not report shell-hook readiness before activated packages are ready", async (testContext) => {
      let resolveActivation;
      const activation = new Promise((resolve) => (resolveActivation = resolve));
      testContext.mock.method(lumineEnvironment.hooks, "trigger", returns(activation));
      let ready = false;

      const update = lumineEnvironment.updateProcessEnvAndTriggerHooks().then(() => (ready = true));
      await envLoaded();
      await Promise.resolve();

      assert.ok(calledWith(lumineEnvironment.hooks.trigger, "core:loaded-shell-environment"));
      assert.equal(ready, false);

      resolveActivation();
      await update;
      assert.equal(ready, true);
    });
  });

  describe("WindowService::whenLoaded()", () => {
    let lumineEnvironment;

    beforeEach(() => {
      lumineEnvironment = new Environment({
        applicationDelegate: lumine.applicationDelegate,
      });
      lumineEnvironment.initialize({ window, document });
    });

    afterEach(() => lumineEnvironment.destroy());

    it("resolves once the window load time is recorded", async () => {
      const loaded = lumineEnvironment.window.whenLoaded();
      lumineEnvironment.setWindowLoadTime(42);
      assert.equal(await loaded, 42);
      assert.equal(lumineEnvironment.window.getLoadTime(), 42);
    });

    it("resolves immediately if the window has already loaded", async () => {
      lumineEnvironment.setWindowLoadTime(42);
      assert.equal(await lumineEnvironment.window.whenLoaded(), 42);
    });
  });

  describe("::openLocations(locations)", () => {
    beforeEach(() => {
      lumine.project.setPaths([]);
    });

    describe("when there is no saved state", () => {
      beforeEach((testContext) => {
        testContext.mock.method(
          lumine,
          "loadProjectState",
          returns(Promise.resolve({ state: null, reservationId: null })),
        );
      });

      describe("when the opened path exists", () => {
        it("opens a file", async () => {
          const pathToOpen = require("node:path").resolve(
            __dirname,
            "../../spec",
            "fixtures/sample.js",
          );
          await lumine.openLocations([{ pathToOpen, exists: true, isFile: true }]);
          assert.deepEqual(lumine.project.getPaths(), []);
        });

        it("preserves an explicit startup opener over the automatic viewer", async (testContext) => {
          const pathToOpen = require("node:path").resolve(
            __dirname,
            "../../spec",
            "fixtures/sample.js",
          );
          const openViewer = testContext.mock.fn();
          const registration = lumine.workspace.addPathOpener({
            id: "startup-viewer",
            label: "Startup Viewer",
            canOpen: (uri) => uri === pathToOpen,
            open: openViewer,
          });
          try {
            await lumine.openLocations([{ pathToOpen, opener: "text-editor" }]);
            assert.ok(!(openViewer.mock.callCount() > 0));
            assert.equal(lumine.workspace.getActiveTextEditor().getPath(), pathToOpen);
          } finally {
            registration.dispose();
          }
        });

        it("opens a directory as a project folder", async () => {
          const pathToOpen = require("node:path").resolve(__dirname, "../../spec");
          await lumine.openLocations([{ pathToOpen, exists: true, isDirectory: true }]);
          assert.deepEqual(
            lumine.workspace.getTextEditors().map((e) => e.getPath()),
            [],
          );
          assert.deepEqual(lumine.project.getPaths(), [pathToOpen]);
        });
      });

      describe("when the opened path does not exist", () => {
        it("opens it as a new file", async () => {
          const pathToOpen = path.join(__dirname, "../../spec", "this-path-does-not-exist.txt");
          await lumine.openLocations([{ pathToOpen, exists: false }]);
          assert.deepEqual(
            lumine.workspace.getTextEditors().map((e) => e.getPath()),
            [pathToOpen],
          );
          assert.deepEqual(lumine.project.getPaths(), []);
        });

        it("may be required to be an existing directory", async (testContext) => {
          testContext.mock.method(lumine.notifications, "addWarning", () => {});

          const nonExistent = path.join(__dirname, "../../spec", "no");
          const existingFile = require("node:path").resolve(
            __dirname,
            "../../spec",
            "fixtures/sample.js",
          );
          const existingDir = path.join(__dirname, "../../spec", "fixtures");

          await lumine.openLocations([
            { pathToOpen: nonExistent, isDirectory: true },
            { pathToOpen: existingFile, isDirectory: true },
            { pathToOpen: existingDir, isDirectory: true },
          ]);

          assert.deepEqual(lumine.workspace.getTextEditors(), []);
          assert.deepEqual(lumine.project.getPaths(), [existingDir]);

          assert.ok(lumine.notifications.addWarning.mock.callCount() > 0);
          assert.deepEqual(
            lumine.notifications.addWarning.mock.calls.at(-1).arguments[0],
            "Unable to open project folders",
          );

          assert.partialDeepStrictEqual(
            lumine.notifications.addWarning.mock.calls.at(-1).arguments[1],
            {
              detail: `Path: ${nonExistent}\nPath: ${existingFile}`,
              description: "The directories do not exist.",
              dismissable: true,
            },
          );
          const buttons = lumine.notifications.addWarning.mock.calls.at(-1).arguments[1].buttons;
          for (const text of ["Remove all", "Skip for now"])
            assert.equal(
              buttons.some(
                (button) => button.text === text && typeof button.onDidClick === "function",
              ),
              true,
            );
        });
      });

      describe("when more files are opened at once than `core.maxTextEditors` allows", () => {
        const locations = (count) =>
          Array.from({ length: count }, (_, index) => ({
            pathToOpen: path.join(__dirname, "../../spec", "fixtures", "dir", `file-${index}.txt`),
            exists: false,
          }));

        it("opens up to the limit and reports the rest as unopened", async (testContext) => {
          lumine.config.set("core.maxTextEditors", 3);
          testContext.mock.method(lumine.notifications, "addWarning", () => {});

          await lumine.openLocations(locations(7));

          assert.equal(lumine.workspace.getTextEditors().length, 3);
          assert.ok(lumine.notifications.addWarning.mock.callCount() > 0);
          assert.equal(
            lumine.notifications.addWarning.mock.calls.at(-1).arguments[0],
            "Opened 3 of 7 files",
          );
          assert.ok(
            lumine.notifications.addWarning.mock.calls
              .at(-1)
              .arguments[1].description.includes("core.maxTextEditors"),
          );
        });

        it("offers to open the ones it left alone", async (testContext) => {
          lumine.config.set("core.maxTextEditors", 2);
          testContext.mock.method(lumine.notifications, "addWarning", () => {});

          await lumine.openLocations(locations(5));
          assert.equal(lumine.workspace.getTextEditors().length, 2);

          const [button] = lumine.notifications.addWarning.mock.calls.at(-1).arguments[1].buttons;
          assert.equal(button.text, "Open the other 3 anyway");
          await button.onDidClick();

          assert.equal(lumine.workspace.getTextEditors().length, 5);
        });

        it("counts items already in the workspace center", async () => {
          lumine.config.set("core.maxTextEditors", 4);
          await lumine.workspace.open(path.join(__dirname, "../../spec", "fixtures", "sample.js"));
          assert.equal(lumine.workspace.getCenter().getPaneItems().length, 1);

          await lumine.openLocations(locations(6));

          assert.equal(lumine.workspace.getCenter().getPaneItems().length, 4);
        });

        it("never limits a single file, so a deliberate open always lands", async () => {
          lumine.config.set("core.maxTextEditors", 1);
          await lumine.openLocations(locations(1));
          await lumine.openLocations([
            {
              pathToOpen: path.join(__dirname, "../../spec", "fixtures", "dir", "beyond.txt"),
              exists: false,
            },
          ]);

          assert.equal(lumine.workspace.getTextEditors().length, 2);
        });

        // `--wait` resolves when the item is destroyed, so a file that never
        // opens would leave the command line waiting forever.
        it("never limits a file the command line is waiting on", async () => {
          lumine.config.set("core.maxTextEditors", 2);

          const waited = locations(5).map((location, index) =>
            index >= 3 ? { ...location, hasWaitSession: true } : location,
          );
          await lumine.openLocations(waited);

          const opened = lumine.workspace.getTextEditors().map((editor) => editor.getPath());
          assert.ok(opened.includes(waited[3].pathToOpen));
          assert.ok(opened.includes(waited[4].pathToOpen));
        });

        it("does not limit anything when set to 0", async () => {
          lumine.config.set("core.maxTextEditors", 0);
          await lumine.openLocations(locations(6));
          assert.equal(lumine.workspace.getTextEditors().length, 6);
        });
      });

      describe("when the opened path is handled by a registered directory provider", () => {
        let serviceDisposable;

        beforeEach(() => {
          serviceDisposable = lumine.packages.serviceHub.provide(
            "project.directory-provider",
            "1.0.0",
            {
              directoryForURISync(uri) {
                if (uri.startsWith("remote://")) {
                  return {
                    getPath() {
                      return uri;
                    },
                  };
                } else {
                  return null;
                }
              },
            },
          );
        });

        afterEach(() => {
          serviceDisposable.dispose();
        });

        it("adds it to the project's paths as is", async (testContext) => {
          const pathToOpen = "remote://server:7644/some/dir/path";
          testContext.mock.method(lumine.project, "addPaths", () => {});
          await lumine.openLocations([{ pathToOpen }]);
          assert.ok(calledWith(lumine.project.addPaths, new Set([pathToOpen])));
        });
      });
    });

    describe("when there is saved state for the relevant directories", () => {
      const state = Symbol("savedState");

      beforeEach((testContext) => {
        testContext.mock.method(lumine, "loadProjectState", function (dirs) {
          return Promise.resolve({
            state:
              dirs.join(":") === require("node:path").resolve(__dirname, "../../spec")
                ? state
                : null,
            reservationId: null,
          });
        });
        testContext.mock.method(lumine, "attemptRestoreProjectStateForPaths", () => {});
      });

      describe("when there are no project folders", () => {
        it("attempts to restore the project state", async () => {
          const pathToOpen = require("node:path").resolve(__dirname, "../../spec");
          await lumine.openLocations([{ pathToOpen, isDirectory: true }]);
          assert.ok(calledWith(lumine.attemptRestoreProjectStateForPaths, state, [pathToOpen], []));
          assert.deepEqual(lumine.project.getPaths(), []);
        });

        it("includes missing mandatory project folders in computation of initial state key", async () => {
          const existingDir = path.join(__dirname, "../../spec", "fixtures");
          const missingDir = path.join(__dirname, "../../spec", "no");

          lumine.loadProjectState.mock.mockImplementation(function (dirs) {
            return Promise.resolve({
              state: dirs.join(":") === `${existingDir}:${missingDir}` ? state : null,
              reservationId: null,
            });
          });

          await lumine.openLocations([
            { pathToOpen: existingDir },
            { pathToOpen: missingDir, isDirectory: true },
          ]);

          assert.ok(
            calledWith(lumine.attemptRestoreProjectStateForPaths, state, [existingDir], []),
          );
          // The restore operation is stubbed, so the project remains empty.
          assert.deepEqual(lumine.project.getPaths(), []);
        });

        it("opens the specified files", async () => {
          await lumine.openLocations([
            {
              pathToOpen: require("node:path").resolve(__dirname, "../../spec"),
              isDirectory: true,
            },
            {
              pathToOpen: require("node:path").resolve(
                __dirname,
                "../../spec",
                "fixtures/sample.js",
              ),
            },
          ]);
          assert.ok(
            calledWith(
              lumine.attemptRestoreProjectStateForPaths,
              state,
              [require("node:path").resolve(__dirname, "../../spec")],
              [path.resolve(__dirname, "../../spec/fixtures/sample.js")],
            ),
          );
          assert.deepEqual(lumine.project.getPaths(), []);
        });
      });

      describe("when there are already project folders", () => {
        beforeEach(() =>
          lumine.project.setPaths([require("node:path").resolve(__dirname, "../../spec")]),
        );

        it("does not attempt to restore the project state, instead adding the project paths", async () => {
          const pathToOpen = path.join(__dirname, "../../spec", "fixtures");
          await lumine.openLocations([{ pathToOpen, exists: true, isDirectory: true }]);
          assert.ok(!(lumine.attemptRestoreProjectStateForPaths.mock.callCount() > 0));
          assert.deepEqual(lumine.project.getPaths(), [
            require("node:path").resolve(__dirname, "../../spec"),
            pathToOpen,
          ]);
        });

        it("opens the specified files", async () => {
          const pathToOpen = path.join(__dirname, "../../spec", "fixtures");
          const fileToOpen = path.join(pathToOpen, "michelle-is-awesome.txt");
          await lumine.openLocations([
            { pathToOpen, exists: true, isDirectory: true },
            { pathToOpen: fileToOpen, exists: true, isFile: true },
          ]);
          assert.ok(
            !calledWith(
              lumine.attemptRestoreProjectStateForPaths,
              state,
              [pathToOpen],
              [fileToOpen],
            ),
          );
          assert.deepEqual(lumine.project.getPaths(), [
            require("node:path").resolve(__dirname, "../../spec"),
            pathToOpen,
          ]);
        });
      });
    });
  });

  describe("::getReleaseChannel()", () => {
    let version;

    beforeEach((testContext) => {
      testContext.mock.method(lumine.application, "getVersion", () => version);
    });

    it("returns the correct channel based on the version number", () => {
      version = "1.5.6";
      assert.equal(lumine.application.getReleaseChannel(), "stable");

      version = "1.5.0-beta10";
      assert.equal(lumine.application.getReleaseChannel(), "beta");

      version = "1.7.0-dev-5340c91";
      assert.equal(lumine.application.getReleaseChannel(), "dev");
    });
  });

  describe("::trashItem()", () => {
    let fileToBeTrashed, tempDir;

    beforeEach((testContext) => {
      tempDir = temp.mkdirSync("trash-item-");
      fileToBeTrashed = path.join(tempDir, "file-1.txt");
      fs.writeFileSync(fileToBeTrashed, "test file");

      testContext.mock.method(lumine.applicationDelegate, "trashItem", (filePath) => {
        if (!fs.existsSync(filePath)) return Promise.reject(new Error("File does not exist"));
        fs.unlinkSync(filePath);
        return Promise.resolve();
      });
    });

    it("trashes the file", async () => {
      assert.equal(fs.existsSync(fileToBeTrashed), true);
      await lumine.shell.trashItem(fileToBeTrashed);
      assert.ok(calledWith(lumine.applicationDelegate.trashItem, fileToBeTrashed));
      assert.equal(fs.existsSync(fileToBeTrashed), false);
    });

    it("rejects when asked to trash a nonexistent file", async () => {
      const nonexistentFile = path.join(tempDir, "zzyzx.txt");
      assert.equal(fs.existsSync(nonexistentFile), false);
      let outcome;

      try {
        await lumine.shell.trashItem(nonexistentFile);
        outcome = "success";
      } catch {
        outcome = "failure";
      } finally {
        assert.ok(calledWith(lumine.applicationDelegate.trashItem, nonexistentFile));
        assert.equal(outcome, "failure");
      }
    });
  });
});
