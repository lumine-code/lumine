const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const SelectListWindow = require("../src/ui/lists/select-list/select-list-window");

// Compare the same public selection and layout operation, changing only the
// rendering policy. Time includes Etch scheduling and the final layout read.
describe("SelectList deep selection benchmark", () => {
  it("measures a jump into ten thousand mixed-height options", { timeout: 30000 }, async (t) => {
    const items = Array.from({ length: 10000 }, (_, i) => "File " + i);
    const needed = t.mock.method(SelectListWindow, "needed", () => {});
    for (const windowed of [false, true]) {
      needed.mock.mockImplementation((count) => windowed && count > 512);
      const list = lumine.workspace.buildSelectList({
        items,
        renderItem(item, { index }) {
          const element = document.createElement("li");
          element.textContent = item;
          element.style.height = (index % 2 ? 24 : 36) + "px";
          return element;
        },
      });
      try {
        globalThis.attachToDOM(list.getElement());
        await list.selectIndex(1);
        const start = performance.now();
        await list.selectItemById(items[9000]);
        const port = list.itemViewport;
        const selected = port.querySelector(".selected");
        const bounds = selected.getBoundingClientRect();
        const viewport = port.getBoundingClientRect();
        const revealMs = performance.now() - start;
        assert.equal(selected.textContent, items[9000]);
        assert.ok(bounds.bottom > viewport.top);
        assert.ok(bounds.top < viewport.bottom);
        const mounted = port.querySelectorAll('[role="option"]').length;
        if (windowed) assert.ok(mounted < 160);
        const costs = [];
        let uncovered = 0;
        for (let i = 0; i < 120; i++) {
          const before = performance.now();
          list.setScrollTop(i * 1400);
          const midpoint = port.scrollTop + port.clientHeight / 2;
          const row = port.ownerDocument.elementFromPoint(
            viewport.left + 8,
            viewport.top + viewport.height / 2,
          );
          costs.push(performance.now() - before);
          if (!row?.closest('[role="option"]') || row.offsetTop > midpoint + 1) uncovered++;
        }
        costs.sort((a, b) => a - b);
        assert.equal(uncovered, 0);
        // A filled viewport can still jump backwards when estimated gaps
        // turn into real blocks. Track content at the middle of the port.
        const contentPosition = () => {
          const row = document
            .elementFromPoint(viewport.left + 8, viewport.top + viewport.height / 2)
            .closest('[role="option"]');
          const index = Number(row.textContent.slice("File ".length));
          return Math.floor(index / 2) * 60 + (index % 2) * 36 + port.scrollTop - row.offsetTop;
        };
        list.setScrollTop(200000);
        let previous = contentPosition();
        let maxDrift = 0;
        for (let i = 0; i < 160; i++) {
          list.setScrollTop(port.scrollTop - 15);
          const position = contentPosition();
          maxDrift = Math.max(maxDrift, Math.abs(position - previous + 15));
          previous = position;
        }
        assert.ok(maxDrift <= 1, `Unexpected movement of ${maxDrift}px`);
        console.log(
          "SELECT_LIST_WINDOW=" +
            JSON.stringify({
              windowed,
              revealMs,
              mounted,
              uncovered,
              maxDrift,
              p95: costs[Math.ceil(costs.length * 0.95) - 1],
              p99: costs[Math.ceil(costs.length * 0.99) - 1],
            }),
        );
      } finally {
        await list.destroy();
      }
    }
  });
});
