const { test } = require("node:test");
const assert = require("node:assert/strict");
const Patch = require("../../../src/text/model/text-patch");
// Ignore zero-width identity records when comparing text and coordinates;
// they have no effect on either.
const clean = (value) => {
  const result = JSON.parse(JSON.stringify(value));
  return Array.isArray(result)
    ? result.filter(
        (h) =>
          h.oldStart.row !== h.oldEnd.row ||
          h.oldStart.column !== h.oldEnd.column ||
          h.newStart.row !== h.newEnd.row ||
          h.newStart.column !== h.newEnd.column,
      )
    : result;
};
const position = (text, index = text.length) => {
  const prefix = text.slice(0, index);
  return { row: prefix.split("\n").length - 1, column: index - prefix.lastIndexOf("\n") - 1 };
};
const rng = (seed) => (limit) => {
  seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
  return seed % limit;
};

function replay(source, patch) {
  const offset = (point) =>
    source
      .split("\n")
      .slice(0, point.row)
      .reduce((sum, line) => sum + line.length + 1, 0) + point.column;
  for (const change of patch.getChanges().reverse()) {
    const start = offset(change.oldStart),
      end = offset(change.oldEnd);
    assert.equal(source.slice(start, end), change.oldText);
    source = source.slice(0, start) + change.newText + source.slice(end);
  }
  return source;
}

test("composed edits and inverse patches replay exactly against flat strings", () => {
  for (const mergeAdjacentChanges of [false, true]) {
    for (let seed = 1; seed <= 25; seed++) {
      const random = rng(seed),
        patch = new Patch({ mergeAdjacentChanges });
      const original = "first\r\nsecond😀\nthird\r".repeat(6);
      let text = original;
      for (let step = 0; step < 100; step++) {
        const start = random(text.length + 1);
        const end = Math.min(text.length, start + random(10));
        const inserted = ["", "\n", "\r\n", "😀", "\ud800", "text"][random(6)];
        const removed = text.slice(start, end);
        patch.splice(
          position(text, start),
          position(removed),
          position(inserted),
          removed,
          inserted,
        );
        text = text.slice(0, start) + inserted + text.slice(end);
        assert.equal(replay(original, patch), text);
        assert.equal(replay(text, patch.invert()), original);
      }
      assert.equal(replay(original, Patch.deserialize(patch.serialize())), text);
      const composed = Patch.compose([patch, patch.invert()]);
      assert.deepEqual(composed.getChanges(), []);
    }
  }
});

test("first splices keep text ownership, saturated geometry and identity filtering", () => {
  const start = { row: 1, column: 3 };
  const empty = { row: 0, column: 0 };
  const one = { row: 0, column: 1 };
  const patch = new Patch({ discardIdentityChanges: true });
  patch.splice(start, one, one, "a", "a");
  assert.equal(patch.getChangeCount(), 0);
  patch.splice({ row: 0, column: 0xffffffff }, empty, one);
  assert.equal(patch.getChangeCount(), 0);
  patch.splice(start, empty, one, "", "x");
  start.column = 0;
  const copy = patch.copy();
  patch.splice({ row: 1, column: 3 }, one, empty, "x", "");
  assert.equal(patch.getChangeCount(), 0);
  assert.equal(replay("a\nabc", copy), "a\nabcx");
  for (const [before, after] of [
    ["a", undefined],
    [undefined, "b"],
  ]) {
    const geometry = new Patch({ mergeAdjacentChanges: false });
    geometry.splice(start, one, one, before, after);
    const [change] = geometry.getChanges();
    assert.equal(change.oldTextSource, null);
    assert.equal(change.newTextSource, null);
    assert.deepEqual(change.newEnd, { row: 1, column: 1 });
  }
});

test("packed marker endpoints share predecessor lookups across a wrap and its reversal", (t) => {
  const ChangeTree = require("../../../src/text/model/change-tree");
  const patch = new Patch({ mergeAdjacentChanges: false });
  const point = (row, column) => ({ row, column });
  const zero = point(0, 0);
  for (let row = 120; row > 0; row -= 2) patch.splice(point(row, 10), zero, point(1, 0));
  const copy = patch.copy();
  patch.splice(point(0, 0), zero, point(1, 0));
  const values = [point(0, 0), point(2, 9), point(2, 10)];
  for (let i = 0; i < 80; i++) values.push(point(3, i));
  values.push(point(4, 10), point(150, 0), point(4, 9), point(2, 10), point(0, 0));
  const input = Uint32Array.from(values.flatMap(({ row, column }) => [row, column]));
  const lookup = t.mock.method(ChangeTree.prototype, "lowerBound");
  for (const subject of [copy, patch]) {
    const expected = values.flatMap((position) => {
      const change = subject.changeForOldPosition(position);
      if (!change) return Array(9).fill(0);
      const points = [change.oldStart, change.oldEnd, change.newStart, change.newEnd];
      return [1, ...points.flatMap(({ row, column }) => [row, column])];
    });
    lookup.mock.resetCalls();
    assert.deepEqual(subject.changesForOldPositions(input), Uint32Array.from(expected));
    assert.ok(lookup.mock.callCount() < 10, "Nearby points share the same lookup");
  }
});

