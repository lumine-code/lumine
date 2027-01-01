const { test } = require("node:test");
const assert = require("node:assert/strict");
const { diffChars } = require("diff");
const TextStore = require("../../../src/buffer/text-store");
const { PieceTree, TextPatch } = require("../../../src/text/model/text-model");

function compareWithCharacterDiff(before, after) {
  const store = new TextStore(before);
  const source = store.getTextSnapshot();
  const target = new PieceTree(after);
  // Match the physical prefix and suffix that the store trims before
  // comparing characters. Collect offsets from the reference independently.
  const start = source.commonPrefixLength(target);
  const tail = source.commonSuffixLength(target, Math.min(source.length, target.length) - start);
  const parts = diffChars(
    before.slice(start, before.length - tail),
    after.slice(start, after.length - tail),
  );
  let oldOffset = start;
  let newOffset = start;
  const expected = [];
  for (let i = 0; i < parts.length;) {
    const part = parts[i];
    if (!part.added && !part.removed) {
      oldOffset += part.value.length;
      newOffset += part.value.length;
      i++;
      continue;
    }
    const a = oldOffset,
      b = newOffset;
    while (i < parts.length && (parts[i].removed || parts[i].added)) {
      const change = parts[i++];
      if (change.removed) oldOffset += change.value.length;
      else newOffset += change.value.length;
    }
    expected.push([
      a,
      oldOffset,
      b,
      newOffset,
      before.slice(a, oldOffset),
      after.slice(b, newOffset),
    ]);
  }
  const actual = store
    .diff(target)
    .getChanges()
    .map((c) => [
      source.offsetAt(c.oldStart),
      source.offsetAt(c.oldEnd),
      target.offsetAt(c.newStart),
      target.offsetAt(c.newEnd),
      c.oldText,
      c.newText,
    ]);
  assert.deepEqual(actual, expected);
}

function fixture(words, count = 72) {
  return Array.from(
    { length: count },
    (_, i) =>
      "const 🌳_" +
      i +
      " = " +
      words[i % words.length] +
      "; // untouched" +
      (i % 2 ? "\r\n" : "\n"),
  ).join("");
}

test("aligned substitutions use the same boundaries as a character comparison", (t) => {
  const splices = t.mock.method(TextPatch.prototype, "splice");
  for (const [a, b] of [
    [["red"], ["box"]],
    [
      ["OLD", "aaa", "000"],
      ["xyz", "bbb", "987"],
    ],
    [
      ["zero5", "zero5", "same"],
      ["zero9", "zero9", "same"],
    ],
    [["雪"], ["海"]],
    [["xx"], ["longer"]],
    [[""], ["one"]],
    [["nine"], [""]],
    [
      ["x", "xyz", ""],
      ["abc", "", "ββ"],
    ],
    [
      ["aaa", "x"],
      ["b", "ccb"],
    ],
    [["9"], ["10"]],
  ])
    compareWithCharacterDiff(fixture(a, 99), fixture(b, 99));
  assert.equal(splices.mock.callCount(), 0);
});

test("ambiguous neighbours, swaps and surrogate edits keep the character comparison", (t) => {
  const splices = t.mock.method(TextPatch.prototype, "splice");
  for (const [a, b] of [
    [["aa"], ["ab"]],
    [["bob"], ["obo"]],
    [
      ["ab", "ba"],
      ["ba", "ab"],
    ],
    [["axc"], ["bxd"]],
    [["🦊"], ["🐝"]],
    [["xx"], ["xxxy"]],
    [["\ud83c\udf12"], ["\ud83c#\udf12"]],
    [["\ud83c#\udf12"], ["\ud83c\udf12"]],
  ]) {
    const before = splices.mock.callCount();
    compareWithCharacterDiff(fixture(a), fixture(b));
    assert.ok(splices.mock.callCount() > before);
  }
});

test("a short set of changes keeps the ordinary diff path", (t) => {
  const splices = t.mock.method(TextPatch.prototype, "splice");
  compareWithCharacterDiff(fixture(["a"], 63), fixture(["b"], 63));
  assert.ok(splices.mock.callCount() > 0);
  const before = splices.mock.callCount();
  compareWithCharacterDiff(fixture(["a"], 64), fixture(["b"], 64));
  assert.equal(splices.mock.callCount(), before);
});
