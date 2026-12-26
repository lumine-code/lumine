const { describe, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const TextBuffer = require("../../../../src/buffer/text-buffer");

describe("DisplayLayer geometry splice batching", () => {
  const buffers = [];

  afterEach(() => {
    while (buffers.length > 0) buffers.pop().destroy();
  });

  function buildLayer(text) {
    const buffer = new TextBuffer({ text });
    buffers.push(buffer);
    return {
      buffer,
      layer: buffer.addDisplayLayer({
        softWrapColumn: 18,
        softWrapHangingIndent: 2,
        tabLength: 4,
        foldCharacter: "…",
      }),
    };
  }

  it("matches sequential splices across wraps, tabs, folds, and edits", (t) => {
    const text = [
      "alpha beta\tgamma delta epsilon zeta eta theta",
      "hidden middle row",
      "fold tail iota kappa lambda mu nu xi omicron",
      "last row with words",
    ].join("\n");
    const batched = buildLayer(text);
    const sequential = buildLayer(text);
    const foldRange = [
      [0, 11],
      [2, 9],
    ];
    batched.layer.foldBufferRange(foldRange);
    sequential.layer.foldBufferRange(foldRange);
    batched.layer.clearSpatialIndex();
    sequential.layer.clearSpatialIndex();

    const spatialIndex = batched.layer.spatialIndex;
    const scalarSplice = spatialIndex.splice.bind(spatialIndex);
    const spliceMany = t.mock.fn((packed) => {
      const start = { row: 0, column: 0 };
      const deletedExtent = { row: 0, column: 0 };
      const insertedExtent = { row: 0, column: 0 };
      for (let i = 0; i < packed.length; i += 6) {
        start.row = packed[i];
        start.column = packed[i + 1];
        deletedExtent.row = packed[i + 2];
        deletedExtent.column = packed[i + 3];
        insertedExtent.row = packed[i + 4];
        insertedExtent.column = packed[i + 5];
        scalarSplice(start, deletedExtent, insertedExtent);
      }
    });
    batched.layer.spatialIndex = new Proxy(spatialIndex, {
      get(target, property) {
        if (property === "spliceMany") return spliceMany;
        const value = Reflect.get(target, property, target);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });

    expectEquivalentLayout(batched.layer, sequential.layer);
    assert.notEqual(spliceMany.mock.callCount(), 0);
    assert.equal(spliceMany.mock.calls.at(-1).arguments[0] instanceof Uint32Array, true);

    spliceMany.mock.resetCalls();
    batched.buffer.insert([3, 8], " inserted words");
    sequential.buffer.insert([3, 8], " inserted words");
    expectEquivalentLayout(batched.layer, sequential.layer);
    assert.notEqual(spliceMany.mock.callCount(), 0);
  });
});

function expectEquivalentLayout(actual, expected) {
  actual.populateSpatialIndexIfNeeded(Infinity, Infinity);
  expected.populateSpatialIndexIfNeeded(Infinity, Infinity);
  assert.deepEqual(actual.screenLineLengths.slice(), expected.screenLineLengths.slice());
  assert.deepEqual(actual.tabCounts.slice(), expected.tabCounts.slice());
  assert.equal(actual.getText(), expected.getText());
  assert.deepEqual(
    serializeChanges(actual.spatialIndex.getChanges()),
    serializeChanges(expected.spatialIndex.getChanges()),
  );
}

function serializeChanges(changes) {
  return changes.map(({ oldStart, oldEnd, newStart, newEnd }) => ({
    oldStart: [oldStart.row, oldStart.column],
    oldEnd: [oldEnd.row, oldEnd.column],
    newStart: [newStart.row, newStart.column],
    newEnd: [newEnd.row, newEnd.column],
  }));
}
