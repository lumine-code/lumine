"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { test } = require("node:test");
const IconRegistry = require("../../../src/ui/icons/icon-registry");

test("font lookups leave the outline catalog unloaded and static drawings bypass providers", (t) => {
  const icons = new IconRegistry();
  t.after(() => icons.destroy());
  const catalog = require.resolve("../../../src/ui/icons/svg-icons");
  const provider = t.mock.fn(() => null);
  icons.addProvider({ iconFor: provider });
  assert.deepEqual(icons.iconFor({ name: "plus" }).classes, ["icon-plus"]);
  assert.equal(require.cache[catalog], undefined);
  assert.equal(icons.has("plus"), true);
  assert.equal(icons.has("icon-plus"), false);
  const plus = icons.getData("plus", { set: "svg" });
  assert.equal(provider.mock.callCount(), 1);
  assert.equal(plus.d, "M3 8h10M8 3v10");
  assert.ok(Object.isFrozen(plus));
  assert.ok(Object.isFrozen(plus.attributes));
  assert.equal(plus.attributes["stroke-width"], "1.25");
  assert.equal(icons.getData("more").attributes["stroke-width"], "2");
  icons.clear();
  assert.equal(icons.getData("plus", { set: "svg" }), plus);
});

test("the built-in catalog accepts only exact names", (t) => {
  const icons = new IconRegistry();
  t.after(() => icons.destroy());
  assert.throws(() => icons.getNames("unknown"), TypeError);
  assert.throws(() => icons.getData("plus", { set: "unknown" }), TypeError);
  assert.throws(() => icons.getData("plus", { set: "atomicons" }), TypeError);
  assert.equal(icons.has("type-array", { set: "octicons" }), false);
  assert.equal(icons.has("type-array", { set: "atomicons" }), true);
  assert.equal(icons.has("plus", { set: "svg" }), true);
  assert.equal(icons.has("plus", { set: "octicons" }), true);
  assert.throws(() => icons.classNameFor("gear", { set: "svg" }), TypeError);
  for (const name of ["", "PLUS", "__proto__", "constructor", null, ["plus"], { path: "M0 0" }]) {
    assert.equal(icons.has(name), false);
    assert.throws(() => icons.getData(name), TypeError);
    assert.throws(() => icons.create(name), /icon name/);
  }
});

test("Atomicons keep their type names across static and provider lookups", (t) => {
  const icons = new IconRegistry();
  t.after(() => icons.destroy());
  const set = "atomicons";
  const names = icons.getNames(set);
  assert.deepEqual(
    names,
    icons.getNames().filter((name) => name.startsWith("type-")),
  );
  assert.ok(names.includes("type-function"));
  for (const name of names) {
    assert.ok(icons.has(name, { set }));
    assert.equal(icons.has(name, { set: "octicons" }), false);
    assert.equal(icons.getData(name, { set }), icons.getData(name));
    assert.equal(icons.classNameFor(name, { set }), `icon-${name}`);
    assert.deepEqual(icons.iconFor({ name, set }).classes, [`icon-${name}`]);
  }
  assert.throws(() => icons.getNames("symbols"), /atomicons/);
});

test("the three galleries share names and cover every bundled font class", (t) => {
  const icons = new IconRegistry();
  t.after(() => icons.destroy());
  const glyphs = [...icons.getNames("octicons"), ...icons.getNames("atomicons")];
  const css = fs.readFileSync(path.join(__dirname, "../../../static/icons/octicons.css"), "utf8");
  const classes = new Set(Array.from(css.matchAll(/\.icon-([\w-]+)::before/g), (m) => m[1]));
  assert.deepEqual(glyphs.sort(), [...classes].sort());
  const all = icons.getNames();
  assert.deepEqual(all, [...new Set([...glyphs, ...icons.getNames("svg")])].sort());
  assert.equal(new Set(all).size, all.length);
  for (const name of all) {
    const data = icons.getData(name);
    const descriptor = icons.iconFor({ name });
    assert.ok(Object.isFrozen(data) && Object.isFrozen(data.attributes));
    assert.equal(data.attributes["aria-hidden"], "true", name);
    if (classes.has(name)) {
      assert.equal(data.tag, "span");
      assert.equal(data.attributes.class, `icon icon-${name}`);
      assert.equal(data.d, null);
      assert.deepEqual(descriptor.classes, [`icon-${name}`]);
    } else {
      assert.equal(data.tag, "svg", name);
      assert.equal(descriptor.render, "svg", name);
      assert.ok(descriptor.svg.includes(data.d), name);
    }
  }
});

test("every shared name resolves independently of lookup order, overrides and cache invalidation", (t) => {
  const icons = new IconRegistry();
  t.after(() => icons.destroy());
  const shared = icons.getNames("svg").filter((name) => icons.has(name, { set: "octicons" }));
  assert.ok(shared.includes("search") && shared.includes("plus"));
  for (const name of shared) {
    const font = { name, set: "octicons" };
    const svg = { name, set: "svg" };
    assert.equal(icons.iconFor(svg).render, "svg");
    assert.equal(icons.iconFor(font).render, "classes");
    assert.equal(icons.iconFor({ name }).render, "classes");
    assert.equal(icons.getData(name).tag, "span");
    assert.equal(icons.getData(name, { set: "svg" }).tag, "svg");
    const first = icons.iconFor(svg);
    icons.invalidate({ names: [name] });
    assert.equal(icons.iconFor({ name }).render, "classes");
    assert.notEqual(icons.iconFor(svg), first);
    assert.equal(icons.iconFor(svg).render, "svg");
  }
  const override = icons.defineNames({ search: null });
  assert.equal(icons.iconFor({ name: "search" }).render, "none");
  assert.equal(icons.iconFor({ name: "search", set: "octicons" }).render, "classes");
  assert.equal(icons.iconFor({ name: "search", set: "svg" }).render, "svg");
  assert.equal(icons.iconFor({ name: "search", set: "atomicons" }).render, "none");
  override.dispose();
});

test("the public SVG list matches the guide and can be filtered without changing the catalog", (t) => {
  const icons = new IconRegistry();
  t.after(() => icons.destroy());
  const guide = fs.readFileSync(path.join(__dirname, "../../../docs/icons.md"), "utf8");
  const rows = guide
    .split("## SVG names")[1]
    .split("\n")
    .filter((line) => line.startsWith("|"));
  const names = rows.flatMap((row) => Array.from(row.matchAll(/`([^`]+)`/g), (match) => match[1]));
  const list = icons.getNames("svg");
  assert.deepEqual(list, names.sort());
  assert.equal(new Set(list).size, list.length);
  for (const name of list) assert.ok(icons.has(name, { set: "svg" }), name);
  list.pop();
  assert.deepEqual(icons.getNames("svg"), names);
});
