const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const ACCENT_SOURCE_PATH = "lumine://accent-color";

function accentStyleElement() {
  return lumine.styles
    .getStyleElements()
    .find((element) => element.sourcePath === ACCENT_SOURCE_PATH);
}

// The renderer half of the system accent color: what `theme.accentSource` does
// to the theme variable contract. The main-process half — reading the color out
// of the operating system and normalizing it — is covered by
// test/main-process/accent-color.test.js.
describe("the system accent color", () => {
  beforeEach((t) => {
    // Nothing here should reach the main process; every test decides for itself
    // what the platform reports.
    t.mock.method(
      lumine.themes.applicationDelegate,
      "invokeApp",
      ((value) => () => {
        return value;
      })(Promise.resolve(null)),
    );
    lumine.themes.systemAccentColor = null;
  });

  afterEach(() => {
    lumine.config.set("theme.accentSource", "theme");
    lumine.themes.systemAccentColor = null;
    lumine.themes.applyAccentColor();
  });

  describe("when the accent source is the theme", () => {
    it("adds no stylesheet, even with a color available", () => {
      lumine.config.set("theme.accentSource", "theme");
      lumine.themes.systemAccentColor = "#0078d4";
      lumine.themes.applyAccentColor();

      assert.equal(accentStyleElement(), undefined);
    });

    it("never asks the main process for a color", async () => {
      lumine.config.set("theme.accentSource", "theme");
      await lumine.themes.refreshSystemAccentColor();

      assert.ok(!(lumine.themes.applicationDelegate.invokeApp.mock.callCount() > 0));
    });
  });

  describe("when the accent source is the system", () => {
    beforeEach(() => {
      lumine.config.set("theme.accentSource", "system");
    });

    it("overrides the fills and derives the text colors from them", () => {
      lumine.themes.systemAccentColor = "#0078d4";
      lumine.themes.applyAccentColor();

      const element = accentStyleElement();
      assert.notEqual(element, undefined);
      assert.ok(element.textContent.includes("--accent-indicator-color: #0078d4;"));
      assert.ok(element.textContent.includes("--accent-background-color: #0078d4;"));
      assert.ok(
        element.textContent.includes(
          "--accent-indicator-text-color: lch(from var(--accent-indicator-color)",
        ),
      );
      assert.ok(
        element.textContent.includes(
          "--accent-foreground-color: lch(from var(--accent-background-color)",
        ),
      );
    });

    // The theme has already tuned this one against its own background, where an
    // arbitrary system color can fail contrast outright.
    it("leaves the accent-as-text color to the theme", () => {
      lumine.themes.systemAccentColor = "#0078d4";
      lumine.themes.applyAccentColor();

      assert.ok(!accentStyleElement().textContent.includes("--accent-link-color"));
    });

    // Above every theme stylesheet (1), still below the user stylesheet (2), so
    // a user's own `--accent-indicator-color` keeps winning.
    it("sits between the themes and the user stylesheet", () => {
      lumine.themes.systemAccentColor = "#0078d4";
      lumine.themes.applyAccentColor();

      assert.equal(accentStyleElement().priority, 1.5);
    });

    it("keeps the system accent above newly attached themes and below user overrides", () => {
      lumine.themes.systemAccentColor = "#0078d4";
      lumine.themes.applyAccentColor();
      const probe = document.createElement("span");
      probe.style.color = "var(--accent-indicator-color)";
      attachToDOM(probe);
      let theme;
      let user;
      try {
        theme = lumine.styles.addStyleSheet(":root { --accent-indicator-color: #ff0000; }", {
          priority: 1,
        });
        assert.equal(getComputedStyle(probe).color, "rgb(0, 120, 212)");
        theme.dispose();
        theme = lumine.styles.addStyleSheet(":root { --accent-indicator-color: #00ff00; }", {
          priority: 1,
        });
        assert.equal(getComputedStyle(probe).color, "rgb(0, 120, 212)");
        lumine.themes.systemAccentColor = "#123456";
        lumine.themes.applyAccentColor();
        assert.equal(getComputedStyle(probe).color, "rgb(18, 52, 86)");
        user = lumine.styles.addStyleSheet(":root { --accent-indicator-color: #112233; }", {
          priority: 2,
        });
        assert.equal(getComputedStyle(probe).color, "rgb(17, 34, 51)");
      } finally {
        user?.dispose();
        theme?.dispose();
        probe.remove();
      }
    });

    it("reuses the same style element when the color changes", () => {
      lumine.themes.systemAccentColor = "#0078d4";
      lumine.themes.applyAccentColor();
      const first = accentStyleElement();

      lumine.themes.systemAccentColor = "#3a3a3a";
      lumine.themes.applyAccentColor();

      assert.equal(accentStyleElement(), first);
      assert.ok(first.textContent.includes("--accent-indicator-color: #3a3a3a;"));
    });

    it("adds nothing when the platform reports no accent color", () => {
      lumine.themes.systemAccentColor = null;
      lumine.themes.applyAccentColor();

      assert.equal(accentStyleElement(), undefined);
    });

    // The value is normalized in the main process, so anything else here did
    // not come from there and must never reach a stylesheet.
    it("refuses a value that is not a normalized color", () => {
      for (const value of ["red", "#0078d4; } body { display: none", "0078d4", 123]) {
        lumine.themes.systemAccentColor = value;
        lumine.themes.applyAccentColor();
        assert.equal(accentStyleElement(), undefined);
      }
    });

    it("drops the stylesheet again when the source goes back to the theme", () => {
      lumine.themes.systemAccentColor = "#0078d4";
      lumine.themes.applyAccentColor();
      assert.notEqual(accentStyleElement(), undefined);

      lumine.config.set("theme.accentSource", "theme");
      lumine.themes.applyAccentColor();

      assert.equal(accentStyleElement(), undefined);
    });

    it("reads the starting color from the main process", async () => {
      lumine.themes.applicationDelegate.invokeApp.mock.mockImplementation(
        ((value) => () => {
          return value;
        })(Promise.resolve("#0078d4")),
      );

      await lumine.themes.refreshSystemAccentColor();

      assert.ok(
        lumine.themes.applicationDelegate.invokeApp.mock.calls.some((call) =>
          require("node:util").isDeepStrictEqual(call.arguments, ["getAccentColor"]),
        ),
      );
      assert.ok(accentStyleElement().textContent.includes("--accent-indicator-color: #0078d4;"));
    });

    it("keeps the theme's accent when the main process cannot answer", async (t) => {
      t.mock.method(console, "warn", () => {});
      lumine.themes.applicationDelegate.invokeApp.mock.mockImplementation(
        ((value) => () => {
          return value;
        })(Promise.reject(new Error("no accent color here"))),
      );

      await lumine.themes.refreshSystemAccentColor();

      assert.equal(accentStyleElement(), undefined);
      assert.ok(console.warn.mock.callCount() > 0);
    });
  });
});
