const { test } = require("node:test");
const assert = require("node:assert/strict");
const MarkerIndex = require("../../../src/text/model/marker-index");
const point = (row, column = 0) => ({ row, column });
const compare = (a, b) => a.row - b.row || a.column - b.column;

test("lazy translations and bounded queries agree with a flat coordinate list", () => {
  const index = new MarkerIndex();
  const entries = Array.from({ length: 1000 }, (_, id) => ({
    id,
    start: point(100 + (id % 100), id % 7),
    end: point(102 + (id % 100), 9),
  }));
  for (const entry of entries) index.insert(entry.id, entry.start, entry.end);
  for (let step = 0; step < 100; step++) {
    const removedRows = step % 3,
      insertedRows = (step + 1) % 3;
    index.splice(point(0), point(removedRows, 1), point(insertedRows, 4));
    for (const entry of entries) {
      entry.start.row += insertedRows - removedRows;
      entry.end.row += insertedRows - removedRows;
    }
    for (const [start, end] of [
      [point(0), point(Infinity, Infinity)],
      [point(130, 2), point(170, 5)],
      [point(10000), point(10001)],
    ]) {
      const expected = entries
        .filter((e) => compare(e.start, start) >= 0 && compare(e.start, end) <= 0)
        .map((e) => e.id);
      for (const limit of [0, 1, 32, 1000]) {
        const actual = index.findStartingInLimited(start, end, limit);
        if (expected.length > limit) assert.equal(actual, null);
        else
          assert.deepEqual(
            actual.sort((a, b) => a - b),
            expected,
          );
      }
      const overlapping = entries.filter(
        (e) => compare(e.end, start) >= 0 && compare(e.start, end) <= 0,
      );
      assert.deepEqual(
        [...index.findIntersecting(start, end)],
        overlapping.map((e) => e.id),
      );
      const ordered = overlapping.toSorted(
        (a, b) => compare(a.start, b.start) || compare(b.end, a.end) || a.id - b.id,
      );
      assert.deepEqual(
        index.findIntersectingInRangeOrder(start, end),
        ordered.map((e) => e.id),
      );
    }
    // Partial reads leave unresolved suffixes to exercise the lazy index.
    for (const id of [199, 1, 700, 50])
      assert.deepEqual(index.getRange(id), { start: entries[id].start, end: entries[id].end });
  }
});

test("viewport intersections keep closed endpoints and resolve ties by length and id", () => {
  const index = new MarkerIndex();
  for (const [id, start, end] of [
    [22, 2, 6],
    [9, 2, 7],
    [7, 2, 3],
    [2, 2, 6],
    [4, 0, 2],
    [5, 4, 4],
    [33, 8, 8],
  ])
    index.insert(id, point(start), point(end));
  const query = () => index.findIntersectingInRangeOrder(point(2), point(4));
  assert.deepEqual(query(), [4, 9, 2, 22, 7, 5]);
  assert.ok(index.moveWithinOrder(22, point(2), point(9)));
  assert.deepEqual(query(), [4, 22, 9, 2, 7, 5]);
  index.remove(22);
  assert.deepEqual(query(), [4, 9, 2, 7, 5]);
  assert.deepEqual(index.findIntersectingInRangeOrder(point(-5), point(0)), [4]);
  assert.deepEqual(index.findIntersectingInRangeOrder(point(8), point(Infinity)), [33]);
  assert.throws(() => index.findIntersectingInRangeOrder(point(NaN), point(4)), RangeError);
});

test("repeated viewport queries own their results and follow edits, ties and moving endpoints", () => {
  const index = new MarkerIndex();
  for (let row = 1; row <= 100; row++) index.insert(101 - row, point(row, 1), point(row, 5));
  const start = point(20, 5);
  const end = point(70, 1);
  const query = () => index.findIntersectingInRangeOrder(start, end);
  const check = () => {
    const ids = [...index.findIntersecting(start, end)];
    assert.ok(ids.length > 32);
    assert.deepEqual(
      ids,
      ids.toSorted((a, b) => a - b),
    );
    const expected = ids.toSorted((a, b) => index.compare(a, b) || a - b);
    const first = query();
    assert.deepEqual(first, expected);
    first.length = 0;
    const second = query();
    assert.deepEqual(second, expected);
    second.reverse();
    assert.deepEqual(query(), expected);
  };
  check();
  start.column++;
  end.column--;
  check();
  index.insert(102, point(28, 1), point(29));
  index.insert(101, point(28, 1), point(29));
  check();
  assert.ok(index.moveWithinOrder(102, point(28, 1), point(31)));
  check();
  index.remove(101);
  check();
  index.splice(point(1), point(0), point(7));
  check();
  index.splice(point(1), point(7), point(0));
  check();
});

