const { describe, beforeEach, afterEach, after, it, mock } = require("node:test");
const assert = require("node:assert/strict");
const { isDeepStrictEqual } = require("node:util");
const path = require("path");
const fs = require("@lumine-code/fs-plus");

const { conditionPromise: waitForCondition } = require("../../../spec/helpers/async-spec-helpers");

// The active theme pair is derived from `theme.mode` + `theme.light`/
// `theme.dark`. Set both pairs so the active pair is the given list regardless
// of the mode currently in effect.
function setActiveThemes(names) {
  lumine.config.set("theme.light", names);
  lumine.config.set("theme.dark", names);
}

describe("lumine.themes", () => {
  after(() => {
    // A leaked normal-window mock makes later grammars watch their query
    // files and overwrite the test queries when the watcher becomes ready.
    assert.equal(lumine.window.isSpecMode(), true, "Theme tests must restore spec mode");
  });

  beforeEach((t) => {
    t.mock.method(lumine.window, "isSpecMode", () => false);
    t.mock.method(console, "warn", () => {});
  });

  afterEach(async () => {
    await lumine.themes.deactivateThemes();
  });

  describe("the first theme in a startup batch", () => {
    let pack;
    beforeEach(async (t) => {
      setActiveThemes(["one-day-ui", "one-night-syntax"]);
      lumine.packages.loadPackage("one-theme");
      pack = await lumine.packages.activatePackage("package-with-styles");
      // The test window has already completed its own first theme switch.
      const completed = lumine.themes.initialLoadComplete;
      lumine.themes.initialLoadComplete = false;
      t.after(() => {
        lumine.themes.initialLoadComplete = completed;
      });
      t.mock.method(lumine.packages, "hasInitializedInitialPackages", () => true);
      t.mock.method(lumine.packages, "hasActivatedInitialPackages", () => false);
      t.mock.method(pack, "loadStylesheets");
      t.mock.method(pack, "deactivateStylesheets");
    });

    it("keeps live package sheets in place once and refreshes them on a later switch", async () => {
      const files = pack.getLoadedStylesheetPaths();
      assert.ok(files.length > 0);
      const original = files.map((file) => lumine.styles.styleElementsBySourcePath[file]);
      await lumine.themes.activateThemes();
      assert.equal(pack.loadStylesheets.mock.callCount(), 0);
      assert.equal(pack.deactivateStylesheets.mock.callCount(), 0);
      for (const [i, file] of files.entries())
        assert.equal(lumine.styles.styleElementsBySourcePath[file], original[i]);
      const mounted = lumine.styles.getStyleElements();
      const firstTheme = mounted.findIndex((element) => element.priority === 1);
      assert.ok(firstTheme > mounted.indexOf(original.at(-1)));
      await lumine.themes.queueThemeSwitch();
      assert.equal(pack.loadStylesheets.mock.callCount(), 1);
      assert.equal(pack.deactivateStylesheets.mock.callCount(), 1);
    });

    it("retains the cascade when a later dynamic stylesheet interrupted package order", async (t) => {
      const marker = "startup-dynamic";
      const dynamic = lumine.styles.addDynamicStyleSheet(marker);
      t.after(() => dynamic.dispose());
      await lumine.themes.activateThemes();
      assert.equal(pack.loadStylesheets.mock.callCount(), 0);
      assert.equal(pack.deactivateStylesheets.mock.callCount(), 1);
      const mounted = lumine.styles.getStyleElements();
      const index = mounted.findIndex((element) => element.dataset.dynamicStyle === marker);
      assert.ok(index >= 0);
      const positions = pack
        .getLoadedStylesheetPaths()
        .map((file) => mounted.findIndex((e) => e.sourcePath === file));
      assert.ok(positions.every((p, i) => p > index && (!i || positions[i - 1] < p)));
    });
  });

  describe("theme getters and setters", () => {
    beforeEach(() => {
      lumine.packages.loadPackages();
    });

    describe("getLoadedThemes", () => {
      it("gets all the loaded themes", () => {
        const themes = lumine.themes.getLoadedThemes();
        assert.ok(themes.length > 2);
      });
    });

    describe("getActiveThemes", () => {
      it("gets all the active themes", async function () {
        await lumine.themes.activateThemes();

        const names = lumine.config.get(lumine.themes.getActiveThemesKeyPath());
        assert.ok(names.length > 0);
        const themes = lumine.themes.getActiveThemes();
        assert.equal(themes.length, names.length);
        assert.equal(
          themes.every((theme) => Number.isFinite(theme.activateTime)),
          true,
        );
      });
    });
  });

  it("installs theme and accent observers only once across repeated activation", async (t) => {
    t.mock.method(lumine.config, "onDidChange");
    t.mock.method(lumine.themes.applicationDelegate, "onDidChangeAccentColor");

    await lumine.themes.activateThemes();
    const configObserverCount = lumine.config.onDidChange.mock.callCount();
    const accentObserverCount =
      lumine.themes.applicationDelegate.onDidChangeAccentColor.mock.callCount();

    await lumine.themes.activateThemes();

    assert.equal(lumine.config.onDidChange.mock.callCount(), configObserverCount);
    assert.equal(
      lumine.themes.applicationDelegate.onDidChangeAccentColor.mock.callCount(),
      accentObserverCount,
    );
  });

  describe("theme packs", () => {
    let registration;

    afterEach(() => {
      return registration?.dispose();
    });

    it("registers immutable light/dark pairs and notifies observers", (t) => {
      const didChangeThemePacks = t.mock.fn();
      lumine.themes.onDidChangeThemePacks(didChangeThemePacks);
      const light = ["day-ui", "day-syntax"];
      const dark = ["night-ui", "night-syntax"];

      registration = lumine.themes.registerThemePack({ name: "Example", light, dark });
      light[0] = "changed-ui";

      assert.deepEqual(lumine.themes.getThemePacks(), [
        {
          name: "Example",
          light: ["day-ui", "day-syntax"],
          dark: ["night-ui", "night-syntax"],
        },
      ]);
      assert.notEqual(didChangeThemePacks.mock.callCount(), 0);

      registration.dispose();
      registration = null;
      assert.deepEqual(lumine.themes.getThemePacks(), []);
      assert.equal(didChangeThemePacks.mock.callCount(), 2);
    });

    it("sets and identifies the active pack", () => {
      registration = lumine.themes.registerThemePack({
        name: "Example",
        light: ["day-ui", "day-syntax"],
        dark: ["night-ui", "night-syntax"],
      });
      const [themePack] = lumine.themes.getThemePacks();

      lumine.themes.setThemePack(themePack);

      assert.deepEqual(lumine.config.get("theme.light"), ["day-ui", "day-syntax"]);
      assert.deepEqual(lumine.config.get("theme.dark"), ["night-ui", "night-syntax"]);
      assert.equal(lumine.themes.isThemePackActive(themePack), true);
      assert.equal(lumine.themes.getActiveThemePack(), themePack);
    });

    it("rejects incomplete registrations", () => {
      assert.throws(() => lumine.themes.registerThemePack());
      assert.throws(() =>
        lumine.themes.registerThemePack({ name: "Example", light: [], dark: ["night-ui"] }),
      );
    });
  });

  describe("when the active theme pair contains invalid entries", () => {
    it("ignores them", () => {
      setActiveThemes([
        "theme-with-ui-variables",
        null,
        undefined,
        "",
        false,
        4,
        {},
        [],
        "theme-with-syntax-variables",
      ]);

      assert.deepEqual(lumine.themes.getEnabledThemeNames(), [
        "theme-with-syntax-variables",
        "theme-with-ui-variables",
      ]);
    });
  });

  describe("when the active theme pair contains only one theme", () => {
    it("runs the configured half alone without auto-completing the pair", () => {
      setActiveThemes(["theme-modern-ui"]);
      assert.deepEqual(lumine.themes.getEnabledThemeNames(), ["theme-modern-ui"]);
    });
  });

  describe("when the active theme pair changes", () => {
    it("add/removes stylesheets to reflect the new config value", async (t) => {
      let didChangeActiveThemesHandler = t.mock.fn();
      lumine.themes.onDidChangeActiveThemes(didChangeActiveThemesHandler);
      t.mock.method(lumine.styles, "getUserStyleSheetPath", () => null);

      await lumine.themes.activateThemes();
      didChangeActiveThemesHandler.mock.resetCalls();
      setActiveThemes([]);

      await waitForCondition(() => {
        return didChangeActiveThemesHandler.mock.callCount() === 1;
      });

      didChangeActiveThemesHandler.mock.resetCalls();
      assert.equal(document.querySelectorAll("style.theme").length, 0);
      assert.equal(document.querySelectorAll('style[priority="1"]').length, 0);
      setActiveThemes(["theme-with-ui-variables"]);

      await waitForCondition(() => {
        return didChangeActiveThemesHandler.mock.callCount() === 1;
      });

      didChangeActiveThemesHandler.mock.resetCalls();
      // The theme's two stylesheets.
      assert.equal(document.querySelectorAll('style[priority="1"]').length, 2);
      assert.match(
        document.querySelectorAll('style[priority="1"]')[0].getAttribute("source-path"),
        /theme-with-ui-variables/,
      );
      setActiveThemes(["theme-with-syntax-variables", "theme-with-ui-variables"]);

      await waitForCondition(() => {
        return didChangeActiveThemesHandler.mock.callCount() === 1;
      });

      didChangeActiveThemesHandler.mock.resetCalls();
      // The ui theme's two stylesheets and the syntax theme's one; the first
      // configured theme is attached last so that it wins.
      assert.equal(document.querySelectorAll('style[priority="1"]').length, 3);
      assert.match(
        document.querySelectorAll('style[priority="1"]')[0].getAttribute("source-path"),
        /theme-with-ui-variables/,
      );
      assert.match(
        document.querySelectorAll('style[priority="1"]')[2].getAttribute("source-path"),
        /theme-with-syntax-variables/,
      );
      setActiveThemes([]);

      await waitForCondition(() => {
        return didChangeActiveThemesHandler.mock.callCount() === 1;
      });

      didChangeActiveThemesHandler.mock.resetCalls();
      assert.equal(document.querySelectorAll('style[priority="1"]').length, 0);

      // theme-with-ui-variables has a styles directory, theme-with-index-at-root doesn't
      setActiveThemes(["theme-with-index-at-root", "theme-with-ui-variables"]);

      await waitForCondition(() => {
        return didChangeActiveThemesHandler.mock.callCount() === 1;
      });

      // One root stylesheet plus the ui theme's two.
      assert.equal(document.querySelectorAll('style[priority="1"]').length, 3);
    });

    it("adds theme-* classes to the workspace for each active theme", async (t) => {
      setActiveThemes(["theme-modern-ui", "theme-modern-syntax"]);

      let didChangeActiveThemesHandler = t.mock.fn();
      lumine.themes.onDidChangeActiveThemes(didChangeActiveThemesHandler);

      await lumine.themes.activateThemes();

      const workspaceElement = lumine.workspace.getElement();
      assert.ok(workspaceElement.classList.contains("theme-theme-modern-ui"));

      lumine.themes.onDidChangeActiveThemes((didChangeActiveThemesHandler = t.mock.fn()));
      setActiveThemes(["theme-with-ui-variables", "theme-with-syntax-variables"]);

      await waitForCondition(() => {
        return didChangeActiveThemesHandler.mock.callCount() > 0;
      });

      // `theme-` twice as it prefixes the name with `theme-`
      assert.ok(workspaceElement.classList.contains("theme-theme-with-ui-variables"));
      assert.ok(workspaceElement.classList.contains("theme-theme-with-syntax-variables"));
      assert.ok(!workspaceElement.classList.contains("theme-theme-modern-ui"));
      assert.ok(!workspaceElement.classList.contains("theme-theme-modern-syntax"));
    });
  });

  describe("::updateAppearance(mutate)", () => {
    it("applies the mutation and notifies theme consumers", async (t) => {
      let didChangeActiveThemesHandler = t.mock.fn();
      lumine.themes.onDidChangeActiveThemes(didChangeActiveThemesHandler);

      let mutated = false;
      await lumine.themes.updateAppearance(() => {
        // The notification has to come *after* the document is mutated, or
        // consumers re-read the palette they already had.
        mutated = true;
        assert.equal(didChangeActiveThemesHandler.mock.callCount(), 0);
      });

      assert.equal(mutated, true);
      assert.equal(didChangeActiveThemesHandler.mock.callCount(), 1);
    });

    it("leaves the active themes alone", async () => {
      await lumine.themes.activateThemes();
      setActiveThemes(["theme-with-ui-variables"]);
      await waitForCondition(() => lumine.themes.getActiveThemeNames().length === 1);

      await lumine.themes.updateAppearance(() => {});

      assert.deepEqual(lumine.themes.getActiveThemeNames(), ["theme-with-ui-variables"]);
    });
  });

  describe("when the theme.mode config value changes", () => {
    let systemThemeQuery, systemThemeListeners;

    beforeEach(() => {
      systemThemeListeners = [];
      systemThemeQuery = {
        matches: true,
        addEventListener(event, listener) {
          systemThemeListeners.push(listener);
        },
      };
      lumine.themes.systemThemeQuery = systemThemeQuery;
      lumine.config.set("theme.light", ["theme-modern-ui", "theme-modern-syntax"]);
      lumine.config.set("theme.dark", ["theme-with-ui-variables", "theme-with-syntax-variables"]);
    });

    async function waitForThemeChange(fn) {
      let didChangeActiveThemesHandler = mock.fn();
      lumine.themes.onDidChangeActiveThemes(didChangeActiveThemesHandler);
      fn();
      await waitForCondition(() => didChangeActiveThemesHandler.mock.callCount() === 1);
    }

    it("applies the pair matching the mode and follows the system preference", async () => {
      lumine.config.set("theme.mode", "system");
      await lumine.themes.activateThemes();

      // system + matches:true -> dark pair
      assert.ok(lumine.themes.getActiveThemeNames().includes("theme-with-ui-variables"));

      await waitForThemeChange(() => lumine.config.set("theme.mode", "light"));
      assert.ok(lumine.themes.getActiveThemeNames().includes("theme-modern-ui"));

      await waitForThemeChange(() => lumine.config.set("theme.mode", "dark"));
      assert.ok(lumine.themes.getActiveThemeNames().includes("theme-with-ui-variables"));

      // In system mode, an OS preference change switches the pair.
      systemThemeQuery.matches = false;
      await waitForThemeChange(() => lumine.config.set("theme.mode", "system"));
      assert.ok(lumine.themes.getActiveThemeNames().includes("theme-modern-ui"));

      await waitForThemeChange(() => {
        systemThemeQuery.matches = true;
        for (const listener of systemThemeListeners) listener();
      });
      assert.ok(lumine.themes.getActiveThemeNames().includes("theme-with-ui-variables"));
    });

    it("switches when the pair for the active mode changes", async () => {
      lumine.config.set("theme.mode", "dark");
      await lumine.themes.activateThemes();
      assert.ok(lumine.themes.getActiveThemeNames().includes("theme-with-ui-variables"));

      await waitForThemeChange(() =>
        lumine.config.set("theme.dark", ["theme-modern-ui", "theme-modern-syntax"]),
      );
      assert.ok(lumine.themes.getActiveThemeNames().includes("theme-modern-ui"));
    });

    it("ignores changes to the pair for the inactive mode", async (t) => {
      lumine.config.set("theme.mode", "dark");
      await lumine.themes.activateThemes();

      const handler = t.mock.fn();
      lumine.themes.onDidChangeActiveThemes(handler);
      // Changing the light pair while in dark mode does not switch.
      lumine.config.set("theme.light", ["theme-modern-ui", "theme-modern-syntax"]);
      await new Promise((resolve) => setTimeout(resolve, 50));
      assert.equal(handler.mock.callCount(), 0);
    });
  });

  describe("when a theme fails to load", () => {
    it("logs a warning", () => {
      console.warn.mock.resetCalls();
      lumine.packages.activatePackage("a-theme-that-will-not-be-found").then(
        () => {},
        () => {},
      );
      assert.equal(console.warn.mock.callCount(), 1);
      assert.ok(
        console.warn.mock.calls[0].arguments[0].includes(
          "Could not resolve 'a-theme-that-will-not-be-found'",
        ),
      );
    });
  });

  describe("::requireStylesheet(path)", () => {
    it("synchronously loads css at the given path and installs a style tag for it in the head", (t) => {
      let styleElementAddedHandler;
      lumine.styles.onDidAddStyleElement((styleElementAddedHandler = t.mock.fn()));

      const cssPath = getAbsolutePath(lumine.project.getDirectories()[0], "css.css");
      const lengthBefore = document.querySelectorAll("head style").length;

      lumine.themes.requireStylesheet(cssPath);
      assert.equal(document.querySelectorAll("head style").length, lengthBefore + 1);

      assert.notEqual(styleElementAddedHandler.mock.callCount(), 0);

      const element = document.querySelector('head style[source-path*="css.css"]');
      assert.equal(
        require("node:path").normalize(element.getAttribute("source-path")),
        require("node:path").normalize(cssPath),
      );
      assert.equal(element.textContent, fs.readFileSync(cssPath, "utf8"));

      // doesn't append twice
      styleElementAddedHandler.mock.resetCalls();
      lumine.themes.requireStylesheet(cssPath);
      assert.equal(document.querySelectorAll("head style").length, lengthBefore + 1);
      assert.equal(styleElementAddedHandler.mock.callCount(), 0);

      document.querySelectorAll('head style[id*="css.css"]').forEach((styleElement) => {
        styleElement.remove();
      });
    });
    it("supports requiring a stylesheet without an explicit extension", () => {
      lumine.themes.requireStylesheet(
        path.join(require("node:path").resolve(__dirname, "../../../spec"), "fixtures", "css"),
      );
      assert.equal(
        require("node:path").normalize(
          document.querySelector('head style[source-path*="css.css"]').getAttribute("source-path"),
        ),
        require("node:path").normalize(
          getAbsolutePath(lumine.project.getDirectories()[0], "css.css"),
        ),
      );

      document.querySelector('head style[source-path*="css.css"]').remove();
    });

    it("returns a disposable allowing styles applied by the given path to be removed", (t) => {
      const cssPath = require.resolve("../../../spec/fixtures/css.css");

      assert.notEqual(getComputedStyle(document.body).fontWeight, "700");
      const disposable = lumine.themes.requireStylesheet(cssPath);
      assert.equal(getComputedStyle(document.body).fontWeight, "700");

      let styleElementRemovedHandler;
      lumine.styles.onDidRemoveStyleElement((styleElementRemovedHandler = t.mock.fn()));

      disposable.dispose();

      assert.notEqual(getComputedStyle(document.body).fontWeight, "bold");

      assert.notEqual(styleElementRemovedHandler.mock.callCount(), 0);
    });
  });

  describe("base style sheet loading", () => {
    beforeEach(async () => {
      const workspaceElement = lumine.workspace.getElement();
      globalThis.attachToDOM(lumine.workspace.getElement());
      workspaceElement.appendChild(document.createElement("lumine-text-editor"));
      await lumine.themes.activateThemes();
    });

    it("loads the correct values from the theme's variables file", async (t) => {
      let didChangeActiveThemesHandler = t.mock.fn();
      lumine.themes.onDidChangeActiveThemes(didChangeActiveThemesHandler);
      setActiveThemes(["theme-with-ui-variables", "theme-with-syntax-variables"]);

      await waitForCondition(() => {
        return didChangeActiveThemesHandler.mock.callCount() > 0;
      });

      // an override loaded in the base css
      assert.equal(
        getComputedStyle(lumine.workspace.getElement())["background-color"],
        "rgb(0, 0, 255)",
      );

      // from within the theme itself
      assert.equal(
        getComputedStyle(document.querySelector("lumine-text-editor")).paddingTop,
        "10px",
      );
      assert.equal(
        getComputedStyle(document.querySelector("lumine-text-editor")).color,
        "rgb(255, 0, 0)",
      );
    });

    let userStylesheetPath;
    beforeEach(async (t) => {
      userStylesheetPath = path.join(globalThis.createTempDirectory("lumine"), "styles.css");
      fs.writeFileSync(userStylesheetPath, "body {border-style: dotted !important;}");
      t.mock.method(lumine.styles, "getUserStyleSheetPath", () => userStylesheetPath);
    });

    describe("when the user stylesheet changes", () => {
      it("reloads it", async (t) => {
        await lumine.themes.activateThemes();
        let styleElementRemovedHandler = t.mock.fn();
        let styleElementUpdatedHandler = t.mock.fn();
        lumine.styles.onDidRemoveStyleElement(styleElementRemovedHandler);
        lumine.styles.onDidUpdateStyleElement(styleElementUpdatedHandler);

        t.mock.method(lumine.themes, "loadUserStylesheet");

        assert.equal(getComputedStyle(document.body).borderStyle, "dotted");

        fs.writeFileSync(userStylesheetPath, "body {border-style: dashed}");

        await waitForCondition(() => {
          return getComputedStyle(document.body).borderStyle === "dashed";
        });

        // The style element is updated in place rather than removed and
        // re-added, so the user styles never leave the DOM.
        assert.equal(styleElementRemovedHandler.mock.callCount(), 0);
        assert.notEqual(styleElementUpdatedHandler.mock.callCount(), 0);
        assert.ok(
          styleElementUpdatedHandler.mock.calls[0].arguments[0].textContent.includes("dashed"),
        );

        fs.removeSync(userStylesheetPath);

        await waitForCondition(() => {
          return getComputedStyle(document.body).borderStyle === "none";
        });

        assert.notEqual(styleElementRemovedHandler.mock.callCount(), 0);
      });

      it("retires the previous stylesheet when the resolved path changes", async () => {
        await lumine.themes.loadUserStylesheet();
        const replacementPath = path.join(path.dirname(userStylesheetPath), "other.css");
        fs.writeFileSync(replacementPath, "body { border-style: dashed; }");
        lumine.styles.getUserStyleSheetPath.mock.mockImplementation(() => replacementPath);

        await lumine.themes.loadUserStylesheet();

        const styles = lumine.styles.styleElementsBySourcePath;
        assert.equal(styles[userStylesheetPath], undefined);
        assert.ok(styles[replacementPath].textContent.includes("dashed"));
      });

      it("reloads an edit received while a theme switch applies an older stylesheet", async (t) => {
        let notifyChange;
        t.mock.method(lumine.fileWatchClient, "watchFile", () => ({
          ready: Promise.resolve(),
          closed: Promise.resolve(),
          onDidChange(callback) {
            notifyChange = callback;
          },
          onDidInvalidate() {},
          onDidError() {},
          dispose() {},
        }));
        await lumine.themes.loadUserStylesheet();
        t.mock.method(lumine.themes, "applyWithCrossFade", async (apply) => {
          fs.writeFileSync(userStylesheetPath, "body { border-style: dashed; }");
          notifyChange();
          apply();
        });

        await lumine.themes.switchThemes();

        await waitForCondition(() => getComputedStyle(document.body).borderStyle === "dashed");
      });
    });

    it("ignores a pending stylesheet load after its watch has stopped", async (t) => {
      await lumine.themes.unwatchUserStylesheet();
      const started = Promise.withResolvers();
      const ready = Promise.withResolvers();
      const dispose = t.mock.fn();
      const addError = t.mock.method(lumine.notifications, "addError");
      const read = t.mock.method(lumine.themes, "loadStylesheet");
      t.mock.method(lumine.fileWatchClient, "watchFile", () => {
        started.resolve();
        return {
          ready: ready.promise,
          closed: Promise.resolve(),
          onDidChange() {},
          onDidInvalidate() {},
          onDidError() {},
          dispose,
        };
      });

      const loading = lumine.themes.loadUserStylesheet();
      await started.promise;
      await lumine.themes.unwatchUserStylesheet();
      ready.reject(Object.assign(new Error("Stylesheet watch stopped"), { code: "ABORT_ERR" }));
      await loading;

      assert.equal(dispose.mock.callCount(), 1);
      assert.ok(
        !read.mock.calls.some((call) => isDeepStrictEqual(call.arguments, [userStylesheetPath])),
      );
      assert.equal(addError.mock.callCount(), 0);
    });

    describe("when there is an error reading the stylesheet", () => {
      let addErrorHandler = null;
      beforeEach(async (t) => {
        addErrorHandler = t.mock.fn();
        await lumine.themes.loadUserStylesheet();
        t.mock.method(lumine.themes, "loadStylesheet", () => {
          throw new Error('EACCES permission denied "styles.css"');
        });
        lumine.notifications.onDidAddNotification(addErrorHandler);
      });

      it("creates an error notification and keeps the previous stylesheet", async () => {
        await lumine.themes.loadUserStylesheet();
        assert.notEqual(addErrorHandler.mock.callCount(), 0);
        const note = addErrorHandler.mock.calls.at(-1).arguments[0];
        assert.equal(note.getType(), "error");
        assert.equal(note.getMessage(), "Unable to load the user stylesheet");
        assert.equal(
          note.getDetail(),
          `Path: ${lumine.styles.getUserStyleSheetPath()}\nEACCES permission denied "styles.css"`,
        );
        const styleElement =
          lumine.styles.styleElementsBySourcePath[lumine.styles.getUserStyleSheetPath()];
        assert.notEqual(styleElement, undefined);
        assert.ok(styleElement.textContent.includes("dotted"));
      });
    });

    describe("when there is an error watching the user stylesheet", () => {
      let addErrorHandler = null;

      beforeEach((t) => {
        addErrorHandler = t.mock.fn();
        t.mock.method(lumine.fileWatchClient, "watchFile", () => {
          throw new Error("Unable to watch path");
        });
        t.mock.method(lumine.themes, "loadStylesheet", () => "");
        lumine.notifications.onDidAddNotification(addErrorHandler);
      });

      it("creates an error notification", async () => {
        await lumine.themes.loadUserStylesheet();
        assert.notEqual(addErrorHandler.mock.callCount(), 0);
        const note = addErrorHandler.mock.calls.at(-1)?.arguments[0];
        assert.equal(note?.getType(), "error");
        assert.equal(note?.getMessage(), "Unable to watch the user stylesheet");
        assert.equal(
          note?.getDetail(),
          `Path: ${lumine.styles.getUserStyleSheetPath()}\nUnable to watch path`,
        );
      });
    });

    it("adds a notification when a theme's stylesheet cannot be read", async (t) => {
      const addErrorHandler = t.mock.fn();
      lumine.notifications.onDidAddNotification(addErrorHandler);
      await lumine.packages.activatePackage("theme-with-invalid-styles").catch(() => {});
      assert.equal(addErrorHandler.mock.callCount(), 1);
      assert.ok(
        addErrorHandler.mock.calls[0].arguments[0].message.includes(
          "Failed to activate the theme-with-invalid-styles theme",
        ),
      );
    });

    it("reloads a theme's stylesheets when its package is reactivated", async (t) => {
      const pack = lumine.packages.loadPackage("theme-with-ui-variables");
      t.mock.method(pack, "loadStylesheets");

      await lumine.packages.activatePackage(pack.name);
      await lumine.packages.deactivatePackage(pack.name);
      await lumine.packages.activatePackage(pack.name);

      assert.equal(pack.loadStylesheets.mock.callCount(), 2);
    });
  });

  describe("when a non-existent theme is present in the config", () => {
    beforeEach(async () => {
      console.warn.mock.resetCalls();
      lumine.packages.loadPackage("one-theme");
      lumine.themes.systemThemeQuery = { matches: true, addEventListener() {} };
      setActiveThemes(["non-existent-dark-ui", "non-existent-dark-syntax"]);

      await lumine.themes.activateThemes();
    });

    it("uses the bundled night UI and syntax themes and logs a warning", () => {
      const activeThemeNames = lumine.themes.getActiveThemeNames();
      assert.equal(console.warn.mock.callCount(), 2);
      assert.equal(activeThemeNames.length, 2);
      assert.ok(activeThemeNames.includes("one-night-ui"));
      assert.ok(activeThemeNames.includes("one-night-syntax"));
    });
  });

  describe("when in safe mode", () => {
    beforeEach(() => {
      lumine.packages.loadPackage("one-theme");
      lumine.themes.systemThemeQuery = { matches: true, addEventListener() {} };
    });

    describe("when the enabled UI and syntax themes are installed", () => {
      beforeEach(async () => {
        setActiveThemes(["one-day-ui", "one-night-syntax"]);

        await lumine.themes.activateThemes();
      });

      it("uses the enabled themes", () => {
        const activeThemeNames = lumine.themes.getActiveThemeNames();
        assert.equal(activeThemeNames.length, 2);
        assert.ok(activeThemeNames.includes("one-day-ui"));
        assert.ok(activeThemeNames.includes("one-night-syntax"));
      });
    });

    describe("when neither enabled theme is installed", () => {
      beforeEach(async () => {
        setActiveThemes(["installed-dark-ui", "installed-dark-syntax"]);

        await lumine.themes.activateThemes();
      });

      it("falls back to the bundled pair for the current mode", () => {
        const activeThemeNames = lumine.themes.getActiveThemeNames();
        assert.equal(activeThemeNames.length, 2);
        assert.ok(activeThemeNames.includes("one-night-ui"));
        assert.ok(activeThemeNames.includes("one-night-syntax"));
      });
    });

    describe("when only the enabled syntax theme is installed", () => {
      beforeEach(async () => {
        setActiveThemes(["installed-dark-ui", "one-day-syntax"]);

        await lumine.themes.activateThemes();
      });

      it("runs the syntax theme alone without auto-completing the pair", () => {
        const activeThemeNames = lumine.themes.getActiveThemeNames();
        assert.deepEqual(activeThemeNames, ["one-day-syntax"]);
      });
    });

    describe("when only the enabled UI theme is installed", () => {
      beforeEach(async () => {
        setActiveThemes(["one-day-ui", "installed-dark-syntax"]);

        await lumine.themes.activateThemes();
      });

      it("runs the UI theme alone without auto-completing the pair", () => {
        const activeThemeNames = lumine.themes.getActiveThemeNames();
        assert.deepEqual(activeThemeNames, ["one-day-ui"]);
      });
    });
  });

  describe("multi-theme packages", () => {
    it("registers theme packs declared in package.json for the container lifecycle", async () => {
      lumine.packages.loadPackage("multi-theme-package");

      let themePack = lumine.themes.getThemePacks().find(({ name }) => name === "Multi Alpha");
      assert.deepEqual(themePack.light, ["multi-alpha-ui", "multi-alpha-syntax"]);
      assert.deepEqual(themePack.dark, ["multi-alpha-ui", "multi-alpha-syntax"]);
      assert.equal(
        lumine.packages.getLoadedPackage("multi-alpha-ui").metadata.themePacks,
        undefined,
      );

      await lumine.packages.deactivatePackage("multi-theme-package");
      assert.notEqual(
        lumine.themes.getThemePacks().find(({ name }) => name === "Multi Alpha"),
        undefined,
      );

      await lumine.packages.unloadPackage("multi-theme-package");
      assert.equal(
        lumine.themes.getThemePacks().find(({ name }) => name === "Multi Alpha"),
        undefined,
      );

      lumine.packages.loadPackage("multi-theme-package");
      await lumine.packages.activatePackage("multi-theme-package");
      themePack = lumine.themes.getThemePacks().find(({ name }) => name === "Multi Alpha");
      assert.notEqual(themePack, undefined);
    });

    it("registers each entry of the themes array as a loaded theme package", () => {
      lumine.packages.loadPackage("multi-theme-package");

      // The containing package loads as a normal package (so its main and
      // configSchema apply); the entries load as virtual theme packages.
      const container = lumine.packages.getLoadedPackage("multi-theme-package");
      assert.notEqual(container, undefined);
      assert.ok(!container.isTheme());

      const uiTheme = lumine.packages.getLoadedPackage("multi-alpha-ui");
      const syntaxTheme = lumine.packages.getLoadedPackage("multi-alpha-syntax");
      assert.notEqual(uiTheme, undefined);
      assert.notEqual(syntaxTheme, undefined);
      assert.ok(uiTheme.isTheme());
      assert.ok(syntaxTheme.isTheme());
      assert.equal(uiTheme.getType(), "theme");
      assert.equal(syntaxTheme.getType(), "theme");
      assert.equal(uiTheme.metadata.theme, "ui");
      assert.equal(syntaxTheme.metadata.theme, "syntax");
    });

    it("unloads virtual themes with their owning package", async () => {
      lumine.packages.loadPackage("multi-theme-package");
      const oldUiTheme = lumine.packages.getLoadedPackage("multi-alpha-ui");
      const oldSyntaxTheme = lumine.packages.getLoadedPackage("multi-alpha-syntax");

      await lumine.packages.unloadPackage("multi-theme-package");

      assert.equal(lumine.packages.getLoadedPackage("multi-alpha-ui"), undefined);
      assert.equal(lumine.packages.getLoadedPackage("multi-alpha-syntax"), undefined);
      assert.equal(oldUiTheme.lifecycleState, "unloaded");
      assert.equal(oldSyntaxTheme.lifecycleState, "unloaded");
    });

    it("recreates and reactivates configured virtual themes after replacement", async () => {
      lumine.packages.loadPackage("multi-theme-package");
      setActiveThemes(["multi-alpha-ui", "multi-alpha-syntax"]);
      await lumine.themes.activateThemes();
      const oldUiTheme = lumine.packages.getLoadedPackage("multi-alpha-ui");
      const oldSyntaxTheme = lumine.packages.getLoadedPackage("multi-alpha-syntax");

      await lumine.packages.unloadPackage("multi-theme-package");
      await lumine.packages.reconcilePackage("multi-theme-package", {
        lifecycleState: "loaded",
      });

      const newUiTheme = lumine.packages.getLoadedPackage("multi-alpha-ui");
      const newSyntaxTheme = lumine.packages.getLoadedPackage("multi-alpha-syntax");
      assert.notEqual(newUiTheme, oldUiTheme);
      assert.notEqual(newSyntaxTheme, oldSyntaxTheme);
      assert.equal(lumine.packages.isPackageActive("multi-alpha-ui"), true);
      assert.equal(lumine.packages.isPackageActive("multi-alpha-syntax"), true);
      assert.equal(Number.isFinite(newUiTheme.activateTime), true);
      assert.equal(Number.isFinite(newSyntaxTheme.activateTime), true);
      assert.notEqual(document.querySelectorAll('style[priority="1"]').length, 0);
    });

    it("loads extended styles before the theme's own override styles", () => {
      lumine.packages.loadPackage("multi-theme-package");

      const uiTheme = lumine.packages.getLoadedPackage("multi-alpha-ui");
      const stylesheetPaths = uiTheme.getStylesheetPaths();

      assert.deepEqual(
        stylesheetPaths.map((stylesheetPath) => path.basename(stylesheetPath)),
        ["base.css", "inherited.css", "variables.css", "base.css", "variables.css"],
      );
      assert.ok(stylesheetPaths[0].includes("multi-theme-base-package"));
      assert.ok(stylesheetPaths[3].includes("multi-theme-package"));

      const variablesPaths = lumine.themes.getThemeVariablesPaths("multi-alpha-ui");
      assert.equal(variablesPaths.length, 2);
      assert.ok(variablesPaths[0].includes("multi-theme-base-package"));
      assert.ok(variablesPaths[1].includes("multi-theme-package"));

      const syntaxTheme = lumine.packages.getLoadedPackage("multi-alpha-syntax");
      assert.deepEqual(
        syntaxTheme.getStylesheetPaths().map((stylesheetPath) => path.basename(stylesheetPath)),
        ["inherited.css", "index.css"],
      );
    });

    it("activates the provided themes like any other theme", async () => {
      lumine.packages.loadPackage("multi-theme-package");
      setActiveThemes(["multi-alpha-ui", "multi-alpha-syntax"]);

      await lumine.themes.activateThemes();

      const activeThemeNames = lumine.themes.getActiveThemeNames();
      assert.ok(activeThemeNames.includes("multi-alpha-ui"));
      assert.ok(activeThemeNames.includes("multi-alpha-syntax"));

      const workspaceElement = lumine.workspace.getElement();
      assert.ok(workspaceElement.classList.contains("theme-multi-alpha-ui"));
      assert.ok(workspaceElement.classList.contains("theme-multi-alpha-syntax"));
    });
  });

  describe("themes without a palette", () => {
    // The warning is said once per theme for the life of the window, and the
    // whole editor suite shares one, so an earlier spec activating this theme
    // would otherwise have spent it.
    beforeEach(() => {
      lumine.themes.themesWarnedForMissingVariables = null;
    });

    it("warns once that the theme defines none of the color custom properties", async () => {
      setActiveThemes(["theme-with-package-file", "theme-modern-syntax"]);
      await lumine.themes.activateThemes();

      const warnings = globalThis
        .callArgs(console.warn)
        .map(([message]) => String(message))
        .filter((message) => message.includes("theme-with-package-file"));
      assert.equal(warnings.length, 1);
      assert.ok(warnings[0].includes("variables.css"));
    });

    it("says nothing about a theme that ships one", async () => {
      setActiveThemes(["theme-modern-ui", "theme-modern-syntax"]);
      await lumine.themes.activateThemes();

      const warnings = globalThis
        .callArgs(console.warn)
        .map(([message]) => String(message))
        .filter((message) => message.includes("variables.css"));
      assert.deepEqual(warnings, []);
    });
  });
});

function getAbsolutePath(directory, relativePath) {
  if (directory) {
    return directory.resolve(relativePath);
  }
}
