const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const mockResults = require("../../../spec/helpers/mock-results");
const TextEditor = require("../../../src/editor/text-editor");
const TextBuffer = require("../../../src/buffer/text-buffer");
const { MAX_DOM_EXTENT } = require("../../../src/editor/view/scrolling/scroll-coordinate-space");

function random(seed) {
  return () => {
    seed ^= seed << 13;
    seed ^= seed >>> 17;
    seed ^= seed << 5;
    return (seed >>> 0) / 0x100000000;
  };
}
function repeatedSource(text, beyondStringLimit = false) {
  let source = TextBuffer.createTextSnapshot(text);
  if (beyondStringLimit)
    while (source.canMaterialize()) source = source.replace(source.length, source.length, source);
  return source;
}

describe("Large-document selection workflows", () => {
  let editors, steps, editCommands, started;
  beforeEach(() => {
    editors = [];
    steps = 0;
    editCommands = 0;
    started = performance.now();
  });
  afterEach(() => {
    console.log(
      `SELECTION_WORKFLOW steps=${steps} editCommands=${editCommands} elapsedMs=${(performance.now() - started).toFixed(1)}`,
    );
    for (const editor of editors.reverse()) if (!editor.isDestroyed()) editor.destroy();
  });

  function mount(source, options = {}) {
    const editor = new TextEditor({
      buffer: new TextBuffer({ text: source }),
      autoHeight: false,
      softWrapped: false,
      ...options,
    });
    editors.push(editor);
    attach(editor);
    return editor;
  }
  function attach(editor, width = 720, height = 360) {
    const element = editor.getElement();
    element.style.width = `${width}px`;
    element.style.height = `${height}px`;
    attachToDOM(element);
    element.getComponent().updateSync();
  }
  function refresh(editor, followCursor = true) {
    const component = editor.getElement().getComponent();
    component.updateSync();
    if (followCursor) editor.scrollToCursorPosition();
    component.updateSync();
    component.updateSync();
    return component;
  }
  function invariant(editor, label, { followCursor = true } = {}) {
    steps++;
    const component = refresh(editor, followCursor),
      element = editor.getElement();
    const viewport = component.refs.scrollContainer.getBoundingClientRect();
    const visible = (node) => {
      const box = node.getBoundingClientRect();
      return box.height > 0 && box.bottom > viewport.top && box.top < viewport.bottom;
    };
    for (const value of [
      component.getScrollTop(),
      component.getScrollLeft(),
      component.getScrollWidth(),
      component.getScrollHeight(),
    ])
      assert.equal(Number.isFinite(value), true, label);
    const content = component.refs.content.getBoundingClientRect();
    assert.ok(content.width <= MAX_DOM_EXTENT + 1, label);
    assert.ok(content.height <= MAX_DOM_EXTENT + 1, label);
    const lines = [...element.querySelectorAll(".line[data-screen-row]")].filter(
      (node) => !node.classList.contains("dummy"),
    );
    const gutter = [...element.querySelectorAll(".line-number[data-screen-row]")].filter(
      (node) => !node.classList.contains("dummy"),
    );
    assert.ok(lines.length < 500, label);
    assert.ok(gutter.length < 500, label);
    assert.equal(lines.some(visible), true, label);
    assert.equal(gutter.some(visible), true, label);
    for (const node of gutter.filter(visible)) {
      const row = Number(node.dataset.screenRow);
      assert.equal(
        Number(node.dataset.bufferRow),
        editor.bufferPositionForScreenPosition([row, 0]).row,
        `${label}: gutter ${row}`,
      );
    }
    for (const cursor of editor.getCursors()) {
      const buffer = cursor.getBufferPosition();
      const screen = editor.screenPositionForBufferPosition(buffer);
      const canonical = editor.bufferPositionForScreenPosition(screen);
      assert.deepEqual(
        editor.screenPositionForBufferPosition(canonical).serialize(),
        screen.serialize(),
        `${label}: position idempotence`,
      );
      assert.equal(Number.isFinite(screen.row) && Number.isFinite(screen.column), true, label);
    }
    if (followCursor && editor.getCursors().length === 1) {
      assert.equal(
        visible(component.refs.cursorsAndInput.refs.hiddenInput),
        true,
        `${label}: input anchor`,
      );
      const cursorRow = editor.getCursorScreenPosition().row;
      assert.equal(
        lines.some((node) => Number(node.dataset.screenRow) === cursorRow && visible(node)),
        true,
        `${label}: cursor line`,
      );
    }
    return component;
  }
  async function insertAndRestore(editor, text, label, insert) {
    const buffer = editor.getBuffer(),
      before = buffer.getTextSnapshot();
    buffer.clearUndoStack();
    const selected = editor.getSelectedBufferRanges();
    let expected = before;
    for (const range of selected.slice().sort((a, b) => b.start.compare(a.start))) {
      const start = buffer.characterIndexForPosition(range.start),
        end = buffer.characterIndexForPosition(range.end);
      expected = expected.replace(start, end, text);
    }
    editCommands++;
    await (insert
      ? insert()
      : editor.insertText(text, { autoIndent: false, normalizeLineEndings: false }));
    assert.equal(buffer.getTextSnapshot().equals(expected), true, `${label}: exact edit`);
    invariant(editor, `${label}: typed`);
    editCommands++;
    await editor.undo();
    assert.equal(buffer.getTextSnapshot().equals(before), true, `${label}: undo source`);
    invariant(editor, `${label}: undo`);
    editCommands++;
    await editor.redo();
    assert.equal(buffer.getTextSnapshot().equals(expected), true, `${label}: redo source`);
    invariant(editor, `${label}: redo`);
    editCommands++;
    await editor.undo();
    assert.equal(buffer.getTextSnapshot().equals(before), true, `${label}: final source`);
  }

  it(
    "runs seeded Ctrl-End, backward/empty selection, typing and scrolling on shared CRLF/Unicode rows beyond the string limit",
    { timeout: 60000 },
    async () => {
      const source = repeatedSource(
        "\talpha 😀 é 界\r\nbeta\t👩‍🔬 gamma\r\nlast-word\r\n".repeat(1024),
        true,
      );
      const editor = mount(source),
        buffer = editor.getBuffer();
      assert.equal(source.canMaterialize(), false);
      const next = random(0x1a2b3c4d);
      for (let index = 0; index < 24; index++) {
        const row =
          index % 4 === 0
            ? buffer.getLastRow() - 1
            : index % 4 === 1
              ? 0
              : Math.floor(next() * (buffer.getLineCount() - 1));
        editor.setCursorBufferPosition([row, 0]);
        if (index % 6 === 0) editor.moveToBottom();
        else if (index % 6 === 1)
          editor.setSelectedBufferRange(
            [
              [row, 0],
              [row, 3],
            ],
            { reversed: true },
          );
        else if (index % 6 === 2) await editor.moveToBeginningOfNextWord();
        else if (index % 6 === 3) {
          await editor.selectToEndOfWord();
          await editor.moveToPreviousWordBoundary();
        } else if (index % 6 === 4)
          editor.setSelectedBufferRange(
            [
              [row, 0],
              [row, 0],
            ],
            { reversed: true },
          );
        else editor.moveToEndOfLine();
        invariant(editor, `dense seed step ${index}`);
        if (index % 4 === 0) await insertAndRestore(editor, "Z", `dense seed edit ${index}`);
        if (index % 4 === 1) {
          const component = editor.getElement().getComponent();
          component.setScrollTop(index % 8 === 1 ? 0 : component.getMaxScrollTop());
          invariant(editor, `dense scroll boundary ${index}`, { followCursor: false });
        }
      }
      buffer.setPreferredLineEnding("\r\n");
      editor.moveToBottom();
      await insertAndRestore(editor, "\r\n", "Ctrl-End then Enter", () =>
        editor.insertNewline({ autoIndent: false }),
      );
      assert.equal(buffer.getTextSnapshot().equals(source), true);
      assert.ok(steps >= 51);
    },
  );

  it(
    "keeps a giant shared row editable at horizontal boundaries after backward and multiple selections",
    { timeout: 60000 },
    async (testContext) => {
      const source = repeatedSource("alpha beta ".repeat(4096), true);
      const editor = mount(source),
        buffer = editor.getBuffer(),
        length = source.length;
      const next = random(0x0badcafe);
      testContext.mock.method(
        buffer,
        "lineForRow",
        mockResults.throws("workflow materialized giant row"),
      );
      for (let index = 0; index < 18; index++) {
        const column = index % 3 === 0 ? length : index % 3 === 1 ? 0 : Math.floor(next() * length);
        editor.setCursorBufferPosition([0, column]);
        await editor.moveToPreviousWordBoundary();
        invariant(editor, `giant row movement ${index}`);
        if (index % 3 === 0) {
          editor.setSelectedBufferRange(
            [
              [0, length - 5],
              [0, length],
            ],
            { reversed: true },
          );
          assert.equal(editor.getLastSelection().isReversed(), true);
          await insertAndRestore(editor, "Q", `giant row backward edit ${index}`);
        }
        if (index % 3 === 1) {
          editor.setSelectedBufferRanges([
            [
              [0, 1],
              [0, 1],
            ],
            [
              [0, Math.floor(length / 2)],
              [0, Math.floor(length / 2)],
            ],
            [
              [0, length - 1],
              [0, length - 1],
            ],
          ]);
          await insertAndRestore(editor, "!", `giant row multi edit ${index}`);
        }
      }
      assert.equal(buffer.getTextSnapshot().equals(source), true);
      assert.ok(steps >= 54);
    },
  );

  it(
    "preserves independent split folds and wrapping through seeded resize and undo/redo",
    { timeout: 60000 },
    async () => {
      const text = ("\titem 😀 é 界 words ".repeat(18) + "\r\n").repeat(1200) + "tail";
      const first = mount(TextBuffer.createTextSnapshot(text), { softWrapped: true });
      first.setSoftWrapped(true);
      const second = first.copy();
      editors.push(second);
      attach(second, 540, 280);
      second.setSoftWrapped(false);
      first.foldBufferRange([
        [150, 3],
        [350, 4],
      ]);
      second.foldBufferRange([
        [500, 2],
        [950, 5],
      ]);
      const next = random(0x31415926);
      for (let index = 0; index < 20; index++) {
        const row = index % 2 ? 1100 + Math.floor(next() * 90) : Math.floor(next() * 100);
        const selected = index % 2 ? first : second;
        selected.setCursorBufferPosition([row, index % 2 ? 10 : 0]);
        const element = selected.getElement();
        element.style.width = `${320 + Math.floor(next() * 540)}px`;
        element.style.height = `${180 + Math.floor(next() * 220)}px`;
        if (index % 5 === 0) {
          first.setSoftWrapped(false);
          first.setSoftWrapped(true);
        }
        // Wait until ResizeObserver has measured the viewport before testing cursor reveal.
        const component = element.getComponent();
        await waitForFrames(
          () =>
            component.getClientContainerWidth() === component.refs.clientContainer.offsetWidth &&
            component.getClientContainerHeight() === component.refs.clientContainer.offsetHeight,
          { description: `split viewport at resize step ${index}` },
        );
        invariant(first, `wrapped split ${index}`);
        invariant(second, `unwrapped split ${index}`);
        if (index % 4 === 0) {
          await insertAndRestore(selected, index % 8 === 0 ? "X\r\n" : "X", `split edit ${index}`);
          invariant(selected === first ? second : first, `split peer after edit ${index}`);
        }
      }
      assert.equal(
        first.getBuffer().getTextSnapshot().equals(TextBuffer.createTextSnapshot(text)),
        true,
      );
      assert.equal(first.isSoftWrapped(), true);
      assert.equal(second.isSoftWrapped(), false);
      assert.equal(first.displayLayer.foldsMarkerLayer.getMarkerCount(), 1);
      assert.equal(second.displayLayer.foldsMarkerLayer.getMarkerCount(), 1);
    },
  );

  it(
    "retains cursor and selection geometry on a Unicode horizontal window across line splitting and joining by history",
    { timeout: 60000 },
    async () => {
      const source = TextBuffer.createTextSnapshot(
        "head\r\n" + "界😀á\t👩‍🔬 word ".repeat(12000) + "\r\nend",
      );
      const editor = mount(source),
        buffer = editor.getBuffer();
      buffer.setPreferredLineEnding("\r\n");
      for (const column of [0, 30000, 90000, buffer.lineLengthForRow(1)]) {
        editor.setCursorBufferPosition([1, column]);
        invariant(editor, `Unicode window ${column}`);
        const before = buffer.getTextSnapshot();
        buffer.clearUndoStack();
        editCommands++;
        await editor.insertNewline({ autoIndent: false });
        invariant(editor, `Unicode newline ${column}`);
        assert.equal(buffer.getLineCount(), 4);
        editCommands++;
        await editor.undo();
        invariant(editor, `Unicode newline undo ${column}`);
        assert.equal(buffer.getTextSnapshot().equals(before), true);
        editCommands++;
        await editor.redo();
        invariant(editor, `Unicode newline redo ${column}`);
        editCommands++;
        await editor.undo();
      }
      assert.equal(buffer.getTextSnapshot().equals(source), true);
    },
  );
  it(
    "isolates one-character edits on an unchanged giant row",
    { timeout: 60000 },
    (testContext) => {
      const source = repeatedSource("alpha beta ".repeat(4096), true);
      const standalone = new TextBuffer({ text: source });
      const bare = new TextEditor({
        buffer: new TextBuffer({ text: source }),
        autoHeight: false,
        softWrapped: false,
      });
      editors.push(bare);
      const mounted = mount(source);
      const prototype = Object.getPrototypeOf(source),
        originalReader = prototype.reader,
        originalSlice = prototype.slice;
      let readUnits = 0,
        sliceUnits = 0;
      testContext.mock.method(prototype, "reader", function (...args) {
        const reader = originalReader.apply(this, args);

        return (offset) => {
          const value = reader(offset);
          readUnits += value.length;
          return value;
        };
      });
      testContext.mock.method(prototype, "slice", function (...args) {
        const value = originalSlice.apply(this, args);
        sliceUnits += value.length;
        return value;
      });
      for (const [name, buffer] of [
        ["buffer", standalone],
        ["editor", bare.getBuffer()],
        ["mounted", mounted.getBuffer()],
      ]) {
        readUnits = sliceUnits = 0;

        const start = performance.now();
        editCommands++;
        buffer.setTextInRange(
          [
            [0, source.length - 1],
            [0, source.length],
          ],
          "Q",
        );
        console.log(
          `ONE_CHARACTER_EDIT ${name} ${(performance.now() - start).toFixed(1)}ms readUnits=${readUnits} sliceUnits=${sliceUnits}`,
        );
        if (name === "mounted") {
          assert.ok(readUnits < 1048576);
          assert.ok(sliceUnits < 1048576);
        }
        assert.equal(buffer.getTextSnapshot().slice(source.length - 1), "Q");
      }
      standalone.destroy();
    },
  );
  it(
    "keeps giant Unicode/tab rows bounded and preserves copied-window pixel geometry",
    { timeout: 60000 },
    async () => {
      const source = repeatedSource("Z\t界😀 é 👩‍🔬 tail ".repeat(2048), true);
      const editor = mount(source);
      for (const column of [source.length, Math.floor(source.length / 2), 0]) {
        editor.setCursorBufferPosition([0, column]);
        invariant(editor, `giant Unicode/tab ${column}`);
        await insertAndRestore(editor, "Q", `giant Unicode/tab edit ${column}`);
      }
      const unit = "Z\t界😀 é 👩‍🔬 tail ".length;
      editor.foldBufferRange([
        [0, unit * 20],
        [0, source.length - unit * 20],
      ]);
      editor.setCursorBufferPosition([0, source.length - unit]);
      invariant(editor, "giant Unicode fold tail");
      await insertAndRestore(editor, "!", "giant Unicode folded edit");
      const layer = editor.getBuffer().addDisplayLayer({ softWrapColumn: Infinity });
      let copy;
      try {
        const window = layer.getScreenLineWindow(0, 0, 100);
        copy = layer.copy();
        assert.equal(copy.getScreenLineWindow(0, 0, 100).lineText, window.lineText);
        assert.equal(
          copy.pixelColumnForScreenColumn(0, 80),
          layer.pixelColumnForScreenColumn(0, 80),
        );
        assert.equal(
          copy.screenColumnForPixelColumn(0, 80),
          layer.screenColumnForPixelColumn(0, 80),
        );
      } finally {
        copy?.destroy();
        layer.destroy();
      }
    },
  );
  it("keeps inverse pixel columns independent of snapshot topology and fold boundaries", () => {
    const { PieceTree } = require("../../../src/text/model/text-model");
    const examples = [
      "a\u0301b",
      "\u0301b",
      "a\u0301\u0301b",
      "a\u200d\u0301b",
      "👩‍🔬x",
      "ab\t\u0301c",
      "\t\u0301\tb",
      "a\ufe0fb",
    ];
    for (const text of examples) {
      const buffer = new TextBuffer(text);
      const layer = buffer.addDisplayLayer({ softWrapColumn: Infinity });
      try {
        layer.getScreenLines(0, 1);
        const length = layer.getUnwrappedRowPixelGeometry(0).pixelLength;
        const targets = [
          0,
          0.25,
          ...Array.from({ length: Math.ceil(length) + 1 }, (_, index) => index),
          length + 0.5,
          Infinity,
        ];
        const expected = targets.map((pixel) => layer.screenColumnForPixelColumn(0, pixel));
        for (let cut = 1; cut < text.length; cut++) {
          const source = PieceTree.fromSnapshotNode(
            undefined,
            new PieceTree(text.slice(0, cut)),
            new PieceTree(text.slice(cut)),
          );
          buffer.setText(source);
          layer.getScreenLines(0, 1);
          assert.deepEqual(
            targets.map((pixel) => layer.screenColumnForPixelColumn(0, pixel)),
            expected,
            JSON.stringify({ text, cut }),
          );
        }
      } finally {
        buffer.destroy();
      }
    }
    const buffer = new TextBuffer("a\u0301hidden\nb");
    const layer = buffer.addDisplayLayer({ softWrapColumn: Infinity });
    try {
      layer.foldBufferRange([
        [0, 2],
        [1, 0],
      ]);
      assert.equal(layer.getScreenLineWindow(0, 0, 10).lineText, "a\u0301⋯b");
      assert.equal(layer.screenColumnForPixelColumn(0, 1), 1);
    } finally {
      buffer.destroy();
    }
  });
  it("measures a surrogate after a fold using the visible fold character as predecessor", () => {
    const buffer = new TextBuffer("aX\nY\ud83d\ude00\tb");
    const layer = buffer.addDisplayLayer({ softWrapColumn: Infinity });
    let reference;
    try {
      layer.foldBufferRange([
        [0, 1],
        [1, 2],
      ]);
      const text = layer.getScreenLineWindow(0, 0, 10).lineText;
      assert.equal(text, "a⋯\ude00 b");
      reference = new TextBuffer(text);
      const plain = reference.addDisplayLayer({ softWrapColumn: Infinity });
      plain.getScreenLines(0, 1);
      assert.equal(layer.getUnwrappedRowPixelGeometry(0).pixelLength, 5);
      for (let pixel = 0; pixel <= 5.5; pixel += 0.5)
        assert.equal(
          layer.screenColumnForPixelColumn(0, pixel),
          plain.screenColumnForPixelColumn(0, pixel),
          `pixel ${pixel}`,
        );
    } finally {
      reference?.destroy();
      buffer.destroy();
    }
  });
});