test("viewport hits and their descendants follow later lazy shifts in both directions", () => {
  const index = new MarkerIndex();
  for (let id = 1; id <= 250; id++) index.insert(id, point(id, 1), point(id, 5));
  for (const [remove, insert, delta] of [
    [0, 3, 3],
    [3, 0, 0],
  ]) {
    index.splice(point(1), point(remove), point(insert));
    for (const row of [105, 118, 103]) {
      const ids = index.findIntersectingInRangeOrder(point(row, 5), point(row + 12, 1));
      assert.equal(ids.length, 13);
      for (const id of ids.reverse()) {
        assert.deepEqual(index.getRange(id), {
          start: point(id + delta, 1),
          end: point(id + delta, 5),
        });
      }
    }
  }
});

test("endpoint affinity and covering deletions follow the marker contract", () => {
  for (const [exclusive, at, oldLength, newLength, expected] of [
    [false, 2, 0, 2, [2, 7]],
    [true, 2, 0, 2, [4, 7]],
    [false, 5, 0, 2, [2, 7]],
    [true, 5, 0, 2, [2, 5]],
    [false, 3, 1, 3, [2, 7]],
    [true, 3, 1, 3, [2, 7]],
    [false, 0, 7, 1, [1, 1]],
    [true, 0, 7, 1, [1, 1]],
  ]) {
    const index = new MarkerIndex();
    index.insert(1, point(0, 2), point(0, 5));
    index.setExclusive(1, exclusive);
    const flags = index.splice(point(0, at), point(0, oldLength), point(0, newLength));
    assert.deepEqual(index.getRange(1), {
      start: point(0, expected[0]),
      end: point(0, expected[1]),
    });
    assert(flags.touch.has(1));
    if (oldLength === 7) {
      for (const name of ["inside", "overlap", "surround"]) assert(flags[name].has(1));
    }
  }
});

test("returned ranges are detached and duplicate identities reject", () => {
  const index = new MarkerIndex();
  index.insert(1, point(1), point(3));
  assert.throws(() => index.insert(1, point(9), point(10)), /Duplicate/);
  index.getRange(1).start.row = 99;
  index.getRanges([1]).fill(999);
  assert.deepEqual(index.getStart(1), point(1));
  index.remove(1);
  index.remove(1);
  assert.equal(index.has(1), false);
});

test("unique start order follows lazy shifts and rejects ambiguous starts", () => {
  const index = new MarkerIndex();
  index.insert(2, point(10, 4), point(10, 8));
  index.insert(9, point(2, 1), point(2, 3));
  index.insert(5, point(10, 1), point(11, 0));
  const order = index.snapshotUniqueStartOrder();
  assert.deepEqual(order.ids, [9, 5, 2]);
  assert.equal(order.isCurrent(), true);

  index.splicePacked(point(0), point(0), point(1));
  assert.equal(order.isCurrent(), false);
  assert.deepEqual(index.snapshotUniqueStartOrder().ids, [9, 5, 2]);
  index.insert(8, point(11, 1), point(11, 3));
  assert.equal(index.snapshotUniqueStartOrder(), null);
});

test("queries clip negative and fractional probes without mutating caller positions", () => {
  const index = new MarkerIndex();
  index.insert(1, point(2, 0), point(3, 4));
  const probe = Object.freeze(point(2, -1));
  assert.deepEqual([...index.findContaining(probe)], [1]);
  assert.deepEqual([...index.findStartingAt(point(2.5, -0.5))], [1]);
  assert.equal(probe.column, -1);
  assert.throws(() => index.insert(2, point(2, -1), point(3)), RangeError);
});

