"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const path = require("node:path");
const { test } = require("node:test");
const classifyPaths = require("../../../src/project/directories/classify-paths");
const ProjectPathIndex = require("../../../src/project/directories/project-path-index");
const temporaryDirectory = require("../../helpers/temp-directory");

function contains(root, file) {
  const relative = path.relative(root, file);
  return relative !== ".." && !relative.startsWith(".." + path.sep) && !path.isAbsolute(relative);
}

test("indexed roots preserve project order or prefer the longest original spelling", () => {
  const parent = path.resolve("workspace");
  const child = path.join(parent, "child");
  const sibling = path.join(parent, "child-other");
  const alias = parent + path.sep + "." + path.sep;
  const volume = path.parse(parent).root;
  const cases = [
    [],
    [child],
    [child, parent, sibling],
    [parent, alias, child, parent.toUpperCase()],
    [volume, child],
  ];
  if (process.platform === "win32") cases.push(["D:\\Other", "\\\\host\\share\\dir"]);
  const candidates = [
    parent,
    parent.toUpperCase(),
    child,
    child.toLowerCase(),
    volume,
    path.join(child, "..config", "example.js"),
    path.join(sibling, "example.js"),
    path.resolve("workspace-sibling", "other.js"),
    ...cases.flat().map((folder) => path.join(folder, "file.js")),
  ];
  for (const roots of cases) {
    const longest = new ProjectPathIndex(roots);
    const first = new ProjectPathIndex(roots, { first: true });
    for (const file of candidates) {
      const expected = roots.filter((root) => contains(root, file));
      assert.equal(
        longest.has(file),
        roots.some((root) => path.relative(root, file) === ""),
        file,
      );
      assert.equal(first.rootFor(file), expected[0], file);
      assert.equal(longest.rootFor(file), expected.sort((a, b) => b.length - a.length)[0], file);
      assert.equal(
        longest.overlaps(file),
        !!expected.length || roots.some((root) => contains(file, root)),
        file,
      );
    }
  }
});

test("path groups retain order, ignore duplicates and never probe the filesystem", async (t) => {
  const a = path.resolve("a");
  const b = path.resolve("b");
  const file = path.join(a, "..drafts", "file");
  const roots = [a, b];
  const index = new ProjectPathIndex(roots);
  assert.ok(index.matches([...roots]));
  roots.reverse();
  assert.equal(index.matches(roots), false);
  roots[0] = path.resolve("c");
  assert.equal(index.rootFor(roots[0]), undefined);
  const stat = t.mock.method(fs, "stat", () => {
    throw Error("Unexpected stat");
  });
  assert.deepEqual(await index.group([b, file, a, b, file, null, "", path.resolve("ab")]), [
    { projectPath: b, targetPaths: [b] },
    { projectPath: a, targetPaths: [file, a] },
  ]);
  assert.equal(stat.mock.callCount(), 0);
});

test("grouping snapshots the selection and checks cancellation between turns", async (t) => {
  const root = path.resolve("root");
  const index = new ProjectPathIndex([root]);
  let time = 0;
  t.mock.method(performance, "now", () => (time += 5));
  const paths = [root, path.join(root, "first")];
  const initial = paths.slice();
  const grouped = index.group(paths);
  paths.length = 0;
  assert.deepEqual(await grouped, [{ projectPath: root, targetPaths: initial }]);
  const controller = new AbortController();
  const cancelled = index.group(initial, { signal: controller.signal });
  controller.abort();
  await assert.rejects(cancelled, { name: "AbortError" });
});

test("classification preserves position, repeated entries and missing paths", async (t) => {
  const root = temporaryDirectory(t);
  const file = path.join(root, "file.txt");
  await fs.writeFile(file, "");
  const missing = path.join(root, "other");
  const input = [file, root, missing, "", file];
  const result = classifyPaths(input);
  input.reverse();
  assert.deepEqual(await result, ["file", "directory", null, null, "file"]);
  await assert.rejects(classifyPaths([missing], { strict: true }), { code: "ENOENT" });
  assert.deepEqual(await classifyPaths([]), []);
});

test("large path lists share a bounded set of operations and remain in input order", async (t) => {
  const barrier = Promise.withResolvers();
  let active = 0,
    peak = 0;
  const stat = t.mock.method(fs, "stat", async (name) => {
    peak = Math.max(peak, ++active);
    if (name === "0") await barrier.promise;
    await Promise.resolve();
    active--;
    return { isFile: () => Number(name) % 2, isDirectory: () => name !== "4" };
  });
  const input = Array.from({ length: 1000 }, (_, i) => String(i));
  const result = classifyPaths(input);
  assert.equal(stat.mock.callCount(), 16);
  barrier.resolve();
  const kinds = await result;
  assert.equal(peak, 16);
  assert.equal(stat.mock.callCount(), input.length);
  assert.deepEqual(
    kinds,
    input.map((n) => (Number(n) % 2 ? "file" : n === "4" ? "other" : "directory")),
  );
});

test("aborting a path batch stops scheduling and releases the caller before pending stats", async (t) => {
  const controller = new AbortController();
  const pending = Promise.withResolvers();
  const stat = t.mock.method(fs, "stat", () => pending.promise);
  const batch = classifyPaths(Array(1000).fill("remote"), { signal: controller.signal });
  controller.abort();
  await assert.rejects(batch, { name: "AbortError" });
  await assert.rejects(classifyPaths(["remote"], { signal: controller.signal }), {
    name: "AbortError",
  });
  pending.reject(new Error("delayed failure"));
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(stat.mock.callCount(), 16);
});
