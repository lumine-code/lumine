const TextEditor = require("../src/text-editor");

describe("Column selection sessions", () => {
  let editor;
  beforeEach(() => {
    editor = new TextEditor();
    editor.setText("0123456789\n".repeat(150));
  });
  afterEach(() => editor.destroy());

  it("publishes one layer update only on commit and keeps the original marker on cancellation", () => {
    const original = editor.getLastSelection();
    const updates = jasmine.createSpy("updates");
    editor.onDidUpdateDecorations(updates);
    let ended = 0;
    const session = editor.beginColumnSelection([0, 2], { onDidEnd: () => ended++ });
    session.update([100, 6]);
    session.update([130, 3]);
    expect(updates).not.toHaveBeenCalled();
    const next = editor.beginColumnSelection([90, 6]);
    expect(ended).toBe(1);
    expect(editor.getLastSelection()).toBe(original);
    session.commit();
    next.update([1, 2]);
    next.commit();
    next.commit();
    expect(updates).toHaveBeenCalledTimes(1);
    expect(editor.getCursorCount()).toBe(90);
    expect(editor.getLastCursor().getBufferPosition()).toEqual([1, 2]);
    expect(editor.getSelections().every((s) => s.isReversed())).toBeTrue();
  });

  it("keeps the active cursor on the last eligible row when the pointer overshoots", () => {
    editor.setText("abcd\nefgh\ni");
    const session = editor.beginColumnSelection([0, 2]);
    session.update([2, 4]);
    const head = editor.getDisplayCursorBufferPosition();
    expect(head).toEqual([1, 4]);
    expect(editor.getDisplaySelection().head).toEqual(head);
    session.commit();
    expect(editor.getCursorBufferPosition()).toEqual(head);
  });

  it("uses clipped columns to decide whether blank rows remain visible above a hard tab", () => {
    editor.setText("\n\n\n\tvalue");
    editor.update({ tabLength: 4 });
    const session = editor.beginColumnSelection([0, 0]);
    session.update([3, 1]);
    expect(session.screenEntries(0, 1).length).toBe(2);
    expect(editor.getSelectionPreviewRows().cursorCount).toBe(4);
    session.commit();
    expect(editor.getCursorBufferPositions()).toEqual([
      [0, 0],
      [1, 0],
      [2, 0],
      [3, 0],
    ]);
  });

  it("leaves only the newest session alive when an end callback starts a gesture", () => {
    let newest;
    const first = editor.beginColumnSelection([0, 2], {
      onDidEnd() {
        newest = editor.beginColumnSelection([1, 1]);
        newest.update([2, 2]);
      },
    });
    first.update([0, 3]);
    const ended = jasmine.createSpy("ended");
    const retired = editor.beginColumnSelection([3, 3], { onDidEnd: ended });
    retired.update([4, 4]);
    retired.cancel();
    expect(ended).toHaveBeenCalledTimes(1);
    expect(editor.getSelectionPreview().head).toEqual([2, 2]);
    newest.commit();
    expect(editor.getSelectedBufferRanges()).toEqual([
      [
        [1, 1],
        [1, 2],
      ],
      [
        [2, 1],
        [2, 2],
      ],
    ]);
    expect(editor.getSelectionPreview()).toBeNull();
  });

  it("releases the editor even when the gesture end observer throws", () => {
    const buffer = editor.getBuffer();
    const ended = jasmine.createSpy("destroyed");
    editor.onDidDestroy(ended);
    editor.beginColumnSelection([0, 2], {
      onDidEnd() {
        throw new Error("end");
      },
    });
    expect(() => editor.destroy()).toThrowError("end");
    expect(ended).toHaveBeenCalledTimes(1);
    expect(buffer.isDestroyed()).toBeTrue();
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
      expect(() => editor.setSelectedBufferRanges(ranges)).toThrowError(AggregateError);
    } finally {
      subscription.dispose();
    }
    expect(removed).toBe(3);
    expect(editor.getCursorCount()).toBe(3);
    expect(editor.selectionsMarkerLayer.getMarkerCount()).toBe(3);
    expect(editor.cursorsByMarkerId.size).toBe(3);
    editor.setCursorBufferPosition([0, 0]);
    expect(editor.selectionsMarkerLayer.getMarkerCount()).toBe(1);
  });

  it("ignores an older queued command after a new gesture has started", async () => {
    let finish;
    const pending = editor.dispatchTextInput(
      { kind: "insert" },
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    const replay = jasmine.createSpy("replay");
    const queued = editor.dispatchTextInput({ kind: "delete" }, replay);
    const drag = editor.beginColumnSelection([0, 2]);
    drag.update([2, 4]);
    finish(true);
    await pending;
    expect(await queued).toBeFalse();
    expect(replay).not.toHaveBeenCalled();
    expect(editor.getSelectionPreviewRows().cursorCount).toBe(3);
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
    expect(await previousKey).toBeFalse();
    await freshKey;
    expect(editor.lineTextForBufferRow(0)).toBe("01X23456789");
    expect(editor.lineTextForBufferRow(2)).toBe("01X23456789");
    expect(editor.getCursorCount()).toBe(3);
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
    expect(copied).toBe("23\n23\n23");
    expect(editor.lineTextForBufferRow(0)).toBe("0123456789");
    expect(editor.lineTextForBufferRow(2)).toBe("01456789");
    const before = editor.getText();
    const paste = editor.pasteText({
      clipboard: { readWithMetadata: async () => ({ text: "stale" }) },
    });
    const newer = editor.beginColumnSelection([2, 1]);
    newer.update([4, 2]);
    await paste;
    expect(editor.getText()).toBe(before);
    expect(editor.getSelectionPreview().head).toEqual([4, 2]);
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
    expect(editor.getSelections()[0]).toBe(survivor);
    expect(survivor.isReversed()).toBeTrue();
    expect(editor.getSelectedBufferRanges()).toEqual([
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
    ]);
  });

  it("reports the moving head without emitting cursor mutations or intermediate commit positions", () => {
    editor.setCursorBufferPosition([0, 1]);
    const preview = jasmine.createSpy("preview");
    const moved = jasmine.createSpy("moved");
    const displayed = [];
    editor.onDidChangeSelectionPreview(preview);
    editor.onDidChangeCursorBufferPosition(moved);
    editor.onDidChangeDisplayCursorBufferPosition((p) => displayed.push(p.toArray()));
    const session = editor.beginColumnSelection([0, 2]);
    session.update([110, 30]);
    session.update([110, 30]);
    const value = editor.getSelectionPreview();
    expect(value.kind).toBe("column");
    expect(value.head).toEqual([110, 30]);
    expect(value.bufferPosition).toEqual([110, 10]);
    expect(Object.isFrozen(value)).toBeTrue();
    expect(Object.isFrozen(value.head)).toBeTrue();
    expect(editor.getCursorBufferPosition()).toEqual([0, 1]);
    expect(moved).not.toHaveBeenCalled();
    expect(preview).toHaveBeenCalledTimes(1);
    session.commit();
    expect(preview.calls.mostRecent().args).toEqual([null]);
    expect(editor.getSelectionPreview()).toBeNull();
    expect(displayed).toEqual([[110, 10]]);
    const another = editor.beginColumnSelection([3, 5]);
    another.update([1, 1]);
    another.cancel();
    expect(displayed).toEqual([
      [110, 10],
      [1, 1],
      [110, 10],
    ]);
  });

  it("shares compressed row runs and translates only the changing block on vertical moves", () => {
    editor.setText("ab\n\nabcdef\n".repeat(1000));
    const session = editor.beginColumnSelection([0, 2]);
    session.update([2600, 5]);
    const preview = editor.getSelectionPreviewRows();
    expect(preview.cursorRows.slice(0, 2)).toEqual([
      { first: 0, last: 0 },
      { first: 2, last: 3 },
    ]);
    expect(preview.selectionRows[0]).toEqual({ first: 2, last: 2 });
    expect(editor.getSelectionPreviewRows()).toBe(preview);
    const translate = spyOn(editor, "bufferRangesForScreenColumnBlock").and.callThrough();
    session.update([2601, 5]);
    editor.getSelectionPreviewRows();
    expect(translate).toHaveBeenCalledTimes(1);
    expect(translate.calls.first().args[0]).toBeGreaterThan(2500);
    session.cancel();
    expect(editor.getSelectionPreviewRows()).toBeNull();
  });

  it("switches between bare cursors and ranges across cached block boundaries", () => {
    editor.setText("\n".repeat(1024) + "text");
    const session = editor.beginColumnSelection([0, 0]);
    session.update([1023, 4]);
    expect(editor.getSelectionPreviewRows().cursorRows).toEqual([{ first: 0, last: 1023 }]);
    session.update([1024, 4]);
    expect(editor.getSelectionPreviewRows().cursorRows).toEqual([{ first: 1024, last: 1024 }]);
    session.update([800, 4]);
    expect(editor.getSelectionPreviewRows().cursorRows).toEqual([{ first: 0, last: 800 }]);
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
    expect(hits(0, 1)).toBeFalse();
    expect(hits(0, 1, {})).toBeTrue();
    expect(hits(9, 5)).toBeTrue();
    drag.update([10, 7], { preserve: true });
    expect(hits(0, 1)).toBeTrue();
    expect(hits(0, 3)).toBeFalse();
    expect(hits(9, 5)).toBeTrue();
    drag.commit();
    expect(hits(9, 5)).toBeTrue();
    expect(hits(0, 1)).toBeTrue();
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
    expect(expand(preview.bufferRows)).toEqual(rows);
    expect(expand(preview.cursorRows)).toEqual(
      [...new Set(editor.getCursorScreenPositions().map((p) => p.row))].sort((a, b) => a - b),
    );
    expect(preview.lastCursorRow).toBe(editor.getCursorScreenPosition().row);
  });

  it("reuses a column of cursors completely covered by a new block", () => {
    const first = editor.beginColumnSelection([0, 2]);
    first.update([149, 2]);
    first.commit();
    const add = spyOn(editor, "addSelectionForBufferRange").and.callThrough();
    const remove = spyOn(editor, "destroySelections").and.callThrough();
    const next = editor.beginColumnSelection([0, 2], { preserve: true });
    next.update([149, 6]);
    next.commit();
    expect(editor.getCursorCount()).toBe(150);
    expect(editor.getLastSelection().getText()).toBe("2345");
    expect(add).not.toHaveBeenCalled();
    expect(remove).not.toHaveBeenCalled();
  });

  it("selects individual spaces without changing the display layer's atomic tabs setting", () => {
    editor.update({ atomicSoftTabs: true, tabLength: 4 });
    editor.setText("    hello\n    world");
    const session = editor.beginColumnSelection([0, 1]);
    session.update([1, 2]);
    expect(editor.hasAtomicSoftTabs()).toBeTrue();
    expect(session.screenEntries(0, 1).map((entry) => entry.screenRange)).toEqual([
      [
        [0, 1],
        [0, 2],
      ],
      [
        [1, 1],
        [1, 2],
      ],
    ]);
    session.commit();
    expect(editor.getSelectedBufferRanges()).toEqual([
      [
        [0, 1],
        [0, 2],
      ],
      [
        [1, 1],
        [1, 2],
      ],
    ]);
    expect(editor.getSelectedScreenRanges()).toEqual(editor.getSelectedBufferRanges());
    expect(editor.getCursorScreenPositions()).toEqual([
      [0, 2],
      [1, 2],
    ]);
    expect(editor.hasAtomicSoftTabs()).toBeTrue();
  });

  it("resolves column zero across offscreen content without querying individual line lengths", () => {
    editor.setText("\r\n\n".repeat(5000) + "hello");
    const session = editor.beginColumnSelection([0, 0]);
    const length = spyOn(editor, "lineLengthForScreenRow").and.callThrough();
    session.update([9999, 3]);
    expect(session.screenEntries(0, 1).length).toBe(2);
    session.update([10000, 3]);
    expect(session.screenEntries(0, 1)).toEqual([]);
    expect(length.calls.count()).toBeLessThan(12);
    session.commit();
    expect(editor.getSelectedBufferRanges()).toEqual([
      [
        [10000, 0],
        [10000, 3],
      ],
    ]);
  });

  it("does not publish an invalid corner or a box beyond every line end", () => {
    const original = editor.getSelectedBufferRanges();
    expect(() => editor.beginColumnSelection([-1, 1])).toThrowError(RangeError);
    const session = editor.beginColumnSelection([1, 15]);
    expect(() => session.update([9999999, 2])).toThrowError(RangeError);
    session.update([100, 17]);
    session.commit();
    expect(editor.getSelectedBufferRanges()).toEqual(original);
  });

  it("compacts intersecting chains once, leaving touching nonempty ranges separate", () => {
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
    const destroy = spyOn(editor, "destroySelections").and.callThrough();
    const counts = [];
    editor.onDidRemoveSelection(() => counts.push(editor.getCursorCount()));
    editor.setSelectedBufferRanges(ranges, { reversed: true });
    expect(destroy.calls.allArgs().filter(([items]) => items.length).length).toBe(1);
    expect(counts).toEqual(Array(160).fill(160));
    expect(editor.getSelectedBufferRanges().slice(0, 2)).toEqual([
      [
        [0, 0],
        [0, 7],
      ],
      [
        [0, 7],
        [0, 9],
      ],
    ]);
    expect(editor.getSelections().every((s) => s.isReversed())).toBeTrue();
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
    return spyOn(editor.getBuffer(), "applySelectionEdits").and.callThrough();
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
        expect(batch).toHaveBeenCalledTimes(1);
        expect(editor.getText()).toBe((expected + "\r\n").repeat(count));
        expect(editor.getSelections().every((s) => s.isEmpty())).toBeTrue();
        expect(editor.getLastCursor().getBufferPosition()).toEqual([0, column]);
        if (operation === "insert" || operation === "paste")
          expect(events).toEqual(Array.from({ length: count }, (_, i) => [i, "XYZ"]));
        const after = state();
        editor.undo();
        expect(state()).toEqual(before);
        editor.redo();
        expect(state()).toEqual(after);
      },
    );
  }

  it("publishes movement of a column of bare cursors after delivering the insertions", () => {
    setup("abcde", 2);
    const column = editor.beginColumnSelection([0, 2]);
    column.update([count - 1, 2]);
    column.commit();
    expect(editor.getSelections().some((s) => s.marker.hasTail())).toBeFalse();
    let insertions = 0;
    const publications = [];
    editor.onDidInsertText(() => insertions++);
    editor.onDidChangeCursorBufferPosition(() => publications.push(insertions));
    editor.insertText("X");
    expect(publications).toEqual(Array(count).fill(count));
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
    expect(editor.lineTextForBufferRow(1)).toBe("YabXde");
    expect(editor.getCursorBufferPositions().at(-2)).toEqual([1, 4]);
    editor.undo();
    expect(state()).toEqual(before);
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
    expect(other.cursor.getBufferPosition()).toEqual([1, 5]);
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
    expect(actual).toEqual(Array(count).fill("X"));
    expect(inserted[0]).toEqual([
      [0, 2],
      [0, 3],
    ]);
    expect(inserted[1]).toEqual([
      [1, 3],
      [1, 4],
    ]);
    expect(inserted[2]).toEqual([
      [3, 2],
      [3, 3],
    ]);
    expect(editor.getBuffer().transactionPositions.size).toBe(0);
  });

  it("restores projection and history after a nested edit rolls back", () => {
    setup("abcde", 2);
    const before = state();
    const subscription = editor.onWillPublishTextInsertion(({ range }) => {
      if (range.start.row === 0) {
        expect(() =>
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
        ).toThrowError("rollback");
      }
      if (range.start.row === 1) {
        expect(range).toEqual([
          [1, 2],
          [1, 3],
        ]);
        throw new Error("stop");
      }
    });
    expect(() => editor.insertText("X")).toThrowError("stop");
    subscription.dispose();
    expect(editor.getBuffer().transactionPositions.size).toBe(0);
    expect(state()).toEqual(before);
  });

  it("pastes separate clipboard entries in buffer order", async () => {
    const batch = setup("abc", 1);
    const selections = Array.from({ length: count }, (_, i) => ({ text: String(i) }));
    await editor.pasteText({
      clipboard: { readWithMetadata: () => ({ text: "ignored", metadata: { selections } }) },
    });
    expect(batch).toHaveBeenCalledTimes(1);
    expect(editor.lineTextForBufferRow(0)).toBe("a0bc");
    expect(editor.lineTextForBufferRow(79)).toBe("a79bc");
  });

  it("notifies set observers once per keyboard action while per-cursor listeners keep every event", () => {
    setup("abc", 1);
    const changed = jasmine.createSpy("changed");
    const cursor = jasmine.createSpy("cursor");
    editor.onDidChangeSelectionSet(changed);
    editor.onDidChangeCursorBufferPosition(cursor);
    editor.moveRight();
    expect(changed).toHaveBeenCalledOnceWith({ rangesChanged: true, textChanged: false });
    expect(cursor.calls.count()).toBe(count);
    changed.calls.reset();
    cursor.calls.reset();
    editor.insertText("x");
    expect(changed).toHaveBeenCalledOnceWith({ rangesChanged: true, textChanged: true });
    expect(cursor.calls.count()).toBe(count);
    changed.calls.reset();
    const drag = editor.beginColumnSelection([0, 2]);
    drag.update([9, 2]);
    expect(changed).not.toHaveBeenCalled();
    drag.commit();
    expect(changed).toHaveBeenCalledTimes(1);
    expect(editor.getCursorCount()).toBe(10);
  });

  it("groups a typing burst into one undo and publishes one selection set per command", () => {
    setup("abc", 1);
    editor.update({ undoGroupingInterval: 10000 });
    const before = state();
    const changed = jasmine.createSpy("changed");
    editor.onDidChangeSelectionSet(changed);
    for (const text of "xyz") editor.insertText(text, { groupUndo: true });
    const after = state();
    expect(editor.lineTextForBufferRow(0)).toBe("axyzbc");
    expect(changed.calls.count()).toBe(3);
    editor.undo();
    expect(changed.calls.count()).toBe(4);
    expect(state()).toEqual(before);
    editor.redo();
    expect(changed.calls.count()).toBe(5);
    expect(state()).toEqual(after);
  });

  it("publishes every cursor in a dense typing burst and restores grouped history across wraps", async () => {
    jasmine.useRealClock();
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
    expect(editor.getSelections().some((s) => s.marker.hasTail())).toBeFalse();
    const layer = editor.selectionsMarkerLayer.bufferMarkerLayer;
    const batch = spyOn(layer.index, "splicePointRows").and.callThrough();
    const before = state();
    const active = editor.getLastSelection();
    const read = spyOn(active.marker.bufferMarker, "getRange").and.callThrough();
    const check = editor.onDidInsertText(() => {
      check.dispose();
      const reads = read.calls.count();
      expect(layer.index.hasDistinctPointRows).toBeTrue();
      expect(active.isEmpty()).toBeTrue();
      expect(read.calls.count()).toBe(reads);
    });
    const events = [];
    const watch = editor.onDidChangeSelectionRange((event) => events.push(event));
    for (const text of "abcdef") {
      events.length = 0;
      await editor.insertText(text, { groupUndo: true });
      expect(events.length).toBe(1400);
      for (const event of [events[0], events[750], events.at(-1)]) {
        expect(event.newScreenRange).toEqual(
          editor.screenRangeForBufferRange(event.newBufferRange),
        );
      }
    }
    watch.dispose();
    expect(batch.calls.count()).toBe(6);
    expect(layer.index.hasDistinctPointRows).toBeTrue();
    await editor.whenGrammarSettled();
    const after = state();
    expect(after.text).toBe("const abcdefvalue = 42;\r\n".repeat(1400));
    expect(editor.getLastCursor().getBufferPosition()).toEqual([0, 12]);
    editor.undo();
    await editor.whenGrammarSettled();
    expect(state()).toEqual(before);
    editor.redo();
    await editor.whenGrammarSettled();
    expect(state()).toEqual(after);
  }, 30000);

  it("reports point moves to the set observer and honors range listeners installed by cursor callbacks", async () => {
    jasmine.useRealClock();
    await lumine.packages.activatePackage("language-javascript");
    editor = new TextEditor({ autoIndent: false });
    editor.setText("const x=1;\n".repeat(128));
    editor.setGrammar(lumine.grammars.grammarForScopeName("source.js"));
    await editor.whenGrammarSettled();
    const drag = editor.beginColumnSelection([0, 6]);
    drag.update([127, 6]);
    drag.commit();
    const changed = jasmine.createSpy("set");
    editor.onDidChangeSelectionSet(changed);
    const ranges = spyOn(editor, "selectionBufferRangeChanged").and.callThrough();
    editor.insertText("a");
    expect(editor.hasDistinctPointSelections()).toBeTrue();
    expect(changed).toHaveBeenCalledOnceWith({ textChanged: true, rangesChanged: true });
    expect(ranges).not.toHaveBeenCalled();

    const active = editor.getLastSelection();
    const moved = jasmine.createSpy("range");
    active.cursor.onDidChangeBufferPosition(() => active.onDidChangeBufferRange(moved));
    editor.insertText("b");
    expect(moved).toHaveBeenCalledTimes(1);
    expect(moved.calls.first().args[0].newBufferRange).toEqual([
      [127, 8],
      [127, 8],
    ]);
    expect(changed).toHaveBeenCalledTimes(2);
    await editor.whenGrammarSettled();
  });

  it("uses screen clipping for surrogate pairs and soft tabs", () => {
    const batch = setup("    \u{1f601}z", 4);
    editor.update({ atomicSoftTabs: true, tabLength: 4 });
    editor.delete();
    expect(editor.lineTextForBufferRow(0)).toBe("    z");
    editor.backspace();
    expect(editor.lineTextForBufferRow(0)).toBe("z");
    expect(batch).toHaveBeenCalledTimes(2);
  });

  it("keeps the scalar path for multiline input, same-row edits and cancelled text", () => {
    const batch = setup("abc", 1);
    const cancel = editor.onWillInsertText((e) => e.cancel());
    expect(editor.insertText("no")).toBeFalse();
    cancel.dispose();
    editor.insertText("x\ny");
    expect(editor.getLineCount()).toBe(161);
    editor.undo();
    editor.addCursorAtBufferPosition([0, 2]);
    editor.insertText("xy");
    expect(editor.lineTextForBufferRow(0)).toBe("axybxyc");
    expect(batch).not.toHaveBeenCalled();
  });
});

