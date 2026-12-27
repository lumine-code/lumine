"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const CommonJSChecks = require("../../../src/platform/loader/commonjs-checks");

function directory(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "commonjs-checks-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test("warm checks recognize only the exact accepted source without running the module", (t) => {
  const dir = directory(t);
  const cold = new CommonJSChecks(dir);
  const source = 'throw new Error("must not execute")';
  assert.equal(cold.accepts(source), true);
  assert.equal(cold.accepts("export default 1"), false);
  assert.equal(cold.accepts("let require = 1"), false);
  assert.equal(cold.accepts("using resource = make()"), false);
  cold.save();
  assert.equal(fs.readdirSync(dir).length, 1);
  const warm = new CommonJSChecks(dir);
  assert.equal(warm.verified.size, 1);
  assert.equal(warm.accepts(source), true);
  assert.equal(warm.dirty, false);
  assert.equal(warm.accepts(source + "; export default 1"), false);
  assert.equal(warm.accepts(source + "; return"), true);
  assert.equal(warm.dirty, true);
});

test("checks using in both script and wrapper scopes before caching a positive result", (t) => {
  const dir = directory(t);
  const accepted = [
    'throw new Error("using a formatter");',
    "/* using item = make() */ exports.x = true;",
    "function dispose() { using item = null; }",
    "{ using item = null; }",
    "const reusing = 1;",
  ];
  const ambiguous = [
    "using item = null;",
    "using/**/item = null;",
    "await using item = null;",
    "const module = 1; // using",
    "// using\nreturn 1;",
    'export const message = "using";',
  ];
  const cold = new CommonJSChecks(dir);
  for (const source of accepted) assert.equal(cold.accepts(source), true, source);
  for (const source of ambiguous) assert.equal(cold.accepts(source), false, source);
  cold.save();
  const warm = new CommonJSChecks(dir);
  assert.equal(warm.verified.size, accepted.length);
  for (const source of accepted) assert.equal(warm.accepts(source), true, source);
  for (const source of ambiguous) assert.equal(warm.accepts(source), false, source);
  assert.equal(warm.dirty, false);
});

test("incomplete or unavailable caches cannot prevent syntax detection", (t) => {
  const dir = directory(t);
  const cache = new CommonJSChecks(dir);
  for (const data of ["[", "{}", '["invalid digest"]']) {
    fs.writeFileSync(cache.filename, data);
    const cold = new CommonJSChecks(dir);
    assert.equal(cold.verified.size, 0);
    assert.equal(cold.accepts("exports.a = 1"), true);
    assert.equal(cold.accepts("import.meta.url"), false);
  }
  const blocked = new CommonJSChecks(cache.filename);
  assert.equal(blocked.accepts("return 1"), true);
  assert.doesNotThrow(() => blocked.save());
  assert.equal(fs.readFileSync(cache.filename, "utf8"), '["invalid digest"]');
});
