const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
// Users may have this environment variable set. Currently, it causes babel to
// log to stderr, which causes errors on Windows.
// See https://github.com/atom/electron/issues/2033
process.env.DEBUG = "*";

const fs = require("fs");
const path = require("path");
const nodeModule = require("node:module");
const vm = require("node:vm");
const Babel = require("../../../src/platform/loader/babel");
const CompileCache = require("../../../src/platform/loader/compile-cache");

describe("Babel transpiler support", function () {
  let originalCacheDir = null;

  beforeEach(function () {
    originalCacheDir = CompileCache.getCacheDirectory();
    CompileCache.setCacheDirectory(globalThis.createTempDirectory("compile-cache"));
    // TODO: rework to avoid using IIFE https://developer.mozilla.org/en-US/docs/Glossary/IIFE
    return (() => {
      const result = [];
      for (let cacheKey of Object.keys(require.cache)) {
        if (cacheKey.startsWith(path.join(__dirname, "../../../spec", "fixtures", "babel"))) {
          result.push(delete require.cache[cacheKey]);
        } else {
          result.push(undefined);
        }
      }
      return result;
    })();
  });

  afterEach(function () {
    CompileCache.setCacheDirectory(originalCacheDir);
  });

  it("invalidates cached output when the TypeScript transformer updates without Babel core", function (t) {
    const babelModulePath = require.resolve("../../../src/platform/loader/babel");
    const originalBabelModule = require.cache[babelModulePath];
    const transformerManifestPath = fs.realpathSync.native(
      require.resolve("@babel/plugin-transform-typescript/package.json"),
    );
    const coreManifestPath = require.resolve("@babel/core/package.json");
    const readFileSync = fs.readFileSync;
    const transformerManifest = readFileSync(transformerManifestPath, "utf8");
    const transformerVersion = JSON.parse(transformerManifest).version;
    const coreVersion = JSON.parse(readFileSync(coreManifestPath, "utf8")).version;
    const updatedManifest = transformerManifest.replace(
      /("version"\s*:\s*")[^"]+("\s*)/,
      (_match, before, after) => before + transformerVersion + "-cache-test" + after,
    );
    let useUpdatedManifest = false;

    t.mock.method(fs, "readFileSync", function (filePath, ...args) {
      if (useUpdatedManifest && filePath === transformerManifestPath) return updatedManifest;
      return readFileSync.call(this, filePath, ...args);
    });

    function freshCachePath() {
      delete require.cache[babelModulePath];
      return require(babelModulePath).getCachePath(
        "export const value: number = 42;",
        "version.ts",
      );
    }

    try {
      const originalCachePath = freshCachePath();
      useUpdatedManifest = true;
      const updatedCachePath = freshCachePath();

      assert.notEqual(updatedCachePath, originalCachePath);
      assert.equal(JSON.parse(fs.readFileSync(coreManifestPath, "utf8")).version, coreVersion);
    } finally {
      require.cache[babelModulePath] = originalBabelModule;
    }
  });

  it("fingerprints private manifests and the nested scoped transformer selected by each owner", (t) => {
    const directory = globalThis.createTempDirectory("babel-fingerprint-graph");
    const babelPath = require.resolve("../../../src/platform/loader/babel");
    const configPath = path.join(directory, "babel.config.js");
    fs.writeFileSync(
      configPath,
      `module.exports = {
        plugins: ["@fixture/plugin"],
        overrides: [{ test: /\\.ts$/, presets: [["@fixture/preset", {}]] }],
      };\n`,
    );
    const writePackage = (relative, name, version, dependencies = {}) => {
      const root = path.join(directory, "node_modules", relative);
      fs.mkdirSync(root, { recursive: true });
      fs.writeFileSync(
        path.join(root, "package.json"),
        JSON.stringify({
          name,
          version,
          main: "index.js",
          exports: { ".": "./index.js" },
          dependencies,
        }),
      );
      fs.writeFileSync(path.join(root, "index.js"), "module.exports = {};");
      return root;
    };
    writePackage("@babel/core", "@babel/core", "8.0.0", { "@fixture/transformer": "*" });
    writePackage("@fixture/plugin", "@fixture/plugin", "1.0.0");
    const preset = writePackage("@fixture/preset", "@fixture/preset", "1.0.0", {
      "@fixture/transformer": "*",
    });
    const hoisted = writePackage("@fixture/transformer", "@fixture/transformer", "1.0.0");
    const createRequire = nodeModule.createRequire;
    const fixtureRequire = createRequire(path.join(directory, "package.json"));
    const fallbackResolve = t.mock.fn();
    t.mock.method(nodeModule, "createRequire", (filename) => {
      const localRequire = createRequire(filename);
      const resolve = localRequire.resolve;
      localRequire.resolve = Object.assign(
        (name) => {
          fallbackResolve(name);
          return resolve(name);
        },
        { paths: resolve.paths },
      );
      return localRequire;
    });
    const cachePath = () => {
      const isolated = { exports: {} };
      vm.runInNewContext(fs.readFileSync(babelPath, "utf8"), {
        module: isolated,
        exports: isolated.exports,
        require: fixtureRequire,
        __dirname: directory,
        __filename: babelPath,
        process,
      });
      return isolated.exports.getCachePath("/** @babel */ module.exports = 42;", "fixture.js");
    };
    const first = cachePath();
    const nested = writePackage("linked-transformer", "@fixture/transformer", "2.0.0");
    const nestedScope = path.join(preset, "node_modules", "@fixture");
    fs.mkdirSync(nestedScope, { recursive: true });
    fs.symlinkSync(nested, path.join(nestedScope, "transformer"), "junction");
    const second = cachePath();
    assert.notEqual(second, first);
    const manifest = path.join(nested, "package.json");
    fs.writeFileSync(manifest, fs.readFileSync(manifest, "utf8").replace("2.0.0", "2.0.1"));
    const third = cachePath();
    assert.notEqual(third, second);
    const hoistedManifest = path.join(hoisted, "package.json");
    fs.writeFileSync(
      hoistedManifest,
      fs.readFileSync(hoistedManifest, "utf8").replace("1.0.0", "1.0.1"),
    );
    const fourth = cachePath();
    assert.notEqual(fourth, third);
    writePackage("@fixture/plugin", "@fixture/plugin", "1.0.1");
    const fifth = cachePath();
    assert.notEqual(fifth, fourth);
    fs.appendFileSync(configPath, "// New preset configuration.\n");
    assert.notEqual(cachePath(), fifth);
    assert.equal(fallbackResolve.mock.callCount(), 0);
  });

  it("preserves static and asynchronous native imports while removing types", () => {
    const compiled = Babel.compile(
      'import { basename } from "node:path"; export const name: string = basename("a/b"); export const load = () => import("node:fs");',
      "native-modules.ts",
    );

    assert.ok(compiled.includes('import { basename } from "node:path"'));
    assert.ok(compiled.includes('import("node:fs")'));
    assert.ok(compiled.includes("export const name ="));
    assert.ok(!compiled.includes("require("));
  });

  it("uses native JavaScript syntax through compiled package reloads", async () => {
    const name = "native-syntax-jsx-package";
    const directory = globalThis.createTempDirectory(name);
    const mainPath = path.join(directory, "index.jsx");
    const source = `export * as paths from "node:path";
const etch = { dom: (...args) => args };
export const separator = "${String.fromCodePoint(0x2028)}";
export function render(input) {
  let abstract = input?.value ?? null;
  abstract ??= 1_000;
  abstract &&= abstract + 1;
  abstract ||= 2;
  return <div>{abstract}</div>;
}
export function fail() {
  throw new Error("babel fixture");
}`;
    fs.writeFileSync(
      path.join(directory, "package.json"),
      JSON.stringify({ name, main: "./index.jsx", type: "module" }),
    );
    fs.writeFileSync(mainPath, source);

    const stats = CompileCache.getCacheStats()[".jsx"];
    const { hits, misses } = stats;
    function stackFor(mainModule) {
      try {
        mainModule.fail();
      } catch (error) {
        return error.stack;
      }
    }

    try {
      const original = (await lumine.packages.activatePackage(directory)).mainModule;
      assert.equal(original.paths.basename("a/b"), "b");
      assert.equal(original.separator, String.fromCodePoint(0x2028));
      assert.deepEqual(original.render(), ["div", null, 1001]);
      assert.deepEqual(original.render({ value: 0 }), ["div", null, 2]);
      assert.equal(stats.misses, misses + 1);
      // The loader keys compilation by the resolved module path, which can differ
      // from the fixture path when the temporary directory is a symlink.
      const cachePath = Babel.getCachePath(source, require.resolve(mainPath));
      const compiled = fs.readFileSync(
        path.join(CompileCache.getCacheDirectory(), cachePath),
        "utf8",
      );
      for (const syntax of [
        'export * as paths from "node:path"',
        String.raw`"\u2028"`,
        "let abstract = input?.value ?? null",
        "abstract ??= 1_000",
        "abstract &&= abstract + 1",
        "abstract ||= 2",
      ]) {
        assert.ok(compiled.includes(syntax));
      }

      await lumine.packages.unloadPackage(name);
      const cached = (await lumine.packages.activatePackage(directory)).mainModule;
      assert.notEqual(cached.render, original.render);
      assert.equal(stats.hits, hits + 1);
      // The literal U+2028 is a line break in the original source.
      assert.match(stackFor(cached), /[/\\]index\.jsx:13:9\b/);

      await lumine.packages.unloadPackage(name);
      fs.writeFileSync(mainPath, "\n" + source.replace("1_000", "2_000"));
      const edited = (await lumine.packages.activatePackage(directory)).mainModule;
      assert.deepEqual(edited.render(), ["div", null, 2001]);
      assert.equal(stats.misses, misses + 2);
      assert.match(stackFor(edited), /[/\\]index\.jsx:14:9\b/);
    } finally {
      if (lumine.packages.isPackageLoaded(name)) await lumine.packages.unloadPackage(name);
    }
  });

  describe("when a .js file starts with /** @babel */;", () =>
    it("transpiles it using babel", function () {
      const transpiled = require("../../../spec/fixtures/babel/babel-comment.js");
      assert.equal(transpiled(3), 4);
    }));

  describe("when a .js file contains a legacy JSX pragma", () =>
    it("transpiles it using the classic JSX runtime", function () {
      const element = require("../../../spec/fixtures/babel/jsx-pragma.js");
      assert.equal(element[0], "div");
      assert.deepEqual(element[1], { className: "settings-view" });
    }));

  describe("when a .jsx file has no pragma", function () {
    it("transpiles it with etch.dom as the default JSX factory", function () {
      const element = require("../../../spec/fixtures/babel/default-factory.jsx");
      assert.equal(element[0], "div");
      assert.deepEqual(element[1], { className: "settings-view" });
    });

    it("resolves .jsx for an extensionless require", function () {
      const element = require("../../../spec/fixtures/babel/default-factory");
      assert.equal(element[0], "div");
    });
  });

  describe("when a .jsx file uses a fragment", () =>
    it("groups the siblings without wrapping them in an element", function () {
      const node = require("../../../spec/fixtures/babel/fragment.jsx");
      assert.equal(node.tag, "div");
      assert.deepEqual(
        node.children.map((child) => child.tag),
        ["span", "span"],
      );
    }));

  describe("when a .jsx file carries its own JSX pragma", () =>
    it("prefers the per-file factory over etch.dom", function () {
      const element = require("../../../spec/fixtures/babel/factory-override.jsx");
      assert.equal(element[0], "custom");
      assert.equal(element[1], "span");
    }));

  describe("when JSX text contains legacy unescaped characters", function () {
    it("escapes them before transpiling", function () {
      const source = `/** @babel */
/** @jsx createElement */
const createElement = (...args) => args;
module.exports = <p>Menu > Settings } Advanced</p>;`;
      const compiled = Babel.compile(source, "legacy-jsx-text.js");
      const compiledPath = path.join(
        globalThis.createTempDirectory("legacy-jsx-text"),
        "compiled.js",
      );

      fs.writeFileSync(compiledPath, compiled);
      const element = require(compiledPath);

      assert.equal(element[2], "Menu > Settings } Advanced");
    });

    it("does not hide unrelated parse errors", function () {
      assert.throws(() => Babel.compile("/** @babel */\nconst value = ;", "invalid.js"));
    });
  });

  describe("when a .js file contains a legacy decorator", () =>
    it("transpiles legacy class and field decorators before lowering fields", function () {
      const Display = require("../../../spec/fixtures/babel/legacy-decorator.js");
      assert.equal(Display.observed, true);
      assert.equal(new Display().value, 4);
    }));

  describe("when a .js file starts with 'use babel';", () =>
    it("transpiles it using babel", function () {
      const transpiled = require("../../../spec/fixtures/babel/babel-single-quotes.js");
      assert.equal(transpiled(3), 4);
    }));

  describe('when a .js file starts with "use babel";', () =>
    it("transpiles it using babel", function () {
      const transpiled = require("../../../spec/fixtures/babel/babel-double-quotes.js");
      assert.equal(transpiled(3), 4);
    }));

  describe("when a .js file starts with /* @flow */", () =>
    it("transpiles it using babel", function () {
      const transpiled = require("../../../spec/fixtures/babel/flow-comment.js");
      assert.equal(transpiled(3), 4);
    }));

  describe("when a .js file starts with // @flow", () =>
    it("transpiles it using babel", function () {
      const transpiled = require("../../../spec/fixtures/babel/flow-slash-comment.js");
      assert.equal(transpiled(3), 4);
    }));

  describe("when a .js file does not start with 'use babel';", function () {
    it("loads its native ESM without invoking Babel", function (t) {
      t.mock.method(Babel, "compile");
      // The fixture package leaves its module type unspecified to exercise syntax detection.
      const loaded = require("../../../spec/fixtures/babel/invalid.js");

      assert.equal(loaded.default, 42);
      assert.equal(Babel.compile.mock.callCount(), 0);
    });

    it("does not try to log to stdout or stderr while parsing the file", function (t) {
      t.mock.method(process.stderr, "write", () => {});
      t.mock.method(process.stdout, "write", () => {});

      require("../../../spec/fixtures/babel/babel-double-quotes.js");

      assert.equal(process.stdout.write.mock.callCount(), 0);
      assert.equal(process.stderr.write.mock.callCount(), 0);
    });
  });
});
