const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const PackageInventory = require("../../../src/packages/inventory");

function fixture(t) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "lumine-inventory-")));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  const checkout = path.join(root, "checkout");
  const link = path.join(root, "packages-dev", "alias");
  fs.mkdirSync(checkout);
  fs.mkdirSync(path.dirname(link));
  fs.symlinkSync(checkout, link, process.platform === "win32" ? "junction" : "dir");
  const inventory = new PackageInventory({ bundled: { metadata: { name: "bundled" } } });
  inventory.initialize({
    resourcePath: path.join(root, "editor"),
    configDirPath: root,
    devMode: true,
  });
  const write = (source, name = "package.json") =>
    fs.writeFileSync(path.join(checkout, name), source);
  return { inventory, link, write };
}

test("a package name wins over a same-named resource directory in the working directory", (t) => {
  const { inventory, link, write } = fixture(t);
  write('{"name":"snippets","version":"1.0.0","engines":{"lumine":"^1.0.0"}}');
  const project = path.join(path.dirname(path.dirname(link)), "project");
  const resources = path.join(project, "snippets");
  fs.mkdirSync(resources, { recursive: true });
  const previous = process.cwd();
  try {
    process.chdir(project);
    const active = inventory.resolveAvailablePackage("snippets");
    assert.equal(active.path, link);
    assert.equal(active.nameSource, "manifest");
    assert.equal(inventory.resolveAvailablePackage("./snippets").path, resources);
    assert.equal(inventory.resolveAvailablePackage(resources).path, resources);
    fs.writeFileSync(path.join(resources, "package.json"), '{"name":"different"}');
    inventory.refreshPackageIndex(resources);
    assert.equal(inventory.resolveAvailablePackage("snippets").path, link);
    assert.equal(inventory.resolveAvailablePackage("./snippets").name, "different");
  } finally {
    process.chdir(previous);
  }
});

test("startup reads linked manifests and winning resource directories off the synchronous path", async (t) => {
  const { inventory, link, write } = fixture(t);
  write('{"name":"linked","version":"v1.2.3"}');
  const manifest = path.join(link, "package.json");
  const read = t.mock.method(fs, "readFileSync");
  const list = t.mock.method(fs, "readdirSync");
  const index = await inventory.loadAvailablePackageIndex({ startup: true });
  const pack = index.get("linked");
  assert.equal(pack.path, link);
  assert.equal(pack.metadata.version, "1.2.3");
  assert.ok(pack.packageRootEntries.has("package.json"));
  assert.equal(inventory.loadPackageMetadata(link), pack.metadata);
  assert.equal(
    read.mock.calls.some((call) => call.arguments[0] === manifest),
    false,
  );
  assert.equal(
    list.mock.calls.some((call) => call.arguments[0] === link),
    false,
  );
});

test("startup shares the CommonJS root and keeps ordered asset paths under the selected alias", async (t) => {
  const { inventory, link, write } = fixture(t);
  write('{"name":"linked"}');
  for (const dir of ["keymaps", "menus", "styles"]) fs.mkdirSync(path.join(link, dir));
  write("{}", "keymaps/z.json");
  write('// bindings\n{"body":{"a":"pkg:do"},}', "keymaps/A.jsonc");
  write("ignored", "keymaps/skip.txt");
  write('{"menu":[]}', "menus/main.json");
  write(".example {}", "styles/main.css");
  const initialResources = new Map();
  const index = await inventory.loadAvailablePackageIndex({ startup: true, initialResources });
  assert.equal(initialResources.size, 1);
  assert.deepEqual(initialResources.get(index.get("linked")), {
    moduleRoot: fs.realpathSync(link),
    keymaps: [
      [path.join(link, "keymaps", "A.jsonc"), { body: { a: "pkg:do" } }],
      [path.join(link, "keymaps", "z.json"), {}],
    ],
    menus: [[path.join(link, "menus", "main.json"), { menu: [] }]],
    styles: [[path.join(link, "styles", "main.css"), ".example {}"]],
  });
});

test("startup enumerates grammar and settings paths without reading unrelated files", async (t) => {
  const { inventory, link, write } = fixture(t);
  write('{"name":"language-example"}');
  for (const dir of ["grammars", "settings"]) fs.mkdirSync(path.join(link, dir));
  write('{"name":"last"}', "grammars/z.json");
  write('{"name":"first"}', "grammars/A.jsonc");
  write("unrelated", "grammars/grammar.wasm");
  write('{"source.js": {}}', "settings/main.json");
  const initialResources = new Map();
  const index = await inventory.loadAvailablePackageIndex({ startup: true, initialResources });
  const resources = initialResources.get(index.get("language-example"));
  assert.deepEqual(resources.grammarPaths, [
    path.join(link, "grammars/A.jsonc"),
    path.join(link, "grammars/z.json"),
  ]);
  assert.deepEqual(resources.settingsPaths, [path.join(link, "settings/main.json")]);
});

