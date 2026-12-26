const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const { isDeepStrictEqual } = require("node:util");
const { isEqual } = require("@lumine-code/underscore-plus");
const { conditionPromise } = require("../../spec/helpers/async-spec-helpers");

const _ = require("@lumine-code/underscore-plus");
const { CompositeDisposable } = require("lumine");
const fs = require("fs");
const path = require("path");
const temp = require("@lumine-code/fs-temp").track();
const dedent = require("dedent");
const clipboardBridge = require("../../src/clipboard-bridge");
const os = require("os");
const Pane = require("../../src/pane");
const TextEditor = require("../../src/text-editor");
const TextBuffer = require("../../src/text-buffer");
const TreeSitterLanguageMode = require("../../src/tree-sitter-language-mode");
const NullLanguageMode = require("../../src/null-language-mode");
const { LARGE_DOCUMENT_ROWS } = require("../../src/document-cost-policy");

async function languageModeReady(editor) {
  let languageMode = editor.getBuffer().getLanguageMode();
  if (languageMode.ready) {
    await languageMode.ready;
  }
}

describe("TextEditor", () => {
  let buffer, editor, lineLengths, languageMode;

  beforeEach(async () => {
    editor = await lumine.workspace.open("sample.js");
    buffer = editor.buffer;
    editor.update({ autoIndent: false });
    lineLengths = buffer.getLines().map((line) => line.length);
    await lumine.packages.activatePackage("language-javascript");
    languageMode = buffer.getLanguageMode();
    if ("useAsyncParsing" in languageMode) {
      languageMode.useAsyncParsing = false;
      languageMode.useAsyncIndent = false;
    }
    if (languageMode.ready) {
      await languageMode.ready;
    }
  });

  afterEach(async () => {
    // Path/grammar changes can dispose the mode captured in beforeEach.
    if (!buffer.isDestroyed()) await buffer.getLanguageMode().atTransactionEnd?.();
  });

  it("generates unique ids for each editor", async () => {
    // Deserialized editors are initialized with the serialized id. We can
    // initialize an editor with what we expect to be the next id:
    const deserialized = new TextEditor({ id: editor.id + 1 });
    assert.deepEqual(deserialized.id, editor.id + 1);

    // The id generator should skip the id used up by the deserialized one:
    const fresh = new TextEditor();
    assert.notDeepEqual(fresh.id, deserialized.id);
  });

  describe("scroll settings", () => {
    it("accepts distance multipliers and millisecond durations in constructor and update options", () => {
      const configured = new TextEditor({
        wheelScrollMultiplier: 0.75,
        wheelScrollDuration: 150,
        commandScrollDuration: 240,
        altWheelScrollMultiplier: 4,
        commandScrollDistance: 0.5,
      });
      try {
        assert.equal(configured.getWheelScrollMultiplier(), 0.75);
        assert.equal(configured.getWheelScrollDuration(), 150);
        assert.equal(configured.getCommandScrollDuration(), 240);
        assert.equal(configured.getAltWheelScrollMultiplier(), 4);
        assert.equal(configured.getCommandScrollDistance(), 0.5);
        configured.update({
          wheelScrollMultiplier: 0.6,
          wheelScrollDuration: 0,
          commandScrollDuration: 100,
          altWheelScrollMultiplier: 6,
          commandScrollDistance: 2,
        });
        assert.equal(configured.getWheelScrollMultiplier(), 0.6);
        assert.equal(configured.getWheelScrollDuration(), 0);
        assert.equal(configured.getCommandScrollDuration(), 100);
        assert.equal(configured.getAltWheelScrollMultiplier(), 6);
        assert.equal(configured.getCommandScrollDistance(), 2);
      } finally {
        configured.destroy();
      }
    });

    it("follows global animation settings for unmanaged editors until explicitly overridden", () => {
      const embedded = new TextEditor();
      try {
        assert.equal(embedded.getWheelScrollMultiplier(), 0.5);
        assert.equal(embedded.getAltWheelScrollMultiplier(), 8);
        assert.equal(lumine.config.get("editor.commandScrollDistance"), 0.25);
        assert.equal(embedded.getCommandScrollDistance(), 0.25);
        lumine.config.set("editor.wheelScrollDuration", 140);
        lumine.config.set("editor.commandScrollDuration", 260);
        lumine.config.set("editor.smoothScrolling", false);
        assert.equal(embedded.getWheelScrollDuration(), 140);
        assert.equal(embedded.getCommandScrollDuration(), 260);
        assert.equal(embedded.getSmoothScrolling(), false);
        embedded.update({
          wheelScrollDuration: 0,
          commandScrollDuration: 110,
          smoothScrolling: true,
        });
        lumine.config.set("editor.wheelScrollDuration", 180);
        lumine.config.set("editor.commandScrollDuration", 320);
        assert.equal(embedded.getWheelScrollDuration(), 0);
        assert.equal(embedded.getCommandScrollDuration(), 110);
        assert.equal(embedded.getSmoothScrolling(), true);
      } finally {
        embedded.destroy();
      }
    });
  });

  describe("when the editor is deserialized", () => {
    for (const scrollAnchor of [
      { type: "bottom", bottomOffset: 4.5 },
      { type: "row", bufferPosition: [8, 2], offset: 17.25 },
    ]) {
      it(`retains a ${scrollAnchor.type} scroll anchor across serialization before attachment`, async () => {
        editor.update({ scrollPastEnd: true });
        const state = JSON.parse(JSON.stringify(editor.serialize()));
        state.viewState.scrollAnchor = scrollAnchor;
        const restoredBuffer = await TextBuffer.deserialize(editor.buffer.serialize());
        const restoredEditor = TextEditor.deserialize(state, {
          assert: lumine.assert,
          project: { bufferForIdSync: () => restoredBuffer },
        });

        try {
          assert.equal(restoredEditor.getScrollPastEnd(), true);
          const nextState = JSON.parse(JSON.stringify(restoredEditor.serialize()));
          assert.deepEqual(nextState.viewState.scrollAnchor, scrollAnchor);
        } finally {
          restoredEditor.destroy();
        }
      });
    }

    for (const scrollAnchor of [undefined, { type: "bottom", bottomOffset: -1 }]) {
      it(`restores the logical scroll row with an ${scrollAnchor ? "invalid" : "absent"} anchor`, async () => {
        const state = JSON.parse(JSON.stringify(editor.serialize()));
        state.initialScrollTopRow = 3;
        state.viewState.scrollAnchor = scrollAnchor;
        const restoredBuffer = await TextBuffer.deserialize(editor.buffer.serialize());
        const restoredEditor = TextEditor.deserialize(state, {
          assert: lumine.assert,
          project: { bufferForIdSync: () => restoredBuffer },
        });

        try {
          assert.equal(restoredEditor.getScrollTopRow(), 3);
        } finally {
          restoredEditor.destroy();
        }
      });
    }

    it("restores selections and folds based on markers in the buffer", async () => {
      editor.setSelectedBufferRange([
        [1, 2],
        [3, 4],
      ]);
      editor.addSelectionForBufferRange(
        [
          [5, 6],
          [7, 5],
        ],
        { reversed: true },
      );
      editor.foldBufferRow(4);
      assert.ok(editor.isFoldedAtBufferRow(4));

      const buffer2 = await TextBuffer.deserialize(editor.buffer.serialize());
      const editor2 = TextEditor.deserialize(editor.serialize(), {
        assert: lumine.assert,
        project: {
          bufferForIdSync() {
            return buffer2;
          },
        },
      });

      assert.equal(editor2.id, editor.id);
      assert.equal(editor2.getBuffer().getPath(), editor.getBuffer().getPath());
      assert.ok(
        isEqual(editor2.getSelectedBufferRanges(), [
          [
            [1, 2],
            [3, 4],
          ],
          [
            [5, 6],
            [7, 5],
          ],
        ]),
      );
      assert.ok(editor2.getSelections()[1].isReversed());
      assert.ok(editor2.isFoldedAtBufferRow(4));
      editor2.destroy();
    });

    it("restores the editor's layout configuration", async () => {
      editor.update({
        softTabs: true,
        atomicSoftTabs: false,
        tabLength: 12,
        softWrapped: true,
        softWrapMinColumn: 20,
        softWrapMaxColumn: 80,
        softWrapHangingIndentLength: 8,
        invisibles: { space: "S" },
        showInvisibles: true,
        editorWidthInChars: 120,
      });

      // Force buffer and display layer to be deserialized as well, rather than
      // reusing the same buffer instance
      const buffer2 = await TextBuffer.deserialize(editor.buffer.serialize());
      const editor2 = TextEditor.deserialize(editor.serialize(), {
        assert: lumine.assert,
        project: {
          bufferForIdSync() {
            return buffer2;
          },
        },
      });

      assert.equal(editor2.getSoftTabs(), editor.getSoftTabs());
      assert.equal(editor2.hasAtomicSoftTabs(), editor.hasAtomicSoftTabs());
      assert.equal(editor2.getTabLength(), editor.getTabLength());
      assert.equal(editor2.getSoftWrapColumn(), editor.getSoftWrapColumn());
      assert.equal(editor2.getSoftWrapMinColumn(), 20);
      assert.equal(editor2.getSoftWrapMaxColumn(), 80);
      assert.equal(
        editor2.getSoftWrapHangingIndentLength(),
        editor.getSoftWrapHangingIndentLength(),
      );
      assert.deepEqual(editor2.getInvisibles(), editor.getInvisibles());
      assert.equal(editor2.getEditorWidthInChars(), editor.getEditorWidthInChars());
      assert.equal(editor2.displayLayer.tabLength, editor2.getTabLength());
      assert.equal(editor2.displayLayer.softWrapColumn, editor2.getSoftWrapColumn());
      editor2.destroy();
    });

    it("ignores buffers with retired IDs", () => {
      const editor2 = TextEditor.deserialize(editor.serialize(), {
        assert: lumine.assert,
        project: {
          bufferForIdSync() {
            return null;
          },
        },
      });

      assert.equal(editor2, null);
    });

    it("ignores serialized editors without a buffer ID", (t) => {
      const state = editor.serialize();
      delete state.bufferId;
      const project = { bufferForIdSync: t.mock.fn() };

      assert.equal(
        TextEditor.deserialize(state, {
          assert: lumine.assert,
          project,
        }),
        null,
      );
      assert.equal(project.bufferForIdSync.mock.callCount(), 0);
    });
  });

  describe(".serializeViewState()", () => {
    it("round-trips multiple selections and their direction through JSON", () => {
      editor.setSelectedBufferRange(
        [
          [1, 2],
          [3, 4],
        ],
        { reversed: true, autoscroll: false },
      );
      editor.addSelectionForBufferRange(
        [
          [5, 6],
          [5, 6],
        ],
        { autoscroll: false },
      );
      const state = JSON.parse(JSON.stringify(editor.serializeViewState()));

      editor.setSelectedBufferRange(
        [
          [0, 0],
          [0, 0],
        ],
        { autoscroll: false },
      );
      editor.restoreViewState(state);

      assert.ok(
        isEqual(
          editor.getSelectedBufferRanges().map((range) => range.serialize()),
          [
            [
              [1, 2],
              [3, 4],
            ],
            [
              [5, 6],
              [5, 6],
            ],
          ],
        ),
      );
      assert.ok(
        isEqual(
          editor.getSelections().map((selection) => selection.isReversed()),
          [true, false],
        ),
      );
    });
  });

  describe(".copy()", () => {
    it("returns a different editor with the same initial state", async () => {
      editor.setSoftWrapped(false);
      assert.ok(!editor.getAutoHeight());
      assert.ok(!editor.getAutoWidth());

      const element = editor.getElement();
      element.setHeight(100);
      element.setWidth(100);
      globalThis.attachToDOM(element);

      editor.setSelectedBufferRange([
        [1, 2],
        [3, 4],
      ]);
      editor.addSelectionForBufferRange(
        [
          [5, 6],
          [7, 8],
        ],
        { reversed: true },
      );
      editor.setScrollTopRow(3);
      assert.equal(editor.getScrollTopRow(), 3);
      editor.setScrollLeftColumn(4);
      assert.equal(editor.getScrollLeftColumn(), 4);
      editor.foldBufferRow(4);
      assert.ok(editor.isFoldedAtBufferRow(4));

      const editor2 = editor.copy();
      const element2 = editor2.getElement();
      element2.setHeight(100);
      element2.setWidth(100);
      globalThis.attachToDOM(element2);
      assert.notEqual(editor2.id, editor.id);
      assert.ok(isEqual(editor2.getSelectedBufferRanges(), editor.getSelectedBufferRanges()));
      assert.ok(editor2.getSelections()[1].isReversed());
      assert.equal(editor2.getScrollTopRow(), 3);
      assert.equal(editor2.getScrollLeftColumn(), 4);
      assert.ok(editor2.isFoldedAtBufferRow(4));
      assert.equal(editor2.getAutoWidth(), false);
      assert.equal(editor2.getAutoHeight(), false);

      // editor2 can now diverge from its origin edit session
      editor2.getLastSelection().setBufferRange([
        [2, 1],
        [4, 3],
      ]);
      assert.ok(!isEqual(editor2.getSelectedBufferRanges(), editor.getSelectedBufferRanges()));
      editor2.unfoldBufferRow(4);
      assert.notEqual(editor2.isFoldedAtBufferRow(4), editor.isFoldedAtBufferRow(4));
    });
  });

  describe(".update()", () => {
    it("settles an idle view's shared update promise without scheduling a frame", async (t) => {
      const detached = new TextEditor({
        softWrapped: true,
        editorWidthInChars: 10,
        softWrapMinColumn: 20,
      });
      try {
        const component = detached.getElement().getComponent();
        const render = t.mock.method(component, "updateSync");
        const reset = t.mock.fn();
        detached.displayLayer.onDidReset(reset);

        const updatePromise = detached.update({ editorWidthInChars: 15 });
        assert.equal(updatePromise, component.getNextUpdatePromise());
        await updatePromise;

        assert.equal(detached.getSoftWrapColumn(), 20);
        assert.equal(reset.mock.callCount(), 0);
        assert.equal(render.mock.callCount(), 0);
      } finally {
        detached.destroy();
      }
    });

    it("updates the editor with the supplied config parameters", (t) => {
      let changeSpy;
      const { element } = editor; // force element initialization
      element.setUpdatedSynchronously(false);
      editor.update({ showInvisibles: true });
      editor.onDidChange((changeSpy = t.mock.fn()));

      const returnedPromise = editor.update({
        tabLength: 6,
        softTabs: false,
        softWrapped: true,
        editorWidthInChars: 40,
        showInvisibles: false,
        mini: false,
        lineNumberGutterVisible: false,
        scrollPastEnd: true,
        autoHeight: false,
        unwrappedLineLengthLimit: 1000,
      });

      assert.equal(returnedPromise, element.component.getNextUpdatePromise());
      assert.equal(changeSpy.mock.callCount(), 1);
      assert.equal(editor.getTabLength(), 6);
      assert.equal(editor.getSoftTabs(), false);
      assert.equal(editor.isSoftWrapped(), true);
      assert.equal(editor.getEditorWidthInChars(), 40);
      assert.ok(isEqual(editor.getInvisibles(), {}));
      assert.equal(editor.isMini(), false);
      assert.equal(editor.isLineNumberGutterVisible(), false);
      assert.equal(editor.getScrollPastEnd(), true);
      assert.equal(editor.getAutoHeight(), false);
    });
  });

  describe("title", () => {
    describe(".getTitle()", () => {
      it("uses the basename of the buffer's path as its title, or 'untitled' if the path is undefined", () => {
        assert.equal(editor.getTitle(), "sample.js");
        buffer.setPath(undefined);
        assert.equal(editor.getTitle(), "untitled");
      });
    });

    describe(".getLongTitle()", () => {
      it("returns file name when there is no opened file with identical name", () => {
        assert.equal(editor.getLongTitle(), "sample.js");
        buffer.setPath(undefined);
        assert.equal(editor.getLongTitle(), "untitled");
      });

      it("returns '<filename> — <parent-directory>' when opened files have identical file names", async () => {
        const editor1 = await lumine.workspace.open(path.join("sample-theme-1", "readme"));
        const editor2 = await lumine.workspace.open(path.join("sample-theme-2", "readme"));
        assert.equal(editor1.getLongTitle(), "readme \u2014 sample-theme-1");
        assert.equal(editor2.getLongTitle(), "readme \u2014 sample-theme-2");
      });

      it("returns '<filename> — <parent-directories>' when opened files have identical file names in subdirectories", async () => {
        const path1 = path.join("sample-theme-1", "src", "js");
        const path2 = path.join("sample-theme-2", "src", "js");
        const editor1 = await lumine.workspace.open(path.join(path1, "main.js"));
        const editor2 = await lumine.workspace.open(path.join(path2, "main.js"));
        assert.equal(editor1.getLongTitle(), `main.js \u2014 ${path1}`);
        assert.equal(editor2.getLongTitle(), `main.js \u2014 ${path2}`);
      });

      it("returns '<filename> — <parent-directories>' when opened files have identical file and same parent dir name", async () => {
        const editor1 = await lumine.workspace.open(
          path.join("sample-theme-2", "src", "js", "main.js"),
        );
        const editor2 = await lumine.workspace.open(
          path.join("sample-theme-2", "src", "js", "plugin", "main.js"),
        );
        assert.equal(editor1.getLongTitle(), "main.js \u2014 js");
        assert.equal(editor2.getLongTitle(), `main.js \u2014 ${path.join("js", "plugin")}`);
      });

      it("returns the filename when the editor is not in the workspace", async () => {
        editor.onDidDestroy(() => {
          assert.equal(editor.getLongTitle(), "sample.js");
        });

        await lumine.workspace.getActivePane().close();
        assert.equal(editor.isDestroyed(), true);
      });

      // `computeLongTitles` derives the shared-prefix length from per-position
      // tallies rather than by comparing every path against every other, so it
      // is checked against a transcription of the pairwise definition it
      // replaced. The shapes below are the ones that definition is sensitive
      // to: a path that is a prefix of another, siblings, a lone file, and
      // directory names repeating at different depths.
      it("agrees with the pairwise definition of a long title", () => {
        const referenceLongTitle = (segmentsForEditor, fileName, mySegments) => {
          if (segmentsForEditor.length === 1) return fileName;
          let commonPathSegmentCount;
          for (let i = 0, { length } = mySegments; i < length; i++) {
            const myPathSegment = mySegments[i];
            if (
              segmentsForEditor.some(
                (segments) => segments.length === i + 1 || segments[i] !== myPathSegment,
              )
            ) {
              commonPathSegmentCount = i;
              break;
            }
          }
          return `${fileName} — ${path.join(...mySegments.slice(commonPathSegmentCount))}`;
        };

        const cases = [
          [["a"]],
          [["a"], ["b"]],
          [
            ["a", "b"],
            ["a", "c"],
          ],
          [["a"], ["a", "b"]],
          [
            ["a", "b", "c"],
            ["a", "b"],
            ["a", "b", "c", "d"],
          ],
          [
            ["src", "js"],
            ["src", "js", "plugin"],
          ],
          [
            ["x", "y"],
            ["x", "y"],
            ["x", "z"],
          ],
          [
            ["deep", "a", "b", "c"],
            ["deep", "a", "b", "d"],
            ["other", "a", "b", "c"],
          ],
          [["a"], ["b"], ["c"], ["d"], ["e"]],
        ];

        for (const segmentsList of cases) {
          const editors = segmentsList.map((segments) => ({
            getPath: () => `/${segments.join("/")}/shared.txt`,
            getFileName: () => "shared.txt",
            getTildifiedDirectorySegments: () => segments,
          }));
          const computed = TextEditor.computeLongTitles(editors);
          for (let i = 0; i < editors.length; i++) {
            assert.equal(
              computed.get(editors[i]),
              referenceLongTitle(segmentsList, "shared.txt", segmentsList[i]),
              `case ${JSON.stringify(segmentsList)} member ${i}`,
            );
          }
        }
      });

      it("groups by file name, so unrelated names never disambiguate each other", () => {
        const make = (name, segments) => ({
          getPath: () => `/${segments.join("/")}/${name}`,
          getFileName: () => name,
          getTildifiedDirectorySegments: () => segments,
        });
        const only = make("alone.txt", ["a"]);
        const first = make("shared.txt", ["a"]);
        const second = make("shared.txt", ["b"]);

        const computed = TextEditor.computeLongTitles([only, first, second]);

        assert.equal(computed.get(only), "alone.txt");
        assert.equal(computed.get(first), "shared.txt — a");
        assert.equal(computed.get(second), "shared.txt — b");
      });
    });

    it("notifies ::onDidChangeTitle observers when the underlying buffer path changes", () => {
      const observed = [];
      editor.onDidChangeTitle((title) => observed.push(title));

      buffer.setPath("/foo/bar/baz.txt");
      buffer.setPath(undefined);

      assert.ok(isEqual(observed, ["baz.txt", "untitled"]));
    });
  });

  describe("path", () => {
    it("notifies ::onDidChangePath observers when the underlying buffer path changes", () => {
      const observed = [];
      editor.onDidChangePath((filePath) => observed.push(filePath));

      buffer.setPath(__filename);
      buffer.setPath(undefined);

      assert.ok(isEqual(observed, [__filename, undefined]));
    });
  });

  describe("encoding", () => {
    it("notifies ::onDidChangeEncoding observers when the editor encoding changes", () => {
      const observed = [];
      editor.onDidChangeEncoding((encoding) => observed.push(encoding));

      editor.setEncoding("utf16le");
      editor.setEncoding("utf16le");
      editor.setEncoding("utf16be");
      editor.setEncoding();
      editor.setEncoding();

      assert.ok(isEqual(observed, ["utf16le", "utf16be", "utf8"]));
    });
  });

  describe("cursor", () => {
    describe(".getLastCursor()", () => {
      it("returns the most recently created cursor", () => {
        editor.addCursorAtScreenPosition([1, 0]);
        const lastCursor = editor.addCursorAtScreenPosition([2, 0]);
        assert.equal(editor.getLastCursor(), lastCursor);
      });

      it("creates a new cursor at (0, 0) if the last cursor has been destroyed", () => {
        editor.getLastCursor().destroy();
        assert.ok(isEqual(editor.getLastCursor().getBufferPosition(), [0, 0]));
      });
    });

    describe(".getCursors()", () => {
      it("creates a new cursor at (0, 0) if the last cursor has been destroyed", () => {
        editor.getLastCursor().destroy();
        assert.ok(isEqual(editor.getCursors()[0].getBufferPosition(), [0, 0]));
      });
    });

    describe("when the cursor moves", () => {
      it("clears a goal column established by vertical movement", () => {
        editor.setText("b");
        editor.setCursorBufferPosition([0, 0]);
        editor.insertNewline();
        editor.moveUp();
        editor.insertText("a");
        editor.moveDown();
        assert.ok(isEqual(editor.getCursorBufferPosition(), [1, 1]));
      });

      it("emits an event with the old position, new position, and the cursor that moved", (t) => {
        const cursorCallback = t.mock.fn();
        const editorCallback = t.mock.fn();

        editor.getLastCursor().onDidChangePosition(cursorCallback);
        editor.onDidChangeCursorPosition(editorCallback);

        editor.setCursorBufferPosition([2, 4]);

        assert.notEqual(editorCallback.mock.callCount(), 0);
        assert.notEqual(cursorCallback.mock.callCount(), 0);
        const eventObject = editorCallback.mock.calls.at(-1).arguments[0];
        assert.deepEqual(cursorCallback.mock.calls.at(-1).arguments[0], eventObject);

        assert.ok(isEqual(eventObject.oldBufferPosition, [0, 0]));
        assert.ok(isEqual(eventObject.oldScreenPosition, [0, 0]));
        assert.ok(isEqual(eventObject.newBufferPosition, [2, 4]));
        assert.ok(isEqual(eventObject.newScreenPosition, [2, 4]));
        assert.equal(eventObject.cursor, editor.getLastCursor());
      });
    });

    describe(".setCursorScreenPosition(screenPosition)", () => {
      it("clears a goal column established by vertical movement", () => {
        // set a goal column by moving down
        editor.setCursorScreenPosition({ row: 3, column: lineLengths[3] });
        editor.moveDown();
        assert.notEqual(editor.getCursorScreenPosition().column, 6);

        // clear the goal column by explicitly setting the cursor position
        editor.setCursorScreenPosition([4, 6]);
        assert.equal(editor.getCursorScreenPosition().column, 6);

        editor.moveDown();
        assert.equal(editor.getCursorScreenPosition().column, 6);
      });

      it("merges multiple cursors", () => {
        editor.setCursorScreenPosition([0, 0]);
        editor.addCursorAtScreenPosition([0, 1]);
        const [cursor1] = editor.getCursors();
        editor.setCursorScreenPosition([4, 7]);
        assert.equal(editor.getCursors().length, 1);
        assert.ok(isEqual(editor.getCursors(), [cursor1]));
        assert.ok(isEqual(editor.getCursorScreenPosition(), [4, 7]));
      });

      describe("when soft-wrap is enabled and code is folded", () => {
        beforeEach(() => {
          editor.setSoftWrapped(true);
          editor.setDefaultCharWidth(1);
          editor.setEditorWidthInChars(50);
          editor.foldBufferRowRange(2, 3);
        });

        it("positions the cursor at the buffer position that corresponds to the given screen position", () => {
          editor.setCursorScreenPosition([9, 0]);
          assert.ok(isEqual(editor.getCursorBufferPosition(), [8, 11]));
        });
      });
    });

    describe(".moveUp()", () => {
      it("moves the cursor up", () => {
        editor.setCursorScreenPosition([2, 2]);
        editor.moveUp();
        assert.ok(isEqual(editor.getCursorScreenPosition(), [1, 2]));
      });

      it("retains the goal column across lines of differing length", () => {
        assert.ok(lineLengths[6] > 32);
        editor.setCursorScreenPosition({ row: 6, column: 32 });

        editor.moveUp();
        assert.equal(editor.getCursorScreenPosition().column, lineLengths[5]);

        editor.moveUp();
        assert.equal(editor.getCursorScreenPosition().column, lineLengths[4]);

        editor.moveUp();
        assert.equal(editor.getCursorScreenPosition().column, 32);
      });

      describe("when the cursor is on the first line", () => {
        it("moves the cursor to the beginning of the line, but retains the goal column", () => {
          editor.setCursorScreenPosition([0, 4]);
          editor.moveUp();
          assert.ok(isEqual(editor.getCursorScreenPosition(), [0, 0]));

          editor.moveDown();
          assert.ok(isEqual(editor.getCursorScreenPosition(), [1, 4]));
        });
      });

      describe("when there is a selection", () => {
        beforeEach(() => {
          return editor.setSelectedBufferRange([
            [4, 9],
            [5, 10],
          ]);
        });

        it("moves above the selection", () => {
          const cursor = editor.getLastCursor();
          editor.moveUp();
          assert.ok(isEqual(cursor.getBufferPosition(), [3, 9]));
        });
      });

      it("merges cursors when they overlap", () => {
        editor.addCursorAtScreenPosition([1, 0]);
        const [cursor1] = editor.getCursors();

        editor.moveUp();
        assert.ok(isEqual(editor.getCursors(), [cursor1]));
        assert.ok(isEqual(cursor1.getBufferPosition(), [0, 0]));
      });

      describe("when the cursor was moved down from the beginning of an indented soft-wrapped line", () => {
        it("moves to the beginning of the previous line", () => {
          editor.setSoftWrapped(true);
          editor.setDefaultCharWidth(1);
          editor.setEditorWidthInChars(50);

          editor.setCursorScreenPosition([3, 0]);
          editor.moveDown();
          editor.moveDown();
          editor.moveUp();
          assert.ok(isEqual(editor.getCursorScreenPosition(), [4, 4]));
        });
      });
    });

    describe(".moveDown()", () => {
      it("moves the cursor down", () => {
        editor.setCursorScreenPosition([2, 2]);
        editor.moveDown();
        assert.ok(isEqual(editor.getCursorScreenPosition(), [3, 2]));
      });

      it("retains the goal column across lines of differing length", () => {
        editor.setCursorScreenPosition({ row: 3, column: lineLengths[3] });

        editor.moveDown();
        assert.equal(editor.getCursorScreenPosition().column, lineLengths[4]);

        editor.moveDown();
        assert.equal(editor.getCursorScreenPosition().column, lineLengths[5]);

        editor.moveDown();
        assert.equal(editor.getCursorScreenPosition().column, lineLengths[3]);
      });

      describe("when the cursor is on the last line", () => {
        it("moves the cursor to the end of line, but retains the goal column when moving back up", () => {
          const lastLineIndex = buffer.getLines().length - 1;
          const lastLine = buffer.lineForRow(lastLineIndex);
          assert.ok(lastLine.length > 0);

          editor.setCursorScreenPosition({
            row: lastLineIndex,
            column: editor.getTabLength(),
          });
          editor.moveDown();
          assert.ok(
            isEqual(editor.getCursorScreenPosition(), {
              row: lastLineIndex,
              column: lastLine.length,
            }),
          );

          editor.moveUp();
          assert.equal(editor.getCursorScreenPosition().column, editor.getTabLength());
        });

        it("retains a goal column of 0 when moving back up", () => {
          const lastLineIndex = buffer.getLines().length - 1;
          const lastLine = buffer.lineForRow(lastLineIndex);
          assert.ok(lastLine.length > 0);

          editor.setCursorScreenPosition({ row: lastLineIndex, column: 0 });
          editor.moveDown();
          editor.moveUp();
          assert.equal(editor.getCursorScreenPosition().column, 0);
        });
      });

      describe("when the cursor is at the beginning of an indented soft-wrapped line", () => {
        it("moves to the beginning of the line's continuation on the next screen row", () => {
          editor.setSoftWrapped(true);
          editor.setDefaultCharWidth(1);
          editor.setEditorWidthInChars(50);

          editor.setCursorScreenPosition([3, 0]);
          editor.moveDown();
          assert.ok(isEqual(editor.getCursorScreenPosition(), [4, 4]));
        });
      });

      describe("when there is a selection", () => {
        beforeEach(() => {
          return editor.setSelectedBufferRange([
            [4, 9],
            [5, 10],
          ]);
        });

        it("moves below the selection", () => {
          const cursor = editor.getLastCursor();
          editor.moveDown();
          assert.ok(isEqual(cursor.getBufferPosition(), [6, 10]));
        });
      });

      it("merges cursors when they overlap", () => {
        editor.setCursorScreenPosition([12, 2]);
        editor.addCursorAtScreenPosition([11, 2]);
        const [cursor1] = editor.getCursors();

        editor.moveDown();
        assert.ok(isEqual(editor.getCursors(), [cursor1]));
        assert.ok(isEqual(cursor1.getBufferPosition(), [12, 2]));
      });
    });

    describe(".moveLeft()", () => {
      it("moves the cursor by one column to the left", () => {
        editor.setCursorScreenPosition([1, 8]);
        editor.moveLeft();
        assert.ok(isEqual(editor.getCursorScreenPosition(), [1, 7]));
      });

      it("moves the cursor by n columns to the left", () => {
        editor.setCursorScreenPosition([1, 8]);
        editor.moveLeft(4);
        assert.ok(isEqual(editor.getCursorScreenPosition(), [1, 4]));
      });

      it("moves the cursor by two rows up when the columnCount is longer than an entire line", () => {
        editor.setCursorScreenPosition([2, 2]);
        editor.moveLeft(34);
        assert.ok(isEqual(editor.getCursorScreenPosition(), [0, 29]));
      });

      it("moves the cursor to the beginning columnCount is longer than the position in the buffer", () => {
        editor.setCursorScreenPosition([1, 0]);
        editor.moveLeft(100);
        assert.ok(isEqual(editor.getCursorScreenPosition(), [0, 0]));
      });

      describe("when the cursor is in the first column", () => {
        describe("when there is a previous line", () => {
          it("wraps to the end of the previous line", () => {
            editor.setCursorScreenPosition({ row: 1, column: 0 });
            editor.moveLeft();
            assert.ok(
              isEqual(editor.getCursorScreenPosition(), {
                row: 0,
                column: buffer.lineForRow(0).length,
              }),
            );
          });

          it("moves the cursor by one row up and n columns to the left", () => {
            editor.setCursorScreenPosition([1, 0]);
            editor.moveLeft(4);
            assert.ok(isEqual(editor.getCursorScreenPosition(), [0, 26]));
          });
        });

        describe("when the next line is empty", () => {
          it("wraps to the beginning of the previous line", () => {
            editor.setCursorScreenPosition([11, 0]);
            editor.moveLeft();
            assert.ok(isEqual(editor.getCursorScreenPosition(), [10, 0]));
          });
        });

        describe("when line is wrapped and follow previous line indentation", () => {
          beforeEach(() => {
            editor.setSoftWrapped(true);
            editor.setDefaultCharWidth(1);
            editor.setEditorWidthInChars(50);
          });

          it("wraps to the end of the previous line", () => {
            editor.setCursorScreenPosition([4, 4]);
            editor.moveLeft();
            assert.ok(isEqual(editor.getCursorScreenPosition(), [3, 46]));
          });
        });

        describe("when the cursor is on the first line", () => {
          it("remains in the same position (0,0)", () => {
            editor.setCursorScreenPosition({ row: 0, column: 0 });
            editor.moveLeft();
            assert.ok(
              isEqual(editor.getCursorScreenPosition(), {
                row: 0,
                column: 0,
              }),
            );
          });

          it("remains in the same position (0,0) when columnCount is specified", () => {
            editor.setCursorScreenPosition([0, 0]);
            editor.moveLeft(4);
            assert.ok(isEqual(editor.getCursorScreenPosition(), [0, 0]));
          });
        });
      });

      describe("when softTabs is enabled and the cursor is preceded by leading whitespace", () => {
        it("skips tabLength worth of whitespace at a time", () => {
          editor.setCursorBufferPosition([5, 6]);

          editor.moveLeft();
          assert.ok(isEqual(editor.getCursorBufferPosition(), [5, 4]));
        });
      });

      describe("when there is a selection", () => {
        beforeEach(() => {
          return editor.setSelectedBufferRange([
            [5, 22],
            [5, 27],
          ]);
        });

        it("moves to the left of the selection", () => {
          const cursor = editor.getLastCursor();
          editor.moveLeft();
          assert.ok(isEqual(cursor.getBufferPosition(), [5, 22]));

          editor.moveLeft();
          assert.ok(isEqual(cursor.getBufferPosition(), [5, 21]));
        });
      });

      it("merges cursors when they overlap", () => {
        editor.setCursorScreenPosition([0, 0]);
        editor.addCursorAtScreenPosition([0, 1]);

        const [cursor1] = editor.getCursors();
        editor.moveLeft();
        assert.ok(isEqual(editor.getCursors(), [cursor1]));
        assert.ok(isEqual(cursor1.getBufferPosition(), [0, 0]));
      });
    });

    describe(".moveRight()", () => {
      it("moves the cursor by one column to the right", () => {
        editor.setCursorScreenPosition([3, 3]);
        editor.moveRight();
        assert.ok(isEqual(editor.getCursorScreenPosition(), [3, 4]));
      });

      it("moves the cursor by n columns to the right", () => {
        editor.setCursorScreenPosition([3, 7]);
        editor.moveRight(4);
        assert.ok(isEqual(editor.getCursorScreenPosition(), [3, 11]));
      });

      it("moves the cursor by two rows down when the columnCount is longer than an entire line", () => {
        editor.setCursorScreenPosition([0, 29]);
        editor.moveRight(34);
        assert.ok(isEqual(editor.getCursorScreenPosition(), [2, 2]));
      });

      it("moves the cursor to the end of the buffer when columnCount is longer than the number of characters following the cursor position", () => {
        editor.setCursorScreenPosition([11, 5]);
        editor.moveRight(100);
        assert.ok(isEqual(editor.getCursorScreenPosition(), [12, 2]));
      });

      describe("when the cursor is on the last column of a line", () => {
        describe("when there is a subsequent line", () => {
          it("wraps to the beginning of the next line", () => {
            editor.setCursorScreenPosition([0, buffer.lineForRow(0).length]);
            editor.moveRight();
            assert.ok(isEqual(editor.getCursorScreenPosition(), [1, 0]));
          });

          it("moves the cursor by one row down and n columns to the right", () => {
            editor.setCursorScreenPosition([0, buffer.lineForRow(0).length]);
            editor.moveRight(4);
            assert.ok(isEqual(editor.getCursorScreenPosition(), [1, 3]));
          });
        });

        describe("when the next line is empty", () => {
          it("wraps to the beginning of the next line", () => {
            editor.setCursorScreenPosition([9, 4]);
            editor.moveRight();
            assert.ok(isEqual(editor.getCursorScreenPosition(), [10, 0]));
          });
        });

        describe("when the cursor is on the last line", () => {
          it("remains in the same position", () => {
            const lastLineIndex = buffer.getLines().length - 1;
            const lastLine = buffer.lineForRow(lastLineIndex);
            assert.ok(lastLine.length > 0);

            const lastPosition = {
              row: lastLineIndex,
              column: lastLine.length,
            };
            editor.setCursorScreenPosition(lastPosition);
            editor.moveRight();

            assert.ok(isEqual(editor.getCursorScreenPosition(), lastPosition));
          });
        });
      });

      describe("when there is a selection", () => {
        beforeEach(() => {
          return editor.setSelectedBufferRange([
            [5, 22],
            [5, 27],
          ]);
        });

        it("moves to the left of the selection", () => {
          const cursor = editor.getLastCursor();
          editor.moveRight();
          assert.ok(isEqual(cursor.getBufferPosition(), [5, 27]));

          editor.moveRight();
          assert.ok(isEqual(cursor.getBufferPosition(), [5, 28]));
        });
      });

      it("merges cursors when they overlap", () => {
        editor.setCursorScreenPosition([12, 2]);
        editor.addCursorAtScreenPosition([12, 1]);
        const [cursor1] = editor.getCursors();

        editor.moveRight();
        assert.ok(isEqual(editor.getCursors(), [cursor1]));
        assert.ok(isEqual(cursor1.getBufferPosition(), [12, 2]));
      });
    });

    describe(".moveToTop()", () => {
      it("moves the cursor to the top of the buffer", () => {
        editor.setCursorScreenPosition([11, 1]);
        editor.addCursorAtScreenPosition([12, 0]);
        editor.moveToTop();
        assert.equal(editor.getCursors().length, 1);
        assert.ok(isEqual(editor.getCursorBufferPosition(), [0, 0]));
      });
    });

    describe(".moveToBottom()", () => {
      it("moves the cursor to the bottom of the buffer", () => {
        editor.setCursorScreenPosition([0, 0]);
        editor.addCursorAtScreenPosition([1, 0]);
        editor.moveToBottom();
        assert.equal(editor.getCursors().length, 1);
        assert.ok(isEqual(editor.getCursorBufferPosition(), [12, 2]));
      });
    });

    describe(".moveToBeginningOfScreenLine()", () => {
      describe("when soft wrap is on", () => {
        it("moves cursor to the beginning of the screen line", () => {
          editor.setSoftWrapped(true);
          editor.setEditorWidthInChars(10);
          editor.setCursorScreenPosition([1, 2]);
          editor.moveToBeginningOfScreenLine();
          const cursor = editor.getLastCursor();
          assert.ok(isEqual(cursor.getScreenPosition(), [1, 0]));
        });
      });

      describe("when soft wrap is off", () => {
        it("moves cursor to the beginning of the line", () => {
          editor.setCursorScreenPosition([0, 5]);
          editor.addCursorAtScreenPosition([1, 7]);
          editor.moveToBeginningOfScreenLine();
          assert.equal(editor.getCursors().length, 2);
          const [cursor1, cursor2] = editor.getCursors();
          assert.ok(isEqual(cursor1.getBufferPosition(), [0, 0]));
          assert.ok(isEqual(cursor2.getBufferPosition(), [1, 0]));
        });
      });
    });

    describe(".moveToEndOfScreenLine()", () => {
      describe("when soft wrap is on", () => {
        it("moves cursor to the beginning of the screen line", () => {
          editor.setSoftWrapped(true);
          editor.setDefaultCharWidth(1);
          editor.setEditorWidthInChars(10);
          editor.setCursorScreenPosition([1, 2]);
          editor.moveToEndOfScreenLine();
          const cursor = editor.getLastCursor();
          assert.ok(isEqual(cursor.getScreenPosition(), [1, 9]));
        });
      });

      describe("when soft wrap is off", () => {
        it("moves cursor to the end of line", () => {
          editor.setCursorScreenPosition([0, 0]);
          editor.addCursorAtScreenPosition([1, 0]);
          editor.moveToEndOfScreenLine();
          assert.equal(editor.getCursors().length, 2);
          const [cursor1, cursor2] = editor.getCursors();
          assert.ok(isEqual(cursor1.getBufferPosition(), [0, 29]));
          assert.ok(isEqual(cursor2.getBufferPosition(), [1, 30]));
        });
      });
    });

    describe(".moveToBeginningOfLine()", () => {
      it("moves cursor to the beginning of the buffer line", () => {
        editor.setSoftWrapped(true);
        editor.setDefaultCharWidth(1);
        editor.setEditorWidthInChars(10);
        editor.setCursorScreenPosition([1, 2]);
        editor.moveToBeginningOfLine();
        const cursor = editor.getLastCursor();
        assert.ok(isEqual(cursor.getScreenPosition(), [0, 0]));
      });
    });

    describe(".moveToEndOfLine()", () => {
      it("moves cursor to the end of the buffer line", () => {
        editor.setSoftWrapped(true);
        editor.setDefaultCharWidth(1);
        editor.setEditorWidthInChars(10);
        editor.setCursorScreenPosition([0, 2]);
        editor.moveToEndOfLine();
        const cursor = editor.getLastCursor();
        assert.ok(isEqual(cursor.getScreenPosition(), [4, 4]));
      });
    });

    describe(".moveToFirstCharacterOfLine()", () => {
      describe("when soft wrap is on", () => {
        it("moves to the first character of the current screen line or the beginning of the screen line if it's already on the first character", () => {
          editor.setSoftWrapped(true);
          editor.setDefaultCharWidth(1);
          editor.setEditorWidthInChars(10);
          editor.setCursorScreenPosition([2, 5]);
          editor.addCursorAtScreenPosition([8, 7]);

          editor.moveToFirstCharacterOfLine();
          const [cursor1, cursor2] = editor.getCursors();
          assert.ok(isEqual(cursor1.getScreenPosition(), [2, 0]));
          assert.ok(isEqual(cursor2.getScreenPosition(), [8, 2]));

          editor.moveToFirstCharacterOfLine();
          assert.ok(isEqual(cursor1.getScreenPosition(), [2, 0]));
          assert.ok(isEqual(cursor2.getScreenPosition(), [8, 2]));
        });
      });

      describe("when soft wrap is off", () => {
        it("moves to the first character of the current line or the beginning of the line if it's already on the first character", () => {
          editor.setCursorScreenPosition([0, 5]);
          editor.addCursorAtScreenPosition([1, 7]);

          editor.moveToFirstCharacterOfLine();
          const [cursor1, cursor2] = editor.getCursors();
          assert.ok(isEqual(cursor1.getBufferPosition(), [0, 0]));
          assert.ok(isEqual(cursor2.getBufferPosition(), [1, 2]));

          editor.moveToFirstCharacterOfLine();
          assert.ok(isEqual(cursor1.getBufferPosition(), [0, 0]));
          assert.ok(isEqual(cursor2.getBufferPosition(), [1, 0]));
        });

        it("moves to the beginning of the line if it only contains whitespace ", () => {
          editor.setText("first\n    \nthird");
          editor.setCursorScreenPosition([1, 2]);
          editor.moveToFirstCharacterOfLine();
          const cursor = editor.getLastCursor();
          assert.ok(isEqual(cursor.getBufferPosition(), [1, 0]));
        });

        describe("when invisible characters are enabled with soft tabs", () => {
          it("moves to the first character of the current line without being confused by the invisible characters", () => {
            editor.update({ showInvisibles: true });
            editor.setCursorScreenPosition([1, 7]);
            editor.moveToFirstCharacterOfLine();
            assert.ok(isEqual(editor.getCursorBufferPosition(), [1, 2]));
            editor.moveToFirstCharacterOfLine();
            assert.ok(isEqual(editor.getCursorBufferPosition(), [1, 0]));
          });
        });

        describe("when invisible characters are enabled with hard tabs", () => {
          it("moves to the first character of the current line without being confused by the invisible characters", () => {
            editor.update({ showInvisibles: true });
            buffer.setTextInRange(
              [
                [1, 0],
                [1, Infinity],
              ],
              "\t\t\ta",
              {
                normalizeLineEndings: false,
              },
            );

            editor.setCursorScreenPosition([1, 7]);
            editor.moveToFirstCharacterOfLine();
            assert.ok(isEqual(editor.getCursorBufferPosition(), [1, 3]));
            editor.moveToFirstCharacterOfLine();
            assert.ok(isEqual(editor.getCursorBufferPosition(), [1, 0]));
          });
        });
      });

      it("clears the goal column", () => {
        editor.setText("first\n\nthird");
        editor.setCursorScreenPosition([0, 3]);
        editor.moveDown();
        editor.moveToFirstCharacterOfLine();
        editor.moveDown();
        assert.ok(isEqual(editor.getCursorBufferPosition(), [2, 0]));
      });
    });

    describe(".moveToBeginningOfWord()", () => {
      it("moves the cursor to the beginning of the word", () => {
        editor.setCursorBufferPosition([0, 8]);
        editor.addCursorAtBufferPosition([1, 12]);
        editor.addCursorAtBufferPosition([3, 0]);
        const [cursor1, cursor2, cursor3] = editor.getCursors();

        editor.moveToBeginningOfWord();

        assert.ok(isEqual(cursor1.getBufferPosition(), [0, 4]));
        assert.ok(isEqual(cursor2.getBufferPosition(), [1, 11]));
        assert.ok(isEqual(cursor3.getBufferPosition(), [2, 39]));
      });

      it("does not fail at position [0, 0]", () => {
        editor.setCursorBufferPosition([0, 0]);
        editor.moveToBeginningOfWord();
      });

      it("treats lines with only whitespace as a word", () => {
        editor.setCursorBufferPosition([11, 0]);
        editor.moveToBeginningOfWord();
        assert.ok(isEqual(editor.getCursorBufferPosition(), [10, 0]));
      });

      it("treats lines with only whitespace as a word (CRLF line ending)", () => {
        editor.buffer.setText(buffer.getText().replace(/\n/g, "\r\n"));
        editor.setCursorBufferPosition([11, 0]);
        editor.moveToBeginningOfWord();
        assert.ok(isEqual(editor.getCursorBufferPosition(), [10, 0]));
      });

      it("works when the current line is blank", () => {
        editor.setCursorBufferPosition([10, 0]);
        editor.moveToBeginningOfWord();
        assert.ok(isEqual(editor.getCursorBufferPosition(), [9, 2]));
      });

      it("works when the current line is blank (CRLF line ending)", () => {
        editor.buffer.setText(buffer.getText().replace(/\n/g, "\r\n"));
        editor.setCursorBufferPosition([10, 0]);
        editor.moveToBeginningOfWord();
        assert.ok(isEqual(editor.getCursorBufferPosition(), [9, 2]));
        editor.buffer.setText(buffer.getText().replace(/\r\n/g, "\n"));
      });
    });

    describe(".moveToPreviousWordBoundary()", () => {
      it("moves the cursor to the previous word boundary", () => {
        editor.setCursorBufferPosition([0, 8]);
        editor.addCursorAtBufferPosition([2, 0]);
        editor.addCursorAtBufferPosition([2, 4]);
        editor.addCursorAtBufferPosition([3, 14]);
        const [cursor1, cursor2, cursor3, cursor4] = editor.getCursors();

        editor.moveToPreviousWordBoundary();

        assert.ok(isEqual(cursor1.getBufferPosition(), [0, 4]));
        assert.ok(isEqual(cursor2.getBufferPosition(), [1, 30]));
        assert.ok(isEqual(cursor3.getBufferPosition(), [2, 0]));
        assert.ok(isEqual(cursor4.getBufferPosition(), [3, 13]));
      });
    });

    describe(".moveToNextWordBoundary()", () => {
      it("moves the cursor to the previous word boundary", () => {
        editor.setCursorBufferPosition([0, 8]);
        editor.addCursorAtBufferPosition([2, 40]);
        editor.addCursorAtBufferPosition([3, 0]);
        editor.addCursorAtBufferPosition([3, 30]);
        const [cursor1, cursor2, cursor3, cursor4] = editor.getCursors();

        editor.moveToNextWordBoundary();

        assert.ok(isEqual(cursor1.getBufferPosition(), [0, 13]));
        assert.ok(isEqual(cursor2.getBufferPosition(), [3, 0]));
        assert.ok(isEqual(cursor3.getBufferPosition(), [3, 4]));
        assert.ok(isEqual(cursor4.getBufferPosition(), [3, 31]));
      });
    });

    describe(".moveToEndOfWord()", () => {
      it("moves the cursor to the end of the word", () => {
        editor.setCursorBufferPosition([0, 6]);
        editor.addCursorAtBufferPosition([1, 10]);
        editor.addCursorAtBufferPosition([2, 40]);
        const [cursor1, cursor2, cursor3] = editor.getCursors();

        editor.moveToEndOfWord();

        assert.ok(isEqual(cursor1.getBufferPosition(), [0, 13]));
        assert.ok(isEqual(cursor2.getBufferPosition(), [1, 12]));
        assert.ok(isEqual(cursor3.getBufferPosition(), [3, 7]));
      });

      it("does not blow up when there is no next word", () => {
        editor.setCursorBufferPosition([Infinity, Infinity]);
        const endPosition = editor.getCursorBufferPosition();
        editor.moveToEndOfWord();
        assert.ok(isEqual(editor.getCursorBufferPosition(), endPosition));
      });

      it("treats lines with only whitespace as a word", () => {
        editor.setCursorBufferPosition([9, 4]);
        editor.moveToEndOfWord();
        assert.ok(isEqual(editor.getCursorBufferPosition(), [10, 0]));
      });

      it("treats lines with only whitespace as a word (CRLF line ending)", () => {
        editor.buffer.setText(buffer.getText().replace(/\n/g, "\r\n"));
        editor.setCursorBufferPosition([9, 4]);
        editor.moveToEndOfWord();
        assert.ok(isEqual(editor.getCursorBufferPosition(), [10, 0]));
      });

      it("works when the current line is blank", () => {
        editor.setCursorBufferPosition([10, 0]);
        editor.moveToEndOfWord();
        assert.ok(isEqual(editor.getCursorBufferPosition(), [11, 8]));
      });

      it("works when the current line is blank (CRLF line ending)", () => {
        editor.buffer.setText(buffer.getText().replace(/\n/g, "\r\n"));
        editor.setCursorBufferPosition([10, 0]);
        editor.moveToEndOfWord();
        assert.ok(isEqual(editor.getCursorBufferPosition(), [11, 8]));
      });
    });

    describe(".moveToBeginningOfNextWord()", () => {
      it("moves the cursor before the first character of the next word", () => {
        editor.setCursorBufferPosition([0, 6]);
        editor.addCursorAtBufferPosition([1, 11]);
        editor.addCursorAtBufferPosition([2, 0]);
        const [cursor1, cursor2, cursor3] = editor.getCursors();

        editor.moveToBeginningOfNextWord();

        assert.ok(isEqual(cursor1.getBufferPosition(), [0, 14]));
        assert.ok(isEqual(cursor2.getBufferPosition(), [1, 13]));
        assert.ok(isEqual(cursor3.getBufferPosition(), [2, 4]));

        // When the cursor is on whitespace
        editor.setText("ab cde- ");
        editor.setCursorBufferPosition([0, 2]);
        const cursor = editor.getLastCursor();
        editor.moveToBeginningOfNextWord();

        assert.ok(isEqual(cursor.getBufferPosition(), [0, 3]));
      });

      it("does not blow up when there is no next word", () => {
        editor.setCursorBufferPosition([Infinity, Infinity]);
        const endPosition = editor.getCursorBufferPosition();
        editor.moveToBeginningOfNextWord();
        assert.ok(isEqual(editor.getCursorBufferPosition(), endPosition));
      });

      it("treats lines with only whitespace as a word", () => {
        editor.setCursorBufferPosition([9, 4]);
        editor.moveToBeginningOfNextWord();
        assert.ok(isEqual(editor.getCursorBufferPosition(), [10, 0]));
      });

      it("works when the current line is blank", () => {
        editor.setCursorBufferPosition([10, 0]);
        editor.moveToBeginningOfNextWord();
        assert.ok(isEqual(editor.getCursorBufferPosition(), [11, 9]));
      });
    });

    describe(".moveToPreviousSubwordBoundary", () => {
      it("does not move the cursor when there is no previous subword boundary", () => {
        editor.setText("");
        editor.moveToPreviousSubwordBoundary();
        assert.ok(isEqual(editor.getCursorBufferPosition(), [0, 0]));
      });

      it("stops at word and underscore boundaries", () => {
        editor.setText("sub_word \n");
        editor.setCursorBufferPosition([0, 9]);
        editor.moveToPreviousSubwordBoundary();
        assert.ok(isEqual(editor.getCursorBufferPosition(), [0, 8]));

        editor.moveToPreviousSubwordBoundary();
        assert.ok(isEqual(editor.getCursorBufferPosition(), [0, 4]));

        editor.moveToPreviousSubwordBoundary();
        assert.ok(isEqual(editor.getCursorBufferPosition(), [0, 0]));

        editor.setText(" word\n");
        editor.setCursorBufferPosition([0, 3]);
        editor.moveToPreviousSubwordBoundary();
        assert.ok(isEqual(editor.getCursorBufferPosition(), [0, 1]));
      });

      it("stops at camelCase boundaries", () => {
        editor.setText(" getPreviousWord\n");
        editor.setCursorBufferPosition([0, 16]);

        editor.moveToPreviousSubwordBoundary();
        assert.ok(isEqual(editor.getCursorBufferPosition(), [0, 12]));

        editor.moveToPreviousSubwordBoundary();
        assert.ok(isEqual(editor.getCursorBufferPosition(), [0, 4]));

        editor.moveToPreviousSubwordBoundary();
        assert.ok(isEqual(editor.getCursorBufferPosition(), [0, 1]));
      });

      it("stops at camelCase boundaries with non-ascii characters", () => {
        editor.setText(" gétÁrevìôüsWord\n");
        editor.setCursorBufferPosition([0, 16]);

        editor.moveToPreviousSubwordBoundary();
        assert.ok(isEqual(editor.getCursorBufferPosition(), [0, 12]));

        editor.moveToPreviousSubwordBoundary();
        assert.ok(isEqual(editor.getCursorBufferPosition(), [0, 4]));

        editor.moveToPreviousSubwordBoundary();
        assert.ok(isEqual(editor.getCursorBufferPosition(), [0, 1]));
      });

      it("skips consecutive non-word characters", () => {
        editor.setText("e, => \n");
        editor.setCursorBufferPosition([0, 6]);
        editor.moveToPreviousSubwordBoundary();
        assert.ok(isEqual(editor.getCursorBufferPosition(), [0, 3]));

        editor.moveToPreviousSubwordBoundary();
        assert.ok(isEqual(editor.getCursorBufferPosition(), [0, 1]));
      });

      it("skips consecutive uppercase characters", () => {
        editor.setText(" AAADF \n");
        editor.setCursorBufferPosition([0, 7]);
        editor.moveToPreviousSubwordBoundary();
        assert.ok(isEqual(editor.getCursorBufferPosition(), [0, 6]));

        editor.moveToPreviousSubwordBoundary();
        assert.ok(isEqual(editor.getCursorBufferPosition(), [0, 1]));

        editor.setText("ALPhA\n");
        editor.setCursorBufferPosition([0, 4]);
        editor.moveToPreviousSubwordBoundary();
        assert.ok(isEqual(editor.getCursorBufferPosition(), [0, 2]));
      });

      it("skips consecutive uppercase non-ascii letters", () => {
        editor.setText(" ÀÁÅDF \n");
        editor.setCursorBufferPosition([0, 7]);
        editor.moveToPreviousSubwordBoundary();
        assert.ok(isEqual(editor.getCursorBufferPosition(), [0, 6]));

        editor.moveToPreviousSubwordBoundary();
        assert.ok(isEqual(editor.getCursorBufferPosition(), [0, 1]));

        editor.setText("ALPhA\n");
        editor.setCursorBufferPosition([0, 4]);
        editor.moveToPreviousSubwordBoundary();
        assert.ok(isEqual(editor.getCursorBufferPosition(), [0, 2]));
      });

      it("skips consecutive numbers", () => {
        editor.setText(" 88 \n");
        editor.setCursorBufferPosition([0, 4]);
        editor.moveToPreviousSubwordBoundary();
        assert.ok(isEqual(editor.getCursorBufferPosition(), [0, 3]));

        editor.moveToPreviousSubwordBoundary();
        assert.ok(isEqual(editor.getCursorBufferPosition(), [0, 1]));
      });

      it("works with multiple cursors", () => {
        editor.setText("curOp\ncursorOptions\n");
        editor.setCursorBufferPosition([0, 8]);
        editor.addCursorAtBufferPosition([1, 13]);
        const [cursor1, cursor2] = editor.getCursors();

        editor.moveToPreviousSubwordBoundary();

        assert.ok(isEqual(cursor1.getBufferPosition(), [0, 3]));
        assert.ok(isEqual(cursor2.getBufferPosition(), [1, 6]));
      });

      it("works with non-English characters", () => {
        editor.setText("supåTøåst \n");
        editor.setCursorBufferPosition([0, 9]);
        editor.moveToPreviousSubwordBoundary();
        assert.ok(isEqual(editor.getCursorBufferPosition(), [0, 4]));

        editor.setText("supaÖast \n");
        editor.setCursorBufferPosition([0, 8]);
        editor.moveToPreviousSubwordBoundary();
        assert.ok(isEqual(editor.getCursorBufferPosition(), [0, 4]));
      });
    });

    describe(".moveToNextSubwordBoundary", () => {
      it("does not move the cursor when there is no next subword boundary", () => {
        editor.setText("");
        editor.moveToNextSubwordBoundary();
        assert.ok(isEqual(editor.getCursorBufferPosition(), [0, 0]));
      });

      it("stops at word and underscore boundaries", () => {
        editor.setText(" sub_word \n");
        editor.setCursorBufferPosition([0, 0]);
        editor.moveToNextSubwordBoundary();
        assert.ok(isEqual(editor.getCursorBufferPosition(), [0, 1]));

        editor.moveToNextSubwordBoundary();
        assert.ok(isEqual(editor.getCursorBufferPosition(), [0, 4]));

        editor.moveToNextSubwordBoundary();
        assert.ok(isEqual(editor.getCursorBufferPosition(), [0, 9]));

        editor.setText("word \n");
        editor.setCursorBufferPosition([0, 0]);
        editor.moveToNextSubwordBoundary();
        assert.ok(isEqual(editor.getCursorBufferPosition(), [0, 4]));
      });

      it("stops at camelCase boundaries", () => {
        editor.setText("getPreviousWord \n");
        editor.setCursorBufferPosition([0, 0]);

        editor.moveToNextSubwordBoundary();
        assert.ok(isEqual(editor.getCursorBufferPosition(), [0, 3]));

        editor.moveToNextSubwordBoundary();
        assert.ok(isEqual(editor.getCursorBufferPosition(), [0, 11]));

        editor.moveToNextSubwordBoundary();
        assert.ok(isEqual(editor.getCursorBufferPosition(), [0, 15]));
      });

      it("skips consecutive non-word characters", () => {
        editor.setText(", => \n");
        editor.setCursorBufferPosition([0, 0]);
        editor.moveToNextSubwordBoundary();
        assert.ok(isEqual(editor.getCursorBufferPosition(), [0, 1]));

        editor.moveToNextSubwordBoundary();
        assert.ok(isEqual(editor.getCursorBufferPosition(), [0, 4]));
      });

      it("skips consecutive uppercase characters", () => {
        editor.setText(" AAADF \n");
        editor.setCursorBufferPosition([0, 0]);
        editor.moveToNextSubwordBoundary();
        assert.ok(isEqual(editor.getCursorBufferPosition(), [0, 1]));

        editor.moveToNextSubwordBoundary();
        assert.ok(isEqual(editor.getCursorBufferPosition(), [0, 6]));

        editor.setText("ALPhA\n");
        editor.setCursorBufferPosition([0, 0]);
        editor.moveToNextSubwordBoundary();
        assert.ok(isEqual(editor.getCursorBufferPosition(), [0, 2]));
      });

      it("skips consecutive numbers", () => {
        editor.setText(" 88 \n");
        editor.setCursorBufferPosition([0, 0]);
        editor.moveToNextSubwordBoundary();
        assert.ok(isEqual(editor.getCursorBufferPosition(), [0, 1]));

        editor.moveToNextSubwordBoundary();
        assert.ok(isEqual(editor.getCursorBufferPosition(), [0, 3]));
      });

      it("works with multiple cursors", () => {
        editor.setText("curOp\ncursorOptions\n");
        editor.setCursorBufferPosition([0, 0]);
        editor.addCursorAtBufferPosition([1, 0]);
        const [cursor1, cursor2] = editor.getCursors();

        editor.moveToNextSubwordBoundary();
        assert.ok(isEqual(cursor1.getBufferPosition(), [0, 3]));
        assert.ok(isEqual(cursor2.getBufferPosition(), [1, 6]));
      });

      it("works with non-English characters", () => {
        editor.setText("supåTøåst \n");
        editor.setCursorBufferPosition([0, 0]);
        editor.moveToNextSubwordBoundary();
        assert.ok(isEqual(editor.getCursorBufferPosition(), [0, 4]));

        editor.setText("supaÖast \n");
        editor.setCursorBufferPosition([0, 0]);
        editor.moveToNextSubwordBoundary();
        assert.ok(isEqual(editor.getCursorBufferPosition(), [0, 4]));
      });
    });

    describe(".moveToBeginningOfNextParagraph()", () => {
      it("moves the cursor before the first line of the next paragraph", () => {
        editor.setCursorBufferPosition([0, 6]);
        editor.foldBufferRow(4);

        editor.moveToBeginningOfNextParagraph();
        assert.ok(isEqual(editor.getCursorBufferPosition(), [10, 0]));

        editor.setText("");
        editor.setCursorBufferPosition([0, 0]);
        editor.moveToBeginningOfNextParagraph();
        assert.ok(isEqual(editor.getCursorBufferPosition(), [0, 0]));
      });

      it("moves the cursor before the first line of the next paragraph (CRLF line endings)", () => {
        editor.setText(editor.getText().replace(/\n/g, "\r\n"));

        editor.setCursorBufferPosition([0, 6]);
        editor.foldBufferRow(4);

        editor.moveToBeginningOfNextParagraph();
        assert.ok(isEqual(editor.getCursorBufferPosition(), [10, 0]));

        editor.setText("");
        editor.setCursorBufferPosition([0, 0]);
        editor.moveToBeginningOfNextParagraph();
        assert.ok(isEqual(editor.getCursorBufferPosition(), [0, 0]));
      });
    });

    describe(".moveToBeginningOfPreviousParagraph()", () => {
      it("moves the cursor before the first line of the previous paragraph", () => {
        editor.setCursorBufferPosition([10, 0]);
        editor.foldBufferRow(4);

        editor.moveToBeginningOfPreviousParagraph();
        assert.ok(isEqual(editor.getCursorBufferPosition(), [0, 0]));

        editor.setText("");
        editor.setCursorBufferPosition([0, 0]);
        editor.moveToBeginningOfPreviousParagraph();
        assert.ok(isEqual(editor.getCursorBufferPosition(), [0, 0]));
      });

      it("moves the cursor before the first line of the previous paragraph (CRLF line endings)", () => {
        editor.setText(editor.getText().replace(/\n/g, "\r\n"));

        editor.setCursorBufferPosition([10, 0]);
        editor.foldBufferRow(4);

        editor.moveToBeginningOfPreviousParagraph();
        assert.ok(isEqual(editor.getCursorBufferPosition(), [0, 0]));

        editor.setText("");
        editor.setCursorBufferPosition([0, 0]);
        editor.moveToBeginningOfPreviousParagraph();
        assert.ok(isEqual(editor.getCursorBufferPosition(), [0, 0]));
      });
    });

    describe(".getCurrentParagraphBufferRange()", () => {
      it("returns the buffer range of the current paragraph, delimited by blank lines or the beginning / end of the file", () => {
        buffer.setText(
          "  " +
            dedent`
          I am the first paragraph,
          bordered by the beginning of
          the file
          ${"   "}

            I am the second paragraph
          with blank lines above and below
          me.

          I am the last paragraph,
          bordered by the end of the file.\
        `,
        );

        // in a paragraph
        editor.setCursorBufferPosition([1, 7]);
        assert.ok(
          isEqual(editor.getCurrentParagraphBufferRange(), [
            [0, 0],
            [2, 8],
          ]),
        );

        editor.setCursorBufferPosition([7, 1]);
        assert.ok(
          isEqual(editor.getCurrentParagraphBufferRange(), [
            [5, 0],
            [7, 3],
          ]),
        );

        editor.setCursorBufferPosition([9, 10]);
        assert.ok(
          isEqual(editor.getCurrentParagraphBufferRange(), [
            [9, 0],
            [10, 32],
          ]),
        );

        // between paragraphs
        editor.setCursorBufferPosition([3, 1]);
        assert.equal(editor.getCurrentParagraphBufferRange(), undefined);
      });

      it("will limit paragraph range to comments", () => {
        lumine.grammars.assignLanguageMode(editor.getBuffer(), "source.js");
        editor.setText(dedent`
          var quicksort = function () {
            /* Single line comment block */
            var sort = function(items) {};

            /*
            A multiline
            comment is here
            */
            var sort = function(items) {};

            // A comment
            //
            // Multiple comment
            // lines
            var sort = function(items) {};
            // comment line after fn

            var nosort = function(items) {
              item;
            }

          };\
        `);

        function paragraphBufferRangeForRow(row) {
          editor.setCursorBufferPosition([row, 0]);
          return editor.getLastCursor().getCurrentParagraphBufferRange();
        }

        assert.ok(
          isEqual(paragraphBufferRangeForRow(0), [
            [0, 0],
            [0, 29],
          ]),
        );
        assert.ok(
          isEqual(paragraphBufferRangeForRow(1), [
            [1, 0],
            [1, 33],
          ]),
        );
        assert.ok(
          isEqual(paragraphBufferRangeForRow(2), [
            [2, 0],
            [2, 32],
          ]),
        );
        assert.ok(!paragraphBufferRangeForRow(3));
        assert.ok(
          isEqual(paragraphBufferRangeForRow(4), [
            [4, 0],
            [7, 4],
          ]),
        );
        assert.ok(
          isEqual(paragraphBufferRangeForRow(5), [
            [4, 0],
            [7, 4],
          ]),
        );
        assert.ok(
          isEqual(paragraphBufferRangeForRow(6), [
            [4, 0],
            [7, 4],
          ]),
        );
        assert.ok(
          isEqual(paragraphBufferRangeForRow(7), [
            [4, 0],
            [7, 4],
          ]),
        );
        assert.ok(
          isEqual(paragraphBufferRangeForRow(8), [
            [8, 0],
            [8, 32],
          ]),
        );
        assert.ok(!paragraphBufferRangeForRow(9));
        assert.ok(
          isEqual(paragraphBufferRangeForRow(10), [
            [10, 0],
            [13, 10],
          ]),
        );
        assert.ok(
          isEqual(paragraphBufferRangeForRow(11), [
            [10, 0],
            [13, 10],
          ]),
        );
        assert.ok(
          isEqual(paragraphBufferRangeForRow(12), [
            [10, 0],
            [13, 10],
          ]),
        );
        assert.ok(
          isEqual(paragraphBufferRangeForRow(14), [
            [14, 0],
            [14, 32],
          ]),
        );
        assert.ok(
          isEqual(paragraphBufferRangeForRow(15), [
            [15, 0],
            [15, 26],
          ]),
        );
        assert.ok(
          isEqual(paragraphBufferRangeForRow(18), [
            [17, 0],
            [19, 3],
          ]),
        );
      });
    });

    describe("getCursorAtScreenPosition(screenPosition)", () => {
      it("returns the cursor at the given screenPosition", () => {
        const cursor1 = editor.addCursorAtScreenPosition([0, 2]);
        const cursor2 = editor.getCursorAtScreenPosition(cursor1.getScreenPosition());
        assert.equal(cursor2, cursor1);
      });
    });

    describe("::getCursorScreenPositions()", () => {
      it("returns the cursor positions in the order they were added", () => {
        editor.foldBufferRow(4);
        editor.addCursorAtBufferPosition([8, 5]);
        editor.addCursorAtBufferPosition([3, 5]);

        assert.ok(
          isEqual(editor.getCursorScreenPositions(), [
            [0, 0],
            [5, 5],
            [3, 5],
          ]),
        );
      });
    });

    describe("::getCursorsOrderedByBufferPosition()", () => {
      it("returns all cursors ordered by buffer positions", () => {
        const originalCursor = editor.getLastCursor();
        const cursor1 = editor.addCursorAtBufferPosition([8, 5]);
        const cursor2 = editor.addCursorAtBufferPosition([4, 5]);
        assert.ok(
          isEqual(editor.getCursorsOrderedByBufferPosition(), [originalCursor, cursor2, cursor1]),
        );
      });
    });

    describe("addCursorAtScreenPosition(screenPosition)", () => {
      describe("when a cursor already exists at the position", () => {
        it("returns the existing cursor", () => {
          const cursor1 = editor.addCursorAtScreenPosition([0, 2]);
          const cursor2 = editor.addCursorAtScreenPosition([0, 2]);
          assert.equal(cursor2, cursor1);
        });
      });
    });

    describe("addCursorAtBufferPosition(bufferPosition)", () => {
      describe("when a cursor already exists at the position", () => {
        it("returns the existing cursor", () => {
          const cursor1 = editor.addCursorAtBufferPosition([1, 4]);
          const cursor2 = editor.addCursorAtBufferPosition([1, 4]);
          assert.equal(cursor2.marker, cursor1.marker);
        });
      });
    });

    describe(".getCursorScope()", () => {
      it("returns the current scope", () => {
        const descriptor = editor.getCursorScope();
        assert.ok(descriptor.scopes.includes("source.js"));
      });
    });
  });

  describe("selection", () => {
    let selection;

    beforeEach(() => {
      selection = editor.getLastSelection();
    });

    describe(".getLastSelection()", () => {
      it("creates a new selection at (0, 0) if the last selection has been destroyed", () => {
        editor.getLastSelection().destroy();
        assert.ok(
          isEqual(editor.getLastSelection().getBufferRange(), [
            [0, 0],
            [0, 0],
          ]),
        );
      });

      it("doesn't get stuck in a infinite loop when called from ::onDidAddCursor after the last selection has been destroyed (regression)", () => {
        let callCount = 0;
        editor.getLastSelection().destroy();
        editor.onDidAddCursor(function (_cursor) {
          callCount++;
          editor.getLastSelection();
        });
        assert.ok(
          isEqual(editor.getLastSelection().getBufferRange(), [
            [0, 0],
            [0, 0],
          ]),
        );
        assert.equal(callCount, 1);
      });
    });

    describe(".getSelections()", () => {
      it("creates a new selection at (0, 0) if the last selection has been destroyed", () => {
        editor.getLastSelection().destroy();
        assert.ok(
          isEqual(editor.getSelections()[0].getBufferRange(), [
            [0, 0],
            [0, 0],
          ]),
        );
      });
    });

    describe("when the selection range changes", () => {
      it("emits an event with the old range, new range, and the selection that moved", (t) => {
        let rangeChangedHandler;
        editor.setSelectedBufferRange([
          [3, 0],
          [4, 5],
        ]);

        editor.onDidChangeSelectionRange((rangeChangedHandler = t.mock.fn()));
        editor.selectToBufferPosition([6, 2]);

        assert.notEqual(rangeChangedHandler.mock.callCount(), 0);
        const eventObject = rangeChangedHandler.mock.calls.at(-1).arguments[0];

        assert.ok(
          isEqual(eventObject.oldBufferRange, [
            [3, 0],
            [4, 5],
          ]),
        );
        assert.ok(
          isEqual(eventObject.oldScreenRange, [
            [3, 0],
            [4, 5],
          ]),
        );
        assert.ok(
          isEqual(eventObject.newBufferRange, [
            [3, 0],
            [6, 2],
          ]),
        );
        assert.ok(
          isEqual(eventObject.newScreenRange, [
            [3, 0],
            [6, 2],
          ]),
        );
        assert.equal(eventObject.selection, selection);
      });
    });

    describe(".selectUp/Down/Left/Right()", () => {
      it("expands each selection to its cursor's new location", () => {
        editor.setSelectedBufferRanges([
          [
            [0, 9],
            [0, 13],
          ],
          [
            [3, 16],
            [3, 21],
          ],
        ]);
        const [selection1, selection2] = editor.getSelections();

        editor.selectRight();
        assert.ok(
          isEqual(selection1.getBufferRange(), [
            [0, 9],
            [0, 14],
          ]),
        );
        assert.ok(
          isEqual(selection2.getBufferRange(), [
            [3, 16],
            [3, 22],
          ]),
        );

        editor.selectLeft();
        editor.selectLeft();
        assert.ok(
          isEqual(selection1.getBufferRange(), [
            [0, 9],
            [0, 12],
          ]),
        );
        assert.ok(
          isEqual(selection2.getBufferRange(), [
            [3, 16],
            [3, 20],
          ]),
        );

        editor.selectDown();
        assert.ok(
          isEqual(selection1.getBufferRange(), [
            [0, 9],
            [1, 12],
          ]),
        );
        assert.ok(
          isEqual(selection2.getBufferRange(), [
            [3, 16],
            [4, 20],
          ]),
        );

        editor.selectUp();
        assert.ok(
          isEqual(selection1.getBufferRange(), [
            [0, 9],
            [0, 12],
          ]),
        );
        assert.ok(
          isEqual(selection2.getBufferRange(), [
            [3, 16],
            [3, 20],
          ]),
        );
      });

      it("merges selections when they intersect when moving down", () => {
        editor.setSelectedBufferRanges([
          [
            [0, 9],
            [0, 13],
          ],
          [
            [1, 10],
            [1, 20],
          ],
          [
            [2, 15],
            [3, 25],
          ],
        ]);
        const [selection1] = editor.getSelections();

        editor.selectDown();
        assert.ok(isEqual(editor.getSelections(), [selection1]));
        assert.ok(
          isEqual(selection1.getScreenRange(), [
            [0, 9],
            [4, 25],
          ]),
        );
        assert.ok(!selection1.isReversed());
      });

      it("merges selections when they intersect when moving up", () => {
        editor.setSelectedBufferRanges(
          [
            [
              [0, 9],
              [0, 13],
            ],
            [
              [1, 10],
              [1, 20],
            ],
          ],
          { reversed: true },
        );
        const [selection1] = editor.getSelections();

        editor.selectUp();
        assert.equal(editor.getSelections().length, 1);
        assert.ok(isEqual(editor.getSelections(), [selection1]));
        assert.ok(
          isEqual(selection1.getScreenRange(), [
            [0, 0],
            [1, 20],
          ]),
        );
        assert.ok(selection1.isReversed());
      });

      it("merges selections when they intersect when moving left", () => {
        editor.setSelectedBufferRanges(
          [
            [
              [0, 9],
              [0, 13],
            ],
            [
              [0, 13],
              [1, 20],
            ],
          ],
          { reversed: true },
        );
        const [selection1] = editor.getSelections();

        editor.selectLeft();
        assert.ok(isEqual(editor.getSelections(), [selection1]));
        assert.ok(
          isEqual(selection1.getScreenRange(), [
            [0, 8],
            [1, 20],
          ]),
        );
        assert.ok(selection1.isReversed());
      });

      it("merges selections when they intersect when moving right", () => {
        editor.setSelectedBufferRanges([
          [
            [0, 9],
            [0, 14],
          ],
          [
            [0, 14],
            [1, 20],
          ],
        ]);
        const [selection1] = editor.getSelections();

        editor.selectRight();
        assert.ok(isEqual(editor.getSelections(), [selection1]));
        assert.ok(
          isEqual(selection1.getScreenRange(), [
            [0, 9],
            [1, 21],
          ]),
        );
        assert.ok(!selection1.isReversed());
      });

      it("selects right without indexing the rest of the buffer", (t) => {
        editor.setCursorScreenPosition([0, 1]);
        const screenLineCount = t.mock.method(editor, "getScreenLineCount");

        editor.selectRight();

        assert.ok(
          isEqual(editor.getSelectedScreenRange(), [
            [0, 1],
            [0, 2],
          ]),
        );
        assert.equal(screenLineCount.mock.callCount(), 0);
      });

      it("emits one marker-layer update when every selection moves", (t) => {
        editor.setSelectedBufferRanges([
          [
            [0, 1],
            [0, 1],
          ],
          [
            [1, 1],
            [1, 1],
          ],
          [
            [2, 1],
            [2, 1],
          ],
        ]);
        const didUpdate = t.mock.fn();
        editor.selectionsMarkerLayer.onDidUpdate(didUpdate);

        editor.selectRight();

        assert.equal(didUpdate.mock.callCount(), 1);
      });

      describe("when counts are passed into the selection functions", () => {
        it("expands each selection to its cursor's new location", () => {
          editor.setSelectedBufferRanges([
            [
              [0, 9],
              [0, 13],
            ],
            [
              [3, 16],
              [3, 21],
            ],
          ]);
          const [selection1, selection2] = editor.getSelections();

          editor.selectRight(2);
          assert.ok(
            isEqual(selection1.getBufferRange(), [
              [0, 9],
              [0, 15],
            ]),
          );
          assert.ok(
            isEqual(selection2.getBufferRange(), [
              [3, 16],
              [3, 23],
            ]),
          );

          editor.selectLeft(3);
          assert.ok(
            isEqual(selection1.getBufferRange(), [
              [0, 9],
              [0, 12],
            ]),
          );
          assert.ok(
            isEqual(selection2.getBufferRange(), [
              [3, 16],
              [3, 20],
            ]),
          );

          editor.selectDown(3);
          assert.ok(
            isEqual(selection1.getBufferRange(), [
              [0, 9],
              [3, 12],
            ]),
          );
          assert.ok(
            isEqual(selection2.getBufferRange(), [
              [3, 16],
              [6, 20],
            ]),
          );

          editor.selectUp(2);
          assert.ok(
            isEqual(selection1.getBufferRange(), [
              [0, 9],
              [1, 12],
            ]),
          );
          assert.ok(
            isEqual(selection2.getBufferRange(), [
              [3, 16],
              [4, 20],
            ]),
          );
        });
      });
    });

    describe(".selectToBufferPosition(bufferPosition)", () => {
      it("expands the last selection to the given position", () => {
        editor.setSelectedBufferRange([
          [3, 0],
          [4, 5],
        ]);
        editor.addCursorAtBufferPosition([5, 6]);
        editor.selectToBufferPosition([6, 2]);

        const selections = editor.getSelections();
        assert.equal(selections.length, 2);
        const [selection1, selection2] = selections;
        assert.ok(
          isEqual(selection1.getBufferRange(), [
            [3, 0],
            [4, 5],
          ]),
        );
        assert.ok(
          isEqual(selection2.getBufferRange(), [
            [5, 6],
            [6, 2],
          ]),
        );
      });
    });

    describe(".selectToScreenPosition(screenPosition)", () => {
      it("expands the last selection to the given position", () => {
        editor.setSelectedBufferRange([
          [3, 0],
          [4, 5],
        ]);
        editor.addCursorAtScreenPosition([5, 6]);
        editor.selectToScreenPosition([6, 2]);

        const selections = editor.getSelections();
        assert.equal(selections.length, 2);
        const [selection1, selection2] = selections;
        assert.ok(
          isEqual(selection1.getScreenRange(), [
            [3, 0],
            [4, 5],
          ]),
        );
        assert.ok(
          isEqual(selection2.getScreenRange(), [
            [5, 6],
            [6, 2],
          ]),
        );
      });

      describe("when selecting with an initial screen range", () => {
        it("switches the direction of the selection when selecting to positions before/after the start of the initial range", () => {
          editor.setCursorScreenPosition([5, 10]);
          editor.selectWordsContainingCursors();
          editor.selectToScreenPosition([3, 0]);
          assert.equal(editor.getLastSelection().isReversed(), true);
          editor.selectToScreenPosition([9, 0]);
          assert.equal(editor.getLastSelection().isReversed(), false);
        });
      });
    });

    describe(".selectToBeginningOfNextParagraph()", () => {
      it("selects from the cursor to first line of the next paragraph", () => {
        editor.setSelectedBufferRange([
          [3, 0],
          [4, 5],
        ]);
        editor.addCursorAtScreenPosition([5, 6]);
        editor.selectToScreenPosition([6, 2]);

        editor.selectToBeginningOfNextParagraph();

        const selections = editor.getSelections();
        assert.equal(selections.length, 1);
        assert.ok(
          isEqual(selections[0].getScreenRange(), [
            [3, 0],
            [10, 0],
          ]),
        );
      });
    });

    describe(".selectToBeginningOfPreviousParagraph()", () => {
      it("selects from the cursor to the first line of the previous paragraph", () => {
        editor.setSelectedBufferRange([
          [3, 0],
          [4, 5],
        ]);
        editor.addCursorAtScreenPosition([5, 6]);
        editor.selectToScreenPosition([6, 2]);

        editor.selectToBeginningOfPreviousParagraph();

        const selections = editor.getSelections();
        assert.equal(selections.length, 1);
        assert.ok(
          isEqual(selections[0].getScreenRange(), [
            [0, 0],
            [5, 6],
          ]),
        );
      });

      it("merges selections if they intersect, maintaining the directionality of the last selection", () => {
        editor.setCursorScreenPosition([4, 10]);
        editor.selectToScreenPosition([5, 27]);
        editor.addCursorAtScreenPosition([3, 10]);
        editor.selectToScreenPosition([6, 27]);

        let selections = editor.getSelections();
        assert.equal(selections.length, 1);
        let [selection1] = selections;
        assert.ok(
          isEqual(selection1.getScreenRange(), [
            [3, 10],
            [6, 27],
          ]),
        );
        assert.ok(!selection1.isReversed());

        editor.addCursorAtScreenPosition([7, 4]);
        editor.selectToScreenPosition([4, 11]);

        selections = editor.getSelections();
        assert.equal(selections.length, 1);
        [selection1] = selections;
        assert.ok(
          isEqual(selection1.getScreenRange(), [
            [3, 10],
            [7, 4],
          ]),
        );
        assert.ok(selection1.isReversed());
      });
    });

    describe(".selectToTop()", () => {
      it("selects text from cursor position to the top of the buffer", () => {
        editor.setCursorScreenPosition([11, 2]);
        editor.addCursorAtScreenPosition([10, 0]);
        editor.selectToTop();
        assert.equal(editor.getCursors().length, 1);
        assert.ok(isEqual(editor.getCursorBufferPosition(), [0, 0]));
        assert.ok(
          isEqual(editor.getLastSelection().getBufferRange(), [
            [0, 0],
            [11, 2],
          ]),
        );
        assert.ok(editor.getLastSelection().isReversed());
      });
    });

    describe(".selectToBottom()", () => {
      it("selects text from cursor position to the bottom of the buffer", () => {
        editor.setCursorScreenPosition([10, 0]);
        editor.addCursorAtScreenPosition([9, 3]);
        editor.selectToBottom();
        assert.equal(editor.getCursors().length, 1);
        assert.ok(isEqual(editor.getCursorBufferPosition(), [12, 2]));
        assert.ok(
          isEqual(editor.getLastSelection().getBufferRange(), [
            [9, 3],
            [12, 2],
          ]),
        );
        assert.ok(!editor.getLastSelection().isReversed());
      });
    });

    describe(".selectAll()", () => {
      it("selects the entire buffer", () => {
        editor.selectAll();
        assert.ok(isEqual(editor.getLastSelection().getBufferRange(), buffer.getRange()));
      });
    });

    describe(".selectToBeginningOfLine()", () => {
      it("selects text from cursor position to beginning of line", () => {
        editor.setCursorScreenPosition([12, 2]);
        editor.addCursorAtScreenPosition([11, 3]);

        editor.selectToBeginningOfLine();

        assert.equal(editor.getCursors().length, 2);
        const [cursor1, cursor2] = editor.getCursors();
        assert.ok(isEqual(cursor1.getBufferPosition(), [12, 0]));
        assert.ok(isEqual(cursor2.getBufferPosition(), [11, 0]));

        assert.equal(editor.getSelections().length, 2);
        const [selection1, selection2] = editor.getSelections();
        assert.ok(
          isEqual(selection1.getBufferRange(), [
            [12, 0],
            [12, 2],
          ]),
        );
        assert.ok(selection1.isReversed());
        assert.ok(
          isEqual(selection2.getBufferRange(), [
            [11, 0],
            [11, 3],
          ]),
        );
        assert.ok(selection2.isReversed());
      });
    });

    describe(".selectToEndOfLine()", () => {
      it("selects text from cursor position to end of line", () => {
        editor.setCursorScreenPosition([12, 0]);
        editor.addCursorAtScreenPosition([11, 3]);

        editor.selectToEndOfLine();

        assert.equal(editor.getCursors().length, 2);
        const [cursor1, cursor2] = editor.getCursors();
        assert.ok(isEqual(cursor1.getBufferPosition(), [12, 2]));
        assert.ok(isEqual(cursor2.getBufferPosition(), [11, 44]));

        assert.equal(editor.getSelections().length, 2);
        const [selection1, selection2] = editor.getSelections();
        assert.ok(
          isEqual(selection1.getBufferRange(), [
            [12, 0],
            [12, 2],
          ]),
        );
        assert.ok(!selection1.isReversed());
        assert.ok(
          isEqual(selection2.getBufferRange(), [
            [11, 3],
            [11, 44],
          ]),
        );
        assert.ok(!selection2.isReversed());
      });
    });

    describe(".selectLinesContainingCursors()", () => {
      it("selects to the entire line (including newlines) at given row", () => {
        editor.setCursorScreenPosition([1, 2]);
        editor.selectLinesContainingCursors();
        assert.ok(
          isEqual(editor.getSelectedBufferRange(), [
            [1, 0],
            [2, 0],
          ]),
        );
        assert.equal(editor.getSelectedText(), "  var sort = function(items) {\n");

        editor.setCursorScreenPosition([12, 2]);
        editor.selectLinesContainingCursors();
        assert.ok(
          isEqual(editor.getSelectedBufferRange(), [
            [12, 0],
            [12, 2],
          ]),
        );

        editor.setCursorBufferPosition([0, 2]);
        editor.selectLinesContainingCursors();
        editor.selectLinesContainingCursors();
        assert.ok(
          isEqual(editor.getSelectedBufferRange(), [
            [0, 0],
            [2, 0],
          ]),
        );
      });

      describe("when the selection spans multiple row", () => {
        it("selects from the beginning of the first line to the last line", () => {
          selection = editor.getLastSelection();
          selection.setBufferRange([
            [1, 10],
            [3, 20],
          ]);
          editor.selectLinesContainingCursors();
          assert.ok(
            isEqual(editor.getSelectedBufferRange(), [
              [1, 0],
              [4, 0],
            ]),
          );
        });
      });
    });

    describe(".selectToBeginningOfWord()", () => {
      it("selects text from cursor position to beginning of word", () => {
        editor.setCursorScreenPosition([0, 13]);
        editor.addCursorAtScreenPosition([3, 49]);

        editor.selectToBeginningOfWord();

        assert.equal(editor.getCursors().length, 2);
        const [cursor1, cursor2] = editor.getCursors();
        assert.ok(isEqual(cursor1.getBufferPosition(), [0, 4]));
        assert.ok(isEqual(cursor2.getBufferPosition(), [3, 47]));

        assert.equal(editor.getSelections().length, 2);
        const [selection1, selection2] = editor.getSelections();
        assert.ok(
          isEqual(selection1.getBufferRange(), [
            [0, 4],
            [0, 13],
          ]),
        );
        assert.ok(selection1.isReversed());
        assert.ok(
          isEqual(selection2.getBufferRange(), [
            [3, 47],
            [3, 49],
          ]),
        );
        assert.ok(selection2.isReversed());
      });
    });

    describe(".selectToEndOfWord()", () => {
      it("selects text from cursor position to end of word", () => {
        editor.setCursorScreenPosition([0, 4]);
        editor.addCursorAtScreenPosition([3, 48]);

        editor.selectToEndOfWord();

        assert.equal(editor.getCursors().length, 2);
        const [cursor1, cursor2] = editor.getCursors();
        assert.ok(isEqual(cursor1.getBufferPosition(), [0, 13]));
        assert.ok(isEqual(cursor2.getBufferPosition(), [3, 50]));

        assert.equal(editor.getSelections().length, 2);
        const [selection1, selection2] = editor.getSelections();
        assert.ok(
          isEqual(selection1.getBufferRange(), [
            [0, 4],
            [0, 13],
          ]),
        );
        assert.ok(!selection1.isReversed());
        assert.ok(
          isEqual(selection2.getBufferRange(), [
            [3, 48],
            [3, 50],
          ]),
        );
        assert.ok(!selection2.isReversed());
      });
    });

    describe(".selectToBeginningOfNextWord()", () => {
      it("selects text from cursor position to beginning of next word", () => {
        editor.setCursorScreenPosition([0, 4]);
        editor.addCursorAtScreenPosition([3, 48]);

        editor.selectToBeginningOfNextWord();

        assert.equal(editor.getCursors().length, 2);
        const [cursor1, cursor2] = editor.getCursors();
        assert.ok(isEqual(cursor1.getBufferPosition(), [0, 14]));
        assert.ok(isEqual(cursor2.getBufferPosition(), [3, 51]));

        assert.equal(editor.getSelections().length, 2);
        const [selection1, selection2] = editor.getSelections();
        assert.ok(
          isEqual(selection1.getBufferRange(), [
            [0, 4],
            [0, 14],
          ]),
        );
        assert.ok(!selection1.isReversed());
        assert.ok(
          isEqual(selection2.getBufferRange(), [
            [3, 48],
            [3, 51],
          ]),
        );
        assert.ok(!selection2.isReversed());
      });
    });

    describe(".selectToPreviousWordBoundary()", () => {
      it("select to the previous word boundary", () => {
        editor.setCursorBufferPosition([0, 8]);
        editor.addCursorAtBufferPosition([2, 0]);
        editor.addCursorAtBufferPosition([3, 4]);
        editor.addCursorAtBufferPosition([3, 14]);

        editor.selectToPreviousWordBoundary();

        assert.equal(editor.getSelections().length, 4);
        const [selection1, selection2, selection3, selection4] = editor.getSelections();
        assert.ok(
          isEqual(selection1.getBufferRange(), [
            [0, 8],
            [0, 4],
          ]),
        );
        assert.ok(selection1.isReversed());
        assert.ok(
          isEqual(selection2.getBufferRange(), [
            [2, 0],
            [1, 30],
          ]),
        );
        assert.ok(selection2.isReversed());
        assert.ok(
          isEqual(selection3.getBufferRange(), [
            [3, 4],
            [3, 0],
          ]),
        );
        assert.ok(selection3.isReversed());
        assert.ok(
          isEqual(selection4.getBufferRange(), [
            [3, 14],
            [3, 13],
          ]),
        );
        assert.ok(selection4.isReversed());
      });
    });

    describe(".selectToNextWordBoundary()", () => {
      it("select to the next word boundary", () => {
        editor.setCursorBufferPosition([0, 8]);
        editor.addCursorAtBufferPosition([2, 40]);
        editor.addCursorAtBufferPosition([4, 0]);
        editor.addCursorAtBufferPosition([3, 30]);

        editor.selectToNextWordBoundary();

        assert.equal(editor.getSelections().length, 4);
        const [selection1, selection2, selection3, selection4] = editor.getSelections();
        assert.ok(
          isEqual(selection1.getBufferRange(), [
            [0, 8],
            [0, 13],
          ]),
        );
        assert.ok(!selection1.isReversed());
        assert.ok(
          isEqual(selection2.getBufferRange(), [
            [2, 40],
            [3, 0],
          ]),
        );
        assert.ok(!selection2.isReversed());
        assert.ok(
          isEqual(selection3.getBufferRange(), [
            [4, 0],
            [4, 4],
          ]),
        );
        assert.ok(!selection3.isReversed());
        assert.ok(
          isEqual(selection4.getBufferRange(), [
            [3, 30],
            [3, 31],
          ]),
        );
        assert.ok(!selection4.isReversed());
      });
    });

    describe(".selectToPreviousSubwordBoundary", () => {
      it("selects subwords", () => {
        editor.setText("");
        editor.insertText("_word\n");
        editor.insertText(" getPreviousWord\n");
        editor.insertText("e, => \n");
        editor.insertText(" 88 \n");
        editor.setCursorBufferPosition([0, 5]);
        editor.addCursorAtBufferPosition([1, 7]);
        editor.addCursorAtBufferPosition([2, 5]);
        editor.addCursorAtBufferPosition([3, 3]);
        const [selection1, selection2, selection3, selection4] = editor.getSelections();

        editor.selectToPreviousSubwordBoundary();
        assert.ok(
          isEqual(selection1.getBufferRange(), [
            [0, 1],
            [0, 5],
          ]),
        );
        assert.ok(selection1.isReversed());
        assert.ok(
          isEqual(selection2.getBufferRange(), [
            [1, 4],
            [1, 7],
          ]),
        );
        assert.ok(selection2.isReversed());
        assert.ok(
          isEqual(selection3.getBufferRange(), [
            [2, 3],
            [2, 5],
          ]),
        );
        assert.ok(selection3.isReversed());
        assert.ok(
          isEqual(selection4.getBufferRange(), [
            [3, 1],
            [3, 3],
          ]),
        );
        assert.ok(selection4.isReversed());
      });
    });

    describe(".selectToNextSubwordBoundary", () => {
      it("selects subwords", () => {
        editor.setText("");
        editor.insertText("word_\n");
        editor.insertText("getPreviousWord\n");
        editor.insertText("e, => \n");
        editor.insertText(" 88 \n");
        editor.setCursorBufferPosition([0, 1]);
        editor.addCursorAtBufferPosition([1, 7]);
        editor.addCursorAtBufferPosition([2, 2]);
        editor.addCursorAtBufferPosition([3, 1]);
        const [selection1, selection2, selection3, selection4] = editor.getSelections();

        editor.selectToNextSubwordBoundary();
        assert.ok(
          isEqual(selection1.getBufferRange(), [
            [0, 1],
            [0, 4],
          ]),
        );
        assert.ok(!selection1.isReversed());
        assert.ok(
          isEqual(selection2.getBufferRange(), [
            [1, 7],
            [1, 11],
          ]),
        );
        assert.ok(!selection2.isReversed());
        assert.ok(
          isEqual(selection3.getBufferRange(), [
            [2, 2],
            [2, 5],
          ]),
        );
        assert.ok(!selection3.isReversed());
        assert.ok(
          isEqual(selection4.getBufferRange(), [
            [3, 1],
            [3, 3],
          ]),
        );
        assert.ok(!selection4.isReversed());
      });
    });

    describe(".deleteToBeginningOfSubword", () => {
      it("deletes subwords", () => {
        editor.setText("");
        editor.insertText("_word\n");
        editor.insertText(" getPreviousWord\n");
        editor.insertText("e, => \n");
        editor.insertText(" 88 \n");
        editor.setCursorBufferPosition([0, 5]);
        editor.addCursorAtBufferPosition([1, 7]);
        editor.addCursorAtBufferPosition([2, 5]);
        editor.addCursorAtBufferPosition([3, 3]);
        const [cursor1, cursor2, cursor3, cursor4] = editor.getCursors();

        editor.deleteToBeginningOfSubword();
        assert.equal(buffer.lineForRow(0), "_");
        assert.equal(buffer.lineForRow(1), " getviousWord");
        assert.equal(buffer.lineForRow(2), "e,  ");
        assert.equal(buffer.lineForRow(3), "  ");
        assert.ok(isEqual(cursor1.getBufferPosition(), [0, 1]));
        assert.ok(isEqual(cursor2.getBufferPosition(), [1, 4]));
        assert.ok(isEqual(cursor3.getBufferPosition(), [2, 3]));
        assert.ok(isEqual(cursor4.getBufferPosition(), [3, 1]));

        editor.deleteToBeginningOfSubword();
        assert.equal(buffer.lineForRow(0), "");
        assert.equal(buffer.lineForRow(1), " viousWord");
        assert.equal(buffer.lineForRow(2), "e ");
        assert.equal(buffer.lineForRow(3), " ");
        assert.ok(isEqual(cursor1.getBufferPosition(), [0, 0]));
        assert.ok(isEqual(cursor2.getBufferPosition(), [1, 1]));
        assert.ok(isEqual(cursor3.getBufferPosition(), [2, 1]));
        assert.ok(isEqual(cursor4.getBufferPosition(), [3, 0]));

        editor.deleteToBeginningOfSubword();
        assert.equal(buffer.lineForRow(0), "");
        assert.equal(buffer.lineForRow(1), "viousWord");
        assert.equal(buffer.lineForRow(2), "  ");
        assert.equal(buffer.lineForRow(3), "");
        assert.ok(isEqual(cursor1.getBufferPosition(), [0, 0]));
        assert.ok(isEqual(cursor2.getBufferPosition(), [1, 0]));
        assert.ok(isEqual(cursor3.getBufferPosition(), [2, 0]));
        assert.ok(isEqual(cursor4.getBufferPosition(), [2, 1]));
      });
    });

    describe(".deleteToEndOfSubword", () => {
      it("deletes subwords", () => {
        editor.setText("");
        editor.insertText("word_\n");
        editor.insertText("getPreviousWord \n");
        editor.insertText("e, => \n");
        editor.insertText(" 88 \n");
        editor.setCursorBufferPosition([0, 0]);
        editor.addCursorAtBufferPosition([1, 0]);
        editor.addCursorAtBufferPosition([2, 2]);
        editor.addCursorAtBufferPosition([3, 0]);
        const [cursor1, cursor2, cursor3, cursor4] = editor.getCursors();

        editor.deleteToEndOfSubword();
        assert.equal(buffer.lineForRow(0), "_");
        assert.equal(buffer.lineForRow(1), "PreviousWord ");
        assert.equal(buffer.lineForRow(2), "e, ");
        assert.equal(buffer.lineForRow(3), "88 ");
        assert.ok(isEqual(cursor1.getBufferPosition(), [0, 0]));
        assert.ok(isEqual(cursor2.getBufferPosition(), [1, 0]));
        assert.ok(isEqual(cursor3.getBufferPosition(), [2, 2]));
        assert.ok(isEqual(cursor4.getBufferPosition(), [3, 0]));

        editor.deleteToEndOfSubword();
        assert.equal(buffer.lineForRow(0), "");
        assert.equal(buffer.lineForRow(1), "Word ");
        assert.equal(buffer.lineForRow(2), "e,");
        assert.equal(buffer.lineForRow(3), " ");
        assert.ok(isEqual(cursor1.getBufferPosition(), [0, 0]));
        assert.ok(isEqual(cursor2.getBufferPosition(), [1, 0]));
        assert.ok(isEqual(cursor3.getBufferPosition(), [2, 2]));
        assert.ok(isEqual(cursor4.getBufferPosition(), [3, 0]));
      });
    });

    describe(".selectWordsContainingCursors()", () => {
      describe("when the cursor is inside a word", () => {
        it("selects the entire word", () => {
          editor.setCursorScreenPosition([0, 8]);
          editor.selectWordsContainingCursors();
          assert.equal(editor.getSelectedText(), "quicksort");
        });
      });

      describe("when the cursor is between two words", () => {
        it("selects the word the cursor is on", () => {
          editor.setCursorBufferPosition([0, 4]);
          editor.selectWordsContainingCursors();
          assert.equal(editor.getSelectedText(), "quicksort");

          editor.setCursorBufferPosition([0, 3]);
          editor.selectWordsContainingCursors();
          assert.equal(editor.getSelectedText(), "var");

          editor.setCursorBufferPosition([1, 22]);
          editor.selectWordsContainingCursors();
          assert.equal(editor.getSelectedText(), "items");
        });
      });

      describe("when the cursor is inside a region of whitespace", () => {
        it("selects the whitespace region", () => {
          editor.setCursorScreenPosition([5, 2]);
          editor.selectWordsContainingCursors();
          assert.ok(
            isEqual(editor.getSelectedBufferRange(), [
              [5, 0],
              [5, 6],
            ]),
          );

          editor.setCursorScreenPosition([5, 0]);
          editor.selectWordsContainingCursors();
          assert.ok(
            isEqual(editor.getSelectedBufferRange(), [
              [5, 0],
              [5, 6],
            ]),
          );
        });
      });

      describe("when the cursor is at the end of the text", () => {
        it("select the previous word", () => {
          editor.buffer.append("word");
          editor.moveToBottom();
          editor.selectWordsContainingCursors();
          assert.ok(
            isEqual(editor.getSelectedBufferRange(), [
              [12, 2],
              [12, 6],
            ]),
          );
        });
      });

      it("selects words based on the non-word characters configured at the cursor's current scope", (t) => {
        editor.setText("one-one; 'two-two'; three-three");

        editor.setCursorBufferPosition([0, 1]);
        editor.addCursorAtBufferPosition([0, 12]);

        const scopeDescriptors = editor.getCursors().map((c) => c.getScopeDescriptor());
        assert.ok(isEqual(scopeDescriptors[0].getScopesArray(), ["source.js"]));
        assert.ok(
          isEqual(scopeDescriptors[1].getScopesArray(), ["source.js", "string.quoted.single.js"]),
        );

        t.mock.method(
          editor.getBuffer().getLanguageMode(),
          "getNonWordCharacters",
          function (position) {
            const result = "/()\"':,.;<>~!@#$%^&*|+=[]{}`?";
            const scopes = this.scopeDescriptorForPosition(position).getScopesArray();
            if (scopes.some((scope) => scope.startsWith("string"))) {
              return result;
            } else {
              return result + "-";
            }
          },
        );

        editor.selectWordsContainingCursors();

        assert.equal(editor.getSelections()[0].getText(), "one");
        assert.equal(editor.getSelections()[1].getText(), "two-two");
      });
    });

    describe(".selectSubwordsContainingCursors()", () => {
      it("selects the subword under the cursor in a camelCase identifier", () => {
        editor.setText("getPreviousWord\n");
        editor.setCursorBufferPosition([0, 1]);
        editor.selectSubwordsContainingCursors();
        assert.equal(editor.getSelectedText(), "get");

        editor.setCursorBufferPosition([0, 5]);
        editor.selectSubwordsContainingCursors();
        assert.equal(editor.getSelectedText(), "Previous");

        editor.setCursorBufferPosition([0, 12]);
        editor.selectSubwordsContainingCursors();
        assert.equal(editor.getSelectedText(), "Word");
      });

      it("selects the subword under the cursor in a snake_case identifier", () => {
        editor.setText("get_previous_word\n");
        editor.setCursorBufferPosition([0, 1]);
        editor.selectSubwordsContainingCursors();
        assert.equal(editor.getSelectedText(), "get");

        editor.setCursorBufferPosition([0, 6]);
        editor.selectSubwordsContainingCursors();
        assert.equal(editor.getSelectedText(), "_previous");

        editor.setCursorBufferPosition([0, 14]);
        editor.selectSubwordsContainingCursors();
        assert.equal(editor.getSelectedText(), "_word");
      });

      it("selects the digit sequence under the cursor", () => {
        editor.setText("version123end\n");
        editor.setCursorBufferPosition([0, 8]);
        editor.selectSubwordsContainingCursors();
        assert.equal(editor.getSelectedText(), "123");
      });

      it("handles multiple cursors across different subwords", () => {
        editor.setText("getPreviousWord\n");
        editor.setCursorBufferPosition([0, 1]);
        editor.addCursorAtBufferPosition([0, 5]);
        editor.addCursorAtBufferPosition([0, 12]);
        editor.selectSubwordsContainingCursors();
        const texts = editor.getSelections().map((s) => s.getText());
        assert.ok(isEqual(texts, ["get", "Previous", "Word"]));
      });
    });

    describe(".selectToFirstCharacterOfLine()", () => {
      it("moves to the first character of the current line or the beginning of the line if it's already on the first character", () => {
        editor.setCursorScreenPosition([0, 5]);
        editor.addCursorAtScreenPosition([1, 7]);

        editor.selectToFirstCharacterOfLine();

        const [cursor1, cursor2] = editor.getCursors();
        assert.ok(isEqual(cursor1.getBufferPosition(), [0, 0]));
        assert.ok(isEqual(cursor2.getBufferPosition(), [1, 2]));

        assert.equal(editor.getSelections().length, 2);
        let [selection1, selection2] = editor.getSelections();
        assert.ok(
          isEqual(selection1.getBufferRange(), [
            [0, 0],
            [0, 5],
          ]),
        );
        assert.ok(selection1.isReversed());
        assert.ok(
          isEqual(selection2.getBufferRange(), [
            [1, 2],
            [1, 7],
          ]),
        );
        assert.ok(selection2.isReversed());

        editor.selectToFirstCharacterOfLine();
        [selection1, selection2] = editor.getSelections();
        assert.ok(
          isEqual(selection1.getBufferRange(), [
            [0, 0],
            [0, 5],
          ]),
        );
        assert.ok(selection1.isReversed());
        assert.ok(
          isEqual(selection2.getBufferRange(), [
            [1, 0],
            [1, 7],
          ]),
        );
        assert.ok(selection2.isReversed());
      });
    });

    describe(".setSelectedBufferRanges(ranges)", () => {
      it("accounts for every selection it discards", () => {
        editor.setSelectedBufferRanges([
          [
            [2, 2],
            [2, 4],
          ],
          [
            [3, 2],
            [3, 4],
          ],
          [
            [4, 2],
            [4, 4],
          ],
          [
            [5, 2],
            [5, 4],
          ],
        ]);
        const discarded = editor.getSelections().slice(1);
        const { removedSelections, removedCursors } = recordBulkRemovals();

        editor.setSelectedBufferRanges([
          [
            [1, 1],
            [1, 3],
          ],
        ]);

        assert.deepEqual(removedSelections, discarded);
        assert.deepEqual(
          removedCursors,
          discarded.map((each) => each.cursor),
        );
      });

      it("clears existing selections and creates selections for each of the given ranges", () => {
        editor.setSelectedBufferRanges([
          [
            [2, 2],
            [3, 3],
          ],
          [
            [4, 4],
            [5, 5],
          ],
        ]);
        assert.ok(
          isEqual(editor.getSelectedBufferRanges(), [
            [
              [2, 2],
              [3, 3],
            ],
            [
              [4, 4],
              [5, 5],
            ],
          ]),
        );

        editor.setSelectedBufferRanges([
          [
            [5, 5],
            [6, 6],
          ],
        ]);
        assert.ok(
          isEqual(editor.getSelectedBufferRanges(), [
            [
              [5, 5],
              [6, 6],
            ],
          ]),
        );
      });

      it("merges intersecting selections", () => {
        editor.setSelectedBufferRanges([
          [
            [2, 2],
            [3, 3],
          ],
          [
            [3, 0],
            [5, 5],
          ],
        ]);
        assert.ok(
          isEqual(editor.getSelectedBufferRanges(), [
            [
              [2, 2],
              [5, 5],
            ],
          ]),
        );
      });

      it("does not merge non-empty adjacent selections", () => {
        editor.setSelectedBufferRanges([
          [
            [2, 2],
            [3, 3],
          ],
          [
            [3, 3],
            [5, 5],
          ],
        ]);
        assert.ok(
          isEqual(editor.getSelectedBufferRanges(), [
            [
              [2, 2],
              [3, 3],
            ],
            [
              [3, 3],
              [5, 5],
            ],
          ]),
        );
      });

      it("recycles existing selection instances", () => {
        selection = editor.getLastSelection();
        editor.setSelectedBufferRanges([
          [
            [2, 2],
            [3, 3],
          ],
          [
            [4, 4],
            [5, 5],
          ],
        ]);

        const [selection1] = editor.getSelections();
        assert.equal(selection1, selection);
        assert.ok(
          isEqual(selection1.getBufferRange(), [
            [2, 2],
            [3, 3],
          ]),
        );
      });

      describe("when the 'preserveFolds' option is false (the default)", () => {
        it("removes folds that contain one or both of the selection's end points", () => {
          editor.setSelectedBufferRange([
            [0, 0],
            [0, 0],
          ]);
          editor.foldBufferRowRange(1, 4);
          editor.foldBufferRowRange(2, 3);
          editor.foldBufferRowRange(6, 8);
          editor.foldBufferRowRange(10, 11);

          editor.setSelectedBufferRanges([
            [
              [2, 2],
              [3, 3],
            ],
            [
              [6, 6],
              [7, 7],
            ],
          ]);
          assert.ok(!editor.isFoldedAtScreenRow(1));
          assert.ok(!editor.isFoldedAtScreenRow(2));
          assert.ok(!editor.isFoldedAtScreenRow(6));
          assert.ok(editor.isFoldedAtScreenRow(10));

          editor.setSelectedBufferRange([
            [10, 0],
            [12, 0],
          ]);
          assert.ok(editor.isFoldedAtScreenRow(10));
        });
      });

      describe("when the 'preserveFolds' option is true", () => {
        it("does not remove folds that contain the selections", () => {
          editor.setSelectedBufferRange([
            [0, 0],
            [0, 0],
          ]);
          editor.foldBufferRowRange(1, 4);
          editor.foldBufferRowRange(6, 8);
          editor.setSelectedBufferRanges(
            [
              [
                [2, 2],
                [3, 3],
              ],
              [
                [6, 0],
                [6, 1],
              ],
            ],
            {
              preserveFolds: true,
            },
          );
          assert.ok(editor.isFoldedAtBufferRow(1));
          assert.ok(editor.isFoldedAtBufferRow(6));
        });
      });
    });

    describe(".setSelectedScreenRanges(ranges)", () => {
      it("accounts for every selection it discards", () => {
        editor.setSelectedScreenRanges([
          [
            [2, 2],
            [2, 4],
          ],
          [
            [3, 2],
            [3, 4],
          ],
          [
            [4, 2],
            [4, 4],
          ],
        ]);
        const discarded = editor.getSelections().slice(1);
        const { removedSelections, removedCursors } = recordBulkRemovals();

        editor.setSelectedScreenRanges([
          [
            [1, 1],
            [1, 3],
          ],
        ]);

        assert.deepEqual(removedSelections, discarded);
        assert.deepEqual(
          removedCursors,
          discarded.map((each) => each.cursor),
        );
      });

      beforeEach(() => {
        return editor.foldBufferRow(4);
      });

      it("clears existing selections and creates selections for each of the given ranges", () => {
        editor.setSelectedScreenRanges([
          [
            [3, 4],
            [3, 7],
          ],
          [
            [5, 4],
            [5, 7],
          ],
        ]);
        assert.ok(
          isEqual(editor.getSelectedBufferRanges(), [
            [
              [3, 4],
              [3, 7],
            ],
            [
              [8, 4],
              [8, 7],
            ],
          ]),
        );

        editor.setSelectedScreenRanges([
          [
            [6, 2],
            [6, 4],
          ],
        ]);
        assert.ok(
          isEqual(editor.getSelectedScreenRanges(), [
            [
              [6, 2],
              [6, 4],
            ],
          ]),
        );
      });

      it("merges intersecting selections and unfolds the fold which contain them", () => {
        editor.foldBufferRow(0);

        // Use buffer ranges because only the first line is on screen
        editor.setSelectedBufferRanges([
          [
            [2, 2],
            [3, 3],
          ],
          [
            [3, 0],
            [5, 5],
          ],
        ]);
        assert.ok(
          isEqual(editor.getSelectedBufferRanges(), [
            [
              [2, 2],
              [5, 5],
            ],
          ]),
        );
      });

      it("recycles existing selection instances", () => {
        selection = editor.getLastSelection();
        editor.setSelectedScreenRanges([
          [
            [2, 2],
            [3, 4],
          ],
          [
            [4, 4],
            [5, 5],
          ],
        ]);

        const [selection1] = editor.getSelections();
        assert.equal(selection1, selection);
        assert.ok(
          isEqual(selection1.getScreenRange(), [
            [2, 2],
            [3, 4],
          ]),
        );
      });
    });

    describe(".selectMarker(marker)", () => {
      describe("if the marker is valid", () => {
        it("selects the marker's range and returns the selected range", () => {
          const marker = editor.markBufferRange([
            [0, 1],
            [3, 3],
          ]);
          assert.ok(
            isEqual(editor.selectMarker(marker), [
              [0, 1],
              [3, 3],
            ]),
          );
          assert.ok(
            isEqual(editor.getSelectedBufferRange(), [
              [0, 1],
              [3, 3],
            ]),
          );
        });
      });

      describe("if the marker is invalid", () => {
        it("does not change the selection and returns a falsy value", () => {
          const marker = editor.markBufferRange([
            [0, 1],
            [3, 3],
          ]);
          marker.destroy();
          assert.ok(!editor.selectMarker(marker));
          assert.ok(
            isEqual(editor.getSelectedBufferRange(), [
              [0, 0],
              [0, 0],
            ]),
          );
        });
      });
    });

    describe(".addSelectionForBufferRange(bufferRange)", () => {
      it("adds a selection for the specified buffer range", () => {
        editor.addSelectionForBufferRange([
          [3, 4],
          [5, 6],
        ]);
        assert.ok(
          isEqual(editor.getSelectedBufferRanges(), [
            [
              [0, 0],
              [0, 0],
            ],
            [
              [3, 4],
              [5, 6],
            ],
          ]),
        );
      });
    });

    describe(".addSelectionBelow()", () => {
      describe("when the selection is non-empty", () => {
        it("selects the same region of the line below current selections if possible", () => {
          editor.setSelectedBufferRange([
            [3, 16],
            [3, 21],
          ]);
          editor.addSelectionForBufferRange([
            [3, 25],
            [3, 34],
          ]);
          editor.addSelectionBelow();
          assert.ok(
            isEqual(editor.getSelectedBufferRanges(), [
              [
                [3, 16],
                [3, 21],
              ],
              [
                [3, 25],
                [3, 34],
              ],
              [
                [4, 16],
                [4, 21],
              ],
              [
                [4, 25],
                [4, 29],
              ],
            ]),
          );
        });

        it("skips lines that are too short to create a non-empty selection", () => {
          editor.setSelectedBufferRange([
            [3, 31],
            [3, 38],
          ]);
          editor.addSelectionBelow();
          assert.ok(
            isEqual(editor.getSelectedBufferRanges(), [
              [
                [3, 31],
                [3, 38],
              ],
              [
                [6, 31],
                [6, 38],
              ],
            ]),
          );
        });

        it("honors the original selection's range (goal range) when adding across shorter lines", () => {
          editor.setSelectedBufferRange([
            [3, 22],
            [3, 38],
          ]);
          editor.addSelectionBelow();
          editor.addSelectionBelow();
          editor.addSelectionBelow();
          assert.ok(
            isEqual(editor.getSelectedBufferRanges(), [
              [
                [3, 22],
                [3, 38],
              ],
              [
                [4, 22],
                [4, 29],
              ],
              [
                [5, 22],
                [5, 30],
              ],
              [
                [6, 22],
                [6, 38],
              ],
            ]),
          );
        });

        it("clears selection goal ranges when the selection changes", () => {
          editor.setSelectedBufferRange([
            [3, 22],
            [3, 38],
          ]);
          editor.addSelectionBelow();
          editor.selectLeft();
          editor.addSelectionBelow();
          assert.ok(
            isEqual(editor.getSelectedBufferRanges(), [
              [
                [3, 22],
                [3, 37],
              ],
              [
                [4, 22],
                [4, 29],
              ],
              [
                [5, 22],
                [5, 28],
              ],
            ]),
          );

          // goal range from previous add selection is honored next time
          editor.addSelectionBelow();
          assert.ok(
            isEqual(editor.getSelectedBufferRanges(), [
              [
                [3, 22],
                [3, 37],
              ],
              [
                [4, 22],
                [4, 29],
              ],
              [
                [5, 22],
                [5, 30],
              ], // select to end of line 5 because line 4's goal range was reset by line 3 previously
              [
                [6, 22],
                [6, 28],
              ],
            ]),
          );
        });

        it("can add selections to soft-wrapped line segments", () => {
          editor.setSoftWrapped(true);
          editor.setEditorWidthInChars(40);
          editor.setDefaultCharWidth(1);

          editor.setSelectedScreenRange([
            [3, 10],
            [3, 15],
          ]);
          editor.addSelectionBelow();
          assert.ok(
            isEqual(editor.getSelectedScreenRanges(), [
              [
                [3, 10],
                [3, 15],
              ],
              [
                [4, 10],
                [4, 15],
              ],
            ]),
          );
        });

        it("takes atomic tokens into account", async () => {
          editor = await lumine.workspace.open("sample-with-tabs-and-leading-comment.coffee", {
            autoIndent: false,
          });
          editor.setSelectedBufferRange([
            [2, 1],
            [2, 3],
          ]);
          editor.addSelectionBelow();
          assert.ok(
            isEqual(editor.getSelectedBufferRanges(), [
              [
                [2, 1],
                [2, 3],
              ],
              [
                [3, 1],
                [3, 2],
              ],
            ]),
          );
        });
      });

      describe("when the selection is empty", () => {
        describe("when lines are soft-wrapped", () => {
          beforeEach(() => {
            editor.setSoftWrapped(true);
            editor.setDefaultCharWidth(1);
            editor.setEditorWidthInChars(40);
          });

          it("skips soft-wrap indentation tokens", () => {
            editor.setCursorScreenPosition([3, 0]);
            editor.addSelectionBelow();

            assert.ok(
              isEqual(editor.getSelectedScreenRanges(), [
                [
                  [3, 0],
                  [3, 0],
                ],
                [
                  [4, 4],
                  [4, 4],
                ],
              ]),
            );
          });

          it("does not skip them if they're shorter than the current column", () => {
            editor.setCursorScreenPosition([3, 37]);
            editor.addSelectionBelow();

            assert.ok(
              isEqual(editor.getSelectedScreenRanges(), [
                [
                  [3, 37],
                  [3, 37],
                ],
                [
                  [4, 26],
                  [4, 26],
                ],
              ]),
            );
          });
        });

        it("does not skip lines that are shorter than the current column", () => {
          editor.setCursorBufferPosition([3, 36]);
          editor.addSelectionBelow();
          editor.addSelectionBelow();
          editor.addSelectionBelow();
          assert.ok(
            isEqual(editor.getSelectedBufferRanges(), [
              [
                [3, 36],
                [3, 36],
              ],
              [
                [4, 29],
                [4, 29],
              ],
              [
                [5, 30],
                [5, 30],
              ],
              [
                [6, 36],
                [6, 36],
              ],
            ]),
          );
        });

        it("skips empty lines when the column is non-zero", () => {
          editor.setCursorBufferPosition([9, 4]);
          editor.addSelectionBelow();
          assert.ok(
            isEqual(editor.getSelectedBufferRanges(), [
              [
                [9, 4],
                [9, 4],
              ],
              [
                [11, 4],
                [11, 4],
              ],
            ]),
          );
        });

        it("does not skip empty lines when the column is zero", () => {
          editor.setCursorBufferPosition([9, 0]);
          editor.addSelectionBelow();
          assert.ok(
            isEqual(editor.getSelectedBufferRanges(), [
              [
                [9, 0],
                [9, 0],
              ],
              [
                [10, 0],
                [10, 0],
              ],
            ]),
          );
        });
      });

      it("does not create a new selection if it would be fully contained within another selection", () => {
        editor.setText("abc\ndef\nghi\njkl\nmno");
        editor.setCursorBufferPosition([0, 1]);

        let addedSelectionCount = 0;
        editor.onDidAddSelection(() => {
          addedSelectionCount++;
        });

        editor.addSelectionBelow();
        editor.addSelectionBelow();
        editor.addSelectionBelow();
        assert.equal(addedSelectionCount, 3);
      });
    });

    describe(".addSelectionAbove()", () => {
      describe("when the selection is non-empty", () => {
        it("selects the same region of the line above current selections if possible", () => {
          editor.setSelectedBufferRange([
            [3, 16],
            [3, 21],
          ]);
          editor.addSelectionForBufferRange([
            [3, 37],
            [3, 44],
          ]);
          editor.addSelectionAbove();
          assert.ok(
            isEqual(editor.getSelectedBufferRanges(), [
              [
                [3, 16],
                [3, 21],
              ],
              [
                [3, 37],
                [3, 44],
              ],
              [
                [2, 16],
                [2, 21],
              ],
              [
                [2, 37],
                [2, 40],
              ],
            ]),
          );
        });

        it("skips lines that are too short to create a non-empty selection", () => {
          editor.setSelectedBufferRange([
            [6, 31],
            [6, 38],
          ]);
          editor.addSelectionAbove();
          assert.ok(
            isEqual(editor.getSelectedBufferRanges(), [
              [
                [6, 31],
                [6, 38],
              ],
              [
                [3, 31],
                [3, 38],
              ],
            ]),
          );
        });

        it("honors the original selection's range (goal range) when adding across shorter lines", () => {
          editor.setSelectedBufferRange([
            [6, 22],
            [6, 38],
          ]);
          editor.addSelectionAbove();
          editor.addSelectionAbove();
          editor.addSelectionAbove();
          assert.ok(
            isEqual(editor.getSelectedBufferRanges(), [
              [
                [6, 22],
                [6, 38],
              ],
              [
                [5, 22],
                [5, 30],
              ],
              [
                [4, 22],
                [4, 29],
              ],
              [
                [3, 22],
                [3, 38],
              ],
            ]),
          );
        });

        it("can add selections to soft-wrapped line segments", () => {
          editor.setSoftWrapped(true);
          editor.setDefaultCharWidth(1);
          editor.setEditorWidthInChars(40);

          editor.setSelectedScreenRange([
            [4, 10],
            [4, 15],
          ]);
          editor.addSelectionAbove();
          assert.ok(
            isEqual(editor.getSelectedScreenRanges(), [
              [
                [4, 10],
                [4, 15],
              ],
              [
                [3, 10],
                [3, 15],
              ],
            ]),
          );
        });

        it("takes atomic tokens into account", async () => {
          editor = await lumine.workspace.open("sample-with-tabs-and-leading-comment.coffee", {
            autoIndent: false,
          });
          editor.setSelectedBufferRange([
            [3, 1],
            [3, 2],
          ]);
          editor.addSelectionAbove();
          assert.ok(
            isEqual(editor.getSelectedBufferRanges(), [
              [
                [3, 1],
                [3, 2],
              ],
              [
                [2, 1],
                [2, 3],
              ],
            ]),
          );
        });
      });

      describe("when the selection is empty", () => {
        describe("when lines are soft-wrapped", () => {
          beforeEach(() => {
            editor.setSoftWrapped(true);
            editor.setDefaultCharWidth(1);
            editor.setEditorWidthInChars(40);
          });

          it("skips soft-wrap indentation tokens", () => {
            editor.setCursorScreenPosition([5, 0]);
            editor.addSelectionAbove();

            assert.ok(
              isEqual(editor.getSelectedScreenRanges(), [
                [
                  [5, 0],
                  [5, 0],
                ],
                [
                  [4, 4],
                  [4, 4],
                ],
              ]),
            );
          });

          it("does not skip them if they're shorter than the current column", () => {
            editor.setCursorScreenPosition([5, 29]);
            editor.addSelectionAbove();

            assert.ok(
              isEqual(editor.getSelectedScreenRanges(), [
                [
                  [5, 29],
                  [5, 29],
                ],
                [
                  [4, 26],
                  [4, 26],
                ],
              ]),
            );
          });
        });

        it("does not skip lines that are shorter than the current column", () => {
          editor.setCursorBufferPosition([6, 36]);
          editor.addSelectionAbove();
          editor.addSelectionAbove();
          editor.addSelectionAbove();
          assert.ok(
            isEqual(editor.getSelectedBufferRanges(), [
              [
                [6, 36],
                [6, 36],
              ],
              [
                [5, 30],
                [5, 30],
              ],
              [
                [4, 29],
                [4, 29],
              ],
              [
                [3, 36],
                [3, 36],
              ],
            ]),
          );
        });

        it("skips empty lines when the column is non-zero", () => {
          editor.setCursorBufferPosition([11, 4]);
          editor.addSelectionAbove();
          assert.ok(
            isEqual(editor.getSelectedBufferRanges(), [
              [
                [11, 4],
                [11, 4],
              ],
              [
                [9, 4],
                [9, 4],
              ],
            ]),
          );
        });

        it("does not skip empty lines when the column is zero", () => {
          editor.setCursorBufferPosition([10, 0]);
          editor.addSelectionAbove();
          assert.ok(
            isEqual(editor.getSelectedBufferRanges(), [
              [
                [10, 0],
                [10, 0],
              ],
              [
                [9, 0],
                [9, 0],
              ],
            ]),
          );
        });
      });

      it("does not create a new selection if it would be fully contained within another selection", () => {
        editor.setText("abc\ndef\nghi\njkl\nmno");
        editor.setCursorBufferPosition([4, 1]);

        let addedSelectionCount = 0;
        editor.onDidAddSelection(() => {
          addedSelectionCount++;
        });

        editor.addSelectionAbove();
        editor.addSelectionAbove();
        editor.addSelectionAbove();
        assert.equal(addedSelectionCount, 3);
      });
    });

    describe(".splitSelectionsIntoLines()", () => {
      it("splits all multi-line selections into one selection per line", () => {
        editor.setSelectedBufferRange([
          [0, 3],
          [2, 4],
        ]);
        editor.splitSelectionsIntoLines();
        assert.ok(
          isEqual(editor.getSelectedBufferRanges(), [
            [
              [0, 3],
              [0, 29],
            ],
            [
              [1, 0],
              [1, 30],
            ],
            [
              [2, 0],
              [2, 4],
            ],
          ]),
        );

        editor.setSelectedBufferRange([
          [0, 3],
          [1, 10],
        ]);
        editor.splitSelectionsIntoLines();
        assert.ok(
          isEqual(editor.getSelectedBufferRanges(), [
            [
              [0, 3],
              [0, 29],
            ],
            [
              [1, 0],
              [1, 10],
            ],
          ]),
        );

        editor.setSelectedBufferRange([
          [0, 0],
          [0, 3],
        ]);
        editor.splitSelectionsIntoLines();
        assert.ok(
          isEqual(editor.getSelectedBufferRanges(), [
            [
              [0, 0],
              [0, 3],
            ],
          ]),
        );
      });
    });

    describe("::getSelectionsOrderedByBufferPosition()", () => {
      beforeEach(() => {
        editor.setText("abc\r\n".repeat(256));
        editor.setSelectedBufferRanges(
          Array.from({ length: 192 }, (_, index) => {
            const point = [192 - index, 1];
            return [point, point];
          }),
        );
      });

      const markerIndex = () => editor.selectionsMarkerLayer.bufferMarkerLayer.index;
      const sorted = () => editor.getSelections().sort((a, b) => a.compare(b));

      it("follows the index order through an edit, undo and redo", (t) => {
        const order = t.mock.method(markerIndex(), "snapshotUniqueStartOrder");
        const creationOrder = editor.getSelections().map(({ marker }) => marker.id);
        for (const edit of [
          () => {},
          () => editor.getBuffer().insert([0, 0], "🦉\r\n"),
          () => editor.undo(),
          () => editor.redo(),
        ]) {
          edit();
          assert.ok(isEqual(editor.getSelectionsOrderedByBufferPosition(), sorted()));
          assert.deepEqual(
            editor.getSelections().map(({ marker }) => marker.id),
            creationOrder,
          );
        }
        assert.notEqual(order.mock.callCount(), 0);
      });

      it("keeps the original comparison when selections share a start", (t) => {
        const shorter = editor.getSelections()[0];
        const longer = editor.getSelections()[1];
        editor.avoidMergingSelections(() => {
          shorter.setBufferRange([
            [0, 0],
            [0, 1],
          ]);
          longer.setBufferRange([
            [0, 0],
            [0, 2],
          ]);
        });
        const order = t.mock.method(markerIndex(), "snapshotUniqueStartOrder");
        const selections = editor.getSelectionsOrderedByBufferPosition();
        assert.notEqual(order.mock.callCount(), 0);
        assert.ok(isEqual(selections.slice(0, 2), [longer, shorter]));
        assert.deepEqual(selections, sorted());
      });

      it("sorts the current ranges if the index snapshot changes before use", (t) => {
        const index = markerIndex();
        const read = index.snapshotUniqueStartOrder.bind(index);
        const selection = editor.getSelections()[0];
        t.mock.method(index, "snapshotUniqueStartOrder", () => {
          const snapshot = read();
          editor.avoidMergingSelections(() =>
            selection.setBufferRange([
              [0, 0],
              [0, 0],
            ]),
          );
          assert.equal(snapshot.isCurrent(), false);
          return snapshot;
        });
        const selections = editor.getSelectionsOrderedByBufferPosition();
        assert.equal(selections[0], selection);
        assert.deepEqual(selections, sorted());
      });
    });

    // Shared by the specs that pin the three bulk discards: each drops a run of
    // selections at once, and each must still account for every one.
    const recordBulkRemovals = () => {
      const removedSelections = [];
      const removedCursors = [];
      editor.onDidRemoveSelection((each) => removedSelections.push(each));
      editor.onDidRemoveCursor((each) => removedCursors.push(each));
      return { removedSelections, removedCursors };
    };

    describe("::avoidMergingSelections(fn)", () => {
      it("suppresses merging for the callback and never sorts the selections", (t) => {
        const sorts = t.mock.method(editor, "getSelectionsOrderedByBufferPosition");
        let suppressedInside = null;

        editor.avoidMergingSelections(() => {
          suppressedInside = editor.suppressSelectionMerging;
          editor.setSelectedBufferRanges([
            [
              [1, 2],
              [1, 6],
            ],
            [
              [1, 4],
              [1, 8],
            ],
          ]);
        });

        assert.equal(suppressedInside, true);
        assert.equal(editor.suppressSelectionMerging, false);
        assert.equal(sorts.mock.callCount(), 0);
        // The overlap survives: nothing merged during, nothing merged after.
        assert.ok(
          isEqual(editor.getSelectedBufferRanges(), [
            [
              [1, 2],
              [1, 6],
            ],
            [
              [1, 4],
              [1, 8],
            ],
          ]),
        );
      });

      it("still leaves one selection when the callback destroys them all", () => {
        editor.setSelectedBufferRanges([
          [
            [1, 2],
            [1, 6],
          ],
          [
            [2, 2],
            [2, 6],
          ],
        ]);

        editor.avoidMergingSelections(() => {
          for (const selection of editor.getSelections()) selection.destroy();
        });

        // The raw list, not getSelections(): the getter resurrects on read,
        // which is exactly what this spec must not lean on.
        assert.equal(editor.selections.length, 1);
      });

      it("short-circuits when merging is already suppressed", () => {
        let innerRan = false;
        editor.avoidMergingSelections(() => {
          editor.avoidMergingSelections(() => {
            innerRan = true;
          });
          // The inner call must not have cleared the outer suppression.
          assert.equal(editor.suppressSelectionMerging, true);
        });
        assert.equal(innerRan, true);
        assert.equal(editor.suppressSelectionMerging, false);
      });

      it("restores merging when the callback throws, without resurrecting", () => {
        editor.setSelectedBufferRanges([
          [
            [1, 2],
            [1, 6],
          ],
          [
            [2, 2],
            [2, 6],
          ],
        ]);

        assert.throws(() => {
          editor.avoidMergingSelections(() => {
            for (const selection of editor.getSelections()) selection.destroy();
            throw new Error("from the callback");
          });
        });

        assert.equal(editor.suppressSelectionMerging, false);
        assert.equal(editor.selections.length, 0);
      });
    });

    describe("::mergeIntersectingSelections(fn)", () => {
      it("restores merging when the suppressed callback throws", () => {
        assert.throws(() => {
          editor.mergeIntersectingSelections(() => {
            throw new Error("from the callback");
          });
        });

        assert.equal(editor.suppressSelectionMerging, false);

        // And merging still works afterwards rather than being dead for the
        // rest of this editor's life.
        editor.setSelectedBufferRanges([
          [
            [1, 2],
            [1, 6],
          ],
          [
            [1, 4],
            [1, 8],
          ],
        ]);
        assert.ok(
          isEqual(editor.getSelectedBufferRanges(), [
            [
              [1, 2],
              [1, 8],
            ],
          ]),
        );
      });
    });

    describe(".bufferRangesForScreenColumnBlock(startRow, endRow, startColumn, endColumn)", () => {
      it("matches per-row bufferRangeForScreenRange with the empty rows' round trip", () => {
        editor.setSoftWrapped(true);
        editor.setEditorWidthInChars(20);
        editor.foldBufferRowRange(4, 6);

        const startRow = 0;
        const endRow = editor.getScreenLineCount() - 1;
        const entries = editor.bufferRangesForScreenColumnBlock(startRow, endRow, 2, 9);

        assert.equal(entries.length, endRow - startRow + 1);
        for (let row = startRow; row <= endRow; row++) {
          const bufferRange = editor.bufferRangeForScreenRange([
            [row, 2],
            [row, 9],
          ]);
          assert.ok(isEqual(entries[row - startRow].bufferRange, bufferRange), `row ${row}`);
          assert.equal(
            entries[row - startRow].screenColumn,
            bufferRange.isEmpty()
              ? editor.screenPositionForBufferPosition(bufferRange.start).column
              : null,
            `row ${row}`,
          );
        }
      });
    });

    describe(".destroySelections(selections)", () => {
      // None of these attaches a component, so the harness's synchronous-update
      // setting does not reach them. Anything added here that counts renders
      // would be measuring the harness rather than the editor.
      const addSelections = (count) => {
        const selections = [editor.getLastSelection()];
        selections[0].setBufferRange([
          [0, 0],
          [0, 1],
        ]);
        for (let row = 1; row < count; row++) {
          selections.push(
            editor.addSelectionForBufferRange([
              [row, 0],
              [row, 1],
            ]),
          );
        }
        assert.deepEqual(editor.getSelections(), selections);
        return selections;
      };

      const recordRemovals = () => {
        const events = [];
        editor.onDidRemoveCursor((cursor) => events.push(["cursor", cursor.selection]));
        editor.onDidRemoveSelection((selection) => events.push(["selection", selection]));
        return events;
      };

      it("emits one cursor and one selection event per removal, in order", () => {
        const selections = addSelections(4);
        const events = recordRemovals();

        editor.destroySelections([selections[1], selections[2]]);

        assert.ok(
          isEqual(events, [
            ["cursor", selections[1]],
            ["selection", selections[1]],
            ["cursor", selections[2]],
            ["selection", selections[2]],
          ]),
        );
        assert.ok(isEqual(editor.getSelections(), [selections[0], selections[3]]));
      });

      it("compacts the lists in place rather than replacing them", () => {
        const selections = addSelections(4);
        // Packages cache these arrays and go on indexing them.
        const selectionList = editor.selections;
        const cursorList = editor.cursors;

        editor.destroySelections([selections[1], selections[2]]);

        assert.equal(editor.selections, selectionList);
        assert.equal(editor.cursors, cursorList);
        assert.ok(isEqual(selectionList, [selections[0], selections[3]]));
        assert.ok(isEqual(cursorList, [selections[0].cursor, selections[3].cursor]));
      });

      it("shows only live survivors to a removal subscriber", () => {
        const selections = addSelections(5);
        const survivors = [selections[0], selections[4]];
        const seen = [];
        const capture = () => {
          seen.push({
            selections: editor.selections.slice(),
            cursors: editor.cursors.slice(),
            fromGetter: editor.getSelections(),
          });
        };
        editor.onDidRemoveCursor(capture);
        editor.onDidRemoveSelection(capture);

        editor.destroySelections([selections[1], selections[2], selections[3]]);

        assert.equal(seen.length, 6);
        for (const snapshot of seen) {
          assert.deepEqual(snapshot.selections, survivors);
          assert.deepEqual(
            snapshot.cursors,
            survivors.map((each) => each.cursor),
          );
          assert.deepEqual(snapshot.fromGetter, survivors);
          for (const selection of snapshot.selections) {
            assert.ok(!selection.destroyed);
            assert.equal(selection.marker.isDestroyed(), false);
          }
        }
      });

      it("leaves a lone removal to the ordinary path", () => {
        const selections = addSelections(3);
        const events = recordRemovals();

        editor.destroySelections([selections[1]]);

        assert.ok(
          isEqual(events, [
            ["cursor", selections[1]],
            ["selection", selections[1]],
          ]),
        );
        assert.ok(isEqual(editor.getSelections(), [selections[0], selections[2]]));
      });

      it("still removes a selection destroyed from inside a removal event", () => {
        const selections = addSelections(5);
        let once = false;
        editor.onDidRemoveSelection(() => {
          if (once) return;
          once = true;
          selections[0].destroy();
        });

        editor.destroySelections([selections[1], selections[2], selections[3]]);

        assert.ok(isEqual(editor.getSelections(), [selections[4]]));
        assert.ok(isEqual(editor.selections, [selections[4]]));
      });

      it("ignores selections that are already destroyed", () => {
        const selections = addSelections(4);
        selections[1].destroy();
        const events = recordRemovals();

        editor.destroySelections([selections[1], selections[2], selections[3]]);

        assert.ok(
          isEqual(events, [
            ["cursor", selections[2]],
            ["selection", selections[2]],
            ["cursor", selections[3]],
            ["selection", selections[3]],
          ]),
        );
        assert.ok(isEqual(editor.getSelections(), [selections[0]]));
      });

      it("rescans the lists once for the batch and once per lone removal", (t) => {
        // The discriminator between the linear and the quadratic shape, with no
        // clock in it: `_.remove` is the indexOf-and-splice pair, and a batch
        // must not reach it at all.
        const selections = addSelections(4);
        const removes = t.mock.method(_, "remove");

        editor.destroySelections([selections[1], selections[2]]);
        assert.equal(removes.mock.callCount(), 0);

        selections[3].destroy();
        assert.equal(removes.mock.callCount(), 2);
      });
    });

    describe("::consolidateSelections()", () => {
      it("accounts for every selection it discards", () => {
        editor.setSelectedBufferRanges([
          [
            [2, 2],
            [2, 4],
          ],
          [
            [3, 2],
            [3, 4],
          ],
          [
            [4, 2],
            [4, 4],
          ],
        ]);
        const discarded = editor.getSelections().slice(0, -1);
        const { removedSelections, removedCursors } = recordBulkRemovals();

        assert.equal(editor.consolidateSelections(), true);

        assert.deepEqual(removedSelections, discarded);
        assert.deepEqual(
          removedCursors,
          discarded.map((each) => each.cursor),
        );
      });

      const makeMultipleSelections = () => {
        selection.setBufferRange([
          [3, 16],
          [3, 21],
        ]);
        const selection2 = editor.addSelectionForBufferRange([
          [3, 25],
          [3, 34],
        ]);
        const selection3 = editor.addSelectionForBufferRange([
          [8, 4],
          [8, 10],
        ]);
        const selection4 = editor.addSelectionForBufferRange([
          [1, 6],
          [1, 10],
        ]);
        assert.ok(isEqual(editor.getSelections(), [selection, selection2, selection3, selection4]));
        return [selection, selection2, selection3, selection4];
      };

      it("destroys all selections but the most recent selection and autoscrolls to it, returning true if any selections were destroyed", () => {
        const selections = makeMultipleSelections();
        const lastSelection = selections[selections.length - 1];

        const autoscrollEvents = [];
        editor.onDidRequestAutoscroll((event) => autoscrollEvents.push(event));

        assert.ok(editor.consolidateSelections());
        assert.ok(isEqual(editor.getSelections(), [lastSelection]));
        assert.ok(!lastSelection.isEmpty());
        assert.ok(!editor.consolidateSelections());
        assert.ok(isEqual(editor.getSelections(), [lastSelection]));

        assert.ok(
          isEqual(autoscrollEvents, [
            {
              screenRange: lastSelection.getScreenRange(),
              options: { mode: [0, 100], reversed: false },
            },
          ]),
        );
      });
    });

    describe("when the cursor is moved while there is a selection", () => {
      const makeSelection = () =>
        selection.setBufferRange([
          [1, 2],
          [1, 5],
        ]);

      it("clears the selection", () => {
        makeSelection();
        editor.moveDown();
        assert.ok(selection.isEmpty());

        makeSelection();
        editor.moveUp();
        assert.ok(selection.isEmpty());

        makeSelection();
        editor.moveLeft();
        assert.ok(selection.isEmpty());

        makeSelection();
        editor.moveRight();
        assert.ok(selection.isEmpty());

        makeSelection();
        editor.setCursorScreenPosition([3, 3]);
        assert.ok(selection.isEmpty());
      });
    });

    it("does not share selections between different edit sessions for the same buffer", async () => {
      lumine.workspace.getActivePane().splitRight();
      const editor2 = await lumine.workspace.open(editor.getPath());

      assert.equal(editor2.getText(), editor.getText());
      editor.setSelectedBufferRanges([
        [
          [1, 2],
          [3, 4],
        ],
        [
          [5, 6],
          [7, 8],
        ],
      ]);
      editor2.setSelectedBufferRanges([
        [
          [8, 7],
          [6, 5],
        ],
        [
          [4, 3],
          [2, 1],
        ],
      ]);
      assert.ok(!isEqual(editor2.getSelectedBufferRanges(), editor.getSelectedBufferRanges()));
    });
  });

  describe("buffer manipulation", () => {
    describe(".moveLineUp", () => {
      it("moves the line under the cursor up", () => {
        editor.setCursorBufferPosition([1, 0]);
        editor.moveLineUp();
        assert.equal(
          editor.getTextInBufferRange([
            [0, 0],
            [0, 30],
          ]),
          "  var sort = function(items) {",
        );
        assert.equal(editor.indentationForBufferRow(0), 1);
        assert.equal(editor.indentationForBufferRow(1), 0);
      });

      it("updates the line's indentation when the the autoIndent setting is true", async () => {
        editor.update({ autoIndent: true });
        editor.setCursorBufferPosition([1, 0]);
        editor.moveLineUp();
        assert.equal(await editor.whenGrammarSettled(), true);
        assert.equal(editor.indentationForBufferRow(0), 0);
        assert.equal(editor.indentationForBufferRow(1), 0);
      });

      describe("when there is a single selection", () => {
        describe("when the selection spans a single line", () => {
          describe("when there is no fold in the preceding row", () => {
            it("moves the line to the preceding row", () => {
              assert.equal(
                editor.lineTextForBufferRow(2),
                "    if (items.length <= 1) return items;",
              );
              assert.equal(
                editor.lineTextForBufferRow(3),
                "    var pivot = items.shift(), current, left = [], right = [];",
              );

              editor.setSelectedBufferRange([
                [3, 2],
                [3, 9],
              ]);
              editor.moveLineUp();

              assert.ok(
                isEqual(editor.getSelectedBufferRange(), [
                  [2, 2],
                  [2, 9],
                ]),
              );
              assert.equal(
                editor.lineTextForBufferRow(2),
                "    var pivot = items.shift(), current, left = [], right = [];",
              );
              assert.equal(
                editor.lineTextForBufferRow(3),
                "    if (items.length <= 1) return items;",
              );
            });
          });

          describe("when the cursor is at the beginning of a fold", () => {
            it("moves the line to the previous row without breaking the fold", () => {
              assert.equal(editor.lineTextForBufferRow(4), "    while(items.length > 0) {");

              editor.foldBufferRowRange(4, 7);
              editor.setSelectedBufferRange(
                [
                  [4, 2],
                  [4, 9],
                ],
                {
                  preserveFolds: true,
                },
              );
              assert.ok(
                isEqual(editor.getSelectedBufferRange(), [
                  [4, 2],
                  [4, 9],
                ]),
              );

              assert.ok(editor.isFoldedAtBufferRow(4));
              assert.ok(editor.isFoldedAtBufferRow(5));
              assert.ok(editor.isFoldedAtBufferRow(6));
              assert.ok(editor.isFoldedAtBufferRow(7));
              assert.ok(!editor.isFoldedAtBufferRow(8));

              editor.moveLineUp();

              assert.ok(
                isEqual(editor.getSelectedBufferRange(), [
                  [3, 2],
                  [3, 9],
                ]),
              );
              assert.equal(editor.lineTextForBufferRow(3), "    while(items.length > 0) {");
              assert.equal(
                editor.lineTextForBufferRow(7),
                "    var pivot = items.shift(), current, left = [], right = [];",
              );

              assert.ok(editor.isFoldedAtBufferRow(3));
              assert.ok(editor.isFoldedAtBufferRow(4));
              assert.ok(editor.isFoldedAtBufferRow(5));
              assert.ok(editor.isFoldedAtBufferRow(6));
              assert.ok(!editor.isFoldedAtBufferRow(7));
            });
          });

          describe("when the preceding row consists of folded code", () => {
            it("moves the line above the folded row and perseveres the correct folds", () => {
              assert.equal(
                editor.lineTextForBufferRow(8),
                "    return sort(left).concat(pivot).concat(sort(right));",
              );
              assert.equal(editor.lineTextForBufferRow(9), "  };");

              editor.foldBufferRowRange(4, 7);

              assert.ok(editor.isFoldedAtBufferRow(4));
              assert.ok(editor.isFoldedAtBufferRow(5));
              assert.ok(editor.isFoldedAtBufferRow(6));
              assert.ok(editor.isFoldedAtBufferRow(7));
              assert.ok(!editor.isFoldedAtBufferRow(8));

              editor.setSelectedBufferRange([
                [8, 0],
                [8, 4],
              ]);
              editor.moveLineUp();

              assert.ok(
                isEqual(editor.getSelectedBufferRange(), [
                  [4, 0],
                  [4, 4],
                ]),
              );
              assert.equal(
                editor.lineTextForBufferRow(4),
                "    return sort(left).concat(pivot).concat(sort(right));",
              );
              assert.equal(editor.lineTextForBufferRow(5), "    while(items.length > 0) {");
              assert.ok(editor.isFoldedAtBufferRow(5));
              assert.ok(editor.isFoldedAtBufferRow(6));
              assert.ok(editor.isFoldedAtBufferRow(7));
              assert.ok(editor.isFoldedAtBufferRow(8));
              assert.ok(!editor.isFoldedAtBufferRow(9));
            });
          });
        });

        describe("when the selection spans multiple lines", () => {
          it("moves the lines spanned by the selection to the preceding row", () => {
            assert.equal(
              editor.lineTextForBufferRow(2),
              "    if (items.length <= 1) return items;",
            );
            assert.equal(
              editor.lineTextForBufferRow(3),
              "    var pivot = items.shift(), current, left = [], right = [];",
            );
            assert.equal(editor.lineTextForBufferRow(4), "    while(items.length > 0) {");

            editor.setSelectedBufferRange([
              [3, 2],
              [4, 9],
            ]);
            editor.moveLineUp();

            assert.ok(
              isEqual(editor.getSelectedBufferRange(), [
                [2, 2],
                [3, 9],
              ]),
            );
            assert.equal(
              editor.lineTextForBufferRow(2),
              "    var pivot = items.shift(), current, left = [], right = [];",
            );
            assert.equal(editor.lineTextForBufferRow(3), "    while(items.length > 0) {");
            assert.equal(
              editor.lineTextForBufferRow(4),
              "    if (items.length <= 1) return items;",
            );
          });

          describe("when the selection's end intersects a fold", () => {
            it("moves the lines to the previous row without breaking the fold", () => {
              assert.equal(editor.lineTextForBufferRow(4), "    while(items.length > 0) {");

              editor.foldBufferRowRange(4, 7);
              editor.setSelectedBufferRange(
                [
                  [3, 2],
                  [4, 9],
                ],
                {
                  preserveFolds: true,
                },
              );

              assert.ok(!editor.isFoldedAtBufferRow(3));
              assert.ok(editor.isFoldedAtBufferRow(4));
              assert.ok(editor.isFoldedAtBufferRow(5));
              assert.ok(editor.isFoldedAtBufferRow(6));
              assert.ok(editor.isFoldedAtBufferRow(7));
              assert.ok(!editor.isFoldedAtBufferRow(8));

              editor.moveLineUp();

              assert.ok(
                isEqual(editor.getSelectedBufferRange(), [
                  [2, 2],
                  [3, 9],
                ]),
              );
              assert.equal(
                editor.lineTextForBufferRow(2),
                "    var pivot = items.shift(), current, left = [], right = [];",
              );
              assert.equal(editor.lineTextForBufferRow(3), "    while(items.length > 0) {");
              assert.equal(
                editor.lineTextForBufferRow(7),
                "    if (items.length <= 1) return items;",
              );

              assert.ok(!editor.isFoldedAtBufferRow(2));
              assert.ok(editor.isFoldedAtBufferRow(3));
              assert.ok(editor.isFoldedAtBufferRow(4));
              assert.ok(editor.isFoldedAtBufferRow(5));
              assert.ok(editor.isFoldedAtBufferRow(6));
              assert.ok(!editor.isFoldedAtBufferRow(7));
            });
          });

          describe("when the selection's start intersects a fold", () => {
            it("moves the lines to the previous row without breaking the fold", () => {
              assert.equal(editor.lineTextForBufferRow(4), "    while(items.length > 0) {");

              editor.foldBufferRowRange(4, 7);
              editor.setSelectedBufferRange(
                [
                  [4, 2],
                  [8, 9],
                ],
                {
                  preserveFolds: true,
                },
              );

              assert.ok(editor.isFoldedAtBufferRow(4));
              assert.ok(editor.isFoldedAtBufferRow(5));
              assert.ok(editor.isFoldedAtBufferRow(6));
              assert.ok(editor.isFoldedAtBufferRow(7));
              assert.ok(!editor.isFoldedAtBufferRow(8));
              assert.ok(!editor.isFoldedAtBufferRow(9));

              editor.moveLineUp();

              assert.ok(
                isEqual(editor.getSelectedBufferRange(), [
                  [3, 2],
                  [7, 9],
                ]),
              );
              assert.equal(editor.lineTextForBufferRow(3), "    while(items.length > 0) {");
              assert.equal(
                editor.lineTextForBufferRow(7),
                "    return sort(left).concat(pivot).concat(sort(right));",
              );
              assert.equal(
                editor.lineTextForBufferRow(8),
                "    var pivot = items.shift(), current, left = [], right = [];",
              );

              assert.ok(editor.isFoldedAtBufferRow(3));
              assert.ok(editor.isFoldedAtBufferRow(4));
              assert.ok(editor.isFoldedAtBufferRow(5));
              assert.ok(editor.isFoldedAtBufferRow(6));
              assert.ok(!editor.isFoldedAtBufferRow(7));
              assert.ok(!editor.isFoldedAtBufferRow(8));
            });
          });
        });

        describe("when the selection spans multiple lines, but ends at column 0", () => {
          it("does not move the last line of the selection", () => {
            assert.equal(
              editor.lineTextForBufferRow(2),
              "    if (items.length <= 1) return items;",
            );
            assert.equal(
              editor.lineTextForBufferRow(3),
              "    var pivot = items.shift(), current, left = [], right = [];",
            );
            assert.equal(editor.lineTextForBufferRow(4), "    while(items.length > 0) {");

            editor.setSelectedBufferRange([
              [3, 2],
              [4, 0],
            ]);
            editor.moveLineUp();

            assert.ok(
              isEqual(editor.getSelectedBufferRange(), [
                [2, 2],
                [3, 0],
              ]),
            );
            assert.equal(
              editor.lineTextForBufferRow(2),
              "    var pivot = items.shift(), current, left = [], right = [];",
            );
            assert.equal(
              editor.lineTextForBufferRow(3),
              "    if (items.length <= 1) return items;",
            );
            assert.equal(editor.lineTextForBufferRow(4), "    while(items.length > 0) {");
          });
        });

        describe("when the preceding row is a folded row", () => {
          it("moves the lines spanned by the selection to the preceding row, but preserves the folded code", () => {
            assert.equal(
              editor.lineTextForBufferRow(8),
              "    return sort(left).concat(pivot).concat(sort(right));",
            );
            assert.equal(editor.lineTextForBufferRow(9), "  };");

            editor.foldBufferRowRange(4, 7);
            assert.ok(editor.isFoldedAtBufferRow(4));
            assert.ok(editor.isFoldedAtBufferRow(5));
            assert.ok(editor.isFoldedAtBufferRow(6));
            assert.ok(editor.isFoldedAtBufferRow(7));
            assert.ok(!editor.isFoldedAtBufferRow(8));

            editor.setSelectedBufferRange([
              [8, 0],
              [9, 2],
            ]);
            editor.moveLineUp();

            assert.ok(
              isEqual(editor.getSelectedBufferRange(), [
                [4, 0],
                [5, 2],
              ]),
            );
            assert.equal(
              editor.lineTextForBufferRow(4),
              "    return sort(left).concat(pivot).concat(sort(right));",
            );
            assert.equal(editor.lineTextForBufferRow(5), "  };");
            assert.equal(editor.lineTextForBufferRow(6), "    while(items.length > 0) {");
            assert.ok(!editor.isFoldedAtBufferRow(5));
            assert.ok(editor.isFoldedAtBufferRow(6));
            assert.ok(editor.isFoldedAtBufferRow(7));
            assert.ok(editor.isFoldedAtBufferRow(8));
            assert.ok(editor.isFoldedAtBufferRow(9));
            assert.ok(!editor.isFoldedAtBufferRow(10));
          });
        });
      });

      describe("when there are multiple selections", () => {
        describe("when all the selections span different lines", () => {
          describe("when there is no folds", () => {
            it("moves all lines that are spanned by a selection to the preceding row", () => {
              editor.setSelectedBufferRanges([
                [
                  [1, 2],
                  [1, 9],
                ],
                [
                  [3, 2],
                  [3, 9],
                ],
                [
                  [5, 2],
                  [5, 9],
                ],
              ]);
              editor.moveLineUp();

              assert.ok(
                isEqual(editor.getSelectedBufferRanges(), [
                  [
                    [0, 2],
                    [0, 9],
                  ],
                  [
                    [2, 2],
                    [2, 9],
                  ],
                  [
                    [4, 2],
                    [4, 9],
                  ],
                ]),
              );
              assert.equal(editor.lineTextForBufferRow(0), "  var sort = function(items) {");
              assert.equal(editor.lineTextForBufferRow(1), "var quicksort = function () {");
              assert.equal(
                editor.lineTextForBufferRow(2),
                "    var pivot = items.shift(), current, left = [], right = [];",
              );
              assert.equal(
                editor.lineTextForBufferRow(3),
                "    if (items.length <= 1) return items;",
              );
              assert.equal(editor.lineTextForBufferRow(4), "      current = items.shift();");
              assert.equal(editor.lineTextForBufferRow(5), "    while(items.length > 0) {");
            });
          });

          describe("when one selection intersects a fold", () => {
            it("moves the lines to the previous row without breaking the fold", () => {
              assert.equal(editor.lineTextForBufferRow(4), "    while(items.length > 0) {");

              editor.foldBufferRowRange(4, 7);
              editor.setSelectedBufferRanges(
                [
                  [
                    [2, 2],
                    [2, 9],
                  ],
                  [
                    [4, 2],
                    [4, 9],
                  ],
                ],
                { preserveFolds: true },
              );

              assert.ok(!editor.isFoldedAtBufferRow(2));
              assert.ok(!editor.isFoldedAtBufferRow(3));
              assert.ok(editor.isFoldedAtBufferRow(4));
              assert.ok(editor.isFoldedAtBufferRow(5));
              assert.ok(editor.isFoldedAtBufferRow(6));
              assert.ok(editor.isFoldedAtBufferRow(7));
              assert.ok(!editor.isFoldedAtBufferRow(8));
              assert.ok(!editor.isFoldedAtBufferRow(9));

              editor.moveLineUp();

              assert.ok(
                isEqual(editor.getSelectedBufferRanges(), [
                  [
                    [1, 2],
                    [1, 9],
                  ],
                  [
                    [3, 2],
                    [3, 9],
                  ],
                ]),
              );

              assert.equal(
                editor.lineTextForBufferRow(1),
                "    if (items.length <= 1) return items;",
              );
              assert.equal(editor.lineTextForBufferRow(2), "  var sort = function(items) {");
              assert.equal(editor.lineTextForBufferRow(3), "    while(items.length > 0) {");
              assert.equal(
                editor.lineTextForBufferRow(7),
                "    var pivot = items.shift(), current, left = [], right = [];",
              );

              assert.ok(!editor.isFoldedAtBufferRow(1));
              assert.ok(!editor.isFoldedAtBufferRow(2));
              assert.ok(editor.isFoldedAtBufferRow(3));
              assert.ok(editor.isFoldedAtBufferRow(4));
              assert.ok(editor.isFoldedAtBufferRow(5));
              assert.ok(editor.isFoldedAtBufferRow(6));
              assert.ok(!editor.isFoldedAtBufferRow(7));
              assert.ok(!editor.isFoldedAtBufferRow(8));
            });
          });

          describe("when there is a fold", () => {
            it("moves all lines that spanned by a selection to preceding row, preserving all folds", () => {
              editor.foldBufferRowRange(4, 7);

              assert.ok(editor.isFoldedAtBufferRow(4));
              assert.ok(editor.isFoldedAtBufferRow(5));
              assert.ok(editor.isFoldedAtBufferRow(6));
              assert.ok(editor.isFoldedAtBufferRow(7));
              assert.ok(!editor.isFoldedAtBufferRow(8));

              editor.setSelectedBufferRanges([
                [
                  [8, 0],
                  [8, 3],
                ],
                [
                  [11, 0],
                  [11, 5],
                ],
              ]);
              editor.moveLineUp();

              assert.ok(
                isEqual(editor.getSelectedBufferRanges(), [
                  [
                    [4, 0],
                    [4, 3],
                  ],
                  [
                    [10, 0],
                    [10, 5],
                  ],
                ]),
              );
              assert.equal(
                editor.lineTextForBufferRow(4),
                "    return sort(left).concat(pivot).concat(sort(right));",
              );
              assert.equal(
                editor.lineTextForBufferRow(10),
                "  return sort(Array.apply(this, arguments));",
              );
              assert.ok(editor.isFoldedAtBufferRow(5));
              assert.ok(editor.isFoldedAtBufferRow(6));
              assert.ok(editor.isFoldedAtBufferRow(7));
              assert.ok(editor.isFoldedAtBufferRow(8));
              assert.ok(!editor.isFoldedAtBufferRow(9));
            });
          });
        });

        describe("when there are many folds", () => {
          beforeEach(async () => {
            editor = await lumine.workspace.open("sample-with-many-folds.js", {
              autoIndent: false,
            });
          });

          describe("and many selections intersects folded rows", () => {
            it("moves and preserves all the folds", () => {
              editor.foldBufferRowRange(2, 4);
              editor.foldBufferRowRange(7, 9);

              editor.setSelectedBufferRanges(
                [
                  [
                    [1, 0],
                    [5, 4],
                  ],
                  [
                    [7, 0],
                    [7, 4],
                  ],
                ],
                { preserveFolds: true },
              );

              editor.moveLineUp();

              assert.deepEqual(editor.lineTextForBufferRow(1), "function f3() {");
              assert.deepEqual(editor.lineTextForBufferRow(4), "6;");
              assert.deepEqual(editor.lineTextForBufferRow(5), "1;");
              assert.deepEqual(editor.lineTextForBufferRow(6), "function f8() {");
              assert.deepEqual(editor.lineTextForBufferRow(9), "7;");

              assert.ok(editor.isFoldedAtBufferRow(1));
              assert.ok(editor.isFoldedAtBufferRow(2));
              assert.ok(editor.isFoldedAtBufferRow(3));
              assert.ok(!editor.isFoldedAtBufferRow(4));

              assert.ok(editor.isFoldedAtBufferRow(6));
              assert.ok(editor.isFoldedAtBufferRow(7));
              assert.ok(editor.isFoldedAtBufferRow(8));
              assert.ok(!editor.isFoldedAtBufferRow(9));
            });
          });
        });

        describe("when some of the selections span the same lines", () => {
          it("moves lines that contain multiple selections correctly", () => {
            editor.setSelectedBufferRanges([
              [
                [3, 2],
                [3, 9],
              ],
              [
                [3, 12],
                [3, 13],
              ],
            ]);
            editor.moveLineUp();

            assert.ok(
              isEqual(editor.getSelectedBufferRanges(), [
                [
                  [2, 2],
                  [2, 9],
                ],
                [
                  [2, 12],
                  [2, 13],
                ],
              ]),
            );
            assert.equal(
              editor.lineTextForBufferRow(2),
              "    var pivot = items.shift(), current, left = [], right = [];",
            );
          });
        });

        describe("when one of the selections spans line 0", () => {
          it("doesn't move any lines, since line 0 can't move", () => {
            editor.setSelectedBufferRanges([
              [
                [0, 2],
                [1, 9],
              ],
              [
                [2, 2],
                [2, 9],
              ],
              [
                [4, 2],
                [4, 9],
              ],
            ]);

            editor.moveLineUp();

            assert.ok(
              isEqual(editor.getSelectedBufferRanges(), [
                [
                  [0, 2],
                  [1, 9],
                ],
                [
                  [2, 2],
                  [2, 9],
                ],
                [
                  [4, 2],
                  [4, 9],
                ],
              ]),
            );
            assert.equal(buffer.getFileState(), "unmodified");
          });
        });

        describe("when one of the selections spans the last line, and it is empty", () => {
          it("doesn't move any lines, since the last line can't move", () => {
            buffer.append("\n");
            editor.setSelectedBufferRanges([
              [
                [0, 2],
                [1, 9],
              ],
              [
                [2, 2],
                [2, 9],
              ],
              [
                [13, 0],
                [13, 0],
              ],
            ]);

            editor.moveLineUp();

            assert.ok(
              isEqual(editor.getSelectedBufferRanges(), [
                [
                  [0, 2],
                  [1, 9],
                ],
                [
                  [2, 2],
                  [2, 9],
                ],
                [
                  [13, 0],
                  [13, 0],
                ],
              ]),
            );
          });
        });
      });
    });

    describe(".moveLineDown", () => {
      it("moves the line under the cursor down", () => {
        editor.setCursorBufferPosition([0, 0]);
        editor.moveLineDown();
        assert.equal(
          editor.getTextInBufferRange([
            [1, 0],
            [1, 31],
          ]),
          "var quicksort = function () {",
        );
        assert.equal(editor.indentationForBufferRow(0), 1);
        assert.equal(editor.indentationForBufferRow(1), 0);
      });

      it("updates the line's indentation when the editor.autoIndent setting is true", async () => {
        editor.update({ autoIndent: true });
        editor.setCursorBufferPosition([0, 0]);
        editor.moveLineDown();
        assert.equal(await editor.whenGrammarSettled(), true);
        assert.equal(editor.indentationForBufferRow(0), 1);
        assert.equal(editor.indentationForBufferRow(1), 2);
      });

      describe("when there is a single selection", () => {
        describe("when the selection spans a single line", () => {
          describe("when there is no fold in the following row", () => {
            it("moves the line to the following row", () => {
              assert.equal(
                editor.lineTextForBufferRow(2),
                "    if (items.length <= 1) return items;",
              );
              assert.equal(
                editor.lineTextForBufferRow(3),
                "    var pivot = items.shift(), current, left = [], right = [];",
              );

              editor.setSelectedBufferRange([
                [2, 2],
                [2, 9],
              ]);
              editor.moveLineDown();

              assert.ok(
                isEqual(editor.getSelectedBufferRange(), [
                  [3, 2],
                  [3, 9],
                ]),
              );
              assert.equal(
                editor.lineTextForBufferRow(2),
                "    var pivot = items.shift(), current, left = [], right = [];",
              );
              assert.equal(
                editor.lineTextForBufferRow(3),
                "    if (items.length <= 1) return items;",
              );
            });
          });

          describe("when the cursor is at the beginning of a fold", () => {
            it("moves the line to the following row without breaking the fold", () => {
              assert.equal(editor.lineTextForBufferRow(4), "    while(items.length > 0) {");

              editor.foldBufferRowRange(4, 7);
              editor.setSelectedBufferRange(
                [
                  [4, 2],
                  [4, 9],
                ],
                {
                  preserveFolds: true,
                },
              );

              assert.ok(editor.isFoldedAtBufferRow(4));
              assert.ok(editor.isFoldedAtBufferRow(5));
              assert.ok(editor.isFoldedAtBufferRow(6));
              assert.ok(editor.isFoldedAtBufferRow(7));
              assert.ok(!editor.isFoldedAtBufferRow(8));

              editor.moveLineDown();

              assert.ok(
                isEqual(editor.getSelectedBufferRange(), [
                  [5, 2],
                  [5, 9],
                ]),
              );
              assert.equal(
                editor.lineTextForBufferRow(4),
                "    return sort(left).concat(pivot).concat(sort(right));",
              );
              assert.equal(editor.lineTextForBufferRow(5), "    while(items.length > 0) {");

              assert.ok(editor.isFoldedAtBufferRow(5));
              assert.ok(editor.isFoldedAtBufferRow(6));
              assert.ok(editor.isFoldedAtBufferRow(7));
              assert.ok(editor.isFoldedAtBufferRow(8));
              assert.ok(!editor.isFoldedAtBufferRow(9));
            });
          });

          describe("when the following row is a folded row", () => {
            it("moves the line below the folded row and preserves the fold", () => {
              assert.equal(
                editor.lineTextForBufferRow(3),
                "    var pivot = items.shift(), current, left = [], right = [];",
              );
              assert.equal(editor.lineTextForBufferRow(4), "    while(items.length > 0) {");

              editor.foldBufferRowRange(4, 7);

              assert.ok(editor.isFoldedAtBufferRow(4));
              assert.ok(editor.isFoldedAtBufferRow(5));
              assert.ok(editor.isFoldedAtBufferRow(6));
              assert.ok(editor.isFoldedAtBufferRow(7));
              assert.ok(!editor.isFoldedAtBufferRow(8));

              editor.setSelectedBufferRange([
                [3, 0],
                [3, 4],
              ]);
              editor.moveLineDown();

              assert.ok(
                isEqual(editor.getSelectedBufferRange(), [
                  [7, 0],
                  [7, 4],
                ]),
              );
              assert.equal(editor.lineTextForBufferRow(3), "    while(items.length > 0) {");
              assert.ok(editor.isFoldedAtBufferRow(3));
              assert.ok(editor.isFoldedAtBufferRow(4));
              assert.ok(editor.isFoldedAtBufferRow(5));
              assert.ok(editor.isFoldedAtBufferRow(6));
              assert.ok(!editor.isFoldedAtBufferRow(7));

              assert.equal(
                editor.lineTextForBufferRow(7),
                "    var pivot = items.shift(), current, left = [], right = [];",
              );
            });
          });
        });

        describe("when the selection spans multiple lines", () => {
          it("moves the lines spanned by the selection to the following row", () => {
            assert.equal(
              editor.lineTextForBufferRow(2),
              "    if (items.length <= 1) return items;",
            );
            assert.equal(
              editor.lineTextForBufferRow(3),
              "    var pivot = items.shift(), current, left = [], right = [];",
            );
            assert.equal(editor.lineTextForBufferRow(4), "    while(items.length > 0) {");

            editor.setSelectedBufferRange([
              [2, 2],
              [3, 9],
            ]);
            editor.moveLineDown();

            assert.ok(
              isEqual(editor.getSelectedBufferRange(), [
                [3, 2],
                [4, 9],
              ]),
            );
            assert.equal(editor.lineTextForBufferRow(2), "    while(items.length > 0) {");
            assert.equal(
              editor.lineTextForBufferRow(3),
              "    if (items.length <= 1) return items;",
            );
            assert.equal(
              editor.lineTextForBufferRow(4),
              "    var pivot = items.shift(), current, left = [], right = [];",
            );
          });
        });

        describe("when the selection spans multiple lines, but ends at column 0", () => {
          it("does not move the last line of the selection", () => {
            assert.equal(
              editor.lineTextForBufferRow(2),
              "    if (items.length <= 1) return items;",
            );
            assert.equal(
              editor.lineTextForBufferRow(3),
              "    var pivot = items.shift(), current, left = [], right = [];",
            );
            assert.equal(editor.lineTextForBufferRow(4), "    while(items.length > 0) {");

            editor.setSelectedBufferRange([
              [2, 2],
              [3, 0],
            ]);
            editor.moveLineDown();

            assert.ok(
              isEqual(editor.getSelectedBufferRange(), [
                [3, 2],
                [4, 0],
              ]),
            );
            assert.equal(
              editor.lineTextForBufferRow(2),
              "    var pivot = items.shift(), current, left = [], right = [];",
            );
            assert.equal(
              editor.lineTextForBufferRow(3),
              "    if (items.length <= 1) return items;",
            );
            assert.equal(editor.lineTextForBufferRow(4), "    while(items.length > 0) {");
          });
        });

        describe("when the selection's end intersects a fold", () => {
          it("moves the lines to the following row without breaking the fold", () => {
            assert.equal(editor.lineTextForBufferRow(4), "    while(items.length > 0) {");

            editor.foldBufferRowRange(4, 7);
            editor.setSelectedBufferRange(
              [
                [3, 2],
                [4, 9],
              ],
              {
                preserveFolds: true,
              },
            );

            assert.ok(!editor.isFoldedAtBufferRow(3));
            assert.ok(editor.isFoldedAtBufferRow(4));
            assert.ok(editor.isFoldedAtBufferRow(5));
            assert.ok(editor.isFoldedAtBufferRow(6));
            assert.ok(editor.isFoldedAtBufferRow(7));
            assert.ok(!editor.isFoldedAtBufferRow(8));

            editor.moveLineDown();

            assert.ok(
              isEqual(editor.getSelectedBufferRange(), [
                [4, 2],
                [5, 9],
              ]),
            );
            assert.equal(
              editor.lineTextForBufferRow(3),
              "    return sort(left).concat(pivot).concat(sort(right));",
            );
            assert.equal(
              editor.lineTextForBufferRow(4),
              "    var pivot = items.shift(), current, left = [], right = [];",
            );
            assert.equal(editor.lineTextForBufferRow(5), "    while(items.length > 0) {");

            assert.ok(!editor.isFoldedAtBufferRow(4));
            assert.ok(editor.isFoldedAtBufferRow(5));
            assert.ok(editor.isFoldedAtBufferRow(6));
            assert.ok(editor.isFoldedAtBufferRow(7));
            assert.ok(editor.isFoldedAtBufferRow(8));
            assert.ok(!editor.isFoldedAtBufferRow(9));
          });
        });

        describe("when the selection's start intersects a fold", () => {
          it("moves the lines to the following row without breaking the fold", () => {
            assert.equal(editor.lineTextForBufferRow(4), "    while(items.length > 0) {");

            editor.foldBufferRowRange(4, 7);
            editor.setSelectedBufferRange(
              [
                [4, 2],
                [8, 9],
              ],
              {
                preserveFolds: true,
              },
            );

            assert.ok(editor.isFoldedAtBufferRow(4));
            assert.ok(editor.isFoldedAtBufferRow(5));
            assert.ok(editor.isFoldedAtBufferRow(6));
            assert.ok(editor.isFoldedAtBufferRow(7));
            assert.ok(!editor.isFoldedAtBufferRow(8));
            assert.ok(!editor.isFoldedAtBufferRow(9));

            editor.moveLineDown();

            assert.ok(
              isEqual(editor.getSelectedBufferRange(), [
                [5, 2],
                [9, 9],
              ]),
            );
            assert.equal(editor.lineTextForBufferRow(4), "  };");
            assert.equal(editor.lineTextForBufferRow(5), "    while(items.length > 0) {");
            assert.equal(
              editor.lineTextForBufferRow(9),
              "    return sort(left).concat(pivot).concat(sort(right));",
            );

            assert.ok(!editor.isFoldedAtBufferRow(4));
            assert.ok(editor.isFoldedAtBufferRow(5));
            assert.ok(editor.isFoldedAtBufferRow(6));
            assert.ok(editor.isFoldedAtBufferRow(7));
            assert.ok(editor.isFoldedAtBufferRow(8));
            assert.ok(!editor.isFoldedAtBufferRow(9));
            assert.ok(!editor.isFoldedAtBufferRow(10));
          });
        });

        describe("when the following row is a folded row", () => {
          it("moves the lines spanned by the selection to the following row, but preserves the folded code", () => {
            assert.equal(
              editor.lineTextForBufferRow(2),
              "    if (items.length <= 1) return items;",
            );
            assert.equal(
              editor.lineTextForBufferRow(3),
              "    var pivot = items.shift(), current, left = [], right = [];",
            );

            editor.foldBufferRowRange(4, 7);
            assert.ok(editor.isFoldedAtBufferRow(4));
            assert.ok(editor.isFoldedAtBufferRow(5));
            assert.ok(editor.isFoldedAtBufferRow(6));
            assert.ok(editor.isFoldedAtBufferRow(7));
            assert.ok(!editor.isFoldedAtBufferRow(8));

            editor.setSelectedBufferRange([
              [2, 0],
              [3, 2],
            ]);
            editor.moveLineDown();

            assert.ok(
              isEqual(editor.getSelectedBufferRange(), [
                [6, 0],
                [7, 2],
              ]),
            );
            assert.equal(editor.lineTextForBufferRow(2), "    while(items.length > 0) {");
            assert.ok(!editor.isFoldedAtBufferRow(1));
            assert.ok(editor.isFoldedAtBufferRow(2));
            assert.ok(editor.isFoldedAtBufferRow(3));
            assert.ok(editor.isFoldedAtBufferRow(4));
            assert.ok(editor.isFoldedAtBufferRow(5));
            assert.ok(!editor.isFoldedAtBufferRow(6));
            assert.equal(
              editor.lineTextForBufferRow(6),
              "    if (items.length <= 1) return items;",
            );
          });
        });

        describe("when the last line of selection does not end with a valid line ending", () => {
          it("appends line ending to last line and moves the lines spanned by the selection to the preceding row", () => {
            assert.equal(editor.lineTextForBufferRow(9), "  };");
            assert.equal(editor.lineTextForBufferRow(10), "");
            assert.equal(
              editor.lineTextForBufferRow(11),
              "  return sort(Array.apply(this, arguments));",
            );
            assert.equal(editor.lineTextForBufferRow(12), "};");

            editor.setSelectedBufferRange([
              [10, 0],
              [12, 2],
            ]);
            editor.moveLineUp();

            assert.ok(
              isEqual(editor.getSelectedBufferRange(), [
                [9, 0],
                [11, 2],
              ]),
            );
            assert.equal(editor.lineTextForBufferRow(9), "");
            assert.equal(
              editor.lineTextForBufferRow(10),
              "  return sort(Array.apply(this, arguments));",
            );
            assert.equal(editor.lineTextForBufferRow(11), "};");
            assert.equal(editor.lineTextForBufferRow(12), "  };");
          });
        });
      });

      describe("when there are multiple selections", () => {
        describe("when all the selections span different lines", () => {
          describe("when there is no folds", () => {
            it("moves all lines that are spanned by a selection to the following row", () => {
              editor.setSelectedBufferRanges([
                [
                  [1, 2],
                  [1, 9],
                ],
                [
                  [3, 2],
                  [3, 9],
                ],
                [
                  [5, 2],
                  [5, 9],
                ],
              ]);
              editor.moveLineDown();

              assert.ok(
                isEqual(editor.getSelectedBufferRanges(), [
                  [
                    [6, 2],
                    [6, 9],
                  ],
                  [
                    [4, 2],
                    [4, 9],
                  ],
                  [
                    [2, 2],
                    [2, 9],
                  ],
                ]),
              );
              assert.equal(
                editor.lineTextForBufferRow(1),
                "    if (items.length <= 1) return items;",
              );
              assert.equal(editor.lineTextForBufferRow(2), "  var sort = function(items) {");
              assert.equal(editor.lineTextForBufferRow(3), "    while(items.length > 0) {");
              assert.equal(
                editor.lineTextForBufferRow(4),
                "    var pivot = items.shift(), current, left = [], right = [];",
              );
              assert.equal(
                editor.lineTextForBufferRow(5),
                "      current < pivot ? left.push(current) : right.push(current);",
              );
              assert.equal(editor.lineTextForBufferRow(6), "      current = items.shift();");
            });
          });

          describe("when there are many folds", () => {
            beforeEach(async () => {
              editor = await lumine.workspace.open("sample-with-many-folds.js", {
                autoIndent: false,
              });
            });

            describe("and many selections intersects folded rows", () => {
              it("moves and preserves all the folds", () => {
                editor.foldBufferRowRange(2, 4);
                editor.foldBufferRowRange(7, 9);

                editor.setSelectedBufferRanges(
                  [
                    [
                      [2, 0],
                      [2, 4],
                    ],
                    [
                      [6, 0],
                      [10, 4],
                    ],
                  ],
                  { preserveFolds: true },
                );

                editor.moveLineDown();

                assert.deepEqual(editor.lineTextForBufferRow(2), "6;");
                assert.deepEqual(editor.lineTextForBufferRow(3), "function f3() {");
                assert.deepEqual(editor.lineTextForBufferRow(6), "12;");
                assert.deepEqual(editor.lineTextForBufferRow(7), "7;");
                assert.deepEqual(editor.lineTextForBufferRow(8), "function f8() {");
                assert.deepEqual(editor.lineTextForBufferRow(11), "11;");

                assert.ok(!editor.isFoldedAtBufferRow(2));
                assert.ok(editor.isFoldedAtBufferRow(3));
                assert.ok(editor.isFoldedAtBufferRow(4));
                assert.ok(editor.isFoldedAtBufferRow(5));
                assert.ok(!editor.isFoldedAtBufferRow(6));
                assert.ok(!editor.isFoldedAtBufferRow(7));
                assert.ok(editor.isFoldedAtBufferRow(8));
                assert.ok(editor.isFoldedAtBufferRow(9));
                assert.ok(editor.isFoldedAtBufferRow(10));
                assert.ok(!editor.isFoldedAtBufferRow(11));
              });
            });
          });

          describe("when there is a fold below one of the selected row", () => {
            it("moves all lines spanned by a selection to the following row, preserving the fold", () => {
              editor.foldBufferRowRange(4, 7);

              assert.ok(editor.isFoldedAtBufferRow(4));
              assert.ok(editor.isFoldedAtBufferRow(5));
              assert.ok(editor.isFoldedAtBufferRow(6));
              assert.ok(editor.isFoldedAtBufferRow(7));
              assert.ok(!editor.isFoldedAtBufferRow(8));

              editor.setSelectedBufferRanges([
                [
                  [1, 2],
                  [1, 6],
                ],
                [
                  [3, 0],
                  [3, 4],
                ],
                [
                  [8, 0],
                  [8, 3],
                ],
              ]);
              editor.moveLineDown();

              assert.ok(
                isEqual(editor.getSelectedBufferRanges(), [
                  [
                    [9, 0],
                    [9, 3],
                  ],
                  [
                    [7, 0],
                    [7, 4],
                  ],
                  [
                    [2, 2],
                    [2, 6],
                  ],
                ]),
              );
              assert.equal(editor.lineTextForBufferRow(2), "  var sort = function(items) {");
              assert.ok(editor.isFoldedAtBufferRow(3));
              assert.ok(editor.isFoldedAtBufferRow(4));
              assert.ok(editor.isFoldedAtBufferRow(5));
              assert.ok(editor.isFoldedAtBufferRow(6));
              assert.ok(!editor.isFoldedAtBufferRow(7));
              assert.equal(
                editor.lineTextForBufferRow(7),
                "    var pivot = items.shift(), current, left = [], right = [];",
              );
              assert.equal(
                editor.lineTextForBufferRow(9),
                "    return sort(left).concat(pivot).concat(sort(right));",
              );
            });
          });

          describe("when there is a fold below a group of multiple selections without any lines with no selection in-between", () => {
            it("moves all the lines below the fold, preserving the fold", () => {
              editor.foldBufferRowRange(4, 7);

              assert.ok(editor.isFoldedAtBufferRow(4));
              assert.ok(editor.isFoldedAtBufferRow(5));
              assert.ok(editor.isFoldedAtBufferRow(6));
              assert.ok(editor.isFoldedAtBufferRow(7));
              assert.ok(!editor.isFoldedAtBufferRow(8));

              editor.setSelectedBufferRanges([
                [
                  [2, 2],
                  [2, 6],
                ],
                [
                  [3, 0],
                  [3, 4],
                ],
              ]);
              editor.moveLineDown();

              assert.ok(
                isEqual(editor.getSelectedBufferRanges(), [
                  [
                    [7, 0],
                    [7, 4],
                  ],
                  [
                    [6, 2],
                    [6, 6],
                  ],
                ]),
              );
              assert.equal(editor.lineTextForBufferRow(2), "    while(items.length > 0) {");
              assert.ok(editor.isFoldedAtBufferRow(2));
              assert.ok(editor.isFoldedAtBufferRow(3));
              assert.ok(editor.isFoldedAtBufferRow(4));
              assert.ok(editor.isFoldedAtBufferRow(5));
              assert.ok(!editor.isFoldedAtBufferRow(6));
              assert.equal(
                editor.lineTextForBufferRow(6),
                "    if (items.length <= 1) return items;",
              );
              assert.equal(
                editor.lineTextForBufferRow(7),
                "    var pivot = items.shift(), current, left = [], right = [];",
              );
            });
          });
        });

        describe("when one selection intersects a fold", () => {
          it("moves the lines to the previous row without breaking the fold", () => {
            assert.equal(editor.lineTextForBufferRow(4), "    while(items.length > 0) {");

            editor.foldBufferRowRange(4, 7);
            editor.setSelectedBufferRanges(
              [
                [
                  [2, 2],
                  [2, 9],
                ],
                [
                  [4, 2],
                  [4, 9],
                ],
              ],
              { preserveFolds: true },
            );

            assert.ok(!editor.isFoldedAtBufferRow(2));
            assert.ok(!editor.isFoldedAtBufferRow(3));
            assert.ok(editor.isFoldedAtBufferRow(4));
            assert.ok(editor.isFoldedAtBufferRow(5));
            assert.ok(editor.isFoldedAtBufferRow(6));
            assert.ok(editor.isFoldedAtBufferRow(7));
            assert.ok(!editor.isFoldedAtBufferRow(8));
            assert.ok(!editor.isFoldedAtBufferRow(9));

            editor.moveLineDown();

            assert.ok(
              isEqual(editor.getSelectedBufferRanges(), [
                [
                  [5, 2],
                  [5, 9],
                ],
                [
                  [3, 2],
                  [3, 9],
                ],
              ]),
            );

            assert.equal(
              editor.lineTextForBufferRow(2),
              "    var pivot = items.shift(), current, left = [], right = [];",
            );
            assert.equal(
              editor.lineTextForBufferRow(3),
              "    if (items.length <= 1) return items;",
            );
            assert.equal(
              editor.lineTextForBufferRow(4),
              "    return sort(left).concat(pivot).concat(sort(right));",
            );

            assert.equal(editor.lineTextForBufferRow(5), "    while(items.length > 0) {");
            assert.equal(editor.lineTextForBufferRow(9), "  };");

            assert.ok(!editor.isFoldedAtBufferRow(2));
            assert.ok(!editor.isFoldedAtBufferRow(3));
            assert.ok(!editor.isFoldedAtBufferRow(4));
            assert.ok(editor.isFoldedAtBufferRow(5));
            assert.ok(editor.isFoldedAtBufferRow(6));
            assert.ok(editor.isFoldedAtBufferRow(7));
            assert.ok(editor.isFoldedAtBufferRow(8));
            assert.ok(!editor.isFoldedAtBufferRow(9));
          });
        });

        describe("when some of the selections span the same lines", () => {
          it("moves lines that contain multiple selections correctly", () => {
            editor.setSelectedBufferRanges([
              [
                [3, 2],
                [3, 9],
              ],
              [
                [3, 12],
                [3, 13],
              ],
            ]);
            editor.moveLineDown();

            assert.ok(
              isEqual(editor.getSelectedBufferRanges(), [
                [
                  [4, 12],
                  [4, 13],
                ],
                [
                  [4, 2],
                  [4, 9],
                ],
              ]),
            );
            assert.equal(editor.lineTextForBufferRow(3), "    while(items.length > 0) {");
          });
        });

        describe("when the selections are above a wrapped line", () => {
          beforeEach(() => {
            editor.setSoftWrapped(true);
            editor.setEditorWidthInChars(80);
            editor.setText(dedent`
              1
              2
              Lorem ipsum dolor sit amet, consectetuer adipiscing elit, sed diam nonummy nibh euismod tincidunt ut laoreet dolore magna aliquam erat volutpat. Ut wisi enim ad minim veniam, quis nostrud exerci tation ullamcorper suscipit lobortis nisl ut aliquip ex ea commodo consequat.
              3
              4
            `);
          });

          it("moves the lines past the soft wrapped line", () => {
            editor.setSelectedBufferRanges([
              [
                [0, 0],
                [0, 0],
              ],
              [
                [1, 0],
                [1, 0],
              ],
            ]);

            editor.moveLineDown();

            assert.notEqual(editor.lineTextForBufferRow(0), "2");
            assert.equal(editor.lineTextForBufferRow(1), "1");
            assert.equal(editor.lineTextForBufferRow(2), "2");
          });
        });
      });

      describe("when the line is the last buffer row", () => {
        it("doesn't move it", () => {
          editor.setText("abc\ndef");
          editor.setCursorBufferPosition([1, 0]);
          editor.moveLineDown();
          assert.equal(editor.getText(), "abc\ndef");
        });
      });
    });

    describe("overtype mode", () => {
      describe(".isOvertypeMode()/.setOvertypeMode()/.toggleOvertypeMode()", () => {
        it("is disabled by default", () => {
          assert.equal(editor.isOvertypeMode(), false);
        });

        it("enables, disables and toggles the mode", () => {
          assert.equal(editor.setOvertypeMode(true), true);
          assert.equal(editor.isOvertypeMode(), true);
          assert.equal(editor.toggleOvertypeMode(), false);
          assert.equal(editor.isOvertypeMode(), false);
        });

        it("coerces the argument to a boolean", () => {
          editor.setOvertypeMode(1);
          assert.equal(editor.isOvertypeMode(), true);
          editor.setOvertypeMode(0);
          assert.equal(editor.isOvertypeMode(), false);
        });

        it("emits did-change-overtype-mode only when the value actually changes", () => {
          const changes = [];
          editor.onDidChangeOvertypeMode((value) => changes.push(value));
          editor.setOvertypeMode(false);
          assert.ok(isEqual(changes, []));
          editor.setOvertypeMode(true);
          editor.setOvertypeMode(true);
          editor.setOvertypeMode(false);
          assert.ok(isEqual(changes, [true, false]));
        });
      });

      describe(".applyOvertype()", () => {
        it("does nothing when overtype mode is disabled", () => {
          editor.setCursorBufferPosition([0, 0]);
          editor.applyOvertype();
          assert.equal(editor.getLastSelection().isEmpty(), true);
          editor.insertText("X");
          assert.equal(buffer.lineForRow(0), "Xvar quicksort = function () {");
        });

        it("expands an empty selection so the typed text overwrites the next character", () => {
          editor.setOvertypeMode(true);
          editor.setCursorBufferPosition([0, 0]);
          editor.applyOvertype();
          editor.insertText("X");
          assert.equal(buffer.lineForRow(0), "Xar quicksort = function () {");
        });

        it("inserts rather than overwriting at the end of a line", () => {
          editor.setOvertypeMode(true);
          editor.setCursorBufferPosition([0, 0]);
          editor.moveToEndOfLine();
          editor.applyOvertype();
          editor.insertText("X");
          assert.equal(buffer.lineForRow(0), "var quicksort = function () {X");
          assert.equal(buffer.lineForRow(1), "  var sort = function(items) {");
        });

        it("leaves non-empty selections untouched and replaces them as usual", () => {
          editor.setOvertypeMode(true);
          editor.setSelectedBufferRange([
            [0, 0],
            [0, 3],
          ]);
          editor.applyOvertype();
          assert.ok(
            isEqual(editor.getLastSelection().getBufferRange(), [
              [0, 0],
              [0, 3],
            ]),
          );
          editor.insertText("X");
          assert.equal(buffer.lineForRow(0), "X quicksort = function () {");
        });

        it("overwrites at every empty cursor when there are multiple selections", () => {
          editor.setOvertypeMode(true);
          editor.setCursorBufferPosition([0, 0]);
          editor.addCursorAtBufferPosition([1, 2]);
          editor.applyOvertype();
          editor.insertText("X");
          assert.equal(buffer.lineForRow(0), "Xar quicksort = function () {");
          assert.equal(buffer.lineForRow(1), "  Xar sort = function(items) {");
        });
      });
    });

    describe(".insertText(text)", () => {
      describe("when there is a single selection", () => {
        beforeEach(() => {
          return editor.setSelectedBufferRange([
            [1, 0],
            [1, 2],
          ]);
        });

        it("replaces the selection with the given text", () => {
          const range = editor.insertText("xxx");
          assert.ok(
            isEqual(range, [
              [
                [1, 0],
                [1, 3],
              ],
            ]),
          );
          assert.equal(buffer.lineForRow(1), "xxxvar sort = function(items) {");
        });
      });

      describe("when there are multiple empty selections", () => {
        describe("when the cursors are on the same line", () => {
          it("inserts the given text at the location of each cursor and moves the cursors to the end of each cursor's inserted text", () => {
            editor.setCursorScreenPosition([1, 2]);
            editor.addCursorAtScreenPosition([1, 5]);

            editor.insertText("xxx");

            assert.equal(buffer.lineForRow(1), "  xxxvarxxx sort = function(items) {");
            const [cursor1, cursor2] = editor.getCursors();

            assert.ok(isEqual(cursor1.getBufferPosition(), [1, 5]));
            assert.ok(isEqual(cursor2.getBufferPosition(), [1, 11]));
          });
        });

        describe("when the cursors are on different lines", () => {
          it("inserts the given text at the location of each cursor and moves the cursors to the end of each cursor's inserted text", () => {
            editor.setCursorScreenPosition([1, 2]);
            editor.addCursorAtScreenPosition([2, 4]);

            editor.insertText("xxx");

            assert.equal(buffer.lineForRow(1), "  xxxvar sort = function(items) {");
            assert.equal(buffer.lineForRow(2), "    xxxif (items.length <= 1) return items;");
            const [cursor1, cursor2] = editor.getCursors();

            assert.ok(isEqual(cursor1.getBufferPosition(), [1, 5]));
            assert.ok(isEqual(cursor2.getBufferPosition(), [2, 7]));
          });
        });
      });

      describe("when there are multiple non-empty selections", () => {
        describe("when the selections are on the same line", () => {
          it("replaces each selection range with the inserted characters", () => {
            editor.setSelectedBufferRanges([
              [
                [0, 4],
                [0, 13],
              ],
              [
                [0, 22],
                [0, 24],
              ],
            ]);
            editor.insertText("x");

            const [cursor1, cursor2] = editor.getCursors();
            const [selection1, selection2] = editor.getSelections();

            assert.ok(isEqual(cursor1.getScreenPosition(), [0, 5]));
            assert.ok(isEqual(cursor2.getScreenPosition(), [0, 15]));
            assert.ok(selection1.isEmpty());
            assert.ok(selection2.isEmpty());

            assert.equal(editor.lineTextForBufferRow(0), "var x = functix () {");
          });
        });

        describe("when the selections are on different lines", () => {
          it("replaces each selection with the given text, clears the selections, and places the cursor at the end of each selection's inserted text", () => {
            editor.setSelectedBufferRanges([
              [
                [1, 0],
                [1, 2],
              ],
              [
                [2, 0],
                [2, 4],
              ],
            ]);

            editor.insertText("xxx");

            assert.equal(buffer.lineForRow(1), "xxxvar sort = function(items) {");
            assert.equal(buffer.lineForRow(2), "xxxif (items.length <= 1) return items;");
            const [selection1, selection2] = editor.getSelections();

            assert.ok(selection1.isEmpty());
            assert.ok(isEqual(selection1.cursor.getBufferPosition(), [1, 3]));
            assert.ok(selection2.isEmpty());
            assert.ok(isEqual(selection2.cursor.getBufferPosition(), [2, 3]));
          });
        });
      });

      describe("when there is a selection that ends on a folded line", () => {
        it("destroys the selection", () => {
          editor.foldBufferRowRange(2, 4);
          editor.setSelectedBufferRange([
            [1, 0],
            [2, 0],
          ]);
          editor.insertText("holy cow");
          assert.ok(!editor.isFoldedAtScreenRow(2));
        });
      });

      describe("when there are ::onWillInsertText and ::onDidInsertText observers", () => {
        beforeEach(() => {
          return editor.setSelectedBufferRange([
            [1, 0],
            [1, 2],
          ]);
        });

        it("notifies the observers when inserting text", (t) => {
          const willInsertSpy = t.mock.fn(() =>
            assert.equal(buffer.lineForRow(1), "  var sort = function(items) {"),
          );

          const didInsertSpy = t.mock.fn(() =>
            assert.equal(buffer.lineForRow(1), "xxxvar sort = function(items) {"),
          );

          editor.onWillInsertText(willInsertSpy);
          editor.onDidInsertText(didInsertSpy);

          assert.ok(editor.insertText("xxx"));
          assert.equal(buffer.lineForRow(1), "xxxvar sort = function(items) {");

          assert.notEqual(willInsertSpy.mock.callCount(), 0);
          assert.notEqual(didInsertSpy.mock.callCount(), 0);

          let options = willInsertSpy.mock.calls.at(-1).arguments[0];
          assert.equal(options.text, "xxx");
          assert.notEqual(options.cancel, undefined);

          options = didInsertSpy.mock.calls.at(-1).arguments[0];
          assert.equal(options.text, "xxx");
        });

        it("cancels text insertion when an ::onWillInsertText observer calls cancel on an event", (t) => {
          const willInsertSpy = t.mock.fn(({ cancel }) => cancel());

          const didInsertSpy = t.mock.fn();

          editor.onWillInsertText(willInsertSpy);
          editor.onDidInsertText(didInsertSpy);

          assert.equal(editor.insertText("xxx"), false);
          assert.equal(buffer.lineForRow(1), "  var sort = function(items) {");

          assert.notEqual(willInsertSpy.mock.callCount(), 0);
          assert.equal(didInsertSpy.mock.callCount(), 0);
        });
      });

      describe("when the undo option is set to 'skip'", () => {
        it("groups the change with the previous change for purposes of undo and redo", () => {
          editor.setSelectedBufferRanges([
            [
              [0, 0],
              [0, 0],
            ],
            [
              [1, 0],
              [1, 0],
            ],
          ]);
          editor.insertText("x");
          editor.insertText("y", { undo: "skip" });
          editor.undo();
          assert.equal(buffer.lineForRow(0), "var quicksort = function () {");
          assert.equal(buffer.lineForRow(1), "  var sort = function(items) {");
        });
      });
    });

    describe(".insertNewline()", () => {
      describe("when there is a single cursor", () => {
        describe("when the cursor is at the beginning of a line", () => {
          it("inserts an empty line before it", () => {
            editor.setCursorScreenPosition({ row: 1, column: 0 });

            editor.insertNewline();

            assert.equal(buffer.lineForRow(1), "");
            assert.ok(
              isEqual(editor.getCursorScreenPosition(), {
                row: 2,
                column: 0,
              }),
            );
          });
        });

        describe("when the cursor is in the middle of a line", () => {
          it("splits the current line to form a new line", () => {
            editor.setCursorScreenPosition({ row: 1, column: 6 });
            const originalLine = buffer.lineForRow(1);
            const lineBelowOriginalLine = buffer.lineForRow(2);

            editor.insertNewline();

            assert.equal(buffer.lineForRow(1), originalLine.slice(0, 6));
            assert.equal(buffer.lineForRow(2), originalLine.slice(6));
            assert.equal(buffer.lineForRow(3), lineBelowOriginalLine);
            assert.ok(
              isEqual(editor.getCursorScreenPosition(), {
                row: 2,
                column: 0,
              }),
            );
          });
        });

        describe("when the cursor is on the end of a line", () => {
          it("inserts an empty line after it", () => {
            editor.setCursorScreenPosition({
              row: 1,
              column: buffer.lineForRow(1).length,
            });

            editor.insertNewline();

            assert.equal(buffer.lineForRow(2), "");
            assert.ok(
              isEqual(editor.getCursorScreenPosition(), {
                row: 2,
                column: 0,
              }),
            );
          });
        });
      });

      describe("when there are multiple cursors", () => {
        describe("when the cursors are on the same line", () => {
          it("breaks the line at the cursor locations", () => {
            editor.setCursorScreenPosition([3, 13]);
            editor.addCursorAtScreenPosition([3, 38]);

            editor.insertNewline();

            assert.equal(editor.lineTextForBufferRow(3), "    var pivot");
            assert.equal(editor.lineTextForBufferRow(4), " = items.shift(), current");
            assert.equal(editor.lineTextForBufferRow(5), ", left = [], right = [];");
            assert.equal(editor.lineTextForBufferRow(6), "    while(items.length > 0) {");

            const [cursor1, cursor2] = editor.getCursors();
            assert.ok(isEqual(cursor1.getBufferPosition(), [4, 0]));
            assert.ok(isEqual(cursor2.getBufferPosition(), [5, 0]));
          });
        });

        describe("when the cursors are on different lines", () => {
          it("inserts newlines at each cursor location", () => {
            editor.setCursorScreenPosition([3, 0]);
            editor.addCursorAtScreenPosition([6, 0]);

            editor.insertText("\n");
            assert.equal(editor.lineTextForBufferRow(3), "");
            assert.equal(
              editor.lineTextForBufferRow(4),
              "    var pivot = items.shift(), current, left = [], right = [];",
            );
            assert.equal(editor.lineTextForBufferRow(5), "    while(items.length > 0) {");
            assert.equal(editor.lineTextForBufferRow(6), "      current = items.shift();");
            assert.equal(editor.lineTextForBufferRow(7), "");
            assert.equal(
              editor.lineTextForBufferRow(8),
              "      current < pivot ? left.push(current) : right.push(current);",
            );
            assert.equal(editor.lineTextForBufferRow(9), "    }");

            const [cursor1, cursor2] = editor.getCursors();
            assert.ok(isEqual(cursor1.getBufferPosition(), [4, 0]));
            assert.ok(isEqual(cursor2.getBufferPosition(), [8, 0]));
          });
        });
      });
    });

    describe(".insertNewlineBelow()", () => {
      describe("when the operation is undone", () => {
        it("places the cursor back at the previous location", () => {
          editor.setCursorBufferPosition([0, 2]);
          editor.insertNewlineBelow();
          assert.ok(isEqual(editor.getCursorBufferPosition(), [1, 0]));
          editor.undo();
          assert.ok(isEqual(editor.getCursorBufferPosition(), [0, 2]));
        });
      });

      it("inserts a newline below the cursor's current line, autoindents it, and moves the cursor to the end of the line", async () => {
        editor.update({ autoIndent: true });
        editor.insertNewlineBelow();
        await languageMode.atTransactionEnd();
        assert.equal(buffer.lineForRow(0), "var quicksort = function () {");
        assert.equal(buffer.lineForRow(1), "  ");
        assert.ok(isEqual(editor.getCursorBufferPosition(), [1, 2]));
      });
    });

    describe(".insertNewlineAbove()", () => {
      describe("when the cursor is on first line", () => {
        it("inserts a newline on the first line and moves the cursor to the first line", () => {
          editor.setCursorBufferPosition([0]);
          editor.insertNewlineAbove();
          assert.ok(isEqual(editor.getCursorBufferPosition(), [0, 0]));
          assert.equal(editor.lineTextForBufferRow(0), "");
          assert.equal(editor.lineTextForBufferRow(1), "var quicksort = function () {");
          assert.equal(editor.buffer.getLineCount(), 14);
        });
      });

      describe("when the cursor is not on the first line", () => {
        it("inserts a newline above the current line and moves the cursor to the inserted line", () => {
          editor.setCursorBufferPosition([3, 4]);
          editor.insertNewlineAbove();
          assert.ok(isEqual(editor.getCursorBufferPosition(), [3, 0]));
          assert.equal(editor.lineTextForBufferRow(3), "");
          assert.equal(
            editor.lineTextForBufferRow(4),
            "    var pivot = items.shift(), current, left = [], right = [];",
          );
          assert.equal(editor.buffer.getLineCount(), 14);

          editor.undo();
          assert.ok(isEqual(editor.getCursorBufferPosition(), [3, 4]));
        });
      });

      it("indents the new line to the correct level when editor.autoIndent is true", () => {
        editor.update({ autoIndent: true });

        editor.setText("  var test");
        editor.setCursorBufferPosition([0, 2]);
        editor.insertNewlineAbove();

        assert.ok(isEqual(editor.getCursorBufferPosition(), [0, 2]));
        assert.equal(editor.lineTextForBufferRow(0), "  ");
        assert.equal(editor.lineTextForBufferRow(1), "  var test");

        editor.setText("\n  var test");
        editor.setCursorBufferPosition([1, 2]);
        editor.insertNewlineAbove();

        assert.ok(isEqual(editor.getCursorBufferPosition(), [1, 2]));
        assert.equal(editor.lineTextForBufferRow(0), "");
        assert.equal(editor.lineTextForBufferRow(1), "  ");
        assert.equal(editor.lineTextForBufferRow(2), "  var test");

        editor.setText("function() {\n}");
        editor.setCursorBufferPosition([1, 1]);
        editor.insertNewlineAbove();

        assert.ok(isEqual(editor.getCursorBufferPosition(), [1, 2]));
        assert.equal(editor.lineTextForBufferRow(0), "function() {");
        assert.equal(editor.lineTextForBufferRow(1), "  ");
        assert.equal(editor.lineTextForBufferRow(2), "}");
      });
    });

    describe(".insertNewLine()", () => {
      describe("when a new line is appended before a closing tag (e.g. by pressing enter before a selection)", () => {
        it("moves the line down and keeps the indentation level the same when editor.autoIndent is true", () => {
          editor.update({ autoIndent: true });
          editor.setCursorBufferPosition([9, 2]);
          editor.insertNewline();
          assert.equal(editor.lineTextForBufferRow(10), "  };");
        });
      });

      describe("when a newline is appended with a trailing closing tag behind the cursor (e.g. by pressing enter in the middel of a line)", () => {
        it("indents the new line to the correct level when editor.autoIndent is true and using a curly-bracket language", () => {
          editor.update({ autoIndent: true });
          lumine.grammars.assignLanguageMode(editor, "source.js");
          editor.setText("var test = () => {\n  return true;};");
          editor.setCursorBufferPosition([1, 14]);
          editor.insertNewline();
          assert.equal(editor.indentationForBufferRow(1), 1);
          assert.equal(editor.indentationForBufferRow(2), 0);
        });

        it("keeps the current indent with the parserless null grammar", () => {
          lumine.grammars.assignLanguageMode(editor, "text.plain.null-grammar");
          editor.update({ autoIndent: true });
          editor.setText("  if true");
          editor.setCursorBufferPosition([0, 8]);
          editor.insertNewline();
          assert.equal(editor.getGrammar(), lumine.grammars.nullGrammar);
          assert.equal(editor.indentationForBufferRow(0), 1);
          assert.equal(editor.indentationForBufferRow(1), 1);
        });

        it("indents the new line to the correct level when editor.autoIndent is true and using an off-side rule language", async () => {
          await lumine.packages.activatePackage("language-python");
          editor.update({ autoIndent: true });
          lumine.grammars.assignLanguageMode(editor, "source.python");
          editor.setText("if True:\n  return Trueelse:\n  return False");
          editor.setCursorBufferPosition([1, 13]);
          editor.insertNewline();
          assert.equal(editor.indentationForBufferRow(1), 1);
          assert.equal(editor.indentationForBufferRow(2), 0);
          assert.equal(editor.indentationForBufferRow(3), 1);
        });
      });

      describe("when a newline follows a continued call in an off-side language", () => {
        it("indents the new line to the correct level when editor.autoIndent is true", async () => {
          await lumine.packages.activatePackage("language-python");
          editor.update({ autoIndent: true });
          lumine.grammars.assignLanguageMode(editor, "source.python");
          editor.setText('print("some%s",\n  "thing")');
          editor.setCursorBufferPosition([1, 10]);
          editor.insertNewline();
          assert.equal(editor.indentationForBufferRow(1), 1);
          assert.equal(editor.indentationForBufferRow(2), 0);
        });
      });
    });

    describe(".backspace()", () => {
      describe("when there is a single cursor", () => {
        let changeScreenRangeHandler = null;

        beforeEach((t) => {
          const selection = editor.getLastSelection();
          changeScreenRangeHandler = t.mock.fn();
          selection.onDidChangeRange(changeScreenRangeHandler);
        });

        describe("when the cursor is on the middle of the line", () => {
          it("removes the character before the cursor", () => {
            editor.setCursorScreenPosition({ row: 1, column: 7 });
            assert.equal(buffer.lineForRow(1), "  var sort = function(items) {");

            editor.backspace();

            const line = buffer.lineForRow(1);
            assert.equal(line, "  var ort = function(items) {");
            assert.ok(
              isEqual(editor.getCursorScreenPosition(), {
                row: 1,
                column: 6,
              }),
            );
            assert.notEqual(changeScreenRangeHandler.mock.callCount(), 0);
          });
        });

        describe("when the cursor is at the beginning of a line", () => {
          it("joins it with the line above", () => {
            const originalLine0 = buffer.lineForRow(0);
            assert.equal(originalLine0, "var quicksort = function () {");
            assert.equal(buffer.lineForRow(1), "  var sort = function(items) {");

            editor.setCursorScreenPosition({ row: 1, column: 0 });
            editor.backspace();

            const line0 = buffer.lineForRow(0);
            const line1 = buffer.lineForRow(1);
            assert.equal(line0, "var quicksort = function () {  var sort = function(items) {");
            assert.equal(line1, "    if (items.length <= 1) return items;");
            assert.ok(isEqual(editor.getCursorScreenPosition(), [0, originalLine0.length]));

            assert.notEqual(changeScreenRangeHandler.mock.callCount(), 0);
          });
        });

        describe("when the cursor is at the first column of the first line", () => {
          it("does nothing, but doesn't raise an error", () => {
            editor.setCursorScreenPosition({ row: 0, column: 0 });
            editor.backspace();
          });
        });

        describe("when the cursor is after a fold", () => {
          it("deletes the folded range", () => {
            editor.foldBufferRange([
              [4, 7],
              [5, 8],
            ]);
            editor.setCursorBufferPosition([5, 8]);
            editor.backspace();

            assert.equal(buffer.lineForRow(4), "    whirrent = items.shift();");
            assert.equal(editor.isFoldedAtBufferRow(4), false);
          });
        });

        describe("when the cursor is in the middle of a line below a fold", () => {
          it("backspaces as normal", () => {
            editor.setCursorScreenPosition([4, 0]);
            editor.foldCurrentRow();
            editor.setCursorScreenPosition([5, 5]);
            editor.backspace();

            assert.equal(buffer.lineForRow(7), "    }");
            assert.equal(
              buffer.lineForRow(8),
              "    eturn sort(left).concat(pivot).concat(sort(right));",
            );
          });
        });

        describe("when the cursor is on a folded screen line", () => {
          it("deletes the contents of the fold before the cursor", () => {
            editor.setCursorBufferPosition([3, 0]);
            editor.foldCurrentRow();
            editor.backspace();

            assert.equal(
              buffer.lineForRow(1),
              "  var sort = function(items)     var pivot = items.shift(), current, left = [], right = [];",
            );
            assert.ok(isEqual(editor.getCursorScreenPosition(), [1, 29]));
          });
        });
      });

      describe("when there are multiple cursors", () => {
        describe("when cursors are on the same line", () => {
          it("removes the characters preceding each cursor", () => {
            editor.setCursorScreenPosition([3, 13]);
            editor.addCursorAtScreenPosition([3, 38]);

            editor.backspace();

            assert.equal(
              editor.lineTextForBufferRow(3),
              "    var pivo = items.shift(), curren, left = [], right = [];",
            );

            const [cursor1, cursor2] = editor.getCursors();
            assert.ok(isEqual(cursor1.getBufferPosition(), [3, 12]));
            assert.ok(isEqual(cursor2.getBufferPosition(), [3, 36]));

            const [selection1, selection2] = editor.getSelections();
            assert.ok(selection1.isEmpty());
            assert.ok(selection2.isEmpty());
          });
        });

        describe("when cursors are on different lines", () => {
          describe("when the cursors are in the middle of their lines", () => {
            it("removes the characters preceding each cursor", () => {
              editor.setCursorScreenPosition([3, 13]);
              editor.addCursorAtScreenPosition([4, 10]);

              editor.backspace();

              assert.equal(
                editor.lineTextForBufferRow(3),
                "    var pivo = items.shift(), current, left = [], right = [];",
              );
              assert.equal(editor.lineTextForBufferRow(4), "    whileitems.length > 0) {");

              const [cursor1, cursor2] = editor.getCursors();
              assert.ok(isEqual(cursor1.getBufferPosition(), [3, 12]));
              assert.ok(isEqual(cursor2.getBufferPosition(), [4, 9]));

              const [selection1, selection2] = editor.getSelections();
              assert.ok(selection1.isEmpty());
              assert.ok(selection2.isEmpty());
            });
          });

          describe("when the cursors are on the first column of their lines", () => {
            it("removes the newlines preceding each cursor", () => {
              editor.setCursorScreenPosition([3, 0]);
              editor.addCursorAtScreenPosition([6, 0]);

              editor.backspace();
              assert.equal(
                editor.lineTextForBufferRow(2),
                "    if (items.length <= 1) return items;    var pivot = items.shift(), current, left = [], right = [];",
              );
              assert.equal(editor.lineTextForBufferRow(3), "    while(items.length > 0) {");
              assert.equal(
                editor.lineTextForBufferRow(4),
                "      current = items.shift();      current < pivot ? left.push(current) : right.push(current);",
              );
              assert.equal(editor.lineTextForBufferRow(5), "    }");

              const [cursor1, cursor2] = editor.getCursors();
              assert.ok(isEqual(cursor1.getBufferPosition(), [2, 40]));
              assert.ok(isEqual(cursor2.getBufferPosition(), [4, 30]));
            });
          });
        });
      });

      describe("when there is a single selection", () => {
        it("deletes the selection, but not the character before it", () => {
          editor.setSelectedBufferRange([
            [0, 5],
            [0, 9],
          ]);
          editor.backspace();
          assert.equal(editor.buffer.lineForRow(0), "var qsort = function () {");
        });

        describe("when the selection ends on a folded line", () => {
          it("preserves the fold", () => {
            editor.setSelectedBufferRange([
              [3, 0],
              [4, 0],
            ]);
            editor.foldBufferRow(4);
            editor.backspace();

            assert.equal(buffer.lineForRow(3), "    while(items.length > 0) {");
            assert.equal(editor.isFoldedAtScreenRow(3), true);
          });
        });
      });

      describe("when there are multiple selections", () => {
        it("removes all selected text", () => {
          editor.setSelectedBufferRanges([
            [
              [0, 4],
              [0, 13],
            ],
            [
              [0, 16],
              [0, 24],
            ],
          ]);
          editor.backspace();
          assert.equal(editor.lineTextForBufferRow(0), "var  =  () {");
        });
      });
    });

    describe(".deleteToPreviousWordBoundary()", () => {
      describe("when no text is selected", () => {
        it("deletes to the previous word boundary", () => {
          editor.setCursorBufferPosition([0, 16]);
          editor.addCursorAtBufferPosition([1, 21]);
          const [cursor1, cursor2] = editor.getCursors();

          editor.deleteToPreviousWordBoundary();
          assert.equal(buffer.lineForRow(0), "var quicksort =function () {");
          assert.equal(buffer.lineForRow(1), "  var sort = (items) {");
          assert.ok(isEqual(cursor1.getBufferPosition(), [0, 15]));
          assert.ok(isEqual(cursor2.getBufferPosition(), [1, 13]));

          editor.deleteToPreviousWordBoundary();
          assert.equal(buffer.lineForRow(0), "var quicksort function () {");
          assert.equal(buffer.lineForRow(1), "  var sort =(items) {");
          assert.ok(isEqual(cursor1.getBufferPosition(), [0, 14]));
          assert.ok(isEqual(cursor2.getBufferPosition(), [1, 12]));
        });
      });

      describe("when text is selected", () => {
        it("deletes only selected text", () => {
          editor.setSelectedBufferRange([
            [1, 24],
            [1, 27],
          ]);
          editor.deleteToPreviousWordBoundary();
          assert.equal(buffer.lineForRow(1), "  var sort = function(it) {");
        });
      });
    });

    describe(".deleteToNextWordBoundary()", () => {
      describe("when no text is selected", () => {
        it("deletes to the next word boundary", () => {
          editor.setCursorBufferPosition([0, 15]);
          editor.addCursorAtBufferPosition([1, 24]);
          const [cursor1, cursor2] = editor.getCursors();

          editor.deleteToNextWordBoundary();
          assert.equal(buffer.lineForRow(0), "var quicksort =function () {");
          assert.equal(buffer.lineForRow(1), "  var sort = function(it) {");
          assert.ok(isEqual(cursor1.getBufferPosition(), [0, 15]));
          assert.ok(isEqual(cursor2.getBufferPosition(), [1, 24]));

          editor.deleteToNextWordBoundary();
          assert.equal(buffer.lineForRow(0), "var quicksort = () {");
          assert.equal(buffer.lineForRow(1), "  var sort = function(it {");
          assert.ok(isEqual(cursor1.getBufferPosition(), [0, 15]));
          assert.ok(isEqual(cursor2.getBufferPosition(), [1, 24]));

          editor.deleteToNextWordBoundary();
          assert.equal(buffer.lineForRow(0), "var quicksort =() {");
          assert.equal(buffer.lineForRow(1), "  var sort = function(it{");
          assert.ok(isEqual(cursor1.getBufferPosition(), [0, 15]));
          assert.ok(isEqual(cursor2.getBufferPosition(), [1, 24]));
        });
      });

      describe("when text is selected", () => {
        it("deletes only selected text", () => {
          editor.setSelectedBufferRange([
            [1, 24],
            [1, 27],
          ]);
          editor.deleteToNextWordBoundary();
          assert.equal(buffer.lineForRow(1), "  var sort = function(it) {");
        });
      });
    });

    describe(".deleteToBeginningOfWord()", () => {
      describe("when no text is selected", () => {
        it("deletes all text between the cursor and the beginning of the word", () => {
          editor.setCursorBufferPosition([1, 24]);
          editor.addCursorAtBufferPosition([3, 5]);
          const [cursor1, cursor2] = editor.getCursors();

          editor.deleteToBeginningOfWord();
          assert.equal(buffer.lineForRow(1), "  var sort = function(ems) {");
          assert.equal(
            buffer.lineForRow(3),
            "    ar pivot = items.shift(), current, left = [], right = [];",
          );
          assert.ok(isEqual(cursor1.getBufferPosition(), [1, 22]));
          assert.ok(isEqual(cursor2.getBufferPosition(), [3, 4]));

          editor.deleteToBeginningOfWord();
          assert.equal(buffer.lineForRow(1), "  var sort = functionems) {");
          assert.equal(
            buffer.lineForRow(2),
            "    if (items.length <= 1) return itemsar pivot = items.shift(), current, left = [], right = [];",
          );
          assert.ok(isEqual(cursor1.getBufferPosition(), [1, 21]));
          assert.ok(isEqual(cursor2.getBufferPosition(), [2, 39]));

          editor.deleteToBeginningOfWord();
          assert.equal(buffer.lineForRow(1), "  var sort = ems) {");
          assert.equal(
            buffer.lineForRow(2),
            "    if (items.length <= 1) return ar pivot = items.shift(), current, left = [], right = [];",
          );
          assert.ok(isEqual(cursor1.getBufferPosition(), [1, 13]));
          assert.ok(isEqual(cursor2.getBufferPosition(), [2, 34]));

          editor.setText("  var sort");
          editor.setCursorBufferPosition([0, 2]);
          editor.deleteToBeginningOfWord();
          assert.equal(buffer.lineForRow(0), "var sort");
        });
      });

      describe("when text is selected", () => {
        it("deletes only selected text", () => {
          editor.setSelectedBufferRanges([
            [
              [1, 24],
              [1, 27],
            ],
            [
              [2, 0],
              [2, 4],
            ],
          ]);
          editor.deleteToBeginningOfWord();
          assert.equal(buffer.lineForRow(1), "  var sort = function(it) {");
          assert.equal(buffer.lineForRow(2), "if (items.length <= 1) return items;");
        });
      });
    });

    describe(".deleteToEndOfLine()", () => {
      describe("when no text is selected", () => {
        it("deletes all text between the cursor and the end of the line", () => {
          editor.setCursorBufferPosition([1, 24]);
          editor.addCursorAtBufferPosition([2, 5]);
          const [cursor1, cursor2] = editor.getCursors();

          editor.deleteToEndOfLine();
          assert.equal(buffer.lineForRow(1), "  var sort = function(it");
          assert.equal(buffer.lineForRow(2), "    i");
          assert.ok(isEqual(cursor1.getBufferPosition(), [1, 24]));
          assert.ok(isEqual(cursor2.getBufferPosition(), [2, 5]));
        });

        describe("when at the end of the line", () => {
          it("deletes the next newline", () => {
            editor.setCursorBufferPosition([1, 30]);
            editor.deleteToEndOfLine();
            assert.equal(
              buffer.lineForRow(1),
              "  var sort = function(items) {    if (items.length <= 1) return items;",
            );
          });
        });
      });

      describe("when text is selected", () => {
        it("deletes only the text in the selection", () => {
          editor.setSelectedBufferRanges([
            [
              [1, 24],
              [1, 27],
            ],
            [
              [2, 0],
              [2, 4],
            ],
          ]);
          editor.deleteToEndOfLine();
          assert.equal(buffer.lineForRow(1), "  var sort = function(it) {");
          assert.equal(buffer.lineForRow(2), "if (items.length <= 1) return items;");
        });
      });
    });

    describe(".deleteToBeginningOfLine()", () => {
      describe("when no text is selected", () => {
        it("deletes all text between the cursor and the beginning of the line", () => {
          editor.setCursorBufferPosition([1, 24]);
          editor.addCursorAtBufferPosition([2, 5]);
          const [cursor1, cursor2] = editor.getCursors();

          editor.deleteToBeginningOfLine();
          assert.equal(buffer.lineForRow(1), "ems) {");
          assert.equal(buffer.lineForRow(2), "f (items.length <= 1) return items;");
          assert.ok(isEqual(cursor1.getBufferPosition(), [1, 0]));
          assert.ok(isEqual(cursor2.getBufferPosition(), [2, 0]));
        });

        describe("when at the beginning of the line", () => {
          it("deletes the newline", () => {
            editor.setCursorBufferPosition([2]);
            editor.deleteToBeginningOfLine();
            assert.equal(
              buffer.lineForRow(1),
              "  var sort = function(items) {    if (items.length <= 1) return items;",
            );
          });
        });
      });

      describe("when text is selected", () => {
        it("still deletes all text to beginning of the line", () => {
          editor.setSelectedBufferRanges([
            [
              [1, 24],
              [1, 27],
            ],
            [
              [2, 0],
              [2, 4],
            ],
          ]);
          editor.deleteToBeginningOfLine();
          assert.equal(buffer.lineForRow(1), "ems) {");
          assert.equal(buffer.lineForRow(2), "    if (items.length <= 1) return items;");
        });
      });
    });

    describe(".delete()", () => {
      describe("when there is a single cursor", () => {
        describe("when the cursor is on the middle of a line", () => {
          it("deletes the character following the cursor", () => {
            editor.setCursorScreenPosition([1, 6]);
            editor.delete();
            assert.equal(buffer.lineForRow(1), "  var ort = function(items) {");
          });
        });

        describe("when the cursor is on the end of a line", () => {
          it("joins the line with the following line", () => {
            editor.setCursorScreenPosition([1, buffer.lineForRow(1).length]);
            editor.delete();
            assert.equal(
              buffer.lineForRow(1),
              "  var sort = function(items) {    if (items.length <= 1) return items;",
            );
          });
        });

        describe("when the cursor is on the last column of the last line", () => {
          it("does nothing, but doesn't raise an error", () => {
            editor.setCursorScreenPosition([12, buffer.lineForRow(12).length]);
            editor.delete();
            assert.equal(buffer.lineForRow(12), "};");
          });
        });

        describe("when the cursor is before a fold", () => {
          it("only deletes the lines inside the fold", () => {
            editor.foldBufferRange([
              [3, 6],
              [4, 8],
            ]);
            editor.setCursorScreenPosition([3, 6]);
            const cursorPositionBefore = editor.getCursorScreenPosition();

            editor.delete();

            assert.equal(buffer.lineForRow(3), "    vae(items.length > 0) {");
            assert.equal(buffer.lineForRow(4), "      current = items.shift();");
            assert.ok(isEqual(editor.getCursorScreenPosition(), cursorPositionBefore));
          });
        });

        describe("when the cursor is in the middle a line above a fold", () => {
          it("deletes as normal", () => {
            editor.foldBufferRow(4);
            editor.setCursorScreenPosition([3, 4]);
            editor.delete();

            assert.equal(
              buffer.lineForRow(3),
              "    ar pivot = items.shift(), current, left = [], right = [];",
            );
            assert.equal(editor.isFoldedAtScreenRow(4), true);
            assert.ok(isEqual(editor.getCursorScreenPosition(), [3, 4]));
          });
        });

        describe("when the cursor is inside a fold", () => {
          it("removes the folded content after the cursor", () => {
            editor.foldBufferRange([
              [2, 6],
              [6, 21],
            ]);
            editor.setCursorBufferPosition([4, 9]);

            editor.delete();

            assert.equal(buffer.lineForRow(2), "    if (items.length <= 1) return items;");
            assert.equal(
              buffer.lineForRow(3),
              "    var pivot = items.shift(), current, left = [], right = [];",
            );
            assert.equal(
              buffer.lineForRow(4),
              "    while ? left.push(current) : right.push(current);",
            );
            assert.equal(buffer.lineForRow(5), "    }");
            assert.ok(isEqual(editor.getCursorBufferPosition(), [4, 9]));
          });
        });
      });

      describe("when there are multiple cursors", () => {
        describe("when cursors are on the same line", () => {
          it("removes the characters following each cursor", () => {
            editor.setCursorScreenPosition([3, 13]);
            editor.addCursorAtScreenPosition([3, 38]);

            editor.delete();

            assert.equal(
              editor.lineTextForBufferRow(3),
              "    var pivot= items.shift(), current left = [], right = [];",
            );

            const [cursor1, cursor2] = editor.getCursors();
            assert.ok(isEqual(cursor1.getBufferPosition(), [3, 13]));
            assert.ok(isEqual(cursor2.getBufferPosition(), [3, 37]));

            const [selection1, selection2] = editor.getSelections();
            assert.ok(selection1.isEmpty());
            assert.ok(selection2.isEmpty());
          });
        });

        describe("when cursors are on different lines", () => {
          describe("when the cursors are in the middle of the lines", () => {
            it("removes the characters following each cursor", () => {
              editor.setCursorScreenPosition([3, 13]);
              editor.addCursorAtScreenPosition([4, 10]);

              editor.delete();

              assert.equal(
                editor.lineTextForBufferRow(3),
                "    var pivot= items.shift(), current, left = [], right = [];",
              );
              assert.equal(editor.lineTextForBufferRow(4), "    while(tems.length > 0) {");

              const [cursor1, cursor2] = editor.getCursors();
              assert.ok(isEqual(cursor1.getBufferPosition(), [3, 13]));
              assert.ok(isEqual(cursor2.getBufferPosition(), [4, 10]));

              const [selection1, selection2] = editor.getSelections();
              assert.ok(selection1.isEmpty());
              assert.ok(selection2.isEmpty());
            });
          });

          describe("when the cursors are at the end of their lines", () => {
            it("removes the newlines following each cursor", () => {
              editor.setCursorScreenPosition([0, 29]);
              editor.addCursorAtScreenPosition([1, 30]);

              editor.delete();

              assert.equal(
                editor.lineTextForBufferRow(0),
                "var quicksort = function () {  var sort = function(items) {    if (items.length <= 1) return items;",
              );

              const [cursor1, cursor2] = editor.getCursors();
              assert.ok(isEqual(cursor1.getBufferPosition(), [0, 29]));
              assert.ok(isEqual(cursor2.getBufferPosition(), [0, 59]));
            });
          });
        });
      });

      describe("when there is a single selection", () => {
        it("deletes the selection, but not the character following it", () => {
          editor.setSelectedBufferRanges([
            [
              [1, 24],
              [1, 27],
            ],
            [
              [2, 0],
              [2, 4],
            ],
          ]);
          editor.delete();
          assert.equal(buffer.lineForRow(1), "  var sort = function(it) {");
          assert.equal(buffer.lineForRow(2), "if (items.length <= 1) return items;");
          assert.ok(editor.getLastSelection().isEmpty());
        });
      });

      describe("when there are multiple selections", () => {
        describe("when selections are on the same line", () => {
          it("removes all selected text", () => {
            editor.setSelectedBufferRanges([
              [
                [0, 4],
                [0, 13],
              ],
              [
                [0, 16],
                [0, 24],
              ],
            ]);
            editor.delete();
            assert.equal(editor.lineTextForBufferRow(0), "var  =  () {");
          });
        });
      });
    });

    describe(".deleteToEndOfWord()", () => {
      describe("when no text is selected", () => {
        it("deletes to the end of the word", () => {
          editor.setCursorBufferPosition([1, 24]);
          editor.addCursorAtBufferPosition([2, 5]);
          const [cursor1, cursor2] = editor.getCursors();

          editor.deleteToEndOfWord();
          assert.equal(buffer.lineForRow(1), "  var sort = function(it) {");
          assert.equal(buffer.lineForRow(2), "    i (items.length <= 1) return items;");
          assert.ok(isEqual(cursor1.getBufferPosition(), [1, 24]));
          assert.ok(isEqual(cursor2.getBufferPosition(), [2, 5]));

          editor.deleteToEndOfWord();
          assert.equal(buffer.lineForRow(1), "  var sort = function(it {");
          assert.equal(buffer.lineForRow(2), "    iitems.length <= 1) return items;");
          assert.ok(isEqual(cursor1.getBufferPosition(), [1, 24]));
          assert.ok(isEqual(cursor2.getBufferPosition(), [2, 5]));
        });
      });

      describe("when text is selected", () => {
        it("deletes only selected text", () => {
          editor.setSelectedBufferRange([
            [1, 24],
            [1, 27],
          ]);
          editor.deleteToEndOfWord();
          assert.equal(buffer.lineForRow(1), "  var sort = function(it) {");
        });
      });
    });

    describe(".indent()", () => {
      describe("when the selection is empty", () => {
        describe("when autoIndent is disabled", () => {
          describe("if 'softTabs' is true (the default)", () => {
            it("inserts 'tabLength' spaces into the buffer", () => {
              const tabRegex = new RegExp(`^[ ]{${editor.getTabLength()}}`);
              assert.doesNotMatch(buffer.lineForRow(0), tabRegex);
              editor.indent();
              assert.match(buffer.lineForRow(0), tabRegex);
            });

            it("respects the tab stops when cursor is in the middle of a tab", () => {
              editor.setTabLength(4);
              buffer.insert([12, 2], "\n ");
              editor.setCursorBufferPosition([13, 1]);
              editor.indent();
              assert.match(buffer.lineForRow(13), /^\s+$/);
              assert.equal(buffer.lineForRow(13).length, 4);
              assert.ok(isEqual(editor.getCursorBufferPosition(), [13, 4]));

              buffer.insert([13, 0], "  ");
              editor.setCursorBufferPosition([13, 6]);
              editor.indent();
              assert.equal(buffer.lineForRow(13).length, 8);
            });
          });

          describe("if 'softTabs' is false", () => {
            it("insert a \t into the buffer", () => {
              editor.setSoftTabs(false);
              assert.doesNotMatch(buffer.lineForRow(0), /^\t/);
              editor.indent();
              assert.match(buffer.lineForRow(0), /^\t/);
            });
          });
        });

        describe("when autoIndent is enabled", () => {
          describe("when the cursor's column is less than the suggested level of indentation", () => {
            describe("when 'softTabs' is true (the default)", () => {
              it("moves the cursor to the end of the leading whitespace and inserts enough whitespace to bring the line to the suggested level of indentation", () => {
                buffer.insert([5, 0], "  \n");
                editor.setCursorBufferPosition([5, 0]);
                editor.indent({ autoIndent: true });
                assert.match(buffer.lineForRow(5), /^\s+$/);
                assert.equal(buffer.lineForRow(5).length, 6);
                assert.ok(isEqual(editor.getCursorBufferPosition(), [5, 6]));
              });

              it("respects the tab stops when cursor is in the middle of a tab", () => {
                editor.setTabLength(4);
                buffer.insert([12, 2], "\n ");
                editor.setCursorBufferPosition([13, 1]);
                editor.indent({ autoIndent: true });
                assert.match(buffer.lineForRow(13), /^\s+$/);
                assert.equal(buffer.lineForRow(13).length, 4);
                assert.ok(isEqual(editor.getCursorBufferPosition(), [13, 4]));

                buffer.insert([13, 0], "  ");
                editor.setCursorBufferPosition([13, 6]);
                editor.indent({ autoIndent: true });
                assert.equal(buffer.lineForRow(13).length, 8);
              });
            });

            describe("when 'softTabs' is false", () => {
              it("moves the cursor to the end of the leading whitespace and inserts enough tabs to bring the line to the suggested level of indentation", () => {
                convertToHardTabs(buffer);
                editor.setSoftTabs(false);
                buffer.insert([5, 0], "\t\n");
                editor.setCursorBufferPosition([5, 0]);
                editor.indent({ autoIndent: true });
                assert.match(buffer.lineForRow(5), /^\t\t\t$/);
                assert.ok(isEqual(editor.getCursorBufferPosition(), [5, 3]));
              });

              describe("when the difference between the suggested level of indentation and the current level of indentation is greater than 0 but less than 1", () => {
                it("inserts one tab", () => {
                  editor.setSoftTabs(false);
                  buffer.setText(" \ntest");
                  editor.setCursorBufferPosition([1, 0]);

                  editor.indent({ autoIndent: true });
                  assert.equal(buffer.lineForRow(1), "\ttest");
                  assert.ok(isEqual(editor.getCursorBufferPosition(), [1, 1]));
                });
              });
            });
          });

          describe("when the line's indent level is greater than the suggested level of indentation", () => {
            describe("when 'softTabs' is true (the default)", () => {
              it("moves the cursor to the end of the leading whitespace and inserts 'tabLength' spaces into the buffer", () => {
                buffer.insert([7, 0], "      \n");
                editor.setCursorBufferPosition([7, 2]);
                editor.indent({ autoIndent: true });
                assert.match(buffer.lineForRow(7), /^\s+$/);
                assert.equal(buffer.lineForRow(7).length, 8);
                assert.ok(isEqual(editor.getCursorBufferPosition(), [7, 8]));
              });
            });

            describe("when 'softTabs' is false", () => {
              it("moves the cursor to the end of the leading whitespace and inserts \t into the buffer", () => {
                convertToHardTabs(buffer);
                editor.setSoftTabs(false);
                buffer.insert([7, 0], "\t\t\t\n");
                editor.setCursorBufferPosition([7, 1]);
                editor.indent({ autoIndent: true });
                assert.match(buffer.lineForRow(7), /^\t\t\t\t$/);
                assert.ok(isEqual(editor.getCursorBufferPosition(), [7, 4]));
              });
            });
          });
        });
      });

      describe("when the selection is not empty", () => {
        it("indents the selected lines", (t) => {
          editor.setSelectedBufferRange([
            [0, 0],
            [10, 0],
          ]);
          const selection = editor.getLastSelection();
          t.mock.method(selection, "indentSelectedRows", () => {});
          editor.indent();
          assert.notEqual(selection.indentSelectedRows.mock.callCount(), 0);
        });
      });

      describe("if editor.softTabs is false", () => {
        it("inserts a tab character into the buffer", () => {
          editor.setSoftTabs(false);
          assert.doesNotMatch(buffer.lineForRow(0), /^\t/);
          editor.indent();
          assert.match(buffer.lineForRow(0), /^\t/);
          assert.ok(isEqual(editor.getCursorBufferPosition(), [0, 1]));
          assert.ok(isEqual(editor.getCursorScreenPosition(), [0, editor.getTabLength()]));

          editor.indent();
          assert.match(buffer.lineForRow(0), /^\t\t/);
          assert.ok(isEqual(editor.getCursorBufferPosition(), [0, 2]));
          assert.ok(isEqual(editor.getCursorScreenPosition(), [0, editor.getTabLength() * 2]));
        });
      });
    });

    describe("clipboard operations", () => {
      describe(".cutSelectedText()", () => {
        it("removes the selected text from the buffer and places it on the clipboard", () => {
          editor.setSelectedBufferRanges([
            [
              [0, 4],
              [0, 13],
            ],
            [
              [1, 6],
              [1, 10],
            ],
          ]);
          editor.cutSelectedText();
          assert.equal(buffer.lineForRow(0), "var  = function () {");
          assert.equal(buffer.lineForRow(1), "  var  = function(items) {");
          assert.equal(clipboardBridge.readText(), ["quicksort", "sort"].join(os.EOL));
        });

        describe("when no text is selected", () => {
          beforeEach(() => {
            return editor.setSelectedBufferRanges([
              [
                [0, 0],
                [0, 0],
              ],
              [
                [5, 0],
                [5, 0],
              ],
            ]);
          });

          it("cuts the lines on which there are cursors", () => {
            editor.cutSelectedText();
            assert.equal(buffer.getLineCount(), 11);
            assert.equal(buffer.lineForRow(1), "    if (items.length <= 1) return items;");
            assert.equal(
              buffer.lineForRow(4),
              "      current < pivot ? left.push(current) : right.push(current);",
            );

            assert.ok(
              isEqual(
                lumine.clipboard.read(),
                ["var quicksort = function () {", "", "      current = items.shift();", ""].join(
                  os.EOL,
                ),
              ),
            );
          });
        });

        describe("when many selections get added in shuffle order", () => {
          it("cuts them in order", () => {
            editor.setSelectedBufferRanges([
              [
                [2, 8],
                [2, 13],
              ],
              [
                [0, 4],
                [0, 13],
              ],
              [
                [1, 6],
                [1, 10],
              ],
            ]);
            editor.cutSelectedText();
            assert.ok(
              isEqual(lumine.clipboard.read(), ["quicksort", "sort", "items"].join(os.EOL)),
            );
          });
        });
      });

      describe(".cutToEndOfLine()", () => {
        describe("when soft wrap is on", () => {
          it("cuts up to the end of the line", () => {
            editor.setSoftWrapped(true);
            editor.setDefaultCharWidth(1);
            editor.setEditorWidthInChars(25);
            editor.setCursorScreenPosition([2, 6]);
            editor.cutToEndOfLine();
            assert.equal(editor.lineTextForScreenRow(2), "  var  function(items) {");
          });
        });

        describe("when soft wrap is off", () => {
          describe("when nothing is selected", () => {
            it("cuts up to the end of the line", () => {
              editor.setCursorBufferPosition([2, 20]);
              editor.addCursorAtBufferPosition([3, 20]);
              editor.cutToEndOfLine();
              assert.equal(buffer.lineForRow(2), "    if (items.length");
              assert.equal(buffer.lineForRow(3), "    var pivot = item");
              assert.equal(
                lumine.clipboard.read(),
                ` <= 1) return items;${os.EOL}s.shift(), current, left = [], right = [];`,
              );
            });
          });

          describe("when text is selected", () => {
            it("only cuts the selected text, not to the end of the line", () => {
              editor.setSelectedBufferRanges([
                [
                  [2, 20],
                  [2, 30],
                ],
                [
                  [3, 20],
                  [3, 20],
                ],
              ]);
              editor.cutToEndOfLine();
              assert.equal(buffer.lineForRow(2), "    if (items.lengthurn items;");
              assert.equal(buffer.lineForRow(3), "    var pivot = item");
              assert.equal(
                lumine.clipboard.read(),
                ` <= 1) ret${os.EOL}s.shift(), current, left = [], right = [];`,
              );
            });
          });
        });
      });

      describe(".cutToEndOfBufferLine()", () => {
        beforeEach(() => {
          editor.setSoftWrapped(true);
          editor.setEditorWidthInChars(10);
        });

        describe("when nothing is selected", () => {
          it("cuts up to the end of the buffer line", () => {
            editor.setCursorBufferPosition([2, 20]);
            editor.addCursorAtBufferPosition([3, 20]);
            editor.cutToEndOfBufferLine();
            assert.equal(buffer.lineForRow(2), "    if (items.length");
            assert.equal(buffer.lineForRow(3), "    var pivot = item");
            assert.equal(
              lumine.clipboard.read(),
              ` <= 1) return items;${os.EOL}s.shift(), current, left = [], right = [];`,
            );
          });
        });

        describe("when text is selected", () => {
          it("only cuts the selected text, not to the end of the buffer line", () => {
            editor.setSelectedBufferRanges([
              [
                [2, 20],
                [2, 30],
              ],
              [
                [3, 20],
                [3, 20],
              ],
            ]);
            editor.cutToEndOfBufferLine();
            assert.equal(buffer.lineForRow(2), "    if (items.lengthurn items;");
            assert.equal(buffer.lineForRow(3), "    var pivot = item");
            assert.equal(
              lumine.clipboard.read(),
              ` <= 1) ret${os.EOL}s.shift(), current, left = [], right = [];`,
            );
          });
        });
      });

      describe(".copySelectedText()", () => {
        it("copies selected text onto the clipboard", () => {
          editor.setSelectedBufferRanges([
            [
              [0, 4],
              [0, 13],
            ],
            [
              [1, 6],
              [1, 10],
            ],
            [
              [2, 8],
              [2, 13],
            ],
          ]);
          editor.copySelectedText();

          assert.equal(buffer.lineForRow(0), "var quicksort = function () {");
          assert.equal(buffer.lineForRow(1), "  var sort = function(items) {");
          assert.equal(buffer.lineForRow(2), "    if (items.length <= 1) return items;");
          assert.equal(clipboardBridge.readText(), ["quicksort", "sort", "items"].join(os.EOL));
          assert.ok(isEqual(lumine.clipboard.read(), ["quicksort", "sort", "items"].join(os.EOL)));
        });

        describe("when no text is selected", () => {
          beforeEach(() => {
            editor.setSelectedBufferRanges([
              [
                [1, 5],
                [1, 5],
              ],
              [
                [5, 8],
                [5, 8],
              ],
            ]);
          });

          it("copies the lines on which there are cursors", () => {
            editor.copySelectedText();
            assert.ok(
              isEqual(
                lumine.clipboard.read(),
                [
                  `  var sort = function(items) {${os.EOL}`,
                  `      current = items.shift();${os.EOL}`,
                ].join(os.EOL),
              ),
            );
            assert.ok(
              isEqual(editor.getSelectedBufferRanges(), [
                [
                  [1, 5],
                  [1, 5],
                ],
                [
                  [5, 8],
                  [5, 8],
                ],
              ]),
            );
          });
        });

        describe("when many selections get added in shuffle order", () => {
          it("copies them in order", () => {
            editor.setSelectedBufferRanges([
              [
                [2, 8],
                [2, 13],
              ],
              [
                [0, 4],
                [0, 13],
              ],
              [
                [1, 6],
                [1, 10],
              ],
            ]);
            editor.copySelectedText();
            assert.ok(
              isEqual(lumine.clipboard.read(), ["quicksort", "sort", "items"].join(os.EOL)),
            );
          });
        });
      });

      describe(".copyOnlySelectedText()", () => {
        describe("when thee are multiple selections", () => {
          it("copies selected text onto the clipboard", () => {
            editor.setSelectedBufferRanges([
              [
                [0, 4],
                [0, 13],
              ],
              [
                [1, 6],
                [1, 10],
              ],
              [
                [2, 8],
                [2, 13],
              ],
            ]);

            editor.copyOnlySelectedText();
            assert.equal(buffer.lineForRow(0), "var quicksort = function () {");
            assert.equal(buffer.lineForRow(1), "  var sort = function(items) {");
            assert.equal(buffer.lineForRow(2), "    if (items.length <= 1) return items;");
            assert.equal(clipboardBridge.readText(), ["quicksort", "sort", "items"].join(os.EOL));
            assert.ok(
              isEqual(lumine.clipboard.read(), ["quicksort", "sort", "items"].join(os.EOL)),
            );
          });
        });

        describe("when no text is selected", () => {
          it("does not copy anything", () => {
            editor.setCursorBufferPosition([1, 5]);
            editor.copyOnlySelectedText();
            assert.deepEqual(lumine.clipboard.read(), "initial clipboard content");
          });
        });
      });

      describe(".pasteText()", () => {
        it("pastes text into the buffer", () => {
          editor.setSelectedBufferRanges([
            [
              [0, 4],
              [0, 13],
            ],
            [
              [1, 6],
              [1, 10],
            ],
          ]);
          lumine.clipboard.write("first");
          editor.pasteText();
          assert.equal(editor.lineTextForBufferRow(0), "var first = function () {");
          assert.equal(editor.lineTextForBufferRow(1), "  var first = function(items) {");
        });

        it("notifies ::onWillInsertText observers", () => {
          const insertedStrings = [];
          editor.onWillInsertText(function ({ text, cancel }) {
            insertedStrings.push(text);
            cancel();
          });

          lumine.clipboard.write("hello");
          editor.pasteText();

          assert.ok(isEqual(insertedStrings, ["hello"]));
        });

        it("notifies ::onDidInsertText observers", () => {
          const insertedStrings = [];
          editor.onDidInsertText(({ text, range: _range }) => insertedStrings.push(text));

          lumine.clipboard.write("hello");
          editor.pasteText();

          assert.ok(isEqual(insertedStrings, ["hello"]));
        });

        describe("when `autoIndentOnPaste` is true", () => {
          beforeEach(() => {
            return editor.update({ autoIndentOnPaste: true });
          });

          describe("when pasting multiple lines before any non-whitespace characters", () => {
            it("auto-indents the lines spanned by the pasted text, based on the first pasted line", () => {
              lumine.clipboard.write("a(x);\n  b(x);\n    c(x);\n", {
                indentBasis: 0,
              });
              editor.setCursorBufferPosition([5, 0]);
              editor.pasteText();

              // Adjust the indentation of the pasted lines while preserving
              // their indentation relative to each other. Also preserve the
              // indentation of the following line.
              assert.equal(editor.lineTextForBufferRow(5), "      a(x);");
              assert.equal(editor.lineTextForBufferRow(6), "        b(x);");
              assert.equal(editor.lineTextForBufferRow(7), "          c(x);");
              assert.equal(editor.lineTextForBufferRow(8), "      current = items.shift();");
            });

            it("auto-indents lines with a mix of hard tabs and spaces without removing spaces", () => {
              editor.setSoftTabs(false);
              assert.equal(editor.indentationForBufferRow(5), 3);

              lumine.clipboard.write("/**\n\t * testing\n\t * indent\n\t **/\n", {
                indentBasis: 1,
              });
              editor.setCursorBufferPosition([5, 0]);
              editor.pasteText();

              // Do not lose the alignment spaces
              assert.equal(editor.lineTextForBufferRow(5), "\t\t\t/**");
              assert.equal(editor.lineTextForBufferRow(6), "\t\t\t * testing");
              assert.equal(editor.lineTextForBufferRow(7), "\t\t\t * indent");
              assert.equal(editor.lineTextForBufferRow(8), "\t\t\t **/");
            });
          });

          describe("when pasting line(s) above a closing brace", () => {
            it("auto-indents based on the pasted line(s) only", async () => {
              lumine.clipboard.write("a(x);\n  b(x);\n    c(x);\n", {
                indentBasis: 0,
              });
              editor.setCursorBufferPosition([7, 0]);
              editor.pasteText();
              await languageMode.atTransactionEnd();

              assert.equal(editor.lineTextForBufferRow(7), "      a(x);");
              assert.equal(editor.lineTextForBufferRow(8), "        b(x);");
              assert.equal(editor.lineTextForBufferRow(9), "          c(x);");
              assert.equal(editor.lineTextForBufferRow(10), "    }");
            });
          });

          describe("when pasting a line of text without line ending", () => {
            it("does not auto-indent the text", () => {
              lumine.clipboard.write("a(x);", { indentBasis: 0 });
              editor.setCursorBufferPosition([5, 0]);
              editor.pasteText();

              assert.equal(editor.lineTextForBufferRow(5), "a(x);      current = items.shift();");
              assert.equal(
                editor.lineTextForBufferRow(6),
                "      current < pivot ? left.push(current) : right.push(current);",
              );
            });
          });

          describe("when pasting on a line after non-whitespace characters", () => {
            it("does not auto-indent the affected line", () => {
              // Before the paste, the indentation is non-standard.
              editor.setText(dedent`\
                if (x) {
                    y();
                }\
              `);

              lumine.clipboard.write(" z();\n h();");
              editor.setCursorBufferPosition([1, Infinity]);

              // The indentation of the non-standard line is unchanged.
              editor.pasteText();
              assert.equal(editor.lineTextForBufferRow(1), "    y(); z();");
              assert.equal(editor.lineTextForBufferRow(2), " h();");
            });
          });
        });

        describe("when `autoIndentOnPaste` is false", () => {
          beforeEach(() => {
            return editor.update({ autoIndentOnPaste: false });
          });

          describe("when the cursor is indented further than the original copied text", () => {
            it("increases the indentation of the copied lines to match", () => {
              editor.setSelectedBufferRange([
                [1, 2],
                [3, 0],
              ]);
              editor.copySelectedText();

              editor.setCursorBufferPosition([5, 6]);
              editor.pasteText();

              assert.equal(editor.lineTextForBufferRow(5), "      var sort = function(items) {");
              assert.equal(
                editor.lineTextForBufferRow(6),
                "        if (items.length <= 1) return items;",
              );
            });
          });

          describe("when the cursor is indented less far than the original copied text", () => {
            it("decreases the indentation of the copied lines to match", () => {
              editor.setSelectedBufferRange([
                [6, 6],
                [8, 0],
              ]);
              editor.copySelectedText();

              editor.setCursorBufferPosition([1, 2]);
              editor.pasteText();

              assert.equal(
                editor.lineTextForBufferRow(1),
                "  current < pivot ? left.push(current) : right.push(current);",
              );
              assert.equal(editor.lineTextForBufferRow(2), "}");
            });
          });

          describe("when the first copied line has leading whitespace", () => {
            it("preserves the line's leading whitespace", () => {
              editor.setSelectedBufferRange([
                [4, 0],
                [6, 0],
              ]);
              editor.copySelectedText();

              editor.setCursorBufferPosition([0, 0]);
              editor.pasteText();

              assert.equal(editor.lineTextForBufferRow(0), "    while(items.length > 0) {");
              assert.equal(editor.lineTextForBufferRow(1), "      current = items.shift();");
            });
          });
        });

        describe("when the clipboard has many selections", () => {
          beforeEach(() => {
            editor.update({ autoIndentOnPaste: false });
            editor.setSelectedBufferRanges([
              [
                [0, 4],
                [0, 13],
              ],
              [
                [1, 6],
                [1, 10],
              ],
            ]);
            editor.copySelectedText();
          });

          it("pastes each selection in order separately into the buffer", () => {
            editor.setSelectedBufferRanges([
              [
                [1, 6],
                [1, 10],
              ],
              [
                [0, 4],
                [0, 13],
              ],
            ]);

            editor.moveRight();
            editor.insertText("_");
            editor.pasteText();
            assert.equal(editor.lineTextForBufferRow(0), "var quicksort_quicksort = function () {");
            assert.equal(editor.lineTextForBufferRow(1), "  var sort_sort = function(items) {");
          });

          describe("and the selections count does not match", () => {
            beforeEach(() => {
              return editor.setSelectedBufferRanges([
                [
                  [0, 4],
                  [0, 13],
                ],
              ]);
            });

            it("pastes the whole text into the buffer", () => {
              editor.pasteText();
              assert.equal(editor.lineTextForBufferRow(0), "var quicksort");
              assert.equal(editor.lineTextForBufferRow(1), "sort = function () {");
            });
          });
        });

        describe("when a full line was cut", () => {
          beforeEach(() => {
            editor.setCursorBufferPosition([2, 13]);
            editor.cutSelectedText();
            editor.setCursorBufferPosition([2, 13]);
          });

          it("pastes the line above the cursor and retains the cursor's column", () => {
            editor.pasteText();
            assert.equal(
              editor.lineTextForBufferRow(2),
              "    if (items.length <= 1) return items;",
            );
            assert.equal(
              editor.lineTextForBufferRow(3),
              "    var pivot = items.shift(), current, left = [], right = [];",
            );
            assert.ok(isEqual(editor.getCursorBufferPosition(), [3, 13]));
          });
        });

        describe("when a full line was copied", () => {
          beforeEach(() => {
            editor.setCursorBufferPosition([2, 13]);
            editor.copySelectedText();
          });

          describe("when there is a selection", () => {
            it("overwrites the selection as with any copied text", () => {
              editor.setSelectedBufferRange([
                [1, 2],
                [1, Infinity],
              ]);
              editor.pasteText();
              assert.equal(
                editor.lineTextForBufferRow(1),
                "  if (items.length <= 1) return items;",
              );
              assert.equal(editor.lineTextForBufferRow(2), "");
              assert.equal(
                editor.lineTextForBufferRow(3),
                "    if (items.length <= 1) return items;",
              );
              assert.ok(isEqual(editor.getCursorBufferPosition(), [2, 0]));
            });
          });

          describe("when there is no selection", () => {
            it("pastes the line above the cursor and retains the cursor's column", () => {
              editor.pasteText();
              assert.equal(
                editor.lineTextForBufferRow(2),
                "    if (items.length <= 1) return items;",
              );
              assert.equal(
                editor.lineTextForBufferRow(3),
                "    if (items.length <= 1) return items;",
              );
              assert.ok(isEqual(editor.getCursorBufferPosition(), [3, 13]));
            });
          });
        });

        it("respects options that preserve the formatting of the pasted text", () => {
          editor.update({ autoIndentOnPaste: true });
          lumine.clipboard.write("a(x);\n  b(x);\r\nc(x);\n", { indentBasis: 0 });
          editor.setCursorBufferPosition([5, 0]);
          editor.insertText("  ");
          editor.pasteText({
            autoIndent: false,
            preserveTrailingLineIndentation: true,
            normalizeLineEndings: false,
          });

          assert.equal(editor.lineTextForBufferRow(5), "  a(x);");
          assert.equal(editor.lineTextForBufferRow(6), "  b(x);");
          assert.equal(editor.buffer.lineEndingForRow(6), os.EOL);
          assert.equal(editor.lineTextForBufferRow(7), "c(x);");
          assert.equal(editor.lineTextForBufferRow(8), "      current = items.shift();");
        });
      });
    });

    describe(".indentSelectedRows()", () => {
      describe("when nothing is selected", () => {
        describe("when softTabs is enabled", () => {
          it("indents line and retains selection", () => {
            editor.setSelectedBufferRange([
              [0, 3],
              [0, 3],
            ]);
            editor.indentSelectedRows();
            assert.equal(buffer.lineForRow(0), "  var quicksort = function () {");
            assert.ok(
              isEqual(editor.getSelectedBufferRange(), [
                [0, 3 + editor.getTabLength()],
                [0, 3 + editor.getTabLength()],
              ]),
            );
          });
        });

        describe("when softTabs is disabled", () => {
          it("indents line and retains selection", () => {
            convertToHardTabs(buffer);
            editor.setSoftTabs(false);
            editor.setSelectedBufferRange([
              [0, 3],
              [0, 3],
            ]);
            editor.indentSelectedRows();
            assert.equal(buffer.lineForRow(0), "\tvar quicksort = function () {");
            assert.ok(
              isEqual(editor.getSelectedBufferRange(), [
                [0, 3 + 1],
                [0, 3 + 1],
              ]),
            );
          });
        });
      });

      describe("when one line is selected", () => {
        describe("when softTabs is enabled", () => {
          it("indents line and retains selection", () => {
            editor.setSelectedBufferRange([
              [0, 4],
              [0, 14],
            ]);
            editor.indentSelectedRows();
            assert.equal(
              buffer.lineForRow(0),
              `${editor.getTabText()}var quicksort = function () {`,
            );
            assert.ok(
              isEqual(editor.getSelectedBufferRange(), [
                [0, 4 + editor.getTabLength()],
                [0, 14 + editor.getTabLength()],
              ]),
            );
          });
        });

        describe("when softTabs is disabled", () => {
          it("indents line and retains selection", () => {
            convertToHardTabs(buffer);
            editor.setSoftTabs(false);
            editor.setSelectedBufferRange([
              [0, 4],
              [0, 14],
            ]);
            editor.indentSelectedRows();
            assert.equal(buffer.lineForRow(0), "\tvar quicksort = function () {");
            assert.ok(
              isEqual(editor.getSelectedBufferRange(), [
                [0, 4 + 1],
                [0, 14 + 1],
              ]),
            );
          });
        });
      });

      describe("when multiple lines are selected", () => {
        describe("when softTabs is enabled", () => {
          it("indents selected lines (that are not empty) and retains selection", () => {
            editor.setSelectedBufferRange([
              [9, 1],
              [11, 15],
            ]);
            editor.indentSelectedRows();
            assert.equal(buffer.lineForRow(9), "    };");
            assert.equal(buffer.lineForRow(10), "");
            assert.equal(buffer.lineForRow(11), "    return sort(Array.apply(this, arguments));");
            assert.ok(
              isEqual(editor.getSelectedBufferRange(), [
                [9, 1 + editor.getTabLength()],
                [11, 15 + editor.getTabLength()],
              ]),
            );
          });

          it("does not indent the last row if the selection ends at column 0", () => {
            editor.setSelectedBufferRange([
              [9, 1],
              [11, 0],
            ]);
            editor.indentSelectedRows();
            assert.equal(buffer.lineForRow(9), "    };");
            assert.equal(buffer.lineForRow(10), "");
            assert.equal(buffer.lineForRow(11), "  return sort(Array.apply(this, arguments));");
            assert.ok(
              isEqual(editor.getSelectedBufferRange(), [
                [9, 1 + editor.getTabLength()],
                [11, 0],
              ]),
            );
          });
        });

        describe("when softTabs is disabled", () => {
          it("indents selected lines (that are not empty) and retains selection", () => {
            convertToHardTabs(buffer);
            editor.setSoftTabs(false);
            editor.setSelectedBufferRange([
              [9, 1],
              [11, 15],
            ]);
            editor.indentSelectedRows();
            assert.equal(buffer.lineForRow(9), "\t\t};");
            assert.equal(buffer.lineForRow(10), "");
            assert.equal(buffer.lineForRow(11), "\t\treturn sort(Array.apply(this, arguments));");
            assert.ok(
              isEqual(editor.getSelectedBufferRange(), [
                [9, 1 + 1],
                [11, 15 + 1],
              ]),
            );
          });
        });
      });
    });

    describe(".outdentSelectedRows()", () => {
      describe("when nothing is selected", () => {
        it("outdents line and retains selection", () => {
          editor.setSelectedBufferRange([
            [1, 3],
            [1, 3],
          ]);
          editor.outdentSelectedRows();
          assert.equal(buffer.lineForRow(1), "var sort = function(items) {");
          assert.ok(
            isEqual(editor.getSelectedBufferRange(), [
              [1, 3 - editor.getTabLength()],
              [1, 3 - editor.getTabLength()],
            ]),
          );
        });

        it("outdents when indent is less than a tab length", () => {
          editor.insertText(" ");
          editor.outdentSelectedRows();
          assert.equal(buffer.lineForRow(0), "var quicksort = function () {");
        });

        it("outdents a single hard tab when indent is multiple hard tabs and and the session is using soft tabs", () => {
          editor.insertText("\t\t");
          editor.outdentSelectedRows();
          assert.equal(buffer.lineForRow(0), "\tvar quicksort = function () {");
          editor.outdentSelectedRows();
          assert.equal(buffer.lineForRow(0), "var quicksort = function () {");
        });

        it("outdents when a mix of hard tabs and soft tabs are used", () => {
          editor.insertText("\t   ");
          editor.outdentSelectedRows();
          assert.equal(buffer.lineForRow(0), "   var quicksort = function () {");
          editor.outdentSelectedRows();
          assert.equal(buffer.lineForRow(0), " var quicksort = function () {");
          editor.outdentSelectedRows();
          assert.equal(buffer.lineForRow(0), "var quicksort = function () {");
        });

        it("outdents only up to the first non-space non-tab character", () => {
          editor.insertText(" \tfoo\t ");
          editor.outdentSelectedRows();
          assert.equal(buffer.lineForRow(0), "\tfoo\t var quicksort = function () {");
          editor.outdentSelectedRows();
          assert.equal(buffer.lineForRow(0), "foo\t var quicksort = function () {");
          editor.outdentSelectedRows();
          assert.equal(buffer.lineForRow(0), "foo\t var quicksort = function () {");
        });
      });

      describe("when one line is selected", () => {
        it("outdents line and retains editor", () => {
          editor.setSelectedBufferRange([
            [1, 4],
            [1, 14],
          ]);
          editor.outdentSelectedRows();
          assert.equal(buffer.lineForRow(1), "var sort = function(items) {");
          assert.ok(
            isEqual(editor.getSelectedBufferRange(), [
              [1, 4 - editor.getTabLength()],
              [1, 14 - editor.getTabLength()],
            ]),
          );
        });
      });

      describe("when multiple lines are selected", () => {
        it("outdents selected lines and retains editor", () => {
          editor.setSelectedBufferRange([
            [0, 1],
            [3, 15],
          ]);
          editor.outdentSelectedRows();
          assert.equal(buffer.lineForRow(0), "var quicksort = function () {");
          assert.equal(buffer.lineForRow(1), "var sort = function(items) {");
          assert.equal(buffer.lineForRow(2), "  if (items.length <= 1) return items;");
          assert.equal(
            buffer.lineForRow(3),
            "  var pivot = items.shift(), current, left = [], right = [];",
          );
          assert.ok(
            isEqual(editor.getSelectedBufferRange(), [
              [0, 1],
              [3, 15 - editor.getTabLength()],
            ]),
          );
        });

        it("does not outdent the last line of the selection if it ends at column 0", () => {
          editor.setSelectedBufferRange([
            [0, 1],
            [3, 0],
          ]);
          editor.outdentSelectedRows();
          assert.equal(buffer.lineForRow(0), "var quicksort = function () {");
          assert.equal(buffer.lineForRow(1), "var sort = function(items) {");
          assert.equal(buffer.lineForRow(2), "  if (items.length <= 1) return items;");
          assert.equal(
            buffer.lineForRow(3),
            "    var pivot = items.shift(), current, left = [], right = [];",
          );

          assert.ok(
            isEqual(editor.getSelectedBufferRange(), [
              [0, 1],
              [3, 0],
            ]),
          );
        });
      });
    });

    describe(".autoIndentSelectedRows", () => {
      it("auto-indents the selection", () => {
        editor.setCursorBufferPosition([2, 0]);
        editor.insertText("function() {\ninside=true\n}\n  i=1\n");
        editor.getLastSelection().setBufferRange([
          [2, 0],
          [6, 0],
        ]);
        editor.autoIndentSelectedRows();

        assert.equal(editor.lineTextForBufferRow(2), "    function() {");
        assert.equal(editor.lineTextForBufferRow(3), "      inside=true");
        assert.equal(editor.lineTextForBufferRow(4), "    }");
        assert.equal(editor.lineTextForBufferRow(5), "    i=1");
      });
    });

    describe(".undo() and .redo()", () => {
      it("undoes/redoes the last change", () => {
        editor.insertText("foo");
        editor.undo();
        assert.ok(!buffer.lineForRow(0).includes("foo"));

        editor.redo();
        assert.ok(buffer.lineForRow(0).includes("foo"));
      });

      it("batches the undo / redo of changes caused by multiple cursors", () => {
        editor.setCursorScreenPosition([0, 0]);
        editor.addCursorAtScreenPosition([1, 0]);

        editor.insertText("foo");
        editor.backspace();

        assert.ok(buffer.lineForRow(0).includes("fovar"));
        assert.ok(buffer.lineForRow(1).includes("fo "));

        editor.undo();

        assert.ok(buffer.lineForRow(0).includes("foo"));
        assert.ok(buffer.lineForRow(1).includes("foo"));

        editor.redo();

        assert.ok(!buffer.lineForRow(0).includes("foo"));
        assert.ok(buffer.lineForRow(0).includes("fovar"));
      });

      it("restores cursors and selections to their states before and after undone and redone changes", () => {
        editor.setSelectedBufferRanges([
          [
            [0, 0],
            [0, 0],
          ],
          [
            [1, 0],
            [1, 3],
          ],
        ]);
        editor.insertText("abc");

        assert.ok(
          isEqual(editor.getSelectedBufferRanges(), [
            [
              [0, 3],
              [0, 3],
            ],
            [
              [1, 3],
              [1, 3],
            ],
          ]),
        );

        editor.setCursorBufferPosition([0, 0]);
        editor.setSelectedBufferRanges([
          [
            [2, 0],
            [2, 0],
          ],
          [
            [3, 0],
            [3, 0],
          ],
          [
            [4, 0],
            [4, 3],
          ],
        ]);
        editor.insertText("def");

        assert.ok(
          isEqual(editor.getSelectedBufferRanges(), [
            [
              [2, 3],
              [2, 3],
            ],
            [
              [3, 3],
              [3, 3],
            ],
            [
              [4, 3],
              [4, 3],
            ],
          ]),
        );

        editor.setCursorBufferPosition([0, 0]);
        editor.undo();

        assert.ok(
          isEqual(editor.getSelectedBufferRanges(), [
            [
              [2, 0],
              [2, 0],
            ],
            [
              [3, 0],
              [3, 0],
            ],
            [
              [4, 0],
              [4, 3],
            ],
          ]),
        );

        editor.undo();

        assert.ok(
          isEqual(editor.getSelectedBufferRanges(), [
            [
              [0, 0],
              [0, 0],
            ],
            [
              [1, 0],
              [1, 3],
            ],
          ]),
        );

        editor.redo();

        assert.ok(
          isEqual(editor.getSelectedBufferRanges(), [
            [
              [0, 3],
              [0, 3],
            ],
            [
              [1, 3],
              [1, 3],
            ],
          ]),
        );

        editor.redo();

        assert.ok(
          isEqual(editor.getSelectedBufferRanges(), [
            [
              [2, 3],
              [2, 3],
            ],
            [
              [3, 3],
              [3, 3],
            ],
            [
              [4, 3],
              [4, 3],
            ],
          ]),
        );
      });

      it("restores the selected ranges after undo and redo", () => {
        editor.setSelectedBufferRanges([
          [
            [1, 6],
            [1, 10],
          ],
          [
            [1, 22],
            [1, 27],
          ],
        ]);
        editor.delete();
        editor.delete();

        assert.equal(buffer.lineForRow(1), "  var = function( {");

        assert.ok(
          isEqual(editor.getSelectedBufferRanges(), [
            [
              [1, 6],
              [1, 6],
            ],
            [
              [1, 17],
              [1, 17],
            ],
          ]),
        );

        editor.undo();
        assert.ok(
          isEqual(editor.getSelectedBufferRanges(), [
            [
              [1, 6],
              [1, 6],
            ],
            [
              [1, 18],
              [1, 18],
            ],
          ]),
        );

        editor.undo();
        assert.ok(
          isEqual(editor.getSelectedBufferRanges(), [
            [
              [1, 6],
              [1, 10],
            ],
            [
              [1, 22],
              [1, 27],
            ],
          ]),
        );

        editor.redo();
        assert.ok(
          isEqual(editor.getSelectedBufferRanges(), [
            [
              [1, 6],
              [1, 6],
            ],
            [
              [1, 18],
              [1, 18],
            ],
          ]),
        );
      });

      // Folds ride the undo history now: the buffer snapshots their markers
      // with every transaction, and the display layer is told when it puts
      // them back. Undo and redo therefore restore the folds as they stood at
      // the transaction boundary — a fold made after the edit is not carried
      // across the redo, because the recorded post-transaction state does not
      // contain it.
      it("restores a fold that an edit destroyed when the edit is undone", () => {
        editor.foldBufferRow(1);
        editor.setSelectedBufferRange(
          [
            [1, 0],
            [10, Infinity],
          ],
          {
            preserveFolds: true,
          },
        );
        assert.ok(editor.isFoldedAtBufferRow(1));

        editor.insertText(dedent`          // testing
          function foo() {
            return 1 + 2;
          }        `);
        assert.ok(!editor.isFoldedAtBufferRow(1));

        editor.undo();
        assert.ok(editor.isFoldedAtBufferRow(1));

        editor.redo();
        assert.ok(!editor.isFoldedAtBufferRow(1));
      });

      it("folds the restored text as well as restoring the marker", () => {
        editor.foldBufferRow(1);
        const foldedText = editor.getText();

        editor.setSelectedBufferRange([
          [1, 0],
          [10, Infinity],
        ]);
        editor.insertText("gone\n");
        assert.ok(!editor.isFoldedAtBufferRow(1));

        editor.undo();

        // The marker coming back is not enough on its own: the display layer
        // has to rebuild its spatial index, or the text renders unfolded while
        // the marker says otherwise.
        assert.ok(editor.isFoldedAtBufferRow(1));
        assert.equal(editor.getText(), foldedText);
      });

      it("keeps a fold that the undone edit never touched", () => {
        editor.setCursorBufferPosition([0, 0]);
        editor.foldBufferRow(4);
        assert.ok(editor.isFoldedAtBufferRow(4));

        editor.insertText("// a comment\n");
        editor.undo();

        assert.ok(editor.isFoldedAtBufferRow(4));
      });
    });

    describe("::transact", () => {
      it("restores the selection when the transaction is undone/redone", () => {
        buffer.setText("1234");
        editor.setSelectedBufferRange([
          [0, 1],
          [0, 3],
        ]);

        editor.transact(() => {
          editor.delete();
          editor.moveToEndOfLine();
          editor.insertText("5");
          assert.equal(buffer.getText(), "145");
        });

        editor.undo();
        assert.equal(buffer.getText(), "1234");
        assert.ok(
          isEqual(editor.getSelectedBufferRange(), [
            [0, 1],
            [0, 3],
          ]),
        );

        editor.redo();
        assert.equal(buffer.getText(), "145");
        assert.ok(
          isEqual(editor.getSelectedBufferRange(), [
            [0, 3],
            [0, 3],
          ]),
        );
      });
    });

    describe("undo/redo restore selections of editor which initiated original change", () => {
      let editor1, editor2;

      beforeEach(async () => {
        editor1 = editor;
        editor2 = new TextEditor({ buffer: editor1.buffer });

        editor1.setText(dedent`
          aaaaaa
          bbbbbb
          cccccc
          dddddd
          eeeeee
        `);
      });

      it("[editor.transact] restore selection of change-initiated-editor", () => {
        editor1.setCursorBufferPosition([0, 0]);
        editor1.transact(() => editor1.insertText("1"));
        editor2.setCursorBufferPosition([1, 0]);
        editor2.transact(() => editor2.insertText("2"));
        editor1.setCursorBufferPosition([2, 0]);
        editor1.transact(() => editor1.insertText("3"));
        editor2.setCursorBufferPosition([3, 0]);
        editor2.transact(() => editor2.insertText("4"));

        assert.equal(
          editor1.getText(),
          dedent`
          1aaaaaa
          2bbbbbb
          3cccccc
          4dddddd
          eeeeee
        `,
        );

        editor2.setCursorBufferPosition([4, 0]);
        editor1.undo();
        assert.ok(isEqual(editor1.getCursorBufferPosition(), [3, 0]));
        editor1.undo();
        assert.ok(isEqual(editor1.getCursorBufferPosition(), [2, 0]));
        editor1.undo();
        assert.ok(isEqual(editor1.getCursorBufferPosition(), [1, 0]));
        editor1.undo();
        assert.ok(isEqual(editor1.getCursorBufferPosition(), [0, 0]));
        assert.ok(isEqual(editor2.getCursorBufferPosition(), [4, 0])); // remain unchanged

        editor1.redo();
        assert.ok(isEqual(editor1.getCursorBufferPosition(), [0, 1]));
        editor1.redo();
        assert.ok(isEqual(editor1.getCursorBufferPosition(), [1, 1]));
        editor1.redo();
        assert.ok(isEqual(editor1.getCursorBufferPosition(), [2, 1]));
        editor1.redo();
        assert.ok(isEqual(editor1.getCursorBufferPosition(), [3, 1]));
        assert.ok(isEqual(editor2.getCursorBufferPosition(), [4, 0])); // remain unchanged

        editor1.setCursorBufferPosition([4, 0]);
        editor2.undo();
        assert.ok(isEqual(editor2.getCursorBufferPosition(), [3, 0]));
        editor2.undo();
        assert.ok(isEqual(editor2.getCursorBufferPosition(), [2, 0]));
        editor2.undo();
        assert.ok(isEqual(editor2.getCursorBufferPosition(), [1, 0]));
        editor2.undo();
        assert.ok(isEqual(editor2.getCursorBufferPosition(), [0, 0]));
        assert.ok(isEqual(editor1.getCursorBufferPosition(), [4, 0])); // remain unchanged

        editor2.redo();
        assert.ok(isEqual(editor2.getCursorBufferPosition(), [0, 1]));
        editor2.redo();
        assert.ok(isEqual(editor2.getCursorBufferPosition(), [1, 1]));
        editor2.redo();
        assert.ok(isEqual(editor2.getCursorBufferPosition(), [2, 1]));
        editor2.redo();
        assert.ok(isEqual(editor2.getCursorBufferPosition(), [3, 1]));
        assert.ok(isEqual(editor1.getCursorBufferPosition(), [4, 0])); // remain unchanged
      });

      it("[manually group checkpoint] restore selection of change-initiated-editor", () => {
        const transact = (editor, fn) => {
          const checkpoint = editor.createCheckpoint();
          fn();
          editor.groupChangesSinceCheckpoint(checkpoint);
        };

        editor1.setCursorBufferPosition([0, 0]);
        transact(editor1, () => editor1.insertText("1"));
        editor2.setCursorBufferPosition([1, 0]);
        transact(editor2, () => editor2.insertText("2"));
        editor1.setCursorBufferPosition([2, 0]);
        transact(editor1, () => editor1.insertText("3"));
        editor2.setCursorBufferPosition([3, 0]);
        transact(editor2, () => editor2.insertText("4"));

        assert.equal(
          editor1.getText(),
          dedent`
          1aaaaaa
          2bbbbbb
          3cccccc
          4dddddd
          eeeeee
        `,
        );

        editor2.setCursorBufferPosition([4, 0]);
        editor1.undo();
        assert.ok(isEqual(editor1.getCursorBufferPosition(), [3, 0]));
        editor1.undo();
        assert.ok(isEqual(editor1.getCursorBufferPosition(), [2, 0]));
        editor1.undo();
        assert.ok(isEqual(editor1.getCursorBufferPosition(), [1, 0]));
        editor1.undo();
        assert.ok(isEqual(editor1.getCursorBufferPosition(), [0, 0]));
        assert.ok(isEqual(editor2.getCursorBufferPosition(), [4, 0])); // remain unchanged

        editor1.redo();
        assert.ok(isEqual(editor1.getCursorBufferPosition(), [0, 1]));
        editor1.redo();
        assert.ok(isEqual(editor1.getCursorBufferPosition(), [1, 1]));
        editor1.redo();
        assert.ok(isEqual(editor1.getCursorBufferPosition(), [2, 1]));
        editor1.redo();
        assert.ok(isEqual(editor1.getCursorBufferPosition(), [3, 1]));
        assert.ok(isEqual(editor2.getCursorBufferPosition(), [4, 0])); // remain unchanged

        editor1.setCursorBufferPosition([4, 0]);
        editor2.undo();
        assert.ok(isEqual(editor2.getCursorBufferPosition(), [3, 0]));
        editor2.undo();
        assert.ok(isEqual(editor2.getCursorBufferPosition(), [2, 0]));
        editor2.undo();
        assert.ok(isEqual(editor2.getCursorBufferPosition(), [1, 0]));
        editor2.undo();
        assert.ok(isEqual(editor2.getCursorBufferPosition(), [0, 0]));
        assert.ok(isEqual(editor1.getCursorBufferPosition(), [4, 0])); // remain unchanged

        editor2.redo();
        assert.ok(isEqual(editor2.getCursorBufferPosition(), [0, 1]));
        editor2.redo();
        assert.ok(isEqual(editor2.getCursorBufferPosition(), [1, 1]));
        editor2.redo();
        assert.ok(isEqual(editor2.getCursorBufferPosition(), [2, 1]));
        editor2.redo();
        assert.ok(isEqual(editor2.getCursorBufferPosition(), [3, 1]));
        assert.ok(isEqual(editor1.getCursorBufferPosition(), [4, 0])); // remain unchanged
      });
    });

    describe("when the buffer is changed (via its direct api, rather than via than edit session)", () => {
      it("moves the cursor so it is in the same relative position of the buffer", () => {
        assert.ok(isEqual(editor.getCursorScreenPosition(), [0, 0]));
        editor.addCursorAtScreenPosition([0, 5]);
        editor.addCursorAtScreenPosition([1, 0]);
        const [cursor1, cursor2, cursor3] = editor.getCursors();

        buffer.insert([0, 1], "abc");

        assert.ok(isEqual(cursor1.getScreenPosition(), [0, 0]));
        assert.ok(isEqual(cursor2.getScreenPosition(), [0, 8]));
        assert.ok(isEqual(cursor3.getScreenPosition(), [1, 0]));
      });

      it("does not destroy cursors or selections when a change encompasses them", () => {
        const cursor = editor.getLastCursor();
        cursor.setBufferPosition([3, 3]);
        editor.buffer.delete([
          [3, 1],
          [3, 5],
        ]);
        assert.ok(isEqual(cursor.getBufferPosition(), [3, 1]));
        assert.notEqual(editor.getCursors().indexOf(cursor), -1);

        const selection = editor.getLastSelection();
        selection.setBufferRange([
          [3, 5],
          [3, 10],
        ]);
        editor.buffer.delete([
          [3, 3],
          [3, 8],
        ]);
        assert.ok(
          isEqual(selection.getBufferRange(), [
            [3, 3],
            [3, 5],
          ]),
        );
        assert.notEqual(editor.getSelections().indexOf(selection), -1);
      });

      it("merges cursors when the change causes them to overlap", () => {
        editor.setCursorScreenPosition([0, 0]);
        editor.addCursorAtScreenPosition([0, 2]);
        editor.addCursorAtScreenPosition([1, 2]);

        const [cursor1, , cursor3] = editor.getCursors();
        assert.equal(editor.getCursors().length, 3);

        buffer.delete([
          [0, 0],
          [0, 2],
        ]);

        assert.equal(editor.getCursors().length, 2);
        assert.ok(isEqual(editor.getCursors(), [cursor1, cursor3]));
        assert.ok(isEqual(cursor1.getBufferPosition(), [0, 0]));
        assert.ok(isEqual(cursor3.getBufferPosition(), [1, 2]));
      });
    });

    describe(".moveSelectionLeft()", () => {
      it("moves one active selection on one line one column to the left", () => {
        editor.setSelectedBufferRange([
          [0, 4],
          [0, 13],
        ]);
        assert.equal(editor.getSelectedText(), "quicksort");

        editor.moveSelectionLeft();

        assert.equal(editor.getSelectedText(), "quicksort");
        assert.ok(
          isEqual(editor.getSelectedBufferRange(), [
            [0, 3],
            [0, 12],
          ]),
        );
      });

      it("moves multiple active selections on one line one column to the left", () => {
        editor.setSelectedBufferRanges([
          [
            [0, 4],
            [0, 13],
          ],
          [
            [0, 16],
            [0, 24],
          ],
        ]);
        const selections = editor.getSelections();

        assert.equal(selections[0].getText(), "quicksort");
        assert.equal(selections[1].getText(), "function");

        editor.moveSelectionLeft();

        assert.equal(selections[0].getText(), "quicksort");
        assert.equal(selections[1].getText(), "function");
        assert.ok(
          isEqual(editor.getSelectedBufferRanges(), [
            [
              [0, 3],
              [0, 12],
            ],
            [
              [0, 15],
              [0, 23],
            ],
          ]),
        );
      });

      it("moves multiple active selections on multiple lines one column to the left", () => {
        editor.setSelectedBufferRanges([
          [
            [0, 4],
            [0, 13],
          ],
          [
            [1, 6],
            [1, 10],
          ],
        ]);
        const selections = editor.getSelections();

        assert.equal(selections[0].getText(), "quicksort");
        assert.equal(selections[1].getText(), "sort");

        editor.moveSelectionLeft();

        assert.equal(selections[0].getText(), "quicksort");
        assert.equal(selections[1].getText(), "sort");
        assert.ok(
          isEqual(editor.getSelectedBufferRanges(), [
            [
              [0, 3],
              [0, 12],
            ],
            [
              [1, 5],
              [1, 9],
            ],
          ]),
        );
      });

      describe("when a selection is at the first column of a line", () => {
        it("does not change the selection", () => {
          editor.setSelectedBufferRanges([
            [
              [0, 0],
              [0, 3],
            ],
            [
              [1, 0],
              [1, 3],
            ],
          ]);
          const selections = editor.getSelections();

          assert.equal(selections[0].getText(), "var");
          assert.equal(selections[1].getText(), "  v");

          editor.moveSelectionLeft();
          editor.moveSelectionLeft();

          assert.equal(selections[0].getText(), "var");
          assert.equal(selections[1].getText(), "  v");
          assert.ok(
            isEqual(editor.getSelectedBufferRanges(), [
              [
                [0, 0],
                [0, 3],
              ],
              [
                [1, 0],
                [1, 3],
              ],
            ]),
          );
        });

        describe("when multiple selections are active on one line", () => {
          it("does not change the selection", () => {
            editor.setSelectedBufferRanges([
              [
                [0, 0],
                [0, 3],
              ],
              [
                [0, 4],
                [0, 13],
              ],
            ]);
            const selections = editor.getSelections();

            assert.equal(selections[0].getText(), "var");
            assert.equal(selections[1].getText(), "quicksort");

            editor.moveSelectionLeft();

            assert.equal(selections[0].getText(), "var");
            assert.equal(selections[1].getText(), "quicksort");
            assert.ok(
              isEqual(editor.getSelectedBufferRanges(), [
                [
                  [0, 0],
                  [0, 3],
                ],
                [
                  [0, 4],
                  [0, 13],
                ],
              ]),
            );
          });
        });
      });
    });

    describe(".moveSelectionRight()", () => {
      it("moves one active selection on one line one column to the right", () => {
        editor.setSelectedBufferRange([
          [0, 4],
          [0, 13],
        ]);
        assert.equal(editor.getSelectedText(), "quicksort");

        editor.moveSelectionRight();

        assert.equal(editor.getSelectedText(), "quicksort");
        assert.ok(
          isEqual(editor.getSelectedBufferRange(), [
            [0, 5],
            [0, 14],
          ]),
        );
      });

      it("moves multiple active selections on one line one column to the right", () => {
        editor.setSelectedBufferRanges([
          [
            [0, 4],
            [0, 13],
          ],
          [
            [0, 16],
            [0, 24],
          ],
        ]);
        const selections = editor.getSelections();

        assert.equal(selections[0].getText(), "quicksort");
        assert.equal(selections[1].getText(), "function");

        editor.moveSelectionRight();

        assert.equal(selections[0].getText(), "quicksort");
        assert.equal(selections[1].getText(), "function");
        assert.ok(
          isEqual(editor.getSelectedBufferRanges(), [
            [
              [0, 5],
              [0, 14],
            ],
            [
              [0, 17],
              [0, 25],
            ],
          ]),
        );
      });

      it("moves multiple active selections on multiple lines one column to the right", () => {
        editor.setSelectedBufferRanges([
          [
            [0, 4],
            [0, 13],
          ],
          [
            [1, 6],
            [1, 10],
          ],
        ]);
        const selections = editor.getSelections();

        assert.equal(selections[0].getText(), "quicksort");
        assert.equal(selections[1].getText(), "sort");

        editor.moveSelectionRight();

        assert.equal(selections[0].getText(), "quicksort");
        assert.equal(selections[1].getText(), "sort");
        assert.ok(
          isEqual(editor.getSelectedBufferRanges(), [
            [
              [0, 5],
              [0, 14],
            ],
            [
              [1, 7],
              [1, 11],
            ],
          ]),
        );
      });

      describe("when a selection is at the last column of a line", () => {
        it("does not change the selection", () => {
          editor.setSelectedBufferRanges([
            [
              [2, 34],
              [2, 40],
            ],
            [
              [5, 22],
              [5, 30],
            ],
          ]);
          const selections = editor.getSelections();

          assert.equal(selections[0].getText(), "items;");
          assert.equal(selections[1].getText(), "shift();");

          editor.moveSelectionRight();
          editor.moveSelectionRight();

          assert.equal(selections[0].getText(), "items;");
          assert.equal(selections[1].getText(), "shift();");
          assert.ok(
            isEqual(editor.getSelectedBufferRanges(), [
              [
                [2, 34],
                [2, 40],
              ],
              [
                [5, 22],
                [5, 30],
              ],
            ]),
          );
        });

        describe("when multiple selections are active on one line", () => {
          it("does not change the selection", () => {
            editor.setSelectedBufferRanges([
              [
                [2, 27],
                [2, 33],
              ],
              [
                [2, 34],
                [2, 40],
              ],
            ]);
            const selections = editor.getSelections();

            assert.equal(selections[0].getText(), "return");
            assert.equal(selections[1].getText(), "items;");

            editor.moveSelectionRight();

            assert.equal(selections[0].getText(), "return");
            assert.equal(selections[1].getText(), "items;");
            assert.ok(
              isEqual(editor.getSelectedBufferRanges(), [
                [
                  [2, 27],
                  [2, 33],
                ],
                [
                  [2, 34],
                  [2, 40],
                ],
              ]),
            );
          });
        });
      });
    });

    describe("when readonly", () => {
      beforeEach(() => {
        editor.setReadOnly(true);
      });

      const modifications = [
        {
          name: "moveLineUp",
          op: (opts = {}) => {
            editor.setCursorBufferPosition([1, 0]);
            editor.moveLineUp(opts);
          },
        },
        {
          name: "moveLineDown",
          op: (opts = {}) => {
            editor.setCursorBufferPosition([0, 0]);
            editor.moveLineDown(opts);
          },
        },
        {
          name: "insertText",
          op: (opts = {}) => {
            editor.setSelectedBufferRange([
              [1, 0],
              [1, 2],
            ]);
            editor.insertText("xxx", opts);
          },
        },
        {
          name: "insertNewline",
          op: (opts = {}) => {
            editor.setCursorScreenPosition({ row: 1, column: 0 });
            editor.insertNewline(opts);
          },
        },
        {
          name: "insertNewlineBelow",
          op: (opts = {}) => {
            editor.setCursorBufferPosition([0, 2]);
            editor.insertNewlineBelow(opts);
          },
        },
        {
          name: "insertNewlineAbove",
          op: (opts = {}) => {
            editor.setCursorBufferPosition([0]);
            editor.insertNewlineAbove(opts);
          },
        },
        {
          name: "backspace",
          op: (opts = {}) => {
            editor.setCursorScreenPosition({ row: 1, column: 7 });
            editor.backspace(opts);
          },
        },
        {
          name: "deleteToPreviousWordBoundary",
          op: (opts = {}) => {
            editor.setCursorBufferPosition([0, 16]);
            editor.deleteToPreviousWordBoundary(opts);
          },
        },
        {
          name: "deleteToNextWordBoundary",
          op: (opts = {}) => {
            editor.setCursorBufferPosition([0, 15]);
            editor.deleteToNextWordBoundary(opts);
          },
        },
        {
          name: "deleteToBeginningOfWord",
          op: (opts = {}) => {
            editor.setCursorBufferPosition([1, 24]);
            editor.deleteToBeginningOfWord(opts);
          },
        },
        {
          name: "deleteToEndOfLine",
          op: (opts = {}) => {
            editor.setCursorBufferPosition([1, 24]);
            editor.deleteToEndOfLine(opts);
          },
        },
        {
          name: "deleteToBeginningOfLine",
          op: (opts = {}) => {
            editor.setCursorBufferPosition([1, 24]);
            editor.deleteToBeginningOfLine(opts);
          },
        },
        {
          name: "delete",
          op: (opts = {}) => {
            editor.setCursorScreenPosition([1, 6]);
            editor.delete(opts);
          },
        },
        {
          name: "deleteToEndOfWord",
          op: (opts = {}) => {
            editor.setCursorBufferPosition([1, 24]);
            editor.deleteToEndOfWord(opts);
          },
        },
        {
          name: "indent",
          op: (opts = {}) => {
            editor.indent(opts);
          },
        },
        {
          name: "cutSelectedText",
          op: (opts = {}) => {
            editor.setSelectedBufferRanges([
              [
                [0, 4],
                [0, 13],
              ],
              [
                [1, 6],
                [1, 10],
              ],
            ]);
            editor.cutSelectedText(opts);
          },
        },
        {
          name: "cutToEndOfLine",
          op: (opts = {}) => {
            editor.setCursorBufferPosition([2, 20]);
            editor.cutToEndOfLine(opts);
          },
        },
        {
          name: "cutToEndOfBufferLine",
          op: (opts = {}) => {
            editor.setCursorBufferPosition([2, 20]);
            editor.cutToEndOfBufferLine(opts);
          },
        },
        {
          name: "pasteText",
          op: (opts = {}) => {
            editor.setSelectedBufferRanges([
              [
                [0, 4],
                [0, 13],
              ],
              [
                [1, 6],
                [1, 10],
              ],
            ]);
            lumine.clipboard.write("first");
            editor.pasteText(opts);
          },
        },
        {
          name: "indentSelectedRows",
          op: (opts = {}) => {
            editor.setSelectedBufferRange([
              [0, 3],
              [0, 3],
            ]);
            editor.indentSelectedRows(opts);
          },
        },
        {
          name: "outdentSelectedRows",
          op: (opts = {}) => {
            editor.setSelectedBufferRange([
              [1, 3],
              [1, 3],
            ]);
            editor.outdentSelectedRows(opts);
          },
        },
        {
          name: "autoIndentSelectedRows",
          op: (opts = {}) => {
            editor.setCursorBufferPosition([2, 0]);
            editor.insertText("function() {\ninside=true\n}\n  i=1\n", opts);
            editor.getLastSelection().setBufferRange([
              [2, 0],
              [6, 0],
            ]);
            editor.autoIndentSelectedRows(opts);
          },
        },
        {
          name: "undo/redo",
          op: (opts = {}) => {
            editor.insertText("foo", opts);
            editor.undo(opts);
            editor.redo(opts);
          },
        },
      ];

      describe("without bypassReadOnly", () => {
        for (const { name, op } of modifications) {
          it(`throws an error on ${name}`, () => {
            assert.throws(op);
          });
        }
      });

      describe("with bypassReadOnly", () => {
        for (const { name, op } of modifications) {
          it(`permits ${name}`, () => {
            op({ bypassReadOnly: true });
          });
        }
      });
    });
  });

  describe("reading text", () => {
    it(".lineTextForScreenRow(row)", () => {
      editor.foldBufferRow(4);
      assert.deepEqual(
        editor.lineTextForScreenRow(5),
        "    return sort(left).concat(pivot).concat(sort(right));",
      );
      assert.deepEqual(editor.lineTextForScreenRow(9), "};");
      assert.equal(editor.lineTextForScreenRow(10), undefined);
    });
  });

  describe(".deleteLine()", () => {
    it("deletes the first line when the cursor is there", () => {
      editor.getLastCursor().moveToTop();
      const line1 = buffer.lineForRow(1);
      const count = buffer.getLineCount();
      assert.notEqual(buffer.lineForRow(0), line1);
      editor.deleteLine();
      assert.equal(buffer.lineForRow(0), line1);
      assert.equal(buffer.getLineCount(), count - 1);
    });

    it("deletes the last line when the cursor is there", () => {
      const count = buffer.getLineCount();
      const secondToLastLine = buffer.lineForRow(count - 2);
      assert.notEqual(buffer.lineForRow(count - 1), secondToLastLine);
      editor.getLastCursor().moveToBottom();
      editor.deleteLine();
      const newCount = buffer.getLineCount();
      assert.equal(buffer.lineForRow(newCount - 1), secondToLastLine);
      assert.equal(newCount, count - 1);
    });

    it("deletes whole lines when partial lines are selected", () => {
      editor.setSelectedBufferRange([
        [0, 2],
        [1, 2],
      ]);
      const line2 = buffer.lineForRow(2);
      const count = buffer.getLineCount();
      assert.notEqual(buffer.lineForRow(0), line2);
      assert.notEqual(buffer.lineForRow(1), line2);
      editor.deleteLine();
      assert.equal(buffer.lineForRow(0), line2);
      assert.equal(buffer.getLineCount(), count - 2);
    });

    it("restores cursor position for multiple cursors", () => {
      const line = "0123456789".repeat(8);
      editor.setText((line + "\n").repeat(5));
      editor.setCursorScreenPosition([0, 5]);
      editor.addCursorAtScreenPosition([2, 8]);
      editor.deleteLine();

      const cursors = editor.getCursors();
      assert.equal(cursors.length, 2);
      assert.ok(isEqual(cursors[0].getScreenPosition(), [0, 5]));
      assert.ok(isEqual(cursors[1].getScreenPosition(), [1, 8]));
    });

    it("restores cursor position for multiple selections", () => {
      const line = "0123456789".repeat(8);
      editor.setText((line + "\n").repeat(5));
      editor.setSelectedBufferRanges([
        [
          [0, 5],
          [0, 8],
        ],
        [
          [2, 4],
          [2, 15],
        ],
      ]);
      editor.deleteLine();

      const cursors = editor.getCursors();
      assert.equal(cursors.length, 2);
      assert.ok(isEqual(cursors[0].getScreenPosition(), [0, 5]));
      assert.ok(isEqual(cursors[1].getScreenPosition(), [1, 4]));
    });

    it("deletes a line only once when multiple selections are on the same line", () => {
      const line1 = buffer.lineForRow(1);
      const count = buffer.getLineCount();
      editor.setSelectedBufferRanges([
        [
          [0, 1],
          [0, 2],
        ],
        [
          [0, 4],
          [0, 5],
        ],
      ]);
      assert.notEqual(buffer.lineForRow(0), line1);

      editor.deleteLine();

      assert.equal(buffer.lineForRow(0), line1);
      assert.equal(buffer.getLineCount(), count - 1);
    });

    it("only deletes first line if only newline is selected on second line", () => {
      editor.setSelectedBufferRange([
        [0, 2],
        [1, 0],
      ]);
      const line1 = buffer.lineForRow(1);
      const count = buffer.getLineCount();
      assert.notEqual(buffer.lineForRow(0), line1);
      editor.deleteLine();
      assert.equal(buffer.lineForRow(0), line1);
      assert.equal(buffer.getLineCount(), count - 1);
    });

    it("deletes the entire region when invoke on a folded region", () => {
      editor.foldBufferRow(1);
      editor.getLastCursor().moveToTop();
      editor.getLastCursor().moveDown();
      assert.equal(buffer.getLineCount(), 13);
      editor.deleteLine();
      assert.equal(buffer.getLineCount(), 4);
    });

    it("deletes the entire file from the bottom up", () => {
      const count = buffer.getLineCount();
      assert.ok(count > 0);
      for (let i = 0; i < count; i++) {
        editor.getLastCursor().moveToBottom();
        editor.deleteLine();
      }
      assert.equal(buffer.getLineCount(), 1);
      assert.equal(buffer.getText(), "");
    });

    it("deletes the entire file from the top down", () => {
      const count = buffer.getLineCount();
      assert.ok(count > 0);
      for (let i = 0; i < count; i++) {
        editor.getLastCursor().moveToTop();
        editor.deleteLine();
      }
      assert.equal(buffer.getLineCount(), 1);
      assert.equal(buffer.getText(), "");
    });

    describe("when soft wrap is enabled", () => {
      it("deletes the entire line that the cursor is on", () => {
        editor.setSoftWrapped(true);
        editor.setEditorWidthInChars(10);
        editor.setCursorBufferPosition([6]);

        const line7 = buffer.lineForRow(7);
        const count = buffer.getLineCount();
        assert.notEqual(buffer.lineForRow(6), line7);
        editor.deleteLine();
        assert.equal(buffer.lineForRow(6), line7);
        assert.equal(buffer.getLineCount(), count - 1);
      });
    });

    describe("when the line being deleted precedes a fold, and the command is undone", () => {
      it("restores the line and preserves the fold", () => {
        editor.setCursorBufferPosition([4]);
        editor.foldCurrentRow();
        assert.ok(editor.isFoldedAtScreenRow(4));
        editor.setCursorBufferPosition([3]);
        editor.deleteLine();
        assert.ok(editor.isFoldedAtScreenRow(3));
        assert.equal(buffer.lineForRow(3), "    while(items.length > 0) {");
        editor.undo();
        assert.ok(editor.isFoldedAtScreenRow(4));
        assert.equal(
          buffer.lineForRow(3),
          "    var pivot = items.shift(), current, left = [], right = [];",
        );
      });
    });
  });

  describe(".replaceSelectedText(options, fn)", () => {
    describe("when no text is selected", () => {
      it("inserts the text returned from the function at the cursor position", () => {
        editor.replaceSelectedText({}, () => "123");
        assert.equal(buffer.lineForRow(0), "123var quicksort = function () {");

        editor.setCursorBufferPosition([0]);
        editor.replaceSelectedText({ selectWordIfEmpty: true }, () => "var");
        assert.equal(buffer.lineForRow(0), "var quicksort = function () {");

        editor.setCursorBufferPosition([10]);
        editor.replaceSelectedText(null, () => "");
        assert.equal(buffer.lineForRow(10), "");
      });
    });

    describe("when text is selected", () => {
      it("replaces the selected text with the text returned from the function", () => {
        editor.setSelectedBufferRange([
          [0, 1],
          [0, 3],
        ]);
        editor.replaceSelectedText({}, () => "ia");
        assert.equal(buffer.lineForRow(0), "via quicksort = function () {");
      });

      it("replaces the selected text and selects the replacement text", () => {
        editor.setSelectedBufferRange([
          [0, 4],
          [0, 9],
        ]);
        editor.replaceSelectedText({}, () => "whatnot");
        assert.equal(buffer.lineForRow(0), "var whatnotsort = function () {");
        assert.ok(
          isEqual(editor.getSelectedBufferRange(), [
            [0, 4],
            [0, 11],
          ]),
        );
      });
    });
  });

  describe(".transpose()", () => {
    it("swaps two characters", () => {
      editor.buffer.setText("abc");
      editor.setCursorScreenPosition([0, 1]);
      editor.transpose();
      assert.equal(editor.lineTextForBufferRow(0), "bac");
    });

    it("reverses a selection", () => {
      editor.buffer.setText("xabcz");
      editor.setSelectedBufferRange([
        [0, 1],
        [0, 4],
      ]);
      editor.transpose();
      assert.equal(editor.lineTextForBufferRow(0), "xcbaz");
    });
  });

  describe(".upperCase()", () => {
    describe("when there is no selection", () => {
      it("upper cases the current word", () => {
        editor.buffer.setText("aBc");
        editor.setCursorScreenPosition([0, 1]);
        editor.upperCase();
        assert.equal(editor.lineTextForBufferRow(0), "ABC");
        assert.ok(
          isEqual(editor.getSelectedBufferRange(), [
            [0, 0],
            [0, 3],
          ]),
        );
      });
    });

    describe("when there is a selection", () => {
      it("upper cases the current selection", () => {
        editor.buffer.setText("abc");
        editor.setSelectedBufferRange([
          [0, 0],
          [0, 2],
        ]);
        editor.upperCase();
        assert.equal(editor.lineTextForBufferRow(0), "ABc");
        assert.ok(
          isEqual(editor.getSelectedBufferRange(), [
            [0, 0],
            [0, 2],
          ]),
        );
      });
    });
  });

  describe(".lowerCase()", () => {
    describe("when there is no selection", () => {
      it("lower cases the current word", () => {
        editor.buffer.setText("aBC");
        editor.setCursorScreenPosition([0, 1]);
        editor.lowerCase();
        assert.equal(editor.lineTextForBufferRow(0), "abc");
        assert.ok(
          isEqual(editor.getSelectedBufferRange(), [
            [0, 0],
            [0, 3],
          ]),
        );
      });
    });

    describe("when there is a selection", () => {
      it("lower cases the current selection", () => {
        editor.buffer.setText("ABC");
        editor.setSelectedBufferRange([
          [0, 0],
          [0, 2],
        ]);
        editor.lowerCase();
        assert.equal(editor.lineTextForBufferRow(0), "abC");
        assert.ok(
          isEqual(editor.getSelectedBufferRange(), [
            [0, 0],
            [0, 2],
          ]),
        );
      });
    });
  });

  describe(".setTabLength(tabLength)", () => {
    it("clips atomic soft tabs to the given tab length", (t) => {
      assert.equal(editor.getTabLength(), 2);
      assert.ok(isEqual(editor.clipScreenPosition([5, 1], { clipDirection: "forward" }), [5, 2]));

      editor.setTabLength(6);
      assert.equal(editor.getTabLength(), 6);
      assert.ok(isEqual(editor.clipScreenPosition([5, 1], { clipDirection: "forward" }), [5, 6]));

      const changeHandler = t.mock.fn();
      editor.onDidChange(changeHandler);
      editor.setTabLength(6);
      assert.equal(changeHandler.mock.callCount(), 0);
    });

    it("does not change its tab length when the given tab length is null", () => {
      editor.setTabLength(4);
      editor.setTabLength(null);
      assert.equal(editor.getTabLength(), 4);
    });
  });

  describe(".indentLevelForLine(line)", () => {
    it("returns the indent level when the line has only leading whitespace", () => {
      assert.equal(editor.indentLevelForLine("    hello"), 2);
      assert.equal(editor.indentLevelForLine("   hello"), 1.5);
    });

    it("returns the indent level when the line has only leading tabs", () => {
      return assert.equal(editor.indentLevelForLine("\t\thello"), 2);
    });

    it("returns the indent level based on the character starting the line when the leading whitespace contains both spaces and tabs", () => {
      assert.equal(editor.indentLevelForLine("\t  hello"), 2);
      assert.equal(editor.indentLevelForLine("  \thello"), 2);
      assert.equal(editor.indentLevelForLine("  \t hello"), 2.5);
      assert.equal(editor.indentLevelForLine("    \t \thello"), 4);
      assert.equal(editor.indentLevelForLine("     \t \thello"), 4);
      assert.equal(editor.indentLevelForLine("     \t \t hello"), 4.5);
    });
  });

  describe("when the buffer's language mode changes", () => {
    it("notifies onDidTokenize observers when retokenization is finished", async () => {
      const events = [];
      editor.onDidTokenize((event) => events.push(event));

      await lumine.packages.activatePackage("language-c");
      assert.equal(lumine.grammars.assignLanguageMode(editor.getBuffer(), "source.c"), true);
      await editor.getBuffer().getLanguageMode().ready;
      assert.equal(events.length, 1);
    });

    it("notifies onDidChangeGrammar observers", async () => {
      const events = [];
      editor.onDidChangeGrammar((grammar) => events.push(grammar));

      await lumine.packages.activatePackage("language-c");
      assert.equal(lumine.grammars.assignLanguageMode(editor.getBuffer(), "source.c"), true);
      assert.equal(events.length, 1);
      assert.equal(events[0].name, "C");
    });
  });

  describe("asynchronous indentation lifetime", () => {
    let fixtures, modes;
    const deferred = () => {
      let resolve, reject;
      const promise = new Promise((resolvePromise, rejectPromise) => {
        resolve = resolvePromise;
        reject = rejectPromise;
      });
      return { promise, resolve, reject };
    };
    class DeferredIndentLanguageMode extends NullLanguageMode {
      constructor(buffer) {
        super({ buffer });
        this.hints = [];
        this.transactions = [];
        this.useAsyncParsing = true;
        this.useAsyncIndent = true;
        modes.push(this);
      }

      requestHint() {
        const request = deferred();
        this.hints.push(request);
        return request.promise;
      }

      suggestedIndentForBufferRow() {
        return this.requestHint();
      }

      suggestedIndentForEditedBufferRow() {
        return this.requestHint();
      }

      suggestedIndentForBufferRows(startRow, endRow) {
        const indents = new Map();
        for (let row = startRow; row <= endRow; row++) indents.set(row, 2);
        return indents;
      }

      atTransactionEnd() {
        const request = deferred();
        this.transactions.push(request);
        return request.promise;
      }

      destroy() {
        this.destroyed = true;
        this.emitter.dispose();
      }
    }

    const buildFixture = () => {
      const buffer = new TextBuffer({ text: "first\nsecond" });
      const mode = new DeferredIndentLanguageMode(buffer);
      buffer.setLanguageMode(mode);
      const editor = new TextEditor({ buffer, tabLength: 2, softTabs: true });
      const survivor = new TextEditor({ buffer, tabLength: 2, softTabs: true });
      const fixture = { buffer, mode, editor, survivor };
      fixtures.push(fixture);
      return fixture;
    };
    const transaction = (row = 1) => ({
      range: new TextBuffer.Range([row, 0], [row, 6]),
      autoIndentRequests: 1,
    });

    beforeEach(() => {
      fixtures = [];
      modes = [];
    });
    afterEach(async () => {
      for (const fixture of fixtures) {
        fixture.editor.destroy();
        fixture.survivor.destroy();
      }
      for (const mode of modes) {
        for (const hint of mode.hints) hint.resolve(null);
        for (const request of mode.transactions) request.resolve({ range: null });
      }
      await Promise.all(
        modes
          .flatMap((mode) => [...mode.hints, ...mode.transactions])
          .map(({ promise }) => promise.catch(() => {})),
      );
    });

    for (const operation of ["autoIndentBufferRow", "autoDecreaseIndentForBufferRow"]) {
      for (const invalidation of ["close", "language change"]) {
        it(`ignores ${operation} after ${invalidation} without changing its shared buffer`, async (t) => {
          const fixture = buildFixture();
          t.mock.method(fixture.buffer, "groupLastChanges");
          const adjustment = fixture.editor[operation](1);
          if (invalidation === "close") fixture.editor.destroy();
          else fixture.buffer.setLanguageMode(new NullLanguageMode({ buffer: fixture.buffer }));
          fixture.mode.hints[0].resolve(2);
          await adjustment;

          assert.equal(fixture.buffer.isDestroyed(), false);
          assert.equal(fixture.buffer.getText(), "first\nsecond");
          assert.equal(fixture.buffer.groupLastChanges.mock.callCount(), 0);
        });
      }

      it(`applies the current ${operation} result and groups its undo history`, async (t) => {
        const fixture = buildFixture();
        t.mock.method(fixture.buffer, "groupLastChanges");
        const adjustment = fixture.editor[operation](1);
        fixture.mode.hints[0].resolve(2);
        await adjustment;

        assert.equal(fixture.buffer.getText(), "first\n    second");
        assert.equal(fixture.buffer.groupLastChanges.mock.callCount(), 1);
      });
    }

    for (const invalidation of ["close", "language change"]) {
      it(`does not schedule fallback indentation after ${invalidation}`, async (t) => {
        const fixture = buildFixture();
        t.mock.method(fixture.editor, "scheduleIndentAdjustment");
        const adjustment = fixture.editor.autoIndentBufferRow(1);
        if (invalidation === "close") fixture.editor.destroy();
        else fixture.buffer.setLanguageMode(new DeferredIndentLanguageMode(fixture.buffer));
        fixture.mode.hints[0].resolve(undefined);
        await adjustment;

        assert.equal(fixture.editor.scheduleIndentAdjustment.mock.callCount(), 0);
        assert.equal(fixture.buffer.getText(), "first\nsecond");
      });

      it(`does not apply a pending transaction's indentation after ${invalidation}`, async (t) => {
        const fixture = buildFixture();
        t.mock.method(fixture.editor, "autoIndentBufferRows");
        const adjustment = fixture.editor.scheduleIndentAdjustment();
        if (invalidation === "close") fixture.editor.destroy();
        else fixture.buffer.setLanguageMode(new NullLanguageMode({ buffer: fixture.buffer }));
        fixture.mode.transactions[0].resolve(transaction());
        await adjustment;

        assert.equal(fixture.editor.autoIndentBufferRows.mock.callCount(), 0);
        assert.equal(fixture.buffer.getText(), "first\nsecond");
        assert.equal(fixture.editor.autoIndentAtTransactionEndPromise, null);
      });
    }

    for (const newestFirst of [false, true]) {
      it(`keeps a forced replacement's ownership when the ${newestFirst ? "newer" : "older"} transaction finishes first`, async () => {
        const fixture = buildFixture();
        const older = fixture.editor.scheduleIndentAdjustment();
        const newer = fixture.editor.scheduleIndentAdjustment(true);
        const previousFlag = fixture.editor.didAdjustIndent;
        if (newestFirst) {
          fixture.mode.transactions[1].resolve(transaction(1));
          await newer;
          fixture.mode.transactions[0].resolve(transaction(0));
          await older;
        } else {
          fixture.mode.transactions[0].resolve(transaction(0));
          await older;
          assert.equal(fixture.editor.autoIndentAtTransactionEndPromise, newer);
          assert.equal(fixture.editor.didAdjustIndent, previousFlag);
          fixture.editor.scheduleIndentAdjustment();
          assert.equal(fixture.mode.transactions.length, 2);
          fixture.mode.transactions[1].resolve(transaction(1));
          await newer;
        }

        assert.equal(fixture.buffer.getText(), "first\n    second");
        assert.equal(fixture.editor.autoIndentAtTransactionEndPromise, null);
        assert.equal(fixture.editor.didAdjustIndent, false);
      });
    }

    for (const operation of [
      "autoIndentBufferRow",
      "autoDecreaseIndentForBufferRow",
      "scheduleIndentAdjustment",
    ]) {
      it(`preserves and reports the current ${operation} failure`, async (t) => {
        const fixture = buildFixture();
        const failure = new Error("Indentation failed");
        t.mock.method(console, "error", () => {});
        const adjustment = fixture.editor[operation](1);
        const request =
          operation === "scheduleIndentAdjustment"
            ? fixture.mode.transactions[0]
            : fixture.mode.hints[0];
        request.reject(failure);

        await assert.rejects(adjustment, (thrown) => thrown === failure);
        assert.deepEqual(
          console.error.mock.calls.map((call) => call.arguments),
          [["Failed to adjust editor indentation", failure]],
        );
        assert.equal(fixture.buffer.getText(), "first\nsecond");
      });

      it(`ignores the obsolete ${operation} failure after closing its editor`, async (t) => {
        const fixture = buildFixture();
        t.mock.method(console, "error", () => {});
        const adjustment = fixture.editor[operation](1);
        fixture.editor.destroy();
        const request =
          operation === "scheduleIndentAdjustment"
            ? fixture.mode.transactions[0]
            : fixture.mode.hints[0];
        request.reject(new Error("Old indentation failed"));

        await adjustment;
        assert.equal(console.error.mock.callCount(), 0);
        assert.equal(fixture.buffer.getText(), "first\nsecond");
      });
    }
  });

  describe("editor.autoIndent", () => {
    describe("when editor.autoIndent is false (default)", () => {
      describe("when `indent` is triggered", () => {
        it("does not auto-indent the line", () => {
          editor.setCursorBufferPosition([1, 30]);
          editor.insertText("\n ");
          assert.equal(editor.lineTextForBufferRow(2), " ");

          editor.update({ autoIndent: false });
          editor.indent();
          assert.equal(editor.lineTextForBufferRow(2), "  ");
        });
      });
    });

    describe("when editor.autoIndent is true", () => {
      beforeEach(() => {
        return editor.update({ autoIndent: true });
      });

      describe("when `indent` is triggered", () => {
        it("auto-indents the line", () => {
          editor.setCursorBufferPosition([1, 30]);
          editor.insertText("\n ");
          assert.equal(editor.lineTextForBufferRow(2), " ");

          editor.update({ autoIndent: true });
          editor.indent();
          assert.equal(editor.lineTextForBufferRow(2), "    ");
        });
      });

      describe("when a newline is added", () => {
        describe("when the line preceding the newline adds a new level of indentation", () => {
          it("indents the newline to one additional level of indentation beyond the preceding line", () => {
            editor.setCursorBufferPosition([1, Infinity]);
            editor.insertText("\n");
            assert.equal(editor.indentationForBufferRow(2), editor.indentationForBufferRow(1) + 1);
          });
        });

        describe("when the line preceding the newline doesn't add a level of indentation", () => {
          it("indents the new line to the same level as the preceding line", () => {
            editor.setCursorBufferPosition([5, 14]);
            editor.insertText("\n");
            assert.equal(editor.indentationForBufferRow(6), editor.indentationForBufferRow(5));
          });
        });

        describe("when the line preceding the newline is a comment", () => {
          it("maintains the indent of the commented line", async () => {
            editor.setCursorBufferPosition([0, 0]);
            editor.insertText("    //");
            editor.setCursorBufferPosition([0, Infinity]);
            editor.insertText("\n");
            assert.equal(editor.indentationForBufferRow(1), 2);
          });
        });

        describe("when the line preceding the newline contains only whitespace", () => {
          it("bases the new line's indentation on only the preceding line", () => {
            editor.setCursorBufferPosition([6, Infinity]);
            editor.insertText("\n  ");
            assert.ok(isEqual(editor.getCursorBufferPosition(), [7, 2]));

            editor.insertNewline();
            assert.equal(editor.lineTextForBufferRow(8), "  ");
          });
        });

        it("does not indent the line preceding the newline", () => {
          editor.setCursorBufferPosition([2, 0]);
          editor.insertText("  var this-line-should-be-indented-more\n");
          assert.equal(editor.indentationForBufferRow(1), 1);

          editor.update({ autoIndent: true });
          editor.setCursorBufferPosition([2, Infinity]);
          editor.insertText("\n");
          assert.equal(editor.indentationForBufferRow(1), 1);
          assert.equal(editor.indentationForBufferRow(2), 1);
        });

        describe("when the cursor is before whitespace", () => {
          it("retains the whitespace following the cursor on the new line", () => {
            editor.setText("  var sort = function() {}");
            editor.setCursorScreenPosition([0, 12]);
            editor.insertNewline();

            assert.equal(buffer.lineForRow(0), "  var sort =");
            assert.equal(buffer.lineForRow(1), "   function() {}");
            assert.ok(isEqual(editor.getCursorScreenPosition(), [1, 2]));
          });
        });
      });

      describe("when inserted text begins with a closing brace", () => {
        describe("when the preceding line opens the block", () => {
          it("decreases the indentation to match that of the preceding line", () => {
            editor.setCursorBufferPosition([1, Infinity]);
            editor.insertText("\n");
            assert.equal(editor.indentationForBufferRow(2), editor.indentationForBufferRow(1) + 1);
            editor.insertText("}");
            assert.equal(editor.indentationForBufferRow(2), editor.indentationForBufferRow(1));
          });
        });

        describe("when the preceding line does not open the block", () => {
          it("decreases the indentation to be one level below that of the preceding line", () => {
            editor.setCursorBufferPosition([3, Infinity]);
            editor.insertText("\n    ");
            assert.equal(editor.indentationForBufferRow(4), editor.indentationForBufferRow(3));
            editor.insertText("}");
            assert.equal(editor.indentationForBufferRow(4), editor.indentationForBufferRow(3) - 1);
          });

          it("doesn't break when decreasing the indentation on a row that has no indentation", () => {
            editor.setCursorBufferPosition([12, Infinity]);
            editor.insertText("\n}; # too many closing brackets!");
            assert.equal(editor.lineTextForBufferRow(13), "}; # too many closing brackets!");
          });
        });
      });

      describe("when inserted text does not begin a dedented syntax node", () => {
        it("does not decrease the indentation", () => {
          editor.setCursorBufferPosition([12, 0]);
          editor.insertText("  ");
          assert.equal(editor.lineTextForBufferRow(12), "  };");
          editor.insertText("\t\t");
          assert.equal(editor.lineTextForBufferRow(12), "  \t\t};");
        });
      });

      describe("when the current line does not contain a dedented syntax node", () => {
        it("leaves the line unchanged", () => {
          editor.setCursorBufferPosition([2, 4]);
          assert.equal(editor.indentationForBufferRow(2), editor.indentationForBufferRow(1) + 1);
          editor.insertText("foo");
          assert.equal(editor.indentationForBufferRow(2), editor.indentationForBufferRow(1) + 1);
        });
      });
    });
  });

  describe("atomic soft tabs", () => {
    it("skips tab-length runs of leading whitespace when moving the cursor", () => {
      editor.update({ tabLength: 4, atomicSoftTabs: true });

      editor.setCursorScreenPosition([2, 3]);
      assert.ok(isEqual(editor.getCursorScreenPosition(), [2, 4]));

      editor.update({ atomicSoftTabs: false });
      editor.setCursorScreenPosition([2, 3]);
      assert.ok(isEqual(editor.getCursorScreenPosition(), [2, 3]));

      editor.update({ atomicSoftTabs: true });
      editor.setCursorScreenPosition([2, 3]);
      assert.ok(isEqual(editor.getCursorScreenPosition(), [2, 4]));
    });
  });

  describe(".destroy()", () => {
    it("destroys marker layers associated with the text editor", () => {
      buffer.retain();
      const selectionsMarkerLayerId = editor.selectionsMarkerLayer.id;
      const foldsMarkerLayerId = editor.displayLayer.foldsMarkerLayer.id;
      editor.destroy();
      assert.equal(buffer.getMarkerLayer(selectionsMarkerLayerId), undefined);
      assert.equal(buffer.getMarkerLayer(foldsMarkerLayerId), undefined);
      buffer.release();
    });

    it("notifies ::onDidDestroy observers when the editor is destroyed", () => {
      let destroyObserverCalled = false;
      editor.onDidDestroy(() => (destroyObserverCalled = true));

      editor.destroy();
      assert.equal(destroyObserverCalled, true);
    });

    it("does not blow up when query methods are called afterward", () => {
      editor.destroy();
      editor.getGrammar();
      editor.getLastCursor();
      editor.lineTextForBufferRow(0);
    });

    it("emits the destroy event after destroying the editor's buffer", () => {
      const events = [];
      editor.getBuffer().onDidDestroy(() => {
        assert.equal(editor.isDestroyed(), true);
        events.push("buffer-destroyed");
      });
      editor.onDidDestroy(() => {
        assert.equal(buffer.isDestroyed(), true);
        events.push("editor-destroyed");
      });
      editor.destroy();
      assert.ok(isEqual(events, ["buffer-destroyed", "editor-destroyed"]));
    });
  });

  describe(".collapseBlankLines()", () => {
    it("collapses runs of blank lines across the whole buffer and preserves line endings", () => {
      buffer.setText("one\r\n\r\n\r\n\r\ntwo\r\n\r\n\r\nthree\r\n");
      buffer.clearUndoStack();

      editor.collapseBlankLines();

      assert.equal(buffer.getText(), "one\r\n\r\ntwo\r\n\r\nthree\r\n");
      editor.undo();
      assert.equal(buffer.getText(), "one\r\n\r\n\r\n\r\ntwo\r\n\r\n\r\nthree\r\n");
    });

    it("does not rewrite a single blank CRLF line or move its cursor", () => {
      buffer.setText("one\r\n\r\ntwo\r\n");
      buffer.clearUndoStack();
      editor.setCursorBufferPosition([1, 0]);
      const changes = [];
      buffer.onDidChange(({ changes: eventChanges }) => changes.push(...eventChanges));

      editor.collapseBlankLines();

      assert.equal(buffer.getText(), "one\r\n\r\ntwo\r\n");
      assert.ok(isEqual(editor.getCursorBufferPosition(), [1, 0]));
      assert.ok(isEqual(changes, []));
      assert.equal(buffer.undo(), false);
    });
  });

  describe(".collapseContentSpaces()", () => {
    it("collapses repeated content spaces without changing indentation", () => {
      buffer.setText("  one    two\n \t  three  four\nfive\t  six\n    \n");
      buffer.clearUndoStack();

      editor.collapseContentSpaces();

      assert.equal(buffer.getText(), "  one two\n \t  three four\nfive\t six\n    \n");
      editor.undo();
      assert.equal(buffer.getText(), "  one    two\n \t  three  four\nfive\t  six\n    \n");
    });
  });

  describe(".deleteToNextLineContent()", () => {
    it("deletes from an empty selection through the next line's indentation", () => {
      buffer.setText("one tail\n  two\nthree");
      editor.setCursorBufferPosition([0, 3]);

      editor.deleteToNextLineContent();

      assert.equal(buffer.getText(), "onetwo\nthree");
      assert.ok(isEqual(editor.getCursorBufferPosition(), [0, 3]));
    });

    it("uses the logical selection range regardless of selection direction", () => {
      buffer.setText("zero\none tail\n\t  two\nthree");
      editor.setSelectedBufferRange(
        [
          [0, 2],
          [1, 3],
        ],
        { reversed: true },
      );

      editor.deleteToNextLineContent();

      assert.equal(buffer.getText(), "zetwo\nthree");
    });

    it("treats a selection ending at column zero as ending on the preceding line", () => {
      buffer.setText("zero\none\n  two\nthree");
      editor.setSelectedBufferRange([
        [0, 2],
        [1, 0],
      ]);

      editor.deleteToNextLineContent();

      assert.equal(buffer.getText(), "zeone\n  two\nthree");
    });

    it("handles multiple selections in one transaction", () => {
      buffer.setText("a tail\n  b\nc tail\n\td\ne");
      buffer.clearUndoStack();
      editor.setSelectedBufferRanges([
        [
          [0, 1],
          [0, 1],
        ],
        [
          [2, 1],
          [2, 1],
        ],
      ]);

      editor.deleteToNextLineContent();

      assert.equal(buffer.getText(), "ab\ncd\ne");
      editor.undo();
      assert.equal(buffer.getText(), "a tail\n  b\nc tail\n\td\ne");
    });

    it("does nothing for an empty selection on the final line", () => {
      buffer.setText("one\ntwo");
      editor.setCursorBufferPosition([1, 1]);

      editor.deleteToNextLineContent();

      assert.equal(buffer.getText(), "one\ntwo");
    });

    it("deletes a non-empty final-line selection through the end of the buffer", () => {
      buffer.setText("one\ntwo tail");
      editor.setSelectedBufferRange([
        [1, 1],
        [1, 3],
      ]);

      editor.deleteToNextLineContent();

      assert.equal(buffer.getText(), "one\nt");
    });
  });

  describe(".joinLines()", () => {
    describe("when no text is selected", () => {
      describe("when the line below isn't empty", () => {
        it("joins the line below with the current line separated by a space and moves the cursor to the start of line that was moved up", () => {
          editor.setCursorBufferPosition([0, Infinity]);
          editor.insertText("  ");
          editor.setCursorBufferPosition([0]);
          editor.joinLines();
          assert.equal(
            editor.lineTextForBufferRow(0),
            "var quicksort = function () { var sort = function(items) {",
          );
          assert.ok(isEqual(editor.getCursorBufferPosition(), [0, 29]));
        });
      });

      describe("when the line below is empty", () => {
        it("deletes the line below and moves the cursor to the end of the line", () => {
          editor.setCursorBufferPosition([9]);
          editor.joinLines();
          assert.equal(editor.lineTextForBufferRow(9), "  };");
          assert.equal(
            editor.lineTextForBufferRow(10),
            "  return sort(Array.apply(this, arguments));",
          );
          assert.ok(isEqual(editor.getCursorBufferPosition(), [9, 4]));
        });
      });

      describe("when the cursor is on the last row", () => {
        it("does nothing", () => {
          editor.setCursorBufferPosition([Infinity, Infinity]);
          editor.joinLines();
          assert.equal(editor.lineTextForBufferRow(12), "};");
        });
      });

      describe("when the line is empty", () => {
        it("joins the line below with the current line with no added space", () => {
          editor.setCursorBufferPosition([10]);
          editor.joinLines();
          assert.equal(
            editor.lineTextForBufferRow(10),
            "return sort(Array.apply(this, arguments));",
          );
          assert.ok(isEqual(editor.getCursorBufferPosition(), [10, 0]));
        });
      });
    });

    describe("when text is selected", () => {
      describe("when the selection does not span multiple lines", () => {
        it("joins the line below with the current line separated by a space and retains the selected text", () => {
          editor.setSelectedBufferRange([
            [0, 1],
            [0, 3],
          ]);
          editor.joinLines();
          assert.equal(
            editor.lineTextForBufferRow(0),
            "var quicksort = function () { var sort = function(items) {",
          );
          assert.ok(
            isEqual(editor.getSelectedBufferRange(), [
              [0, 1],
              [0, 3],
            ]),
          );
        });
      });

      describe("when the selection spans multiple lines", () => {
        it("joins all selected lines separated by a space and retains the selected text", () => {
          editor.setSelectedBufferRange([
            [9, 3],
            [12, 1],
          ]);
          editor.joinLines();
          assert.equal(
            editor.lineTextForBufferRow(9),
            "  }; return sort(Array.apply(this, arguments)); };",
          );
          assert.ok(
            isEqual(editor.getSelectedBufferRange(), [
              [9, 3],
              [9, 49],
            ]),
          );
        });
      });
    });
  });

  describe(".duplicateLines()", () => {
    it("for each selection, duplicates all buffer lines intersected by the selection", async () => {
      await editor.foldBufferRow(4);
      editor.setCursorBufferPosition([2, 5]);
      editor.addSelectionForBufferRange(
        [
          [3, 0],
          [8, 0],
        ],
        {
          preserveFolds: true,
        },
      );

      editor.duplicateLines();

      assert.equal(
        editor.getTextInBufferRange([
          [2, 0],
          [13, 5],
        ]),
        dedent`
        if (items.length <= 1) return items;
        if (items.length <= 1) return items;
        var pivot = items.shift(), current, left = [], right = [];
        while(items.length > 0) {
          current = items.shift();
          current < pivot ? left.push(current) : right.push(current);
        }
        var pivot = items.shift(), current, left = [], right = [];
        while(items.length > 0) {
          current = items.shift();
          current < pivot ? left.push(current) : right.push(current);
        }\
      `
          .split("\n")
          .map((l) => `    ${l}`)
          .join("\n"),
      );
      assert.ok(
        isEqual(editor.getSelectedBufferRanges(), [
          [
            [3, 5],
            [3, 5],
          ],
          [
            [9, 0],
            [14, 0],
          ],
        ]),
      );

      // folds are also duplicated
      assert.equal(editor.isFoldedAtScreenRow(5), true);
      assert.equal(editor.isFoldedAtScreenRow(7), true);
      assert.equal(
        editor.lineTextForScreenRow(7),
        `    while(items.length > 0) {${editor.displayLayer.foldCharacter}}`,
      );
      assert.equal(
        editor.lineTextForScreenRow(8),
        "    return sort(left).concat(pivot).concat(sort(right));",
      );
    });

    it("duplicates all folded lines for empty selections on lines containing folds", async () => {
      await editor.foldBufferRow(4);
      editor.setCursorBufferPosition([4, 0]);

      editor.duplicateLines();

      assert.equal(
        editor.getTextInBufferRange([
          [2, 0],
          [11, 5],
        ]),
        dedent`
        if (items.length <= 1) return items;
        var pivot = items.shift(), current, left = [], right = [];
        while(items.length > 0) {
          current = items.shift();
          current < pivot ? left.push(current) : right.push(current);
        }
        while(items.length > 0) {
          current = items.shift();
          current < pivot ? left.push(current) : right.push(current);
        }
      `
          .split("\n")
          .map((l) => `    ${l}`)
          .join("\n"),
      );
      assert.ok(
        isEqual(editor.getSelectedBufferRange(), [
          [8, 0],
          [8, 0],
        ]),
      );
    });

    it("can duplicate the last line of the buffer", () => {
      editor.setSelectedBufferRange([
        [11, 0],
        [12, 2],
      ]);
      editor.duplicateLines();
      assert.equal(
        editor.getTextInBufferRange([
          [11, 0],
          [14, 2],
        ]),
        "  " +
          dedent`
          return sort(Array.apply(this, arguments));
        };
          return sort(Array.apply(this, arguments));
        };
      `.trim(),
      );
      assert.ok(
        isEqual(editor.getSelectedBufferRange(), [
          [13, 0],
          [14, 2],
        ]),
      );
    });

    it("only duplicates lines containing multiple selections once", () => {
      editor.setText(dedent`
        aaaaaa
        bbbbbb
        cccccc
        dddddd
      `);
      editor.setSelectedBufferRanges([
        [
          [0, 1],
          [0, 2],
        ],
        [
          [0, 3],
          [0, 4],
        ],
        [
          [2, 1],
          [2, 2],
        ],
        [
          [2, 3],
          [3, 1],
        ],
        [
          [3, 3],
          [3, 4],
        ],
      ]);
      editor.duplicateLines();
      assert.equal(
        editor.getText(),
        dedent`
        aaaaaa
        aaaaaa
        bbbbbb
        cccccc
        dddddd
        cccccc
        dddddd
      `,
      );
      assert.ok(
        isEqual(editor.getSelectedBufferRanges(), [
          [
            [1, 1],
            [1, 2],
          ],
          [
            [1, 3],
            [1, 4],
          ],
          [
            [5, 1],
            [5, 2],
          ],
          [
            [5, 3],
            [6, 1],
          ],
          [
            [6, 3],
            [6, 4],
          ],
        ]),
      );
    });
  });

  describe("when the editor contains surrogate pair characters", () => {
    it("correctly backspaces over them", () => {
      editor.setText("\uD835\uDF97\uD835\uDF97\uD835\uDF97");
      editor.moveToBottom();
      editor.backspace();
      assert.equal(editor.getText(), "\uD835\uDF97\uD835\uDF97");
      editor.backspace();
      assert.equal(editor.getText(), "\uD835\uDF97");
      editor.backspace();
      assert.equal(editor.getText(), "");
    });

    it("correctly deletes over them", () => {
      editor.setText("\uD835\uDF97\uD835\uDF97\uD835\uDF97");
      editor.moveToTop();
      editor.delete();
      assert.equal(editor.getText(), "\uD835\uDF97\uD835\uDF97");
      editor.delete();
      assert.equal(editor.getText(), "\uD835\uDF97");
      editor.delete();
      assert.equal(editor.getText(), "");
    });

    it("correctly moves over them", () => {
      editor.setText("\uD835\uDF97\uD835\uDF97\uD835\uDF97\n");
      editor.moveToTop();
      editor.moveRight();
      assert.ok(isEqual(editor.getCursorBufferPosition(), [0, 2]));
      editor.moveRight();
      assert.ok(isEqual(editor.getCursorBufferPosition(), [0, 4]));
      editor.moveRight();
      assert.ok(isEqual(editor.getCursorBufferPosition(), [0, 6]));
      editor.moveRight();
      assert.ok(isEqual(editor.getCursorBufferPosition(), [1, 0]));
      editor.moveLeft();
      assert.ok(isEqual(editor.getCursorBufferPosition(), [0, 6]));
      editor.moveLeft();
      assert.ok(isEqual(editor.getCursorBufferPosition(), [0, 4]));
      editor.moveLeft();
      assert.ok(isEqual(editor.getCursorBufferPosition(), [0, 2]));
      editor.moveLeft();
      assert.ok(isEqual(editor.getCursorBufferPosition(), [0, 0]));
    });
  });

  describe("when the editor contains variation sequence character pairs", () => {
    it("correctly backspaces over them", () => {
      editor.setText("\u2714\uFE0E\u2714\uFE0E\u2714\uFE0E");
      editor.moveToBottom();
      editor.backspace();
      assert.equal(editor.getText(), "\u2714\uFE0E\u2714\uFE0E");
      editor.backspace();
      assert.equal(editor.getText(), "\u2714\uFE0E");
      editor.backspace();
      assert.equal(editor.getText(), "");
    });

    it("correctly deletes over them", () => {
      editor.setText("\u2714\uFE0E\u2714\uFE0E\u2714\uFE0E");
      editor.moveToTop();
      editor.delete();
      assert.equal(editor.getText(), "\u2714\uFE0E\u2714\uFE0E");
      editor.delete();
      assert.equal(editor.getText(), "\u2714\uFE0E");
      editor.delete();
      assert.equal(editor.getText(), "");
    });

    it("correctly moves over them", () => {
      editor.setText("\u2714\uFE0E\u2714\uFE0E\u2714\uFE0E\n");
      editor.moveToTop();
      editor.moveRight();
      assert.ok(isEqual(editor.getCursorBufferPosition(), [0, 2]));
      editor.moveRight();
      assert.ok(isEqual(editor.getCursorBufferPosition(), [0, 4]));
      editor.moveRight();
      assert.ok(isEqual(editor.getCursorBufferPosition(), [0, 6]));
      editor.moveRight();
      assert.ok(isEqual(editor.getCursorBufferPosition(), [1, 0]));
      editor.moveLeft();
      assert.ok(isEqual(editor.getCursorBufferPosition(), [0, 6]));
      editor.moveLeft();
      assert.ok(isEqual(editor.getCursorBufferPosition(), [0, 4]));
      editor.moveLeft();
      assert.ok(isEqual(editor.getCursorBufferPosition(), [0, 2]));
      editor.moveLeft();
      assert.ok(isEqual(editor.getCursorBufferPosition(), [0, 0]));
    });
  });

  describe(".setIndentationForBufferRow", () => {
    describe("when the editor uses soft tabs but the row has hard tabs", () => {
      it("only replaces whitespace characters", () => {
        editor.setSoftWrapped(true);
        editor.setText("\t1\n\t2");
        editor.setCursorBufferPosition([0, 0]);
        editor.setIndentationForBufferRow(0, 2);
        assert.equal(editor.getText(), "    1\n\t2");
      });
    });

    describe("when the indentation level is a non-integer", () => {
      it("does not throw an exception", () => {
        editor.setSoftWrapped(true);
        editor.setText("\t1\n\t2");
        editor.setCursorBufferPosition([0, 0]);
        editor.setIndentationForBufferRow(0, 2.1);
        assert.equal(editor.getText(), "    1\n\t2");
      });
    });
  });

  describe(".normalizeTabsInBufferRange()", () => {
    it("normalizes tabs depending on the editor's soft tab/tab length settings", () => {
      editor.setTabLength(1);
      editor.setSoftTabs(true);
      editor.setText("\t\t\t");
      editor.normalizeTabsInBufferRange([
        [0, 0],
        [0, 1],
      ]);
      assert.equal(editor.getText(), " \t\t");

      editor.setTabLength(2);
      editor.normalizeTabsInBufferRange([
        [0, 0],
        [Infinity, Infinity],
      ]);
      assert.equal(editor.getText(), "     ");

      editor.setSoftTabs(false);
      editor.normalizeTabsInBufferRange([
        [0, 0],
        [Infinity, Infinity],
      ]);
      assert.equal(editor.getText(), "     ");
    });
  });

  function attachEditorWithFiveRowsPerPage() {
    // Page commands move by screen rows. Keep them aligned with the asserted
    // buffer rows even when the spec window is too narrow for sample.js.
    editor.update({ autoHeight: false, softWrapped: false });
    const element = editor.getElement();
    globalThis.attachToDOM(element);
    element.measureDimensions();
    const { component } = element;
    const scrollbarHeight = component.canScrollHorizontally()
      ? component.getHorizontalScrollbarHeight()
      : 0;
    // getRowsPerPage rounds up, so discard the fractional pixel at the bottom.
    element.style.height = Math.floor(component.getLineHeight() * 5) + scrollbarHeight + "px";
    element.measureDimensions();
  }

  describe(".pageUp/Down()", () => {
    it("moves the cursor down one page length", () => {
      attachEditorWithFiveRowsPerPage();
      assert.equal(editor.getCursorBufferPosition().row, 0);

      assert.equal(editor.getRowsPerPage(), 5);

      editor.pageDown();
      assert.equal(editor.getCursorBufferPosition().row, 5);

      editor.pageDown();
      assert.equal(editor.getCursorBufferPosition().row, 10);

      editor.pageUp();
      assert.equal(editor.getCursorBufferPosition().row, 5);

      editor.pageUp();
      assert.equal(editor.getCursorBufferPosition().row, 0);
    });
  });

  describe(".selectPageUp/Down()", () => {
    it("selects one screen height of text up or down", () => {
      attachEditorWithFiveRowsPerPage();
      assert.equal(editor.getCursorBufferPosition().row, 0);

      editor.selectPageDown();
      assert.ok(
        isEqual(editor.getSelectedBufferRanges(), [
          [
            [0, 0],
            [5, 0],
          ],
        ]),
      );

      editor.selectPageDown();
      assert.ok(
        isEqual(editor.getSelectedBufferRanges(), [
          [
            [0, 0],
            [10, 0],
          ],
        ]),
      );

      editor.selectPageDown();
      assert.ok(
        isEqual(editor.getSelectedBufferRanges(), [
          [
            [0, 0],
            [12, 2],
          ],
        ]),
      );

      editor.moveToBottom();
      editor.selectPageUp();
      assert.ok(
        isEqual(editor.getSelectedBufferRanges(), [
          [
            [7, 0],
            [12, 2],
          ],
        ]),
      );

      editor.selectPageUp();
      assert.ok(
        isEqual(editor.getSelectedBufferRanges(), [
          [
            [2, 0],
            [12, 2],
          ],
        ]),
      );

      editor.selectPageUp();
      assert.ok(
        isEqual(editor.getSelectedBufferRanges(), [
          [
            [0, 0],
            [12, 2],
          ],
        ]),
      );
    });
  });

  describe("::scrollToScreenPosition(position, [options])", () => {
    it("triggers ::onDidRequestAutoscroll with the logical coordinates along with the options", (t) => {
      const scrollSpy = t.mock.fn();
      editor.onDidRequestAutoscroll(scrollSpy);

      editor.scrollToScreenPosition([8, 20]);
      editor.scrollToScreenPosition([8, 20], { mode: "center" });
      editor.scrollToScreenPosition([8, 20], { mode: "nearest", reversed: true });

      const screenRange = [
        [8, 20],
        [8, 20],
      ];
      assert.deepEqual(
        scrollSpy.mock.calls.map((call) =>
          call.arguments.map((event) => ({ ...event, screenRange: event.screenRange.serialize() })),
        ),
        [
          [{ screenRange, options: { mode: [0, 100] } }],
          [{ screenRange, options: { mode: [50, 50] } }],
          [{ screenRange, options: { mode: [0, 100], reversed: true } }],
        ],
      );
    });

    it("normalizes an explicit numeric mode to a pair of percentages without reordering it", (t) => {
      const scrollSpy = t.mock.fn();
      editor.onDidRequestAutoscroll(scrollSpy);

      editor.scrollToScreenPosition([8, 20], { mode: 25 });
      assert.ok(isEqual(scrollSpy.mock.calls.at(-1).arguments[0].options.mode, [25, 25]));

      // An inverted pair is the maximum-scroll form, not a mistake to fix up.
      editor.scrollToScreenPosition([8, 20], { mode: [75, 10] });
      assert.ok(isEqual(scrollSpy.mock.calls.at(-1).arguments[0].options.mode, [75, 10]));

      editor.scrollToScreenPosition([8, 20], { mode: [-5, 150] });
      assert.ok(isEqual(scrollSpy.mock.calls.at(-1).arguments[0].options.mode, [0, 100]));
    });

    it("does not mutate the options object it was given", () => {
      const options = { mode: 25 };
      editor.scrollToScreenPosition([8, 20], options);
      assert.ok(isEqual(options, { mode: 25 }));
    });
  });

  describe("::scrollToCursorPosition([options])", () => {
    it("defaults to nearest and resolves explicit center mode", (t) => {
      const scrollSpy = t.mock.fn();
      editor.onDidRequestAutoscroll(scrollSpy);
      editor.scrollToCursorPosition();
      assert.ok(isEqual(scrollSpy.mock.calls.at(-1).arguments[0].options.mode, [0, 100]));
      editor.scrollToCursorPosition({ mode: "center" });
      assert.ok(isEqual(scrollSpy.mock.calls.at(-1).arguments[0].options.mode, [50, 50]));
    });
  });

  describe("scroll past end", () => {
    it("returns true by default but can be customized", () => {
      assert.equal(editor.getScrollPastEnd(), true);
      editor.update({ scrollPastEnd: false });
      assert.equal(editor.getScrollPastEnd(), false);
      editor.update({ scrollPastEnd: true });
      assert.equal(editor.getScrollPastEnd(), true);
    });

    it("always returns false when autoHeight is on", () => {
      editor.update({ autoHeight: true, scrollPastEnd: true });
      assert.equal(editor.getScrollPastEnd(), false);
      editor.update({ autoHeight: false });
      assert.equal(editor.getScrollPastEnd(), true);
    });
  });

  describe("auto height", () => {
    it("returns true by default but can be customized", () => {
      editor = new TextEditor();
      assert.equal(editor.getAutoHeight(), true);
      editor.update({ autoHeight: false });
      assert.equal(editor.getAutoHeight(), false);
      editor.update({ autoHeight: true });
      assert.equal(editor.getAutoHeight(), true);
      editor.destroy();
    });
  });

  describe("auto width", () => {
    it("returns false by default but can be customized", () => {
      assert.equal(editor.getAutoWidth(), false);
      editor.update({ autoWidth: true });
      assert.equal(editor.getAutoWidth(), true);
      editor.update({ autoWidth: false });
      assert.equal(editor.getAutoWidth(), false);
    });
  });

  describe(".get/setPlaceholderText()", () => {
    it("can be created with placeholderText", () => {
      const newEditor = new TextEditor({
        mini: true,
        placeholderText: "yep",
      });
      assert.equal(newEditor.getPlaceholderText(), "yep");
    });

    it("models placeholderText and emits an event when changed", (t) => {
      let handler;
      editor.onDidChangePlaceholderText((handler = t.mock.fn()));

      assert.equal(editor.getPlaceholderText(), undefined);

      editor.setPlaceholderText("OK");
      assert.ok(handler.mock.calls.some((call) => isDeepStrictEqual(call.arguments, ["OK"])));
      assert.equal(editor.getPlaceholderText(), "OK");
    });
  });

  describe("gutters", () => {
    describe("the TextEditor constructor", () => {
      it("creates a line-number gutter", () => {
        assert.equal(editor.getGutters().length, 1);
        const lineNumberGutter = editor.gutterWithName("line-number");
        assert.equal(lineNumberGutter.name, "line-number");
        assert.equal(lineNumberGutter.priority, 0);
      });
    });

    describe("::addGutter", () => {
      it("can add a gutter", () => {
        assert.equal(editor.getGutters().length, 1); // line-number gutter
        const options = {
          name: "test-gutter",
          priority: 1,
        };
        const gutter = editor.addGutter(options);
        assert.equal(editor.getGutters().length, 2);
        assert.equal(editor.getGutters()[1], gutter);
        assert.equal(gutter.type, "decorated");
      });

      it("can add a custom line-number gutter", () => {
        assert.equal(editor.getGutters().length, 1);
        const options = {
          name: "another-gutter",
          priority: 2,
          type: "line-number",
        };
        const gutter = editor.addGutter(options);
        assert.equal(editor.getGutters().length, 2);
        assert.equal(editor.getGutters()[1], gutter);
        assert.equal(gutter.type, "line-number");
      });

      it("does not allow a custom gutter with the 'line-number' name.", () => {
        return assert.throws(editor.addGutter.bind(editor, { name: "line-number" }));
      });
    });

    describe("::decorateMarker", () => {
      let marker;

      beforeEach(() => {
        return (marker = editor.markBufferRange([
          [1, 0],
          [1, 0],
        ]));
      });

      it("reflects an added decoration when one of its custom gutters is decorated.", () => {
        const gutter = editor.addGutter({ name: "custom-gutter" });
        const decoration = gutter.decorateMarker(marker, {
          class: "custom-class",
        });
        const gutterDecorations = editor.getDecorations({
          type: "gutter",
          gutterName: "custom-gutter",
          class: "custom-class",
        });
        assert.equal(gutterDecorations.length, 1);
        assert.equal(gutterDecorations[0], decoration);
      });

      it("reflects an added decoration when its line-number gutter is decorated.", () => {
        const decoration = editor
          .gutterWithName("line-number")
          .decorateMarker(marker, { class: "test-class" });
        const gutterDecorations = editor.getDecorations({
          type: "line-number",
          gutterName: "line-number",
          class: "test-class",
        });
        assert.equal(gutterDecorations.length, 1);
        assert.equal(gutterDecorations[0], decoration);
      });
    });

    describe("::observeGutters", () => {
      let payloads, callback;

      beforeEach(() => {
        payloads = [];
        callback = (payload) => payloads.push(payload);
      });

      it("calls the callback immediately with each existing gutter, and with each added gutter after that.", () => {
        const lineNumberGutter = editor.gutterWithName("line-number");
        editor.observeGutters(callback);
        assert.ok(isEqual(payloads, [lineNumberGutter]));
        const gutter1 = editor.addGutter({ name: "test-gutter-1" });
        assert.ok(isEqual(payloads, [lineNumberGutter, gutter1]));
        const gutter2 = editor.addGutter({ name: "test-gutter-2" });
        assert.ok(isEqual(payloads, [lineNumberGutter, gutter1, gutter2]));
      });

      it("does not call the callback when a gutter is removed.", () => {
        const gutter = editor.addGutter({ name: "test-gutter" });
        editor.observeGutters(callback);
        payloads = [];
        gutter.destroy();
        assert.ok(isEqual(payloads, []));
      });

      it("does not call the callback after the subscription has been disposed.", () => {
        const subscription = editor.observeGutters(callback);
        payloads = [];
        subscription.dispose();
        editor.addGutter({ name: "test-gutter" });
        assert.ok(isEqual(payloads, []));
      });
    });

    describe("::onDidAddGutter", () => {
      let payloads, callback;

      beforeEach(() => {
        payloads = [];
        callback = (payload) => payloads.push(payload);
      });

      it("calls the callback with each newly-added gutter, but not with existing gutters.", () => {
        editor.onDidAddGutter(callback);
        assert.ok(isEqual(payloads, []));
        const gutter = editor.addGutter({ name: "test-gutter" });
        assert.ok(isEqual(payloads, [gutter]));
      });

      it("does not call the callback after the subscription has been disposed.", () => {
        const subscription = editor.onDidAddGutter(callback);
        payloads = [];
        subscription.dispose();
        editor.addGutter({ name: "test-gutter" });
        assert.ok(isEqual(payloads, []));
      });
    });

    describe("::onDidRemoveGutter", () => {
      let payloads, callback;

      beforeEach(() => {
        payloads = [];
        callback = (payload) => payloads.push(payload);
      });

      it("calls the callback when a gutter is removed.", () => {
        const gutter = editor.addGutter({ name: "test-gutter" });
        editor.onDidRemoveGutter(callback);
        assert.ok(isEqual(payloads, []));
        gutter.destroy();
        assert.ok(isEqual(payloads, ["test-gutter"]));
      });

      it("does not call the callback after the subscription has been disposed.", () => {
        const gutter = editor.addGutter({ name: "test-gutter" });
        const subscription = editor.onDidRemoveGutter(callback);
        subscription.dispose();
        gutter.destroy();
        assert.ok(isEqual(payloads, []));
      });
    });
  });

  describe("decorations", () => {
    describe("::decorateMarker", () => {
      it("includes the decoration in the object returned from ::decorationsStateForScreenRowRange", () => {
        const marker = editor.markBufferRange([
          [2, 4],
          [6, 8],
        ]);
        const decoration = editor.decorateMarker(marker, {
          type: "highlight",
          class: "foo",
        });
        assert.ok(
          isEqual(editor.decorationsStateForScreenRowRange(0, 5)[decoration.id], {
            properties: {
              id: decoration.id,
              order: Infinity,
              type: "highlight",
              class: "foo",
            },
            screenRange: marker.getScreenRange(),
            bufferRange: marker.getBufferRange(),
            rangeIsReversed: false,
          }),
        );
      });

      it("does not throw errors after the marker's containing layer is destroyed", () => {
        const layer = editor.addMarkerLayer();
        layer.markBufferRange([
          [2, 4],
          [6, 8],
        ]);

        layer.destroy();
        editor.decorationsStateForScreenRowRange(0, 5);
      });
    });

    describe("::decorateMarkerLayer", () => {
      it("based on the markers in the layer, includes multiple decoration objects with the same properties and different ranges in the object returned from ::decorationsStateForScreenRowRange", () => {
        const layer1 = editor.getBuffer().addMarkerLayer();
        const marker1 = layer1.markRange([
          [2, 4],
          [6, 8],
        ]);
        const marker2 = layer1.markRange([
          [11, 0],
          [11, 12],
        ]);
        const layer2 = editor.getBuffer().addMarkerLayer();
        const marker3 = layer2.markRange([
          [8, 0],
          [9, 0],
        ]);

        const layer1Decoration1 = editor.decorateMarkerLayer(layer1, {
          type: "highlight",
          class: "foo",
        });
        const layer1Decoration2 = editor.decorateMarkerLayer(layer1, {
          type: "highlight",
          class: "bar",
        });
        const layer2Decoration = editor.decorateMarkerLayer(layer2, {
          type: "highlight",
          class: "baz",
        });

        let decorationState = editor.decorationsStateForScreenRowRange(0, 13);

        assert.ok(
          isEqual(decorationState[`${layer1Decoration1.id}-${marker1.id}`], {
            properties: { type: "highlight", class: "foo" },
            screenRange: marker1.getRange(),
            bufferRange: marker1.getRange(),
            rangeIsReversed: false,
          }),
        );
        assert.ok(
          isEqual(decorationState[`${layer1Decoration1.id}-${marker2.id}`], {
            properties: { type: "highlight", class: "foo" },
            screenRange: marker2.getRange(),
            bufferRange: marker2.getRange(),
            rangeIsReversed: false,
          }),
        );
        assert.ok(
          isEqual(decorationState[`${layer1Decoration2.id}-${marker1.id}`], {
            properties: { type: "highlight", class: "bar" },
            screenRange: marker1.getRange(),
            bufferRange: marker1.getRange(),
            rangeIsReversed: false,
          }),
        );
        assert.ok(
          isEqual(decorationState[`${layer1Decoration2.id}-${marker2.id}`], {
            properties: { type: "highlight", class: "bar" },
            screenRange: marker2.getRange(),
            bufferRange: marker2.getRange(),
            rangeIsReversed: false,
          }),
        );
        assert.ok(
          isEqual(decorationState[`${layer2Decoration.id}-${marker3.id}`], {
            properties: { type: "highlight", class: "baz" },
            screenRange: marker3.getRange(),
            bufferRange: marker3.getRange(),
            rangeIsReversed: false,
          }),
        );

        layer1Decoration1.destroy();

        decorationState = editor.decorationsStateForScreenRowRange(0, 12);
        assert.equal(decorationState[`${layer1Decoration1.id}-${marker1.id}`], undefined);
        assert.equal(decorationState[`${layer1Decoration1.id}-${marker2.id}`], undefined);
        assert.ok(
          isEqual(decorationState[`${layer1Decoration2.id}-${marker1.id}`], {
            properties: { type: "highlight", class: "bar" },
            screenRange: marker1.getRange(),
            bufferRange: marker1.getRange(),
            rangeIsReversed: false,
          }),
        );
        assert.ok(
          isEqual(decorationState[`${layer1Decoration2.id}-${marker2.id}`], {
            properties: { type: "highlight", class: "bar" },
            screenRange: marker2.getRange(),
            bufferRange: marker2.getRange(),
            rangeIsReversed: false,
          }),
        );
        assert.ok(
          isEqual(decorationState[`${layer2Decoration.id}-${marker3.id}`], {
            properties: { type: "highlight", class: "baz" },
            screenRange: marker3.getRange(),
            bufferRange: marker3.getRange(),
            rangeIsReversed: false,
          }),
        );

        layer1Decoration2.setPropertiesForMarker(marker1, {
          type: "highlight",
          class: "quux",
        });
        decorationState = editor.decorationsStateForScreenRowRange(0, 12);
        assert.ok(
          isEqual(decorationState[`${layer1Decoration2.id}-${marker1.id}`], {
            properties: { type: "highlight", class: "quux" },
            screenRange: marker1.getRange(),
            bufferRange: marker1.getRange(),
            rangeIsReversed: false,
          }),
        );

        layer1Decoration2.setPropertiesForMarker(marker1, null);
        decorationState = editor.decorationsStateForScreenRowRange(0, 12);
        assert.ok(
          isEqual(decorationState[`${layer1Decoration2.id}-${marker1.id}`], {
            properties: { type: "highlight", class: "bar" },
            screenRange: marker1.getRange(),
            bufferRange: marker1.getRange(),
            rangeIsReversed: false,
          }),
        );
      });
    });
  });

  describe("invisibles", () => {
    beforeEach(() => {
      editor.update({ showInvisibles: true });
    });

    it("substitutes invisible characters according to the given rules", () => {
      const previousLineText = editor.lineTextForScreenRow(0);
      editor.update({ invisibles: { eol: "?" } });
      assert.notEqual(editor.lineTextForScreenRow(0), previousLineText);
      assert.equal(editor.lineTextForScreenRow(0).endsWith("?"), true);
      assert.ok(isEqual(editor.getInvisibles(), { eol: "?" }));
    });

    it("does not use invisibles if showInvisibles is set to false", () => {
      editor.update({ invisibles: { eol: "?" } });
      assert.equal(editor.lineTextForScreenRow(0).endsWith("?"), true);

      editor.update({ showInvisibles: false });
      assert.equal(editor.lineTextForScreenRow(0).endsWith("?"), false);
    });
  });

  describe("soft-wrap column limits", () => {
    it("wraps at the viewport width up to the maximum unless the editor is mini", () => {
      editor.update({
        editorWidthInChars: 30,
        softWrapped: true,
        softWrapMaxColumn: 20,
      });

      assert.equal(editor.lineTextForScreenRow(0), "var quicksort = ");

      editor.update({ editorWidthInChars: 10 });
      assert.equal(editor.lineTextForScreenRow(0), "var ");

      editor.update({ mini: true });
      assert.equal(editor.lineTextForScreenRow(0), "var quicksort = function () {");
    });

    it("keeps the minimum in a narrow editor and treats zero limits as unrestricted", () => {
      editor.update({
        editorWidthInChars: 10,
        softWrapped: true,
        softWrapMinColumn: 20,
      });
      assert.equal(editor.getSoftWrapColumn(), 20);
      assert.equal(editor.lineTextForScreenRow(0), "var quicksort = ");

      editor.update({ softWrapMinColumn: 0, softWrapMaxColumn: 0 });
      assert.equal(editor.getSoftWrapColumn(), 10);
      editor.update({ editorWidthInChars: 120 });
      assert.equal(editor.getSoftWrapColumn(), 120);
    });

    it("keeps a fixed width when both limits match and lets the maximum win conflicts", () => {
      editor.update({
        editorWidthInChars: 10,
        softWrapped: true,
        softWrapMinColumn: 80,
        softWrapMaxColumn: 80,
      });
      assert.equal(editor.getSoftWrapColumn(), 80);
      editor.update({ editorWidthInChars: 120 });
      assert.equal(editor.getSoftWrapColumn(), 80);

      editor.update({ softWrapMinColumn: 100, softWrapMaxColumn: 40 });
      assert.equal(editor.getSoftWrapColumn(), 40);
      editor.setSoftWrapped(false);
      assert.equal(editor.getSoftWrapColumn(), editor.unwrappedLineLengthLimit);
    });

    it("keeps formatting preferences independent and copies the column limits", () => {
      editor.update({
        editorWidthInChars: 120,
        softWrapped: true,
        softWrapMinColumn: 20,
        softWrapMaxColumn: 80,
      });
      editor.update({ preferredLineLength: 40 });
      assert.equal(editor.getSoftWrapColumn(), 80);
      assert.equal(editor.getPreferredLineLength(), 40);

      const copy = editor.copy();
      assert.equal(copy.getSoftWrapMinColumn(), 20);
      assert.equal(copy.getSoftWrapMaxColumn(), 80);
      assert.equal(copy.getSoftWrapColumn(), 80);
      copy.destroy();
    });

    it("publishes preferred length changes without changing soft wrap or document text", (t) => {
      editor.update({
        preferredLineLength: 80,
        editorWidthInChars: 120,
        softWrapped: true,
        softWrapMaxColumn: 100,
      });
      const text = editor.getText();
      const columns = [];
      const softWrapChanged = t.mock.fn();
      const wrapSubscription = editor.onDidChangeSoftWrapColumn(softWrapChanged);
      const subscription = editor.onDidChangePreferredLineLength((column) => {
        assert.equal(editor.getPreferredLineLength(), column);
        columns.push(column);
      });

      editor.update({ preferredLineLength: 60 });
      editor.update({ preferredLineLength: 60 });
      editor.update({ preferredLineLength: 90 });
      assert.ok(isEqual(columns, [60, 90]));
      assert.equal(editor.getSoftWrapColumn(), 100);
      assert.equal(softWrapChanged.mock.callCount(), 0);
      assert.equal(editor.getText(), text);

      subscription.dispose();
      editor.update({ preferredLineLength: 70 });
      assert.ok(isEqual(columns, [60, 90]));
      wrapSubscription.dispose();
    });

    it("publishes effective column changes after the display layer updates", () => {
      editor.update({
        editorWidthInChars: 120,
        softWrapped: true,
        softWrapMinColumn: 20,
        softWrapMaxColumn: 80,
      });
      const columns = [];
      const subscription = editor.onDidChangeSoftWrapColumn((column) => {
        assert.equal(editor.displayLayer.softWrapColumn, column);
        columns.push(column);
      });

      editor.update({ editorWidthInChars: 100, preferredLineLength: 40 });
      editor.update({ softWrapMaxColumn: 70 });
      editor.update({ editorWidthInChars: 10 });
      editor.update({ editorWidthInChars: 15 });
      editor.setSoftWrapped(false);
      editor.update({ softWrapMinColumn: 30 });
      editor.setSoftWrapped(true);
      assert.ok(isEqual(columns, [70, 20, editor.unwrappedLineLengthLimit, 30]));
      subscription.dispose();
    });

    it("publishes large-document projection changes after the buffer commits", () => {
      editor.update({ editorWidthInChars: 80, softWrapped: true });
      const columns = [];
      const subscription = editor.onDidChangeSoftWrapColumn((column) => {
        assert.equal(editor.getSoftWrapColumn(), column);
        assert.equal(editor.displayLayer.softWrapColumn, column);
        columns.push(column);
      });

      editor.setText("x\n".repeat(LARGE_DOCUMENT_ROWS - 1));
      editor.setText("small");
      assert.ok(isEqual(columns, [Infinity, 80]));
      subscription.dispose();
    });

    it("lets auto-width content determine its width instead of wrapping to the viewport", () => {
      const fullLine = editor.lineTextForBufferRow(0);
      editor.update({
        editorWidthInChars: 10,
        softWrapped: true,
        softWrapMaxColumn: 20,
      });
      assert.notEqual(editor.lineTextForScreenRow(0), fullLine);

      editor.update({ autoWidth: true });
      assert.equal(editor.displayLayer.softWrapColumn, editor.unwrappedLineLengthLimit);
      assert.equal(editor.lineTextForScreenRow(0), fullLine);

      editor.update({ autoWidth: false });
      assert.equal(editor.displayLayer.softWrapColumn, 10);
      assert.notEqual(editor.lineTextForScreenRow(0), fullLine);
    });
  });

  describe("softWrapHangingIndentLength", () => {
    it("controls how much extra indentation is applied to soft-wrapped lines", () => {
      editor.setText("123456789");
      editor.update({
        editorWidthInChars: 8,
        softWrapped: true,
        softWrapHangingIndentLength: 2,
      });
      assert.deepEqual(editor.lineTextForScreenRow(1), "  9");

      editor.update({ softWrapHangingIndentLength: 4 });
      assert.deepEqual(editor.lineTextForScreenRow(1), "    9");
    });
  });

  describe("::getElement", () => {
    it("returns an element", () => {
      return assert.equal(editor.getElement() instanceof HTMLElement, true);
    });
  });

  describe("unwrappedLineLengthLimit", () => {
    it("sets the maximum line length in the editor before soft wrapping is forced", () => {
      editor.setSoftWrapped(false);
      assert.equal(editor.getSoftWrapColumn(), 500);
      editor.update({
        unwrappedLineLengthLimit: 1500,
      });
      assert.equal(editor.getSoftWrapColumn(), 1500);
    });
  });
});

describe("TextEditor advanced behavior", () => {
  let editor;

  afterEach(() => {
    editor.destroy();
  });

  describe(".scopeDescriptorForBufferPosition(position)", () => {
    it("returns the null grammar scope before a language package is active", () => {
      editor = new TextEditor({ buffer: new TextBuffer() });
      const scopeDescriptor = editor.scopeDescriptorForBufferPosition([0, 0]);
      assert.ok(isEqual(scopeDescriptor.getScopesArray(), ["text.plain.null-grammar"]));
    });
  });

  describe(".getNonWordCharacters(position)", () => {
    it("reads the scoped setting in the null language mode", () => {
      editor = new TextEditor({ buffer: new TextBuffer() });
      lumine.config.set("editor.nonWordCharacters", "");

      assert.equal(editor.getNonWordCharacters([0, 0]), "");
    });
  });

  describe(".getCommentDelimitersForBufferPosition", () => {
    it("returns comment delimiters on a Tree-sitter grammar", async () => {
      editor = await lumine.workspace.open("sample.js", { autoIndent: false });
      await lumine.packages.activatePackage("language-javascript");

      let buffer = editor.getBuffer();

      let languageMode = new TreeSitterLanguageMode({
        buffer,
        grammar: lumine.grammars.grammarForScopeName("source.js"),
        grammars: lumine.grammars,
      });

      languageMode.useAsyncParsing = false;
      languageMode.useAsyncIndent = false;

      buffer.setLanguageMode(languageMode);
      await languageMode.ready;

      let delimiters = editor.getCommentDelimitersForBufferPosition([8, 0]);
      assert.ok(
        isEqual(delimiters, {
          line: "//",
          block: ["/*", "*/"],
        }),
      );
    });
  });

  describe(".syntaxTreeScopeDescriptorForBufferPosition(position)", () => {
    it("returns the Tree-sitter syntax path", async () => {
      editor = await lumine.workspace.open("sample.js", { autoIndent: false });
      await lumine.packages.activatePackage("language-javascript");

      let buffer = editor.getBuffer();

      let languageMode = new TreeSitterLanguageMode({
        buffer,
        grammar: lumine.grammars.grammarForScopeName("source.js"),
        grammars: lumine.grammars,
      });

      languageMode.useAsyncParsing = false;
      languageMode.useAsyncIndent = false;

      buffer.setLanguageMode(languageMode);
      await languageMode.ready;

      const syntaxTreeeScopeDescriptor = editor.syntaxTreeScopeDescriptorForBufferPosition([4, 17]);
      assert.ok(
        isEqual(syntaxTreeeScopeDescriptor.getScopesArray(), [
          "source.js",
          "program",
          "variable_declaration",
          "variable_declarator",
          "function_expression",
          "statement_block",
          "variable_declaration",
          "variable_declarator",
          "function_expression",
          "statement_block",
          "while_statement",
          "parenthesized_expression",
          "binary_expression",
          "member_expression",
          "property_identifier",
        ]),
      );
    });
  });

  describe(".whenGrammarSettled(options)", () => {
    let buffer, languageMode;

    beforeEach(async () => {
      editor = await lumine.workspace.open("sample.js", { autoIndent: false });
      await lumine.packages.activatePackage("language-javascript");
      buffer = editor.getBuffer();
      languageMode = buffer.getLanguageMode();
      await languageMode.ready;
    });

    function defer() {
      let resolve;
      let reject;
      const promise = new Promise((resolvePromise, rejectPromise) => {
        resolve = resolvePromise;
        reject = rejectPromise;
      });
      return { promise, resolve, reject };
    }

    it("resolves true for ready and null language modes", async () => {
      assert.equal(await editor.whenGrammarSettled(), true);

      buffer.setLanguageMode(null);
      assert.equal(await editor.whenGrammarSettled(), true);
    });

    it("waits for a real cold Tree-sitter parse", async () => {
      const coldBuffer = new TextBuffer({ text: "const cold = true;" });
      const coldLanguageMode = new TreeSitterLanguageMode({
        buffer: coldBuffer,
        grammar: lumine.grammars.grammarForScopeName("source.js"),
        grammars: lumine.grammars,
      });
      coldBuffer.setLanguageMode(coldLanguageMode);
      const coldEditor = new TextEditor({ buffer: coldBuffer });
      let settled = false;

      const result = coldEditor.whenGrammarSettled().then((value) => {
        settled = true;
        return value;
      });
      assert.equal(settled, false);
      assert.equal(await result, true);
      assert.notEqual(coldLanguageMode.rootLanguageLayer.tree, null);

      coldEditor.destroy();
      coldBuffer.destroy();
    });

    it("prefers the complete grammar-settlement hook", async (t) => {
      const grammarSettlement = defer();
      const atGrammarSettlement = t.mock.method(
        languageMode,
        "atGrammarSettlement",
        () => grammarSettlement.promise,
      );
      const atTransactionEnd = t.mock.method(languageMode, "atTransactionEnd", () => {
        throw new Error("must use complete grammar settlement");
      });

      const settled = editor.whenGrammarSettled();
      grammarSettlement.resolve({ parseError: null });

      assert.equal(await settled, true);
      assert.equal(atGrammarSettlement.mock.callCount(), 1);
      assert.equal(atTransactionEnd.mock.callCount(), 0);
    });

    it("falls back to ready and the current transaction without a settlement hook", async (t) => {
      const ready = defer();
      const transaction = defer();
      languageMode.atGrammarSettlement = undefined;
      languageMode.ready = ready.promise;
      const atTransactionEnd = t.mock.method(
        languageMode,
        "atTransactionEnd",
        () => transaction.promise,
      );

      const settled = editor.whenGrammarSettled();
      assert.equal(atTransactionEnd.mock.callCount(), 0);

      ready.resolve();
      await conditionPromise(() => atTransactionEnd.mock.callCount() === 1);
      transaction.resolve({ parseError: null });
      assert.equal(await settled, true);
    });

    it("resolves false when the grammar changes while waiting", async () => {
      const ready = defer();
      languageMode.ready = ready.promise;

      const settled = editor.whenGrammarSettled();
      buffer.setLanguageMode(null);

      assert.equal(await settled, false);
      ready.resolve();
      await ready.promise;
    });

    it("resolves false when destroyed while waiting", async () => {
      const readyForDestroy = defer();
      languageMode.ready = readyForDestroy.promise;
      const destroyedResult = editor.whenGrammarSettled();
      editor.destroy();
      assert.equal(await destroyedResult, false);
      readyForDestroy.resolve();
      await readyForDestroy.promise;
    });

    it("resolves false when aborted while waiting", async (t) => {
      const readyForAbort = defer();
      const settlement = t.mock.method(
        languageMode,
        "atGrammarSettlement",
        () => readyForAbort.promise,
      );
      const controller = new AbortController();
      const abortedResult = editor.whenGrammarSettled({ signal: controller.signal });
      controller.abort();
      assert.equal(await abortedResult, false);
      assert.equal(settlement.mock.calls.at(-1).arguments[0].aborted, true);
      readyForAbort.resolve();
      await readyForAbort.promise;
    });

    it("keeps a completed transaction when the caller aborts in the next microtask", async (t) => {
      const transaction = defer();
      const settlement = t.mock.method(
        languageMode,
        "atGrammarSettlement",
        () => transaction.promise,
      );
      const controller = new AbortController();
      const result = editor.whenGrammarSettled({ signal: controller.signal });
      transaction.resolve({});
      await transaction.promise;
      controller.abort();
      assert.equal(await result, true);
      assert.equal(settlement.mock.calls.at(-1).arguments[0].aborted, false);
    });

    it("cancels a settlement hook that replaces its mode before returning", async (t) => {
      const pending = defer();
      const settlement = t.mock.method(languageMode, "atGrammarSettlement", () => {
        buffer.setLanguageMode(null);
        return pending.promise;
      });

      assert.equal(await editor.whenGrammarSettled(), false);
      assert.equal(settlement.mock.calls.at(-1).arguments[0].aborted, true);
      pending.reject(new Error("Retired grammar"));
    });

    it("resolves false for a transaction parse error", async (t) => {
      t.mock.method(languageMode, "atTransactionEnd", async () => ({
        parseError: new Error("broken incremental parse"),
      }));

      assert.equal(await editor.whenGrammarSettled(), false);
    });

    it("rejects a parser-loading failure while the grammar remains current", async () => {
      languageMode.ready = Promise.reject(new Error("parser load failed"));

      await assert.rejects(editor.whenGrammarSettled(), { message: "parser load failed" });
    });
  });

  describe(".getSyntaxNodeAtBufferPosition(bufferPosition, where)", () => {
    it("returns null in the null language mode", () => {
      editor = new TextEditor({ buffer: new TextBuffer({ text: "plain text" }) });

      assert.equal(editor.getSyntaxNodeAtBufferPosition([0, 2]), null);
    });

    it("returns null before the first parse is ready", async () => {
      await lumine.packages.activatePackage("language-javascript");
      const buffer = new TextBuffer({ text: "const value = 1;" });
      const languageMode = new TreeSitterLanguageMode({
        buffer,
        grammar: lumine.grammars.grammarForScopeName("source.js"),
        grammars: lumine.grammars,
      });
      buffer.setLanguageMode(languageMode);
      editor = new TextEditor({ buffer });

      assert.equal(editor.getSyntaxNodeAtBufferPosition([0, 6]), null);
      assert.equal(
        editor.getSyntaxNodeContainingBufferRange([
          [0, 6],
          [0, 7],
        ]),
        null,
      );

      await languageMode.ready;
      assert.equal(editor.getSyntaxNodeAtBufferPosition([0, 6]).type, "identifier");
      assert.equal(
        editor.getSyntaxNodeContainingBufferRange([
          [0, 6],
          [0, 7],
        ]).type,
        "identifier",
      );
    });

    it("chooses the smallest node across layers, using depth only as a tie-breaker", async () => {
      await lumine.packages.activatePackage("language-html");
      await lumine.packages.activatePackage("language-javascript");
      editor = await lumine.workspace.open();
      const text = "const view = html`<section>Body</section>`;\nconst tied = html`plain`;";
      editor.setGrammar(lumine.grammars.grammarForScopeName("source.js"));
      editor.setText(text);
      await editor.getBuffer().getLanguageMode().atTransactionEnd();

      const nodeBreadth = (node) => node.endIndex - node.startIndex;
      const sectionPosition = editor
        .getBuffer()
        .positionForCharacterIndex(text.indexOf("section") + 1);
      const smallest = editor.getSyntaxNodeAtBufferPosition(sectionPosition);
      const sectionHtmlNode = editor.getSyntaxNodeAtBufferPosition(
        sectionPosition,
        (_node, grammar) => grammar.scopeName === "text.html.basic",
      );
      const sectionJavascriptNode = editor.getSyntaxNodeAtBufferPosition(
        sectionPosition,
        (_node, grammar) => grammar.scopeName === "source.js",
      );

      assert.equal(smallest.id, sectionHtmlNode.id);
      assert.equal(sectionHtmlNode.type, "tag_name");
      assert.equal(sectionHtmlNode.text, "section");
      assert.equal(sectionJavascriptNode.type, "string_fragment");
      assert.ok(nodeBreadth(sectionHtmlNode) < nodeBreadth(sectionJavascriptNode));

      const tiedPosition = editor
        .getBuffer()
        .positionForCharacterIndex(text.lastIndexOf("plain") + 1);
      const tiedSmallest = editor.getSyntaxNodeAtBufferPosition(tiedPosition);
      const tiedHtmlNode = editor.getSyntaxNodeAtBufferPosition(
        tiedPosition,
        (_node, grammar) => grammar.scopeName === "text.html.basic",
      );
      const tiedJavascriptNode = editor.getSyntaxNodeAtBufferPosition(
        tiedPosition,
        (_node, grammar) => grammar.scopeName === "source.js",
      );

      assert.equal(nodeBreadth(tiedHtmlNode), nodeBreadth(tiedJavascriptNode));
      assert.equal(tiedSmallest.id, tiedHtmlNode.id);
      assert.equal(tiedHtmlNode.type, "text");
      assert.equal(tiedJavascriptNode.type, "string_fragment");
    });
  });

  describe(".getSyntaxNodeContainingBufferRange(bufferRange, where)", () => {
    it("returns null in the null language mode", () => {
      editor = new TextEditor({ buffer: new TextBuffer({ text: "plain text" }) });

      assert.equal(
        editor.getSyntaxNodeContainingBufferRange([
          [0, 1],
          [0, 3],
        ]),
        null,
      );
    });

    it("uses only layers shared by both endpoints and passes their grammar to the predicate", async () => {
      await lumine.packages.activatePackage("language-html");
      await lumine.packages.activatePackage("language-javascript");
      editor = await lumine.workspace.open();
      const text = "const view = html`<section>Body</section>`;";
      editor.setGrammar(lumine.grammars.grammarForScopeName("source.js"));
      editor.setText(text);
      assert.equal(await editor.whenGrammarSettled(), true);

      const sectionIndex = text.indexOf("section");
      const sectionRange = [
        editor.getBuffer().positionForCharacterIndex(sectionIndex + 1),
        editor.getBuffer().positionForCharacterIndex(sectionIndex + 2),
      ];
      const htmlNode = editor.getSyntaxNodeContainingBufferRange(
        sectionRange,
        (_node, grammar) => grammar.scopeName === "text.html.basic",
      );
      assert.equal(htmlNode.type, "tag_name");

      const crossLayerRange = [
        editor.getBuffer().positionForCharacterIndex(text.indexOf("html")),
        sectionRange[1],
      ];
      const sharedNode = editor.getSyntaxNodeContainingBufferRange(crossLayerRange);
      const javascriptNode = editor.getSyntaxNodeContainingBufferRange(
        crossLayerRange,
        (_node, grammar) => grammar.scopeName === "source.js",
      );
      const injectedNode = editor.getSyntaxNodeContainingBufferRange(
        crossLayerRange,
        (_node, grammar) => grammar.scopeName === "text.html.basic",
      );
      assert.equal(sharedNode.id, javascriptNode.id);
      assert.ok(javascriptNode.startIndex <= text.indexOf("html"));
      assert.ok(javascriptNode.endIndex > sectionIndex + 2);
      assert.equal(injectedNode, null);
    });
  });

  describe("grammar query access", () => {
    let buffer, languageMode;

    function defer() {
      let resolve;
      const promise = new Promise((resolvePromise) => (resolve = resolvePromise));
      return { promise, resolve };
    }

    beforeEach(async () => {
      editor = await lumine.workspace.open("sample.js", { autoIndent: false });
      await lumine.packages.activatePackage("language-javascript");
      buffer = editor.getBuffer();
      languageMode = buffer.getLanguageMode();
      await languageMode.ready;
    });

    let testMocks;
    beforeEach((t) => {
      testMocks = t.mock;
    });

    async function startHangingCaptureRequest(options) {
      const getGroups = testMocks.method(
        languageMode,
        "getQueryCaptureGroups",
        _.constant(new Promise(() => {})),
      );
      const request = editor.getGrammarQueryCaptureGroups("tagsQuery", options);
      await conditionPromise(() => getGroups.mock.callCount() === 1);
      return { request };
    }

    it("reports declarations and returns resolved capture groups", async () => {
      editor.setText("function alpha() { return alpha; }");
      await languageMode.atTransactionEnd();

      assert.equal(editor.hasGrammarQuery("tagsQuery"), true);
      assert.equal(editor.hasGrammarQuery("missingQuery"), false);

      const groups = await editor.getGrammarQueryCaptureGroups("tagsQuery");
      const javascriptGroup = groups.find(({ grammar }) => grammar.scopeName === "source.js");
      assert.notEqual(javascriptGroup, undefined);
      assert.ok(javascriptGroup.captures.length > 0);
    });

    it("waits for topology work scheduled between public settlement and capture", async (t) => {
      const firstDrain = defer();
      const secondDrain = defer();
      const rootLayer = languageMode.rootLanguageLayer;
      const originalSettlement = languageMode.atGrammarSettlement.bind(languageMode);
      let settlementCount = 0;
      const atGrammarSettlement = t.mock.method(languageMode, "atGrammarSettlement", async () => {
        const transaction = await originalSettlement();
        settlementCount++;
        if (settlementCount === 1) {
          rootLayer.injectionPopulationDrainPromise = firstDrain.promise;
        } else if (settlementCount === 2) {
          rootLayer.injectionPopulationDrainPromise = secondDrain.promise;
        } else if (settlementCount === 3) {
          languageMode.refreshNextTransactionPromise();
        }
        return transaction;
      });
      let resolved = false;

      const request = editor.getGrammarQueryCaptureGroups("tagsQuery").then((groups) => {
        resolved = true;
        return groups;
      });
      await conditionPromise(() => atGrammarSettlement.mock.callCount() >= 2);
      assert.equal(resolved, false);

      rootLayer.injectionPopulationDrainPromise = null;
      firstDrain.resolve();
      await conditionPromise(() => atGrammarSettlement.mock.callCount() >= 3);
      assert.equal(resolved, false);

      rootLayer.injectionPopulationDrainPromise = null;
      secondDrain.resolve();
      await conditionPromise(() => atGrammarSettlement.mock.callCount() >= 4);
      assert.equal(resolved, false);

      languageMode.resolveNextTransactionPromise();
      const groups = await request;
      assert.ok(groups.length > 0);
    });

    it("returns safe empty results for null and already-aborted requests", async () => {
      const controller = new AbortController();
      controller.abort();
      assert.ok(
        isEqual(
          await editor.getGrammarQueryCaptureGroups("tagsQuery", { signal: controller.signal }),
          [],
        ),
      );

      buffer.setLanguageMode(null);
      assert.equal(editor.hasGrammarQuery("tagsQuery"), false);
      assert.ok(isEqual(await editor.getGrammarQueryCaptureGroups("tagsQuery"), []));
    });

    it("cancels capture collection when the language mode changes", async () => {
      const { request } = await startHangingCaptureRequest();
      buffer.setLanguageMode(null);

      assert.ok(isEqual(await request, []));
    });

    it("cancels capture collection when its signal is aborted", async () => {
      const controller = new AbortController();
      const { request } = await startHangingCaptureRequest({ signal: controller.signal });
      controller.abort();

      assert.ok(isEqual(await request, []));
    });

    it("cancels capture collection when the editor is destroyed", async () => {
      const { request } = await startHangingCaptureRequest();
      editor.destroy();

      assert.ok(isEqual(await request, []));
    });

    it("rejects a query failure while the grammar remains current", async (t) => {
      t.mock.method(languageMode, "getQueryCaptureGroups", async () => {
        throw new Error("capture query failed");
      });

      await assert.rejects(editor.getGrammarQueryCaptureGroups("tagsQuery"), {
        message: "capture query failed",
      });
    });
  });

  describe("when the file on disk is changed while we have pending modifications", () => {
    let destination;
    let disposables;
    let promptOnSaveConflictedFileOutcome;
    beforeEach(async (t) => {
      lumine.config.set("core.promptOnSaveConflictedFile", true);
      let projectPath = temp.mkdirSync("project-with-file-modification");
      destination = path.resolve(projectPath, "sample.js");
      fs.copyFileSync(
        path.resolve(
          require("node:path").resolve(__dirname, "../../spec"),
          "fixtures",
          "sample.js",
        ),
        destination,
      );
      disposables?.dispose();
      disposables = new CompositeDisposable();
      lumine.project.setPaths([projectPath]);
      editor = await lumine.workspace.open(destination);
      const buffer = editor.buffer;
      editor.update({ autoIndent: false });

      // Mock `Pane::promptOnSaveConflictedFile` in order to skip the presentation of the
      // dialog. Instead, we can choose the outcome of the prompt on a per-call
      // basis.
      // Built when the prompt is answered rather than ahead of it: a rejected
      // promise sitting in a variable counts as unhandled until something
      // finally asks for it.
      promptOnSaveConflictedFileOutcome = () => Promise.resolve();
      if (!Pane.prototype.promptOnSaveConflictedFile.calls) {
        t.mock.method(Pane.prototype, "promptOnSaveConflictedFile", () =>
          promptOnSaveConflictedFileOutcome(),
        );
      }

      await lumine.packages.activatePackage("language-javascript");
      const languageMode = buffer.getLanguageMode();
      if ("useAsyncParsing" in languageMode) {
        languageMode.useAsyncParsing = false;
        languageMode.useAsyncIndent = false;
      }
      if (languageMode.ready) {
        await languageMode.ready;
      }
      let contents = fs.readFileSync(destination, "utf8").toString();

      // Modify the buffer (replacing `var` with `let`) so that the buffer is
      // dirty…
      editor.setTextInBufferRange(
        [
          [0, 0],
          [0, 3],
        ],
        "let",
      );
      assert.equal(editor.getFileState(), "modified");

      // …then change the file on disk so that our modifications are orphaned.
      fs.writeFileSync(destination, `${contents}\n\n// changed`);

      // TEMP: The infrastructure is present to make this a more rigorous
      // end-to-end test (temp directories, etc.) but `pathwatcher` seems to
      // have trouble keeping up.
      //
      // Since the effect of conflict detection is to flip a particular flag on
      // the `TextBuffer`, we'll flip it manually here. The purpose of these
      // specs is to verify that the correct things happen _after_ a certain
      // condition is met; it's the job of `TextBuffer`’s specs to prove that
      // file-watching produces that condition.
      editor.buffer.setFileState("conflicted");
      assert.equal(editor.getFileState(), "conflicted");
    });

    afterEach(() => {
      return disposables?.dispose();
    });

    it("is considered to be in a conflicted state, but will overwrite with user confirmation", async () => {
      assert.equal(editor.getFileState(), "conflicted");

      let uncommittedContents = editor.getText();

      // We've got to save this editor via the `Pane::saveItem` interface to
      // trigger this conflict warning.
      let activePane = lumine.workspace.getActivePane();
      activePane.saveItem(editor);

      // User should be shown the dialog…
      await conditionPromise(() => {
        return Pane.prototype.promptOnSaveConflictedFile.mock.callCount() > 0;
      });

      await conditionPromise(() => editor.getFileState() === "unmodified");

      // …and whatever was in the buffer when we chose to overwrite should
      // match what's now present on disk.
      assert.equal(fs.readFileSync(destination, "utf8").toString(), uncommittedContents);

      // Now that we've written to disk, there's no longer a conflict.
      assert.equal(editor.getFileState(), "unmodified");
    });

    it("is considered to be in conflicted state and will not overwrite if user declines", async () => {
      let contentsOnDisk = fs.readFileSync(destination, "utf8").toString();
      assert.equal(editor.getFileState(), "conflicted");

      const rejection = new Pane.SaveConflictedError("Save cancelled due to conflict");
      rejection.path = destination;
      promptOnSaveConflictedFileOutcome = () => Promise.reject(rejection);
      let uncommittedContents = editor.getText();

      let activePane = lumine.workspace.getActivePane();
      const save = activePane.saveItem(editor);
      await conditionPromise(() => {
        return Pane.prototype.promptOnSaveConflictedFile.mock.callCount() > 0;
      });

      assert.equal(fs.readFileSync(destination, "utf8").toString(), contentsOnDisk);

      assert.equal(editor.getText(), uncommittedContents);

      // Since we cancelled the write, the conflict state should still be
      // present and unresolved.
      assert.equal(editor.getFileState(), "conflicted");
      await assert.rejects(save, (thrown) => thrown === rejection);
    });

    describe("but core.promptOnSaveConflictedFile is false", () => {
      beforeEach(() => {
        lumine.config.set("core.promptOnSaveConflictedFile", false);
      });

      it("is considered to be in a conflicted state, but will not prompt the user", async () => {
        assert.equal(editor.getFileState(), "conflicted");
        assert.equal(lumine.config.get("core.promptOnSaveConflictedFile"), false);

        let uncommittedContents = editor.getText();

        // We've got to save this editor via the `Pane::saveItem` interface to
        // trigger this conflict warning.
        let activePane = lumine.workspace.getActivePane();
        activePane.saveItem(editor);

        await conditionPromise(() => editor.getFileState() === "unmodified");

        // User should not have been shown the dialog…
        assert.equal(Pane.prototype.promptOnSaveConflictedFile.mock.callCount(), 0);

        // …yet whatever was in the buffer when we chose to overwrite should
        // match what's now present on disk.
        assert.equal(fs.readFileSync(destination, "utf8").toString(), uncommittedContents);

        // Now that we've written to disk, there's no longer a conflict.
        assert.equal(editor.getFileState(), "unmodified");
      });
    });
  });

  describe(".shouldPromptToSave()", () => {
    beforeEach(async (t) => {
      editor = await lumine.workspace.open("sample.js");
      editor.shouldPromptToSave.mock.restore();
      t.mock.method(lumine.stateStore, "isConnected", () => true);
    });

    it("returns true when buffer has unsaved changes", () => {
      assert.ok(!editor.shouldPromptToSave());
      editor.setText("changed");
      assert.ok(editor.shouldPromptToSave());
    });

    it("returns false when an editor's buffer is in use by more than one buffer", async () => {
      editor.setText("changed");

      lumine.workspace.getActivePane().splitRight();
      const editor2 = await lumine.workspace.open("sample.js", {
        autoIndent: false,
      });
      assert.ok(!editor.shouldPromptToSave());

      editor2.destroy();
      assert.ok(editor.shouldPromptToSave());
    });

    describe("when core.promptOnCloseDirtyBuffer is configured", () => {
      it("prompts for every dirty file state by default", () => {
        for (const fileState of ["modified", "conflicted", "removed"]) {
          editor.buffer.setFileState(fileState);
          assert.ok(editor.shouldPromptToSave());
        }
      });

      it("does not prompt for any dirty file state when disabled", () => {
        lumine.config.set("core.promptOnCloseDirtyBuffer", false);
        for (const fileState of ["modified", "conflicted", "removed"]) {
          editor.buffer.setFileState(fileState);
          assert.ok(!editor.shouldPromptToSave());
        }
      });
    });

    it("returns true when the window is closing if the file has changed on disk", async () => {
      editor.setText("initial stuff");
      let destination = temp.openSync("test-file").path;
      await editor.saveAs(destination);
      assert.equal(fs.readFileSync(destination, "utf8").toString(), "initial stuff");

      editor.setText("other stuff");
      let promise = new Promise((resolve) =>
        editor.onDidChangeFileState((fileState) => {
          if (fileState === "conflicted") resolve();
        }),
      );
      // Wait for the file watcher to be armed before mutating the file on disk;
      // otherwise the external change can land before the watch is live and the
      // conflict is never observed.
      await editor.getBuffer().getFileWatchStartPromise();
      fs.writeFileSync(editor.getPath(), "new stuff");
      assert.ok(
        !editor.shouldPromptToSave({
          windowCloseRequested: true,
          projectHasPaths: true,
        }),
      );

      await promise;
      assert.ok(
        editor.shouldPromptToSave({
          windowCloseRequested: true,
          projectHasPaths: true,
        }),
      );
    });

    it("returns true when the window is closing after the file was removed", () => {
      editor.buffer.setFileState("removed");
      assert.ok(
        editor.shouldPromptToSave({
          windowCloseRequested: true,
          projectHasPaths: true,
        }),
      );
    });

    it("returns false when the window is closing and the project has one or more directory paths", () => {
      editor.setText("changed");
      assert.ok(
        !editor.shouldPromptToSave({
          windowCloseRequested: true,
          projectHasPaths: true,
        }),
      );
    });

    it("returns false when the window is closing and the project has no directory paths", () => {
      editor.setText("changed");
      assert.ok(
        editor.shouldPromptToSave({
          windowCloseRequested: true,
          projectHasPaths: false,
        }),
      );
    });
  });

  describe(".toggleLineCommentsInSelection()", () => {
    beforeEach(async () => {
      await lumine.packages.activatePackage("language-javascript");
      editor = await lumine.workspace.open("sample.js");
    });

    it("toggles comments on the selected lines", () => {
      editor.setSelectedBufferRange([
        [4, 5],
        [7, 5],
      ]);
      editor.toggleLineCommentsInSelection();

      assert.equal(editor.lineTextForBufferRow(4), "    // while(items.length > 0) {");
      assert.equal(editor.lineTextForBufferRow(5), "    //   current = items.shift();");
      assert.equal(
        editor.lineTextForBufferRow(6),
        "    //   current < pivot ? left.push(current) : right.push(current);",
      );
      assert.equal(editor.lineTextForBufferRow(7), "    // }");
      assert.ok(
        isEqual(editor.getSelectedBufferRange(), [
          [4, 8],
          [7, 8],
        ]),
      );

      editor.toggleLineCommentsInSelection();
      assert.equal(editor.lineTextForBufferRow(4), "    while(items.length > 0) {");
      assert.equal(editor.lineTextForBufferRow(5), "      current = items.shift();");
      assert.equal(
        editor.lineTextForBufferRow(6),
        "      current < pivot ? left.push(current) : right.push(current);",
      );
      assert.equal(editor.lineTextForBufferRow(7), "    }");
    });

    it("does not comment the last line of a non-empty selection if it ends at column 0", () => {
      editor.setSelectedBufferRange([
        [4, 5],
        [7, 0],
      ]);
      editor.toggleLineCommentsInSelection();
      assert.equal(editor.lineTextForBufferRow(4), "    // while(items.length > 0) {");
      assert.equal(editor.lineTextForBufferRow(5), "    //   current = items.shift();");
      assert.equal(
        editor.lineTextForBufferRow(6),
        "    //   current < pivot ? left.push(current) : right.push(current);",
      );
      assert.equal(editor.lineTextForBufferRow(7), "    }");
    });

    it("uncomments lines if all lines match the comment regex", () => {
      editor.setSelectedBufferRange([
        [0, 0],
        [0, 1],
      ]);
      editor.toggleLineCommentsInSelection();
      assert.equal(editor.lineTextForBufferRow(0), "// var quicksort = function () {");

      editor.setSelectedBufferRange([
        [0, 0],
        [2, Infinity],
      ]);
      editor.toggleLineCommentsInSelection();
      assert.equal(editor.lineTextForBufferRow(0), "// // var quicksort = function () {");
      assert.equal(editor.lineTextForBufferRow(1), "//   var sort = function(items) {");
      assert.equal(editor.lineTextForBufferRow(2), "//     if (items.length <= 1) return items;");

      editor.setSelectedBufferRange([
        [0, 0],
        [2, Infinity],
      ]);
      editor.toggleLineCommentsInSelection();
      assert.equal(editor.lineTextForBufferRow(0), "// var quicksort = function () {");
      assert.equal(editor.lineTextForBufferRow(1), "  var sort = function(items) {");
      assert.equal(editor.lineTextForBufferRow(2), "    if (items.length <= 1) return items;");

      editor.setSelectedBufferRange([
        [0, 0],
        [0, Infinity],
      ]);
      editor.toggleLineCommentsInSelection();
      assert.equal(editor.lineTextForBufferRow(0), "var quicksort = function () {");
    });

    it("uncomments commented lines separated by an empty line", () => {
      editor.setSelectedBufferRange([
        [0, 0],
        [1, Infinity],
      ]);
      editor.toggleLineCommentsInSelection();
      assert.equal(editor.lineTextForBufferRow(0), "// var quicksort = function () {");
      assert.equal(editor.lineTextForBufferRow(1), "//   var sort = function(items) {");

      editor.getBuffer().insert([0, Infinity], "\n");

      editor.setSelectedBufferRange([
        [0, 0],
        [2, Infinity],
      ]);
      editor.toggleLineCommentsInSelection();
      assert.equal(editor.lineTextForBufferRow(0), "var quicksort = function () {");
      assert.equal(editor.lineTextForBufferRow(1), "");
      assert.equal(editor.lineTextForBufferRow(2), "  var sort = function(items) {");
    });

    it("preserves selection emptiness", () => {
      editor.setCursorBufferPosition([4, 0]);
      editor.toggleLineCommentsInSelection();
      assert.ok(editor.getLastSelection().isEmpty());
    });

    it("does not explode if the current language mode has no comment regex", () => {
      const editor = new TextEditor({
        buffer: new TextBuffer({ text: "hello" }),
      });
      editor.setSelectedBufferRange([
        [0, 0],
        [0, 5],
      ]);
      editor.toggleLineCommentsInSelection();
      assert.equal(editor.lineTextForBufferRow(0), "hello");
    });

    it("does nothing for empty lines and null grammar", () => {
      lumine.grammars.assignLanguageMode(editor, "text.plain.null-grammar");
      editor.setCursorBufferPosition([10, 0]);
      editor.toggleLineCommentsInSelection();
      assert.equal(editor.lineTextForBufferRow(10), "");
    });

    it("uncomments when the line lacks the trailing whitespace in the comment regex", () => {
      editor.setCursorBufferPosition([10, 0]);
      editor.toggleLineCommentsInSelection();

      assert.equal(editor.lineTextForBufferRow(10), "// ");
      assert.ok(
        isEqual(editor.getSelectedBufferRange(), [
          [10, 3],
          [10, 3],
        ]),
      );
      editor.backspace();
      assert.equal(editor.lineTextForBufferRow(10), "//");

      editor.toggleLineCommentsInSelection();
      assert.equal(editor.lineTextForBufferRow(10), "");
      assert.ok(
        isEqual(editor.getSelectedBufferRange(), [
          [10, 0],
          [10, 0],
        ]),
      );
    });

    it("uncomments when the line has leading whitespace", () => {
      editor.setCursorBufferPosition([10, 0]);
      editor.toggleLineCommentsInSelection();

      assert.equal(editor.lineTextForBufferRow(10), "// ");
      editor.moveToBeginningOfLine();
      editor.insertText("  ");
      editor.setSelectedBufferRange([
        [10, 0],
        [10, 0],
      ]);
      editor.toggleLineCommentsInSelection();
      assert.equal(editor.lineTextForBufferRow(10), "  ");
    });
  });

  describe(".toggleLineCommentsForBufferRows", () => {
    describe("xml", () => {
      beforeEach(async () => {
        await lumine.packages.activatePackage("language-xml");
        editor = await lumine.workspace.open("test.xml");
        editor.setText("<!-- test -->");
      });

      it("removes the leading whitespace from the comment end pattern match when uncommenting lines", () => {
        editor.toggleLineCommentsForBufferRows(0, 0);
        assert.equal(editor.lineTextForBufferRow(0), "test");
      });

      it("does not select the new delimiters", () => {
        editor.setText("<!-- test -->");
        let delimLength = "<!--".length;
        let selection = editor.addSelectionForBufferRange([
          [0, delimLength],
          [0, delimLength],
        ]);

        {
          selection.toggleLineComments();

          const range = selection.getBufferRange();
          assert.equal(range.isEmpty(), true);
          assert.equal(range.start.column, 0);
        }

        {
          selection.toggleLineComments();

          const range = selection.getBufferRange();
          assert.equal(range.isEmpty(), true);
          assert.equal(range.start.column, delimLength + 1);
        }

        {
          selection.setBufferRange([
            [0, delimLength],
            [0, delimLength + 1 + "test".length],
          ]);
          selection.toggleLineComments();

          const range = selection.getBufferRange();
          assert.equal(range.start.column, 0);
          assert.equal(range.end.column, "test".length);
        }

        {
          selection.toggleLineComments();

          const range = selection.getBufferRange();
          assert.equal(range.start.column, delimLength + 1);
          assert.equal(range.end.column, delimLength + 1 + "test".length);
        }

        {
          editor.setText("    test");
          selection.setBufferRange([
            [0, 4],
            [0, 4],
          ]);
          selection.toggleLineComments();

          const range = selection.getBufferRange();
          assert.equal(range.isEmpty(), true);
          assert.equal(range.start.column, 4 + delimLength + 1);
        }

        {
          editor.setText("    test");
          selection.setBufferRange([
            [0, 8],
            [0, 8],
          ]);
          selection.selectToBeginningOfWord();
          selection.toggleLineComments();

          const range = selection.getBufferRange();
          assert.equal(range.start.column, 4 + delimLength + 1);
          assert.equal(range.end.column, 4 + delimLength + 1 + 4);
        }
      });
    });

    describe("a commentStart inherited from a less specific scope", () => {
      beforeEach(async () => {
        await lumine.packages.activatePackage("language-source");
        await lumine.packages.activatePackage("language-javascript");
        editor = await lumine.workspace.open("sample.js");
      });

      it("only uses the `commentEnd` pattern if it comes from the same grammar as the `commentStart` when commenting lines", () => {
        editor.toggleLineCommentsForBufferRows(0, 0);
        assert.equal(editor.lineTextForBufferRow(0), "// var quicksort = function () {");
      });
    });

    describe("css", () => {
      beforeEach(async () => {
        await lumine.packages.activatePackage("language-css");
        editor = await lumine.workspace.open("css.css");
      });

      it("comments/uncomments lines in the given range", () => {
        editor.toggleLineCommentsForBufferRows(0, 1);
        assert.equal(editor.lineTextForBufferRow(0), "/* body {");
        assert.equal(editor.lineTextForBufferRow(1), "  font-size: 1234px; */");
        assert.equal(editor.lineTextForBufferRow(2), "  width: 110%;");
        assert.equal(editor.lineTextForBufferRow(3), "  font-weight: bold !important;");

        editor.toggleLineCommentsForBufferRows(2, 2);
        assert.equal(editor.lineTextForBufferRow(0), "/* body {");
        assert.equal(editor.lineTextForBufferRow(1), "  font-size: 1234px; */");
        assert.equal(editor.lineTextForBufferRow(2), "  /* width: 110%; */");
        assert.equal(editor.lineTextForBufferRow(3), "  font-weight: bold !important;");

        editor.toggleLineCommentsForBufferRows(0, 1);
        assert.equal(editor.lineTextForBufferRow(0), "body {");
        assert.equal(editor.lineTextForBufferRow(1), "  font-size: 1234px;");
        assert.equal(editor.lineTextForBufferRow(2), "  /* width: 110%; */");
        assert.equal(editor.lineTextForBufferRow(3), "  font-weight: bold !important;");
      });

      it("uncomments lines with leading whitespace", () => {
        editor.setTextInBufferRange(
          [
            [2, 0],
            [2, Infinity],
          ],
          "  /* width: 110%; */",
        );
        editor.toggleLineCommentsForBufferRows(2, 2);
        assert.equal(editor.lineTextForBufferRow(2), "  width: 110%;");
      });

      it("uncomments lines with trailing whitespace", () => {
        editor.setTextInBufferRange(
          [
            [2, 0],
            [2, Infinity],
          ],
          "/* width: 110%; */  ",
        );
        editor.toggleLineCommentsForBufferRows(2, 2);
        assert.equal(editor.lineTextForBufferRow(2), "width: 110%;  ");
      });

      it("uncomments lines with leading and trailing whitespace", () => {
        editor.setTextInBufferRange(
          [
            [2, 0],
            [2, Infinity],
          ],
          "   /* width: 110%; */ ",
        );
        editor.toggleLineCommentsForBufferRows(2, 2);
        assert.equal(editor.lineTextForBufferRow(2), "   width: 110%; ");
      });
    });

    describe("python", () => {
      beforeEach(async () => {
        await lumine.packages.activatePackage("language-python");
        editor = await lumine.workspace.open("python.py");
      });

      it("comments/uncomments lines in the given range", () => {
        editor.toggleLineCommentsForBufferRows(4, 6);
        assert.equal(editor.lineTextForBufferRow(4), "    # pivot = items.pop(0)");
        assert.equal(editor.lineTextForBufferRow(5), "    # left = []");
        assert.equal(editor.lineTextForBufferRow(6), "    # right = []");

        editor.toggleLineCommentsForBufferRows(4, 5);
        assert.equal(editor.lineTextForBufferRow(4), "    pivot = items.pop(0)");
        assert.equal(editor.lineTextForBufferRow(5), "    left = []");
        assert.equal(editor.lineTextForBufferRow(6), "    # right = []");
      });

      it("comments/uncomments empty lines", () => {
        editor.toggleLineCommentsForBufferRows(4, 7);
        assert.equal(editor.lineTextForBufferRow(4), "    # pivot = items.pop(0)");
        assert.equal(editor.lineTextForBufferRow(5), "    # left = []");
        assert.equal(editor.lineTextForBufferRow(6), "    # right = []");
        assert.equal(editor.lineTextForBufferRow(7), "    # ");

        editor.toggleLineCommentsForBufferRows(4, 5);
        assert.equal(editor.lineTextForBufferRow(4), "    pivot = items.pop(0)");
        assert.equal(editor.lineTextForBufferRow(5), "    left = []");
        assert.equal(editor.lineTextForBufferRow(6), "    # right = []");
        assert.equal(editor.lineTextForBufferRow(7), "    # ");
      });
    });

    describe("javascript", () => {
      beforeEach(async () => {
        await lumine.packages.activatePackage("language-javascript");
        editor = await lumine.workspace.open("sample.js");
      });

      it("comments/uncomments lines in the given range", () => {
        editor.toggleLineCommentsForBufferRows(4, 7);
        assert.equal(editor.lineTextForBufferRow(4), "    // while(items.length > 0) {");
        assert.equal(editor.lineTextForBufferRow(5), "    //   current = items.shift();");
        assert.equal(
          editor.lineTextForBufferRow(6),
          "    //   current < pivot ? left.push(current) : right.push(current);",
        );
        assert.equal(editor.lineTextForBufferRow(7), "    // }");

        editor.toggleLineCommentsForBufferRows(4, 5);
        assert.equal(editor.lineTextForBufferRow(4), "    while(items.length > 0) {");
        assert.equal(editor.lineTextForBufferRow(5), "      current = items.shift();");
        assert.equal(
          editor.lineTextForBufferRow(6),
          "    //   current < pivot ? left.push(current) : right.push(current);",
        );
        assert.equal(editor.lineTextForBufferRow(7), "    // }");

        editor.setText("\tvar i;");
        editor.toggleLineCommentsForBufferRows(0, 0);
        assert.equal(editor.lineTextForBufferRow(0), "\t// var i;");

        editor.setText("var i;");
        editor.toggleLineCommentsForBufferRows(0, 0);
        assert.equal(editor.lineTextForBufferRow(0), "// var i;");

        editor.setText(" var i;");
        editor.toggleLineCommentsForBufferRows(0, 0);
        assert.equal(editor.lineTextForBufferRow(0), " // var i;");

        editor.setText("  ");
        editor.toggleLineCommentsForBufferRows(0, 0);
        assert.equal(editor.lineTextForBufferRow(0), "  // ");

        editor.setText("    a\n  \n    b");
        editor.toggleLineCommentsForBufferRows(0, 2);
        assert.equal(editor.lineTextForBufferRow(0), "    // a");
        assert.equal(editor.lineTextForBufferRow(1), "    // ");
        assert.equal(editor.lineTextForBufferRow(2), "    // b");

        editor.setText("    \n    // var i;");
        editor.toggleLineCommentsForBufferRows(0, 1);
        assert.equal(editor.lineTextForBufferRow(0), "    ");
        assert.equal(editor.lineTextForBufferRow(1), "    var i;");
      });
    });
  });

  describe("folding", () => {
    beforeEach(async () => {
      await lumine.packages.activatePackage("language-javascript");
    });

    describe(".getFoldableRangeAtBufferRow(bufferRow)", () => {
      it("returns only a fold that starts on the requested row", async (t) => {
        editor = await lumine.workspace.open("sample.js", { autoIndent: false });
        await languageModeReady(editor);
        const languageMode = editor.getBuffer().getLanguageMode();
        t.mock.method(languageMode, "getFoldableRangeContainingPoint", () => {
          throw new Error("must not search backwards");
        });

        const range = editor.getFoldableRangeAtBufferRow(1);
        assert.ok(isEqual([range.start.row, range.end.row], [1, 9]));
        assert.equal(editor.getFoldableRangeAtBufferRow(8), null);
      });

      it("preserves exact-row indentation folds in the null language mode", () => {
        editor = new TextEditor({
          buffer: new TextBuffer({ text: "outer\n\tchild\n  grandchild\nnext\n" }),
        });
        editor.setTabLength(2);

        const range = editor.getFoldableRangeAtBufferRow(0);
        assert.ok(isEqual([range.start.row, range.end.row], [0, 2]));
        assert.equal(editor.getFoldableRangeAtBufferRow(1), null);
      });
    });

    it("maintains cursor buffer position when a folding/unfolding", async () => {
      editor = await lumine.workspace.open("sample.js", { autoIndent: false });
      editor.setCursorBufferPosition([5, 5]);
      editor.foldAll();
      assert.ok(isEqual(editor.getCursorBufferPosition(), [5, 5]));
    });

    describe(".unfoldAll()", () => {
      it("unfolds every folded line", async () => {
        editor = await lumine.workspace.open("sample.js", { autoIndent: false });
        await languageModeReady(editor);

        const initialScreenLineCount = editor.getScreenLineCount();
        editor.foldBufferRow(0);
        editor.foldBufferRow(1);
        assert.ok(editor.getScreenLineCount() < initialScreenLineCount);
        editor.unfoldAll();
        assert.equal(editor.getScreenLineCount(), initialScreenLineCount);
      });

      it("unfolds every folded line with comments", async () => {
        editor = await lumine.workspace.open("sample-with-comments.js", {
          autoIndent: false,
        });
        await languageModeReady(editor);

        const initialScreenLineCount = editor.getScreenLineCount();
        editor.foldBufferRow(0);
        editor.foldBufferRow(5);
        assert.ok(editor.getScreenLineCount() < initialScreenLineCount);
        editor.unfoldAll();
        assert.equal(editor.getScreenLineCount(), initialScreenLineCount);
      });
    });

    describe(".foldAll()", () => {
      it("folds every foldable line", async () => {
        editor = await lumine.workspace.open("sample.js", { autoIndent: false });
        await languageModeReady(editor);

        editor.foldAll();
        const [fold1, fold2, fold3] = editor.unfoldAll();
        assert.ok(isEqual([fold1.start.row, fold1.end.row], [0, 12]));
        assert.ok(isEqual([fold2.start.row, fold2.end.row], [1, 9]));
        assert.ok(isEqual([fold3.start.row, fold3.end.row], [4, 7]));
      });
    });

    describe(".foldBufferRow(bufferRow)", () => {
      beforeEach(async () => {
        editor = await lumine.workspace.open("sample.js");
        await languageModeReady(editor);
      });

      describe("when bufferRow can be folded", () => {
        it("creates a fold based on the syntactic region starting at the given row", () => {
          editor.foldBufferRow(1);
          const [fold] = editor.unfoldAll();
          assert.ok(isEqual([fold.start.row, fold.end.row], [1, 9]));
        });
      });

      describe("when bufferRow can't be folded", () => {
        it("searches upward for the first row that begins a syntactic region containing the given buffer row (and folds it)", () => {
          editor.foldBufferRow(8);
          const [fold] = editor.unfoldAll();
          assert.ok(isEqual([fold.start.row, fold.end.row], [1, 9]));
        });
      });

      describe("when the bufferRow is already folded", () => {
        it("searches upward for the first row that begins a syntactic region containing the folded row (and folds it)", () => {
          editor.foldBufferRow(2);
          assert.equal(editor.isFoldedAtBufferRow(0), false);
          assert.equal(editor.isFoldedAtBufferRow(1), true);

          editor.foldBufferRow(1);
          assert.equal(editor.isFoldedAtBufferRow(0), true);
        });
      });

      describe("when the bufferRow is a single-line comment", () => {
        it("searches upward for the first row that begins a syntactic region containing the folded row (and folds it)", async () => {
          editor.buffer.insert([1, 0], "  //this is a single line comment\n");
          await editor.foldBufferRow(1);
          const [fold] = editor.unfoldAll();
          assert.ok(isEqual([fold.start.row, fold.end.row], [0, 13]));
        });
      });
    });

    describe(".foldCurrentRow()", () => {
      it("creates a fold at the location of the last cursor", async () => {
        editor = await lumine.workspace.open();
        assert.equal(lumine.grammars.assignLanguageMode(editor, "source.js"), true);
        editor.setText("\nif (x) {\n  y()\n}");
        await editor.getBuffer().getLanguageMode().ready;
        editor.setCursorBufferPosition([1, 0]);
        assert.equal(editor.getScreenLineCount(), 4);
        editor.foldCurrentRow();
        assert.equal(editor.getScreenLineCount(), 2);
      });

      it("does nothing when the current row cannot be folded", async () => {
        editor = await lumine.workspace.open();
        editor.setText("var x;\nx++\nx++");
        editor.setCursorBufferPosition([0, 0]);
        assert.equal(editor.getScreenLineCount(), 3);
        editor.foldCurrentRow();
        assert.equal(editor.getScreenLineCount(), 3);
      });
    });

    describe(".foldAllAtIndentLevel(indentLevel)", () => {
      it("folds blocks of text at the given indentation level", async () => {
        editor = await lumine.workspace.open("sample.js", { autoIndent: false });
        await languageModeReady(editor);

        editor.foldAllAtIndentLevel(0);
        assert.equal(
          editor.lineTextForScreenRow(0),
          `var quicksort = function () {${editor.displayLayer.foldCharacter}};`,
        );
        assert.equal(editor.getLastScreenRow(), 0);

        editor.foldAllAtIndentLevel(1);
        assert.equal(editor.lineTextForScreenRow(0), "var quicksort = function () {");
        assert.equal(
          editor.lineTextForScreenRow(1),
          `  var sort = function(items) {${editor.displayLayer.foldCharacter}};`,
        );
        assert.equal(editor.getLastScreenRow(), 4);

        editor.foldAllAtIndentLevel(2);
        assert.equal(editor.lineTextForScreenRow(0), "var quicksort = function () {");
        assert.equal(editor.lineTextForScreenRow(1), "  var sort = function(items) {");
        assert.equal(editor.lineTextForScreenRow(2), "    if (items.length <= 1) return items;");
        assert.equal(editor.getLastScreenRow(), 9);
      });

      it("does not fold anything but the indentLevel", async () => {
        editor = await lumine.workspace.open("sample-with-comments.js", {
          autoIndent: false,
        });
        await languageModeReady(editor);

        editor.foldAllAtIndentLevel(0);
        const folds = editor.unfoldAll();
        assert.equal(folds.length, 1);
        assert.ok(isEqual([folds[0].start.row, folds[0].end.row], [0, 30]));
      });
    });
  });
});

function convertToHardTabs(buffer) {
  buffer.setText(buffer.getText().replace(/[ ]{2}/g, "\t"));
}
