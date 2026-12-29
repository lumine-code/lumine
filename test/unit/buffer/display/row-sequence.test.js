const assert = require("node:assert/strict");
const { test } = require("node:test");
const RowSequence = require("../../../../src/buffer/display/row-sequence");
const ScreenLineCache = require("../../../../src/buffer/display/screen-line-cache");

function randomGenerator(seed) {
  return (maximum) => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed % maximum;
  };
}

test("row sequence matches array edits and keeps persistent copies independent", () => {
  const random = randomGenerator(0x51eed);
  const sequence = new RowSequence();
  const expected = [];
  for (let iteration = 0; iteration < 3000; iteration++) {
    const start = random(expected.length + 1);
    const removed = random(Math.min(80, expected.length - start) + 1);
    const inserted = Array.from({ length: random(90) }, () => random(1000));
    const copy = sequence.copy();
    const before = expected.slice();
    sequence.spliceRows(start, removed, inserted);
    expected.splice(start, removed, ...inserted);
    assert.deepEqual(copy.slice(), before);
    assert.deepEqual(sequence.slice(), expected);
    const maximum = Math.max(0, ...expected);
    assert.equal(sequence.maximum, maximum);
    assert.equal(sequence.maximumIndex, maximum > 0 ? expected.indexOf(maximum) : 0);
    assertBalanced(sequence.root);
  }
});

test("slices match dense arrays across stored and implicit blocks after edits", () => {
  const random = randomGenerator(0xfeed);
  const rows = new RowSequence(900);
  const expected = new Array(900).fill(undefined);
  for (let edit = 0; edit < 300; edit++) {
    const index = random(expected.length + 1);
    const removed = random(75);
    const count = random(80);
    const inserted =
      edit % 2 ? count : Array.from({ length: count }, () => (random(4) ? random(100) : undefined));
    rows.spliceRows(index, removed, inserted);
    expected.splice(
      index,
      removed,
      ...(typeof inserted === "number" ? new Array(count).fill(undefined) : inserted),
    );
    const bound = () => random(3 * expected.length + 1) - expected.length - 100;
    for (const [start, end] of [
      [bound(), bound()],
      [index - 3, index + count + 3],
      [-40, -1],
      [0, expected.length * 2],
    ]) {
      assert.deepEqual(rows.slice(start, end), expected.slice(start, end));
    }
  }
  assert.deepEqual(new RowSequence().slice(), []);
  const huge = new RowSequence(12_530_436);
  assert.deepEqual(huge.slice(-3), [undefined, undefined, undefined]);
  assert.equal(huge.storedCount, 0);
});

test("slices keep ordered live lookups when a resolver populates later rows", () => {
  const rows = new RowSequence(5);
  const calls = [];
  rows.resolve = (index) => {
    calls.push(index);
    rows.set(index + 1, index + 10);
    return index;
  };
  assert.deepEqual(rows.slice(1), [1, 11, 3, 13]);
  assert.deepEqual(calls, [1, 3]);
  class CustomRows extends RowSequence {
    get(index) {
      return index;
    }
  }
  assert.deepEqual(new CustomRows(5).slice(-3), [2, 3, 4]);
  assert.deepEqual(new RowSequence([1, 2, 3]).slice(0.5, 2), [undefined, undefined]);
});

test("empty rows remain implicit across distant reads, edits, and copies", () => {
  const sequence = new RowSequence(12_530_436);
  sequence.set(12_530_435, 71);
  sequence.set(1, 12);
  const copy = sequence.copy();
  for (let index = 0; index < 1000; index++) sequence.spliceRows(0, 0, [0]);
  assert.equal(sequence.length, 12_531_436);
  assert.equal(sequence.maximumIndex, 12_531_435);
  assert.equal(sequence.get(1001), 12);
  assert.equal(sequence.storedCount, 1002);
  assert.equal(copy.maximumIndex, 12_530_435);
  assert.equal(copy.storedCount, 2);
  sequence.spliceRows(1000, 12_530_435, 1);
  assert.equal(sequence.get(1001), 71);
  assertBalanced(sequence.root);
});

test("missing ranges skip stored values and stay stable during in-place fills", () => {
  const rows = new RowSequence(1_000_000);
  rows.spliceRows(400_000, 5, [0, undefined, 7, undefined, 0]);
  rows.set(999_999, 9);
  const before = rows.copy();
  const expected = [
    [0, 400_000],
    [400_001, 400_002],
    [400_003, 400_004],
    [400_005, 999_999],
  ];
  const ranges = [];
  for (const [start, end] of rows.missingRanges()) {
    ranges.push([start, end]);
    rows.set(start, 1);
    rows.set(end - 1, 2);
  }
  assert.deepEqual(ranges, expected);
  assert.deepEqual([...before.missingRanges()], expected);
  assert.deepEqual(
    [...rows.missingRanges()],
    [
      [1, 399_999],
      [400_006, 999_998],
    ],
  );
  assert.deepEqual([...new RowSequence().missingRanges()], []);
  assert.deepEqual([...new RowSequence([0, 0, 1]).missingRanges()], []);
});

test("screen line cache bounds presentation memory and shifts retained row keys", () => {
  const cache = new ScreenLineCache(3);
  cache.length = 12_530_436;
  for (const row of [0, 5, 10, 12_530_435]) cache.set(row, { row });
  assert.equal(cache.get(0), undefined);
  assert.equal(cache.entries.size, 3);
  cache.spliceRows(5, 1, 3);
  assert.equal(cache.get(5), undefined);
  assert.deepEqual(cache.get(12), { row: 10 });
  assert.deepEqual(cache.at(-1), { row: 12_530_435 });
  cache.length = 0;
  assert.equal(cache.entries.size, 0);
});

test("same-height edits invalidate just the changed cache keys and preserve recency", () => {
  const cache = new ScreenLineCache(4);
  cache.length = 10000000;
  for (const row of [0, 3, 5, 9999999]) cache.set(row, { row });
  const entries = cache.entries;
  const first = cache.get(0);
  cache.spliceRows(3, 2, [0, 0]);
  assert.ok(cache.entries === entries, "small edits should reuse the map");
  assert.deepEqual([...entries.keys()], [5, 9999999, 0]);
  assert.equal(cache.get(3), undefined);
  cache.set(3, { row: 3 });
  cache.set(4, { row: 4 });
  assert.equal(cache.get(5), undefined);
  cache.spliceRows(1, 9999998, 9999998);
  assert.deepEqual([...entries.keys()], [9999999, 0]);
  assert.ok(cache.get(0) === first, "unchanged line should survive");
  cache.spliceRows(10000020, 0, 0);
  assert.equal(cache.length, 10000020);
});

function assertBalanced(node) {
  if (!node?.left) return;
  assert.ok(Math.abs(node.left.height - node.right.height) <= 1);
  assert.equal(node.count, node.left.count + node.right.count);
  assert.equal(node.height, Math.max(node.left.height, node.right.height) + 1);
  assertBalanced(node.left);
  assertBalanced(node.right);
}