test("suffix-only splices invalidate resolved reads even when no marker flags are returned", () => {
  const index = new MarkerIndex();
  for (let id = 1; id <= 200; id++) index.insert(id, point(id * 3), point(id * 3 + 1, 4));
  for (const id of [199, 1, 100, 50]) assert.deepEqual(index.getStart(id), point(id * 3));

  assert.equal(index.splicePacked(point(0), point(0), point(2, 5)), null);
  assert.deepEqual(index.getStart(199), point(599));
  assert.deepEqual(index.getEnd(1), point(6, 4));
  assert.deepEqual(index.getStart(100), point(302));

  assert.equal(index.splicePacked(point(0), point(1), point(0)), null);
  assert.deepEqual(index.getStart(199), point(598));
  assert.deepEqual(index.getStart(1), point(4));
});

test("resolved reads survive structural insertions and removals after a lazy suffix shift", () => {
  const index = new MarkerIndex();
  for (let id = 1; id <= 200; id++) index.insert(id, point(id * 3), point(id * 3, 2));
  index.splicePacked(point(0), point(0), point(2));
  assert.deepEqual(index.getStart(100), point(302));

  index.insert(201, point(150, 1), point(151));
  index.remove(50);
  index.remove(150);
  index.splicePacked(point(1), point(0), point(1));

  assert.deepEqual(index.getStart(201), point(151, 1));
  assert.deepEqual(index.getEnd(201), point(152));
  assert.deepEqual(index.getStart(100), point(303));
  assert.deepEqual(index.getStart(200), point(603));
  assert.throws(() => index.getStart(50), /Unknown marker/);
  assert.throws(() => index.getRange(150), /Unknown marker/);
});

test("cached scalar reads retain detached copies and unknown-id errors", () => {
  const index = new MarkerIndex();
  index.insert(1, point(1, 2), point(3, 4));
  index.getStart(1);
  const start = index.getStart(1);
  const end = index.getEnd(1);
  const range = index.getRange(1);
  start.row = 99;
  end.column = 99;
  range.start.column = 99;
  range.end.row = 99;
  index.getRanges([1]).fill(99);

  assert.deepEqual(index.getStart(1), point(1, 2));
  assert.deepEqual(index.getEnd(1), point(3, 4));
  for (const method of ["getStart", "getEnd", "getRange"]) {
    assert.throws(() => index[method](999), /Unknown marker/);
  }
  assert.throws(() => index.getRanges([1, 999]), /Unknown marker/);
});

test("affinity changes and cached or unresolved removals preserve lazy coordinates", () => {
  const index = new MarkerIndex();
  for (let id = 1; id <= 64; id++) index.insert(id, point(id * 2, 1), point(id * 2, 3));
  assert.equal(index.splicePacked(point(0), point(0), point(2, 5)), null);

  // Neither affinity write needs to materialize the pending row translation.
  index.setExclusive(32, true);
  index.setExclusive(33, false);
  assert.deepEqual(index.getRange(31), { start: point(64, 1), end: point(64, 3) });
  index.remove(31);
  index.remove(40);
  assert.throws(() => index.setExclusive(31, false), /Unknown marker 31/);
  assert.throws(() => index.setExclusive(999, true), /Unknown marker 999/);

  index.splicePacked(point(66, 1), point(0), point(0, 2));
  assert.deepEqual(index.getRange(32), { start: point(66, 3), end: point(66, 5) });
  index.splicePacked(point(68, 1), point(0), point(0, 2));
  assert.deepEqual(index.getRange(33), { start: point(68, 1), end: point(68, 5) });
  assert.deepEqual(index.getRange(64), { start: point(130, 1), end: point(130, 3) });
  assert.deepEqual(
    [...index.findStartingIn(point(0), point(Infinity, Infinity))],
    Array.from({ length: 64 }, (_, i) => i + 1).filter((id) => id !== 31 && id !== 40),
  );
});