test("bulk independent changes preserve source text and saved roots", () => {
  const original = "a xx z\n".repeat(500);
  const changes = Array.from({ length: 500 }, (_, row) => ({
    oldStart: { row, column: 2 },
    oldEnd: { row, column: 4 },
    newStart: { row, column: 2 },
    newEnd: { row, column: 5 },
    oldText: "xx",
    newText: "new",
  }));
  const patch = Patch.fromIndependentChanges(changes);
  const copy = patch.copy();
  assert.equal(replay(original, patch), "a new z\n".repeat(500));
  patch.splice({ row: 0, column: 0 }, position(""), position("\n"), "", "\n");
  assert.equal(replay(original, patch), "\n" + "a new z\n".repeat(500));
  assert.equal(replay(original, copy), "a new z\n".repeat(500));
  assert.equal(Patch.fromIndependentChanges([changes[0], changes[0]]), null);
});

test("retained geometry copies survive lazy suffix shifts and independent edits", () => {
  const patch = new Patch({ mergeAdjacentChanges: false });
  for (let row = 0; row < 10000; row++)
    patch.splice({ row, column: 4 }, { row: 0, column: 0 }, { row: 0, column: 1 });
  const original = clean(patch.getChanges());
  const copy = patch.copy();
  for (let edit = 0; edit < 100; edit++)
    patch.splice({ row: 0, column: 0 }, { row: 0, column: 0 }, { row: 1, column: 0 });
  // Read alternating roots to force resolution of shared lazy paths.
  assert.equal(patch.getChanges().at(-1).newStart.row, 10099);
  assert.deepEqual(clean(copy.getChanges()), original);
  copy.splice({ row: 5000, column: 0 }, { row: 0, column: 0 }, { row: 1, column: 0 });
  assert.equal(copy.getChanges().at(-1).newStart.row, 10000);
  assert.equal(patch.getChanges().at(-1).newStart.row, 10099);
});

test("bulk soft-wrap replacement matches scalar geometry and retains a copied root", () => {
  const original = new Patch({ mergeAdjacentChanges: false });
  const zero = { row: 0, column: 0 };
  const wrap = { row: 1, column: 0 };
  original.splice({ row: 0, column: 4 }, zero, wrap);
  for (const [index, column] of [10, 7, 12, 9, 16, 1].entries()) {
    original.splice({ row: 2 + index, column }, zero, wrap);
  }
  original.splice({ row: 9, column: 3 }, { row: 3, column: 7 }, { row: 0, column: 1 });
  const retained = original.getChanges();

  for (const lengths of [[29], [13, 18], [6, 12, 4, 11, 2]]) {
    const actual = original.copy();
    const expected = original.copy();
    const start = { row: 1, column: 10 };
    const oldEnd = 38;
    const newEnd = start.column + lengths.reduce((sum, length) => sum + length);
    const screenRow = 3;
    expected.spliceOld(start, { row: 0, column: oldEnd - 10 }, { row: 0, column: newEnd - 10 });
    for (let index = 0; index < lengths.length - 1; index++) {
      expected.splice({ row: screenRow + index, column: lengths[index] }, zero, wrap);
    }
    actual.replaceSoftWraps(start, { oldEnd, newEnd, screenRow, lengths });
    assert.deepEqual(actual.getChanges(), expected.getChanges());
    assert.deepEqual(original.getChanges(), retained);
  }
});

