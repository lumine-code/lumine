"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const os = require("node:os");
const fs = require("node:fs");
const { setImmediate: nextTurn } = require("node:timers/promises");
const AnalysisCache = require("../../../src/platform/loader/analysis-cache");

const id = (n) => n.toString(16).padStart(64, "0");
const result = (n) => ({ moduleSyntax: n % 2 === 0, directiveOffset: n });
function setup(t) {
  const root = fs.realpathSync.native(os.tmpdir());
  const dir = fs.mkdtempSync(path.join(root, "module-analyses-"));
  t.after(() => {
    assert.equal(path.dirname(fs.realpathSync.native(dir)), root);
    fs.rmSync(dir, { recursive: true, maxRetries: 5, retryDelay: 30, force: true });
  });
  return dir;
}

test("an import graph publishes one table and a changed source needs a new check", async (t) => {
  const dir = setup(t);
  const cache = new AnalysisCache(dir);
  const write = t.mock.method(fs.promises, "writeFile");
  for (let n = 0; n < 128; n++) cache.add(id(n), result(n));
  assert.equal(write.mock.callCount(), 0);
  assert.equal(fs.existsSync(cache.file), false);
  assert.deepEqual(cache.get(id(127), 127), result(127));
  await nextTurn();
  await cache.save();
  assert.equal(write.mock.callCount(), 1);
  const opened = new AnalysisCache(dir);
  assert.equal(opened.entries.size, 128);
  assert.equal(opened.get(id(127), 126), undefined);
  assert.equal(opened.get(id(128), 128), undefined);
  assert.deepEqual(opened.get(id(87), 99), result(87));
  assert.deepEqual(fs.readdirSync(dir), [path.basename(cache.file)]);
});

test("changes arriving during a suspended write are published once after it", async (t) => {
  const dir = setup(t);
  const cache = new AnalysisCache(dir);
  const wait = Promise.withResolvers();
  const rename = fs.promises.rename;
  const calls = t.mock.method(fs.promises, "rename", async (...args) => {
    if (args[1] === cache.file) await wait.promise;
    return rename(...args);
  });
  cache.add(id(1), result(1));
  const pending = cache.save();
  try {
    await nextTurn();
    for (let n = 2; n < 10; n++) cache.add(id(n), result(n));
    assert.ok(cache.save() === pending, "only one writer");
    assert.equal(new AnalysisCache(dir).get(id(1), 1), undefined);
  } finally {
    wait.resolve();
    await pending;
  }
  assert.equal(calls.mock.callCount(), 2);
  const warm = new AnalysisCache(dir);
  for (let n = 1; n < 10; n++) assert.deepEqual(warm.get(id(n), n), result(n));
});

test("a failed replacement keeps the last complete table and a later save can recover", async (t) => {
  const dir = setup(t);
  const cache = new AnalysisCache(dir);
  cache.add(id(1), result(1));
  await cache.save();
  t.mock.method(
    fs.promises,
    "rename",
    async () => {
      throw new Error("blocked");
    },
    { times: 1 },
  );
  cache.add(id(2), result(2));
  await cache.save();
  assert.deepEqual(fs.readdirSync(dir), [path.basename(cache.file)]);
  const old = new AnalysisCache(dir);
  assert.equal(old.get(id(2), 2), undefined);
  assert.deepEqual(old.get(id(1), 1), result(1));
  cache.add(id(3), result(3));
  await cache.save();
  assert.deepEqual(new AnalysisCache(dir).get(id(2), 2), result(2));
});

test("limits the table both on disk and in a process without a cache directory", async (t) => {
  for (const dir of [undefined, setup(t)]) {
    const cache = new AnalysisCache(dir);
    for (let n = 0; n < 4300; n++) cache.add(id(n), result(n));
    assert.equal(cache.entries.size, 4096);
    assert.deepEqual(cache.get(id(4299), 4299), result(4299));
    assert.equal(cache.get(id(0), 100), undefined);
    await cache.save();
    if (dir) {
      const other = new AnalysisCache(dir);
      assert.equal(other.entries.size, 4096);
      assert.deepEqual(other.get(id(4299), 4299), result(4299));
      assert(fs.statSync(cache.file).size < 512 * 1024);
    }
  }
});

test("ignores truncated, oversized and invalid data without using out-of-range offsets", (t) => {
  const dir = setup(t);
  const { file } = new AnalysisCache(dir);
  for (const malformed of [
    "[",
    "{}",
    JSON.stringify(Array(4097).fill([id(1), false, 2])),
    "x".repeat(512 * 1024 + 1),
  ]) {
    fs.writeFileSync(file, malformed);
    assert.equal(new AnalysisCache(dir).entries.size, 0);
  }
  fs.writeFileSync(
    file,
    JSON.stringify([
      ["incorrect", true, 0],
      [id(1), 1, 0],
      [id(2), true, -1],
      [id(3), true, 1.5],
      [id(4), false, 99],
      [id(5), true, 0],
      null,
    ]),
  );
  const loaded = new AnalysisCache(dir);
  assert.equal(loaded.entries.size, 2);
  assert.equal(loaded.get(id(4), 98), undefined);
  assert.deepEqual(loaded.get(id(5), 0), { moduleSyntax: true, directiveOffset: 0 });
});

test("a retired profile is not recreated by a pending publication", async (t) => {
  const dir = setup(t);
  const cache = new AnalysisCache(path.join(dir, "retired"));
  cache.add(id(1), result(1));
  fs.rmdirSync(path.dirname(cache.file));
  await cache.save();
  assert.deepEqual(fs.readdirSync(dir), []);
});
