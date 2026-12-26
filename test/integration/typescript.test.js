const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");
const temp = require("@lumine-code/fs-temp").track();
const CompileCache = require("../../src/compile-cache");
const { requireModule } = require("../../src/module-utils");

describe("TypeScript transpiler support", function () {
  const fixtureDirectory = path.join(
    require("node:path").resolve(__dirname, "../../spec"),
    "fixtures",
    "typescript",
  );
  let originalCacheDir;

  function clearFixtureModules() {
    for (const cacheKey of Object.keys(require.cache)) {
      if (cacheKey.startsWith(fixtureDirectory + path.sep)) delete require.cache[cacheKey];
    }
  }

  beforeEach(function () {
    originalCacheDir = CompileCache.getCacheDirectory();
    CompileCache.setCacheDirectory(temp.mkdirSync("typescript-compile-cache"));
    clearFixtureModules();
  });

  afterEach(function () {
    clearFixtureModules();
    CompileCache.setCacheDirectory(originalCacheDir);
    try {
      temp.cleanupSync();
    } catch {
      /* ignore cleanup failure */
    }
  });

  describe("when there is a .ts file", () => {
    it("removes type annotations and preserves CommonJS exports", function () {
      const transpiled = require("../../spec/fixtures/typescript/valid.ts");
      assert.equal(transpiled(3), 4);
    });
  });

  it("resolves .ts for an extensionless require", function () {
    const transpiled = require("../../spec/fixtures/typescript/valid");
    assert.equal(transpiled(3), 4);
  });

  it("loads native ES module imports and named exports after removing types", function () {
    const transpiled = require("../../spec/fixtures/typescript/modules.ts");
    assert.equal(transpiled.value, 4);
    assert.equal(transpiled.label, "TypeScript");
  });

  it("removes explicit and inferred type-only imports before loading dependencies", function () {
    const transpiled = require("../../spec/fixtures/typescript/type-imports.ts");
    assert.deepEqual(transpiled, { value: 42 });
  });

  it("leaves semantic type checking to the package's build", function () {
    const transpiled = require("../../spec/fixtures/typescript/type-mismatch.ts");
    assert.equal(transpiled, "a string assigned to a number");
  });

  it("transforms enums into their runtime values", function () {
    const transpiled = require("../../spec/fixtures/typescript/enum.ts");
    assert.equal(transpiled.Direction.Up, 1);
    assert.equal(transpiled.Direction[2], "Down");
    assert.equal(transpiled.direction, 2);
  });

  it("parses angle-bracket type assertions in .ts files without treating them as JSX", function () {
    const transpiled = require("../../spec/fixtures/typescript/type-assertion.ts");
    assert.equal(transpiled, 3);
  });

  describe("when there is a .tsx file", function () {
    it("transpiles it with etch.dom as the default JSX factory", function () {
      const element = require("../../spec/fixtures/typescript/jsx.tsx");
      assert.equal(element[0], "div");
      assert.deepEqual(element[1], { className: "settings-view" });
    });

    it("resolves .tsx for an extensionless require", function () {
      const element = require("../../spec/fixtures/typescript/jsx");
      assert.equal(element[0], "div");
    });

    it("preserves the imported JSX factory and groups fragments without a wrapper", function () {
      const node = requireModule(path.join(fixtureDirectory, "fragment.tsx"));
      assert.equal(node.tag, "div");
      assert.deepEqual(
        node.children.map((child) => child.tag),
        ["span", "span"],
      );
    });

    it("prefers the per-file JSX factory and fragment pragmas", function () {
      const element = require("../../spec/fixtures/typescript/factory-override.tsx");
      assert.equal(element[0], "custom");
      assert.equal(element[1], "custom-fragment");
      assert.equal(element[3][1], "span");
    });
  });

  describe("when the .ts file is invalid", () => {
    it("reports a syntax error before executing the module", () => {
      assert.throws(() => require("../../spec/fixtures/typescript/invalid.ts"), SyntaxError);
    });
  });
});