test("geometry lookup snapshots are reused until their persistent change record changes", () => {
  const patch = new Patch({ mergeAdjacentChanges: false });
  for (let row = 0; row < 128; row++)
    patch.splice({ row, column: 4 }, { row: 0, column: 0 }, { row: 0, column: 1 });
  const before = patch.changeForOldPosition({ row: 80, column: 5 });
  const copy = patch.copy();
  assert.equal(patch.changeForOldPosition({ row: 80, column: 9 }), before);
  assert.equal(patch.changeForNewPosition({ row: 80, column: 5 }), before);
  assert.equal(copy.changeForOldPosition({ row: 80, column: 5 }), before);
  assert.equal(Object.isFrozen(before), true);
  for (const field of ["oldStart", "oldEnd", "newStart", "newEnd"])
    assert.equal(Object.isFrozen(before[field]), true);

  patch.splice({ row: 0, column: 0 }, { row: 0, column: 0 }, { row: 3, column: 0 });
  const after = patch.changeForOldPosition({ row: 80, column: 5 });
  assert.notEqual(after, before);
  assert.deepEqual(after.oldStart, { row: 80, column: 4 });
  assert.deepEqual(after.newStart, { row: 83, column: 4 });
  assert.deepEqual(before.newStart, { row: 80, column: 4 });
  assert.equal(patch.changeForNewPosition({ row: 83, column: 5 }), after);
  assert.equal(copy.changeForOldPosition({ row: 80, column: 5 }), before);
});

test("lazy ChangeTree suffix translations replace records without modifying retained identities", () => {
  const ChangeTree = require("../../../src/text/model/change-tree");
  const records = [10, 20, 30].map((row) => ({
    oldStart: { row, column: 1 },
    oldEnd: { row, column: 2 },
    newStart: { row, column: 1 },
    newEnd: { row, column: 3 },
    oldSource: null,
    newSource: null,
  }));
  const tree = new ChangeTree(records);
  const copy = tree.copy();
  const original = tree.at(1);
  tree.shiftSuffix(
    1,
    { row: 0, column: 0 },
    { row: 3, column: 0 },
    { row: 0, column: 0 },
    { row: 5, column: 0 },
  );
  const shifted = tree.at(1);
  assert.notEqual(shifted, original);
  assert.deepEqual(shifted.oldStart, { row: 23, column: 1 });
  assert.deepEqual(shifted.newStart, { row: 25, column: 1 });
  assert.deepEqual(original.oldStart, { row: 20, column: 1 });
  assert.deepEqual(original.newStart, { row: 20, column: 1 });
  assert.equal(copy.at(1), original);
  assert.equal(tree.at(0), records[0]);
});

test("text-bearing patch snapshots keep their own lazy text caches", () => {
  for (const oldText of ["", "a"]) {
    const patch = new Patch();
    patch.splice(
      { row: 0, column: 0 },
      { row: 0, column: oldText.length },
      { row: 0, column: 2 },
      oldText,
      "bc",
    );
    const first = patch.changeForOldPosition({ row: 0, column: 0 });
    const second = patch.changeForOldPosition({ row: 0, column: 0 });
    assert.notEqual(first, second);
    assert.equal(typeof Object.getOwnPropertyDescriptor(first, "oldText").get, "function");
    assert.equal(first.oldText, oldText);
    assert.equal(second.newText, "bc");
    assert.equal(Object.isFrozen(first), true);
    assert.equal(Object.isFrozen(second), true);
  }
});

test("grouped typing coalesces same-row replacements and backspaces without changing input patches", () => {
  const edit = (column, oldText, newText) =>
    Patch.fromIndependentChanges(
      Array.from({ length: 1400 }, (_, row) => ({
        oldStart: { row, column },
        oldEnd: { row, column: column + oldText.length },
        newStart: { row, column },
        newEnd: { row, column: column + newText.length },
        oldText,
        newText,
      })),
    );
  const first = edit(2, "", "x");
  const typed = Patch.compose([first, edit(3, "", "y")]);
  assert.deepEqual(typed.serialize(), edit(2, "", "xy").serialize());
  assert.deepEqual(first.serialize(), edit(2, "", "x").serialize());
  const replaced = Patch.compose([typed, edit(1, "axyb", "zz")]);
  assert.deepEqual(replaced.serialize(), edit(1, "ab", "zz").serialize());
  assert.equal(Patch.compose([typed, edit(2, "xy", "")]).getChangeCount(), 0);
});

