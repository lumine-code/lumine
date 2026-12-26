const { describe, it, beforeEach, afterEach } = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const temp = require("@lumine-code/fs-temp").track();
const fs = require("node:fs");

const { calledWith } = require("../helpers/environment");

describe("Environment API", () => {
  it("is exposed only through the Lumine renderer global", () => {
    assert.equal(global.lumine, lumine);
    assert.equal(lumine.constructor.name, "Environment");
    assert.equal(global.atom, undefined);
    assert.equal(lumine.FileState, undefined);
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
      assert.deepEqual(globalThis.callArgs(lumine.applicationDelegate.openExternalDirect), [
        ["https://example.com/"],
        ["mailto:issues@example.com"],
      ]);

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

  describe(".assert(condition, message, callback)", () => {
    let errors = null;

    beforeEach((testContext) => {
      errors = [];
      // Stand in for a build a user is running: neither dev mode nor the spec
      // runner, so a failed assertion reports instead of throwing.
      testContext.mock.method(lumine.window, "isDevMode", () => false);
      testContext.mock.method(lumine.window, "isSpecMode", () => false);
      const subscription = lumine.onDidFailAssertion((error) => errors.push(error));
      testContext.after(() => subscription.dispose());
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

  describe("::getReleaseChannel()", () => {
    let version;

    beforeEach((testContext) => {
      testContext.mock.method(lumine.application, "getVersion", () => version);
    });

    it("returns the correct channel based on the version number", () => {
      for (const [input, channel] of [
        ["1.5.6", "stable"],
        ["1.5.0-beta10", "beta"],
        ["1.7.0-dev-5340c91", "dev"],
      ]) {
        version = input;
        assert.equal(lumine.application.getReleaseChannel(), channel, input);
      }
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