test("range equality resolves both endpoints through pending translations", () => {
  const index = new MarkerIndex();
  for (let id = 1; id <= 256; id++) index.insert(id, point(id, 1), point(id + 1, 4));
  index.splice(point(0), point(0), point(3));
  for (let id = 256; id >= 1; id--) {
    const start = point(id + 3, 1);
    const end = point(id + 4, 4);
    assert.equal(index.matchesRange(id, { start, end }), true);
    assert.equal(index.matchesRange(id, { start: point(id + 3, 0), end }), false);
    assert.equal(index.matchesRange(id, { start, end: point(id + 4, 3) }), false);
  }
});

test("isolated row moves retain endpoint affinity, lazy shifts and interval bounds", () => {
  const index = new MarkerIndex();
  for (let id = 1; id <= 128; id++) {
    index.insert(id, point(id, 2), point(id, 2));
    index.setExclusive(id, true);
  }
  index.splice(point(0), point(0), point(4));
  const order = index.snapshotUniqueStartOrder();
  for (let id = 128; id >= 1; id--) {
    const row = id + 4;
    assert.equal(index.moveWithinOrder(id, point(row, 6), point(row, 6)), true);
    assert.deepEqual([...index.findIntersecting(point(row, 6), point(row, 6))], [id]);
    assert.deepEqual([...index.findIntersecting(point(row, 2), point(row, 2))], []);
    index.splice(point(row, 6), point(0), point(0, 3));
    assert.deepEqual(index.getStart(id), point(row, 9));
  }
  assert.equal(order.isCurrent(), false);
  index.insert(201, point(10, 1), point(12, 2));
  assert.equal(index.moveWithinOrder(7, point(11), point(11)), true);
  assert.equal(index.moveWithinOrder(6, point(10), point(10)), false);
  assert.equal(index.moveWithinOrder(8, point(12), point(12)), true);
  assert.equal(index.moveWithinOrder(9, point(13), point(14)), true);
  assert.deepEqual(index.getEnd(7), point(11));
  assert.deepEqual(index.getStart(6), point(10, 9));
  assert.deepEqual([...index.findIntersecting(point(11), point(11))], [7, 201]);
});

test("in-place interval moves respect both neighbours and reject newly tied starts", () => {
  for (const seed of [1, 23, 100, 440]) {
    const index = new MarkerIndex(seed);
    for (let id = 0; id < 64; id++) index.insert(id, point(5, id * 5), point(6, id * 5));
    index.splice(point(1), point(0), point(3));
    for (let id = 0; id < 64; id++) {
      const start = point(8, id * 5 + 1);
      assert.equal(index.moveWithinOrder(id, start, point(10, id)), true);
      if (id > 0) {
        assert.equal(index.moveWithinOrder(id, point(8, (id - 1) * 5 + 1), point(11)), false);
        assert.equal(index.moveWithinOrder(id, point(8, (id - 1) * 5), point(11)), false);
      }
      if (id < 63) {
        assert.equal(index.moveWithinOrder(id, point(8, (id + 1) * 5), point(11)), false);
        assert.equal(index.moveWithinOrder(id, point(8, (id + 1) * 5 + 1), point(11)), false);
      }
      assert.deepEqual(index.getRange(id), { start, end: point(10, id) });
    }
    assert.equal(index.findIntersecting(point(9), point(9)).size, 64);
    assert.equal(index.moveWithinOrder(0, point(1), point(2)), true);
    assert.equal(index.moveWithinOrder(63, point(12), point(15)), true);
    assert.equal(index.findIntersecting(point(9), point(9)).size, 62);
  }
});