test("broken input keeps per-package error handling and valid sibling resources", async (t) => {
  const { inventory, link, write } = fixture(t);
  write('{"name":"broken"}');
  for (const dir of ["keymaps", "menus", "styles"]) fs.mkdirSync(path.join(link, dir));
  write('{"body":{"a":"first","a":"second"}}', "keymaps/main.json");
  write('{"menu":[', "menus/main.json");
  write("ok {}", "styles/main.css");
  const initialResources = new Map();
  const index = await inventory.loadAvailablePackageIndex({ startup: true, initialResources });
  const result = initialResources.get(index.get("broken"));
  assert.equal(result.keymaps, undefined);
  assert.equal(result.menus, undefined);
  assert.deepEqual(result.styles, [[path.join(link, "styles", "main.css"), "ok {}"]]);
});

test("native path normalization cannot change the CommonJS root of a linked package", async (t) => {
  const { inventory, link, write } = fixture(t);
  write('{"name":"linked"}');
  const expected = fs.realpathSync(link);
  const physical = fs.promises.realpath;
  t.mock.method(fs.promises, "realpath", async (file, ...args) => {
    if (file === link) return expected.toUpperCase() + "-different-spelling";
    return physical(file, ...args);
  });
  const initialResources = new Map();
  const index = await inventory.loadAvailablePackageIndex({ startup: true, initialResources });
  assert.equal(initialResources.get(index.get("linked")).moduleRoot, expected);
});

test("a package below a linked parent keeps its own canonical path", async (t) => {
  const { inventory, link, write } = fixture(t);
  write('{"name":"linked"}');
  const root = path.dirname(path.dirname(link));
  const physical = path.join(root, "other-packages");
  fs.mkdirSync(path.join(physical, "ordinary"), { recursive: true });
  const parent = path.join(root, "packages");
  fs.symlinkSync(physical, parent, process.platform === "win32" ? "junction" : "dir");
  const plain = path.join(parent, "ordinary");
  fs.writeFileSync(path.join(plain, "package.json"), '{"name":"ordinary"}');
  const initialResources = new Map();
  const index = await inventory.loadAvailablePackageIndex({ startup: true, initialResources });
  assert.equal(initialResources.get(index.get("ordinary")).moduleRoot, fs.realpathSync(plain));
});

test("explicit resource declarations and root stylesheets take precedence over scanned paths", async (t) => {
  const { inventory, link, write } = fixture(t);
  write('{"name":"linked","menus":["chosen"],"keymaps":["chosen"]}');
  for (const dir of ["keymaps", "menus", "styles"]) fs.mkdirSync(path.join(link, dir));
  write("", "index.css");
  const initialResources = new Map();
  const index = await inventory.loadAvailablePackageIndex({ startup: true, initialResources });
  const paths = initialResources.get(index.get("linked"));
  assert.equal(paths.keymaps, undefined);
  assert.equal(paths.menus, undefined);
  assert.equal(paths.styles, undefined);
});

test("disabled packages discover newly added resources on first use", async (t) => {
  const { inventory, write } = fixture(t);
  write('{"name":"disabled"}');
  const initialResources = new Map();
  const index = await inventory.loadAvailablePackageIndex({
    startup: true,
    disabled: new Set(["disabled"]),
    initialResources,
  });
  assert.equal(initialResources.size, 0);
  write("module.exports = {};", "index.js");
  assert.ok(index.get("disabled").packageRootEntries.has("index.js"));
});

test("a refreshed startup inventory discards stale asynchronous reads", async (t) => {
  const { inventory, link, write } = fixture(t);
  write('{"name":"outdated"}');
  const read = fs.promises.readFile;
  let changed = false;
  t.mock.method(fs.promises, "readFile", async (...args) => {
    const text = await read(...args);
    if (!changed && args[0] === path.join(link, "package.json")) {
      changed = true;
      write('// changed\n{"name":"current",}');
      inventory.refreshPackageIndex(link);
    }
    return text;
  });
  const index = await inventory.loadAvailablePackageIndex({ startup: true });
  assert.equal(changed, true);
  assert.equal(index.get("outdated"), undefined);
  assert.equal(index.get("current").path, link);
});

