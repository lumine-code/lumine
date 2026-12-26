const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const { Readable } = require("stream");
const { Disposable } = require("@lumine-code/event-kit");
const TextBuffer = require("../../src/text-buffer");
const TextEditor = require("../../src/text-editor");
const Pane = require("../../src/pane");

describe("external reloads in text editors", () => {
  let source, buffer, editors, panes;

  beforeEach(async () => {
    source = {
      text: "hello abc\nsecond line\n",
      exists: true,
      getPath: () => null,
      getEncoding: () => "utf8",
      existsSync() {
        return this.exists;
      },
      createReadStream() {
        return Readable.from([this.text]);
      },
      onDidChange: () => new Disposable(),
      onDidDelete(callback) {
        this.didDelete = callback;
        return new Disposable(() => {
          this.didDelete = null;
        });
      },
    };
    buffer = await TextBuffer.load(source);
    editors = [];
    panes = [];
  });

  afterEach(() => {
    for (const pane of panes) {
      for (const item of pane.getItems()) pane.unsubscribeFromItem(item);
    }
    for (const editor of editors) editor.destroy();
    if (!buffer.isDestroyed()) buffer.destroy();
  });

  function createEditor(params = {}) {
    const editor = new TextEditor({ buffer, initialColumn: 9, ...params });
    editors.push(editor);
    return editor;
  }

  async function reload(text) {
    source.text = text;
    await buffer.load({ internal: true });
  }

  it("identifies reload-driven cursor, selection, and marker changes without insertion hooks", async (t) => {
    const editor = createEditor();
    const cursorEvents = [];
    const selectionEvents = [];
    const markerEvents = [];
    const displayMarkerEvents = [];
    const renderedEvents = [];
    editor.onDidChangeCursorPosition((event) => cursorEvents.push(event));
    editor.onDidChangeSelectionRange((event) => selectionEvents.push(event));
    editor.getLastSelection().marker.bufferMarker.onDidChange((event) => markerEvents.push(event));
    editor.getLastSelection().marker.onDidChange((event) => displayMarkerEvents.push(event));
    editor.onDidChange((changes) => renderedEvents.push(...changes));
    const inserted = t.mock.fn();
    const autoscroll = t.mock.fn();
    editor.onWillInsertText(inserted);
    editor.onDidInsertText(inserted);
    editor.onDidRequestAutoscroll(autoscroll);

    await reload("hello abcd\nsecond line\n");

    assert.deepEqual(editor.getCursorBufferPosition().toArray(), [0, 10]);
    assert.equal(buffer.getFileState(), "unmodified");
    for (const events of [cursorEvents, selectionEvents, markerEvents, displayMarkerEvents]) {
      assert.equal(events.length, 1);
      assert.equal(events[0].origin, "reload");
      assert.equal(events[0].textChanged, true);
    }
    assert.ok(!(inserted.mock.callCount() > 0));
    assert.ok(!(autoscroll.mock.callCount() > 0));
    assert.ok(renderedEvents.length > 0);
    assert.equal(
      renderedEvents.every((event) => event.origin === "reload"),
      true,
    );

    buffer.insert([0, 10], "e");
    assert.equal(renderedEvents[renderedEvents.length - 1].origin, "edit");
    assert.equal(cursorEvents[cursorEvents.length - 1].origin, "edit");
    assert.equal(selectionEvents[selectionEvents.length - 1].textChanged, true);
    editor.setCursorBufferPosition([0, 8], { autoscroll: false });
    assert.equal(cursorEvents[cursorEvents.length - 1].origin, "edit");
    assert.equal(selectionEvents[selectionEvents.length - 1].textChanged, false);
  });

  it("identifies history changes in cursor, selection, marker, and rendered events", () => {
    const editor = createEditor();
    editor.insertText("d");
    const cursorOrigins = [];
    const selectionOrigins = [];
    const markerOrigins = [];
    const displayMarkerOrigins = [];
    const renderedOrigins = [];
    editor.onDidChangeCursorPosition(({ origin }) => cursorOrigins.push(origin));
    editor.onDidChangeSelectionRange(({ origin }) => selectionOrigins.push(origin));
    editor
      .getLastSelection()
      .marker.bufferMarker.onDidChange(({ origin }) => markerOrigins.push(origin));
    editor.getLastSelection().marker.onDidChange(({ origin }) => displayMarkerOrigins.push(origin));
    editor.onDidChange((changes) => renderedOrigins.push(...changes.map(({ origin }) => origin)));

    editor.undo();
    editor.redo();

    for (const origins of [cursorOrigins, selectionOrigins, markerOrigins, displayMarkerOrigins])
      assert.deepEqual(origins, ["undo", "redo"]);
    assert.ok(renderedOrigins.includes("undo"));
    assert.ok(renderedOrigins.includes("redo"));
    assert.equal(
      renderedOrigins.every((origin) => origin === "undo" || origin === "redo"),
      true,
    );
  });

  it("preserves reload origins for both editors sharing a buffer", async () => {
    const first = createEditor();
    const second = createEditor();
    const origins = [];
    const firstRenderedOrigins = [];
    const secondRenderedOrigins = [];
    first.onDidChangeCursorPosition((event) => origins.push(event.origin));
    second.onDidChangeCursorPosition((event) => origins.push(event.origin));
    first.onDidChange((changes) =>
      firstRenderedOrigins.push(...changes.map((event) => event.origin)),
    );
    second.onDidChange((changes) =>
      secondRenderedOrigins.push(...changes.map((event) => event.origin)),
    );

    await reload("hello abcdef\nsecond line\n");

    assert.deepEqual(first.getCursorBufferPosition().toArray(), [0, 12]);
    assert.deepEqual(second.getCursorBufferPosition().toArray(), [0, 12]);
    assert.deepEqual(origins, ["reload", "reload"]);
    assert.deepEqual(firstRenderedOrigins, ["reload"]);
    assert.deepEqual(secondRenderedOrigins, firstRenderedOrigins);
  });

  it("keeps a reentrant ordinary edit distinct from the reload that triggered it", async () => {
    const editor = createEditor();
    const origins = [];
    let edited = false;
    editor.onDidChangeCursorPosition((event) => {
      origins.push(event.origin);
      if (!edited && event.origin === "reload") {
        edited = true;
        buffer.insert([0, 0], "X");
      }
    });

    await reload("hello abcd\nsecond line\n");

    assert.equal(buffer.getText(), "Xhello abcd\nsecond line\n");
    assert.ok(origins.includes("reload"));
    assert.ok(origins.includes("edit"));
  });

  it("keeps a manually previewed tab pending across reloads and clears it on an edit", async () => {
    const editor = createEditor();
    const pane = new Pane({ activeItem: editor, items: [editor] });
    panes.push(pane);
    editor.terminatePendingState();
    pane.togglePendingItem();

    await reload("hello abcdef\nsecond line\n");

    assert.equal(buffer.getFileState(), "unmodified");
    assert.equal(pane.getPendingItem(), editor);
    editor.insertText("!");
    assert.equal(pane.getPendingItem(), null);
  });

  it("clears a re-pended dirty tab on the next edit even when its file state stays modified", () => {
    const editor = createEditor();
    const pane = new Pane({ activeItem: editor, items: [editor] });
    panes.push(pane);
    editor.insertText("!");
    assert.equal(buffer.getFileState(), "modified");
    pane.togglePendingItem();
    assert.equal(pane.getPendingItem(), editor);

    editor.insertText("?");

    assert.equal(buffer.getFileState(), "modified");
    assert.equal(pane.getPendingItem(), null);
  });

  for (const operation of ["undo", "redo"]) {
    it(`clears a re-pended tab when ${operation} changes its text`, () => {
      const editor = createEditor();
      const pane = new Pane({ activeItem: editor, items: [editor] });
      panes.push(pane);
      editor.insertText("!");
      if (operation === "redo") editor.undo();
      pane.togglePendingItem();
      assert.equal(pane.getPendingItem(), editor);

      editor[operation]();

      assert.equal(pane.getPendingItem(), null);
    });
  }

  it("clears a re-pended tab when a transaction mixes editing and history replay", () => {
    const editor = createEditor();
    const pane = new Pane({ activeItem: editor, items: [editor] });
    panes.push(pane);
    editor.insertText("!");
    pane.togglePendingItem();
    const origins = [];
    buffer.onDidChangeText(({ origin }) => origins.push(origin));

    buffer.transact(() => {
      buffer.append("x");
      buffer.undo();
      buffer.append("y");
    });

    assert.deepEqual(origins, ["mixed"]);
    assert.equal(pane.getPendingItem(), null);
  });

  it("keeps a re-pended tab pending when its source is deleted externally", () => {
    const editor = createEditor();
    const pane = new Pane({ activeItem: editor, items: [editor] });
    panes.push(pane);
    editor.terminatePendingState();
    pane.togglePendingItem();

    source.exists = false;
    source.didDelete();

    assert.equal(buffer.getFileState(), "removed");
    assert.equal(pane.getPendingItem(), editor);
  });

  it("keeps Linux PRIMARY at the user's selected text when edits move that selection", async (t) => {
    const editor = createEditor();
    const component = editor.getElement().component;
    t.mock.method(component, "getPlatform", () => "linux");
    const writeSelection = t.mock.method(
      TextEditor.clipboard,
      "writeSelectionText",
      ((value) => () => {
        return value;
      })(Promise.resolve()),
    );
    editor.setSelectedBufferRange(
      [
        [0, 6],
        [0, 9],
      ],
      { autoscroll: false },
    );
    await new Promise(setImmediate);
    assert.ok(
      writeSelection.mock.calls.some((call) =>
        require("node:util").isDeepStrictEqual(call.arguments, ["abc"]),
      ),
    );
    writeSelection.mock.resetCalls();

    await reload("hello abcdef\nsecond line\n");
    buffer.insert([0, 7], "X");
    await new Promise(setImmediate);
    assert.ok(!(writeSelection.mock.callCount() > 0));

    editor.setSelectedBufferRange(
      [
        [1, 0],
        [1, 6],
      ],
      { autoscroll: false },
    );
    await new Promise(setImmediate);
    assert.ok(
      writeSelection.mock.calls.some((call) =>
        require("node:util").isDeepStrictEqual(call.arguments, ["second"]),
      ),
    );
  });

  it("does not let an edit rewrite a deferred Linux PRIMARY selection gesture", async (t) => {
    const editor = createEditor();
    const component = editor.getElement().component;
    t.mock.method(component, "getPlatform", () => "linux");
    const writeSelection = t.mock.method(
      TextEditor.clipboard,
      "writeSelectionText",
      ((value) => () => {
        return value;
      })(Promise.resolve()),
    );

    editor.setSelectedBufferRange(
      [
        [0, 6],
        [0, 9],
      ],
      { autoscroll: false },
    );
    buffer.insert([0, 7], "X");
    await new Promise(setImmediate);

    assert.equal(editor.getSelectedText(), "aXbc");
    assert.deepEqual(
      writeSelection.mock.calls.map((call) => call.arguments),
      [["abc"]],
    );
  });
});
