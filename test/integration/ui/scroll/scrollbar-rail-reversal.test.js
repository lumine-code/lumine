"use strict";

const assert = require("node:assert/strict");
const { test } = require("node:test");

for (const [axis, position, delta] of [
  ["vertical", "scrollTop", "deltaY"],
  ["horizontal", "scrollLeft", "deltaX"],
]) {
  test("consumes a reversal on the " + axis + " rail and chains only at the edge", async (t) => {
    lumine.config.set("core.smoothScrolling", true);
    lumine.config.set("core.wheelScrollDuration", 50);
    lumine.config.set("core.wheelScrollMultiplier", 1);
    const parent = document.createElement("div");
    parent.style.cssText = "position:fixed;left:-1000px;width:240px;height:140px;overflow:auto";
    const content = document.createElement("div");
    content.style.cssText = "width:600px;height:600px";
    const child = document.createElement("div");
    child.style.cssText = "width:120px;height:60px;overflow:auto;overscroll-behavior:auto";
    child.setAttribute("data-scroll-wheel", "");
    const rows = document.createElement("div");
    rows.style.cssText = "width:500px;height:500px";
    child.append(rows);
    content.append(child);
    parent.append(content);
    globalThis.attachToDOM(parent);
    const outer = lumine.scrollbars.attach(parent);
    const navigation = lumine.scrollbars.bindNavigation(parent, { wheel: true });
    const inner = lumine.scrollbars.attach(child);
    t.after(() => {
      inner.dispose();
      navigation.dispose();
      outer.dispose();
      parent.remove();
    });
    parent[position] = 10;
    child[position] = 100;
    for (let pass = 0; pass < 3; pass++) inner.write(inner.read());
    const start = child[position];
    const parentStart = parent[position];
    const pulse = (amount) => {
      const event = new WheelEvent("wheel", { bubbles: true, cancelable: true, [delta]: amount });
      inner[axis].thumb.dispatchEvent(event);
      assert.equal(event.defaultPrevented, true);
    };

    pulse(8);
    pulse(-8);
    assert.equal(navigation.active, false);
    await inner.wheelBinding.finished;
    assert.equal(child[position], start);
    assert.equal(parent[position], parentStart);

    child[position] = 0;
    pulse(-8);
    await navigation.finished;
    assert.equal(child[position], 0);
    assert.ok(Math.abs(parent[position] - (parentStart - 8)) <= 1);
  });
}
