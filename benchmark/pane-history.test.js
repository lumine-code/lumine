"use strict";
const { test } = require("node:test");
const assert = require("node:assert/strict");

// Exercise the pane model without the size, style or focus costs of a mounted editor.
test("rebuild tab history and switch existing tabs without duplicate insertion", (t) => {
  const Pane = lumine.workspace.getActivePane().constructor;
  const output = [];
  for (const n of [60, 600, 2400, 10000]) {
    const items = Array.from({ length: n }, (_, i) => ({ i, canCopy: () => false }));
    const order = items.map((_, i) => (i * 31 + 1) % n);
    const target = order.map((i) => items[i]);
    assert.equal(new Set(order).size, n);
    const start = performance.now();
    const pane = new Pane({
      items,
      itemStackIndices: order,
      config: lumine.config,
      viewRegistry: lumine.views,
      applicationDelegate: lumine.applicationDelegate,
      notificationManager: lumine.notifications,
    });
    const createMs = performance.now() - start;
    t.after(() => {
      if (pane.isAlive()) pane.destroy();
    });
    const nSwitch = 360;
    const timings = [];
    // One warmup, then nine measured trials. Checks run outside each timed interval.
    for (let trial = 0; trial < 10; trial++) {
      pane.itemStack = [];
      const t0 = performance.now();
      pane.addItemsToStack(order);
      const t1 = performance.now();
      const duplicate = pane.addItems(target);
      const t2 = performance.now();
      assert.equal(duplicate.length, 0);
      assert.equal(pane.itemStack.length, n);
      assert(pane.itemStack.every((s, i) => s === target[i]));
      assert(pane.getItems().every((s, i) => s === items[i]));
      let changes = 0,
        lookups = 0;
      const listener = pane.onDidChangeActiveItem(() => changes++);
      const saved = pane.getActiveItemIndex;
      pane.getActiveItemIndex = function (...args) {
        lookups++;
        return saved.apply(this, args);
      };
      let switches;
      try {
        const before = performance.now();
        for (let j = 0; j < nSwitch; j++) pane.activateItem(items[n - 1 - ((j * 5) % 12)]);
        switches = performance.now() - before;
      } finally {
        delete pane.getActiveItemIndex;
        listener.dispose();
      }
      assert.equal(changes, nSwitch);
      assert.equal(pane.getItems().length, n);
      assert.equal(new Set(pane.itemStack).size, n);
      if (trial) timings.push({ stack: t1 - t0, batch: t2 - t1, switches, lookups });
    }
    output.push({ n, nSwitch, createMs, timings });
    pane.destroy();
  }
  console.log("PANE_HISTORY=" + JSON.stringify(output));
});
