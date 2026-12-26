const assert = require("node:assert/strict");
const path = require("node:path");
const { test } = require("node:test");
const ThemePackage = require("../../../src/packages/theme-package");

test("plain styles load without the glob engine and extensions keep their cascade order", () => {
  const root = path.resolve(__dirname, "../../../spec/fixtures/packages");
  const base = path.join(root, "multi-theme-base-package");
  const local = path.join(root, "multi-theme-package");
  const overrides = path.join(local, "styles", "alpha");
  const options = {
    name: "multi-alpha-ui",
    metadata: { theme: "ui" },
    path: local,
    bundledPackage: false,
    themeStylesDirectories: [overrides],
  };
  const localFiles = ["base.css", "variables.css"].map((file) => path.join(overrides, file));
  assert.deepEqual(new ThemePackage(options).getStylesheetPaths(), localFiles);
  assert.equal(require.cache[require.resolve("tinyglobby")], undefined);

  const theme = new ThemePackage({
    ...options,
    themeStyleExtensions: ["styles/base/variables.css", "styles/**/*.css", "styles/base/*"].map(
      (pattern) => ({ packagePath: base, pattern }),
    ),
  });
  const expected = ["variables.css", "base.css", "inherited.css"].map((file) =>
    path.join(base, "styles", "base", file),
  );
  assert.deepEqual(theme.getStylesheetPaths(), [...expected, ...localFiles]);
});
