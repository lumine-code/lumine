const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { pathToFileURL } = require("node:url");
const { spawnSync } = require("node:child_process");
const ModuleLoader = require("../../../src/platform/loader/module-loader");
const Package = require("../../../src/packages/package");
const { requireModule } = require("../../../src/platform/loader/require-module");

describe("native package module loading", () => {
  let directory;
  let discoveredDirectories;

  function write(relativePath, source) {
    const filePath = path.join(directory, relativePath);
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, source);
    return filePath;
  }

  function runtimePathFor(value) {
    const paths = Object.keys(require.cache).filter(
      (filename) => require.cache[filename].exports === value,
    );
    return paths.find((filename) => filename.includes(".lumine-generation-")) ?? paths[0];
  }

  function buildPackage() {
    return new Package({
      path: directory,
      metadata: JSON.parse(fs.readFileSync(path.join(directory, "package.json"), "utf8")),
      packageManager: lumine.packages,
      config: lumine.config,
      styleManager: lumine.styles,
      notificationManager: lumine.notifications,
      keymapManager: lumine.keymaps,
      commandRegistry: lumine.commands,
      grammarRegistry: lumine.grammars,
      themeManager: lumine.themes,
      menuManager: lumine.menu,
      contextMenuManager: lumine.contextMenu,
      deserializerManager: lumine.deserializers,
      viewRegistry: lumine.views,
    });
  }

  beforeEach(() => {
    discoveredDirectories = [];
    directory = fs.realpathSync(globalThis.createTempDirectory("native-package-modules"));
    write(
      "package.json",
      JSON.stringify({
        name: path.basename(directory),
        version: "1.0.0",
        type: "module",
        main: "main.js",
        engines: { lumine: "^1.0.0" },
      }),
    );
    ModuleLoader.registerPackage(directory);
  });

  afterEach(() => {
    for (const root of [directory, ...discoveredDirectories]) {
      Package.prototype.clearRequireCache.call({ path: root });
    }
  });

  it("allows CommonJS to load a native ESM default that imports CommonJS", () => {
    write("helper.cjs", "module.exports = { value: 42 };");
    const main = write(
      "main.js",
      'import helper from "./helper.cjs"; export default { value: helper.value };',
    );
    const consumer = write("consumer.cjs", 'module.exports = require("./main.js").default;');

    assert.equal(requireModule(main).value, 42);
    assert.equal(require(consumer), requireModule(main));
  });

  it("honors explicit CommonJS packages while allowing their .mjs modules", () => {
    write("package.json", JSON.stringify({ name: path.basename(directory), type: "commonjs" }));
    const main = write("main.js", "module.exports = { value: 42 };");
    const native = write("native.mjs", 'import main from "./main.js"; export default main;');

    assert.equal(requireModule(native), require(main));
    assert.equal(require(main).value, 42);
  });

  it("adopts CommonJS loaded before discovery without duplicating its exports", async () => {
    const discovered = fs.realpathSync(globalThis.createTempDirectory("early-commonjs-package"));
    discoveredDirectories.push(discovered);
    const main = path.join(discovered, "main.cjs");
    fs.writeFileSync(main, "module.exports = { value: 42 };");
    const first = require(main);
    ModuleLoader.registerPackage(discovered);

    assert.equal(require(main), first);
    assert.equal((await import(pathToFileURL(main).href)).default, first);
  });

  it("uses one preload index for startup and adopts modules loaded inside that batch", async () => {
    const make = () => {
      const root = fs.realpathSync(globalThis.createTempDirectory("startup-preload"));
      discoveredDirectories.push(root);
      fs.mkdirSync(path.join(root, "lib"));
      const main = path.join(root, "lib", "main.cjs");
      fs.writeFileSync(main, "module.exports = { Marker: class Marker {} };");
      return { root, main };
    };
    // A native ESM preload forces a managed generation. Missing the CJS
    // preload would re-evaluate it under a new virtual filename.
    const preload = ({ root, main }) => {
      const marker = path.join(root, "loaded.mjs");
      fs.writeFileSync(marker, "export const active = true;");
      require(marker);
      return require(main);
    };
    const early = make(),
      late = make(),
      cold = make();
    const first = preload(early);
    let second;
    ModuleLoader.withInitialRegistrations(() => {
      assert.equal(ModuleLoader.registerPackage(cold.root), cold.root);
      assert.equal(require.cache[cold.main], undefined);
      ModuleLoader.registerPackage(early.root);
      second = preload(late);
      ModuleLoader.withInitialRegistrations(() => ModuleLoader.registerPackage(late.root));
    });
    for (const [file, value] of [
      [early, first],
      [late, second],
    ]) {
      assert.equal(require(file.main), value);
      assert.equal((await import(pathToFileURL(file.main).href)).default, value);
      ModuleLoader.invalidatePackage(file.root);
      assert.notEqual(require(file.main).Marker, value.Marker);
    }
  });

  it("uses the real directory of a development link for a mixed preload", () => {
    const real = fs.realpathSync(globalThis.createTempDirectory("startup-preload-target"));
    const link = path.join(directory, "linked");
    fs.symlinkSync(real, link, process.platform === "win32" ? "junction" : "dir");
    discoveredDirectories.push(link);
    const main = path.join(real, "entry.cjs");
    fs.writeFileSync(main, "module.exports = class Example {};");
    fs.writeFileSync(path.join(real, "native.mjs"), "export const value = true;");
    const item = require(main);
    require(path.join(real, "native.mjs"));
    ModuleLoader.withInitialRegistrations(() => ModuleLoader.registerPackage(link, real));
    assert.equal(require(main), item);
    assert.equal(require(path.join(link, "entry.cjs")), item);
  });

  it("discards the startup index on failure before dynamic registrations", async () => {
    assert.throws(
      () =>
        ModuleLoader.withInitialRegistrations(() => {
          throw new Error("cancelled registration");
        }),
      /cancelled registration/,
    );
    const root = fs.realpathSync(globalThis.createTempDirectory("late-discovery"));
    discoveredDirectories.push(root);
    const main = path.join(root, "main.cjs");
    fs.writeFileSync(main, "exports.active = true;");
    const first = require(main);
    ModuleLoader.registerPackage(root);
    assert.equal((await import(pathToFileURL(main).href)).default, first);
  });

  it("adopts installed CommonJS constructors alongside a package loaded before discovery", () => {
    const discovered = fs.realpathSync(globalThis.createTempDirectory("early-commonjs-dependency"));
    discoveredDirectories.push(discovered);
    const dependency = path.join(discovered, "node_modules", "legacy");
    fs.mkdirSync(dependency, { recursive: true });
    fs.writeFileSync(path.join(dependency, "package.json"), '{"name":"legacy","main":"index.cjs"}');
    const implementation = path.join(dependency, "index.cjs");
    fs.writeFileSync(implementation, "exports.SharedModel = class SharedModel {};");
    const main = path.join(discovered, "main.cjs");
    fs.writeFileSync(main, 'module.exports = { SharedModel: require("legacy").SharedModel };');
    const first = require(main);
    ModuleLoader.registerPackage(discovered);

    assert.equal(require(main), first);
    assert.equal(require(implementation).SharedModel, first.SharedModel);
    ModuleLoader.invalidatePackage(discovered);
    const second = require(main);
    assert.notEqual(second, first);
    assert.equal(second.SharedModel, first.SharedModel);
  });

  it("unifies managed require and import after a native ESM preload", async () => {
    const discovered = fs.realpathSync(globalThis.createTempDirectory("early-esm-package"));
    discoveredDirectories.push(discovered);
    const main = path.join(discovered, "main.mjs");
    fs.writeFileSync(main, "export default { value: 42 };");
    const first = requireModule(main);
    ModuleLoader.registerPackage(discovered);
    const managed = requireModule(main);

    assert.notEqual(managed, first);
    assert.equal((await import(pathToFileURL(main).href)).default, managed);
    assert.equal(managed.value, 42);
  });

  it("unifies managed native ESM even when its explicit CommonJS interop returns a plain object", async () => {
    const discovered = fs.realpathSync(
      globalThis.createTempDirectory("early-esm-commonjs-interop"),
    );
    discoveredDirectories.push(discovered);
    const main = path.join(discovered, "main.mjs");
    fs.writeFileSync(
      main,
      'const api = { value: 42 }; export { api as "module.exports" }; export default api;',
    );
    const first = require(main);
    ModuleLoader.registerPackage(discovered);
    const managed = require(main);
    const native = await import(pathToFileURL(main).href);

    assert.notEqual(managed, first);
    assert.equal(native.default, managed);
    assert.equal(native["module.exports"], managed);
  });

  it("preserves named exports when native ESM later imports an adopted CommonJS generation", async () => {
    const discovered = fs.realpathSync(globalThis.createTempDirectory("early-commonjs-namespace"));
    discoveredDirectories.push(discovered);
    const helper = path.join(discovered, "helper.cjs");
    const main = path.join(discovered, "main.mjs");
    fs.writeFileSync(helper, "exports.foo = 1;");
    const adopted = require(helper);
    fs.writeFileSync(
      main,
      'export default { prior: import.meta.require("./helper.cjs"), load: () => import("./helper.cjs") };',
    );
    ModuleLoader.registerPackage(discovered);
    const first = requireModule(main);
    assert.equal(first.prior, adopted);
    fs.writeFileSync(helper, "exports.bar = 2;");
    ModuleLoader.invalidatePackage(discovered);
    const namespace = await first.load();

    assert.equal(namespace.foo, 1);
    assert.equal(namespace.bar, undefined);
    assert.equal(namespace.default, adopted);
  });

  it("exposes the same Lumine API through native default and named imports", () => {
    const main = write(
      "main.js",
      'import api, { Point, Disposable, TextEditor } from "lumine"; export default { api, Point, Disposable, TextEditor };',
    );
    const loaded = requireModule(main);
    const api = require("lumine");

    assert.equal(loaded.api, api);
    assert.equal(loaded.Point, api.Point);
    assert.equal(loaded.Disposable, api.Disposable);
    assert.equal(loaded.TextEditor, api.TextEditor);
  });

  it("compiles a native TypeScript and TSX dependency graph without rewriting its imports", () => {
    write(
      "view.tsx",
      '/** @jsx createElement */\nimport type { Unused } from "./absent.ts";\nconst createElement = (...args: unknown[]) => args;\nexport default <div title="native" />;',
    );
    const main = write(
      "main.ts",
      'import view from "./view.tsx"; export const value: number = 42; export default view;',
    );
    const loaded = require(main);

    assert.equal(loaded.value, 42);
    assert.deepEqual(loaded.default, ["div", { title: "native" }]);
  });

  it("keeps import and require export conditions distinct and awaits native top-level await", async () => {
    write(
      "node_modules/conditional/package.json",
      JSON.stringify({
        name: "conditional",
        type: "module",
        exports: { import: "./import.js", require: "./require.cjs" },
      }),
    );
    write(
      "node_modules/conditional/import.js",
      'await Promise.resolve(); export const mode = "import"; export class SharedModel {};',
    );
    write("node_modules/conditional/require.cjs", 'module.exports = { mode: "require" };');
    const main = write(
      "main.cjs",
      'module.exports = { synchronous: require("conditional"), load: () => import("conditional") };',
    );
    const loaded = require(main);

    assert.equal(loaded.synchronous.mode, "require");
    assert.equal((await loaded.load()).mode, "import");
    const imported = await loaded.load();
    for (let reload = 0; reload < 3; reload++) {
      ModuleLoader.invalidatePackage(directory);
      const current = require(main);
      assert.notEqual(current, loaded);
      assert.equal(current.synchronous, loaded.synchronous);
      const currentImport = await current.load();
      assert.equal(currentImport.mode, "import");
      assert.equal(currentImport.SharedModel, imported.SharedModel);
    }
  });

  it("refreshes package state without cloning its installed ESM and CommonJS constructors", () => {
    write(
      "node_modules/esm-shared/package.json",
      '{"name":"esm-shared","type":"module","exports":"./index.js"}',
    );
    write("node_modules/esm-shared/index.js", "export class SharedModel {};");
    write(
      "node_modules/cjs-shared/package.json",
      '{"name":"cjs-shared","type":"commonjs","main":"index.cjs"}',
    );
    write("node_modules/cjs-shared/index.cjs", "exports.SharedModel = class SharedModel {};");
    const main = write(
      "main.js",
      'import { SharedModel } from "esm-shared"; import legacy from "cjs-shared"; export default { state: {}, SharedModel, LegacyModel: legacy.SharedModel };',
    );
    const commonMain = write(
      "main.cjs",
      'module.exports = { state: {}, SharedModel: require("esm-shared").SharedModel, LegacyModel: require("cjs-shared").SharedModel };',
    );
    const first = requireModule(main);
    let previous = first;
    for (let reload = 0; reload < 6; reload++) {
      ModuleLoader.invalidatePackage(directory);
      const current = requireModule(main);
      const common = require(commonMain);

      assert.notEqual(current, previous);
      assert.notEqual(current.state, previous.state);
      assert.notEqual(common.state, current.state);
      assert.equal(current.SharedModel, first.SharedModel);
      assert.equal(current.LegacyModel, first.LegacyModel);
      assert.equal(common.SharedModel, first.SharedModel);
      assert.equal(common.LegacyModel, first.LegacyModel);
      assert.equal(new current.SharedModel() instanceof first.SharedModel, true);
      assert.equal(new current.LegacyModel() instanceof first.LegacyModel, true);
      previous = current;
    }
  });

  it("refreshes an installed ESM dependency after its source changes at the same manifest version", async () => {
    const manifest = write(
      "node_modules/esm-updated/package.json",
      '{"name":"esm-updated","version":"1.0.0","type":"module","exports":"./index.js"}',
    );
    const implementation = write(
      "node_modules/esm-updated/index.js",
      "export class SharedModel { static version = 1; }",
    );
    const originalTime = fs.statSync(implementation).mtimeMs;
    const originalManifest = fs.readFileSync(manifest, "utf8");
    const main = write(
      "main.js",
      'import { SharedModel } from "esm-updated"; export default { SharedModel, load: () => import("esm-updated") };',
    );
    const first = requireModule(main);
    write("node_modules/esm-updated/index.js", "export class SharedModel { static version = 2; }");
    fs.utimesSync(implementation, new Date(), new Date(originalTime + 2000));
    ModuleLoader.invalidatePackage(directory);
    const second = requireModule(main);

    assert.equal(fs.readFileSync(manifest, "utf8"), originalManifest);
    assert.notEqual(second.SharedModel, first.SharedModel);
    assert.equal(second.SharedModel.version, 2);
    assert.equal(first.SharedModel.version, 1);
    assert.equal((await first.load()).SharedModel, first.SharedModel);
    assert.equal((await second.load()).SharedModel, second.SharedModel);
  });

  it("refreshes an installed CommonJS dependency after a same-size source edit", () => {
    write(
      "node_modules/cjs-updated/package.json",
      '{"name":"cjs-updated","version":"1.0.0","type":"commonjs","main":"index.cjs"}',
    );
    const implementation = write(
      "node_modules/cjs-updated/index.cjs",
      "exports.SharedModel = class SharedModel { static version = 1; };",
    );
    const before = fs.statSync(implementation);
    const main = write("main.cjs", 'module.exports = { load: () => require("cjs-updated") };');
    const first = require(main);
    const original = first.load();
    write(
      "node_modules/cjs-updated/index.cjs",
      "exports.SharedModel = class SharedModel { static version = 2; };",
    );
    fs.utimesSync(implementation, new Date(), new Date(before.mtimeMs + 2000));
    ModuleLoader.invalidatePackage(directory);
    const second = require(main);
    const updated = second.load();

    assert.equal(fs.statSync(implementation).size, before.size);
    assert.notEqual(updated.SharedModel, original.SharedModel);
    assert.equal(updated.SharedModel.version, 2);
    assert.equal(first.load(), original);
    assert.equal(original.SharedModel.version, 1);
  });

  it("refreshes an installed dependency when only its manifest payload changes", () => {
    const manifest = write(
      "node_modules/manifest-updated/package.json",
      '{"name":"manifest-updated","version":"1.0.0","type":"module","exports":"./index.js"}',
    );
    const implementation = write(
      "node_modules/manifest-updated/index.js",
      "export class SharedModel {}; export const state = {};",
    );
    const originalTime = fs.statSync(implementation).mtimeMs;
    const main = write(
      "main.js",
      'import { SharedModel, state } from "manifest-updated"; export default { SharedModel, state };',
    );
    const first = requireModule(main);
    fs.writeFileSync(
      manifest,
      '{"name":"manifest-updated","version":"1.0.1","type":"module","exports":"./index.js"}',
    );
    const manifestTime = fs.statSync(manifest).mtimeMs;
    fs.utimesSync(manifest, new Date(), new Date(manifestTime + 2000));
    ModuleLoader.invalidatePackage(directory);
    const second = requireModule(main);

    assert.equal(fs.statSync(implementation).mtimeMs, originalTime);
    assert.notEqual(second.SharedModel, first.SharedModel);
    assert.notEqual(second.state, first.state);
  });

  it("preserves old installed CommonJS objects for their first late native imports after successive updates", async () => {
    write(
      "node_modules/cjs-late-import/package.json",
      '{"name":"cjs-late-import","version":"1.0.0","type":"commonjs","main":"index.cjs"}',
    );
    const implementation = write(
      "node_modules/cjs-late-import/index.cjs",
      "exports.SharedModel = class SharedModel { static version = 1; }; exports.state = {};",
    );
    const main = write(
      "main.cjs",
      'module.exports = { library: require("cjs-late-import"), load: () => import("cjs-late-import"), loadSync: () => require("cjs-late-import") };',
    );
    const first = require(main);
    first.library.state.updatedAtRuntime = true;
    write(
      "node_modules/cjs-late-import/index.cjs",
      "exports.SharedModel = class SharedModel { static version = 2; }; exports.state = {};",
    );
    const before = fs.statSync(implementation);
    fs.utimesSync(implementation, new Date(), new Date(before.mtimeMs + 2000));
    ModuleLoader.invalidatePackage(directory);
    const second = require(main);

    assert.equal(second.library.SharedModel.version, 2);
    write(
      "node_modules/cjs-late-import/index.cjs",
      "exports.SharedModel = class SharedModel { static version = 3; }; exports.state = {};",
    );
    ModuleLoader.invalidatePackage(directory);
    const third = require(main);
    assert.equal(third.library.SharedModel.version, 3);
    assert.equal(first.loadSync(), first.library);
    assert.equal(second.loadSync(), second.library);
    assert.equal(third.loadSync(), third.library);
    const oldImport = await first.load();
    assert.equal(oldImport.default, first.library);
    assert.equal(oldImport.SharedModel, first.library.SharedModel);
    assert.equal(oldImport.default.state.updatedAtRuntime, true);
    assert.equal((await second.load()).default, second.library);
    assert.equal((await third.load()).default, third.library);
    assert.equal(require(implementation), third.library);
    assert.equal(require.cache[implementation].exports, third.library);
  });

  it("retains an unchanged nested library's CommonJS cache when its parent library changes", async () => {
    const parentManifest = write(
      "node_modules/parent-library/package.json",
      '{"name":"parent-library","version":"1.0.0","type":"commonjs","main":"index.cjs"}',
    );
    write(
      "node_modules/parent-library/index.cjs",
      'module.exports = { child: require("child-library") };',
    );
    write(
      "node_modules/parent-library/node_modules/child-library/package.json",
      '{"name":"child-library","version":"1.0.0","type":"commonjs","main":"index.cjs"}',
    );
    const childPath = write(
      "node_modules/parent-library/node_modules/child-library/index.cjs",
      "exports.SharedModel = class SharedModel {}; exports.state = {};",
    );
    const main = write("main.cjs", 'module.exports = require("parent-library");');
    const first = require(main);
    const childModule = require.cache[childPath];
    fs.writeFileSync(
      parentManifest,
      '{"name":"parent-library","version":"1.0.1","type":"commonjs","main":"index.cjs"}',
    );
    ModuleLoader.invalidatePackage(directory);
    const second = require(main);

    assert.notEqual(second, first);
    assert.equal(second.child, first.child);
    assert.equal(second.child.SharedModel, first.child.SharedModel);
    assert.equal(require.cache[childPath], childModule);
    const imported = await import(pathToFileURL(childPath).href);
    assert.equal(imported.default, first.child);
    assert.equal(imported.SharedModel, first.child.SharedModel);
  });

  it("requires native ESM relative extensions instead of applying CommonJS inference", () => {
    write("helper.js", "export default 42;");
    const main = write("main.js", 'import value from "./helper"; export default value;');

    assert.throws(
      () => require(main),
      (error) => error.code === "ERR_MODULE_NOT_FOUND",
    );
  });

  it("reports top-level await to synchronous consumers while allowing native async imports", async () => {
    const main = write("main.js", "await Promise.resolve(); export const value = 42;");

    assert.throws(
      () => require(main),
      (error) => error.code === "ERR_REQUIRE_ASYNC_MODULE",
    );
    assert.equal((await import(pathToFileURL(main).href)).value, 42);
  });

  it("loads a new complete ESM and CommonJS graph after invalidation", () => {
    const common = write("common.cjs", "module.exports = { version: 1 };");
    const dependency = write("dependency.js", "export const state = { version: 1 };");
    const main = write(
      "main.js",
      'import common from "./common.cjs"; import { state } from "./dependency.js"; export default { common, state };',
    );
    const first = requireModule(main);
    fs.writeFileSync(common, "module.exports = { version: 2 };");
    fs.writeFileSync(dependency, "export const state = { version: 2 };");
    ModuleLoader.invalidatePackage(directory);
    const second = requireModule(main);

    assert.notEqual(second, first);
    assert.notEqual(second.common, first.common);
    assert.notEqual(second.state, first.state);
    assert.equal(second.common.version, 2);
    assert.equal(second.state.version, 2);
    assert.equal(first.common.version, 1);
    assert.equal(first.state.version, 1);
  });

  it("keeps late dynamic imports in the generation of the calling module", async () => {
    write("dependency.js", "export const version = 1;");
    const main = write("main.js", 'export default { load: () => import("./dependency.js") };');
    const first = requireModule(main);
    assert.equal((await first.load()).version, 1);
    Package.prototype.clearRequireCache.call({ path: directory });
    write("dependency.js", "export const version = 2;");
    const second = requireModule(main);

    assert.equal((await second.load()).version, 2);
    assert.equal((await first.load()).version, 1);
  });

  it("reloads native JSON modules with the JavaScript graph that imports them", () => {
    write("settings.json", '{"version":1}');
    const main = write(
      "main.js",
      'import settings from "./settings.json" with { type: "json" }; export default settings;',
    );
    const first = requireModule(main);
    write("settings.json", '{"version":2}');
    ModuleLoader.invalidatePackage(directory);
    const second = requireModule(main);

    assert.notEqual(second, first);
    assert.equal(second.version, 2);
    assert.equal(first.version, 1);
  });

  it("shares a retired JSON object's runtime changes with the first later native import", async () => {
    write("settings.json", '{"version":1}');
    const main = write(
      "main.js",
      'export default { prior: import.meta.require("./settings.json"), load: () => import("./settings.json", { with: { type: "json" } }) };',
    );
    const first = requireModule(main);
    first.prior.runtimeValue = 7;
    write("settings.json", '{"version":2}');
    ModuleLoader.invalidatePackage(directory);
    const namespace = await first.load();

    assert.equal(namespace.default, first.prior);
    assert.equal(namespace.default.version, 1);
    assert.equal(namespace.default.runtimeValue, 7);
  });

  it("keeps deferred CommonJS dependencies in the generation of the calling module", () => {
    write("dependency.cjs", "module.exports = { version: 1 };");
    const main = write("main.cjs", 'module.exports = { load: () => require("./dependency.cjs") };');
    const first = require(main);
    assert.equal(first.load().version, 1);
    Package.prototype.clearRequireCache.call({ path: directory });
    write("dependency.cjs", "module.exports = { version: 2 };");
    const second = require(main);

    assert.equal(second.load().version, 2);
    assert.equal(first.load().version, 1);
  });

  it("resolves renamed views for each generation without redirecting earlier callbacks", () => {
    write("package.json", '{"name":"changing-views","type":"commonjs"}');
    const main = write(
      "main.js",
      'exports.load = () => require("./view"); exports.resolve = () => require.resolve("./view");',
    );
    const native = write(
      "native.mjs",
      'export default { load: () => import.meta.require("./view"), resolve: () => import.meta.require.resolve("./view") };',
    );
    const { createRequire } = require("node:module");
    const external = createRequire(main);
    const generations = [];
    for (const extension of ["jsx", "js", "jsx"]) {
      if (generations.length) {
        ModuleLoader.invalidatePackage(directory);
        fs.unlinkSync(generations.at(-1).filename);
      }
      const filename = write(
        `view.${extension}`,
        `module.exports = { id: ${generations.length} };`,
      );
      const caller = require(main);
      const bound = requireModule(native);
      assert.equal(caller.resolve(), filename);
      const value = caller.load();
      assert.equal(value.id, generations.length);
      const runtime = Symbol(extension);
      value.runtime = runtime;
      for (const current of [external, createRequire(main)]) {
        assert.equal(current.resolve("./view"), filename);
        assert.equal(current("./view"), value);
      }
      generations.push({ caller, bound, filename, value, runtime });
      for (const previous of generations) {
        for (const consumer of [previous.caller, previous.bound]) {
          assert.equal(consumer.resolve(), previous.filename);
          const retained = consumer.load();
          assert.equal(retained, previous.value);
          assert.equal(retained.runtime, previous.runtime);
        }
      }
    }
  });

  it("evicts resolve-only paths without dropping another package's identical request", () => {
    const { createRequire, _pathCache } = require("node:module");
    const other = fs.realpathSync(globalThis.createTempDirectory("separate-views"));
    discoveredDirectories.push(other);
    ModuleLoader.registerPackage(other);
    const adjacent = createRequire(path.join(other, "main.cjs"));
    const sibling = path.join(other, "view.js");
    fs.writeFileSync(sibling, "module.exports = {};");
    const value = adjacent("./view");
    const request = Object.keys(_pathCache).find(
      (key) => key.startsWith("./view\0") && _pathCache[key] === sibling,
    );
    assert.ok(request);

    const lookup = createRequire(path.join(directory, "main.cjs"));
    const first = write("view.jsx", "module.exports = 1;");
    assert.equal(lookup.resolve("./view"), first);
    ModuleLoader.invalidatePackage(directory);
    fs.unlinkSync(first);
    const second = write("view.js", "export default 2;");
    assert.equal(lookup.resolve("./view"), second);
    assert.equal(_pathCache[request], sibling);
    assert.equal(adjacent("./view"), value);
  });

  it("lets a registered spec reacquire the package while runtime closures keep their original generation", () => {
    write("state.cjs", "module.exports = { version: 1 };");
    write("main.cjs", 'module.exports = { load: () => require("./state.cjs") };');
    const specification = write(
      "spec/control.cjs",
      'module.exports = { first: require("../main.cjs"), load: () => require("../main.cjs") };',
    );
    ModuleLoader.registerTestModule(specification);
    const control = require(specification);
    const first = control.first;
    assert.equal(first.load().version, 1);
    ModuleLoader.invalidatePackage(directory);
    write("state.cjs", "module.exports = { version: 2 };");
    const second = control.load();

    assert.notEqual(second, first);
    assert.equal(second.load().version, 2);
    assert.equal(first.load().version, 1);
    assert.equal(control.first, first);
    assert.equal(require(specification), control);
  });

  it("keeps import.meta.require in the generation of the native ESM caller", () => {
    const dependency = write("dependency.cjs", "module.exports = { version: 1 };");
    const main = write(
      "main.js",
      'export default { load: () => import.meta.require("./dependency.cjs"), resolve: () => import.meta.require.resolve("./dependency.cjs") };',
    );
    const first = requireModule(main);
    assert.equal(first.load().version, 1);
    assert.equal(first.resolve(), dependency);
    ModuleLoader.invalidatePackage(directory);
    write("dependency.cjs", "module.exports = { version: 2 };");
    const second = requireModule(main);

    assert.equal(second.load().version, 2);
    assert.equal(first.load().version, 1);
    assert.equal(second.resolve(), dependency);
  });

  it("keeps canonical native imports old while public createRequire selects the current epoch", async () => {
    const dependency = write(
      "dependency.cjs",
      "exports.Model = class First {}; exports.version = 1;",
    );
    const main = write(
      "canonical.mjs",
      'export default { bound: () => import.meta.require("./dependency.cjs"), load: () => import("./dependency.cjs") };',
    );
    const publicRequire = require("node:module").createRequire(pathToFileURL(main));
    const first = requireModule(main);
    const original = first.bound();
    assert.equal(publicRequire("./dependency.cjs"), original);
    original.runtimeValue = 7;
    for (const version of [2, 3]) {
      write("dependency.cjs", `exports.Model = class Current {}; exports.version = ${version};`);
      ModuleLoader.invalidatePackage(directory);
      const current = requireModule(main).bound();
      const newlyCreated = require("node:module").createRequire(pathToFileURL(main));
      assert.equal(current.version, version);
      assert.notEqual(current.Model, original.Model);
      assert.equal(publicRequire("./dependency.cjs"), current);
      assert.equal(newlyCreated("./dependency.cjs"), current);
      assert.equal(first.bound(), original);
      const namespace = await first.load();
      assert.equal(namespace.default, original);
      assert.equal(namespace.Model, original.Model);
      assert.equal(namespace.default.runtimeValue, 7);
      assert.equal(first.bound(), original);
      assert.equal(newlyCreated.resolve("./dependency.cjs"), dependency);
    }
  });

  it("discovers preloaded native ESM through an alias of a package inside node_modules", async () => {
    const installation = fs.realpathSync(
      globalThis.createTempDirectory("native-installed-package"),
    );
    const physical = path.join(installation, "node_modules", "linked-package");
    fs.mkdirSync(physical, { recursive: true });
    fs.writeFileSync(path.join(physical, "package.json"), '{"type":"module"}');
    const main = path.join(physical, "main.mjs");
    fs.writeFileSync(
      main,
      "export default { Model: class Model {}, hasBoundRequire: typeof import.meta.require === 'function' };",
    );
    const first = (await import(pathToFileURL(main).href)).default;
    assert.equal(first.hasBoundRequire, false);
    const alias = path.join(globalThis.createTempDirectory("native-installed-alias"), "package");
    fs.symlinkSync(physical, alias, process.platform === "win32" ? "junction" : "dir");
    discoveredDirectories.push(alias);
    ModuleLoader.registerPackage(alias);
    const managed = requireModule(path.join(alias, "main.mjs"));
    assert.notEqual(managed, first);
    assert.notEqual(managed.Model, first.Model);
    assert.equal(managed.hasBoundRequire, true);
    assert.equal(requireModule(main), managed);
    assert.equal((await import(pathToFileURL(main).href)).default, managed);
  });

  it("retains canonical CommonJS callbacks and late native namespaces across successive epochs", async () => {
    write("package.json", '{"name":"canonical-cjs"}');
    write("helper.cjs", "exports.Model = class First {}; exports.foo = 1;");
    const main = write(
      "main.cjs",
      'const prior = require("./helper.cjs"); module.exports = { prior, read: () => require("./helper.cjs"), load: () => import("./helper.cjs") };',
    );
    const first = require(main);
    assert.equal(runtimePathFor(first), main);
    first.prior.runtimeValue = 7;
    let firstNamespace;
    for (const version of [2, 3]) {
      write("helper.cjs", `exports.Model = class Current {}; exports.bar = ${version};`);
      ModuleLoader.invalidatePackage(directory);
      const current = require(main);
      const namespace = await first.load();
      firstNamespace ??= namespace;
      assert.equal(namespace === firstNamespace, true, "same old namespace");
      assert.equal(namespace.default, first.prior);
      assert.equal(namespace.Model, first.prior.Model);
      assert.equal(namespace.foo, 1);
      assert.equal(namespace.bar, undefined);
      assert.equal(namespace.default.runtimeValue, 7);
      assert.equal(first.read() === first.prior, true, "old require callback");
      assert.equal(current.read() === current.prior, true, "current require callback");
      assert.equal((await current.load()).default, current.prior);
      assert.notEqual(current.prior.Model, first.prior.Model);
    }
  });

  it("normalizes a cached ambiguous dependency before a native static import", async () => {
    write("package.json", '{"name":"cached-format"}');
    write(
      "node_modules/legacy/package.json",
      '{"name":"legacy","version":"1.0.0","main":"index.js"}',
    );
    const legacy = write(
      "node_modules/legacy/index.js",
      "exports.Model = class Shared {}; exports.foo = 1; exports.target = new.target;",
    );
    const original = require(legacy);
    const main = write(
      "importer.mjs",
      'import legacy, { Model } from "legacy"; export default { legacy, Model };',
    );
    const imported = requireModule(main);
    assert.equal(imported.legacy, original);
    assert.equal(imported.Model, original.Model);
    assert.equal(imported.legacy.target, undefined);
    assert.equal((await import(pathToFileURL(main).href)).default, imported);
    await assert.rejects(import(pathToFileURL(legacy).href, { with: { type: "json" } }), {
      code: "ERR_IMPORT_ATTRIBUTE_TYPE_INCOMPATIBLE",
    });
  });

  it("loads a static graph without synchronous writes for each file and checks the original diagnostics", async (t) => {
    const CompileCache = require("../../../src/platform/loader/compile-cache");
    const previous = CompileCache.getCacheDirectory();
    const cache = globalThis.createTempDirectory("module-cache");
    t.after(() => CompileCache.setCacheDirectory(previous));
    CompileCache.setCacheDirectory(cache);
    write("package.json", '{"name":"static-entry"}');
    const marker = require("node:crypto").randomUUID();
    write("value.mjs", 'export const original = "' + marker + '";');
    const code =
      '\uFEFF\n import { original } from "./value.mjs";\n' +
      "export default { original, path: import.meta.filename, read: typeof import.meta.require };";
    const main = write("main.js", code);
    const broken = write(
      "broken.js",
      'import path from "node:path";\nexport const message = path.sep;\nexport const failed = ;',
    );
    const comment = write(
      "commented.js",
      '// import is not a declaration\n/* quote */ "use strict";\nimport "./broken.js";',
    );
    const invalid = write("invalid.mjs", "export const ok = true;\nexport const problem = ;");
    const saved = t.mock.method(fs, "writeFileSync");
    const load = () => {
      saved.mock.resetCalls();
      const entry = requireModule(main);
      const writes = saved.mock.calls.filter(({ arguments: [target] }) =>
        String(target).startsWith(cache),
      );
      assert.equal(writes.length, 0);
      assert.equal(entry.path, main);
      assert.equal(entry.read, "function");
      return entry;
    };
    const first = load();
    assert.equal(first.original, marker);
    assert.ok(
      (await import(pathToFileURL(main).href)).default === first,
      "native import reuses the loaded export",
    );
    assert.ok(
      ModuleLoader.getSourceMap(main).map.sourcesContent.join("\n").includes("import { original }"),
    );
    assert.throws(
      () => require(broken),
      (error) => error.name === "SyntaxError" && error.loc?.line === 3 && error.loc?.column === 22,
    );
    assert.throws(
      () => require(comment),
      (error) =>
        error.code === "BABEL_PARSER_SYNTAX_ERROR" &&
        error.loc?.line === 3 &&
        error.loc?.column === 22,
    );
    await assert.rejects(
      import(pathToFileURL(invalid).href),
      (error) => error.code === "BABEL_PARSER_SYNTAX_ERROR" && error.loc?.line === 2,
    );
    write("value.mjs", 'export const original = "updated";');
    ModuleLoader.invalidatePackage(directory);
    const second = load();
    assert.equal(first.original, marker);
    assert.equal(second.original, "updated");
  });

  it("loads untyped CommonJS without an analysis file and preserves its identity and diagnostics", async () => {
    write("package.json", '{"name":"native-commonjs"}');
    const marker = require("node:crypto").randomUUID();
    const main = write("main.js", `exports.marker = "${marker}"; exports.Model = class Model {};`);
    const before = lumine.runtime.getModuleCacheStats();
    const original = require(main);
    const after = lumine.runtime.getModuleCacheStats();
    assert.equal(after.analysisMisses, before.analysisMisses);
    assert.equal(after.analysisHits, before.analysisHits);
    assert.equal(original.marker, marker);

    original.runtimeValue = 7;
    write("main.js", "exports.replacement = true;");
    const namespace = await import(pathToFileURL(main).href);
    assert.equal(namespace.default, original);
    assert.equal(namespace.Model, original.Model);
    assert.equal(namespace.default.runtimeValue, 7);
    assert.ok(ModuleLoader.getSourceMap(main).map.sourcesContent.join("\n").includes(marker));
  });

  it("respects nested explicit and untyped JavaScript scopes without probing parent manifests again", (t) => {
    write("lib/package.json", '{"name":"plain"}');
    write("lib/esm/package.json", '{"type":"module"}');
    write("lib/cjs/package.json", '{"type":"commonjs"}');
    const main = write("lib/nested/main.js", "module.exports = 42;");
    const esm = write("lib/esm/plain.js", "void 0;");
    const cjs = write("lib/cjs/plain.js", "module.exports = 17;");
    const read = t.mock.method(fs, "readFileSync");
    assert.equal(require(main), 42);
    assert.ok(require("node:util").types.isModuleNamespaceObject(require(esm)));
    assert.equal(require(cjs), 17);
    const probe = path.join(directory, "lib", "nested", "package.json");
    assert.equal(
      read.mock.calls.some((call) => call.arguments[0] === probe),
      false,
    );
  });

  it("keeps ordinary mentions of using on the CommonJS fast path across a package update", () => {
    write("package.json", '{"name":"using-in-tips"}');
    const main = write(
      "main.js",
      '// using resource = acquire()\nmodule.exports = () => { using resource = null; return "using a formatter"; };',
    );
    const before = lumine.runtime.getModuleCacheStats();
    const first = require(main);
    const after = lumine.runtime.getModuleCacheStats();
    assert.equal(after.analysisMisses, before.analysisMisses);
    assert.equal(after.analysisHits, before.analysisHits);
    assert.equal(first(), "using a formatter");

    ModuleLoader.invalidatePackage(directory);
    const updated = require(main);
    assert.notEqual(updated, first);
    assert.equal(updated(), first());
  });

  it("falls back to full analysis for wrapper-only returns and module-only declarations", async () => {
    write("package.json", '{"name":"using-scopes"}');
    const early = write("early.js", "// using\nmodule.exports = 42; return;");
    const shadow = write("shadow.js", "const module = 1; // using");
    const asyncResource = write("async.js", "await using resource = null;");
    for (let generation = 0; generation < 2; generation++) {
      if (generation) ModuleLoader.invalidatePackage(directory);
      assert.equal(require(early), 42);
      assert.ok(require("node:util").types.isModuleNamespaceObject(require(shadow)));
      const imported = await import(pathToFileURL(asyncResource).href);
      assert.ok(require("node:util").types.isModuleNamespaceObject(imported));
    }
  });

  it("selects the same format for top-level using on either side of an update", () => {
    write("package.json", '{"name":"ambiguous-using"}');
    const main = write("using.js", "using resource = null;");
    const first = require(main);
    ModuleLoader.invalidatePackage(directory);
    assert.ok(require("node:util").types.isModuleNamespaceObject(first));
    assert.ok(require("node:util").types.isModuleNamespaceObject(require(main)));
  });

  it("binds import.meta.require even when a comment separates the tokens", () => {
    write("package.json", '{"name":"commented-meta"}');
    write("helper.cjs", "module.exports = { version: 1 };");
    const main = write("main.js", 'export default () => import/**/.meta.require("./helper.cjs");');
    const first = requireModule(main);
    const original = first();
    assert.equal(original.version, 1);
    write("helper.cjs", "module.exports = { version: 2 };");
    ModuleLoader.invalidatePackage(directory);
    assert.equal(requireModule(main)().version, 2);
    assert.equal(first(), original);
  });

  it("detects ambiguous native ESM and wrapper-shadowing JavaScript in the initial epoch", () => {
    write("package.json", '{"name":"native-format"}');
    const native = write("native.js", "export const value = 42;");
    const shadow = write("shadow.js", "const require = 42; export { require as value };");
    assert.equal(require(native).value, 42);
    assert.equal(require(shadow).value, 42);
  });

  it("keeps the cached untyped CommonJS format after its dependency becomes a module", async () => {
    write("package.json", '{"name":"old-untyped"}');
    write(
      "node_modules/legacy/package.json",
      '{"name":"legacy","version":"1.0.0","main":"index.js"}',
    );
    const legacy = write(
      "node_modules/legacy/index.js",
      "exports.Model = class First {}; exports.version = 1;",
    );
    const main = write(
      "main.mjs",
      'export default { prior: import.meta.require("legacy"), load: () => import("legacy") };',
    );
    const first = requireModule(main);
    first.prior.runtimeValue = 7;
    write(
      "node_modules/legacy/package.json",
      '{"name":"legacy","version":"2.0.0","type":"module","main":"index.js"}',
    );
    write(
      "node_modules/legacy/index.js",
      "export class Model {}; export const version = 2; export default { Model, version };",
    );
    ModuleLoader.invalidatePackage(directory);
    const current = requireModule(main);
    assert.equal(current.prior.version, 2);
    const legacyURL = pathToFileURL(legacy).href;
    // Native resolution can observe the updated manifest while the canonical
    // URL still names the old epoch. Supply that current hint deterministically
    // instead of relying on Node's platform-dependent package.json cache.
    // eslint-disable-next-line n/no-unsupported-features/node-builtins -- Supported by Lumine's Node 24 runtime, as in the loader under test.
    const hook = require("node:module").registerHooks({
      load(url, context, nextLoad) {
        return nextLoad(url, url === legacyURL ? { ...context, format: "module" } : context);
      },
    });
    try {
      const oldNamespace = await first.load();
      assert.equal(oldNamespace.default, first.prior);
      assert.equal(oldNamespace.Model, first.prior.Model);
      assert.equal(oldNamespace.version, 1);
      assert.equal(oldNamespace.default.runtimeValue, 7);
      const currentNamespace = await current.load();
      assert.equal(currentNamespace.default, current.prior.default);
      assert.equal(currentNamespace.default.version, 2);
      assert.equal(currentNamespace.Model, current.prior.Model);
    } finally {
      hook.deregister();
    }
  });

  it("keeps original CommonJS named exports when an old ESM caller imports their namespace later", async () => {
    write("helper.cjs", "exports.foo = 1;");
    const main = write(
      "main.js",
      'export default { prior: import.meta.require("./helper.cjs"), load: () => import("./helper.cjs") };',
    );
    const first = requireModule(main);
    write("helper.cjs", "exports.bar = 2;");
    ModuleLoader.invalidatePackage(directory);
    const second = requireModule(main);
    const oldNamespace = await first.load();
    const newNamespace = await second.load();

    assert.equal(oldNamespace.foo, 1);
    assert.equal(oldNamespace.bar, undefined);
    assert.equal(oldNamespace.default, first.prior);
    assert.equal(newNamespace.bar, 2);
    assert.equal(newNamespace.foo, undefined);
    assert.equal(newNamespace.default, second.prior);
  });

  it("preserves CommonJS directives with comments and leaves quoted expressions unchanged", () => {
    for (const [filename, start, strict] of [
      ["strict.cjs", '"use strict"\n', true],
      ["block-comment.cjs", '"use strict" /* keep the directive */\n', true],
      ["line-comment.cjs", '"use strict" // keep the directive\n', true],
      ["expression.cjs", '"use strict"\n+1;\n', false],
    ]) {
      const main = write(
        filename,
        start + "module.exports = { strict: (function () { return this; })() === undefined };",
      );

      assert.equal(require(main).strict, strict, filename);
    }
  });

  it("reads an updated package type when CommonJS changes to native ESM", () => {
    write("package.json", '{"type":"commonjs"}');
    const main = write("main.js", "module.exports = { version: 1 };");
    const first = requireModule(main);
    write("package.json", '{"type":"module"}');
    write("main.js", "export default { version: 2 };");
    ModuleLoader.invalidatePackage(directory);

    assert.equal(requireModule(main).version, 2);
    assert.equal(first.version, 1);
  });

  it("reads an updated package type when native ESM changes to CommonJS", () => {
    const main = write("main.js", "export default { version: 1 };");
    const first = requireModule(main);
    write("package.json", '{"type":"commonjs"}');
    write("main.js", "module.exports = { version: 2 };");
    ModuleLoader.invalidatePackage(directory);

    assert.equal(requireModule(main).version, 2);
    assert.equal(first.version, 1);
  });

  it("preserves original public paths for ESM, CommonJS and asset resolution", () => {
    write("asset.txt", "native asset");
    const common = write(
      "common.cjs",
      'module.exports = { filename: __filename, dirname: __dirname, moduleFilename: module.filename, resolved: require.resolve("./sibling.cjs") };',
    );
    const sibling = write("sibling.cjs", "module.exports = {};");
    const main = write(
      "main.js",
      'import fs from "node:fs"; import common from "./common.cjs"; export default { common, meta: { url: import.meta.url, filename: import.meta.filename, dirname: import.meta.dirname }, resolved: import.meta.resolve("./sibling.cjs"), asset: fs.readFileSync(new URL("./asset.txt", import.meta.url), "utf8") };',
    );
    const loaded = requireModule(main);

    assert.equal(loaded.common.filename, common);
    assert.equal(loaded.common.moduleFilename, common);
    assert.equal(loaded.common.dirname, directory);
    assert.equal(loaded.common.resolved, sibling);
    assert.equal(loaded.meta.url, pathToFileURL(main).href);
    assert.equal(loaded.meta.filename, main);
    assert.equal(loaded.meta.dirname, directory);
    assert.equal(loaded.resolved, pathToFileURL(sibling).href);
    assert.equal(loaded.asset, "native asset");
  });

  it("exposes real require.resolve paths and active source cache entries to outside callers", () => {
    const main = write("main.cjs", "module.exports = { version: 1 };");
    const descriptor = write("descriptor.json", '{"name":"native descriptor"}');
    const resolvedMain = require.resolve(main);
    const resolvedDescriptor = require.resolve(descriptor);

    assert.equal(resolvedMain, main);
    assert.equal(resolvedDescriptor, descriptor);
    assert.equal(fs.existsSync(resolvedMain), true);
    assert.equal(fs.existsSync(resolvedDescriptor), true);
    const first = require(main);
    assert.equal(require.cache[resolvedMain]?.exports, first);
    assert.equal(require.cache[resolvedDescriptor]?.exports, undefined);
    const metadata = require(descriptor);
    assert.equal(require.cache[resolvedDescriptor]?.exports, metadata);
    ModuleLoader.invalidatePackage(directory);
    assert.equal(require.cache[resolvedMain], undefined);
    assert.equal(require.cache[resolvedDescriptor], undefined);
    write("main.cjs", "module.exports = { version: 2 };");
    const second = require(main);

    assert.equal(second.version, 2);
    assert.equal(require.cache[resolvedMain]?.exports, second);
  });

  it("compiles the first JSX require in a fresh standalone Node process", () => {
    const main = write(
      "main.jsx",
      'const etch = { dom: (...args) => args }; module.exports = <button title="cold" />;',
    );
    const cacheDirectory = globalThis.createTempDirectory("cold-native-module-compile-cache");
    const script = `
const CompileCache = require(${JSON.stringify(require.resolve("../../../src/platform/loader/compile-cache"))});
CompileCache.setCacheDirectory(${JSON.stringify(cacheDirectory)});
CompileCache.install(process.resourcesPath, require);
require(${JSON.stringify(require.resolve("../../../src/platform/loader/module-loader"))}).registerPackage(${JSON.stringify(directory)});
process.stdout.write(JSON.stringify(require(${JSON.stringify(main)})));
`;
    const result = spawnSync(process.execPath, ["-e", script], {
      env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" },
      encoding: "utf8",
      timeout: 15000,
      windowsHide: true,
    });

    assert.equal(result.status, 0, result.stderr || result.error?.message);
    assert.deepEqual(JSON.parse(result.stdout), ["button", { title: "cold" }]);
  });

  it("reads each managed JavaScript source and unchanged installed library only once", (t) => {
    const sources = [
      write("single-read.js", "export default 42;"),
      write("single-read.mjs", "export default 42;"),
      write("single-read.cjs", "module.exports = 42;"),
      write("node_modules/single-read/index.cjs", "module.exports = 42;"),
    ];
    write("node_modules/single-read/package.json", '{"main":"index.cjs"}');
    const read = t.mock.method(fs, "readFileSync");
    for (const source of sources) {
      assert.equal(requireModule(source), 42, source);
      assert.equal(
        globalThis.callArgs(read).filter(([filename]) => filename === source).length,
        1,
        source,
      );
    }
  });

  it("still compiles pragma-marked installed libraries after reading them natively", () => {
    const main = write(
      "node_modules/pragma/index.js",
      '/** @babel */\nconst etch = { dom: (...args) => args }; module.exports = <button title="native read" />;',
    );
    write("node_modules/pragma/package.json", '{"type":"commonjs","main":"index.js"}');

    assert.deepEqual(require(main), ["button", { title: "native read" }]);
  });

  it("preserves native import-attribute validation for managed JavaScript", async () => {
    for (const filename of ["attributes.js", "attributes.mjs", "attributes.cjs"]) {
      const main = write(
        filename,
        filename.endsWith(".cjs") ? "module.exports = 42;" : "export default 42;",
      );
      await assert.rejects(import(pathToFileURL(main).href, { with: { type: "json" } }), {
        code: "ERR_IMPORT_ATTRIBUTE_TYPE_INCOMPATIBLE",
      });
    }
  });

  it("reuses syntax analysis across fresh processes and invalidates it when source changes", () => {
    const main = write(
      "cached-analysis.jsx",
      '"use strict"; module.exports = { value: 42, strict: (function () { return this; })() === undefined };',
    );
    const cacheDirectory = globalThis.createTempDirectory("native-module-analysis-cache");
    const script = `
const Module = require("node:module");
const loader = require(${JSON.stringify(require.resolve("../../../src/platform/loader/module-loader"))});
const originalLoad = Module._load;
let parses = 0;
Module._load = function (specifier, ...args) {
  const loaded = originalLoad.call(this, specifier, ...args);
  return specifier === "@babel/parser" ? {
    parse(...args) { parses++; return loaded.parse(...args); }
  } : loaded;
};
loader.setCacheDirectory(${JSON.stringify(cacheDirectory)});
loader.install(source => source);
loader.registerPackage(${JSON.stringify(directory)});
const value = require(${JSON.stringify(main)});
process.stdout.write(JSON.stringify({ parses, value }));
`;
    const run = () => {
      const result = spawnSync(process.execPath, ["-e", script], {
        env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" },
        encoding: "utf8",
        timeout: 15000,
        windowsHide: true,
      });
      assert.equal(result.status, 0, result.stderr || result.error?.message);
      return JSON.parse(result.stdout);
    };
    const first = run();
    const second = run();

    assert.ok(first.parses > 0);
    assert.equal(second.parses, 0);
    assert.deepEqual(second.value, { value: 42, strict: true });
    write("cached-analysis.jsx", "module.exports = { value: 43, strict: false };");
    const updated = run();
    assert.ok(updated.parses > 0);
    assert.deepEqual(updated.value, { value: 43, strict: false });
  });

  it("uses one generation through both a symlinked package path and its real path", () => {
    const linked = path.join(globalThis.createTempDirectory("native-package-link"), "package");
    fs.symlinkSync(directory, linked, process.platform === "win32" ? "junction" : "dir");
    ModuleLoader.registerPackage(linked);
    const main = write("main.js", "export default { version: 1 };");
    const first = requireModule(path.join(linked, "main.js"));

    assert.equal(requireModule(main), first);
    write("main.js", "export default { version: 2 };");
    Package.prototype.clearRequireCache.call({ path: linked });
    const second = requireModule(main);
    assert.notEqual(second, first);
    assert.equal(requireModule(path.join(linked, "main.js")), second);
    assert.equal(second.version, 2);
  });

  it("preserves module identities across unload for rollback and advances them on a normal unload", () => {
    write("dependency.js", "export const state = {};");
    write(
      "main.js",
      'import { state } from "./dependency.js"; export default { state, version: 1 };',
    );
    let pack = buildPackage();
    pack.load();
    const first = pack.requireMainModule();
    pack.unload({ preserveModuleCache: true });
    write(
      "main.js",
      'import { state } from "./dependency.js"; export default { state, version: 2 };',
    );
    pack = buildPackage();
    pack.load();
    const rollback = pack.requireMainModule();
    assert.equal(rollback, first);
    assert.equal(rollback.version, 1);
    pack.unload();
    pack = buildPackage();
    pack.load();
    const updated = pack.requireMainModule();

    assert.notEqual(updated, first);
    assert.notEqual(updated.state, first.state);
    assert.equal(updated.version, 2);
    pack.unload();
  });

  it("initializes, activates and unloads native ESM commands and service registrations across generations", async () => {
    const name = path.basename(directory);
    const serviceName = `${name}.service`;
    const command = `${name}:run`;
    const manifest = JSON.parse(fs.readFileSync(path.join(directory, "package.json"), "utf8"));
    manifest.providedServices = { [serviceName]: { versions: { "1.0.0": "provideService" } } };
    write("package.json", JSON.stringify(manifest));
    function writeMain(version) {
      write(
        "main.js",
        `import { Disposable } from "lumine";
export default {
  version: ${version},
  events: [],
  initialize({ subscriptions }) {
    this.events.push("initialize");
    this.subscriptions = subscriptions;
    subscriptions.add(new Disposable(() => this.events.push("cleanup")));
  },
  activate() {
    this.events.push("activate");
    this.subscriptions.add(lumine.commands.add("lumine-workspace", ${JSON.stringify(command)}, () => this.events.push("command")));
  },
  provideService() { return this; },
  deactivate() { this.events.push("deactivate"); }
};`,
      );
    }
    writeMain(1);
    const received = [];
    const disposed = [];
    const { Disposable } = require("lumine");
    const subscription = lumine.packages.serviceHub.consume(serviceName, "^1.0.0", (service) => {
      received.push(service);
      return new Disposable(() => disposed.push(service));
    });
    const workspace = lumine.views.getView(lumine.workspace);
    try {
      let pack = lumine.packages.loadPackage(directory);
      await lumine.packages.startPackage(name);
      const first = pack.mainModule;
      assert.deepEqual(first.events, ["initialize", "activate"]);
      assert.deepEqual(received, [first]);
      lumine.commands.dispatch(workspace, command);
      assert.deepEqual(first.events, ["initialize", "activate", "command"]);
      await lumine.packages.unloadPackage(name);
      assert.deepEqual(first.events, [
        "initialize",
        "activate",
        "command",
        "deactivate",
        "cleanup",
      ]);
      assert.deepEqual(disposed, [first]);
      assert.equal(lumine.packages.serviceHub.hasProvider(serviceName, "^1.0.0"), false);
      lumine.commands.dispatch(workspace, command);
      assert.equal(first.events.filter((event) => event === "command").length, 1);
      writeMain(2);
      pack = lumine.packages.loadPackage(directory);
      await lumine.packages.startPackage(name);
      const second = pack.mainModule;

      assert.notEqual(second, first);
      assert.equal(second.version, 2);
      assert.deepEqual(second.events, ["initialize", "activate"]);
      assert.deepEqual(received, [first, second]);
      lumine.commands.dispatch(workspace, command);
      assert.deepEqual(second.events, ["initialize", "activate", "command"]);
      await lumine.packages.unloadPackage(name);
      assert.deepEqual(disposed, [first, second]);
    } finally {
      if (lumine.packages.getLoadedPackage(name)) await lumine.packages.unloadPackage(name);
      subscription.dispose();
    }
  });

  it("reports errors against the original package source path", () => {
    for (const [filename, source, line] of [
      ["main.js", 'export function fail() { throw new Error("native source failure"); }', 1],
      [
        "typed.ts",
        'export function fail(): never {\n  throw new Error("native source failure");\n}',
        2,
      ],
    ]) {
      const main = write(filename, source);
      let failure;
      try {
        require(main).fail();
      } catch (error) {
        failure = error;
      }

      assert.equal(failure.message, "native source failure");
      assert.equal(
        failure.stack.includes(`${main}:${line}:`) ||
          failure.stack.includes(`${pathToFileURL(main).href}:${line}:`),
        true,
        failure.stack,
      );
      assert.ok(!failure.stack.includes(".lumine-generation-"));
    }
  });

  it("shares immutable source-map payloads across unchanged large CommonJS generations", () => {
    const padding = Array.from({ length: 2500 }, (_, index) => `  ${index},`).join("\n");
    const main = write(
      "large-map.cjs",
      `const values = [\n${padding}\n];\nmodule.exports = { values, fail() { throw new Error("original source failure"); } };`,
    );
    const failureLine = padding.split("\n").length + 3;
    const generations = [];
    const maps = [];
    for (let reload = 0; reload < 3; reload++) {
      if (reload) ModuleLoader.invalidatePackage(directory);
      const loaded = require(main);
      const virtual = runtimePathFor(loaded);
      generations.push(loaded);
      maps.push(ModuleLoader.getSourceMap(virtual));
    }

    assert.notEqual(generations[1], generations[0]);
    assert.notEqual(generations[2], generations[1]);
    assert.notEqual(maps[1].map.file, maps[0].map.file);
    assert.notEqual(maps[2].map.file, maps[1].map.file);
    assert.deepEqual(maps[0].map.sourcesContent, maps[1].map.sourcesContent);
    for (const map of maps.slice(2)) {
      assert.equal(map.map.sources, maps[1].map.sources);
      assert.equal(map.map.names, maps[1].map.names);
      assert.equal(map.map.sourcesContent, maps[1].map.sourcesContent);
      assert.equal(map.map.mappings, maps[1].map.mappings);
    }
    assert.equal(Object.isFrozen(maps[0]), true);
    assert.equal(Object.isFrozen(maps[0].map), true);
    assert.equal(Object.isFrozen(maps[0].map.sourcesContent), true);
    for (const loaded of generations) {
      let failure;
      try {
        loaded.fail();
      } catch (error) {
        failure = error;
      }
      assert.equal(
        failure.stack.includes(`${main}:${failureLine}:`) ||
          failure.stack.includes(`${pathToFileURL(main).href}:${failureLine}:`),
        true,
        failure.stack,
      );
      assert.ok(!failure.stack.includes(".lumine-generation-"));
    }
  });

  it("builds diagnostic source maps only when requested", (t) => {
    const { SourceMapGenerator } = require("node:module").createRequire(
      require.resolve("source-map-support"),
    )("source-map");
    const addMapping = t.mock.method(SourceMapGenerator.prototype, "addMapping");
    const main = write("lazy-map.cjs", "module.exports = { value: 42 }; // lazy diagnostics");
    const loaded = require(main);
    const virtual = runtimePathFor(loaded);

    assert.equal(addMapping.mock.callCount(), 0);
    const map = ModuleLoader.getSourceMap(virtual);
    assert.notEqual(addMapping.mock.callCount(), 0);
    assert.ok(map.map.sourcesContent.join("\n").includes("lazy diagnostics"));
    const calls = addMapping.mock.callCount();
    assert.equal(ModuleLoader.getSourceMap(virtual), map);
    assert.equal(addMapping.mock.callCount(), calls);
  });

  it("keeps changed source contents and their retired stack mappings separate", () => {
    const main = write(
      "changed-map.cjs",
      'module.exports = { fail() {\n  throw new Error("old revision");\n} };',
    );
    const original = require(main);
    const originalPath = runtimePathFor(original);
    const originalMap = ModuleLoader.getSourceMap(originalPath);
    write(
      "changed-map.cjs",
      'module.exports = { fail() {\n  throw new Error("new revision");\n} };',
    );
    ModuleLoader.invalidatePackage(directory);
    const updated = require(main);
    const updatedPath = Object.keys(require.cache).find(
      (filename) =>
        filename.includes(".lumine-generation-") && require.cache[filename].exports === updated,
    );
    const updatedMap = ModuleLoader.getSourceMap(updatedPath);

    assert.notEqual(updatedMap, originalMap);
    assert.notEqual(updatedMap.map.sourcesContent, originalMap.map.sourcesContent);
    assert.notEqual(updatedMap.map.mappings, originalMap.map.mappings);
    assert.equal(ModuleLoader.getSourceMap(originalPath), originalMap);
    assert.ok(originalMap.map.sourcesContent.join("\n").includes("old revision"));
    assert.ok(updatedMap.map.sourcesContent.join("\n").includes("new revision"));
    write(
      "changed-map.cjs",
      '\n\nmodule.exports = { fail() {\n  throw new Error("new revision");\n} };',
    );
    ModuleLoader.invalidatePackage(directory);
    const shifted = require(main);
    const shiftedPath = Object.keys(require.cache).find(
      (filename) =>
        filename.includes(".lumine-generation-") && require.cache[filename].exports === shifted,
    );
    const shiftedMap = ModuleLoader.getSourceMap(shiftedPath);
    assert.notEqual(shiftedMap.map.sourcesContent, updatedMap.map.sourcesContent);
    assert.notEqual(shiftedMap.map.mappings, updatedMap.map.mappings);
    for (const [loaded, line] of [
      [original, 2],
      [updated, 2],
      [shifted, 4],
    ]) {
      let failure;
      try {
        loaded.fail();
      } catch (error) {
        failure = error;
      }
      assert.equal(
        failure.stack.includes(`${main}:${line}:`) ||
          failure.stack.includes(`${pathToFileURL(main).href}:${line}:`),
        true,
        failure.stack,
      );
      assert.ok(!failure.stack.includes(".lumine-generation-"));
    }
  });

  it("keeps source-map text and malformed diagnostics from preventing module execution", () => {
    const literal = "sourceMappingURL=data:application/json;base64,eyJ4IjoxfQ==";
    const main = write("map-literal.cjs", `module.exports = ${JSON.stringify(literal)};`);
    const malformed = write(
      "malformed-map.cjs",
      "module.exports = 42;\n//# sourceMappingURL=data:application/json;base64,not-a-map",
    );

    assert.equal(require(main), literal);
    assert.equal(require(malformed), 42);
  });
});