describe("Column selection on the editor surface", () => {
  let editor, component;
  beforeEach(async () => {
    const workspace = lumine.workspace.getElement();
    workspace.style.cssText = "width: 1000px;height:400px";
    jasmine.attachToDOM(workspace);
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
    expect(editor.getText()).toBe("abcde\nfgXij\nklXno\npqXst\nuvwxy");
    expect(editor.getCursorCount()).toBe(3);
  });

  it("captures the composition checkpoint after resolving the gesture", () => {
    drag();
    component.didCompositionStart();
    component.didCompositionUpdate({ data: "x" });
    input("y");
    expect(editor.getText()).toBe("abcde\nfgyhij\nklymno\npqyrst\nuvwxy");
    expect(editor.getCursorCount()).toBe(3);
  });

  it("resolves native paste targets before providers and discards a late fallback", async () => {
    drag();
    const read = jasmine.createSpy("targets");
    spyOn(component, "handlePasteProviders").and.callFake(async () => {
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
    expect(read).toHaveBeenCalledWith(3);
    expect(editor.getText()).toBe(before);
    expect(editor.getSelectionPreview().head).toEqual([3, 3]);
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
    expect(counts()).toEqual([1, 1]);
    empty.cancel();
    const block = drag(2, 4, true);
    expect(counts()).toEqual([3, 3]);
    expect(block.screenEntries(1, 3)[0].reversed).toBeTrue();
    block.commit();
    expect(counts()).toEqual([3, 3]);
  });
});