test("packed soft wraps preserve prefix, suffix and independent copies through later splices", () => {
  for (const folds of [true, false]) {
    const batch = new Patch({ mergeAdjacentChanges: false });
    const scalar = new Patch({ mergeAdjacentChanges: false });
    const p = (row, column = 0) => ({ row, column });
    for (const patch of [batch, scalar]) {
      patch.splice(p(1, 2), p(1, 5), p(0, 1));
      patch.splice(p(190, 2), p(3, 5), p(0, 1));
    }
    const packed = [];
    for (let i = 0; i < 100; i++) {
      const deletion = folds && i === 60 ? 1 : 0;
      packed.push(5 + i * 2, 9, deletion, 0, 1, i % 4);
      scalar.splice(p(5 + i * 2, 9), p(deletion), p(1, i % 4));
    }
    batch.spliceMany(Uint32Array.from(packed));
    assert.deepEqual(batch.getChanges(), scalar.getChanges());
    const copy = batch.copy();
    const original = scalar.getChanges();
    for (const patch of [batch, scalar]) {
      patch.spliceOld(p(4), p(38), p(50));
      patch.splice(p(100, 5), p(3), p(1, 2));
    }
    assert.deepEqual(batch.getChanges(), scalar.getChanges());
    assert.deepEqual(copy.getChanges(), original);
  }
});

test("compose two row batches with gaps, preceding line changes and multiple edits on each row", (t) => {
  const count = 128;
  const source = "0123456789abcdefghij\n".repeat(count + 4);
  const base = new Patch();
  const p = (row, column) => ({ row, column });
  // Insert an unrelated line, then place independent edits on either side
  // of the column, including some touching the incoming replacements.
  base.splice(p(0, 0), position(""), position("extra\n"), "", "extra\n");
  for (let row = 1; row <= count; row++) {
    if (row % 3 === 0) base.splice(p(row, 12), position("c"), position("ZZ"), "c", "ZZ");
    if (row % 4 === 0) base.splice(p(row, 4), position("4"), position(""), "4", "");
    if (row % 5 === 0) base.splice(p(row, 0), position(""), position("A"), "", "A");
  }
  base.splice(p(count + 1, 1), position("1"), position("ZZ"), "1", "ZZ");
  const saved = base.serialize();
  const current = replay(source, base);
  const lines = current.split("\n");
  const changes = Array.from({ length: count }, (_, index) => {
    const row = index + 1;
    return {
      oldStart: p(row, 4),
      oldEnd: p(row, 6),
      newStart: p(row, 4),
      newEnd: p(row, 5),
      oldText: lines[row].slice(4, 6),
      newText: "X",
    };
  });
  const after = Patch.fromIndependentChanges(changes);
  const reference = base.copy();
  for (const h of changes)
    reference.splice(h.newStart, position(h.oldText), position(h.newText), h.oldText, h.newText);
  const scalar = t.mock.method(Patch.prototype, "splice");
  const merged = Patch.compose([base, after]);
  assert.equal(scalar.mock.callCount(), 0);
  assert.deepEqual(merged.serialize(), reference.serialize());
  const result = replay(source, merged);
  assert.equal(result, replay(current, after));
  assert.equal(replay(result, merged.invert()), source);
  assert.deepEqual(base.serialize(), saved);
});

test("line replacements compose with earlier whole and partial edits in saved coordinates", (t) => {
  const base = new Patch({ discardIdentityChanges: true });
  base.splice(position(""), position(""), position("heading\n"), "", "heading\n");
  let source = "intro\n";
  const edits = [];
  for (let i = 0; i < 80; i++) {
    const row = 2 + i * 2;
    const ending = i === 79 ? "" : i % 3 ? "\r\n" : "\n";
    const start = { row, column: 0 };
    const end = (text) => (ending ? { row: row + 1, column: 0 } : { row, column: text.length });
    const original = "base " + i + ending;
    let oldText = original;
    if (i % 4 === 0) {
      oldText = "intermediate " + i + "\n";
      base.splice(start, position(original), position(oldText), original, oldText);
    } else if (i % 4 === 1) {
      oldText = original.replace("se", "🦉s");
      base.splice({ row, column: 2 }, position("se"), position("🦉s"), "se", "🦉s");
    } else if (i % 4 === 2) {
      oldText = ">" + original;
      base.splice(start, position(""), position(">"), "", ">");
    }
    source += original + (ending ? "context\n" : "");
    const newText = i % 8 === 0 ? original : "updated " + i + ending;
    edits.push({
      oldStart: start,
      newStart: start,
      oldEnd: end(oldText),
      newEnd: end(newText),
      oldText,
      newText,
    });
  }
  const draft = replay(source, base);
  const after = Patch.fromIndependentChanges(edits);
  const saved = base.serialize();
  const expected = base.copy();
  for (const edit of edits)
    expected.splice(
      edit.newStart,
      position(edit.oldText),
      position(edit.newText),
      edit.oldText,
      edit.newText,
    );
  const scalar = t.mock.method(Patch.prototype, "splice");
  const result = Patch.compose([base, after]);
  assert.equal(scalar.mock.callCount(), 0);
  assert.deepEqual(result.serialize(), expected.serialize());
  const text = replay(source, result);
  assert.equal(text, replay(draft, after));
  assert.equal(replay(text, result.invert()), source);
  assert.deepEqual(base.serialize(), saved);
});

