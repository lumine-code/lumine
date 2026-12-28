const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const TextBuffer = require("../../../src/buffer/text-buffer");
const {
  compactPatchChanges,
  patchFromChanges,
  extentForText,
} = require("../../../src/buffer/text-changes");
const { traverse } = require("../../../src/text/point-arithmetic");

function plain(changes) {
  return changes.map((change) => ({
    oldStart: [change.oldStart.row, change.oldStart.column],
    oldEnd: [change.oldEnd.row, change.oldEnd.column],
    newStart: [change.newStart.row, change.newStart.column],
    newEnd: [change.newEnd.row, change.newEnd.column],
    oldText: change.oldText,
    newText: change.newText,
  }));
}

describe("single-change compaction", () => {
  it("matches patch composition for independent rows in arbitrary order", () => {
    let seed = 73;
    const random = (max) => {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      return seed % max;
    };
    const texts = ["", "# ", "😀", "é\t", "\r", "value"];
    for (let trial = 0; trial < 100; trial++) {
      const changes = Array.from({ length: 24 }, (_, row) => {
        const column = random(8),
          oldText = texts[random(texts.length)],
          newText = texts[random(texts.length)];
        return {
          oldStart: { row, column },
          newStart: { row, column },
          oldEnd: { row, column: column + oldText.length },
          newEnd: { row, column: column + newText.length },
          oldText,
          newText,
        };
      });
      for (let i = changes.length - 1; i > 0; i--) {
        const j = random(i + 1);
        [changes[i], changes[j]] = [changes[j], changes[i]];
      }
      assert.deepEqual(
        plain(compactPatchChanges(changes)),
        plain(patchFromChanges(changes).getChanges()),
      );
    }
  });

  it("uses full composition for overlapping edits and changes that move subsequent rows", () => {
    const first = {
      oldStart: { row: 0, column: 0 },
      oldEnd: { row: 0, column: 0 },
      newStart: { row: 0, column: 0 },
      newEnd: { row: 0, column: 2 },
      oldText: "",
      newText: "ab",
    };
    for (const second of [
      {
        oldStart: { row: 0, column: 1 },
        oldEnd: { row: 0, column: 2 },
        newStart: { row: 0, column: 1 },
        newEnd: { row: 0, column: 2 },
        oldText: "b",
        newText: "X",
      },
      {
        oldStart: { row: 1, column: 0 },
        oldEnd: { row: 1, column: 0 },
        newStart: { row: 1, column: 0 },
        newEnd: { row: 2, column: 0 },
        oldText: "",
        newText: "\r\n",
      },
    ])
      assert.deepEqual(
        plain(compactPatchChanges([first, second])),
        plain(patchFromChanges([first, second]).getChanges()),
      );
  });

  it("preserves markers, transaction summaries and history for a bulk column edit", () => {
    const source = "value = '🦉'\r\n".repeat(100);
    const buffer = new TextBuffer(source);
    const marker = buffer.markPosition([50, 5]);
    const transactions = [];
    buffer.onDidChangeText((event) => transactions.push(event.changes));
    try {
      buffer.transact(() => {
        for (let row = 0; row < 100; row++) buffer.insert([row, 0], "# ");
      });
      assert.deepEqual(marker.getHeadPosition().toArray(), [50, 7]);
      assert.equal(transactions.length, 1);
      assert.equal(transactions[0].length, 100);
      assert.equal(
        transactions[0].every((change) => change.newText === "# "),
        true,
      );
      const edited = buffer.getText();
      buffer.undo();
      assert.equal(buffer.getText(), source);
      assert.deepEqual(marker.getHeadPosition().toArray(), [50, 5]);
      buffer.redo();
      assert.equal(buffer.getText(), edited);
      assert.deepEqual(marker.getHeadPosition().toArray(), [50, 7]);
    } finally {
      buffer.destroy();
    }
  });

  it("counts UTF-16 columns and advances rows only at LF", () => {
    for (const text of ["", "\r", "\r\n", "😀e\u0301", "a\r\nb\nc\r", "line\n".repeat(10000)]) {
      const lines = text.split("\n");
      assert.deepEqual(extentForText(text), { row: lines.length - 1, column: lines.at(-1).length });
    }
  });

  it("matches patch compaction for empty, Unicode, line-ending and rebased changes", () => {
    const texts = ["", "abc", "A😀B", "\r\n", "a\rb\nc", "a\nb\n"];
    for (const oldText of texts) {
      for (const newText of texts) {
        for (let row = 0; row < 6; row++) {
          const oldStart = { row, column: 3 };
          const newStart = { row: 6 - row, column: 7 };
          const change = {
            oldStart,
            oldEnd: traverse(oldStart, extentForText(oldText)),
            newStart,
            newEnd: traverse(newStart, extentForText(newText)),
            oldText,
            newText,
          };
          assert.deepEqual(
            plain(compactPatchChanges([change])),
            plain(patchFromChanges([change]).getChanges()),
          );
        }
      }
    }
  });

  it("does not freeze or alias the caller's points when the result is retained", () => {
    const change = {
      oldStart: { row: 1, column: 2 },
      oldEnd: { row: 1, column: 3 },
      newStart: { row: 0, column: 1 },
      newEnd: { row: 0, column: 3 },
      oldText: "x",
      newText: "yz",
    };
    const [result] = compactPatchChanges([change]);
    for (const key of ["oldStart", "oldEnd", "newStart", "newEnd"]) Object.freeze(result[key]);
    change.newStart.column = 9;
    assert.equal(result.newStart.column, 1);
    assert.equal(Object.isFrozen(change.oldStart), false);
    assert.equal(Object.isFrozen(change.oldEnd), false);
    assert.equal(Object.isFrozen(change.newEnd), false);
  });

  it("preserves coordinate coercion, saturation and negative-zero normalization", () => {
    for (const start of [
      { row: 0.5, column: 1.75 },
      { row: -0, column: -0 },
      { row: 0xfffffffe, column: 4 },
      { row: Infinity, column: 0 },
    ]) {
      const change = {
        oldStart: { row: 0, column: 0 },
        oldEnd: { row: 2, column: 2 },
        newStart: start,
        newEnd: { row: start.row, column: start.column + 1 },
        oldText: "a\nb\ncc",
        newText: "x",
      };
      assert.deepEqual(
        plain(compactPatchChanges([change])),
        plain(patchFromChanges([change]).getChanges()),
      );
    }
  });

  it("reports the same integer edit coordinates for a fractional insertion", () => {
    const buffer = new TextBuffer("abc");
    let change;
    buffer.onDidChangeText((event) => {
      change = event.changes[0];
    });
    try {
      buffer.insert([0, 1.75], "X");
      assert.equal(buffer.getText(), "aXbc");
      assert.deepEqual(change.oldRange.serialize(), [
        [0, 1],
        [0, 1],
      ]);
      assert.deepEqual(change.newRange.serialize(), [
        [0, 1],
        [0, 2],
      ]);
      assert.equal(buffer.undo(), true);
      assert.equal(buffer.getText(), "abc");
    } finally {
      buffer.destroy();
    }
  });

  it("preserves grouped and stopped-changing events through nested edits, undo and redo", () => {
    const buffer = new TextBuffer("abc\r\ndef");
    const transactions = [];
    const stopped = [];
    buffer.onDidChangeText((event) => transactions.push(event.changes));
    buffer.onDidStopChanging((event) => stopped.push(event));
    try {
      buffer.transact(() => {
        buffer.insert([0, 1], "😀");
        buffer.transact(() => buffer.insert([1, 2], "\nX"));
      });
      const edited = buffer.getText();
      assert.equal(transactions.length, 1);
      assert.equal(transactions[0].length, 2);
      assert.equal(buffer.undo(), true);
      assert.equal(buffer.getText(), "abc\r\ndef");
      assert.equal(buffer.redo(), true);
      assert.equal(buffer.getText(), edited);
      buffer.emitDidStopChangingEvent();
      assert.equal(stopped.length, 1);
      assert.equal(stopped[0].transactions.length, 3);
      assert.equal(stopped[0].changes.length, 2);
      assert.deepEqual(
        stopped[0].changes.map((change) => change.newText),
        ["😀", "\r\nX"],
      );
    } finally {
      buffer.destroy();
    }
  });

  it("keeps the public checkpoint result materialized after internal transaction grouping", () => {
    const buffer = new TextBuffer("abc");
    try {
      const checkpoint = buffer.createCheckpoint();
      buffer.insert([0, 1], "X");
      const changes = buffer.groupChangesSinceCheckpoint(checkpoint);
      assert.equal(Array.isArray(changes), true);
      assert.equal(changes[0].newText, "X");
      assert.equal(buffer.undo(), true);
      assert.equal(buffer.getText(), "abc");
    } finally {
      buffer.destroy();
    }
  });

  it("keeps public event ranges independent of the retained stopped-changing transaction", () => {
    const buffer = new TextBuffer("abc");
    let transaction;
    buffer.onDidChangeText((event) => {
      event.changes[0].newRange.end.column = 0;
      assert.equal(event.changes[0].newRange.end.column, 0);
    });
    buffer.onDidStopChanging((event) => {
      transaction = event.transactions[0];
    });
    try {
      buffer.insert([0, 1], "X");
      buffer.emitDidStopChangingEvent();
      assert.equal(transaction.changes[0].newRange.end.column, 2);
      assert.equal(buffer.getText(), "aXbc");
    } finally {
      buffer.destroy();
    }
  });
});

