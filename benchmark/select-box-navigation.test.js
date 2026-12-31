"use strict";

const assert = require("node:assert/strict");
const { test } = require("node:test");
const fs = require("node:fs");
const path = require("node:path");

const frame = () => new Promise(requestAnimationFrame);

function measure(samples) {
  const sorted = samples.toSorted((a, b) => a - b);
  const at = (fraction) => Number(sorted[Math.ceil(sorted.length * fraction) - 1].toFixed(3));
  return { p50: at(0.5), p95: at(0.95), max: at(1) };
}

function key(list, name) {
  list.dispatchEvent(new KeyboardEvent("keydown", { key: name, bubbles: true, cancelable: true }));
}

function checkActive(box, index) {
  const list = box.listElement;
  const row = list.querySelector('[role="option"].active');
  assert.ok(row && row === box.optionElements[index], "the keyboard choice must be mounted");
  assert.equal(list.getAttribute("aria-activedescendant"), row.id);
  const bounds = list.getBoundingClientRect();
  const rect = row.getBoundingClientRect();
  assert.ok(rect.height > 0 && rect.top >= bounds.top - 1 && rect.bottom <= bounds.bottom + 1);
  return row;
}

async function exercise(count) {
  const items = Array.from({ length: count }, (_, value) => ({ value, label: "Choice " + value }));
  const start = count - 4;
  const box = lumine.menu.createSelectBox({ items, value: start, ariaLabel: "Example choice" });
  box.element.style.cssText = "position:fixed;left:40px;top:15px";
  globalThis.attachToDOM(box.element);
  const open = [];
  const jump = [];
  const refresh = [];
  let maxMounted = 0;
  try {
    for (let i = 0; i < 10; i++) {
      box.setValue(start);
      box.focus();
      await frame();
      const before = performance.now();
      await box.open();
      checkActive(box, start);
      open.push(performance.now() - before);
      const list = box.listElement;
      maxMounted = Math.max(maxMounted, list.querySelectorAll('[role="option"]').length);
      await frame();
      const navigation = performance.now();
      key(list, "Home");
      const first = checkActive(box, 0);
      jump.push(performance.now() - navigation);
      const top = list.scrollTop;
      const next = items.map((item) => ({ ...item }));
      const update = performance.now();
      box.setItems(next, { value: start });
      box.setValue(start);
      assert.ok(checkActive(box, 0) === first, "retain navigation during a provider refresh");
      assert.equal(list.scrollTop, top);
      refresh.push(performance.now() - update);
      key(list, "Enter");
      assert.equal(box.value, 0);
      assert.ok(document.activeElement === box.element, "restore trigger focus");
    }
    return {
      count,
      maxMounted,
      open: measure(open),
      jump: measure(jump),
      refresh: measure(refresh),
    };
  } finally {
    box.destroy();
  }
}

test(
  "open, navigate and refresh select boxes of different sizes",
  { timeout: 90000 },
  async (t) => {
    const style = document.head.appendChild(document.createElement("style"));
    t.after(() => style.remove());
    style.textContent = ["inputs.css", "select-box.css"]
      .map((name) =>
        fs.readFileSync(path.resolve(__dirname, "../static/lumine-ui/styles", name), "utf8"),
      )
      .join("\n");
    const rows = [];
    for (const count of [50, 200, 201, 512, 513, 5000]) rows.push(await exercise(count));
    console.log("SELECT_BOX_NAVIGATION=" + JSON.stringify(rows));
  },
);
