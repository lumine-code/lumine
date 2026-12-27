const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");
const babelCompiler = require("../../../src/platform/loader/babel");
const CompileCache = require("../../../src/platform/loader/compile-cache");
const { compile } = babelCompiler;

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
