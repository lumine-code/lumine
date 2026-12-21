const SelectListWindow = require("../src/select-list-window");

// Compare the same public selection and layout operation, changing only the
// rendering policy. Time includes Etch scheduling and the final layout read.
describe("SelectList deep selection benchmark", () => {
  it("measures a jump into ten thousand mixed-height options", async () => {
    jasmine.useRealClock();
    const items = Array.from({ length: 10000 }, (_, i) => "File " + i);
    const needed = spyOn(SelectListWindow, "needed");
    for (const windowed of [false, true]) {
      needed.and.callFake((count) => windowed && count > 512);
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
        jasmine.attachToDOM(list.getElement());
        await list.selectIndex(1);
        const start = performance.now();
        await list.selectItemById(items[9000]);
        const port = list.itemViewport;
        const selected = port.querySelector(".selected");
        const bounds = selected.getBoundingClientRect();
        const viewport = port.getBoundingClientRect();
        const revealMs = performance.now() - start;
        expect(selected.textContent).toBe(items[9000]);
        expect(bounds.bottom).toBeGreaterThan(viewport.top);
        expect(bounds.top).toBeLessThan(viewport.bottom);
        const mounted = port.querySelectorAll('[role="option"]').length;
        if (windowed) expect(mounted).toBeLessThan(160);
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
        expect(uncovered).toBe(0);
        console.log(
          "SELECT_LIST_WINDOW=" +
            JSON.stringify({
              windowed,
              revealMs,
              mounted,
              uncovered,
              p95: costs[Math.ceil(costs.length * 0.95) - 1],
            }),
        );
      } finally {
        await list.destroy();
      }
    }
  }, 30000);
});