test("reads a linked JSON manifest once without stat or realpath probes and keeps the selected path", async (t) => {
  const { inventory, link, write } = fixture(t);
  write(
    JSON.stringify({
      name: "linked",
      version: "v1.2.3",
      repository: "example/repo",
      author: "A <a@example.org>",
    }),
  );
  const read = t.mock.method(fs, "readFileSync");
  const stat = t.mock.method(fs, "statSync");
  const canonicalize = t.mock.method(fs, "realpathSync");
  const manifest = path.join(link, "package.json");
  const calls = (fn) => fn.mock.calls.filter((call) => call.arguments[0] === manifest).length;

  const original = inventory.getAvailablePackage("linked");
  assert.equal(original.path, link);
  assert.equal(original.tier, "dev");
  assert.equal(original.nameSource, "manifest");
  assert.deepEqual(original.metadata.repository, {
    type: "git",
    url: "https://github.com/example/repo",
  });
  assert.deepEqual(original.metadata.author, { name: "A", email: "a@example.org" });
  assert.equal(original.metadata.version, "1.2.3");

  await Promise.resolve();
  assert.equal(
    (await inventory.loadAvailablePackageIndex()).get("linked").metadata,
    original.metadata,
  );
  assert.equal(inventory.loadPackageMetadata(link), original.metadata);
  assert.equal(calls(read), 1);
  assert.equal(calls(stat), 0);
  assert.equal(calls(canonicalize), 0);

  write('{"name":"updated","version":"2.0.0"}');
  inventory.refreshPackageIndex(link);
  assert.equal(inventory.getAvailablePackage("linked"), undefined);
  assert.equal(inventory.getAvailablePackage("updated").metadata.version, "2.0.0");
  assert.equal(original.metadata.version, "1.2.3");
  assert.equal(calls(read), 2);
});

test("supports JSONC in either manifest extension and gives package.json precedence", (t) => {
  const { inventory, link, write } = fixture(t);
  write('{"name":"jsonc", /* comment */ "version":"1.0.0",}', "package.jsonc");
  assert.equal(inventory.loadPackageMetadata(link).name, "jsonc");
  write('// package\n{"name":"json", "repository":"example/json",}');
  inventory.refreshPackageIndex(link);
  assert.equal(inventory.loadPackageMetadata(link).name, "json");
  assert.equal(
    inventory.loadPackageMetadata(link).repository.url,
    "https://github.com/example/json",
  );
});

for (const [kind, source, line, diagnostic] of [
  ["invalid syntax", '{\n"name": "broken", "version": \n}', 2, /ValueExpected/],
  ["byte order mark", '\uFEFF{"name":"bom"}', 0, /InvalidSymbol/],
]) {
  test("preserves season diagnostics for " + kind + " through a development link", (t) => {
    const { inventory, link, write } = fixture(t);
    write(source);
    write('{"name":"fallback"}', "package.jsonc");
    const file = fs.realpathSync(path.join(link, "package.json"));
    const descriptor = inventory.describePackagePath(link);
    assert.ok(descriptor.error instanceof SyntaxError);
    assert.match(descriptor.error.message, diagnostic);
    assert.equal(descriptor.error.filename, file);
    assert.equal(descriptor.error.path, file);
    assert.deepEqual(descriptor.error.location, { first_line: line, first_column: 0 });
    assert.throws(
      () => inventory.loadPackageMetadata(descriptor),
      (error) => error === descriptor.error,
    );
    assert.equal(inventory.loadPackageMetadata(descriptor, true), descriptor.metadata);
  });
}

test("keeps missing and empty manifests distinct from failed normalization", (t) => {
  const { inventory, link, write } = fixture(t);
  for (const source of [null, "", " \n", "null"]) {
    if (source !== null) write(source);
    inventory.refreshPackageIndex(link);
    const descriptor = inventory.describePackagePath(link);
    assert.equal(descriptor.error, null);
    assert.equal(descriptor.name, "alias");
    assert.equal(descriptor.nameSource, "dirname");
  }
  write('{"name":"invalid-version","version":"broken"}');
  inventory.refreshPackageIndex(link);
  const descriptor = inventory.describePackagePath(link);
  assert.equal(descriptor.name, "invalid-version");
  assert.match(descriptor.error.message, /Invalid version/);
  assert.throws(
    () => inventory.loadPackageMetadata(link),
    (e) => e === descriptor.error,
  );
});
