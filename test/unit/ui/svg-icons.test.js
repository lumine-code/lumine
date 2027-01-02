"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { test } = require("node:test");
const IconRegistry = require("../../../src/ui/icons/icon-registry");

test("only SVG requests load the built-in drawings, independently of providers", (t) => {
  const icons = new IconRegistry();
  t.after(() => icons.destroy());
  const catalog = require.resolve("../../../src/ui/icons/svg-icons");
  const provider = t.mock.fn(() => null);
  icons.addProvider({ iconFor: provider });
  assert.deepEqual(icons.iconFor({ name: "plus" }).classes, ["icon-plus"]);
  assert.equal(require.cache[catalog], undefined);
  assert.equal(icons.hasSvg("plus"), true);
  assert.equal(icons.hasSvg("icon-plus"), false);
  const plus = icons.getSvgData("plus");
  assert.equal(provider.mock.callCount(), 1);
  assert.equal(plus.d, "M3 8h10M8 3v10");
  assert.ok(Object.isFrozen(plus));
  assert.ok(Object.isFrozen(plus.attributes));
  assert.equal(plus.attributes["stroke-width"], "1.25");
  assert.equal(icons.getSvgData("more").attributes["stroke-width"], "2");
  icons.clear();
  assert.equal(icons.getSvgData("plus"), plus);
});

test("the SVG catalog accepts only exact names", (t) => {
  const icons = new IconRegistry();
  t.after(() => icons.destroy());
  for (const name of ["", "PLUS", "__proto__", "constructor", null, ["plus"], { path: "M0 0" }]) {
    assert.equal(icons.hasSvg(name), false);
    assert.throws(() => icons.getSvgData(name), TypeError);
    assert.throws(() => icons.createSvg(name), /SVG icon name/);
  }
});

test("the public SVG list matches the guide and can be filtered without changing the catalog", (t) => {
  const icons = new IconRegistry();
  t.after(() => icons.destroy());
  const guide = fs.readFileSync(path.join(__dirname, "../../../docs/svg-icons.md"), "utf8");
  const rows = guide
    .split("## Catalog")[1]
    .split("\n")
    .filter((line) => line.startsWith("|"));
  const names = rows.flatMap((row) => Array.from(row.matchAll(/`([^`]+)`/g), (match) => match[1]));
  const list = icons.getSvgNames();
  assert.deepEqual(list, names.sort());
  assert.equal(new Set(list).size, list.length);
  for (const name of list) assert.ok(icons.hasSvg(name), name);
  list.pop();
  assert.deepEqual(icons.getSvgNames(), names);
});
