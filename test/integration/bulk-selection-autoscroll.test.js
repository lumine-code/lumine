const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
describe("bulk selection autoscroll", () => {
  let editor;

  beforeEach(async () => {
    editor = lumine.workspace.buildTextEditor({ autoHeight: false });
    editor.setText(Array.from({ length: 2001 }, (_, row) => `row ${row}`).join("\n"));
    const element = lumine.views.getView(editor);
    element.style.width = "600px";
    element.style.height = "300px";
    attachToDOM(element);
    await new Promise((resolve) => requestAnimationFrame(resolve));
    editor.component.updateSync();
  });

  afterEach(() => editor.destroy());

  for (const method of ["setSelectedBufferRanges", "setSelectedScreenRanges"]) {
    for (const policy of ["bulk", "disabled", "single"]) {
      it(`${method} preserves the final cursor and viewport with ${policy} selections`, async () => {
        const events = [];
        const lease = editor.onDidRequestAutoscroll((event) => events.push(event));
        let markerUpdates = 0;
        const markerLease = editor.selectionsMarkerLayer.onDidUpdate(() => markerUpdates++);
        const rows =
          policy === "single" ? [500] : Array.from({ length: 1000 }, (_, index) => index * 2);
        const options = { mode: "center", ...(policy === "disabled" ? { autoscroll: false } : {}) };
        try {
          editor[method](
            rows.map((row) => [
              [row, 0],
              [row, 0],
            ]),
            options,
          );
          assert.equal(markerUpdates, 1);
          await new Promise((resolve) => requestAnimationFrame(resolve));
          editor.component.updateSync();
          const visibleRows = editor.getVisibleRowRange();
          assert.deepEqual(editor.getCursorBufferPosition().toArray(), [rows.at(-1), 0]);
          assert.equal(editor.getSelections().length, rows.length);
          assert.ok(visibleRows[1] - visibleRows[0] < 100);
          assert.deepEqual(options, {
            mode: "center",
            ...(policy === "disabled" ? { autoscroll: false } : {}),
          });
          if (policy === "disabled") {
            assert.equal(events.length, 0);
            assert.equal(visibleRows[0], 0);
          } else {
            assert.equal(events.length, 1);
            assert.ok(visibleRows[0] <= rows.at(-1));
            assert.ok(visibleRows[1] >= rows.at(-1));
            assert.deepEqual(events[0].options.mode, [50, 50]);
          }
        } finally {
          lease.dispose();
          markerLease.dispose();
        }
      });
    }

    it(`${method} scrolls to the active reversed selection after overlapping ranges merge`, () => {
      const events = [];
      const lease = editor.onDidRequestAutoscroll((event) => events.push(event));
      try {
        editor[method](
          [
            [
              [500, 1],
              [500, 4],
            ],
            [
              [500, 2],
              [500, 5],
            ],
          ],
          { reversed: true },
        );
        assert.equal(editor.getSelections().length, 1);
        assert.equal(editor.getLastSelection().isReversed(), true);
        assert.deepEqual(editor.getCursorBufferPosition().toArray(), [500, 1]);
        assert.equal(events.length, 1);
      } finally {
        lease.dispose();
      }
    });
  }
});
