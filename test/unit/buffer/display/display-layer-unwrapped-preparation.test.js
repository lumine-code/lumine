const assert = require("node:assert/strict");
const { test } = require("node:test");
const TextBuffer = require("../../../../src/buffer/text-buffer");

function setup(t) {
  const previous = new TextBuffer();
  const incoming = new TextBuffer("a\t我😀e\u0301".repeat(15000));
  t.after(() => {
    incoming.destroy();
    previous.destroy();
  });
  // Force a yield after every immutable node without depending on CPU speed.
  let time = 0;
  t.mock.method(performance, "now", () => (time += 100));
  return { layer: previous.addDisplayLayer({ tabLength: 4 }), incoming };
}

for (const reason of ["cancelled", "edited", "destroyed"]) {
  test("stops a partially measured opening when " + reason, async (t) => {
    const { layer, incoming } = setup(t);
    let active = true;
    const preparing = layer.prepareUnwrappedMetrics(incoming, 0, () => active);
    if (reason === "cancelled") active = false;
    if (reason === "edited") incoming.insert([0, 0], "prefix");
    if (reason === "destroyed") incoming.destroy();
    assert.equal(await preparing, undefined);
  });
}

test("keeps on-demand reads independent while another view prepares its geometry", async (t) => {
  const { layer, incoming } = setup(t);
  const preparing = layer.prepareUnwrappedMetrics(incoming, 0, () => true);
  const first = incoming.addDisplayLayer({ softWrapColumn: Infinity, tabLength: 4 });
  const expected = first.getScreenLineWindow(0, 50000, 50180);
  layer.destroy();
  const prepared = await preparing;
  const second = incoming.addDisplayLayer({
    softWrapColumn: Infinity,
    tabLength: 4,
    initialUnwrappedMetrics: prepared,
  });
  const actual = second.getScreenLineWindow(0, 50000, 50180);
  assert.notEqual(first.unwrappedPixelMetrics, prepared.pixels);
  assert.equal(second.unwrappedPixelMetrics, prepared.pixels);
  assert.equal(actual.totalPixelColumns, expected.totalPixelColumns);
  assert.equal(actual.startPixelColumn, expected.startPixelColumn);
  assert.equal(actual.lineText, expected.lineText);
});
