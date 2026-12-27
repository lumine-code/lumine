const { test } = require("node:test");
const assert = require("node:assert/strict");
const snapshotRangeMapper = require("../../../src/syntax/tree-sitter/snapshot-ranges");

// Replay each boundary in the coordinates of the intermediate text. Unlike
// the index, this oracle never computes a position in the original document.
function replay({ startIndex, endIndex }, edits) {
  if (startIndex >= endIndex) return [];
  let starts = [startIndex, startIndex];
  let ends = [endIndex, endIndex];
  for (const { startIndex: a, oldEndIndex: b, newEndIndex: c } of edits) {
    if (a < b && a <= Math.min(...starts) && b >= Math.max(...ends)) return [];
    const move = (offset, right) => {
      if (offset < a || (a < b && offset === a)) return offset;
      if (offset > b || (a < b && offset === b)) return offset + c - b;
      return right ? c : a;
    };
    starts = starts.map(move);
    ends = ends.map(move);
  }
  const result = [];
  for (const startIndex of new Set(starts))
    for (const endIndex of new Set(ends))
      if (startIndex < endIndex) result.push({ startIndex, endIndex });
  return result;
}

test("snapshot ranges match sequential replay for both affinities and complete replacements", () => {
  const edit = (startIndex, remove, insert) => ({
    startIndex,
    oldEndIndex: startIndex + remove,
    newEndIndex: startIndex + insert,
  });
  const journals = [
    [],
    [edit(4, 3, 0)],
    [edit(3, 0, 2), edit(5, 0, 1)], // touching
    [edit(8, 2, 1), edit(2, 1, 0)], // reversed
    [edit(2, 3, 5), edit(4, 4, 1)], // overlapping
  ];
  for (const remove of [0, 1, 3])
    for (const insert of [0, 1, 4])
      for (const secondRemove of [0, 2])
        for (const secondInsert of [0, 3])
          journals.push([
            edit(1, remove, insert),
            edit(2 + insert, secondRemove, secondInsert),
            edit(5 + insert + secondInsert, 2, 1),
          ]);
  for (const edits of journals) {
    const mapRange = snapshotRangeMapper(edits);
    for (let startIndex = 0; startIndex <= 14; startIndex++)
      for (let endIndex = startIndex; endIndex <= 14; endIndex++) {
        const range = { startIndex, endIndex };
        assert.deepEqual(mapRange(range), replay(range, edits));
      }
  }
});

test("independent inserts do not replay the entire journal per injection", () => {
  const count = 1000;
  let reads = 0;
  const edits = Array.from({ length: count }, (_, index) => ({
    get startIndex() {
      reads++;
      return index * 5 + 2;
    },
    oldEndIndex: index * 5 + 2,
    newEndIndex: index * 5 + 3,
  }));
  const mapRange = snapshotRangeMapper(edits);
  for (let index = count - 1; index >= 0; index--)
    assert.deepEqual(mapRange({ startIndex: index * 4 + 1, endIndex: index * 4 + 3 }), [
      { startIndex: index * 5 + 1, endIndex: index * 5 + 4 },
    ]);
  assert.ok(reads < count * 32, `Read ${reads} edit offsets for ${count} owners`);
});
