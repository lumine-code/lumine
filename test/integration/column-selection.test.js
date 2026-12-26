const { describe, beforeEach, afterEach, it, mock } = require("node:test");
afterEach(() => mock.restoreAll());
const assert = require("node:assert/strict");
const { isDeepStrictEqual } = require("node:util");
const TextEditor = require("../../src/text-editor");

describe("Column selection sessions", () => {
  let editor;
  beforeEach(() => {
    editor = new TextEditor();
    editor.setText("0123456789\n".repeat(150));
  });
  afterEach(() => editor.destroy());

  it("publishes one layer update only on commit and keeps the original marker on cancellation", (t) => {
    const original = editor.getLastSelection();
    const updates = t.mock.fn();
    editor.onDidUpdateDecorations(updates);
    let ended = 0;
    const session = editor.beginColumnSelection([0, 2], { onDidEnd: () => ended++ });
    session.update([100, 6]);
    session.update([130, 3]);
    assert.ok(!(updates.mock.callCount() > 0));
    const next = editor.beginColumnSelection([90, 6]);
    assert.equal(ended, 1);
    assert.equal(editor.getLastSelection(), original);
    session.commit();
    next.update([1, 2]);
    next.commit();
    next.commit();
    assert.equal(updates.mock.callCount(), 1);
    assert.equal(editor.getCursorCount(), 90);
    assert.deepEqual(editor.getLastCursor().getBufferPosition().serialize(), [1, 2]);
    assert.equal(
      editor.getSelections().every((s) => s.isReversed()),
      true,
    );
  });

  it("keeps the active cursor on the last eligible row when the pointer overshoots", () => {
    editor.setText("abcd\nefgh\ni");
    const session = editor.beginColumnSelection([0, 2]);
    session.update([2, 4]);
    const head = editor.getDisplayCursorBufferPosition();
    assert.deepEqual(head.serialize(), [1, 4]);
    assert.deepEqual(editor.getDisplaySelection().head, head);
    session.commit();
    assert.deepEqual(editor.getCursorBufferPosition(), head);
  });

  it("uses clipped columns to decide whether blank rows remain visible above a hard tab", () => {
    editor.setText("\n\n\n\tvalue");
    editor.update({ tabLength: 4 });
    const session = editor.beginColumnSelection([0, 0]);
    session.update([3, 1]);
    assert.equal(session.screenEntries(0, 1).length, 2);
    assert.equal(editor.getSelectionPreviewRows().cursorCount, 4);
    session.commit();
    assert.deepEqual(
      editor.getCursorBufferPositions().map((item) => item.serialize()),
      [
        [0, 0],
        [1, 0],
        [2, 0],
        [3, 0],
      ],
    );
  });

  it("leaves only the newest session alive when an end callback starts a gesture", (t) => {
    let newest;
    const first = editor.beginColumnSelection([0, 2], {
      onDidEnd() {
        newest = editor.beginColumnSelection([1, 1]);
        newest.update([2, 2]);
      },
    });
    first.update([0, 3]);
    const ended = t.mock.fn();
    const retired = editor.beginColumnSelection([3, 3], { onDidEnd: ended });
    retired.update([4, 4]);
    retired.cancel();
    assert.equal(ended.mock.callCount(), 1);
    assert.deepEqual(editor.getSelectionPreview().head.serialize(), [2, 2]);
    newest.commit();
    assert.deepEqual(
      editor.getSelectedBufferRanges().map((item) => item.serialize()),
      [
        [
          [1, 1],
          [1, 2],
        ],
        [
          [2, 1],
          [2, 2],
        ],
      ],
    );
    assert.equal(editor.getSelectionPreview(), null);
  });

  it("releases the editor even when the gesture end observer throws", (t) => {
    const buffer = editor.getBuffer();
    const ended = t.mock.fn();
    editor.onDidDestroy(ended);
    editor.beginColumnSelection([0, 2], {
      onDidEnd() {
        throw new Error("end");
      },
    });
    assert.throws(
      () => editor.destroy(),
      (error) => error instanceof Error && error.message === "end",
    );
    assert.equal(ended.mock.callCount(), 1);
    assert.equal(buffer.isDestroyed(), true);
  });

  it("finishes destroying merged selections when removal observers throw", () => {
    let removed = 0;
    const subscription = editor.onDidRemoveSelection(() => {
      removed++;
      throw new Error("observer failed");
    });
    const ranges = [0, 1, 2].flatMap((row) => [
      [
        [row, 0],
        [row, 2],
      ],
      [
        [row, 1],
        [row, 4],
      ],
    ]);
    try {
      assert.throws(() => editor.setSelectedBufferRanges(ranges), AggregateError);
    } finally {
      subscription.dispose();
    }
    assert.equal(removed, 3);
    assert.equal(editor.getCursorCount(), 3);
    assert.equal(editor.selectionsMarkerLayer.getMarkerCount(), 3);
    assert.equal(editor.cursorsByMarkerId.size, 3);
    editor.setCursorBufferPosition([0, 0]);
    assert.equal(editor.selectionsMarkerLayer.getMarkerCount(), 1);
  });

  it("ignores an older queued command after a new gesture has started", async (t) => {
    let finish;
    const pending = editor.dispatchTextInput(
      { kind: "insert" },
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    const replay = t.mock.fn();
    const queued = editor.dispatchTextInput({ kind: "delete" }, replay);
    const drag = editor.beginColumnSelection([0, 2]);
    drag.update([2, 4]);
    finish(true);
    await pending;
    assert.equal(await queued, false);
    assert.ok(!(replay.mock.callCount() > 0));
    assert.equal(editor.getSelectionPreviewRows().cursorCount, 3);
  });

  it("delivers the first key aimed at a new column after cancelling older input", async () => {
    let finish;
    const pending = editor.dispatchTextInput(
      { kind: "insert" },
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    const previousKey = editor.dispatchTextInput({ kind: "delete" }, () => editor.backspace());
    const drag = editor.beginColumnSelection([0, 2]);
    drag.update([2, 2]);
    const freshKey = editor.dispatchTextInput({ kind: "insert", text: "X" }, () =>
      editor.insertText("X"),
    );
    finish(false);
    await pending;
    assert.equal(await previousKey, false);
    await freshKey;
    assert.equal(editor.lineTextForBufferRow(0), "01X23456789");
    assert.equal(editor.lineTextForBufferRow(2), "01X23456789");
    assert.equal(editor.getCursorCount(), 3);
  });

  it("uses the preview as the clipboard target and rejects a paste superseded by a drag", async () => {
    editor.setSelectedBufferRange([
      [0, 0],
      [0, 2],
    ]);
    const session = editor.beginColumnSelection([1, 2]);
    session.update([3, 4]);
    let copied;
    await editor.cutSelectedText({
      clipboard: {
        write(text) {
          copied = text;
        },
      },
    });
    assert.equal(copied, "23\n23\n23");
    assert.equal(editor.lineTextForBufferRow(0), "0123456789");
    assert.equal(editor.lineTextForBufferRow(2), "01456789");
    const before = editor.getText();
    const paste = editor.pasteText({
      clipboard: { readWithMetadata: async () => ({ text: "stale" }) },
    });
    const newer = editor.beginColumnSelection([2, 1]);
    newer.update([4, 2]);
    await paste;
    assert.equal(editor.getText(), before);
    assert.deepEqual(editor.getSelectionPreview().head.serialize(), [4, 2]);
  });

  it("preserves the ordering of unrelated selections when the box absorbs earlier cursors", () => {
    editor.setSelectedBufferRanges(
      [
        [
          [2, 3],
          [2, 3],
        ],
        [
          [7, 4],
          [7, 6],
        ],
        [
          [0, 4],
          [0, 4],
        ],
      ],
      { reversed: true },
    );
    const survivor = editor.getSelections()[1];
    const session = editor.beginColumnSelection([2, 2], { preserve: true });
    session.update([0, 5]);
    session.commit();
    assert.equal(editor.getSelections()[0], survivor);
    assert.equal(survivor.isReversed(), true);
    assert.deepEqual(
      editor.getSelectedBufferRanges().map((item) => item.serialize()),
      [
        [
          [7, 4],
          [7, 6],
        ],
        [
          [2, 2],
          [2, 5],
        ],
        [
          [1, 2],
          [1, 5],
        ],
        [
          [0, 2],
          [0, 5],
        ],
      ],
    );
  });

  it("reports the moving head without emitting cursor mutations or intermediate commit positions", (t) => {
    editor.setCursorBufferPosition([0, 1]);
    const preview = t.mock.fn();
    const moved = t.mock.fn();
    const displayed = [];
    editor.onDidChangeSelectionPreview(preview);
    editor.onDidChangeCursorBufferPosition(moved);
    editor.onDidChangeDisplayCursorBufferPosition((p) => displayed.push(p.toArray()));
    const session = editor.beginColumnSelection([0, 2]);
    session.update([110, 30]);
    session.update([110, 30]);
    const value = editor.getSelectionPreview();
    assert.equal(value.kind, "column");
    assert.deepEqual(value.head.serialize(), [110, 30]);
    assert.deepEqual(value.bufferPosition.serialize(), [110, 10]);
    assert.equal(Object.isFrozen(value), true);
    assert.equal(Object.isFrozen(value.head), true);
    assert.deepEqual(editor.getCursorBufferPosition().serialize(), [0, 1]);
    assert.ok(!(moved.mock.callCount() > 0));
    assert.equal(preview.mock.callCount(), 1);
    session.commit();
    assert.deepEqual(preview.mock.calls.at(-1).arguments, [null]);
    assert.equal(editor.getSelectionPreview(), null);
    assert.deepEqual(displayed, [[110, 10]]);
    const another = editor.beginColumnSelection([3, 5]);
    another.update([1, 1]);
    another.cancel();
    assert.deepEqual(displayed, [
      [110, 10],
      [1, 1],
      [110, 10],
    ]);
  });

  it("shares compressed row runs and translates only the changing block on vertical moves", (t) => {
    editor.setText("ab\n\nabcdef\n".repeat(1000));
    const session = editor.beginColumnSelection([0, 2]);
    session.update([2600, 5]);
    const preview = editor.getSelectionPreviewRows();
    assert.deepEqual(preview.cursorRows.slice(0, 2), [
      { first: 0, last: 0 },
      { first: 2, last: 3 },
    ]);
    assert.deepEqual(preview.selectionRows[0], { first: 2, last: 2 });
    assert.equal(editor.getSelectionPreviewRows(), preview);
    const translate = t.mock.method(editor, "bufferRangesForScreenColumnBlock");
    session.update([2601, 5]);
    editor.getSelectionPreviewRows();
    assert.equal(translate.mock.callCount(), 1);
    assert.ok(translate.mock.calls.at(0).arguments[0] > 2500);
    session.cancel();
    assert.equal(editor.getSelectionPreviewRows(), null);
  });

  it("switches between bare cursors and ranges across cached block boundaries", () => {
    editor.setText("\n".repeat(1024) + "text");
    const session = editor.beginColumnSelection([0, 0]);
    session.update([1023, 4]);
    assert.deepEqual(editor.getSelectionPreviewRows().cursorRows, [{ first: 0, last: 1023 }]);
    session.update([1024, 4]);
    assert.deepEqual(editor.getSelectionPreviewRows().cursorRows, [{ first: 1024, last: 1024 }]);
    session.update([800, 4]);
    assert.deepEqual(editor.getSelectionPreviewRows().cursorRows, [{ first: 0, last: 800 }]);
  });

  it("hits the preview for decorations while normal queries keep the committed targets", () => {
    editor.setSelectedBufferRange([
      [0, 1],
      [0, 2],
    ]);
    const hits = (row, column, opts = { includePreview: true }) =>
      editor.selectionIntersectsBufferRange(
        [
          [row, column],
          [row, column],
        ],
        opts,
      );
    const drag = editor.beginColumnSelection([0, 4]);
    drag.update([10, 7]);
    assert.equal(hits(0, 1), false);
    assert.equal(hits(0, 1, {}), true);
    assert.equal(hits(9, 5), true);
    drag.update([10, 7], { preserve: true });
    assert.equal(hits(0, 1), true);
    assert.equal(hits(0, 3), false);
    assert.equal(hits(9, 5), true);
    drag.commit();
    assert.equal(hits(9, 5), true);
    assert.equal(hits(0, 1), true);
  });

  it("keeps cursor row multiplicity through wraps, folds and overlap with a preserved selection", () => {
    editor.setText("one two three four five six seven eight nine ten\nshort\n\n".repeat(12));
    editor.setSoftWrapped(true);
    editor.setEditorWidthInChars(16);
    editor.foldBufferRowRange(3, 6);
    editor.setSelectedBufferRange([
      [0, 1],
      [0, 6],
    ]);
    const session = editor.beginColumnSelection([20, 6], { preserve: true });
    session.update([0, 2]);
    const preview = editor.getSelectionPreviewRows();
    const expand = (runs) =>
      runs.flatMap(({ first, last }) =>
        Array.from({ length: last - first + 1 }, (_, i) => first + i),
      );
    session.commit();
    const rows = editor
      .getCursorBufferPositions()
      .map((p) => p.row)
      .sort((a, b) => a - b);
    assert.deepEqual(expand(preview.bufferRows), rows);
    assert.deepEqual(
      expand(preview.cursorRows),
      [...new Set(editor.getCursorScreenPositions().map((p) => p.row))].sort((a, b) => a - b),
    );
    assert.equal(preview.lastCursorRow, editor.getCursorScreenPosition().row);
  });

  it("reuses a column of cursors completely covered by a new block", (t) => {
    const first = editor.beginColumnSelection([0, 2]);
    first.update([149, 2]);
    first.commit();
    const add = t.mock.method(editor, "addSelectionForBufferRange");
    const remove = t.mock.method(editor, "destroySelections");
    const next = editor.beginColumnSelection([0, 2], { preserve: true });
    next.update([149, 6]);
    next.commit();
    assert.equal(editor.getCursorCount(), 150);
    assert.equal(editor.getLastSelection().getText(), "2345");
    assert.ok(!(add.mock.callCount() > 0));
    assert.ok(!(remove.mock.callCount() > 0));
  });

  it("selects individual spaces without changing the display layer's atomic tabs setting", () => {
    editor.update({ atomicSoftTabs: true, tabLength: 4 });
    editor.setText("    hello\n    world");
    const session = editor.beginColumnSelection([0, 1]);
    session.update([1, 2]);
    assert.equal(editor.hasAtomicSoftTabs(), true);
    assert.deepEqual(
      session.screenEntries(0, 1).map((entry) => entry.screenRange.serialize()),
      [
        [
          [0, 1],
          [0, 2],
        ],
        [
          [1, 1],
          [1, 2],
        ],
      ],
    );
    session.commit();
    assert.deepEqual(
      editor.getSelectedBufferRanges().map((item) => item.serialize()),
      [
        [
          [0, 1],
          [0, 2],
        ],
        [
          [1, 1],
          [1, 2],
        ],
      ],
    );
    assert.deepEqual(editor.getSelectedScreenRanges(), editor.getSelectedBufferRanges());
    assert.deepEqual(
      editor.getCursorScreenPositions().map((item) => item.serialize()),
      [
        [0, 2],
        [1, 2],
      ],
    );
    assert.equal(editor.hasAtomicSoftTabs(), true);
  });

  it("resolves column zero across offscreen content without querying individual line lengths", (t) => {
    editor.setText("\r\n\n".repeat(5000) + "hello");
    const session = editor.beginColumnSelection([0, 0]);
    const length = t.mock.method(editor, "lineLengthForScreenRow");
    session.update([9999, 3]);
    assert.equal(session.screenEntries(0, 1).length, 2);
    session.update([10000, 3]);
    assert.deepEqual(session.screenEntries(0, 1), []);
    assert.ok(length.mock.callCount() < 12);
    session.commit();
    assert.deepEqual(
      editor.getSelectedBufferRanges().map((item) => item.serialize()),
      [
        [
          [10000, 0],
          [10000, 3],
        ],
      ],
    );
  });

  it("does not publish an invalid corner or a box beyond every line end", () => {
    const original = editor.getSelectedBufferRanges();
    assert.throws(() => editor.beginColumnSelection([-1, 1]), RangeError);
    const session = editor.beginColumnSelection([1, 15]);
    assert.throws(() => session.update([9999999, 2]), RangeError);
    session.update([100, 17]);
    session.commit();
    assert.deepEqual(editor.getSelectedBufferRanges(), original);
  });

  it("compacts intersecting chains once, leaving touching nonempty ranges separate", (t) => {
    const ranges = [];
    for (let i = 0; i < 80; i++) {
      ranges.push(
        [
          [i, 0],
          [i, 3],
        ],
        [
          [i, 2],
          [i, 5],
        ],
        [
          [i, 4],
          [i, 7],
        ],
        [
          [i, 7],
          [i, 9],
        ],
      );
    }
    const destroy = t.mock.method(editor, "destroySelections");
    const counts = [];
    editor.onDidRemoveSelection(() => counts.push(editor.getCursorCount()));
    editor.setSelectedBufferRanges(ranges, { reversed: true });
    assert.equal(
      destroy.mock.calls.map((call) => call.arguments).filter(([items]) => items.length).length,
      1,
    );
    assert.deepEqual(counts, Array(160).fill(160));
    assert.deepEqual(
      editor
        .getSelectedBufferRanges()
        .slice(0, 2)
        .map((item) => item.serialize()),
      [
        [
          [0, 0],
          [0, 7],
        ],
        [
          [0, 7],
          [0, 9],
        ],
      ],
    );
    assert.equal(
      editor.getSelections().every((s) => s.isReversed()),
      true,
    );
  });
});

describe("Independent multicursor edits", () => {
  let editor;
  const count = 80;
  function setup(line, from, to = from) {
    editor = new TextEditor({ autoIndent: false });
    editor.setText((line + "\r\n").repeat(count));
    editor.setSelectedBufferRanges(
      Array.from({ length: count }, (_, i) => [
        [i, from],
        [i, to],
      ]).reverse(),
      { reversed: true },
    );
    editor.getBuffer().clearUndoStack();
    return mock.method(editor.getBuffer(), "applySelectionEdits");
  }
  afterEach(() => editor?.destroy());
  const state = () => ({
    text: editor.getText(),
    ranges: editor.getSelectedBufferRanges().map((r) => r.serialize()),
    reversed: editor.getSelections().map((s) => s.isReversed()),
  });
  for (const [operation, from, to, expected, column] of [
    ["insert", 1, 1, "aXYZbc", 4],
    ["insert", 1, 2, "aXYZc", 4],
    ["delete", 1, 1, "ac", 1],
    ["backspace", 1, 1, "bc", 0],
    ["backspace", 1, 2, "ac", 1],
    ["paste", 1, 2, "aXYZc", 4],
  ]) {
    it(
      operation + " on " + (from === to ? "empty" : "reversed") + " ranges is one reversible edit",
      async () => {
        const batch = setup("abc", from, to);
        const before = state();
        const events = [];
        editor.onDidInsertText(({ text, range }) => events.push([range.start.row, text]));
        if (operation === "insert") await editor.insertText("XYZ");
        else if (operation === "paste")
          await editor.pasteText({ clipboard: { readWithMetadata: () => ({ text: "XYZ" }) } });
        else editor[operation]();
        assert.equal(batch.mock.callCount(), 1);
        assert.equal(editor.getText(), (expected + "\r\n").repeat(count));
        assert.equal(
          editor.getSelections().every((s) => s.isEmpty()),
          true,
        );
        assert.deepEqual(editor.getLastCursor().getBufferPosition().serialize(), [0, column]);
        if (operation === "insert" || operation === "paste")
          assert.deepEqual(
            events,
            Array.from({ length: count }, (_, i) => [i, "XYZ"]),
          );
        const after = state();
        editor.undo();
        assert.deepEqual(state(), before);
        editor.redo();
        assert.deepEqual(state(), after);
      },
    );
  }

  it("publishes movement of a column of bare cursors after delivering the insertions", () => {
    setup("abcde", 2);
    const column = editor.beginColumnSelection([0, 2]);
    column.update([count - 1, 2]);
    column.commit();
    assert.equal(
      editor.getSelections().some((s) => s.marker.hasTail()),
      false,
    );
    let insertions = 0;
    const publications = [];
    editor.onDidInsertText(() => insertions++);
    editor.onDidChangeCursorBufferPosition(() => publications.push(insertions));
    editor.insertText("X");
    assert.deepEqual(publications, Array(count).fill(count));
  });

  it("edits the intended ranges even when a clear observer inserts a prefix", () => {
    setup("abcde", 2, 3);
    const before = state();
    let first = true;
    editor.onDidChangeSelectionBufferRange(({ textChanged }) => {
      if (first && !textChanged) {
        first = false;
        editor.setTextInBufferRange(
          [
            [1, 0],
            [1, 0],
          ],
          "Y",
        );
      }
    });
    editor.insertText("X");
    assert.equal(editor.lineTextForBufferRow(1), "YabXde");
    assert.deepEqual(editor.getCursorBufferPositions().at(-2).serialize(), [1, 4]);
    editor.undo();
    assert.deepEqual(state(), before);
  });

  it("keeps an explicit cursor move made by a selection observer", () => {
    setup("abcde", 2, 3);
    const other = editor.getSelections().at(-2);
    let first = true;
    editor.onDidChangeSelectionBufferRange(() => {
      if (!first) return;
      first = false;
      other.cursor.setBufferPosition([1, 5]);
    });
    editor.insertText("X");
    assert.deepEqual(other.cursor.getBufferPosition().serialize(), [1, 5]);
  });

  it("projects insertion ranges through edits by both preparation and publication observers", () => {
    setup("abcde", 2);
    const actual = [];
    let first = true;
    editor.onWillPublishTextInsertion(({ editor: target, range }) => {
      if (!first) return;
      first = false;
      target.setTextInBufferRange([range.end, range.end], "!");
      target.setTextInBufferRange(
        [
          [1, 0],
          [1, 0],
        ],
        "Y",
      );
    });
    editor.onDidInsertText(({ range }) => {
      actual.push(editor.getTextInBufferRange(range));
      if (actual.length === 2)
        editor.setTextInBufferRange(
          [
            [2, 0],
            [2, 0],
          ],
          "extra\n",
        );
    });
    const inserted = editor.insertText("X");
    assert.deepEqual(actual, Array(count).fill("X"));
    assert.deepEqual(inserted[0].serialize(), [
      [0, 2],
      [0, 3],
    ]);
    assert.deepEqual(inserted[1].serialize(), [
      [1, 3],
      [1, 4],
    ]);
    assert.deepEqual(inserted[2].serialize(), [
      [3, 2],
      [3, 3],
    ]);
    assert.ok(editor.getBuffer().transactionPositions.size === 0);
  });

  it("restores projection and history after a nested edit rolls back", () => {
    setup("abcde", 2);
    const before = state();
    const subscription = editor.onWillPublishTextInsertion(({ range }) => {
      if (range.start.row === 0) {
        assert.throws(
          () =>
            editor.transact(() => {
              editor.setTextInBufferRange(
                [
                  [1, 1],
                  [1, 5],
                ],
                "",
              );
              throw new Error("rollback");
            }),
          (error) => error instanceof Error && error.message === "rollback",
        );
      }
      if (range.start.row === 1) {
        assert.deepEqual(range.serialize(), [
          [1, 2],
          [1, 3],
        ]);
        throw new Error("stop");
      }
    });
    assert.throws(
      () => editor.insertText("X"),
      (error) => error instanceof Error && error.message === "stop",
    );
    subscription.dispose();
    assert.ok(editor.getBuffer().transactionPositions.size === 0);
    assert.deepEqual(state(), before);
  });

  it("pastes separate clipboard entries in buffer order", async () => {
    const batch = setup("abc", 1);
    const selections = Array.from({ length: count }, (_, i) => ({ text: String(i) }));
    await editor.pasteText({
      clipboard: { readWithMetadata: () => ({ text: "ignored", metadata: { selections } }) },
    });
    assert.equal(batch.mock.callCount(), 1);
    assert.equal(editor.lineTextForBufferRow(0), "a0bc");
    assert.equal(editor.lineTextForBufferRow(79), "a79bc");
  });

  it("notifies set observers once per keyboard action while per-cursor listeners keep every event", (t) => {
    setup("abc", 1);
    const changed = t.mock.fn();
    const cursor = t.mock.fn();
    editor.onDidChangeSelectionSet(changed);
    editor.onDidChangeCursorBufferPosition(cursor);
    editor.moveRight();
    assert.deepEqual(
      changed.mock.calls.map((call) => call.arguments),
      [[{ rangesChanged: true, textChanged: false }]],
    );
    assert.equal(cursor.mock.callCount(), count);
    changed.mock.resetCalls();
    cursor.mock.resetCalls();
    editor.insertText("x");
    assert.deepEqual(
      changed.mock.calls.map((call) => call.arguments),
      [[{ rangesChanged: true, textChanged: true }]],
    );
    assert.equal(cursor.mock.callCount(), count);
    changed.mock.resetCalls();
    const drag = editor.beginColumnSelection([0, 2]);
    drag.update([9, 2]);
    assert.ok(!(changed.mock.callCount() > 0));
    drag.commit();
    assert.equal(changed.mock.callCount(), 1);
    assert.equal(editor.getCursorCount(), 10);
  });

  it("groups a typing burst into one undo and publishes one selection set per command", (t) => {
    setup("abc", 1);
    editor.update({ undoGroupingInterval: 10000 });
    const before = state();
    const changed = t.mock.fn();
    editor.onDidChangeSelectionSet(changed);
    for (const text of "xyz") editor.insertText(text, { groupUndo: true });
    const after = state();
    assert.equal(editor.lineTextForBufferRow(0), "axyzbc");
    assert.equal(changed.mock.callCount(), 3);
    editor.undo();
    assert.equal(changed.mock.callCount(), 4);
    assert.deepEqual(state(), before);
    editor.redo();
    assert.equal(changed.mock.callCount(), 5);
    assert.deepEqual(state(), after);
  });

  it(
    "publishes every cursor in a dense typing burst and restores grouped history across wraps",
    { timeout: 30000 },
    async (t) => {
      await lumine.packages.activatePackage("language-javascript");
      editor = await lumine.workspace.open();
      editor.getElement().setUpdatedSynchronously(false);
      editor.update({ autoIndent: false, undoGroupingInterval: 10000 });
      const line = "const value = 42;";
      editor.setText((line + "\r\n").repeat(1400));
      editor.setGrammar(lumine.grammars.grammarForScopeName("source.js"));
      await editor.whenGrammarSettled();
      const drag = editor.beginColumnSelection([1399, 6]);
      drag.update([0, 6]);
      drag.commit();
      editor.setSoftWrapped(true);
      editor.setEditorWidthInChars(20);
      assert.equal(
        editor.getSelections().some((s) => s.marker.hasTail()),
        false,
      );
      const layer = editor.selectionsMarkerLayer.bufferMarkerLayer;
      const batch = t.mock.method(layer.index, "splicePointRows");
      const before = state();
      const active = editor.getLastSelection();
      const read = t.mock.method(active.marker.bufferMarker, "getRange");
      const check = editor.onDidInsertText(() => {
        check.dispose();
        const reads = read.mock.callCount();
        assert.equal(layer.index.hasDistinctPointRows, true);
        assert.equal(active.isEmpty(), true);
        assert.equal(read.mock.callCount(), reads);
      });
      const events = [];
      const watch = editor.onDidChangeSelectionRange((event) => events.push(event));
      for (const text of "abcdef") {
        events.length = 0;
        await editor.insertText(text, { groupUndo: true });
        assert.equal(events.length, 1400);
        for (const event of [events[0], events[750], events.at(-1)]) {
          assert.deepEqual(
            event.newScreenRange,
            editor.screenRangeForBufferRange(event.newBufferRange),
          );
        }
      }
      watch.dispose();
      assert.equal(batch.mock.callCount(), 6);
      assert.equal(layer.index.hasDistinctPointRows, true);
      await editor.whenGrammarSettled();
      const after = state();
      assert.equal(after.text, "const abcdefvalue = 42;\r\n".repeat(1400));
      assert.deepEqual(editor.getLastCursor().getBufferPosition().serialize(), [0, 12]);
      editor.undo();
      await editor.whenGrammarSettled();
      assert.deepEqual(state(), before);
      editor.redo();
      await editor.whenGrammarSettled();
      assert.deepEqual(state(), after);
    },
  );

  it("reports point moves to the set observer and honors range listeners installed by cursor callbacks", async (t) => {
    await lumine.packages.activatePackage("language-javascript");
    editor = new TextEditor({ autoIndent: false });
    editor.setText("const x=1;\n".repeat(128));
    editor.setGrammar(lumine.grammars.grammarForScopeName("source.js"));
    await editor.whenGrammarSettled();
    const drag = editor.beginColumnSelection([0, 6]);
    drag.update([127, 6]);
    drag.commit();
    const changed = t.mock.fn();
    editor.onDidChangeSelectionSet(changed);
    const ranges = t.mock.method(editor, "selectionBufferRangeChanged");
    editor.insertText("a");
    assert.equal(editor.hasDistinctPointSelections(), true);
    assert.deepEqual(
      changed.mock.calls.map((call) => call.arguments),
      [[{ textChanged: true, rangesChanged: true }]],
    );
    assert.ok(!(ranges.mock.callCount() > 0));

    const active = editor.getLastSelection();
    const moved = t.mock.fn();
    active.cursor.onDidChangeBufferPosition(() => active.onDidChangeBufferRange(moved));
    editor.insertText("b");
    assert.equal(moved.mock.callCount(), 1);
    assert.deepEqual(moved.mock.calls.at(0).arguments[0].newBufferRange.serialize(), [
      [127, 8],
      [127, 8],
    ]);
    assert.equal(changed.mock.callCount(), 2);
    await editor.whenGrammarSettled();
  });

  it("uses screen clipping for surrogate pairs and soft tabs", () => {
    const batch = setup("    \u{1f601}z", 4);
    editor.update({ atomicSoftTabs: true, tabLength: 4 });
    editor.delete();
    assert.equal(editor.lineTextForBufferRow(0), "    z");
    editor.backspace();
    assert.equal(editor.lineTextForBufferRow(0), "z");
    assert.equal(batch.mock.callCount(), 2);
  });

  it("keeps the scalar path for multiline input, same-row edits and cancelled text", () => {
    const batch = setup("abc", 1);
    const cancel = editor.onWillInsertText((e) => e.cancel());
    assert.equal(editor.insertText("no"), false);
    cancel.dispose();
    editor.insertText("x\ny");
    assert.equal(editor.getLineCount(), 161);
    editor.undo();
    editor.addCursorAtBufferPosition([0, 2]);
    editor.insertText("xy");
    assert.equal(editor.lineTextForBufferRow(0), "axybxyc");
    assert.ok(!(batch.mock.callCount() > 0));
  });
});

describe("Column selection on the editor surface", () => {
  let editor, component;
  beforeEach(async () => {
    const workspace = lumine.workspace.getElement();
    workspace.style.cssText = "width: 1000px;height:400px";
    attachToDOM(workspace);
    editor = await lumine.workspace.open();
    editor.update({ autoIndent: false, softWrapped: false });
    editor.getElement().setUpdatedSynchronously(false);
    component = editor.getElement().getComponent();
    editor.setText("abcde\nfghij\nklmno\npqrst\nuvwxy");
    editor.setCursorBufferPosition([0, 1]);
    component.updateSync();
  });
  afterEach(() => editor.destroy());
  function drag(from = 2, to = 2, preserve = false) {
    const session = editor.beginColumnSelection([1, from], { preserve });
    session.update([3, to]);
    return session;
  }
  const input = (data) =>
    component.didTextInput({ data, stopPropagation() {}, preventDefault() {} });

  it("applies overtype to every new cursor before inserting", () => {
    editor.setOvertypeMode(true);
    drag();
    input("X");
    assert.equal(editor.getText(), "abcde\nfgXij\nklXno\npqXst\nuvwxy");
    assert.equal(editor.getCursorCount(), 3);
  });

  it("captures the composition checkpoint after resolving the gesture", () => {
    drag();
    component.didCompositionStart();
    component.didCompositionUpdate({ data: "x" });
    input("y");
    assert.equal(editor.getText(), "abcde\nfgyhij\nklymno\npqyrst\nuvwxy");
    assert.equal(editor.getCursorCount(), 3);
  });

  it("resolves native paste targets before providers and discards a late fallback", async (t) => {
    drag();
    const read = t.mock.fn();
    t.mock.method(component, "handlePasteProviders", async () => {
      read(editor.getCursorCount());
      return false;
    });
    component.pendingNativePasteOperation = { options: {} };
    const clipboardData = new DataTransfer();
    clipboardData.setData("text/plain", "X");
    const before = editor.getText();
    component.didPaste({ clipboardData, preventDefault() {} });
    drag(1, 3);
    await Promise.resolve();
    assert.ok(
      ((calls, expected) => calls.some((call) => isDeepStrictEqual(call.arguments, expected)))(
        read.mock.calls,
        [3],
      ),
    );
    assert.equal(editor.getText(), before);
    assert.deepEqual(editor.getSelectionPreview().head.serialize(), [3, 3]);
  });

  it("draws the merged survivors, then leaves the current selection visible for an empty box", () => {
    const counts = () => {
      component.updateSync();
      return [
        component.decorationsToRender.cursors.length,
        component.decorationsToMeasure.highlights.length,
      ];
    };
    editor.setSelectedBufferRange(
      [
        [1, 1],
        [1, 3],
      ],
      { reversed: true },
    );
    const empty = drag(8, 10);
    assert.deepEqual(counts(), [1, 1]);
    empty.cancel();
    const block = drag(2, 4, true);
    assert.deepEqual(counts(), [3, 3]);
    assert.equal(block.screenEntries(1, 3)[0].reversed, true);
    block.commit();
    assert.deepEqual(counts(), [3, 3]);
  });
});
