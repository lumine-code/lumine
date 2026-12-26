const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");
const Module = require("module");
const fs = require("@lumine-code/fs-plus");
const temp = require("@lumine-code/fs-temp").track();
const ModuleCache = require("../../src/module-cache");

describe("ModuleCache", function () {
  beforeEach((t) => {
    return t.mock.method(Module, "_findPath");
  });

  afterEach(function () {
    try {
      temp.cleanupSync();
    } catch {
      /* ignore cleanup failure */
    }
  });

  it("resolves Electron module paths without hitting the filesystem", function () {
    const { builtins } = ModuleCache.cache;
    assert.ok(Object.keys(builtins).length > 0);

    for (let builtinName in builtins) {
      const builtinPath = builtins[builtinName];
      assert.equal(require.resolve(builtinName), builtinPath);
      assert.ok(fs.isFileSync(require.resolve(builtinName)));
    }

    assert.equal(Module._findPath.mock.callCount(), 0);
  });

  it("exposes only the Lumine runtime module", function () {
    const { builtins } = ModuleCache.cache;
    assert.notEqual(builtins.lumine, undefined);
    assert.equal(builtins.atom, undefined);
    assert.equal(require("lumine"), require("../../exports/lumine"));
    assert.throws(() => require("atom"));
  });

  it("resolves relative core paths without hitting the filesystem", function () {
    ModuleCache.add(lumine.application.getResourcePath(), {
      _lumineModuleCache: {
        extensions: {
          ".json": [path.join("spec", "fixtures", "module-cache", "file.json")],
        },
      },
    });
    assert.equal(require("../../spec/fixtures/module-cache/file.json").foo, "bar");
    assert.equal(Module._findPath.mock.callCount(), 0);
  });

  it("resolves module paths when a compatible version is provided by core", function () {
    const packagePath = fs.realpathSync(temp.mkdirSync("lumine-package"));
    ModuleCache.add(packagePath, {
      _lumineModuleCache: {
        folders: [
          {
            paths: [""],
            dependencies: {
              "@lumine-code/underscore-plus": "*",
            },
          },
        ],
      },
    });
    ModuleCache.add(lumine.application.getResourcePath(), {
      _lumineModuleCache: {
        dependencies: [
          {
            name: "@lumine-code/underscore-plus",
            version: require("@lumine-code/underscore-plus/package.json").version,
            path: path.join(
              "node_modules",
              "@lumine-code",
              "underscore-plus",
              "lib",
              "underscore-plus.js",
            ),
          },
        ],
      },
    });

    const indexPath = path.join(packagePath, "index.js");
    fs.writeFileSync(
      indexPath,
      `\
exports.load = function() { require('@lumine-code/underscore-plus'); };\
`,
    );

    const packageMain = require(indexPath);
    Module._findPath.mock.resetCalls();
    packageMain.load();
    assert.equal(Module._findPath.mock.callCount(), 0);
  });

  it("does not resolve module paths when no compatible version is provided by core", function (t) {
    const packagePath = fs.realpathSync(temp.mkdirSync("lumine-package"));
    ModuleCache.add(packagePath, {
      _lumineModuleCache: {
        folders: [
          {
            paths: [""],
            dependencies: {
              "@lumine-code/underscore-plus": "0.0.1",
            },
          },
        ],
      },
    });
    ModuleCache.add(lumine.application.getResourcePath(), {
      _lumineModuleCache: {
        dependencies: [
          {
            name: "@lumine-code/underscore-plus",
            version: require("@lumine-code/underscore-plus/package.json").version,
            path: path.join(
              "node_modules",
              "@lumine-code",
              "underscore-plus",
              "lib",
              "underscore-plus.js",
            ),
          },
        ],
      },
    });

    const indexPath = path.join(packagePath, "index.js");
    fs.writeFileSync(
      indexPath,
      `\
exports.load = function() { require('@lumine-code/underscore-plus'); };\
`,
    );

    t.mock.method(process, "cwd", () => "/"); // Required when running this test from CLI
    const packageMain = require(indexPath);
    Module._findPath.mock.resetCalls();
    assert.throws(() => packageMain.load());
    assert.equal(Module._findPath.mock.callCount(), 1);
  });

  it("removes a package's resolution metadata on unload", () => {
    const packagePath = fs.realpathSync(temp.mkdirSync("removable-package"));
    ModuleCache.add(packagePath, {
      _lumineModuleCache: {
        folders: [{ paths: [""], dependencies: { example: "^1.0.0" } }],
      },
    });
    assert.deepEqual(ModuleCache.cache.folders[packagePath], { example: "^1.0.0" });

    ModuleCache.remove(packagePath);

    assert.equal(ModuleCache.cache.folders[packagePath], undefined);
  });
});
