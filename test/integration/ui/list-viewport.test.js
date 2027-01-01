const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const { ListGeometry, ListViewport } = require("lumine");

describe("List geometry and viewport", () => {
  function longList(t) {
    const port = document.createElement("div");
    port.style.cssText = "width:320px;height:200px;box-sizing:border-box;overflow:auto";
    const body = document.createElement("div");
    const header = document.createElement("div");
    header.style.height = "30px";
    port.append(header, body);
    attachToDOM(port);
    const rendered = t.mock.fn();
    const list = new ListViewport(port, body, {
      estimate: 20,
      afterRender: rendered,
      mount(item) {
        const row = document.createElement("div");
        row.style.height = "20px";
        const rebind = (value) => (row.textContent = String(value));
        rebind(item);
        return { element: row, rebind };
      },
    });
    t.after(() => {
      list.dispose();
      port.remove();
    });
    const items = Array.from({ length: 5000 }, (_, i) => i);
    list.setItems(items, { scrollTop: 20035 });
    return { list, items, port, body, rendered };
  }

  it("retains a scrolled window through a hidden dock resize and a late scroll event", async (t) => {
    const { port, list, rendered } = longList(t);
    const row = list.elementAt(1000);
    const position = row.getBoundingClientRect().top;
    let height;
    const observer = new ResizeObserver(() => (height = port.clientHeight));
    observer.observe(port);
    t.after(() => observer.disconnect());
    await waitForFrames(() => height === 200);
    const count = rendered.mock.callCount();
    port.style.display = "none";
    await waitForFrames(() => height === 0);
    port.dispatchEvent(new Event("scroll"));
    assert.equal(rendered.mock.callCount(), count);
    assert.ok(list.elementAt(1000) === row);
    port.style.display = "";
    await waitForFrames(() => height === 200);
    assert.equal(port.scrollTop, 20035);
    assert.equal(row.getBoundingClientRect().top, position);
    assert.ok(list.elementAt(1000) === row);
  });

  it("keeps a keyed anchor across hidden updates and honors a later explicit jump", async (t) => {
    const { port, list, items } = longList(t);
    const row = list.elementAt(1000);
    const position = row.getBoundingClientRect().top;
    port.style.display = "none";
    list.setItems([-1, ...items]);
    list.setItems([-2, -1, ...items]);
    port.style.display = "";
    await waitForFrames(() => port.scrollTop === 20075);
    assert.ok(list.elementAt(1002) === row);
    assert.equal(row.getBoundingClientRect().top, position);
    port.style.display = "none";
    list.setItems(items, { scrollTop: 30030 });
    list.setItems(items, { preserve: false });
    port.style.display = "";
    await waitForFrames(() => port.scrollTop === 0);
    assert.equal(list.elementAt(0).textContent, "0");
  });

  it("reveals content above a horizontal overlay without remounting visible rows", (t) => {
    const { port, body, list, rendered } = longList(t);
    body.style.width = "600px";
    port.style.scrollbarWidth = "none";
    port.style.paddingBottom = "14px";
    t.mock.method(lumine.scrollbars, "getGeometry", () => ({ scrollEndInset: 14 }));
    const count = rendered.mock.callCount();
    const row = list.elementAt(1009);
    assert.ok(list.reveal(1009) === row);
    assert.equal(port.scrollTop, 20044);
    assert.ok(list.reveal(1009) === row);
    assert.equal(rendered.mock.callCount(), count);
    const last = list.reveal(4999);
    const edge = port.getBoundingClientRect().top + port.clientTop + port.clientHeight - 14;
    assert.ok(Math.abs(last.getBoundingClientRect().bottom - edge) <= 1);
    assert.ok(list.start <= 4990 && list.end === 5000);
  });

  for (const height of [20, 166]) {
    it(`keeps a distant reveal visible when scroll precedes measurement of ${height}px rows`, async (t) => {
      const port = document.createElement("div");
      port.style.cssText = "width:320px;height:660px;overflow:auto";
      const header = document.createElement("div");
      header.style.height = "54px";
      const body = document.createElement("div");
      port.append(header, body);
      attachToDOM(port);
      const list = new ListViewport(port, body, {
        estimate: 44,
        mount(index) {
          const element = document.createElement("div");
          element.style.height = height + (index % 4) * 3 + "px";
          element.textContent = String(index);
          return element;
        },
      });
      t.after(() => {
        list.dispose();
        port.remove();
      });
      const frame = () => new Promise(requestAnimationFrame);
      list.setItems(Array.from({ length: 3000 }, (_, index) => index));
      await frame();
      await frame();
      for (const index of [450, 182, 780, 1, 2999, 450, 98, 470]) {
        const element = list.reveal(index);
        function verify() {
          assert.ok(element.isConnected && list.elementAt(index) === element, "lost " + index);
          const bounds = port.getBoundingClientRect();
          const rect = element.getBoundingClientRect();
          assert.ok(rect.top >= bounds.top - 1, "above viewport " + index);
          assert.ok(rect.bottom <= bounds.top + port.clientHeight + 1, "below viewport " + index);
          assert.ok(body.childElementCount < 120);
        }
        verify();
        port.dispatchEvent(new Event("scroll"));
        verify();
        await frame();
        verify();
        await frame();
        await frame();
        verify();
      }
    });
  }

  it("keeps a measured window and its inset through a hidden refresh with the same keys", async (t) => {
    const port = document.createElement("div");
    port.style.cssText = "width:550px;height:474px;overflow:auto";
    const header = document.createElement("div");
    header.style.height = "213.90625px";
    const body = document.createElement("div");
    port.append(header, body);
    attachToDOM(port);
    const wheel = lumine.scrollbars.bindNavigation(port, { wheel: true });
    const list = new ListViewport(port, body, {
      estimate: 44,
      key: (item) => item.key,
      mount(item) {
        const element = document.createElement("div");
        element.style.height = "38.390625px";
        const rebind = ({ label }) => (element.textContent = label);
        rebind(item);
        return { element, rebind };
      },
    });
    t.after(() => {
      list.dispose();
      wheel.dispose();
      port.remove();
    });
    const items = (value) => Array.from({ length: 900 }, (_, key) => ({ key, label: value + key }));
    const frame = () => new Promise(requestAnimationFrame);
    list.setItems(items("old"));
    await frame();
    await frame();
    list.reveal(702);
    await frame();
    await frame();
    const scrollTop = port.scrollTop;
    const index = list.geometry.indexAt(scrollTop - list.origin);
    const row = list.elementAt(index);
    const top = row.getBoundingClientRect().top;
    assert.ok(index > 670 && index <= 702);
    port.style.display = "none";
    await frame();
    await frame();
    port.style.display = "";
    await frame();
    list.setItems(items("updated"));
    for (let i = 0; i < 4; i++) {
      assert.ok(row === list.elementAt(index));
      assert.equal(row.textContent, "updated" + index);
      assert.ok(Math.abs(row.getBoundingClientRect().top - top) <= 1, "row drift on frame " + i);
      assert.ok(Math.abs(port.scrollTop - scrollTop) <= 1, "scroll drift on frame " + i);
      await frame();
    }
    // A real navigation still overrides the retained window.
    list.setItems(items("jumped"), { scrollTop: 0 });
    assert.equal(port.scrollTop, 0);
    assert.equal(list.elementAt(0).textContent, "jumped0");
    assert.equal(row.isConnected, false);
  });

  it("inserts new runs together on both sides of retained list rows", (t) => {
    const port = document.createElement("div");
    port.style.cssText = "width:320px;height:240px;overflow:auto";
    attachToDOM(port);
    const list = new ListViewport(port, port, {
      estimate: 24,
      mount(item) {
        const row = document.createElement("div");
        row.style.height = "24px";
        row.textContent = String(item);
        return row;
      },
    });
    const observer = new MutationObserver(() => {});
    t.after(() => {
      observer.disconnect();
      list.dispose();
      port.remove();
    });
    list.setItems(
      Array.from({ length: 1000 }, (_, i) => i),
      { scrollTop: 2400 },
    );
    const kept = list.elementAt(105);
    observer.observe(port, { childList: true });
    for (const row of [112, 100]) {
      port.scrollTop = row * 24;
      list.update();
      const additions = observer.takeRecords().filter((r) => r.addedNodes.length);
      assert.equal(additions.length, 1);
      assert.equal(additions[0].addedNodes.length, 12);
      assert.ok(list.elementAt(105) === kept, "Scroll replaced a retained row");
      assert.ok(kept.isConnected);
      assert.deepEqual(
        [...port.children]
          .filter((el) => !el.hasAttribute("aria-hidden"))
          .map((el) => Number(el.textContent)),
        Array.from({ length: list.end - list.start }, (_, i) => list.start + i),
      );
    }
  });

  it("publishes a distant reveal in one insertion and keeps a focused row in place", async (t) => {
    const { port, body, list } = longList(t);
    const kept = list.elementAt(1000);
    kept.tabIndex = -1;
    kept.focus({ preventScroll: true });
    const observer = new MutationObserver(() => {});
    observer.observe(body, { childList: true });
    t.after(() => observer.disconnect());
    const selected = list.reveal(4300);
    const changes = observer.takeRecords();
    const added = changes.filter(({ addedNodes }) =>
      Array.from(addedNodes).some((row) => row === selected || row.textContent),
    );
    assert.equal(added.length, 1);
    assert.ok(added[0].addedNodes.length > 1);
    assert.ok(
      !changes.some((change) => Array.from(change.removedNodes).includes(kept)),
      "Focus owner detached",
    );
    const check = () => {
      assert.ok(document.activeElement === kept, "Moving the list lost focus");
      assert.ok(list.elementAt(4300) === selected, "Replaced the requested row");
      const rect = selected.getBoundingClientRect();
      const bounds = port.getBoundingClientRect();
      assert.ok(rect.height > 0 && rect.top >= bounds.top && rect.bottom <= bounds.bottom);
    };
    check();
    port.dispatchEvent(new Event("scroll"));
    check();
    await new Promise(requestAnimationFrame);
    check();
  });

  it("skips layout reads on scroll when the full list is mounted", (t) => {
    const port = document.createElement("div");
    const body = document.createElement("div");
    port.append(body);
    attachToDOM(port);
    const list = new ListViewport(port, body, { mount: () => document.createElement("div") });
    t.after(() => {
      list.dispose();
      port.remove();
    });
    list.setItems([1, 2, 3]);
    const offset = t.mock.getter(port, "scrollTop");
    const height = t.mock.getter(port, "clientHeight");
    const rect = t.mock.method(body, "getBoundingClientRect");
    port.dispatchEvent(new Event("scroll"));
    assert.equal(offset.mock.callCount(), 0);
    assert.equal(height.mock.callCount(), 0);
    assert.equal(rect.mock.callCount(), 0);
  });

  it("respects a new scroll between mounting and the first visible resize", (t) => {
    const { port, list, items } = longList(t);
    port.style.display = "none";
    list.setItems(items, { scrollTop: 0 });
    port.style.display = "";
    port.scrollTop = 50000;
    list.update();
    assert.equal(port.scrollTop, 50000);
    assert.ok(list.elementAt(2499)?.isConnected);
  });

  it("follows a zero-height flex box that still has a native scroll range", (t) => {
    const { port, list } = longList(t);
    port.style.height = "0";
    assert.equal(port.clientHeight, 0);
    port.scrollTop = port.scrollHeight;
    list.update();
    assert.ok(list.elementAt(4999)?.isConnected);
    port.scrollTop = 0;
    list.update();
    assert.ok(list.elementAt(0)?.isConnected);
  });

  it("trims a fully mounted list when its popup receives a height constraint", (t) => {
    const { port, list, items } = longList(t);
    port.style.height = "120000px";
    list.update();
    assert.equal(list.mounted.size, items.length);
    port.style.height = "200px";
    list.update();
    assert.ok(list.mounted.size < 40);
    assert.equal(list.elementAt(0).textContent, "0");
    const row = list.reveal(4350);
    assert.equal(row.textContent, "4350");
    assert.ok(row.isConnected && list.mounted.size < 40);
  });

  it("keeps both ends of a short scan mounted after reversing without enlarging the window", (t) => {
    const DOMWheelScroll = require("../../../src/ui/scroll/dom-wheel-scroll");
    const wheel = { native: true, active: true, largestDelta: 170, distance: 5000 };
    t.mock.method(DOMWheelScroll, "forPort", () => wheel);
    const port = document.createElement("div");
    port.style.cssText = "width:320px;height:520px;overflow:auto";
    attachToDOM(port);
    let mounts = 0;
    const list = new ListViewport(port, port, {
      estimate: 24,
      mount() {
        mounts++;
        const row = document.createElement("div");
        row.style.height = "24px";
        return row;
      },
    });
    t.after(() => {
      list.dispose();
      port.remove();
    });
    const move = (row) => {
      port.scrollTop = row * 24;
      list.update();
      assert.ok(list.start <= row && list.end > row + 21);
    };
    list.setItems(
      Array.from({ length: 5000 }, (_, i) => i),
      { scrollTop: 7200 },
    );
    const size = list.mounted.size;
    const first = list.elementAt(300);
    move(348);
    move(300);
    const afterTurn = mounts;
    for (let i = 0; i < 5; i++) {
      move(348);
      move(300);
    }
    assert.equal(mounts, afterTurn);
    assert.equal(list.mounted.size, size);
    assert.equal(list.elementAt(300), first);
    // With less than a screen of usable margin, keep the full refill.
    wheel.largestDelta = 80;
    list.update(true);
    const start = list.start;
    move(318);
    assert.ok(list.start > start);
    move(300);
    assert.equal(list.start, start);
    wheel.largestDelta = 170;
    move(4500);
    assert.equal(first.isConnected, false);
    move(50);
    assert.equal(list.start, 0);
  });

  it("spends the existing reserve on small native gestures and bounds coalesced pulses", (t) => {
    const DOMWheelScroll = require("../../../src/ui/scroll/dom-wheel-scroll");
    const wheel = { active: true, native: true, largestDelta: 100, distance: 100 };
    const port = document.createElement("div");
    t.mock.method(DOMWheelScroll, "forPort", () => wheel);
    const margins = () => ListViewport.scrollMargins(port, 520, 24, 22);
    assert.equal(margins().margin, 22);
    assert.ok(margins().reserve < 22 - Math.ceil(100 / 24));
    wheel.distance = 500;
    assert.ok(margins().margin > 22);
    assert.ok(margins().margin <= 44);
    wheel.largestDelta = wheel.distance = 10000;
    assert.deepEqual(margins(), { margin: 66, reserve: 29 });
    wheel.largestDelta = 260;
    wheel.distance = 1040;
    wheel.elapsed = 24;
    assert.deepEqual(margins(), { margin: 88, reserve: 66 });
    wheel.elapsed = 120;
    assert.deepEqual(margins(), { margin: 66, reserve: 29 });
    wheel.active = false;
    assert.deepEqual(margins(), { margin: 22, reserve: 0 });
  });

  it("refills a moving list early and keeps its working set bounded across reversals", () => {
    const port = document.createElement("div");
    port.style.cssText = "width:320px;height:240px;overflow:auto";
    attachToDOM(port);
    const motion = lumine.scrollbars.createPageScroller(port, { wheel: true });
    const list = new ListViewport(port, port, {
      estimate: 24,
      mount() {
        const row = document.createElement("div");
        row.style.height = "24px";
        return row;
      },
    });
    try {
      list.setItems(
        Array.from({ length: 5000 }, (_, i) => i),
        { scrollTop: 2400 },
      );
      const current = list.elementAt(100);
      const initialEnd = list.end;
      port.dispatchEvent(new WheelEvent("wheel", { deltaY: 100, bubbles: true, cancelable: true }));
      assert.equal(motion.active, true);
      list.update(false, 2400 + 24);
      assert.ok(list.end > initialEnd);
      assert.ok(list.mounted.size <= 50);
      const end = list.end;
      list.update(false, 2400 - 24);
      assert.equal(list.end, end);
      assert.equal(list.elementAt(100), current);
      motion.interrupt();
      assert.deepEqual(ListViewport.scrollMargins(port, 240, 24, 8), { margin: 8, reserve: 0 });
    } finally {
      motion.dispose();
      list.dispose();
      port.remove();
    }
  });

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

  it("keeps measured rows in the first window when a small estimate correction still covers the port", async (t) => {
    const port = document.createElement("div");
    port.style.cssText = "width:320px;height:520px;overflow:auto";
    const body = document.createElement("div");
    port.append(body);
    attachToDOM(port);
    let mounts = 0;
    const list = new ListViewport(port, body, {
      estimate: 26,
      margin: 12,
      mount(item) {
        mounts++;
        const row = document.createElement("div");
        row.style.height = "24px";
        row.textContent = item;
        return row;
      },
    });
    t.after(() => {
      list.dispose();
      port.remove();
    });
    list.setItems(Array.from({ length: 600 }, (_, i) => String(i)));
    const first = list.end;
    assert.ok(first * 24 > port.clientHeight);
    await waitForFrames(() => list.geometry.size(first - 1) === 24);
    assert.equal(mounts, first, "no spare rows mounted in a nested resize delivery");
    assert.equal(list.end, first);
    assert.equal(port.scrollHeight, first * 24 + (600 - first) * 26);
    // A forced reconciliation still runs afterRender and can pin a distant
    // row. It must not extend an unchanged group at either edge.
    const windows = [];
    list.afterRender = (indices) => windows.push(Array.from(indices));
    list.update(true);
    assert.equal(mounts, first, "a refresh extended a measured group");
    assert.equal(windows[0].length, first);
    assert.ok(list.ensure(180).isConnected);
    assert.deepEqual(windows[1], windows[0].concat(180));
    list.update(true);
    assert.deepEqual(windows[2], windows[0]);
    assert.equal(list.elementAt(180), undefined);
    assert.equal(mounts, first + 1);
    port.style.height = "600px";
    list.update(true);
    assert.ok(list.end > first, "a larger viewport receives its full margin");
    port.scrollTop = port.scrollHeight;
    list.update();
    await waitForFrames(() => list.geometry.size(599) === 24);
    const bottom = list.elementAt(599).getBoundingClientRect().bottom;
    assert.ok(Math.abs(bottom - port.getBoundingClientRect().bottom) <= 1);
  });

  it("keeps enough spare rows when a local editor grows inside a measured list", async (t) => {
    const port = document.createElement("div"),
      body = document.createElement("div");
    port.style.cssText = "width:320px;height:520px;overflow:auto";
    port.append(body);
    attachToDOM(port);
    let mounts = 0;
    const list = new ListViewport(port, body, {
      estimate: 26,
      margin: 12,
      mount(item) {
        mounts++;
        const row = document.createElement("div");
        row.style.height = "24px";
        row.textContent = item;
        return row;
      },
    });
    t.after(() => list.dispose());
    list.setItems(Array.from({ length: 600 }, (_, i) => i));
    const first = list.end;
    await waitForFrames(function measuredInitialWindow() {
      return list.geometry.size(first - 1) === 24;
    });
    assert.equal(mounts, first);
    list.elementAt(5).style.height = "30px";
    await waitForFrames(function measuredEditor() {
      return list.geometry.size(5) === 30;
    });
    assert.equal(mounts, first, "an input mounted more spare rows during resize delivery");
    assert.equal(port.scrollHeight, first * 24 + 6 + (600 - first) * 26);
    assert.ok(list.elementAt(5).isConnected);
    const before = list.elementAt(10).getBoundingClientRect().top;
    port.scrollTop = 280;
    list.update();
    await waitForFrames(function reachedUnmeasuredRows() {
      return list.end > first;
    });
    assert.ok(Math.abs(list.elementAt(10).getBoundingClientRect().top - before + 280) <= 1);
  });

  it("stops scroll and resize deliveries while a covered list keeps its layout", async (t) => {
    const port = document.createElement("div");
    port.style.cssText = "width:320px;height:260px;overflow:auto";
    attachToDOM(port);
    let mounted = 0;
    const list = new ListViewport(port, port, {
      estimate: 26,
      mount(item) {
        mounted++;
        const row = document.createElement("div");
        row.textContent = item;
        row.style.height = "26px";
        return { element: row, rebind() {} };
      },
    });
    t.after(() => list.dispose());
    const items = Array.from({ length: 1000 }, (_, i) => i);
    list.setItems(items);
    assert.ok(port.clientHeight > 0 && list.elementAt(0));
    const count = mounted,
      row = list.elementAt(0);
    list.pauseObservation();
    list.pauseObservation();
    row.style.height = "50px";
    port.scrollTop = 6000;
    port.dispatchEvent(new Event("scroll"));
    await new Promise(requestAnimationFrame);
    await new Promise(requestAnimationFrame);
    assert.equal(mounted, count);
    assert.ok(list.elementAt(0) === row);
    assert.equal(list.geometry.size(0), 26);
    port.scrollTop = 0;
    list.setItems(items);
    await waitForFrames(() => list.geometry.size(0) === 50);
    assert.ok(list.elementAt(0) === row);
    port.scrollTop = port.scrollHeight;
    port.dispatchEvent(new Event("scroll"));
    await waitForFrames(() => list.elementAt(999)?.isConnected);
    list.pauseObservation();
    list.dispose();
    port.dispatchEvent(new Event("scroll"));
    assert.equal(list.mounted.size, 0);
  });

  it("ignores an earlier resize delivery after resuming in the same window", (t) => {
    const callbacks = [];
    const Original = window.ResizeObserver;
    t.mock.method(window, "ResizeObserver", function (callback) {
      callbacks.push(callback);
      return new Original(callback);
    });
    const { list, items } = longList(t);
    const old = callbacks.at(-1);
    const row = list.elementAt(1000);
    list.pauseObservation();
    list.setItems(items);
    const current = callbacks.at(-1);
    assert.ok(old && current && old !== current);
    const entry = (height) => [{ target: row, borderBoxSize: [{ blockSize: height }] }];
    current(entry(27));
    old(entry(160));
    assert.equal(list.geometry.size(1000), 27);
    assert.ok(list.elementAt(1000) === row);
  });

  it("keeps an active editor and the viewport still across a reorder behind the first row", async (t) => {
    const port = document.createElement("div");
    port.style.cssText = "width:330px;height:220px;overflow:auto";
    attachToDOM(port);
    const list = new ListViewport(port, port, {
      estimate: 25,
      threshold: 120,
      mount(item) {
        const row = document.createElement("div");
        row.style.cssText = "height:25px;width:960px";
        const field = document.createElement("input");
        field.style.marginLeft = "645px";
        field.value = "item " + item;
        row.append(field);
        return { element: row, rebind() {} };
      },
    });
    t.after(() => list.dispose());
    const keys = Array.from({ length: 110 }, (_, i) => i);
    list.setItems(keys);
    assert.ok(port.clientHeight > 0 && port.scrollHeight > port.clientHeight * 5);
    const field = list.elementAt(80).firstElementChild;
    const blur = t.mock.fn();
    field.addEventListener("blur", blur);
    field.focus({ preventScroll: true });
    field.setSelectionRange(1, 4, "backward");
    port.scrollLeft = 150;
    assert.equal(port.scrollLeft, 150);
    assert.equal(port.scrollTop, 0);
    const next = keys.slice();
    next.splice(50, 0, ...next.splice(80, 1));
    const move = t.mock.method(port, "moveBefore");
    list.setItems(next);
    await new Promise(requestAnimationFrame);
    await new Promise(requestAnimationFrame);
    assert.ok(field === document.activeElement && list.elementAt(50).contains(field));
    assert.equal(move.mock.callCount(), 1);
    assert.equal(blur.mock.callCount(), 0);
    assert.deepEqual(
      [field.selectionStart, field.selectionEnd, field.selectionDirection],
      [1, 4, "backward"],
    );
    assert.equal(port.scrollTop, 0);
    assert.equal(port.scrollLeft, 150);

    port.scrollTop = 153;
    const last = next.slice();
    last.splice(21, 0, ...last.splice(50, 1));
    list.setItems(last);
    await new Promise(requestAnimationFrame);
    assert.equal(port.scrollTop, 153);
    assert.equal(port.scrollLeft, 150);
    assert.ok(field === document.activeElement && list.elementAt(21).contains(field));
    assert.equal(blur.mock.callCount(), 0);
  });

  it("releases a large overestimate of the visible row count after the first measurement", async (t) => {
    const port = document.createElement("div");
    port.style.cssText = "width:320px;height:300px;overflow:auto";
    attachToDOM(port);
    const list = new ListViewport(port, port, {
      estimate: 3,
      mount() {
        const row = document.createElement("div");
        row.style.height = "60px";
        return row;
      },
    });
    t.after(() => {
      list.dispose();
      port.remove();
    });
    list.setItems(Array.from({ length: 600 }, (_, i) => i));
    assert.ok(list.end >= 100);
    await waitForFrames(() => list.geometry.size(0) === 60);
    assert.ok(list.end >= 5 && list.end <= 5 + list.margin);
  });

  it("replenishes the margin when measuring shorter rows would leave only one pixel to scroll", async (t) => {
    const port = document.createElement("div");
    port.style.cssText = "width:320px;height:199px;overflow:auto";
    attachToDOM(port);
    const list = new ListViewport(port, port, {
      estimate: 20,
      margin: 10,
      mount() {
        const row = document.createElement("div");
        row.style.height = "10px";
        return row;
      },
    });
    t.after(() => {
      list.dispose();
      port.remove();
    });
    list.setItems(Array.from({ length: 600 }, (_, i) => i));
    assert.equal(list.end, 20);
    await waitForFrames(() => list.geometry.size(19) === 10);
    assert.equal(list.end, 30);
    assert.ok(list.elementAt(29).isConnected);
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

  it("replaces measured heights without rebinding rows or losing the anchor below a header", () => {
    const port = document.createElement("div");
    port.style.cssText = "height:200px;width:280px;overflow:auto";
    const header = document.createElement("div");
    header.style.height = "36px";
    const body = document.createElement("div");
    port.append(header, body);
    attachToDOM(port);
    let height = 20;
    const shifts = [];
    const viewport = new ListViewport(port, body, {
      estimate: height,
      mount(index) {
        const element = document.createElement("button");
        element.style.cssText = `display:block;height:${height}px`;
        element.textContent = String(index);
        return element;
      },
      onAnchorChange: (delta) => shifts.push(delta),
    });
    try {
      const rows = Array.from({ length: 5000 }, (_, i) => i);
      viewport.setItems(rows, { scrollTop: 36 + 500 * 20 + 5 });
      const row = viewport.elementAt(500);
      row.focus({ preventScroll: true });
      const y = row.getBoundingClientRect().top;
      const previous = viewport.geometry;
      previous.measure(4200, 100);
      const positions = viewport.positions;
      height = 28;
      for (const entry of viewport.mounted.values()) entry.element.style.height = "28px";
      const next = new ListGeometry(rows.length, height);
      next.measure(30, 40);
      viewport.setGeometry(next);
      assert.equal(viewport.geometry, next);
      assert.equal(viewport.estimate, 28);
      assert.equal(viewport.geometry.size(4200), 28);
      assert.equal(viewport.positions, positions);
      assert.equal(viewport.elementAt(500), row);
      assert.equal(document.activeElement, row);
      assert.equal(row.getBoundingClientRect().top, y);
      assert.deepEqual(shifts, [4012]);
      assert.equal(port.scrollTop, 36 + 500 * 28 + 12 + 5);
      assert.equal(port.scrollHeight, 36 + 5000 * 28 + 12);
      assert.throws(() => viewport.setGeometry(new ListGeometry(1, 42)), RangeError);
      assert.throws(() => viewport.setGeometry({ count: 5000 }), TypeError);
      assert.equal(viewport.geometry, next);
      assert.equal(port.scrollTop, 36 + 500 * 28 + 12 + 5);
      viewport.setItems([]);
      viewport.setGeometry(new ListGeometry(0, 18));
      assert.equal(viewport.geometry.height, 0);
      assert.equal(port.scrollTop, 0);
    } finally {
      viewport.dispose();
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
  it("retains measurements while rebinding updated data in the same key order", () => {
    const port = document.createElement("div");
    port.style.cssText = "height:200px;width:230px;overflow:auto";
    attachToDOM(port);
    let reads = 0;
    const viewport = new ListViewport(port, port, {
      estimate: 20,
      key(item) {
        reads++;
        return item.id;
      },
      mount(item) {
        const element = document.createElement("button");
        const rebind = (row) => {
          element.textContent = row.name;
          element.onclick = () => row.select();
        };
        rebind(item);
        return { element, rebind };
      },
    });
    try {
      let selected;
      const rows = Array.from({ length: 10000 }, (_, id) => ({
        id,
        name: "original",
        select() {
          selected = "old";
        },
      }));
      viewport.setItems(rows);
      const { positions, geometry } = viewport;
      geometry.measure(2, 31.5);
      geometry.measure(8000, 29);
      const top = geometry.offset(500);
      viewport.setItems(rows, { scrollTop: top });
      const row = viewport.elementAt(500);
      row.focus({ preventScroll: true });
      const updated = rows.map(({ id }) => ({
        id,
        name: "updated " + id,
        select() {
          selected = id;
        },
      }));
      reads = 0;
      viewport.setItems(updated);
      assert.equal(reads, updated.length);
      assert.equal(viewport.positions, positions);
      assert.equal(viewport.geometry, geometry);
      assert.equal(geometry.size(8000), 29);
      assert.equal(geometry.size(2), 31.5);
      assert.ok(Math.abs(port.scrollTop - top) <= 1);
      assert.equal(viewport.elementAt(500), row);
      assert.equal(row.textContent, "updated 500");
      assert.equal(document.activeElement, row);
      row.click();
      assert.equal(selected, 500);
      viewport.setItems(updated, { preserve: false });
      assert.equal(port.scrollTop, 0);
    } finally {
      viewport.dispose();
      port.remove();
    }
  });

  it("validates changed keys before publication and transfers prefix and suffix heights", () => {
    const port = document.createElement("div");
    port.style.cssText = "height:200px;width:230px;overflow:auto";
    attachToDOM(port);
    const list = new ListViewport(port, port, {
      estimate: 20,
      mount: () => document.createElement("div"),
    });
    try {
      const rows = Array.from({ length: 1000 }, (_, i) => i);
      list.setItems(rows);
      const { geometry, positions } = list;
      geometry.measure(1, 21);
      geometry.measure(998, 20.25);
      geometry.measure(999, 25);
      const updated = rows.slice();
      updated[999] = 50;
      assert.throws(() => list.setItems(updated), /Duplicate list row key/);
      assert.equal(list.items, rows);
      assert.equal(list.positions, positions);
      assert.equal(list.geometry, geometry);
      updated[999] = 998;
      updated[998] = 999;
      list.setItems(updated);
      assert.notEqual(list.positions, positions);
      assert.equal(list.indexOf(999), 998);
      assert.equal(list.geometry.size(1), 21);
      assert.equal(list.geometry.size(998), 25);
      assert.equal(list.geometry.size(999), 20.25);
      list.setItems([]);
      assert.equal(list.indexOf(999), -1);
      assert.equal(list.geometry.height, 0);
    } finally {
      list.dispose();
      port.remove();
    }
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
