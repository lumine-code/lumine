const { conditionPromise } = require("./helpers/async-spec-helpers");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const temp = require("@lumine-code/fs-temp").track();
const Environment = require("../src/environment");
const Clipboard = require("../src/clipboard");
const { Disposable, Emitter } = require("@lumine-code/event-kit");
const { combineLifecycleErrors } = require("../src/package-lifecycle-errors");
const { timeoutPromise: wait } = require("./helpers/async-spec-helpers");
const { getProjectStateKey, getWindowProjectStateKey } = require("../src/project-state-keys");

describe("Environment", () => {
  it("is exposed only through the Lumine renderer global", () => {
    expect(global.lumine).toBe(lumine);
    expect(lumine.constructor.name).toBe("Environment");
    expect(global.atom).toBeUndefined();
    expect(lumine.FileState).toBeUndefined();
  });

  describe("native application menu tooltip suppression", () => {
    let suspension;
    const emitVisibility = (visible, windowId) =>
      lumine.applicationDelegate
        .ipcMessageEmitter()
        .emit("did-change-application-menu-visibility", { visible, windowId });

    beforeEach(() => {
      emitVisibility(false);
      suspension = { dispose: jasmine.createSpy("dispose") };
      spyOn(lumine.tooltips, "suspend").and.returnValue(suspension);
    });

    afterEach(() => emitVisibility(false));

    it("suspends the focused presentation once and releases that same suspension", () => {
      const focusedDocument = document.implementation.createHTMLDocument();
      spyOn(lumine.workspace, "getFocusedWindow").and.returnValue({
        getDocument: () => focusedDocument,
      });
      emitVisibility(true);
      emitVisibility(true);
      expect(lumine.tooltips.suspend).toHaveBeenCalledOnceWith(focusedDocument);

      lumine.workspace.getFocusedWindow.and.returnValue(null);
      emitVisibility(false);
      emitVisibility(false);
      expect(suspension.dispose).toHaveBeenCalledTimes(1);
    });

    it("uses the main document when the native menu has taken document focus", () => {
      spyOn(lumine.workspace, "getFocusedWindow").and.returnValue(null);
      emitVisibility(true);
      expect(lumine.tooltips.suspend).toHaveBeenCalledOnceWith(lumine.document);
    });

    it("uses the addressed auxiliary document even when no document has focus", () => {
      const focusedDocument = document.implementation.createHTMLDocument();
      spyOn(lumine.workspace, "getFocusedWindow").and.returnValue(null);
      const presentations = spyOn(lumine.workspace, "getWindows").and.returnValue([
        { getId: () => -23, getDocument: () => focusedDocument },
      ]);
      try {
        emitVisibility(true, -23);
        expect(lumine.tooltips.suspend).toHaveBeenCalledOnceWith(focusedDocument);
      } finally {
        presentations.and.callThrough();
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

    beforeEach(() => {
      original = document.createElement("button");
      original.className = "native-menu-command-target";
      other = document.createElement("button");
      document.body.append(original, other);
      dispatched = jasmine.createSpy("dispatched");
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
      expect(dispatched).toHaveBeenCalledTimes(1);
      const [event] = dispatched.calls.mostRecent().args;
      expect(event.target).toBe(original);
      expect(event.detail).toBe(detail);
    });

    it("revalidates scope and registration on that same target before dispatch", () => {
      visibility(true);
      original.className = "changed-context";
      other.focus();
      lumine.dispatchApplicationMenuCommand("native-menu-spec:run", null, {
        applicationMenu: true,
        scope: ".native-menu-command-target",
      });
      expect(dispatched).not.toHaveBeenCalled();

      original.className = "native-menu-command-target";
      original.focus();
      visibility(false);
      visibility(true);
      registration.dispose();
      lumine.dispatchApplicationMenuCommand("native-menu-spec:run", null, {
        applicationMenu: true,
      });
      expect(dispatched).not.toHaveBeenCalled();
    });

    it("keeps the addressed document even if another presentation becomes focused", () => {
      visibility(true);
      const otherDocument = document.implementation.createHTMLDocument();
      spyOn(lumine.workspace, "getFocusedWindow").and.returnValue({
        getDocument: () => otherDocument,
      });
      lumine.dispatchApplicationMenuCommand("native-menu-spec:run", null, {
        applicationMenu: true,
      });
      expect(dispatched).toHaveBeenCalledTimes(1);
      expect(dispatched.calls.mostRecent().args[0].target).toBe(original);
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
        expect(lumine[method]).toBeUndefined();
      }
    });

    it("exposes cached application and window metadata through typed services", () => {
      const loadSettings = lumine.applicationDelegate.getWindowLoadSettings();
      expect(lumine.application.getName()).toBe(loadSettings.appName);
      expect(lumine.application.getVersion()).toBe(loadSettings.appVersion);
      expect(lumine.application.getResourcePath()).toBe(loadSettings.resourcePath);
      expect(lumine.window.isDevMode()).toBe(Boolean(loadSettings.devMode));
      expect(lumine.window.isSafeMode()).toBe(Boolean(loadSettings.safeMode));
      expect(lumine.window.isSpecMode()).toBe(Boolean(loadSettings.isSpec));
      expect(lumine.window.getInitialPaths()).toEqual(loadSettings.initialPaths || []);
    });

    it("owns beep events on the notification service", () => {
      const callback = jasmine.createSpy();
      const subscription = lumine.notifications.onDidBeep(callback);
      lumine.notifications.beep();
      expect(callback).toHaveBeenCalled();
      subscription.dispose();
    });

    it("validates external URLs before renderer IPC", async () => {
      spyOn(lumine.applicationDelegate, "openExternalDirect").and.resolveTo();

      await lumine.shell.openExternal("https://example.com");
      await lumine.shell.openExternal("mailto:issues@example.com");
      expect(lumine.applicationDelegate.openExternalDirect.calls.allArgs()).toEqual([
        ["https://example.com/"],
        ["mailto:issues@example.com"],
      ]);

      let error;
      try {
        await lumine.shell.openExternal("error: Please specify a URL");
      } catch (caught) {
        error = caught;
      }
      expect(error).toEqual(jasmine.any(TypeError));
      expect(error.code).toBe("ERR_UNSUPPORTED_EXTERNAL_PROTOCOL");
      expect(lumine.applicationDelegate.openExternalDirect.calls.count()).toBe(2);
    });
  });

  describe("window sizing methods", () => {
    describe("::getPosition and ::setPosition", () => {
      let originalPosition = null;
      beforeEach(async () => (originalPosition = await lumine.window.getPosition()));

      afterEach(() => lumine.window.setPosition(originalPosition.x, originalPosition.y));

      it("sets the position of the window, and can retrieve the position just set", async () => {
        await lumine.window.setPosition(22, 45);
        expect(await lumine.window.getPosition()).toEqual({ x: 22, y: 45 });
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
        expect(await lumine.window.getSize()).toEqual({ width: newWidth, height: newHeight });
      });
    });
  });

  describe(".isReleasedVersion()", () => {
    it("returns false if the version is a SHA and true otherwise", () => {
      let version = "0.1.0";
      spyOn(lumine.application, "getVersion").and.callFake(() => version);
      expect(lumine.application.isReleasedVersion()).toBe(true);
      version = "36b5518";
      expect(lumine.application.isReleasedVersion()).toBe(false);
    });

    it("counts every channel that went through the release pipeline", () => {
      let version = "1.1.0";
      spyOn(lumine.application, "getVersion").and.callFake(() => version);
      for (version of ["1.1.0", "1.1.0-beta.1", "1.1.0-rc.1", "1.1.0-nightly1"]) {
        expect(lumine.application.isReleasedVersion()).toBe(true);
      }
      version = "1.1.0-dev";
      expect(lumine.application.isReleasedVersion()).toBe(false);
    });
  });

  describe(".versionSatisfies()", () => {
    it("returns appropriately for provided range", () => {
      let testLumineVersion = "0.1.0";
      spyOn(lumine.application, "getVersion").and.callFake(() => testLumineVersion);
      expect(lumine.application.versionSatisfies(">0.2.0")).toBe(false);
      expect(lumine.application.versionSatisfies(">=0.x.x <=2.x.x")).toBe(true);
      expect(lumine.application.versionSatisfies("^0.1.x")).toBe(true);
    });

    // Every package declares an `engines.lumine` range, so a prerelease build
    // rejecting its own version line would report the whole fleet incompatible.
    it("measures a prerelease build against the release it precedes", () => {
      spyOn(lumine.application, "getVersion").and.returnValue("1.1.0-rc.1");
      expect(lumine.application.versionSatisfies("^1.0.0")).toBe(true);
      expect(lumine.application.versionSatisfies("^1.1.0")).toBe(true);
      expect(lumine.application.versionSatisfies("^1.2.0")).toBe(false);
    });
  });

  describe("loading default config", () => {
    it("loads the default core config schema", () => {
      expect(lumine.config.get("core.excludeVcsIgnoredPaths")).toBe(true);
      expect(lumine.config.get("core.followSymlinks")).toBe(true);
      expect(lumine.config.get("core.titleBar")).toBeUndefined();
      expect(lumine.config.get("editor.showInvisibles")).toBe(false);
    });
  });

  describe("the repository platform", () => {
    it("installs Git as the default operation provider", () => {
      expect(lumine.repositories.getWorkspaceOperationCapabilities()).toEqual([
        "initialize",
        "clone",
      ]);
    });
  });

  describe("the icon registry", () => {
    it("resolves every vocabulary from the built-in providers", () => {
      expect(lumine.icons.iconFor({ path: "/a/b.png" }).classes).toEqual(["icon-file-media"]);
      expect(lumine.icons.iconFor({ name: "gear" }).classes).toEqual(["icon-gear"]);
      expect(lumine.icons.iconFor({ kind: "class" }).classes).toEqual(["icon-puzzle"]);
    });
  });

  describe("uncaught error handlers", () => {
    let devToolsPromise = null;
    beforeEach(() => {
      devToolsPromise = Promise.resolve();
      spyOn(lumine.window, "openDevTools").and.returnValue(devToolsPromise);
      spyOn(lumine.window, "executeJavaScriptInDevTools");
    });

    it("will open the dev tools when an error is triggered", async () => {
      try {
        a + 1; // eslint-disable-line no-undef
      } catch (e) {
        window.onerror(e.toString(), "abc", 2, 3, e);
      }

      await devToolsPromise;
      expect(lumine.window.openDevTools).toHaveBeenCalled();
      expect(lumine.window.executeJavaScriptInDevTools).toHaveBeenCalled();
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

      it("keeps synchronous listener failures in spec mode by default", () => {
        const emitter = new Emitter();
        const error = new Error("Spec listener failure");
        const laterListener = jasmine.createSpy("laterListener");
        emitter.on("change", () => {
          throw error;
        });
        emitter.on("change", laterListener);

        expect(() => emitter.emit("change", 42)).toThrow(error);
        expect(laterListener).not.toHaveBeenCalled();
      });

      it("reports an opted-in listener failure and still calls later listeners", async () => {
        await jasmine.spyOnGlobalErrorsAsync(async () => {
          const emitter = new Emitter();
          const error = new Error("Reported listener failure");
          const didThrow = jasmine.createSpy("didThrow");
          const laterListener = jasmine.createSpy("laterListener");
          registration = lumine.installEventHandlerExceptionHandler();
          subscription = lumine.runtime.onDidThrowError(didThrow);
          emitter.on("change", () => {
            throw error;
          });
          emitter.on("change", laterListener);

          expect(() => emitter.emit("change", 42)).not.toThrow();
          expect(laterListener).toHaveBeenCalledOnceWith(42);
          await conditionPromise(() => didThrow.calls.count() === 1, "the browser error report");
          expect(didThrow.calls.mostRecent().args[0].originalError).toBe(error);
        });
      });

      it("owns production listener reporting until the environment is destroyed", () => {
        const domWindow = {
          requestIdleCallback() {},
          addEventListener() {},
          removeEventListener() {},
          reportError: jasmine.createSpy("reportError"),
        };
        environment = new Environment({ applicationDelegate: lumine.applicationDelegate });
        spyOn(environment.window, "isSpecMode").and.returnValue(false);
        environment.initialize({
          window: domWindow,
          document: document.implementation.createHTMLDocument(),
        });
        const emitter = new Emitter();
        const error = new Error("Production listener failure");
        const laterListener = jasmine.createSpy("laterListener");
        emitter.on("change", () => {
          throw error;
        });
        emitter.on("change", laterListener);

        expect(() => emitter.emit("change", 42)).not.toThrow();
        expect(domWindow.reportError).toHaveBeenCalledOnceWith(error);
        expect(laterListener).toHaveBeenCalledOnceWith(42);

        environment.destroy();
        environment = null;
        laterListener.calls.reset();
        expect(() => emitter.emit("change", 43)).toThrow(error);
        expect(laterListener).not.toHaveBeenCalled();
      });
    });

    describe("::onWillThrowError", () => {
      let willThrowSpy = null;
      // These outlive their spec otherwise, and one of them calls
      // preventDefault() — every later spec would find the dev tools suppressed.
      let subscription = null;

      beforeEach(() => {
        willThrowSpy = jasmine.createSpy();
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

        delete willThrowSpy.calls.mostRecent().args[0].preventDefault;
        expect(willThrowSpy).toHaveBeenCalledWith({
          message: error.toString(),
          url: "abc",
          line: 2,
          column: 3,
          originalError: error,
        });
      });

      // Chromium hands over no error object at all for one it could not
      // marshal, and every handler downstream — the notifications package
      // first — reads `originalError` without asking.
      it("stands an Error in when the browser reports none", () => {
        subscription = lumine.runtime.onWillThrowError(willThrowSpy);
        expect(() => window.onerror("Uncaught Error: nope", "abc", 2, 3, null)).not.toThrow();

        const { originalError } = willThrowSpy.calls.mostRecent().args[0];
        expect(originalError instanceof Error).toBe(true);
        expect(originalError.message).toBe("Uncaught Error: nope");
        // Reporting this file's own stack would read as a fault in core.
        expect(originalError.stack).toBeUndefined();
      });

      it("passes on a thrown non-Error untouched", () => {
        subscription = lumine.runtime.onWillThrowError(willThrowSpy);
        const thrown = { name: "BufferedProcessError" };
        window.onerror("Uncaught BufferedProcessError: nope", "abc", 2, 3, thrown);

        expect(willThrowSpy.calls.mostRecent().args[0].originalError).toBe(thrown);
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

        expect(willThrowSpy).not.toHaveBeenCalled();
        expect(lumine.window.openDevTools).not.toHaveBeenCalled();
      });

      it("still reports an error that merely mentions a ResizeObserver", () => {
        subscription = lumine.runtime.onWillThrowError(willThrowSpy);
        const error = new Error("Cannot read properties of undefined (reading 'ResizeObserver')");

        window.onerror(error.toString(), "abc", 2, 3, error);

        expect(willThrowSpy).toHaveBeenCalled();
      });

      it("will not show the devtools when preventDefault() is called", () => {
        willThrowSpy.and.callFake((errorObject) => errorObject.preventDefault());
        subscription = lumine.runtime.onWillThrowError(willThrowSpy);

        try {
          a + 1; // eslint-disable-line no-undef
        } catch (e) {
          window.onerror(e.toString(), "abc", 2, 3, e);
        }

        expect(willThrowSpy).toHaveBeenCalled();
        expect(lumine.window.openDevTools).not.toHaveBeenCalled();
        expect(lumine.window.executeJavaScriptInDevTools).not.toHaveBeenCalled();
      });
    });

    describe("::onDidThrowError", () => {
      let didThrowSpy = null;
      let subscription = null;
      beforeEach(() => (didThrowSpy = jasmine.createSpy()));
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
        expect(didThrowSpy).toHaveBeenCalledWith({
          message: error.toString(),
          url: "abc",
          line: 2,
          column: 3,
          originalError: error,
        });
      });
    });

    // A rejected promise carries no position of its own, so the report has to
    // be reconstructed from its stack.
    describe("unhandled promise rejections", () => {
      let willThrowSpy = null;
      let subscription = null;

      beforeEach(() => {
        willThrowSpy = jasmine.createSpy();
        subscription = lumine.runtime.onWillThrowError(willThrowSpy);
      });

      afterEach(() => subscription.dispose());

      const reject = (reason) => window.onunhandledrejection({ reason });

      it("reports one the same way as a thrown error", () => {
        const error = new Error("write EPIPE");
        error.stack = "Error: write EPIPE\n    at doWrite (C:\\app\\src\\writer.js:596:12)";
        reject(error);

        const event = willThrowSpy.calls.mostRecent().args[0];
        expect(event.message).toBe("Uncaught (in promise) Error: write EPIPE");
        expect(event.originalError).toBe(error);
        expect(event.url).toBe("C:\\app\\src\\writer.js");
        expect(event.line).toBe(596);
        expect(event.column).toBe(12);
      });

      it("reads the frame of a stack whose first line is bare", () => {
        const error = new Error("nope");
        error.stack = "Error: nope\n    at /app/lib/thing.js:12:5";
        reject(error);

        const event = willThrowSpy.calls.mostRecent().args[0];
        expect(event.url).toBe("/app/lib/thing.js");
        expect(event.line).toBe(12);
      });

      it("wraps a rejection that carries no Error, and blames no file for it", () => {
        reject("just a string");

        const event = willThrowSpy.calls.mostRecent().args[0];
        expect(event.message).toBe(
          "Uncaught (in promise) Error: Promise rejected with 'just a string'",
        );
        // Reporting this file's own stack would read as a fault in core.
        expect(event.originalError.stack).toBeUndefined();
        expect(event.url).toBeUndefined();
        expect(event.line).toBeUndefined();
      });

      it("survives a rejection with no reason at all", () => {
        expect(() => reject(undefined)).not.toThrow();
        expect(willThrowSpy.calls.mostRecent().args[0].message).toContain("undefined");
      });

      it("ignores a deliberately aborted operation", () => {
        const preventDefault = jasmine.createSpy("preventDefault");
        const error = new Error("The git operation was aborted");
        error.name = "AbortError";
        error.code = "ABORT_ERR";

        window.onunhandledrejection({ reason: error, preventDefault });

        expect(preventDefault).toHaveBeenCalled();
        expect(willThrowSpy).not.toHaveBeenCalled();
        expect(lumine.window.openDevTools).not.toHaveBeenCalled();
      });

      // The reporter opens the dev tools through a promise. Left unhandled,
      // that promise's own rejection arrives back here and opens them again.
      it("does not feed itself when opening the dev tools fails", async () => {
        // The loop this guards runs on the event loop, not on microtasks.
        jasmine.useRealClock();
        lumine.window.openDevTools.and.returnValue(Promise.reject(new Error("no dev tools")));
        reject(new Error("first"));
        await wait(100);
        expect(lumine.window.openDevTools.calls.count()).toBe(1);
      });

      it("opens the dev tools unless a handler prevents it", () => {
        reject(new Error("shown"));
        expect(lumine.window.openDevTools).toHaveBeenCalled();

        lumine.window.openDevTools.calls.reset();
        willThrowSpy.and.callFake((event) => event.preventDefault());
        reject(new Error("hidden"));
        expect(lumine.window.openDevTools).not.toHaveBeenCalled();
      });
    });
  });

  describe(".assert(condition, message, callback)", () => {
    let errors = null;

    beforeEach(() => {
      errors = [];
      // Stand in for a build a user is running: neither dev mode nor the spec
      // runner, so a failed assertion reports instead of throwing.
      spyOn(lumine.window, "isDevMode").and.returnValue(false);
      spyOn(lumine.window, "isSpecMode").and.returnValue(false);
      lumine.onDidFailAssertion((error) => errors.push(error));
    });

    describe("if the condition is false", () => {
      it("notifies onDidFailAssertion handlers with an error object based on the call site of the assertion", () => {
        const result = lumine.assert(false, "a == b");
        expect(result).toBe(false);
        expect(errors.length).toBe(1);
        expect(errors[0].message).toBe("Assertion failed: a == b");
        expect(errors[0].stack).toContain("environment-spec");
      });

      describe("if passed a callback function", () => {
        it("calls the callback with the assertion failure's error object", () => {
          let error = null;
          lumine.assert(false, "a == b", (e) => (error = e));
          expect(error).toBe(errors[0]);
        });
      });

      describe("if passed metadata", () => {
        it("assigns the metadata on the assertion failure's error object", () => {
          lumine.assert(false, "a == b", { foo: "bar" });
          expect(errors[0].metadata).toEqual({ foo: "bar" });
        });
      });

      // Whether a broken invariant is fatal depends on who is at the keyboard,
      // never on the version string: a release carrying no prerelease suffix
      // must not silence assertions for the person developing against it.
      describe("when running in dev mode", () => {
        it("throws an error", () => {
          lumine.window.isDevMode.and.returnValue(true);
          expect(() => lumine.assert(false, "testing")).toThrowError("Assertion failed: testing");
        });
      });

      describe("when running under the spec runner", () => {
        it("throws an error", () => {
          lumine.window.isSpecMode.and.returnValue(true);
          expect(() => lumine.assert(false, "testing")).toThrowError("Assertion failed: testing");
        });
      });
    });

    describe("if the condition is true", () => {
      it("does nothing", () => {
        const result = lumine.assert(true, "a == b");
        expect(result).toBe(true);
        expect(errors).toEqual([]);
      });
    });
  });

  describe("saving and loading", () => {
    const extraEnvironments = [];

    const buildPersistentEnvironment = (windowStateId, { adoptionAllowed = true } = {}) => {
      const delegate = Object.create(lumine.applicationDelegate);
      delegate.reserveProjectStateAdoption = jasmine
        .createSpy("reserveProjectStateAdoption")
        .and.returnValue(Promise.resolve({ allowed: adoptionAllowed, reservationId: null }));
      delegate.releaseProjectStateAdoption = jasmine.createSpy("releaseProjectStateAdoption");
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

    it("reports an automatic settings write failure without leaving an unhandled rejection", async () => {
      const environment = buildPersistentEnvironment(crypto.randomUUID());
      const error = new Error("Cannot save settings");
      const configPath = path.join(lumine.getConfigDirPath(), "config.json");
      spyOn(environment.config, "getUserConfigPath").and.returnValue(configPath);
      environment.applicationDelegate.setUserSettings = jasmine
        .createSpy("setUserSettings")
        .and.rejectWith(error);
      spyOn(console, "error");
      const settings = { "*": { example: true } };

      await environment.config.saveCallback(settings);

      expect(environment.applicationDelegate.setUserSettings).toHaveBeenCalledWith(
        settings,
        configPath,
      );
      expect(console.error).toHaveBeenCalledWith("Failed to save user settings", error);
    });

    beforeEach(() => {
      jasmine.useRealClock();
      lumine.enablePersistence = true;
    });

    afterEach(() => {
      lumine.enablePersistence = false;
      for (const environment of extraEnvironments.splice(0)) environment.destroy();
    });

    it("selects the state based on the current project paths", async () => {
      jasmine.useRealClock();

      const [dir1, dir2] = [temp.mkdirSync("dir1-"), temp.mkdirSync("dir2-")];

      const loadSettings = Object.assign(lumine.applicationDelegate.getWindowLoadSettings(), {
        initialProjectRoots: [dir1],
        windowState: null,
      });

      spyOn(lumine.applicationDelegate, "getWindowLoadSettings").and.callFake(() => loadSettings);
      spyOn(lumine, "serialize").and.returnValue({ stuff: "cool" });

      lumine.project.setPaths([dir1, dir2]);

      // State persistence will fail if other Lumine instances are running
      expect(await lumine.stateStore.connect()).toBe(true);

      await lumine.saveState();
      expect(await lumine.loadState()).toBeFalsy();

      loadSettings.initialProjectRoots = [dir2, dir1];
      expect(await lumine.loadState()).toEqual({ stuff: "cool" });
    });

    it("keeps independent states for two windows with the same project", async () => {
      const projectPath = temp.mkdirSync("shared-project-");
      const first = buildPersistentEnvironment("11111111-1111-4111-8111-111111111111");
      const second = buildPersistentEnvironment("22222222-2222-4222-8222-222222222222", {
        adoptionAllowed: false,
      });
      first.project.setPaths([projectPath]);
      second.project.setPaths([projectPath]);
      spyOn(first, "serialize").and.returnValue({ window: "first" });
      spyOn(second, "serialize").and.returnValue({ window: "second" });

      await first.saveState();
      await second.saveState();

      expect((await first.loadProjectState([projectPath])).state).toEqual({ window: "first" });
      expect((await second.loadProjectState([projectPath])).state).toEqual({ window: "second" });
      expect(await first.projectStateIndex.load(getProjectStateKey([projectPath]))).toBe(
        getWindowProjectStateKey(second.windowStateId, [projectPath]),
      );
    });

    it("persists empty sessions across environment restarts without sharing unrelated windows", async () => {
      const identity = crypto.randomUUID();
      const first = buildPersistentEnvironment(identity);
      spyOn(first, "serialize").and.returnValue({ workspace: { recovery: "untitled document" } });
      await first.saveState();
      first.stateStore.close();
      const restored = buildPersistentEnvironment(identity);
      const unrelated = buildPersistentEnvironment(crypto.randomUUID());
      expect((await restored.loadProjectState([])).state).toEqual({
        workspace: { recovery: "untitled document" },
      });
      expect((await unrelated.loadProjectState([])).state).toBeNull();
    });

    it("rejects an empty-session save when durable storage is unavailable", async () => {
      const environment = buildPersistentEnvironment(crypto.randomUUID());
      spyOn(environment, "serialize").and.returnValue({ workspace: { recovery: "unsaved" } });
      spyOn(environment.stateStore, "save").and.resolveTo(null);
      await expectAsync(environment.saveState()).toBeRejectedWithError(
        "Session storage is unavailable",
      );
    });

    it("uses the captured snapshot's roots if direct path changes occur during preparation", async () => {
      const first = temp.mkdirSync("capture-first-");
      const second = temp.mkdirSync("capture-second-");
      const environment = buildPersistentEnvironment(crypto.randomUUID());
      environment.project.setPaths([first]);
      const snapshot = {
        project: { paths: [second], buffers: [] },
        workspace: { documents: ["second"] },
      };
      spyOn(environment, "captureState").and.callFake(async () => {
        environment.project.setPaths([second]);
        return snapshot;
      });
      await environment.saveState();
      expect((await environment.loadProjectState([first])).state).toBeNull();
      expect((await environment.loadProjectState([second])).state).toEqual(snapshot);
    });

    it("adopts the latest project state into a window with no private history", async () => {
      const projectPath = temp.mkdirSync("adopted-project-");
      const source = buildPersistentEnvironment("33333333-3333-4333-8333-333333333333");
      const target = buildPersistentEnvironment("44444444-4444-4444-8444-444444444444");
      source.project.setPaths([projectPath]);
      spyOn(source, "serialize").and.returnValue({ source: true });
      await source.saveState();

      const loaded = await target.loadProjectState([projectPath]);

      expect(loaded.state).toEqual({ source: true });
      expect(
        await target.stateStore.load(getWindowProjectStateKey(target.windowStateId, [projectPath])),
      ).toEqual({ source: true });
    });

    it("does not adopt another window's state when coordination refuses it", async () => {
      const projectPath = temp.mkdirSync("active-project-");
      const source = buildPersistentEnvironment("55555555-5555-4555-8555-555555555555");
      const target = buildPersistentEnvironment("66666666-6666-4666-8666-666666666666", {
        adoptionAllowed: false,
      });
      source.project.setPaths([projectPath]);
      spyOn(source, "serialize").and.returnValue({ source: true });
      await source.saveState();

      expect((await target.loadProjectState([projectPath])).state).toBeNull();
    });

    it("removes an index entry that points at missing state", async () => {
      const projectPath = temp.mkdirSync("missing-project-state-");
      const environment = buildPersistentEnvironment("77777777-7777-4777-8777-777777777777");
      const projectKey = getProjectStateKey([projectPath]);
      await environment.projectStateIndex.save(projectKey, "missing-private-state");

      expect((await environment.loadProjectState([projectPath])).state).toBeNull();
      expect(await environment.projectStateIndex.load(projectKey)).toBeNull();
    });

    it("preserves a delegated project-state read failure when releasing its reservation also fails", async () => {
      const projectPath = temp.mkdirSync("failed-project-adoption-");
      const environment = buildPersistentEnvironment(crypto.randomUUID());
      const readError = new Error("Could not read adopted project state");
      const releaseError = new Error("Could not release project-state reservation");
      environment.applicationDelegate.reserveProjectStateAdoption.and.returnValue(
        Promise.resolve({ allowed: true, reservationId: "failed-adoption" }),
      );
      spyOn(environment.stateStore, "load").and.returnValue(Promise.resolve(null));
      spyOn(environment.projectStateIndex, "load").and.callFake(async () => {
        throw readError;
      });
      environment.applicationDelegate.releaseProjectStateAdoption.and.callFake(async () => {
        throw releaseError;
      });
      let failure;

      await environment.loadProjectState([projectPath]).catch((error) => (failure = error));

      expect(failure instanceof AggregateError).toBe(true);
      expect(failure.errors).toEqual([readError, releaseError]);
      expect(failure.errors[0]).toBe(readError);
      expect(failure.cause).toBe(readError);
      expect(environment.applicationDelegate.releaseProjectStateAdoption).toHaveBeenCalledOnceWith(
        "failed-adoption",
      );
    });

    it("saves state when the CPU is idle after a keydown or mousedown event", async () => {
      jasmine.useRealClock();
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

      spyOn(lumineEnv, "saveState");

      const keydown = new KeyboardEvent("keydown");
      lumineEnv.document.dispatchEvent(keydown);
      await conditionPromise(
        () => idleCallbacks.length > 0,
        "the workspace snapshot idle callback",
      );
      idleCallbacks.shift()?.();
      expect(lumineEnv.saveState).toHaveBeenCalledWith({ isUnloading: false });
      expect(lumineEnv.saveState).not.toHaveBeenCalledWith({ isUnloading: true });

      lumineEnv.saveState.calls.reset();
      const mousedown = new MouseEvent("mousedown");
      lumineEnv.document.dispatchEvent(mousedown);
      await conditionPromise(
        () => idleCallbacks.length > 0,
        "the workspace snapshot idle callback",
      );
      idleCallbacks.shift()?.();
      expect(lumineEnv.saveState).toHaveBeenCalledWith({ isUnloading: false });
      expect(lumineEnv.saveState).not.toHaveBeenCalledWith({ isUnloading: true });

      lumineEnv.destroy();
    });

    it("ignores mousedown/keydown events happening after calling prepareToUnloadEditorWindow", async () => {
      jasmine.useRealClock();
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

      spyOn(lumineEnv, "saveState");
      lumineEnv.saveStateDebounceInterval = 5;

      let mousedown = new MouseEvent("mousedown");
      lumineEnv.document.dispatchEvent(mousedown);
      await conditionPromise(() => idleCallbacks.length > 0, "a queued snapshot");
      expect(lumineEnv.saveState).not.toHaveBeenCalled();
      spyOn(lumineEnv.applicationDelegate, "commitWindowUnload").and.resolveTo();
      await lumineEnv.prepareToUnloadEditorWindow({ id: "close", reason: "close" });
      expect(lumineEnv.saveState).toHaveBeenCalledWith({ isUnloading: true });

      idleCallbacks.shift()();
      expect(lumineEnv.saveState.calls.count()).toBe(2);

      mousedown = new MouseEvent("mousedown");
      lumineEnv.document.dispatchEvent(mousedown);
      await wait(25);
      expect(idleCallbacks).toHaveLength(0);
      expect(lumineEnv.saveState.calls.count()).toBe(2);

      lumineEnv.destroy();
    });

    // Every orderly unload deactivates, reload included — that is what lets a
    // package tear down while the workspace it reaches for is still there. The
    // wait is bounded so that a package which never finishes cannot hold the
    // window open, which is what skipping deactivation used to buy.
    it("bounds package deactivation when preparing to unload", async () => {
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

      spyOn(lumineEnv, "saveState");
      spyOn(lumineEnv.applicationDelegate, "commitWindowUnload").and.resolveTo();
      const beginGrammarUnload = spyOn(lumineEnv.grammars, "beginWindowUnload").and.callThrough();
      let unloadingClassWasSetBeforeDeactivation = false;
      spyOn(lumineEnv.packages, "deactivatePackages").and.callFake(() => {
        expect(beginGrammarUnload).toHaveBeenCalledTimes(1);
        expect(lumineEnv.unloading).toBe(true);
        unloadingClassWasSetBeforeDeactivation =
          lumineEnv.document.body.classList.contains("is-unloading");
        return Promise.resolve();
      });
      spyOn(lumineEnv.stateStore, "close");
      spyOn(lumineEnv.projectStateIndex, "close");
      spyOn(lumineEnv.workspace, "closeStateStore");

      const shouldUnload = await lumineEnv.prepareToUnloadEditorWindow({
        id: "close",
        reason: "close",
      });

      expect(shouldUnload).toBe(true);
      expect(lumineEnv.saveState).toHaveBeenCalledWith({ isUnloading: true });
      expect(lumineEnv.packages.deactivatePackages).toHaveBeenCalled();
      expect(unloadingClassWasSetBeforeDeactivation).toBe(true);
      const [{ timeout }] = lumineEnv.packages.deactivatePackages.calls.argsFor(0);
      expect(typeof timeout).toBe("number");
      expect(timeout).toBeGreaterThan(0);
      expect(lumineEnv.stateStore.close).toHaveBeenCalled();
      expect(lumineEnv.projectStateIndex.close).toHaveBeenCalled();
      expect(lumineEnv.workspace.closeStateStore).toHaveBeenCalled();

      lumineEnv.destroy();
    });

    it("conceals editor content before deactivation and through stylesheet teardown", async () => {
      const frame = document.createElement("iframe");
      jasmine.attachToDOM(frame);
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
        expect(bodyStyle().opacity).toBe("0");
        expect(bodyStyle().transitionDuration).toBe("0s");
      };
      spyOn(environment, "saveState").and.resolveTo();
      spyOn(environment.applicationDelegate, "commitWindowUnload").and.resolveTo();
      spyOn(environment.packages, "deactivatePackages").and.callFake(async () => {
        expectConcealed();
        expect(editor.getBoundingClientRect().width).toBe(200);
        frameDocument.head.replaceChildren();
        await new Promise((resolve) => requestAnimationFrame(resolve));
        expectConcealed();
      });
      try {
        expect(bodyStyle().opacity).toBe("1");
        expect(
          await environment.prepareToUnloadEditorWindow({ id: "reload", reason: "reload" }),
        ).toBe(true);
        environment.destroy();
        expectConcealed();
      } finally {
        environment.destroy();
        frame.remove();
      }
    });

    for (const failFinalSave of [false, true]) {
      it(`captures Save and Save As changes before unload${failFinalSave ? " and keeps the window open if that capture fails" : ""}`, async () => {
        const environment = new Environment({ applicationDelegate: lumine.applicationDelegate });
        environment.initialize({
          window: { requestIdleCallback() {}, addEventListener() {}, removeEventListener() {} },
          document: document.implementation.createHTMLDocument(),
        });
        const snapshots = [];
        const operations = [];
        let documentPath = "before-save-as";
        spyOn(environment, "saveState").and.callFake(async () => {
          operations.push("save");
          snapshots.push(documentPath);
          if (failFinalSave && snapshots.length === 2) throw new Error("Final capture failed");
        });
        spyOn(environment.workspace, "confirmClose").and.callFake(async () => {
          operations.push("confirm");
          documentPath = "after-save-as";
          return true;
        });
        const commit = spyOn(environment.applicationDelegate, "commitWindowUnload").and.callFake(
          async () => operations.push("commit"),
        );
        const originalBeginGrammarUnload = environment.grammars.beginWindowUnload;
        const beginGrammarUnload = spyOn(environment.grammars, "beginWindowUnload").and.callFake(
          () => {
            expect(environment.unloading).toBe(true);
            operations.push("grammar-unload");
            originalBeginGrammarUnload.call(environment.grammars);
          },
        );
        const deactivate = spyOn(environment.packages, "deactivatePackages").and.callFake(() => {
          operations.push("deactivate");
          return Promise.resolve();
        });
        spyOn(environment.notifications, "addError");
        spyOn(console, "error");
        try {
          expect(
            await environment.prepareToUnloadEditorWindow({ id: "saved-close", reason: "close" }),
          ).toBe(!failFinalSave);
          expect(snapshots).toEqual(["before-save-as", "after-save-as"]);
          expect(operations).toEqual([
            "save",
            "confirm",
            "save",
            ...(failFinalSave ? [] : ["commit", "grammar-unload", "deactivate"]),
          ]);
          expect(commit.calls.count()).toBe(failFinalSave ? 0 : 1);
          if (!failFinalSave) expect(commit).toHaveBeenCalledWith("saved-close");
          expect(beginGrammarUnload.calls.count()).toBe(failFinalSave ? 0 : 1);
          expect(deactivate.calls.count()).toBe(failFinalSave ? 0 : 1);
          expect(environment.unloading).toBe(!failFinalSave);
          expect(environment.document.body.style.opacity).toBe(failFinalSave ? "" : "0");
        } finally {
          environment.destroy();
        }
      });
    }

    for (const initialSaveFails of [false, true]) {
      it(`keeps grammar maintenance active when ${initialSaveFails ? "the initial save fails" : "closing is cancelled"}`, async () => {
        const environment = new Environment({ applicationDelegate: lumine.applicationDelegate });
        environment.initialize({
          window: { requestIdleCallback() {}, addEventListener() {}, removeEventListener() {} },
          document: document.implementation.createHTMLDocument(),
        });
        const save = spyOn(environment, "saveState").and.resolveTo();
        const commit = spyOn(environment.applicationDelegate, "commitWindowUnload").and.resolveTo();
        if (initialSaveFails) save.and.rejectWith(new Error("Initial capture failed"));
        spyOn(environment.workspace, "confirmClose").and.resolveTo(false);
        const beginGrammarUnload = spyOn(
          environment.grammars,
          "beginWindowUnload",
        ).and.callThrough();
        const deactivate = spyOn(environment.packages, "deactivatePackages").and.resolveTo();
        spyOn(environment.notifications, "addError");
        spyOn(console, "error");
        try {
          expect(
            await environment.prepareToUnloadEditorWindow({ id: "refused-close", reason: "close" }),
          ).toBe(false);
          expect(commit).not.toHaveBeenCalled();
          expect(beginGrammarUnload).not.toHaveBeenCalled();
          expect(deactivate).not.toHaveBeenCalled();
          expect(environment.unloading).toBe(false);
          expect(environment.document.body.style.opacity).toBe("");
          expect(environment.workspace.windowLifecycleChanging).toBe(false);
        } finally {
          environment.destroy();
        }
      });
    }

    for (const fails of [false, true]) {
      it(`waits for package retirement before committing close${fails ? " and keeps the window open on failure" : ""}`, async () => {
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
        const save = spyOn(environment, "saveState").and.resolveTo();
        spyOn(environment.workspace, "confirmClose").and.resolveTo(true);
        spyOn(environment.packages, "getActivePackages").and.returnValue([
          {
            mainModule: {
              prepareToUnloadWindow(signal) {
                enter(signal);
                return retirement;
              },
            },
          },
        ]);
        spyOn(environment.packages, "deactivatePackages").and.resolveTo();
        const commit = spyOn(environment.applicationDelegate, "commitWindowUnload").and.resolveTo();
        const report = spyOn(environment.notifications, "addError");
        const log = spyOn(console, "error");
        const closing = environment.prepareToUnloadEditorWindow({ id: "close", reason: "close" });
        try {
          const signal = await entered;
          expect(save).toHaveBeenCalledTimes(1);
          expect(commit).not.toHaveBeenCalled();
          expect(environment.unloading).toBe(false);
          if (fails) refuse(new Error("Compiler still writing"));
          else finish();

          expect(await closing).toBe(!fails);
          expect(signal.aborted).toBe(fails);
          expect(commit).toHaveBeenCalledTimes(fails ? 0 : 1);
          expect(save).toHaveBeenCalledTimes(fails ? 1 : 2);
          expect(report).toHaveBeenCalledTimes(fails ? 1 : 0);
          expect(log).toHaveBeenCalledTimes(fails ? 1 : 0);
          expect(environment.workspace.windowLifecycleChanging).toBe(!fails);
        } finally {
          finish();
          await closing;
          environment.destroy();
        }
      });
    }

    it("waits for the saved session's main-process acknowledgement before teardown", async () => {
      const environment = new Environment({ applicationDelegate: lumine.applicationDelegate });
      environment.initialize({
        window: { requestIdleCallback() {}, addEventListener() {}, removeEventListener() {} },
        document: document.implementation.createHTMLDocument(),
      });
      const save = spyOn(environment, "saveState").and.callFake(async () => {
        expect(environment.document.body.inert).toBe(false);
      });
      let acknowledge, entered;
      const committing = new Promise((resolve) => (entered = resolve));
      const acknowledged = new Promise((resolve) => (acknowledge = resolve));
      spyOn(environment.applicationDelegate, "commitWindowUnload").and.callFake(() => {
        entered();
        return acknowledged;
      });
      const deactivate = spyOn(environment.packages, "deactivatePackages").and.resolveTo();
      const preparation = environment.prepareToUnloadEditorWindow({ id: "saved", reason: "close" });
      try {
        await committing;
        expect(save).toHaveBeenCalledTimes(2);
        expect(deactivate).not.toHaveBeenCalled();
        expect(environment.unloading).toBe(true);
        expect(environment.document.body.inert).toBe(true);
        expect(environment.document.body.style.opacity).toBe("");
        acknowledge();
        expect(await preparation).toBe(true);
        expect(deactivate).toHaveBeenCalled();
      } finally {
        acknowledge();
        await preparation;
        environment.destroy();
      }
    });

    it("keeps the saved document usable when the native unload commit is rejected", async () => {
      const environment = new Environment({ applicationDelegate: lumine.applicationDelegate });
      environment.initialize({
        window: { requestIdleCallback() {}, addEventListener() {}, removeEventListener() {} },
        document: document.implementation.createHTMLDocument(),
      });
      spyOn(environment, "saveState").and.resolveTo();
      const failure = new Error("Native commit refused");
      const auxiliary = document.implementation.createHTMLDocument();
      const previouslyInert = document.implementation.createHTMLDocument();
      previouslyInert.body.inert = true;
      const { set: setInert } = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "inert");
      spyOnProperty(environment.document.body, "inert", "set").and.callFake(function (inert) {
        if (inert) expect(environment.window.isUnloading()).toBe(true);
        setInert.call(this, inert);
      });
      const windows = environment.workspace.getWindows();
      const presentations = spyOn(environment.workspace, "getWindows").and.returnValue([
        ...windows,
        { getDocument: () => auxiliary },
        { getDocument: () => previouslyInert },
      ]);
      spyOn(environment.applicationDelegate, "commitWindowUnload").and.callFake(async () => {
        expect(environment.document.body.inert).toBe(true);
        expect(auxiliary.body.inert).toBe(true);
        throw failure;
      });
      const begin = spyOn(environment.grammars, "beginWindowUnload").and.callThrough();
      const deactivate = spyOn(environment.packages, "deactivatePackages").and.resolveTo();
      try {
        await expectAsync(
          environment.prepareToUnloadEditorWindow({ id: "close", reason: "close" }),
        ).toBeRejectedWith(failure);
        expect(environment.unloading).toBe(false);
        expect(environment.workspace.windowLifecycleChanging).toBe(false);
        expect(environment.document.body.inert).toBe(false);
        expect(auxiliary.body.inert).toBe(false);
        expect(previouslyInert.body.inert).toBe(true);
        expect(environment.document.body.style.opacity).toBe("");
        expect(begin).not.toHaveBeenCalled();
        expect(deactivate).not.toHaveBeenCalled();
      } finally {
        presentations.and.callThrough();
        environment.destroy();
      }
    });

    it("finishes an accepted unload after cleanup failures instead of restoring a concealed document", async () => {
      const environment = new Environment({ applicationDelegate: lumine.applicationDelegate });
      environment.initialize({
        window: { requestIdleCallback() {}, addEventListener() {}, removeEventListener() {} },
        document: document.implementation.createHTMLDocument(),
      });
      spyOn(environment, "saveState").and.resolveTo();
      spyOn(environment.applicationDelegate, "commitWindowUnload").and.resolveTo();
      spyOn(environment.packages, "deactivatePackages").and.rejectWith(
        new Error("Package cleanup"),
      );
      const storage = spyOn(environment.packages.storage, "close").and.rejectWith(
        new Error("Storage cleanup"),
      );
      const watchers = spyOn(environment.fileWatchClient, "close").and.rejectWith(
        new Error("Watcher cleanup"),
      );
      const state = spyOn(environment.stateStore, "close").and.throwError("State cleanup");
      const index = spyOn(environment.projectStateIndex, "close").and.stub();
      const workspace = spyOn(environment.workspace, "closeStateStore").and.stub();
      const report = spyOn(console, "error");
      try {
        expect(
          await environment.prepareToUnloadEditorWindow({ id: "saved", reason: "reload" }),
        ).toBe(true);
        expect(storage).toHaveBeenCalled();
        expect(watchers).toHaveBeenCalled();
        expect(state).toHaveBeenCalled();
        expect(index).toHaveBeenCalled();
        expect(workspace).toHaveBeenCalled();
        expect(report).toHaveBeenCalledTimes(4);
        expect(environment.unloading).toBe(true);
        expect(environment.document.body.style.opacity).toBe("0");
      } finally {
        storage.and.resolveTo();
        watchers.and.resolveTo();
        state.and.stub();
        environment.destroy();
      }
    });

    it("serializes the project state with all the options supplied in saveState", async () => {
      spyOn(lumine.project, "serialize").and.returnValue({ foo: 42 });

      await lumine.saveState({ anyOption: "any option" });
      expect(lumine.project.serialize.calls.count()).toBe(1);
      expect(lumine.project.serialize.calls.mostRecent().args[0]).toEqual({
        anyOption: "any option",
        retainTextSnapshots: true,
      });
    });

    it("serializes assigned language modes", async () => {
      const languagePackage = await lumine.packages.activatePackage("language-javascript");
      await languagePackage.resourceLoadPromise;
      const editor = await lumine.workspace.open("sample.js");
      expect(lumine.grammars.assignLanguageMode(editor, "source.js")).toBe(true);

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
      expect(editor2.getBuffer().getLanguageMode().getLanguageId()).toBe("source.js");
      lumine2.destroy();
    });

    it("keeps local configuration out of serialized and restored window state", async () => {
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
      spyOn(restored.window, "setFullScreen").and.resolveTo();

      try {
        const initialState = first.serialize();
        expect(first.config.set("windowLocalTest", "window-only", { local: true })).toBe(true);
        const state = first.serialize();
        expect(state).toEqual(initialState);

        await restored.deserialize(state);
        expect(restored.config.get("windowLocalTest")).toBe("persisted");
        expect(restored.config.inspect("windowLocalTest", { local: true }).hasOverride).toBe(false);
        expect(first.config.get("windowLocalTest")).toBe("window-only");
      } finally {
        first.destroy();
        restored.destroy();
      }
    });

    describe("deserialization failures", () => {
      it("propagates unrecognized project state restoration failures", async () => {
        let err;
        spyOn(lumine.project, "deserialize").and.callFake(() => {
          err = new Error("deserialization failure");
          return Promise.reject(err);
        });
        spyOn(lumine.notifications, "addError");

        await lumine.deserialize({ project: "should work" });
        expect(lumine.notifications.addError).toHaveBeenCalledWith(
          "Unable to deserialize project",
          {
            detail: "deserialization failure",
            stack: err.stack,
          },
        );
      });

      it("disregards missing project folder errors", async () => {
        spyOn(lumine.project, "deserialize").and.callFake(() => {
          const err = new Error("deserialization failure");
          err.missingProjectPaths = ["nah"];
          return Promise.reject(err);
        });
        spyOn(lumine.notifications, "addError");

        await lumine.deserialize({ project: "should work" });
        expect(lumine.notifications.addError).not.toHaveBeenCalled();
      });
    });
  });

  describe("openInitialEmptyEditorIfNecessary", () => {
    describe("when there are no paths set", () => {
      beforeEach(() => {
        const loadSettings = {
          ...lumine.applicationDelegate.getWindowLoadSettings(),
          hasOpenFiles: false,
        };
        spyOn(lumine.applicationDelegate, "getWindowLoadSettings").and.returnValue(loadSettings);
      });

      it("opens an empty buffer", () => {
        spyOn(lumine.workspace, "open");
        lumine.openInitialEmptyEditorIfNecessary();
        expect(lumine.workspace.open).toHaveBeenCalledWith(null, {
          pending: true,
        });
      });

      it("does not open an empty buffer when a buffer is already open", async () => {
        await lumine.workspace.open();
        spyOn(lumine.workspace, "open");
        lumine.openInitialEmptyEditorIfNecessary();
        expect(lumine.workspace.open).not.toHaveBeenCalled();
      });

      it("does not open an empty buffer when core.openEmptyEditorOnStart is false", () => {
        lumine.config.set("core.openEmptyEditorOnStart", false);
        spyOn(lumine.workspace, "open");
        lumine.openInitialEmptyEditorIfNecessary();
        expect(lumine.workspace.open).not.toHaveBeenCalled();
      });
    });

    describe("when the project has a path", () => {
      beforeEach(() => {
        const loadSettings = {
          ...lumine.applicationDelegate.getWindowLoadSettings(),
          hasOpenFiles: true,
        };
        spyOn(lumine.applicationDelegate, "getWindowLoadSettings").and.returnValue(loadSettings);
        spyOn(lumine.workspace, "open");
      });

      it("does not open an empty buffer", () => {
        lumine.openInitialEmptyEditorIfNecessary();
        expect(lumine.workspace.open).not.toHaveBeenCalled();
      });
    });
  });

  describe("adding a project folder", () => {
    it("does nothing if the user dismisses the file picker", async () => {
      const projectRoots = lumine.project.getPaths();
      spyOn(lumine.window, "pickFolder").and.returnValue(Promise.resolve(null));
      await lumine.addProjectFolder();
      expect(lumine.project.getPaths()).toEqual(projectRoots);
    });

    describe("when there is no saved state for the added folders", () => {
      beforeEach(() => {
        spyOn(lumine, "loadProjectState").and.returnValue(
          Promise.resolve({ state: null, reservationId: null }),
        );
        spyOn(lumine, "attemptRestoreProjectStateForPaths");
      });

      it("adds the selected folder to the project", async () => {
        lumine.project.setPaths([]);
        const tempDirectory = temp.mkdirSync("a-new-directory");
        spyOn(lumine.window, "pickFolder").and.returnValue(Promise.resolve([tempDirectory]));
        await lumine.addProjectFolder();
        expect(lumine.project.getPaths()).toEqual([tempDirectory]);
        expect(lumine.attemptRestoreProjectStateForPaths).not.toHaveBeenCalled();
      });
    });

    describe("when there is saved state for the relevant directories", () => {
      const state = Symbol("savedState");

      beforeEach(() => {
        spyOn(lumine, "loadProjectState").and.callFake((dirs) =>
          Promise.resolve({
            state: dirs.join(":") === __dirname ? state : null,
            reservationId: null,
          }),
        );
        spyOn(lumine, "attemptRestoreProjectStateForPaths");
        spyOn(lumine.window, "pickFolder").and.returnValue(Promise.resolve([__dirname]));
        lumine.project.setPaths([]);
      });

      describe("when there are no project folders", () => {
        it("attempts to restore the project state", async () => {
          await lumine.addProjectFolder();
          expect(lumine.attemptRestoreProjectStateForPaths).toHaveBeenCalledWith(state, [
            __dirname,
          ]);
          expect(lumine.project.getPaths()).toEqual([]);
        });
      });

      describe("when there are already project folders", () => {
        const openedPath = path.join(__dirname, "fixtures");

        beforeEach(() => lumine.project.setPaths([openedPath]));

        it("does not attempt to restore the project state, instead adding the project paths", async () => {
          await lumine.addProjectFolder();
          expect(lumine.attemptRestoreProjectStateForPaths).not.toHaveBeenCalled();
          expect(lumine.project.getPaths()).toEqual([openedPath, __dirname]);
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
        expect(restoredURIs).toEqual([filePath1, filePath2, filePath3]);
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

        expect(env2.workspace.paneForURI("lumine://persistent-item")).toBeTruthy();
        expect(env2.workspace.getLeftDock().isVisible()).toBe(true);
        env2.destroy();
      });

      describe("when a dock has a non-text editor", () => {
        it("doesn't prompt the user to restore state", async () => {
          const dock = lumine.workspace.getLeftDock();
          dock.getActivePane().addItem({
            getAllowedLocations: () => ["left"],
            getTitle() {
              return "title";
            },
            element: document.createElement("div"),
          });
          const state = {};
          spyOn(lumine.window, "confirm");
          await lumine.attemptRestoreProjectStateForPaths(state, [__dirname], [__filename]);
          expect(lumine.window.confirm).not.toHaveBeenCalled();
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
        it("prompts the user to restore the state", async () => {
          const dock = lumine.workspace.getLeftDock();
          editor.getAllowedLocations = () => ["center", "left"];
          lumine.workspace.paneForItem(editor).moveItemToPane(editor, dock.getActivePane());
          spyOn(lumine.window, "confirm").and.returnValue(Promise.resolve(1));
          spyOn(lumine.project, "addPath");
          spyOn(lumine.workspace, "open");
          const state = Symbol("state");
          await lumine.attemptRestoreProjectStateForPaths(state, [__dirname], [__filename]);
          expect(lumine.window.confirm).toHaveBeenCalled();
        });
      });

      it("prompts the user to restore the state in a new window, discarding it and adding folder to current window", async () => {
        jasmine.useRealClock();
        spyOn(lumine.window, "confirm").and.returnValue(Promise.resolve(1));
        spyOn(lumine.project, "addPaths");
        spyOn(lumine.workspace, "open");
        const state = Symbol("state");

        await lumine.attemptRestoreProjectStateForPaths(state, [__dirname], [__filename]);
        expect(lumine.window.confirm).toHaveBeenCalled();
        await conditionPromise(() => lumine.project.addPaths.calls.count() === 1);

        expect(lumine.project.addPaths).toHaveBeenCalledWith([__dirname]);
        expect(lumine.workspace.open.calls.count()).toBe(1);
        expect(lumine.workspace.open).toHaveBeenCalledWith(__filename);
      });

      it("prompts the user to restore the state in a new window, opening a new window", async () => {
        jasmine.useRealClock();
        spyOn(lumine.window, "confirm").and.returnValue(Promise.resolve(0));
        spyOn(lumine.application, "openWindow");
        const state = Symbol("state");

        await lumine.attemptRestoreProjectStateForPaths(state, [__dirname], [__filename]);
        expect(lumine.window.confirm).toHaveBeenCalled();
        await conditionPromise(() => lumine.application.openWindow.calls.count() === 1);
        expect(lumine.application.openWindow).toHaveBeenCalledWith({
          pathsToOpen: [__dirname, __filename],
          newWindow: true,
          devMode: lumine.window.isDevMode(),
          safeMode: lumine.window.isSafeMode(),
        });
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
      expect(await env.project.setState([dirB])).toBe(true);
      await env.workspace.open(fileB);
      const state = env.serialize({ isUnloading: true });
      state.uriHistory = {
        version: 1,
        history: [{ id: 91, uri: "lumine://core/obsolete-project", handled: true, host: "core" }],
        nextId: 91,
      };
      expect(await env.project.setState([dirA])).toBe(true);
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
        restoreSessionState: jasmine
          .createSpy("restoreSessionState")
          .and.callFake(function (incoming) {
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
      jasmine.useRealClock();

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
      expect(await env.stateStore.connect()).toBe(true);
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

      expect(await env.project.setState([dirB])).toBe(true);
      expect(env.project.getPaths()).toEqual([dirB]);
      expect(openPaths(env)).toEqual([]);

      await env.workspace.open(fileB);

      expect(await env.project.setState([dirA])).toBe(true);
      expect(env.project.getPaths()).toEqual([dirA]);
      expect(openPaths(env)).toEqual([fileA]);

      expect(await env.project.setState([dirB])).toBe(true);
      expect(openPaths(env)).toEqual([fileB]);
    });

    it("carries unsaved changes across and back", async () => {
      const editor = await env.workspace.open(fileA);
      editor.setText("edited but never saved");

      expect(await env.project.setState([dirB])).toBe(true);
      expect(await env.project.setState([dirA])).toBe(true);

      expect(openPaths(env)).toEqual([fileA]);
      expect(env.workspace.getActiveTextEditor().getText()).toBe("edited but never saved");
      expect(env.workspace.getActiveTextEditor().getFileState()).toBe("modified");
    });

    it("starts clean when the incoming project has no saved state", async () => {
      await env.workspace.open(fileA);

      expect(await env.project.setState([dirB])).toBe(true);
      expect(env.project.getPaths()).toEqual([dirB]);
      expect(env.workspace.getCenter().getPaneItems()).toEqual([]);
    });

    it("opens an empty editor for a project with no saved state when configured to", async () => {
      env.config.set("core.openEmptyEditorOnStart", true);
      await env.workspace.open(fileA);

      expect(await env.project.setState([dirB])).toBe(true);
      expect(openPaths(env)).toEqual([undefined]);
    });

    it("destroys the outgoing project's buffers", async () => {
      await env.workspace.open(fileA);
      const buffer = env.project.getBuffers()[0];

      expect(await env.project.setState([dirB])).toBe(true);

      expect(buffer.isDestroyed()).toBe(true);
      expect(env.project.getBuffers()).toEqual([]);
    });

    // The docks belong to the window, not to the project: a tree view, a
    // terminal or a panel must keep running across a project change.
    it("leaves the docks alone", async () => {
      const dockItem = {
        element: document.createElement("div"),
        getTitle: () => "Dock Item",
        getURI: () => "lumine://dock-item",
        getDefaultLocation: () => "bottom",
        shouldPromptToSave: jasmine.createSpy("dock save prompt").and.returnValue(true),
        save: jasmine.createSpy("dock save"),
      };
      spyOn(env.applicationDelegate, "confirm").and.returnValue(Promise.resolve(1));
      await env.workspace.open(dockItem, { activatePane: false });
      env.workspace.getBottomDock().show();
      await env.workspace.open(fileA);

      expect(await env.project.setState([dirB])).toBe(true);

      expect(env.workspace.paneForURI("lumine://dock-item")).toBe(
        env.workspace.getBottomDock().getActivePane(),
      );
      expect(env.workspace.getBottomDock().isVisible()).toBe(true);
      expect(env.workspace.getCenter().getPaneItems()).toEqual([]);
      expect(dockItem.shouldPromptToSave).not.toHaveBeenCalled();
      expect(dockItem.save).not.toHaveBeenCalled();
    });

    it("does nothing when the paths are already open", async () => {
      await env.workspace.open(fileA);

      expect(await env.project.setState([dirA])).toBe(false);
      expect(env.project.getPaths()).toEqual([dirA]);
      expect(openPaths(env)).toEqual([fileA]);
    });

    it("does nothing when given no paths", async () => {
      await env.workspace.open(fileA);

      expect(await env.project.setState([])).toBe(false);
      expect(env.project.getPaths()).toEqual([dirA]);
      expect(openPaths(env)).toEqual([fileA]);
    });

    it("leaves the window alone when the user cancels at the save prompt", async () => {
      await env.workspace.open(fileA);
      spyOn(env.workspace, "confirmClose").and.returnValue(Promise.resolve(false));

      expect(await env.project.setState([dirB])).toBe(false);
      expect(env.project.getPaths()).toEqual([dirA]);
      expect(openPaths(env)).toEqual([fileA]);
    });

    it("runs overlapping switches in order against the project each one leaves open", async () => {
      const editor = await env.workspace.open(fileA);
      editor.setText("unsaved outgoing text");
      let confirm;
      const confirmation = new Promise((resolve) => {
        confirm = resolve;
      });
      spyOn(env.workspace, "confirmClose").and.returnValue(confirmation);

      const toB = env.project.setState([dirB]);
      await conditionPromise(() => env.workspace.confirmClose.calls.count() === 1);
      const backToA = env.project.setState([dirA]);
      await Promise.resolve();
      expect(env.workspace.confirmClose.calls.count()).toBe(1);
      confirm(true);

      expect(await toB).toBe(true);
      expect(await backToA).toBe(true);
      expect(env.project.getPaths()).toEqual([dirA]);
      expect(env.workspace.getActiveTextEditor().getText()).toBe("unsaved outgoing text");
    });

    it("invalidates pending and queued switches on destruction and releases a late reservation", async () => {
      await env.workspace.open(fileA);
      const project = env.project;
      let startLoad, finishLoad;
      const loadStarted = new Promise((resolve) => (startLoad = resolve));
      spyOn(env, "loadProjectState").and.callFake(() => {
        startLoad();
        return new Promise((resolve) => (finishLoad = resolve));
      });
      spyOn(env, "restoreStateIntoThisEnvironment").and.callThrough();
      spyOn(env, "releaseUnusedProjectStateReservation").and.returnValue(Promise.resolve());
      const pending = project.setState([dirB]).catch((error) => error);
      await loadStarted;
      const queued = project.setState([dirA]).catch((error) => error);
      env.destroy();
      const future = project.setState([dirB]).catch((error) => error);
      finishLoad({ state: { project: { paths: [dirB] } }, reservationId: "late-adoption" });

      for (const result of [pending, queued, future]) expect((await result).code).toBe("ABORT_ERR");
      expect(env.loadProjectState).toHaveBeenCalledTimes(1);
      expect(env.restoreStateIntoThisEnvironment).not.toHaveBeenCalled();
      expect(env.releaseUnusedProjectStateReservation).toHaveBeenCalledOnceWith("late-adoption", [
        dirB,
      ]);
    });

    it("restores documents without reading or overriding the native display mode", async () => {
      const incoming = await savedIncomingState();
      spyOn(env.window, "isFullScreen").and.callThrough();
      spyOn(env.window, "setFullScreen").and.callThrough();
      spyOn(env, "deserialize").and.callThrough();
      await env.restoreStateIntoThisEnvironment(incoming);
      expect(env.deserialize).toHaveBeenCalled();
      expect(env.window.isFullScreen).not.toHaveBeenCalled();
      expect(env.window.setFullScreen).not.toHaveBeenCalled();
      expect(incoming.fullScreen).toBeUndefined();
    });

    for (const invalidation of ["reset", "destroy"]) {
      it(`does not deserialize URI, project, or workspace state after ${invalidation} during project storage restoration`, async () => {
        const incoming = await savedIncomingState();
        if (invalidation === "reset") prepareForReset();
        spyOn(env, "loadProjectState").and.returnValue(
          Promise.resolve({ state: incoming, reservationId: null }),
        );
        spyOn(env.window, "isFullScreen").and.resolveTo(false);
        spyOn(env.window, "setFullScreen").and.resolveTo();
        let startPackages, finishPackages;
        let firstStorageSwitch = true;
        const packagesStarted = new Promise((resolve) => (startPackages = resolve));
        spyOn(env.packages.storage, "switchProject").and.callFake(() => {
          if (!firstStorageSwitch) return Promise.resolve();
          firstStorageSwitch = false;
          startPackages();
          return new Promise((resolve) => (finishPackages = resolve));
        });
        const project = env.project;
        const workspace = env.workspace;
        const uriHandlers = env.uriHandlers;
        spyOn(uriHandlers, "deserialize").and.callThrough();
        spyOn(project, "deserialize").and.callThrough();
        spyOn(workspace, "deserialize").and.callThrough();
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

        expect((await transition).code).toBe("ABORT_ERR");
        expect(uriHandlers.deserialize).not.toHaveBeenCalled();
        expect(project.deserialize).not.toHaveBeenCalled();
        expect(workspace.deserialize).not.toHaveBeenCalled();
        expect(uriHandlers.serialize()).toEqual(currentHistory);
        expect(project.getPaths()).toEqual(currentPaths);
        if (invalidation === "reset") {
          expect(openPaths(env)).toEqual([fileA]);
          expect(workspace.getActiveTextEditor()).toBe(editor);
          expect(editor.getText()).toBe("Current generation after package reset");
          expect(editor.isDestroyed()).toBe(false);
        }
      });
    }

    it("refuses a new project switch while an environment reset is still pending", async () => {
      await env.workspace.open(fileA);
      prepareForReset();
      let startReset, finishReset;
      const resetStarted = new Promise((resolve) => (startReset = resolve));
      const unwatch = env.themes.unwatchUserStylesheet.bind(env.themes);
      const unwatchSpy = spyOn(env.themes, "unwatchUserStylesheet").and.callFake(async () => {
        startReset();
        await new Promise((resolve) => (finishReset = resolve));
        await unwatch();
      });
      spyOn(env, "saveState").and.callThrough();
      spyOn(env, "loadProjectState").and.callThrough();
      const resetting = env.reset();
      await resetStarted;
      const transition = await env.project.setState([dirB]).catch((error) => error);

      expect(transition.code).toBe("ABORT_ERR");
      expect(env.saveState).not.toHaveBeenCalled();
      expect(env.loadProjectState).not.toHaveBeenCalled();
      finishReset();
      await resetting;
      unwatchSpy.and.callThrough();
    });

    it("rejects files and missing folders before changing the outgoing session", async () => {
      const editor = await env.workspace.open(fileA);
      spyOn(env, "saveState").and.callThrough();
      for (const requested of [fileB, path.join(dirB, "missing"), null]) {
        await expectAsync(env.project.setState([requested])).toBeRejected();
        expect(env.project.getPaths()).toEqual([dirA]);
        expect(env.workspace.getActiveTextEditor()).toBe(editor);
      }
      expect(env.saveState).not.toHaveBeenCalled();
    });

    it("allows a later switch after an earlier one rejects", async () => {
      await env.workspace.open(fileA);
      const rejected = env.project.setState([fileB]);
      const valid = env.project.setState([dirB]);
      await expectAsync(rejected).toBeRejected();
      expect(await valid).toBe(true);
      expect(env.project.getPaths()).toEqual([dirB]);
    });

    it("leaves editors open when the target disappears during the save prompt", async () => {
      const editor = await env.workspace.open(fileA);
      spyOn(env.workspace, "confirmClose").and.callFake(async () => {
        fs.unlinkSync(fileB);
        fs.rmdirSync(dirB);
        return true;
      });

      await expectAsync(env.project.setState([dirB])).toBeRejected();
      expect(env.project.getPaths()).toEqual([dirA]);
      expect(env.workspace.getActiveTextEditor()).toBe(editor);
      expect(editor.isDestroyed()).toBe(false);
    });

    it("leaves editors open when the target disappears during its state read", async () => {
      const editor = await env.workspace.open(fileA);
      spyOn(env, "loadProjectState").and.callFake(async () => {
        fs.unlinkSync(fileB);
        fs.rmdirSync(dirB);
        return { state: null, reservationId: null };
      });

      await expectAsync(env.project.setState([dirB])).toBeRejected();
      expect(env.project.getPaths()).toEqual([dirA]);
      expect(env.workspace.getActiveTextEditor()).toBe(editor);
    });

    it("persists the result of saving during confirmation", async () => {
      const editor = await env.workspace.open(fileA);
      editor.setText("saved during confirmation");
      spyOn(env.workspace, "confirmClose").and.callFake(async () => {
        await editor.save();
        return true;
      });

      expect(await env.project.setState([dirB])).toBe(true);
      env.workspace.confirmClose.and.returnValue(Promise.resolve(true));
      expect(await env.project.setState([dirA])).toBe(true);
      expect(env.workspace.getActiveTextEditor().getText()).toBe("saved during confirmation");
      expect(env.workspace.getActiveTextEditor().getFileState()).toBe("unmodified");
    });

    it("persists a new path chosen by Save As during confirmation", async () => {
      const editor = await env.workspace.open(fileA);
      const renamed = path.join(dirA, "renamed.txt");
      spyOn(env.workspace, "confirmClose").and.callFake(async () => {
        await editor.saveAs(renamed);
        return true;
      });

      expect(await env.project.setState([dirB])).toBe(true);
      env.workspace.confirmClose.and.returnValue(Promise.resolve(true));
      expect(await env.project.setState([dirA])).toBe(true);
      expect(openPaths(env)).toEqual([renamed]);
    });

    it("keeps retained dock editor buffers registered and shares them with restored editors", async () => {
      const { buffer, dockEditor, dockItem } = await addDockEditor(fileA);
      await env.workspace.open(fileA);
      expect(await env.project.setState([dirB])).toBe(true);
      dockEditor.setText("edited from the retained dock");
      expect(await env.project.setState([dirA])).toBe(true);

      expect(env.project.getBuffers()).toEqual([buffer]);
      expect(buffer.isDestroyed()).toBe(false);
      expect(env.workspace.getActiveTextEditor().getBuffer()).toBe(buffer);
      expect(env.workspace.getActiveTextEditor().getText()).toBe("edited from the retained dock");
      expect(env.workspace.paneForItem(dockItem)).toBe(
        env.workspace.getBottomDock().getActivePane(),
      );
      env.workspace.getActiveTextEditor().undo();
      expect(dockEditor.getText()).toBe("aaa");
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

      expect(await env.project.setState([dirB])).toBe(true);
      expect(await env.project.setState([dirA])).toBe(true);
      const restored = env.workspace.getActiveTextEditor();
      expect(restored.getSelectedBufferRange().serialize()).toEqual([
        [1, 1],
        [1, 3],
      ]);
      expect(restored.getLastSelection().isReversed()).toBe(true);
      expect(restored.displayLayer.foldRangesSnapshot().map((range) => range.serialize())).toEqual(
        folds,
      );
      expect(restored.displayLayer).not.toBe(dockEditor.displayLayer);
      expect(restored.selectionsMarkerLayer).not.toBe(dockEditor.selectionsMarkerLayer);
      await env.workspace.paneForItem(restored).destroyItem(restored, true);
      expect(dockEditor.displayLayer.isDestroyed()).toBe(false);
      dockEditor.insertText("still editable");
      expect(dockEditor.getText()).toContain("still editable");
    });

    it("adopts another window's saved center without reusing a live dock's layer identities", async () => {
      fs.writeFileSync(fileB, "one\ntwo\nthree\nfour\nfive\n");
      const { buffer, dockEditor } = await addDockEditor(fileB);
      dockEditor.setCursorBufferPosition([0, 1]);
      const source = buildEnvironment();
      try {
        source.project.setPaths([dirB]);
        const editor = await source.workspace.open(fileB);
        expect(editor.displayLayer.id).toBe(dockEditor.displayLayer.id);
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
      spyOn(env.applicationDelegate, "reserveProjectStateAdoption").and.returnValue(
        Promise.resolve({ allowed: true, reservationId: null }),
      );

      expect(await env.project.setState([dirB])).toBe(true);
      const restored = env.workspace.getActiveTextEditor();
      expect(restored.getBuffer()).toBe(buffer);
      expect(restored.getSelectedBufferRange().serialize()).toEqual([
        [1, 1],
        [1, 3],
      ]);
      expect(restored.isFoldedAtBufferRow(2)).toBe(true);
      expect(restored.displayLayer).not.toBe(dockEditor.displayLayer);
      expect(restored.selectionsMarkerLayer).not.toBe(dockEditor.selectionsMarkerLayer);
      expect(dockEditor.getCursorBufferPosition().serialize()).toEqual([0, 1]);
      await env.workspace.paneForItem(restored).destroyItem(restored, true);
      expect(dockEditor.displayLayer.isDestroyed()).toBe(false);
      expect(dockEditor.selectionsMarkerLayer.isDestroyed()).toBe(false);
    });

    it("recovers the outgoing session if incoming project deserialization fails", async () => {
      await env.workspace.open(fileA);
      expect(await env.project.setState([dirB])).toBe(true);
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
      spyOn(env.project, "deserialize").and.callFake(async (...args) => {
        await deserialize(...args);
        if (!failed) {
          failed = true;
          throw new Error("Incoming project failed");
        }
      });

      await expectAsync(env.project.setState([dirA])).toBeRejectedWithError(
        "Incoming project failed",
      );
      expect(env.project.getPaths()).toEqual([dirB]);
      expect(openPaths(env)).toEqual([fileB]);
      expect(env.workspace.getActiveTextEditor().getText()).toBe("unsaved B");
      expect(env.config.get("editor.tabLength")).toBe(7);
      expect(env.config.get("editor.tabLength", { scope: ["source.js"] })).toBe(5);
      expect(env.config.projectFile).toBe(projectFile);
    });

    it("preserves project configuration and both errors when incoming and outgoing restoration fail", async () => {
      await env.workspace.open(fileA);
      const projectFile = path.join(dirA, "project.json");
      env.config.resetProjectSettings(
        {
          "*": { editor: { tabLength: 7 } },
          ".source.js": { editor: { tabLength: 5 } },
        },
        projectFile,
      );
      spyOn(env, "loadProjectState").and.returnValue(
        Promise.resolve({ state: { project: { paths: [dirB] } }, reservationId: null }),
      );
      const incomingError = new Error("Incoming project restoration failed");
      const outgoingError = new Error("Outgoing project rollback failed");
      let restoration = 0;
      spyOn(env, "restoreStateIntoThisEnvironment").and.callFake(async () => {
        throw ++restoration === 1 ? incomingError : outgoingError;
      });
      let failure;

      await env.project.setState([dirB]).catch((error) => (failure = error));

      expect(failure instanceof AggregateError).toBe(true);
      expect(failure.errors).toEqual([incomingError, outgoingError]);
      expect(failure.errors[0]).toBe(incomingError);
      expect(failure.cause).toBe(incomingError);
      expect(env.restoreStateIntoThisEnvironment).toHaveBeenCalledTimes(2);
      expect(env.config.get("editor.tabLength")).toBe(7);
      expect(env.config.get("editor.tabLength", { scope: ["source.js"] })).toBe(5);
      expect(env.config.projectFile).toBe(projectFile);
    });

    it("replaces inactive document recovery data when changing sessions", async () => {
      await env.workspace.open(fileA);
      env.packages.documentStates = { "inactive-package": { value: "saved A" } };
      expect(await env.project.setState([dirB])).toBe(true);
      const windowPackageStates = { "inactive-package": { value: "current window" } };
      env.packages.documentStates = windowPackageStates;
      expect(await env.project.setState([dirA])).toBe(true);
      expect(env.packages.documentStates).not.toBe(windowPackageStates);
      expect(env.packages.getDocumentState("inactive-package")).toEqual({ value: "saved A" });
    });

    it("restores package-owned documents across projects while preserving its live dock", async () => {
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
      const activate = spyOn(env.packages, "activatePackage").and.callThrough();

      expect(await env.project.setState([dirB])).toBe(true);
      expect(pack.mainModule.restoreSessionState).toHaveBeenCalledWith({});
      expect(pack.mainModule.state).toEqual({});
      pack.mainModule.state = stateB;
      await env.workspace.open(fileB);
      const windowStates = { "inactive-package": { value: "window" } };
      env.packages.documentStates = windowStates;
      const deserializeWorkspace = env.workspace.deserialize.bind(env.workspace);
      spyOn(env.workspace, "deserialize").and.callFake((...args) => {
        expect(pack.mainModule.state).toEqual(stateA);
        return deserializeWorkspace(...args);
      });

      expect(await env.project.setState([dirA])).toBe(true);
      expect(pack.mainModule.restoreSessionState).toHaveBeenCalledWith(stateA);
      expect(pack.mainModule.state).toEqual(stateA);
      expect(env.packages.getActivePackage(pack.name)).toBe(pack);
      expect(activate).not.toHaveBeenCalled();
      expect(env.packages.documentStates).not.toBe(windowStates);
      expect(env.packages.getDocumentState("inactive-package")).toBeUndefined();
      expect(env.workspace.paneForItem(dockItem)).toBe(dockPane);
      expect(dockPane.getActiveItem()).toBe(dockItem);
      expect(env.workspace.getBottomDock().isVisible()).toBe(true);
      expect(openPaths(env)).toEqual([fileA]);
    });

    it("rolls active package state back when an incoming restore hook rejects", async () => {
      const stateA = { documents: [{ filePath: fileA, text: "unsaved A" }] };
      const stateB = { documents: [{ filePath: fileB, text: "unsaved B" }] };
      const pack = addDocumentStatePackage(stateA);
      await env.workspace.open(fileA);
      expect(await env.project.setState([dirB])).toBe(true);
      pack.mainModule.state = stateB;
      await env.workspace.open(fileB);
      let rejectIncoming = true;
      pack.mainModule.restoreSessionState.and.callFake(function (state) {
        this.state = structuredClone(state);
        if (rejectIncoming) {
          rejectIncoming = false;
          throw new Error("Package state restoration failed");
        }
      });

      await expectAsync(env.project.setState([dirA])).toBeRejectedWithError(
        "Package state restoration failed",
      );
      expect(pack.mainModule.restoreSessionState.calls.mostRecent().args).toEqual([stateB]);
      expect(pack.mainModule.state).toEqual(stateB);
      expect(env.packages.getActivePackage(pack.name)).toBe(pack);
      expect(env.project.getPaths()).toEqual([dirB]);
      expect(openPaths(env)).toEqual([fileB]);
    });
  });

  describe("::unloadEditorWindow()", () => {
    it("saves the BlobStore so it can be loaded after reload", () => {
      const configDirPath = temp.mkdirSync("lumine-spec-environment");
      const fakeBlobStore = jasmine.createSpyObj("blob store", ["save"]);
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
      spyOn(lumineEnvironment.stateStore, "close");
      spyOn(lumineEnvironment.projectStateIndex, "close");
      spyOn(lumineEnvironment.workspace, "closeStateStore");

      lumineEnvironment.unloadEditorWindow();

      expect(lumineEnvironment.document.body.style.opacity).toBe("0");
      expect(fakeBlobStore.save).toHaveBeenCalled();
      expect(lumineEnvironment.stateStore.close).toHaveBeenCalled();
      expect(lumineEnvironment.projectStateIndex.close).toHaveBeenCalled();
      expect(lumineEnvironment.workspace.closeStateStore).toHaveBeenCalled();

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
      spyOn(lumine.applicationDelegate, "getWindowLoadSettings").and.returnValue(loadSettings);

      environment = new Environment({
        applicationDelegate: lumine.applicationDelegate,
        enablePersistence: false,
        updateProcessEnv: () => Promise.resolve(),
      });
      environment.initialize({
        window,
        document: document.implementation.createHTMLDocument(),
      });
      spyOn(environment, "loadState").and.returnValue(Promise.resolve(state));
      spyOn(environment, "displayWindow").and.returnValue(Promise.resolve());
      spyOn(environment.packages, "loadPackages");
      spyOn(environment.history, "loadState").and.returnValue(Promise.resolve());
      spyOn(environment, "openInitialEmptyEditorIfNecessary");
      return environment;
    };

    afterEach(() => environment?.destroy());

    it("keeps a partial restore out of automatic saves, project switches and native close", async () => {
      jasmine.useRealClock();
      const env = buildEnvironment({ initialProjectRoots: [] });
      env.saveStateDebounceInterval = 5;
      const restoring = Promise.withResolvers();
      const release = Promise.withResolvers();
      spyOn(env.packages, "activate").and.resolveTo();
      spyOn(env, "deserialize").and.callFake(() => {
        restoring.resolve();
        return release.promise;
      });
      const write = spyOn(env, "persistState").and.resolveTo();
      const opening = env.startEditorWindow();
      try {
        await restoring.promise;
        env.document.dispatchEvent(new KeyboardEvent("keydown"));
        await wait(25);
        expect(await env.prepareToUnloadEditorWindow({ id: "partial" })).toBeFalse();
        await expectAsync(env.saveState()).toBeRejectedWith(
          jasmine.objectContaining({ code: "ABORT_ERR" }),
        );
        await expectAsync(env.project.setState([__dirname])).toBeRejectedWith(
          jasmine.objectContaining({ code: "ABORT_ERR" }),
        );
        expect(write).not.toHaveBeenCalled();
      } finally {
        release.resolve();
        await opening;
      }
      await conditionPromise(() => write.calls.count() === 1, "the deferred checkpoint");
    });

    for (const alreadyInitialized of [false, true]) {
      const initialization = alreadyInitialized ? "already initialized" : "initialized at startup";
      it(`restores a package ${initialization} once before activation`, async () => {
        const name = "package-with-serialization";
        const recovered = { someNumber: 40 };
        const env = buildEnvironment({
          initialProjectRoots: [],
          state: { documentStates: { [name]: recovered } },
        });
        const pack = env.packages.loadPackage(path.join(__dirname, "fixtures", "packages", name));
        pack.requireMainModule();
        const main = (pack.mainModule = {
          ...pack.mainModule,
          activate() {
            expect(this.someNumber).toBe(40);
            this.someNumber += 2;
          },
        });
        if (alreadyInitialized) pack.initializeForExternalUse("preloaded package");
        const restore = spyOn(main, "restoreSessionState").and.callThrough();
        env.packages.loadPackages.and.callFake(() =>
          pack.initializeForExternalUse("initial package bootstrap"),
        );

        await env.startEditorWindow();

        expect(restore).toHaveBeenCalledOnceWith(recovered);
        expect(restore.calls.first().args[0]).not.toBe(recovered);
        expect(main.someNumber).toBe(42);

        restore.calls.reset();
        await env.deserialize({ documentStates: { [name]: { someNumber: 17 } } });
        expect(restore).toHaveBeenCalledOnceWith({ someNumber: 17 });
        expect(main.someNumber).toBe(17);
      });
    }

    it("adds launch roots before packages activate and does not announce them twice", async () => {
      const projectRoot = temp.mkdirSync("startup-project-");
      const env = buildEnvironment({ initialProjectRoots: [projectRoot] });
      spyOn(env.packages, "activate").and.callFake(async () => {
        expect(env.project.getPaths()).toEqual([projectRoot]);
        await Promise.resolve();
      });

      await env.startEditorWindow();

      const didChangePaths = jasmine.createSpy("didChangePaths");
      const subscription = env.project.onDidChangePaths(didChangePaths);
      await env.openLocations([{ pathToOpen: projectRoot, isDirectory: true }]);
      subscription.dispose();

      expect(env.packages.activate).toHaveBeenCalled();
      expect(didChangePaths).not.toHaveBeenCalled();
    });

    it("keeps restored project order and appends launch roots before opening docks", async () => {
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
      spyOn(env.packages, "activate").and.callFake(async () => {
        expect(env.project.getPaths()).toEqual([secondRestoredRoot, addedRoot, firstRestoredRoot]);
        await Promise.resolve();
      });
      spyOn(env.workspace, "openDefaultDockItems").and.callFake(async () => {
        expect(env.project.getPaths()).toEqual([firstRestoredRoot, secondRestoredRoot, addedRoot]);
      });

      await env.startEditorWindow();

      expect(env.packages.activate).toHaveBeenCalled();
      expect(env.workspace.openDefaultDockItems).toHaveBeenCalled();
      expect(env.project.getPaths()).toEqual([firstRestoredRoot, secondRestoredRoot, addedRoot]);
    });

    it("restores launch roots before opening docks when saved project paths are empty", async () => {
      const projectRoot = temp.mkdirSync("startup-empty-saved-project-");
      const env = buildEnvironment({
        initialProjectRoots: [projectRoot],
        state: { project: { buffers: [], paths: [] } },
      });
      spyOn(env.packages, "activate").and.resolveTo();
      spyOn(env.workspace, "openDefaultDockItems").and.callFake(async () => {
        expect(env.project.getPaths()).toEqual([projectRoot]);
      });
      const endInitialDockRestore = env.workspace.endInitialDockRestore.bind(env.workspace);
      spyOn(env.workspace, "endInitialDockRestore").and.callFake(() => {
        expect(env.project.getPaths()).toEqual([projectRoot]);
        endInitialDockRestore();
      });

      await env.startEditorWindow();

      expect(env.workspace.openDefaultDockItems).toHaveBeenCalled();
      expect(env.workspace.endInitialDockRestore).toHaveBeenCalled();
      const didChangePaths = jasmine.createSpy("didChangePaths");
      const subscription = env.project.onDidChangePaths(didChangePaths);
      try {
        await env.openLocations([{ pathToOpen: projectRoot, isDirectory: true }]);
      } finally {
        subscription.dispose();
      }
      expect(env.project.getPaths()).toEqual([projectRoot]);
      expect(didChangePaths).not.toHaveBeenCalled();
    });

    it("ignores a missing launch root without opening its parent or aborting startup", async () => {
      const parent = temp.mkdirSync("startup-missing-parent-");
      const missingRoot = path.join(parent, "missing");
      const env = buildEnvironment({ initialProjectRoots: [missingRoot] });
      spyOn(env.packages, "activate").and.callFake(async () => {
        expect(env.project.getPaths()).toEqual([]);
        await Promise.resolve();
      });

      await env.startEditorWindow();

      expect(env.packages.activate).toHaveBeenCalled();
      expect(env.project.getPaths()).toEqual([]);
    });

    it("restores an empty saved window while grammar discovery is pending", async () => {
      const state = {
        workspace: {
          paneContainers: {
            center: { main: { root: { deserializer: "Pane", items: [] } }, windows: [] },
          },
        },
      };
      const env = buildEnvironment({ initialProjectRoots: [], state });
      spyOn(env.window, "isSafeMode").and.returnValue(true);
      const restore = spyOn(env.workspace, "deserialize");
      const grammar = Promise.withResolvers();
      spyOn(env.packages, "activate").and.returnValue(grammar.promise);
      spyOn(env.packages, "getPendingInitialActivation").and.returnValue(grammar.promise);
      const shell = Promise.withResolvers();
      spyOn(env.packages, "getInitialShellReadiness").and.returnValue(shell.promise);
      const opened = spyOn(env.workspace, "openDefaultDockItems").and.resolveTo();
      const start = env.startEditorWindow();
      try {
        expect(opened).not.toHaveBeenCalled();
        shell.resolve();
        await start;
        expect(restore).toHaveBeenCalledTimes(1);
        expect(opened).toHaveBeenCalledTimes(1);
      } finally {
        grammar.resolve();
      }
    });

    it("keeps pane item deserialization behind document readiness", async () => {
      const state = { workspace: null };
      const env = buildEnvironment({ initialProjectRoots: [], state });
      spyOn(env.window, "isSafeMode").and.returnValue(true);
      state.workspace = env.workspace.serialize();
      state.workspace.paneContainers.center.main.root.items.push({ deserializer: "PackageView" });
      const grammar = Promise.withResolvers();
      spyOn(env.packages, "activate").and.returnValue(grammar.promise);
      spyOn(env.packages, "getInitialShellReadiness").and.resolveTo();
      const documentReadiness = spyOn(env.packages, "getPendingInitialActivation").and.returnValue(
        grammar.promise,
      );
      const deserialize = spyOn(env.workspace, "deserialize");
      const start = env.startEditorWindow();
      try {
        await conditionPromise(() => documentReadiness.calls.count() > 0);
        expect(deserialize).not.toHaveBeenCalled();
      } finally {
        grammar.resolve();
        await start;
      }
      expect(deserialize).toHaveBeenCalledTimes(1);
    });

    it("holds the initial dock restore open through activation and deserialization", async () => {
      const workspaceState = { paneContainers: {} };
      const env = buildEnvironment({
        initialProjectRoots: [],
        state: { workspace: workspaceState },
      });
      spyOn(env.workspace, "beginInitialDockRestore").and.callThrough();
      spyOn(env.workspace, "endInitialDockRestore").and.callThrough();
      spyOn(env.packages, "activate").and.callFake(async () => {
        expect(env.workspace.beginInitialDockRestore).toHaveBeenCalledWith(workspaceState);
        expect(env.workspace.endInitialDockRestore).not.toHaveBeenCalled();
      });
      spyOn(env, "deserialize").and.callFake(async () => {
        expect(env.workspace.endInitialDockRestore).not.toHaveBeenCalled();
      });
      spyOn(env.workspace, "openDefaultDockItems").and.callFake(async () => {
        expect(env.deserialize).toHaveBeenCalled();
        expect(env.workspace.endInitialDockRestore).not.toHaveBeenCalled();
      });

      await env.startEditorWindow();

      expect(env.packages.activate).toHaveBeenCalled();
      expect(env.deserialize).toHaveBeenCalled();
      expect(env.workspace.openDefaultDockItems).toHaveBeenCalled();
      expect(env.workspace.endInitialDockRestore).toHaveBeenCalled();
    });

    it("reserves default dock geometry before awaiting package resources or painting center", async () => {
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
      spyOn(env.packages, "activate").and.callFake(() => {
        env.workspace.addDefaultDockItem(() => item);
        entered();
        return resources;
      });

      const starting = env.startEditorWindow();
      let initialCenter;
      try {
        await bootstrapped;
        jasmine.attachToDOM(element);
        await new Promise(requestAnimationFrame);
        const dock = env.workspace.getLeftDock();
        expect(dock.isVisible()).toBe(true);
        expect(dock.getElement().getBoundingClientRect().width).toBe(233);
        expect(env.workspace.paneForItem(item)).toBeUndefined();
        initialCenter = env.workspace
          .getCenter()
          .paneContainer.getElement()
          .getBoundingClientRect();
        expect(initialCenter.width).toBeGreaterThan(0);
      } finally {
        release();
        await starting;
      }

      await new Promise(requestAnimationFrame);
      const finalCenter = env.workspace
        .getCenter()
        .paneContainer.getElement()
        .getBoundingClientRect();
      expect(finalCenter.left).toBe(initialCenter.left);
      expect(finalCenter.width).toBe(initialCenter.width);
      expect(env.workspace.getLeftDock().getElement().getBoundingClientRect().width).toBe(233);
      expect(env.workspace.getLeftDock().getActivePaneItem()).toBe(item);
    });

    for (const [launch, hasProject, hasOpenFiles, visible] of [
      ["a project", true, false, true],
      ["a project with an initial file", true, true, true],
      ["only an initial file", false, true, false],
      ["an empty window", false, false, true],
    ]) {
      it(`resolves default dock visibility when starting ${launch}`, async () => {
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
        spyOn(env.packages, "activate").and.callFake(async () => {
          env.workspace.addDefaultDockItem(() => item);
        });

        await env.startEditorWindow();

        expect(env.workspace.getLeftDock().isVisible()).toBe(visible);
        expect(Boolean(env.workspace.paneForItem(item))).toBe(visible);
      });
    }

    it("clears private states and the project index together", async () => {
      const env = buildEnvironment({ initialProjectRoots: [], clearWindowState: true });
      spyOn(env.stateStore, "clear").and.returnValue(Promise.resolve());
      spyOn(env.projectStateIndex, "clear").and.returnValue(Promise.resolve());

      await env.startEditorWindow();

      expect(env.stateStore.clear).toHaveBeenCalled();
      expect(env.projectStateIndex.clear).toHaveBeenCalled();
    });
  });

  describe("environment lifecycle cleanup", () => {
    let environment;

    beforeEach(() => {
      jasmine.useRealClock();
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

    it("waits for a surviving window operation before resetting packages or main panes", async () => {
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
      const packages = spyOn(environment.packages, "reset").and.callThrough();
      const resetWorkspace = spyOn(workspace, "reset").and.callThrough();
      const resetting = environment.reset();
      try {
        await flushMicrotasks();
        expect(packages).not.toHaveBeenCalled();
        expect(resetWorkspace).not.toHaveBeenCalled();
        expect(pane.isDestroyed()).toBe(false);
        await expectAsync(workspace.runWindowOperation([main], () => {})).toBeRejectedWithError(
          "The workspace windows are preparing to unload.",
        );
      } finally {
        release();
        await operation;
        await resetting;
      }
      expect(packages).toHaveBeenCalled();
      expect(resetWorkspace).toHaveBeenCalled();
      expect(pane.isDestroyed()).toBe(true);
      expect(workspace.windowOperations.size).toBe(0);
      expect(workspace.windowLifecycleChanging).toBe(false);
    });

    it("releases the reset window barrier when package cleanup rejects and permits another operation", async () => {
      const workspace = environment.workspace;
      const failure = new Error("Held reset failure");
      spyOn(environment.packages, "reset").and.rejectWith(failure);
      await expectAsync(environment.reset()).toBeRejectedWith(failure);
      expect(workspace.windowLifecycleChanging).toBe(false);
      await expectAsync(
        workspace.runWindowOperation([workspace.getMainWindow()], () => "ready"),
      ).toBeResolvedTo("ready");
    });

    it("disconnects presentation observers and pending frames when the environment is destroyed", () => {
      const root = document.createElement("div");
      jasmine.attachToDOM(root);
      environment.views.addWindowParticipant(root, {});
      const views = environment.views;
      const observer = views.participantObservers.get(document);
      const disconnect = spyOn(observer, "disconnect").and.callThrough();
      const update = jasmine.createSpy("queued document update");
      views.updateDocument(update);
      environment.destroy();
      expect(disconnect).toHaveBeenCalled();
      expect(views.participantObservers.size).toBe(0);
      views.performDocumentUpdate();
      expect(update).not.toHaveBeenCalled();
      root.remove();
    });

    it("resets the workspace, project, editor factory and registries after package reset rejects, then permits retry", async () => {
      const editor = await environment.workspace.open();
      const buffer = editor.getBuffer();
      const previousPane = environment.workspace.getCenter().getActivePane();
      environment.pathsWithWaitSessions.add("previous-session");
      const failure = Object.freeze(new Error("Package reset failed"));
      const packageReset = spyOn(environment.packages, "reset").and.rejectWith(failure);
      const factory = spyOn(environment.textEditorFactory, "clear").and.callThrough();
      const editors = spyOn(environment.textEditors, "clear").and.callThrough();
      const attach = spyOn(environment.repositories, "attachWorkspace").and.callThrough();
      const providers = spyOn(environment.repositories, "consumeServices").and.callThrough();
      const icons = spyOn(environment.icons, "clear").and.callThrough();
      const views = spyOn(environment.views, "clear").and.callThrough();

      await expectAsync(environment.reset()).toBeRejectedWith(failure);

      expect(previousPane.isDestroyed()).toBe(true);
      expect(editor.isDestroyed()).toBe(true);
      expect(buffer.isDestroyed()).toBe(true);
      expect(environment.workspace.getPaneItems()).toEqual([]);
      expect(environment.project.getBuffers()).toEqual([]);
      expect(environment.project.getPaths()).toEqual([]);
      expect(environment.textEditorFactory.managedEditors.size).toBe(0);
      expect(environment.textEditors.getEditors()).toEqual([]);
      for (const stage of [factory, editors, attach, providers, icons, views]) {
        expect(stage).toHaveBeenCalled();
      }
      expect(environment.pathsWithWaitSessions.size).toBe(0);
      expect(await environment.project.setState([])).toBe(false);

      packageReset.and.callThrough();
      const currentEditor = await environment.workspace.open();
      await environment.reset();
      expect(currentEditor.isDestroyed()).toBe(true);
      expect(environment.workspace.getPaneItems()).toEqual([]);
      expect(environment.project.getBuffers()).toEqual([]);
    });

    it("retains errors from early and late reset stages while still running final cleanup", async () => {
      const first = Object.freeze(new Error("Theme cleanup failed"));
      const second = new Error("First package reset failure");
      const third = new Error("Second package reset failure");
      const last = new Error("Workspace reset callback failed");
      const stopObserving = environment.themes.stopObservingThemeChanges.bind(environment.themes);
      const themes = spyOn(environment.themes, "stopObservingThemeChanges").and.callFake(() => {
        stopObserving();
        throw first;
      });
      spyOn(environment.packages, "reset").and.rejectWith(
        combineLifecycleErrors([second, third], "Package reset failed"),
      );
      const resetWorkspace = environment.workspace.reset.bind(environment.workspace);
      spyOn(environment.workspace, "reset").and.callFake((...args) => {
        resetWorkspace(...args);
        throw last;
      });
      const views = spyOn(environment.views, "clear").and.callThrough();
      const paste = spyOn(environment.pasteProviders, "clear").and.callThrough();
      environment.pathsWithWaitSessions.add("previous-session");
      const failure = await environment.reset().catch((error) => error);
      themes.and.callThrough();

      expect(failure instanceof AggregateError).toBe(true);
      expect(failure.errors).toEqual([first, second, third, last]);
      expect(failure.cause).toBe(first);
      expect(views).toHaveBeenCalled();
      expect(paste).toHaveBeenCalled();
      expect(environment.pathsWithWaitSessions.size).toBe(0);
      expect(await environment.project.setState([])).toBe(false);
    });

    it("does not resume reset stages or revive models after destruction during package reset", async () => {
      let started, finishReset;
      const entered = new Promise((resolve) => (started = resolve));
      const pending = new Promise((resolve) => (finishReset = resolve));
      spyOn(environment.packages, "reset").and.callFake(() => {
        started();
        return pending;
      });
      const workspace = environment.workspace;
      const project = environment.project;
      const factory = environment.textEditorFactory;
      const resetWorkspace = spyOn(workspace, "reset").and.callThrough();
      const resetProject = spyOn(project, "reset").and.callThrough();
      const clearFactory = spyOn(factory, "clear").and.callThrough();
      const reset = environment.reset().catch((error) => error);
      await entered;
      environment.destroy();
      finishReset();

      expect((await reset).code).toBe("ABORT_ERR");
      expect(resetWorkspace).not.toHaveBeenCalled();
      expect(resetProject).not.toHaveBeenCalled();
      expect(clearFactory).not.toHaveBeenCalled();
      expect(workspace.isDestroyed()).toBe(true);
      expect(project.isDestroyed()).toBe(true);
      expect(factory.destroyed).toBe(true);
      expect(environment.workspace).toBeNull();
      expect(environment.project).toBeNull();
      await expectAsync(environment.reset()).toBeRejectedWithError(
        "Environment reset was cancelled",
      );
    });

    for (const failDisposables of [false, true]) {
      it(`destroys every owned surface after a reentrant will-destroy failure${failDisposables ? " and composite cleanup failure" : ""}`, async () => {
        const editor = await environment.workspace.open();
        const buffer = editor.getBuffer();
        const workspace = environment.workspace;
        const project = environment.project;
        const factory = environment.textEditorFactory;
        const registry = environment.repositories;
        const primary = Object.freeze(new Error("Will-destroy callback failed"));
        const cleanup = new Error("Subscription cleanup failed");
        const willDestroy = jasmine.createSpy("will destroy").and.callFake(() => {
          expect(environment.workspace).toBe(workspace);
          expect(environment.project).toBe(project);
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
        const remaining = jasmine.createSpy("remaining subscription cleanup");
        environment.disposables.add(new Disposable(remaining));
        const stages = [
          spyOn(workspace, "destroy").and.callThrough(),
          spyOn(project, "destroy").and.callThrough(),
          spyOn(factory, "destroy").and.callThrough(),
          spyOn(registry, "destroy").and.callThrough(),
          spyOn(environment.fileWatchClient, "close").and.callThrough(),
          spyOn(environment.stateStore, "close").and.callThrough(),
          spyOn(environment.projectStateIndex, "close").and.callThrough(),
          spyOn(environment, "uninstallWindowEventHandler").and.callThrough(),
        ];
        let failure;
        try {
          environment.destroy();
        } catch (error) {
          failure = error;
        }

        if (failDisposables) {
          expect(failure instanceof AggregateError).toBe(true);
          expect(failure.errors).toEqual([primary, cleanup]);
          expect(failure.cause).toBe(primary);
        } else {
          expect(failure).toBe(primary);
        }
        expect(willDestroy).toHaveBeenCalledTimes(1);
        expect(remaining).toHaveBeenCalledTimes(1);
        expect(editor.isDestroyed()).toBe(true);
        expect(buffer.isDestroyed()).toBe(true);
        expect(workspace.isDestroyed()).toBe(true);
        expect(project.isDestroyed()).toBe(true);
        expect(factory.destroyed).toBe(true);
        expect(registry.destroyed).toBe(true);
        expect(environment.workspace).toBeNull();
        expect(environment.project).toBeNull();
        expect(environment.isDestroying).toBe(true);
        expect(() => environment.destroy()).not.toThrow();
        for (const stage of stages) expect(stage).toHaveBeenCalledTimes(1);
      });
    }
  });

  describe("::destroy()", () => {
    it("does not throw exceptions when unsubscribing from ipc events (regression)", async () => {
      jasmine.useRealClock();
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
      spyOn(lumineEnvironment.packages, "loadPackages").and.returnValue(Promise.resolve());
      spyOn(lumineEnvironment.packages, "activate").and.callFake(() => Promise.resolve());
      spyOn(lumineEnvironment, "displayWindow").and.returnValue(Promise.resolve());
      await lumineEnvironment.startEditorWindow();
      const themeManager = lumineEnvironment.themes;
      spyOn(themeManager, "destroy").and.callThrough();
      lumineEnvironment.unloadEditorWindow();
      lumineEnvironment.destroy();
      expect(themeManager.destroy).toHaveBeenCalled();
      expect(lumineEnvironment.themes).toBeNull();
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

    it("does not report shell-hook readiness before activated packages are ready", async () => {
      let resolveActivation;
      const activation = new Promise((resolve) => (resolveActivation = resolve));
      spyOn(lumineEnvironment.hooks, "trigger").and.returnValue(activation);
      let ready = false;

      const update = lumineEnvironment.updateProcessEnvAndTriggerHooks().then(() => (ready = true));
      await envLoaded();
      await Promise.resolve();

      expect(lumineEnvironment.hooks.trigger).toHaveBeenCalledWith("core:loaded-shell-environment");
      expect(ready).toBe(false);

      resolveActivation();
      await update;
      expect(ready).toBe(true);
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
      expect(await loaded).toBe(42);
      expect(lumineEnvironment.window.getLoadTime()).toBe(42);
    });

    it("resolves immediately if the window has already loaded", async () => {
      lumineEnvironment.setWindowLoadTime(42);
      expect(await lumineEnvironment.window.whenLoaded()).toBe(42);
    });
  });

  describe("::openLocations(locations)", () => {
    beforeEach(() => {
      lumine.project.setPaths([]);
    });

    describe("when there is no saved state", () => {
      beforeEach(() => {
        spyOn(lumine, "loadProjectState").and.returnValue(
          Promise.resolve({ state: null, reservationId: null }),
        );
      });

      describe("when the opened path exists", () => {
        it("opens a file", async () => {
          const pathToOpen = __filename;
          await lumine.openLocations([{ pathToOpen, exists: true, isFile: true }]);
          expect(lumine.project.getPaths()).toEqual([]);
        });

        it("preserves an explicit startup opener over the automatic viewer", async () => {
          const pathToOpen = __filename;
          const openViewer = jasmine.createSpy("automatic viewer");
          const registration = lumine.workspace.addPathOpener({
            id: "startup-viewer",
            label: "Startup Viewer",
            canOpen: (uri) => uri === pathToOpen,
            open: openViewer,
          });
          try {
            await lumine.openLocations([{ pathToOpen, opener: "text-editor" }]);
            expect(openViewer).not.toHaveBeenCalled();
            expect(lumine.workspace.getActiveTextEditor().getPath()).toBe(pathToOpen);
          } finally {
            registration.dispose();
          }
        });

        it("opens a directory as a project folder", async () => {
          const pathToOpen = __dirname;
          await lumine.openLocations([{ pathToOpen, exists: true, isDirectory: true }]);
          expect(lumine.workspace.getTextEditors().map((e) => e.getPath())).toEqual([]);
          expect(lumine.project.getPaths()).toEqual([pathToOpen]);
        });
      });

      describe("when the opened path does not exist", () => {
        it("opens it as a new file", async () => {
          const pathToOpen = path.join(__dirname, "this-path-does-not-exist.txt");
          await lumine.openLocations([{ pathToOpen, exists: false }]);
          expect(lumine.workspace.getTextEditors().map((e) => e.getPath())).toEqual([pathToOpen]);
          expect(lumine.project.getPaths()).toEqual([]);
        });

        it("may be required to be an existing directory", async () => {
          spyOn(lumine.notifications, "addWarning");

          const nonExistent = path.join(__dirname, "no");
          const existingFile = __filename;
          const existingDir = path.join(__dirname, "fixtures");

          await lumine.openLocations([
            { pathToOpen: nonExistent, isDirectory: true },
            { pathToOpen: existingFile, isDirectory: true },
            { pathToOpen: existingDir, isDirectory: true },
          ]);

          expect(lumine.workspace.getTextEditors()).toEqual([]);
          expect(lumine.project.getPaths()).toEqual([existingDir]);

          expect(lumine.notifications.addWarning).toHaveBeenCalled();
          expect(lumine.notifications.addWarning.calls.mostRecent().args[0]).toEqual(
            "Unable to open project folders",
          );

          expect(lumine.notifications.addWarning.calls.mostRecent().args[1]).toEqual(
            jasmine.objectContaining({
              detail: `Path: ${nonExistent}\nPath: ${existingFile}`,
              description: "The directories do not exist.",
              dismissable: true,
              buttons: jasmine.arrayContaining([
                jasmine.objectContaining({
                  text: "Remove all",
                  onDidClick: jasmine.any(Function),
                }),
                jasmine.objectContaining({
                  text: "Skip for now",
                  onDidClick: jasmine.any(Function),
                }),
              ]),
            }),
          );
        });
      });

      describe("when more files are opened at once than `core.maxTextEditors` allows", () => {
        const locations = (count) =>
          Array.from({ length: count }, (_, index) => ({
            pathToOpen: path.join(__dirname, "fixtures", "dir", `file-${index}.txt`),
            exists: false,
          }));

        it("opens up to the limit and reports the rest as unopened", async () => {
          lumine.config.set("core.maxTextEditors", 3);
          spyOn(lumine.notifications, "addWarning");

          await lumine.openLocations(locations(7));

          expect(lumine.workspace.getTextEditors().length).toBe(3);
          expect(lumine.notifications.addWarning).toHaveBeenCalled();
          expect(lumine.notifications.addWarning.calls.mostRecent().args[0]).toBe(
            "Opened 3 of 7 files",
          );
          expect(lumine.notifications.addWarning.calls.mostRecent().args[1].description).toContain(
            "core.maxTextEditors",
          );
        });

        it("offers to open the ones it left alone", async () => {
          lumine.config.set("core.maxTextEditors", 2);
          spyOn(lumine.notifications, "addWarning");

          await lumine.openLocations(locations(5));
          expect(lumine.workspace.getTextEditors().length).toBe(2);

          const [button] = lumine.notifications.addWarning.calls.mostRecent().args[1].buttons;
          expect(button.text).toBe("Open the other 3 anyway");
          await button.onDidClick();

          expect(lumine.workspace.getTextEditors().length).toBe(5);
        });

        it("counts items already in the workspace center", async () => {
          lumine.config.set("core.maxTextEditors", 4);
          await lumine.workspace.open(path.join(__dirname, "fixtures", "sample.js"));
          expect(lumine.workspace.getCenter().getPaneItems().length).toBe(1);

          await lumine.openLocations(locations(6));

          expect(lumine.workspace.getCenter().getPaneItems().length).toBe(4);
        });

        it("never limits a single file, so a deliberate open always lands", async () => {
          lumine.config.set("core.maxTextEditors", 1);
          await lumine.openLocations(locations(1));
          await lumine.openLocations([
            { pathToOpen: path.join(__dirname, "fixtures", "dir", "beyond.txt"), exists: false },
          ]);

          expect(lumine.workspace.getTextEditors().length).toBe(2);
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
          expect(opened).toContain(waited[3].pathToOpen);
          expect(opened).toContain(waited[4].pathToOpen);
        });

        it("does not limit anything when set to 0", async () => {
          lumine.config.set("core.maxTextEditors", 0);
          await lumine.openLocations(locations(6));
          expect(lumine.workspace.getTextEditors().length).toBe(6);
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

        it("adds it to the project's paths as is", async () => {
          const pathToOpen = "remote://server:7644/some/dir/path";
          spyOn(lumine.project, "addPaths");
          await lumine.openLocations([{ pathToOpen }]);
          expect(lumine.project.addPaths).toHaveBeenCalledWith(new Set([pathToOpen]));
        });
      });
    });

    describe("when there is saved state for the relevant directories", () => {
      const state = Symbol("savedState");

      beforeEach(() => {
        spyOn(lumine, "loadProjectState").and.callFake(function (dirs) {
          return Promise.resolve({
            state: dirs.join(":") === __dirname ? state : null,
            reservationId: null,
          });
        });
        spyOn(lumine, "attemptRestoreProjectStateForPaths");
      });

      describe("when there are no project folders", () => {
        it("attempts to restore the project state", async () => {
          const pathToOpen = __dirname;
          await lumine.openLocations([{ pathToOpen, isDirectory: true }]);
          expect(lumine.attemptRestoreProjectStateForPaths).toHaveBeenCalledWith(
            state,
            [pathToOpen],
            [],
          );
          expect(lumine.project.getPaths()).toEqual([]);
        });

        it("includes missing mandatory project folders in computation of initial state key", async () => {
          const existingDir = path.join(__dirname, "fixtures");
          const missingDir = path.join(__dirname, "no");

          lumine.loadProjectState.and.callFake(function (dirs) {
            return Promise.resolve({
              state: dirs.join(":") === `${existingDir}:${missingDir}` ? state : null,
              reservationId: null,
            });
          });

          await lumine.openLocations([
            { pathToOpen: existingDir },
            { pathToOpen: missingDir, isDirectory: true },
          ]);

          expect(lumine.attemptRestoreProjectStateForPaths).toHaveBeenCalledWith(
            state,
            [existingDir],
            [],
          );
          expect(lumine.project.getPaths(), [existingDir]);
        });

        it("opens the specified files", async () => {
          await lumine.openLocations([
            { pathToOpen: __dirname, isDirectory: true },
            { pathToOpen: __filename },
          ]);
          expect(lumine.attemptRestoreProjectStateForPaths).toHaveBeenCalledWith(
            state,
            [__dirname],
            [__filename],
          );
          expect(lumine.project.getPaths()).toEqual([]);
        });
      });

      describe("when there are already project folders", () => {
        beforeEach(() => lumine.project.setPaths([__dirname]));

        it("does not attempt to restore the project state, instead adding the project paths", async () => {
          const pathToOpen = path.join(__dirname, "fixtures");
          await lumine.openLocations([{ pathToOpen, exists: true, isDirectory: true }]);
          expect(lumine.attemptRestoreProjectStateForPaths).not.toHaveBeenCalled();
          expect(lumine.project.getPaths()).toEqual([__dirname, pathToOpen]);
        });

        it("opens the specified files", async () => {
          const pathToOpen = path.join(__dirname, "fixtures");
          const fileToOpen = path.join(pathToOpen, "michelle-is-awesome.txt");
          await lumine.openLocations([
            { pathToOpen, exists: true, isDirectory: true },
            { pathToOpen: fileToOpen, exists: true, isFile: true },
          ]);
          expect(lumine.attemptRestoreProjectStateForPaths).not.toHaveBeenCalledWith(
            state,
            [pathToOpen],
            [fileToOpen],
          );
          expect(lumine.project.getPaths()).toEqual([__dirname, pathToOpen]);
        });
      });
    });
  });

  describe("::getReleaseChannel()", () => {
    let version;

    beforeEach(() => {
      spyOn(lumine.application, "getVersion").and.callFake(() => version);
    });

    it("returns the correct channel based on the version number", () => {
      version = "1.5.6";
      expect(lumine.application.getReleaseChannel()).toBe("stable");

      version = "1.5.0-beta10";
      expect(lumine.application.getReleaseChannel()).toBe("beta");

      version = "1.7.0-dev-5340c91";
      expect(lumine.application.getReleaseChannel()).toBe("dev");
    });
  });

  describe("::trashItem()", () => {
    let fileToBeTrashed, tempDir;

    beforeEach(() => {
      tempDir = temp.mkdirSync("trash-item-");
      fileToBeTrashed = path.join(tempDir, "file-1.txt");
      fs.writeFileSync(fileToBeTrashed, "test file");

      spyOn(lumine.applicationDelegate, "trashItem").and.callFake((filePath) => {
        if (!fs.existsSync(filePath)) return Promise.reject(new Error("File does not exist"));
        fs.unlinkSync(filePath);
        return Promise.resolve();
      });
    });

    it("trashes the file", async () => {
      expect(fs.existsSync(fileToBeTrashed)).toBe(true);
      await lumine.shell.trashItem(fileToBeTrashed);
      expect(lumine.applicationDelegate.trashItem).toHaveBeenCalledWith(fileToBeTrashed);
      expect(fs.existsSync(fileToBeTrashed)).toBe(false);
    });

    it("rejects when asked to trash a nonexistent file", async () => {
      const nonexistentFile = path.join(tempDir, "zzyzx.txt");
      expect(fs.existsSync(nonexistentFile)).toBe(false);
      let outcome;

      try {
        await lumine.shell.trashItem(nonexistentFile);
        outcome = "success";
      } catch {
        outcome = "failure";
      } finally {
        expect(lumine.applicationDelegate.trashItem).toHaveBeenCalledWith(nonexistentFile);
        expect(outcome).toBe("failure");
      }
    });
  });
});