describe("reverse multiline compaction", () => {
  function replacement(row, column, oldText, newText) {
    const start = { row, column };
    return {
      oldStart: start,
      newStart: start,
      oldEnd: traverse(start, extentForText(oldText)),
      newEnd: traverse(start, extentForText(newText)),
      oldText,
      newText,
    };
  }

  it("preserves original and final coordinates for separate rows and variable widths", (t) => {
    const { TextPatch, PieceTree } = require("../../../src/text/model/text-model");
    const make = t.mock.method(TextPatch, "fromIndependentChanges");
    for (const ending of ["\n", "\r\n"]) {
      const changes = Array.from({ length: 129 }, (_, i) => {
        const change = replacement(
          3 * i,
          i % 4,
          "before" + ending + "α",
          "🚲" + ending + "result" + i,
        );
        return {
          ...change,
          oldTextSource: new PieceTree(change.oldText),
          newTextSource: new PieceTree(change.newText),
        };
      }).reverse();
      const expected = plain(patchFromChanges(changes).getChanges());
      make.mock.resetCalls();
      const compact = compactPatchChanges(changes);
      assert.equal(make.mock.callCount(), 1);
      assert.deepEqual(plain(compact), expected);
      assert.equal(compact[0].newTextSource.toString(), changes.at(-1).newText);
      const retained = compact.at(-1);
      changes[0].oldStart.column++;
      changes[0].oldEnd.row++;
      assert.equal(retained.oldStart.column, expected.at(-1).oldStart[1]);
      assert.equal(retained.oldEnd.row, expected.at(-1).oldEnd[0]);
    }
  });

  it("retains sequential composition at a shared row, a row shift or a change of direction", () => {
    const at = (row) => replacement(row, 0, "old\r\n", "new text\r\n");
    for (const changes of [
      [at(2), at(1)],
      [at(2), replacement(1, 0, "a\nb", "new\nlonger")],
      [at(5), replacement(1, 2, "old", "new\n")],
      [at(8), at(3), at(5)],
      [at(4), { ...at(0), oldStart: { row: 0, column: 1 }, oldEnd: { row: 1, column: 0 } }],
    ]) {
      assert.deepEqual(
        plain(compactPatchChanges(changes)),
        plain(patchFromChanges(changes).getChanges()),
      );
    }
  });
});
