const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const { createRequire } = require("node:module");

function loadWithManifest(name, manifest, replacements = {}) {
  const filename = require.resolve(`../../../src/${name}`);
  const sourceRequire = createRequire(filename);
  const localRequire = (request) => {
    if (Object.hasOwn(replacements, request)) return replacements[request];
    if (sourceRequire.resolve(request) === require.resolve("../../../package.json"))
      return manifest;
    return sourceRequire(request);
  };
  localRequire.resolve = sourceRequire.resolve;
  const loaded = { exports: {} };
  const initialize = vm.runInThisContext(
    `(function(module, exports, require, __filename, __dirname) {\n${fs.readFileSync(filename, "utf8")}\n})`,
    { filename },
  );
  initialize(loaded, loaded.exports, localRequire, filename, path.dirname(filename));
  return loaded.exports;
}

describe("baked build metadata", () => {
  const metadata = {
    packages: { "fixture-package": { metadata: { name: "fixture-package", main: "lib/main.js" } } },
    menu: {
      menu: [{ label: "Fixture", submenu: [{ label: "Toggle", command: "fixture:toggle" }] }],
      "context-menu": { "lumine-workspace": [{ label: "Toggle", command: "fixture:toggle" }] },
    },
    keymaps: { "common.json": { "lumine-workspace": { "ctrl-alt-b": "fixture:toggle" } } },
  };
  const manifest = JSON.parse(JSON.stringify({ lumineMetadata: metadata }));

  it("uses bundled package metadata on construction and after lifecycle reset", async () => {
    const PackageManager = loadWithManifest("packages/package-manager", manifest);
    const manager = new PackageManager({ config: lumine.config, storage: {} });
    assert.deepEqual(manager.packagesCache, metadata.packages);
    assert.deepEqual(Array.from(manager.inventory.getBundledPackageNames()), ["fixture-package"]);
    manager.inventory.packagesCache = {};
    await manager.reset();
    assert.deepEqual(manager.packagesCache, metadata.packages);
    assert.deepEqual(Array.from(manager.inventory.getBundledPackageNames()), ["fixture-package"]);
    manager.emitter.dispose();
  });

  it("loads the baked application menu without source menu files", (t) => {
    const MenuManager = loadWithManifest("commands/menus/menu-manager", manifest);
    const add = t.mock.fn();
    MenuManager.prototype.loadPlatformItems.call({
      resourcePath: "missing-build-source",
      coreLayouts: new Map(),
      structuralIds: new Set(),
      add,
    });
    assert.deepEqual(globalThis.callArgs(add), [[metadata.menu.menu]]);
  });

  it("loads baked context-menu selectors without source menu files", (t) => {
    const ContextMenuManager = loadWithManifest("commands/menus/context-menu-manager", manifest);
    const add = t.mock.fn();
    ContextMenuManager.prototype.loadPlatformItems.call({
      resourcePath: "missing-build-source",
      devMode: false,
      add,
    });
    assert.deepEqual(globalThis.callArgs(add), [[metadata.menu["context-menu"], false]]);
  });

  it("loads baked key bindings with their core source identity", (t) => {
    class KeymapManager {}
    loadWithManifest("commands/keymaps/keymap-extensions", manifest, {
      "./keymap-manager": KeymapManager,
    });
    const keymaps = new KeymapManager();
    keymaps.add = t.mock.fn();
    keymaps.loadKeymap = t.mock.fn();
    keymaps.emitter = { emit: t.mock.fn() };
    assert.equal(keymaps.canLoadBundledKeymapsFromMemory(), true);
    keymaps.loadBundledKeymaps();
    assert.deepEqual(globalThis.callArgs(keymaps.add), [
      ["core:common.json", metadata.keymaps["common.json"], 0, false],
    ]);
    assert.equal(keymaps.loadKeymap.mock.callCount(), 0);
    assert.deepEqual(globalThis.callArgs(keymaps.emitter.emit), [["did-load-bundled-keymaps"]]);
  });
});
