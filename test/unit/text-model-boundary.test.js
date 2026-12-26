const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const root = path.resolve(__dirname, "../..");

test("production consumers enter the text model through its public module", () => {
  const entry = require.resolve("../../src/text/model/text-model");
  const directory = path.dirname(entry) + path.sep;
  for (const file of fs.globSync("src/**/*.js", { cwd: root })) {
    const filename = path.resolve(root, file);
    if (filename.startsWith(directory)) continue;
    const source = fs.readFileSync(filename, "utf8");
    for (const [, request] of source.matchAll(/require(?:\.resolve)?\(\s*["'](\.[^"']+)["']/g)) {
      const target = path.resolve(path.dirname(filename), request);
      if (target.startsWith(directory)) assert.equal(require.resolve(target), entry, file);
    }
  }
});

test("the internal model shares constructor identity and imports no editor or external modules", () => {
  const entry = require.resolve("../../src/text/model/text-model");
  const env = { ...process.env };
  delete env.CI;
  const result = spawnSync(
    process.execPath,
    [
      "-e",
      `
    const Module = require('node:module'), path = require('node:path');
    const entry = ${JSON.stringify(entry)}, directory = path.dirname(entry);
    const members = new Set(['text-model.js', 'document-core.js', 'piece-tree.js',
      'text-patch.js', 'change-map.js', 'change-tree.js', 'marker-index.js',
      '../../base/xorshift32.js'].map(file => path.join(directory, file)));
    const load = Module._load;
    Module._load = function(request, parent, ...args) {
      if (members.has(parent?.filename)) {
        // PieceTree checks the host's intrinsic V8 limit before an explicit
        // string read. This one runtime constant adds no editor or addon API.
        if (request === 'node:buffer' && parent.filename === path.join(directory, 'piece-tree.js'))
          return load.call(this, request, parent, ...args);
        if (!request.startsWith('.') || !members.has(Module._resolveFilename(request, parent)))
          throw Error('Model dependency escapes the internal boundary: ' + request);
      }
      return load.call(this, request, parent, ...args);
    };
    const { PieceTree, DocumentCore, TextPatch, MarkerIndex } = require(entry);
    const source = new PieceTree('first\\r\\n😀');
    const document = new DocumentCore(source);
    if (document.getTextSnapshot() !== source) throw Error('Snapshot copied');
    document.transact(draft => draft.replace(0, 5, 'next'));
    document.undo();
    if (document.getTextSnapshot() !== source) throw Error('Undo lost root identity');
    if (!(TextPatch.fromIndependentChanges([]) instanceof TextPatch)) throw Error('Patch identity');
    const markers = new MarkerIndex(); markers.insert(1, {row: 0, column: 0}, {row: 1, column: 2});
    if (!markers.has(1)) throw Error('Marker export');
    if (Object.keys(require.cache).some(file => file.endsWith('.node'))) throw Error('Native module loaded');
  `,
    ],
    { env, encoding: "utf8", windowsHide: true, timeout: 30000 },
  );
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
});

test("Superstring is absent from the installation", () => {
  const manifest = JSON.parse(fs.readFileSync(path.join(root, "package.json")));
  const lock = JSON.parse(fs.readFileSync(path.join(root, "package-lock.json")));
  for (const field of ["dependencies", "devDependencies", "optionalDependencies"])
    assert.equal(manifest[field]?.["@lumine-code/superstring"], undefined);
  assert.equal(lock.packages["node_modules/@lumine-code/superstring"], undefined);
  assert(!Object.keys(manifest.allowScripts).some((key) => key.includes("superstring")));
});
