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
      expect(geometry.offset(index)).toBe(top);
      expect(geometry.indexAt(top)).toBe(index);
      expect(geometry.indexAt(top + height - 0.01)).toBe(index);
      top += height;
    }
    expect(geometry.height).toBe(top);
  });

  it("keeps the same content anchored after rows above it resize, including during a glide", async () => {
    jasmine.useRealClock();
    const port = document.createElement("div");
    port.style.cssText = "height:180px;width:280px;overflow:auto";
    jasmine.attachToDOM(port);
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
      expect(row.getBoundingClientRect().top).toBeNear(initial);
      lumine.config.set("editor.wheelScrollMultiplier", 1);
      const original = port.scrollTop;
      port.dispatchEvent(new WheelEvent("wheel", { deltaY: 100, cancelable: true }));
      list.elementAt(99).style.height = "44px";
      await motion.finished;
      await waitForFrames(() => list.geometry.size(99) === 44);
      expect(port.scrollTop).toBeNear(original + 100 + 20);
    } finally {
      motion.dispose();
      list.dispose();
      port.remove();
    }
  });

  it("tracks variable and fractional sizes across exact row boundaries", () => {
    const geometry = new ListGeometry(100000, 20);
    expect(geometry.range(100, 40)).toEqual({ start: 5, end: 7 });
    expect(geometry.tree).toBeUndefined();
    geometry.measure(0, 30.5);
    geometry.measure(99500, 40);
    expect(geometry.offset(99501)).toBe(99501 * 20 + 30.5);
    expect(geometry.indexAt(30.5)).toBe(1);
    expect(geometry.indexAt(30.499)).toBe(0);
    expect(geometry.indexAt(geometry.height)).toBe(100000);
    const anchor = geometry.anchor(112.75);
    geometry.measure(0, 31.25);
    expect(geometry.restore(anchor)).toBe(113.5);
    expect(new ListGeometry(0, 12).range(0, 10)).toEqual({ start: 0, end: 0 });
  });
  it("keeps a keyed anchor, overlapping nodes and interaction targets without retaining obsolete rows", () => {
    const port = document.createElement("div");
    port.style.cssText = "height:200px;width:230px;overflow:auto";
    jasmine.attachToDOM(port);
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
      expect(viewport.elementAt(0)).toBe(first);
      expect(viewport.elementAt(1000).textContent).toBe("1000");
      expect(live).toBeLessThan(40);
      viewport.setItems(["new", ...rows]);
      expect(port.scrollTop).toBeNear(20020);
      const last = viewport.reveal(10000);
      expect(last.getBoundingClientRect().bottom).toBeLessThanOrEqual(
        port.getBoundingClientRect().bottom + 1,
      );
      expect(() => viewport.setItems(["duplicate", "duplicate"])).toThrow();
      viewport.setItems([]);
      expect(live).toBe(0);
      expect(port.children.length).toBe(0);
    } finally {
      viewport.dispose();
      port.remove();
    }
  });
});
