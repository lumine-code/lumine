"use strict";

const assert = require("node:assert/strict");
const { test } = require("node:test");
const path = require("node:path");
const { relativize } = require("../../../src/git/repository-paths");

test("a case-insensitive alias with an expanding lowercase spelling preserves the suffix", () => {
  const short = path.resolve("\u0130zmir");
  const long = path.resolve("i\u0307zmir");
  for (const [fileRoot, alias] of [
    [short, long],
    [long, short],
  ]) {
    const file = path.join(fileRoot, "d", "UP.py");
    assert.equal(relativize(file, [alias], true), "d/UP.py");
    assert.equal(relativize(fileRoot, [alias], true), "");
    assert.equal(relativize(file, [fileRoot], true), "d/UP.py");
  }
});

test("repeated status queries reuse absolute paths but see changing aliases and case rules", (t) => {
  const root = path.resolve("status-queries");
  const child = path.join(root, "Work");
  const file = path.join(child, "File.JS");
  const aliases = new Set([root]);
  const resolve = t.mock.method(path, "resolve");
  for (let i = 0; i < 10; i++) assert.equal(relativize(file, aliases, true), "Work/File.JS");
  assert.ok(resolve.mock.callCount() <= 2, "resolve the root and file at most once");

  aliases.add(child);
  assert.equal(relativize(file, aliases, true), "File.JS");
  aliases.delete(child);
  assert.equal(relativize(file, aliases, true), "Work/File.JS");
  aliases.clear();
  aliases.add(path.join(root, "work"));
  assert.equal(relativize(file, aliases, true), "File.JS");
  const outside = process.platform === "win32" ? "File.JS" : file;
  assert.equal(relativize(file, aliases, false), outside);
});

test("relative aliases are resolved again when the current directory changes", (t) => {
  const first = path.resolve("first");
  const second = path.resolve("second");
  const file = path.join(first, "work", "a.txt");
  const original = path.resolve;
  let base = first;
  t.mock.method(path, "resolve", (...args) => original(base, ...args));
  assert.equal(relativize(file, ["work"]), "a.txt");
  base = second;
  assert.equal(relativize(file, ["work"]), file.split(path.sep).join("/"));
});

test("normalizes dot segments and respects separator boundaries, roots and relative inputs", () => {
  const root = path.resolve("repo");
  const other = path.resolve("repository", "x");
  const nested = root + path.sep + "nested" + path.sep + ".." + path.sep + "x";
  assert.equal(relativize(nested, [root]), "x");
  assert.equal(relativize(other, [root]), other.split(path.sep).join("/"));
  const drive = path.parse(root).root;
  assert.equal(relativize(path.join(drive, "x"), [drive]), "x");
  assert.equal(relativize("../x", [root]), "../x");
});
