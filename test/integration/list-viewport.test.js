const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const { ListGeometry, ListViewport } = require("lumine");

describe("List geometry and viewport", () => {
  it("matches a prefix-sum oracle after repeated, unordered remeasurements", () => {
    const geometry = new ListGeometry(257, 16);
    const sizes = Array(257).fill(16);
    for (let i = 0; i < 1000; i++) {
      const index = (i * 73) % 257;
      sizes[index] = 1 + ((i * 31) % 200) / 4;
      geometry.measure(index, sizes[index]);
    }
    let top = 0;
    for (const [index, height] of sizes.entries()) {
      assert.equal(geometry.offset(index), top);
      assert.equal(geometry.indexAt(top), index);
      assert.equal(geometry.indexAt(top + height - 0.01), index);
      top += height;
    }
    assert.equal(geometry.height, top);
  });

  it("keeps the same content anchored after rows above it resize, including during a glide", async () => {
    const port = document.createElement("div");
    port.style.cssText = "height:180px;width:280px;overflow:auto";
    attachToDOM(port);
    const list = new ListViewport(port, port, {
      estimate: 24,
      mount() {
        const el = document.createElement("div");
        el.style.height = "24px";
        return el;
      },
    });
    const motion = lumine.scrollbars.createPageScroller(port, {
      wheel: true,
      onScroll: list.refresh,
    });
    try {
      list.setItems(Array.from({ length: 5000 }, (_, i) => i));
      port.scrollTop = 2400;
      list.update();
      const row = list.elementAt(100);
      const initial = row.getBoundingClientRect().top;
      list.elementAt(97).style.height = "50px";
      await waitForFrames(() => list.geometry.size(97) === 50);
      assert.ok(Math.abs(row.getBoundingClientRect().top - initial) <= 1);
      lumine.config.set("editor.wheelScrollMultiplier", 1);
      const original = port.scrollTop;
      port.dispatchEvent(new WheelEvent("wheel", { deltaY: 100, cancelable: true }));
      list.elementAt(99).style.height = "44px";
      await motion.finished;
      await waitForFrames(() => list.geometry.size(99) === 44);
      assert.ok(Math.abs(port.scrollTop - (original + 100 + 20)) <= 1);
    } finally {
      motion.dispose();
      list.dispose();
      port.remove();
    }
  });

  it("tracks variable and fractional sizes across exact row boundaries", () => {
    const geometry = new ListGeometry(100000, 20);
    assert.deepEqual(geometry.range(100, 40), { start: 5, end: 7 });
    assert.equal(geometry.tree, undefined);
    geometry.measure(0, 30.5);
    geometry.measure(99500, 40);
    assert.equal(geometry.offset(99501), 99501 * 20 + 30.5);
    assert.equal(geometry.indexAt(30.5), 1);
    assert.equal(geometry.indexAt(30.499), 0);
    assert.equal(geometry.indexAt(geometry.height), 100000);
    const anchor = geometry.anchor(112.75);
    geometry.measure(0, 31.25);
    assert.equal(geometry.restore(anchor), 113.5);
    assert.deepEqual(new ListGeometry(0, 12).range(0, 10), { start: 0, end: 0 });
  });
  it("mounts only the requested window on replacement and resumes keyed anchoring", () => {
    const port = document.createElement("div");
    port.style.cssText = "height:200px;width:230px;overflow:auto";
    attachToDOM(port);
    const mounts = [];
    const viewport = new ListViewport(port, port, {
      estimate: 20,
      mount(item, index) {
        mounts.push(index);
        const element = document.createElement("div");
        element.style.height = "20px";
        element.textContent = item;
        return element;
      },
    });
    try {
      const rows = Array.from({ length: 2000 }, (_, i) => String(i));
      viewport.setItems(rows);
      mounts.length = 0;
      viewport.setItems(rows, { scrollTop: 20000 });
      assert.equal(port.scrollTop, 20000);
      assert.equal(viewport.elementAt(1000).textContent, "1000");
      assert.ok(mounts.every((index) => index >= 990 && index < 1020));
      viewport.setItems(["new", ...rows]);
      assert.equal(port.scrollTop, 20020);
      viewport.setItems(rows, { scrollTop: 0 });
      assert.equal(port.scrollTop, 0);
      assert.equal(viewport.elementAt(0).textContent, "0");
    } finally {
      viewport.dispose();
      port.remove();
    }
  });

  it("keeps a keyed anchor, overlapping nodes and interaction targets without retaining obsolete rows", () => {
    const port = document.createElement("div");
    port.style.cssText = "height:200px;width:230px;overflow:auto";
    attachToDOM(port);
    let live = 0;
    const viewport = new ListViewport(port, port, {
      estimate: 20,
      mount(item) {
        live++;
        const element = document.createElement("div");
        element.style.height = "20px";
        element.textContent = item;
        return { element, destroy: () => live-- };
      },
    });
    try {
      const rows = Array.from({ length: 10000 }, (_, i) => String(i));
      viewport.setItems(rows);
      const first = viewport.elementAt(0);
      first.setAttribute("data-context-menu-hover", "");
      port.scrollTop = 20000;
      viewport.update();
      assert.equal(viewport.elementAt(0), first);
      assert.equal(viewport.elementAt(1000).textContent, "1000");
      assert.ok(live < 40);
      viewport.setItems(["new", ...rows]);
      assert.ok(Math.abs(port.scrollTop - 20020) <= 1);
      const last = viewport.reveal(10000);
      assert.ok(last.getBoundingClientRect().bottom <= port.getBoundingClientRect().bottom + 1);
      assert.throws(() => viewport.setItems(["duplicate", "duplicate"]));
      viewport.setItems([]);
      assert.equal(live, 0);
      assert.equal(port.children.length, 0);
    } finally {
      viewport.dispose();
      port.remove();
    }
  });
});