test("batch point splices match independent edits after lazy shifts and reject partial matches", () => {
  const build = () => {
    const index = new MarkerIndex();
    for (let id = 199; id >= 0; id--) {
      index.insert(id, point(id + 1, 4), point(id + 1, 4));
      index.setExclusive(id, true);
    }
    index.splice(point(0), point(0), point(3));
    return index;
  };
  const actual = build(),
    scalar = build();
  const changes = Array.from({ length: 200 }, (_, i) => ({
    oldStart: point(i + 4, i % 2 ? 4 : 2),
    oldEnd: point(i + 4, 4),
    newEnd: point(i + 4, 5 + (i % 4)),
  }));
  const before = actual.snapshotUniqueStartOrder();
  const invalid = changes.with(-1, { ...changes.at(-1), oldEnd: point(203, 9) });
  assert.equal(actual.splicePointRows(invalid), null);
  assert.deepEqual(actual.dump(), scalar.dump());
  assert.equal(before.isCurrent(), true);
  assert.deepEqual(actual.splicePointRows(changes), before.ids);
  assert.equal(before.isCurrent(), false);
  for (const { oldStart, oldEnd, newEnd } of changes)
    scalar.splice(
      oldStart,
      point(0, oldEnd.column - oldStart.column),
      point(0, newEnd.column - oldStart.column),
    );
  assert.deepEqual(actual.dump(), scalar.dump());
  assert.equal(actual.hasDistinctPointRows, true);
  for (let i = 4; i < 204; i += 3) {
    assert.deepEqual(
      actual.findIntersecting(point(i, 6), point(i + 1, 6)),
      scalar.findIntersecting(point(i, 6), point(i + 1, 6)),
    );
  }
  actual.insert(300, point(4, 4), point(4, 4));
  assert.equal(actual.hasDistinctPointRows, false);
});

test("initially ordered markers keep their bounds across ties, an earlier id and a suffix shift", () => {
  for (const seed of [1, 23, 71]) {
    const index = new MarkerIndex(seed);
    const entries = [];
    const add = (id, row, last) => {
      entries.push({ id, start: point(row), end: point(last, 5) });
      index.insert(id, point(row), point(last, 5));
    };
    for (let i = 0; i < 256; i++) {
      const row = 10 + Math.floor(i / 2);
      add(i + 100, row, row + (i % 7));
      index.setExclusive(i + 100, i % 2 === 0);
      if (i % 19 === 0) assert.deepEqual(index.getStart(i + 100), point(row));
    }
    index.splice(point(0), point(0), point(3, 5));
    // Inspect the points before any traversal can resolve the full subtree.
    for (const entry of entries.toReversed()) {
      entry.start.row += 3;
      entry.end.row += 3;
      assert.deepEqual(index.getRange(entry.id), { start: entry.start, end: entry.end });
    }
    add(2, 20, 33);
    add(1, 20, 33);
    index.remove(115);
    const expected = entries.filter(
      ({ id, start, end }) => id !== 115 && start.row <= 33 && end.row >= 20,
    );
    const ids = (rows) => rows.map((row) => row.id);
    assert.deepEqual(
      [...index.findIntersecting(point(20), point(33))],
      ids(expected).sort((a, b) => a - b),
    );
    assert.deepEqual(
      index.findIntersectingInRangeOrder(point(20), point(33)),
      ids(
        expected.sort((a, b) => compare(a.start, b.start) || compare(b.end, a.end) || a.id - b.id),
      ),
    );
    assert.equal(index.boundsIntersect(point(142), point(142)), true);
    assert.equal(index.boundsIntersect(point(151), point(151)), false);
  }
});

test("resolves the right edge before moving a marker or breaking the initial order", () => {
  const index = new MarkerIndex();
  for (let i = 0; i < 100; i++) index.insert(100 + i, point(i * 2), point(i * 2, 4));
  assert.equal(index.moveWithinOrder(198, point(198), point(199)), false);
  assert.equal(index.moveWithinOrder(198, point(197), point(199)), true);
  assert.deepEqual([...index.findEndingAt(point(199))], [198]);
  for (let i = 0; i < 100; i++) index.remove(100 + i);
  for (let i = 0; i < 100; i++) index.insert(100 + i, point(i), point(i + 1));
  assert.throws(() => index.insert(199, point(1), point(2)), /Duplicate/);
  index.insert(7, point(99), point(140));
  index.insert(4, point(30), point(188));
  assert.deepEqual(index.findIntersectingInRangeOrder(point(99), point(99)), [4, 198, 7, 199]);
  assert.deepEqual([...index.findContaining(point(140))], [4, 7]);
  assert.equal(index.boundsIntersect(point(188), point(188)), true);
});