test("line composition falls back when a shared boundary could join two changes", () => {
  const PieceTree = require("../../../src/text/model/piece-tree");
  const p = (row, column = 0) => ({ row, column });
  const line = (row) => ({
    oldRange: { start: p(row), end: p(row + 1) },
    newRange: { start: p(row), end: p(row + 1) },
    removed: new PieceTree("old\r\n"),
    inserted: new PieceTree("new\n"),
  });
  const base = new Patch({ discardIdentityChanges: true });
  assert.equal(base.composeRowEdits([line(3), line(2)]), null);
  base.splice(p(1, 4), position(""), position("\nold"), "", "\nold");
  const saved = base.serialize();
  assert.equal(base.composeRowEdits([line(2)]), null);
  assert.deepEqual(base.serialize(), saved);
  const next = new Patch({ discardIdentityChanges: true });
  next.splice(p(2, 1), position(""), position("l"), "", "l");
  next.splice(p(3), position(""), position("prefix"), "", "prefix");
  assert.equal(next.composeRowEdits([line(2)]), null);
});

test("row composition agrees with scalar splices across random earlier edits", () => {
  const source = "0123456789abcdefghij\n".repeat(90);
  for (let seed = 1; seed <= 12; seed++) {
    const random = rng(seed);
    const base = new Patch({ discardIdentityChanges: true });
    const lines = source.split("\n");
    for (let i = 0; i < 96; i++) {
      const row = random(90),
        column = random(14);
      const oldText = lines[row].slice(column, column + random(3));
      const newText = ["", "Q", "😀", "xy"][random(4)];
      base.splice({ row, column }, position(oldText), position(newText), oldText, newText);
      lines[row] =
        lines[row].slice(0, column) + newText + lines[row].slice(column + oldText.length);
    }
    const start = lines.join("\n");
    assert.equal(replay(source, base), start);
    const edits = Array.from({ length: 80 }, (_, row) => {
      const column = random(13);
      const oldText = lines[row].slice(column, column + random(4));
      const newText = ["xyz", "Y", "", "🦉"][random(4)];
      return {
        oldStart: { row, column },
        oldEnd: { row, column: column + oldText.length },
        newStart: { row, column },
        newEnd: { row, column: column + newText.length },
        oldText,
        newText,
      };
    });
    const batch = Patch.fromIndependentChanges(edits);
    const expected = base.copy();
    for (const h of edits)
      expected.splice(h.newStart, position(h.oldText), position(h.newText), h.oldText, h.newText);
    const composed = Patch.compose([base, batch]);
    assert.deepEqual(composed.serialize(), expected.serialize(), "seed " + seed);
    assert.equal(replay(source, composed), replay(start, batch));
  }
});

test("buffer splices detach their points without materializing either text fragment", (t) => {
  const PieceTree = require("../../../src/text/model/piece-tree");
  const patch = new Patch();
  const oldText = new PieceTree("α\r\nxyz"),
    newText = new PieceTree("😀\nQ");
  patch.splice(
    position("prefix:"),
    oldText.positionAt(oldText.length),
    newText.positionAt(newText.length),
    oldText,
    newText,
  );
  const flatten = t.mock.method(PieceTree.prototype, "toString");
  const [record] = patch.getSourceChanges();
  assert.ok(record.oldTextSource.equals(oldText));
  assert.ok(record.newTextSource.equals(newText));
  assert.equal(flatten.mock.callCount(), 0);
  record.oldStart.column = 40;
  record.newEnd.row = 91;
  const [snapshot] = patch.getChanges();
  assert.deepEqual(snapshot.oldStart, position("prefix:"));
  assert.deepEqual(snapshot.newEnd, position("prefix:😀\nQ"));
  assert.equal(flatten.mock.callCount(), 0);
  assert.equal(snapshot.oldText, "α\r\nxyz");
  assert.equal(snapshot.newText, "😀\nQ");
});
