const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");
const babelCompiler = require("../../../src/platform/loader/babel");
const CompileCache = require("../../../src/platform/loader/compile-cache");
const { retrieveSourceMap } = require("source-map-support");
const { compile } = babelCompiler;

function inlineSourceMap(map) {
  const data = typeof map === "string" ? map : JSON.stringify(map);
  return (
    "//# sourceMappingURL=" + "data:application/json;base64," + Buffer.from(data).toString("base64")
  );
}

describe("CompileCache", () => {
  let lumineHome, fixtures, originalCacheDir;

  beforeEach((t) => {
    fixtures = lumine.project.getPaths()[0];
    lumineHome = globalThis.createTempDirectory("fake-lumine-home");
    originalCacheDir = CompileCache.getCacheDirectory();

    CompileCache.resetCacheStats();

    t.mock.method(babelCompiler, "compile", () => "the-babel-code");
  });

  afterEach(() => {
    CompileCache.setCacheDirectory(originalCacheDir);
  });

  it("exposes module analysis counters independently of transpilation", () => {
    const stats = lumine.runtime.getModuleCacheStats();
    assert.ok(Number.isInteger(stats.analysisHits));
    assert.ok(Number.isInteger(stats.analysisMisses));
    assert.equal(typeof stats.v8Enabled, "boolean");
    stats.analysisHits = -1;
    assert.ok(lumine.runtime.getModuleCacheStats().analysisHits >= 0);
  });

  it("reports isolated snapshots of renderer compilation counters to packages", () => {
    const before = lumine.runtime.getCompileCacheStats();
    CompileCache.addPathToCache(path.join(fixtures, "typescript", "jsx.tsx"), lumineHome);
    CompileCache.addPathToCache(path.join(fixtures, "typescript", "jsx.tsx"), lumineHome);
    const after = lumine.runtime.getCompileCacheStats();
    assert.deepEqual(before[".tsx"], { hits: 0, misses: 0 });
    assert.deepEqual(after[".tsx"], { hits: 1, misses: 1 });
    after[".tsx"].misses = 99;
    assert.equal(lumine.runtime.getCompileCacheStats()[".tsx"].misses, 1);
  });

  it("uses original source maps without initializing the compiler cache for plain scripts", (t) => {
    CompileCache.setLumineHomeDirectory(lumineHome);
    const cachePath = t.mock.method(babelCompiler, "getCachePath");
    const dir = globalThis.createTempDirectory("plain-source-maps");
    for (const [file, start] of [
      ["plain.js", ""],
      ["plain.cjs", '"use babel";'],
    ]) {
      const source = path.join(dir, file);
      const map = { version: 3, names: [], sources: [file + ".original"], mappings: "AAAA" };
      fs.writeFileSync(source, `${start}\n${inlineSourceMap(map)}\n`);
      const actual = retrieveSourceMap(source);
      assert.deepEqual(typeof actual.map === "string" ? JSON.parse(actual.map) : actual.map, map);
    }
    assert.equal(cachePath.mock.callCount(), 0);
    assert.equal(babelCompiler.compile.mock.callCount(), 0);
  });

  it("still maps opted-in JavaScript and unmarked JSX and TypeScript through their compiled output", () => {
    const dir = globalThis.createTempDirectory("compiled-source-maps");
    for (const file of ["opted-in.js", "plain.jsx", "typed.ts", "typed.tsx"]) {
      const source = path.join(dir, file);
      const map = { version: 3, names: [], sources: [file + ".original"], mappings: "AAAA" };
      babelCompiler.compile.mock.mockImplementation(() => inlineSourceMap(map));
      fs.writeFileSync(
        source,
        file.endsWith(".js") ? '"use babel";\nconst x = 1;' : "const x = 1;",
      );
      CompileCache.addPathToCache(source, lumineHome);
      assert.deepEqual(retrieveSourceMap(source)?.map, map);
    }
    assert.equal(babelCompiler.compile.mock.callCount(), 4);
  });

  it("reports the original failure and its callers when a script contains a malformed source map", () => {
    const dir = globalThis.createTempDirectory("broken-source-map");
    const source = path.join(dir, "bad-map.js");
    fs.writeFileSync(
      source,
      `module.exports = () => new Error("original failure");\n${inlineSourceMap("not JSON")}\n`,
    );
    const error = require(source)();
    assert.match(error.stack, /Error: original failure/);
    assert.match(error.stack, /bad-map\.js:1:/);
    assert.match(error.stack, /compile-cache\.test\.js/);
    assert.ok(error.getRawStack().length > 0);
  });

  describe("addPathToCache(filePath, lumineHome)", () => {
    describe("when the given file is plain javascript", () => {
      it("does not compile or cache the file", function () {
        CompileCache.addPathToCache(path.join(fixtures, "sample.js"), lumineHome);
        assert.deepEqual(CompileCache.getCacheStats()[".js"], { hits: 0, misses: 0 });
      });
    });

    describe("when the given file uses babel", () => {
      it("compiles the file with babel and caches it", () => {
        CompileCache.addPathToCache(path.join(fixtures, "babel", "babel-comment.js"), lumineHome);
        assert.deepEqual(CompileCache.getCacheStats()[".js"], { hits: 0, misses: 1 });
        assert.equal(babelCompiler.compile.mock.callCount(), 1);

        CompileCache.addPathToCache(path.join(fixtures, "babel", "babel-comment.js"), lumineHome);
        assert.deepEqual(CompileCache.getCacheStats()[".js"], { hits: 1, misses: 1 });
        assert.equal(babelCompiler.compile.mock.callCount(), 1);
      });
    });

    describe("when the given file is typescript", () => {
      it("compiles the file with babel unconditionally and caches it", function () {
        CompileCache.addPathToCache(path.join(fixtures, "typescript", "valid.ts"), lumineHome);
        assert.deepEqual(CompileCache.getCacheStats()[".ts"], { hits: 0, misses: 1 });
        assert.equal(babelCompiler.compile.mock.callCount(), 1);

        CompileCache.addPathToCache(path.join(fixtures, "typescript", "valid.ts"), lumineHome);
        assert.deepEqual(CompileCache.getCacheStats()[".ts"], { hits: 1, misses: 1 });
        assert.equal(babelCompiler.compile.mock.callCount(), 1);
      });
    });

    describe("when the given file is TSX", () => {
      it("compiles the file with babel unconditionally and caches it", function () {
        CompileCache.addPathToCache(path.join(fixtures, "typescript", "jsx.tsx"), lumineHome);
        assert.deepEqual(CompileCache.getCacheStats()[".tsx"], { hits: 0, misses: 1 });
        assert.equal(babelCompiler.compile.mock.callCount(), 1);

        CompileCache.addPathToCache(path.join(fixtures, "typescript", "jsx.tsx"), lumineHome);
        assert.deepEqual(CompileCache.getCacheStats()[".tsx"], { hits: 1, misses: 1 });
        assert.equal(babelCompiler.compile.mock.callCount(), 1);
      });
    });

    describe("when the given file is JSX", () => {
      it("compiles the file with babel unconditionally and caches it", function () {
        CompileCache.addPathToCache(
          path.join(fixtures, "babel", "default-factory.jsx"),
          lumineHome,
        );
        assert.deepEqual(CompileCache.getCacheStats()[".jsx"], { hits: 0, misses: 1 });
        assert.equal(babelCompiler.compile.mock.callCount(), 1);

        CompileCache.addPathToCache(
          path.join(fixtures, "babel", "default-factory.jsx"),
          lumineHome,
        );
        assert.deepEqual(CompileCache.getCacheStats()[".jsx"], { hits: 1, misses: 1 });
        assert.equal(babelCompiler.compile.mock.callCount(), 1);
      });
    });

    it("does not reuse compiled TypeScript for identical source in a TSX file", function () {
      const directory = globalThis.createTempDirectory("typescript-cache-extensions");
      const tsPath = path.join(directory, "same.ts");
      const tsxPath = path.join(directory, "same.tsx");
      const source = "export const value: number = 42;";
      fs.writeFileSync(tsPath, source);
      fs.writeFileSync(tsxPath, source);

      CompileCache.addPathToCache(tsPath, lumineHome);
      CompileCache.addPathToCache(tsxPath, lumineHome);

      assert.deepEqual(CompileCache.getCacheStats()[".ts"], { hits: 0, misses: 1 });
      assert.deepEqual(CompileCache.getCacheStats()[".tsx"], { hits: 0, misses: 1 });
      assert.equal(babelCompiler.compile.mock.callCount(), 2);
    });

    it("keeps each file's source map when TypeScript source is identical", function () {
      const directory = globalThis.createTempDirectory("typescript-cache-paths");
      const firstPath = path.join(directory, "first.ts");
      const secondPath = path.join(directory, "second.ts");
      const source = "export const value: number = 42;";
      fs.writeFileSync(firstPath, source);
      fs.writeFileSync(secondPath, source);
      babelCompiler.compile.mock.mockImplementation(compile);

      const firstCompiled = CompileCache.addPathToCache(firstPath, lumineHome);
      const secondCompiled = CompileCache.addPathToCache(secondPath, lumineHome);
      const readSourceMap = (compiled) => {
        const encodedMap = compiled.match(/sourceMappingURL=data:[^,]+,([^\s]+)/)[1];
        return JSON.parse(Buffer.from(encodedMap, "base64").toString("utf8"));
      };

      assert.deepEqual(readSourceMap(firstCompiled).sources, ["first.ts"]);
      assert.deepEqual(readSourceMap(secondCompiled).sources, ["second.ts"]);
      assert.deepEqual(CompileCache.getCacheStats()[".ts"], { hits: 0, misses: 2 });
      assert.equal(babelCompiler.compile.mock.callCount(), 2);
    });
  });

  describe("overriding Error.prepareStackTrace", function () {
    it("removes the override on the next tick, and always assigns the raw stack", async function () {
      Error.prepareStackTrace = () => "a-stack-trace";

      let error = new Error("Oops");
      assert.equal(error.stack, "a-stack-trace");
      assert.equal(Array.isArray(error.getRawStack()), true);

      // A renderer timer can run before Node's next-tick queue drains.
      await new Promise((resolve) => process.nextTick(resolve));

      error = new Error("Oops again");
      assert.notEqual(error.stack, "a-stack-trace");
      assert.equal(Array.isArray(error.getRawStack()), true);
    });

    it("does not infinitely loop when the original prepareStackTrace value is reassigned", function () {
      const originalPrepareStackTrace = Error.prepareStackTrace;

      Error.prepareStackTrace = () => "a-stack-trace";
      Error.prepareStackTrace = originalPrepareStackTrace;

      const error = new Error("Oops");
      assert.ok(error.stack.includes("compile-cache.test.js"));
      assert.equal(Array.isArray(error.getRawStack()), true);
    });

    it("does not infinitely loop when the assigned prepareStackTrace calls the original prepareStackTrace", function () {
      const originalPrepareStackTrace = Error.prepareStackTrace;

      Error.prepareStackTrace = function (error, stack) {
        error.foo = "bar";
        return originalPrepareStackTrace(error, stack);
      };

      const error = new Error("Oops");
      assert.ok(error.stack.includes("compile-cache.test.js"));
      assert.equal(error.foo, "bar");
      assert.equal(Array.isArray(error.getRawStack()), true);
    });
  });
});
