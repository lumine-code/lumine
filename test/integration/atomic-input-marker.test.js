const { describe, beforeEach, afterEach, mock, it } = require("node:test");
afterEach(() => mock.restoreAll());
const assert = require("node:assert/strict");
const Service = require("../../src/syntax-worker-service");
const WorkerMode = require("../../src/tree-sitter-worker-language-mode");
const TextBuffer = require("../../src/text-buffer");

describe("Atomic input marker publication", () => {
  let editor, service, buffers;

  beforeEach(async () => {
    await lumine.packages.activatePackage("language-python");
    service = new Service(lumine.grammars);
    editor = await lumine.workspace.open();
    editor.update({ autoIndent: true, tabLength: 4, softTabs: true });
    buffers = [];
  });

  afterEach(async () => {
    editor.destroy();
    for (const buffer of buffers) buffer.destroy();
    await service.dispose();
  });

  async function start(text) {
    editor.setText(text);
    editor.getBuffer().setLanguageMode(
      new WorkerMode({
        buffer: editor.getBuffer(),
        grammar: lumine.grammars.grammarForScopeName("source.python"),
        service,
      }),
    );
    await editor.whenGrammarSettled();
    editor.getBuffer().clearUndoStack();
  }

  function holdIndentation() {
    let release, entered;
    const gate = new Promise((resolve) => (release = resolve));
    const ready = new Promise((resolve) => (entered = resolve));
    const request = service.client.request.bind(service.client);
    mock.method(service.client, "request", async (operation, ...args) => {
      const result = request(operation, ...args);
      if (operation === "prepared-indent" || operation === "input-indent") {
        entered();
        await gate;
      }
      return result;
    });
    return { release, ready };
  }

  function diagnostic(layer, row, column = 4) {
    return layer.markBufferRange(
      [
        [row, column],
        [row, column + 5],
      ],
      { invalidate: "never", exclusive: true },
    );
  }

  it("publishes final indentation across delayed frames without copying a 10000-marker layer", async (t) => {
    const original = "class Record:\n" + "    value = 1\n".repeat(10000);
    await start(original);
    const layer = editor.addMarkerLayer({ maintainHistory: false });
    const markers = Array.from({ length: 10000 }, (_, index) => diagnostic(layer, index + 1));
    const before = markers[4999].getBufferRange();
    const eager = t.mock.method(layer.bufferMarkerLayer, "createEagerSnapshot");
    const restore = t.mock.method(layer.bufferMarkerLayer, "restoreFromSnapshot");
    editor.setCursorBufferPosition([0, Infinity]);
    const position = editor.getCursorBufferPosition();
    const publications = [];
    editor.getBuffer().onDidApplyChanges(() =>
      publications.push({
        text: editor.getText(),
        marker: markers[4999].getBufferRange(),
      }),
    );
    const gate = holdIndentation();
    const pending = editor.insertNewline();
    try {
      await gate.ready;
      for (let frame = 0; frame < 5; frame++) {
        await new Promise(requestAnimationFrame);
        assert.equal(editor.getText(), original);
        assert.deepEqual(editor.getCursorBufferPosition(), position);
        assert.deepEqual(markers[4999].getBufferRange(), before);
        assert.equal(publications.length, 0);
      }
    } finally {
      gate.release();
    }
    await pending;
    assert.equal(editor.lineTextForBufferRow(1), "    ");
    assert.deepEqual(editor.getCursorBufferPosition().serialize(), [1, 4]);
    assert.equal(publications.length, 1);
    assert.equal(publications[0].text, "class Record:\n    \n" + original.slice(14));
    assert.deepEqual(publications[0].marker.serialize(), [
      [5001, 4],
      [5001, 9],
    ]);
    assert.equal(layer.getMarkerCount(), 10000);
    assert.equal(layer.getMarker(markers[4999].id), markers[4999]);
    assert.ok(!(eager.mock.callCount() > 0));
    assert.ok(!(restore.mock.callCount() > 0));
  });

  it("retains diagnostic marker and decoration ownership after prepared Enter", async (t) => {
    await start("class Record:\n    value = 1");
    const layer = editor.addMarkerLayer({ maintainHistory: false });
    const marker = diagnostic(layer, 1);
    const underlying = marker.bufferMarker;
    const decoration = editor.decorateMarker(marker, {
      type: "highlight",
      class: "atomic-input-diagnostic",
    });
    const destroyed = t.mock.fn();
    marker.onDidDestroy(destroyed);
    editor.setCursorBufferPosition([0, Infinity]);
    await editor.insertNewline();
    assert.equal(layer.getMarker(marker.id), marker);
    assert.equal(layer.bufferMarkerLayer.getMarker(marker.id), underlying);
    assert.deepEqual(marker.getBufferRange().serialize(), [
      [2, 4],
      [2, 9],
    ]);
    assert.ok(editor.getDecorations().includes(decoration));
    assert.notEqual(editor.decorationsStateForScreenRowRange(0, 3)[decoration.id], undefined);
    marker.destroy();
    assert.equal(destroyed.mock.callCount(), 1);
    assert.equal(marker.isDestroyed(), true);
    assert.equal(decoration.isDestroyed(), true);
    assert.equal(layer.getMarkerCount(), 0);
    assert.ok(!editor.getDecorations().includes(decoration));
    assert.equal(editor.decorationsStateForScreenRowRange(0, 3)[decoration.id], undefined);
  });

  for (const clear of ["destroy", "clear"])
    it(`does not resurrect diagnostics after ${clear}, undo and redo`, async (t) => {
      const original = "class Record:\n    value = 1";
      await start(original);
      const layer = editor.addMarkerLayer({ maintainHistory: false });
      const marker = diagnostic(layer, 1);
      const decoration = editor.decorateMarker(marker, {
        type: "highlight",
        class: "atomic-input-cleared-diagnostic",
      });
      const layerDecoration = editor.decorateMarkerLayer(layer, {
        type: "highlight",
        class: "atomic-input-diagnostic-layer",
      });
      const layerDecorationKey = `${layerDecoration.id}-${marker.id}`;
      const destroyed = t.mock.fn();
      marker.onDidDestroy(destroyed);
      const eager = t.mock.method(layer.bufferMarkerLayer, "createEagerSnapshot");
      const restore = t.mock.method(layer.bufferMarkerLayer, "restoreFromSnapshot");
      editor.setCursorBufferPosition([0, Infinity]);
      await editor.insertNewline();
      const inserted = editor.getText();
      assert.notEqual(
        editor.decorationsStateForScreenRowRange(0, 3)[layerDecorationKey],
        undefined,
      );
      if (clear === "destroy") marker.destroy();
      else layer.clear();
      for (let cycle = 0; cycle < 2; cycle++) {
        editor.undo();
        assert.equal(editor.getText(), original);
        assert.equal(layer.getMarkerCount(), 0);
        assert.equal(marker.isDestroyed(), true);
        editor.redo();
        assert.equal(editor.getText(), inserted);
        assert.equal(layer.getMarkerCount(), 0);
        assert.equal(layer.bufferMarkerLayer.getMarker(marker.id), undefined);
        assert.equal(marker.isDestroyed(), true);
        assert.ok(!editor.getDecorations().includes(decoration));
        assert.equal(editor.decorationsStateForScreenRowRange(0, 3)[decoration.id], undefined);
        assert.equal(editor.decorationsStateForScreenRowRange(0, 3)[layerDecorationKey], undefined);
      }
      assert.equal(destroyed.mock.callCount(), 1);
      assert.ok(!(eager.mock.callCount() > 0));
      assert.ok(!(restore.mock.callCount() > 0));
    });

  it("honors diagnostic replacement while indentation is waiting for the parser", async () => {
    await start("class Record:\n    value = 1");
    const layer = editor.addMarkerLayer({ maintainHistory: false });
    const old = diagnostic(layer, 1);
    editor.setCursorBufferPosition([0, Infinity]);
    const gate = holdIndentation();
    const pending = editor.insertNewline();
    let replacement;
    try {
      await gate.ready;
      old.destroy();
      replacement = diagnostic(layer, 1, 10);
      await new Promise(requestAnimationFrame);
      assert.equal(old.isDestroyed(), true);
      assert.equal(layer.getMarkerCount(), 1);
      assert.deepEqual(editor.getCursorBufferPosition().serialize(), [0, 13]);
    } finally {
      gate.release();
    }
    await pending;
    assert.deepEqual(editor.getCursorBufferPosition().serialize(), [1, 4]);
    assert.equal(old.isDestroyed(), true);
    assert.equal(layer.getMarkerCount(), 1);
    assert.equal(layer.getMarker(replacement.id), replacement);
    assert.deepEqual(replacement.getBufferRange().serialize(), [
      [2, 10],
      [2, 13],
    ]);
  });

  it("tracks the actual applied edit sequence and shifted coordinates with multiple cursors", async () => {
    const original = "class First:\n    first = 1\n\nclass Second:\n    second = 2";
    await start(original);
    const calls = [];
    const track = (records, change, log) => {
      log.push({
        ranges: records.map(({ range }) => range),
        oldRange: change.oldRange,
        newRange: change.newRange,
        newText: change.newText,
      });
      return records.map(({ id, range }) => ({
        id,
        range: [
          range.start,
          [
            range.end.row + change.newRange.end.row - change.oldRange.end.row,
            range.end.row === change.oldRange.end.row
              ? change.newRange.end.column + range.end.column - change.oldRange.end.column
              : range.end.column,
          ],
        ],
      }));
    };
    const layer = editor.getBuffer().addMarkerLayer({
      maintainHistory: false,
      trackRanges: (records, change) => track(records, change, calls),
    });
    const marker = layer.markRange(editor.getBuffer().getRange(), { invalidate: "never" });
    editor.setSelectedBufferRanges([
      [
        [0, Infinity],
        [0, Infinity],
      ],
      [
        [3, Infinity],
        [3, Infinity],
      ],
    ]);
    const batches = [];
    editor.getBuffer().onDidApplyChanges(({ changes }) => batches.push(changes));
    await editor.insertNewline();
    assert.deepEqual(
      editor.getCursorBufferPositions().map((item) => item.serialize()),
      [
        [1, 4],
        [5, 4],
      ],
    );
    assert.equal(batches.length, 1);
    assert.ok(calls.length > 0);
    const replay = new TextBuffer(original);
    buffers.push(replay);
    const referenceCalls = [];
    const referenceLayer = replay.addMarkerLayer({
      maintainHistory: false,
      trackRanges: (records, change) => track(records, change, referenceCalls),
    });
    const referenceMarker = referenceLayer.markRange(replay.getRange(), { invalidate: "never" });
    for (const change of batches[0]) {
      assert.equal(replay.getTextInRange(change.oldRange), change.oldText);
      replay.setTextInRange(change.oldRange, change.newText, { normalizeLineEndings: false });
    }
    assert.equal(replay.getText(), editor.getText());
    assert.deepEqual(calls, referenceCalls);
    assert.deepEqual(marker.getRange(), referenceMarker.getRange());
    assert.deepEqual(marker.getRange(), editor.getBuffer().getRange());
    assert.equal(layer.getMarker(marker.id), marker);
    assert.equal(marker.isValid(), true);
  });

  it("destroys custom-tracked diagnostics once and keeps them absent through undo and redo", async (t) => {
    const original = "class Record:\n    value = 1";
    await start(original);
    const tracker = t.mock.fn(
      ((value) => () => {
        return value;
      })([]),
    );
    const layer = editor.addMarkerLayer({
      maintainHistory: false,
      destroyInvalidatedMarkers: true,
      trackRanges: tracker,
    });
    const marker = layer.markBufferRange(editor.getBuffer().getRange(), { invalidate: "never" });
    const destroyed = t.mock.fn();
    marker.onDidDestroy(destroyed);
    editor.setCursorBufferPosition([0, Infinity]);
    await editor.insertNewline();
    const inserted = editor.getText();
    assert.equal(tracker.mock.callCount(), 1);
    assert.equal(destroyed.mock.callCount(), 1);
    assert.equal(marker.isDestroyed(), true);
    assert.equal(layer.getMarkerCount(), 0);
    editor.undo();
    assert.equal(editor.getText(), original);
    assert.equal(marker.isDestroyed(), true);
    assert.equal(layer.getMarkerCount(), 0);
    editor.redo();
    assert.equal(editor.getText(), inserted);
    assert.equal(marker.isDestroyed(), true);
    assert.equal(layer.getMarkerCount(), 0);
    assert.equal(layer.getRangeTracker(), tracker);
    assert.equal(destroyed.mock.callCount(), 1);
  });

  for (const target of ["buffer", "display"])
    for (const notification of ["change", "destroy"])
      it(`finishes prepared input and history when a deferred ${target} ${notification} observer throws`, async () => {
        const original = "class Record:\n    value = 1";
        const inserted = "class Record:\n    \n    value = 1";
        await start(original);
        const layer = editor.addMarkerLayer({
          maintainHistory: false,
          destroyInvalidatedMarkers: notification === "destroy",
        });
        const markers = Array.from({ length: 2 }, () =>
          layer.markBufferRange(editor.getBuffer().getRange(), {
            invalidate: notification === "destroy" ? "touch" : "never",
          }),
        );
        const observed = [];
        const failure = new Error("diagnostic observer failed");
        let throwOnce = true;
        markers.forEach((marker, index) => {
          const subscribe = notification === "destroy" ? "onDidDestroy" : "onDidChange";
          const observedMarker = target === "buffer" ? marker.bufferMarker : marker;
          observedMarker[subscribe](() => {
            observed.push({
              marker: index,
              text: editor.getText(),
              cursor: editor.getCursorBufferPosition(),
            });
            if (index === 0 && throwOnce) {
              throwOnce = false;
              throw failure;
            }
          });
        });
        editor.setCursorBufferPosition([0, Infinity]);
        let rejected;
        try {
          await editor.insertNewline();
        } catch (error) {
          rejected = error;
        }
        assert.equal(rejected?.code, "ERR_EDIT_OBSERVER_FAILED");
        assert.equal(rejected?.committed, true);
        assert.equal(editor.getText(), inserted);
        assert.deepEqual(editor.getCursorBufferPosition().serialize(), [1, 4]);
        assert.deepEqual(observed.map(({ marker }) => marker).sort(), [0, 1]);
        for (const observation of observed) {
          assert.equal(observation.text, inserted);
          assert.deepEqual(observation.cursor.serialize(), [1, 4]);
        }
        assert.equal(layer.getMarkerCount(), notification === "destroy" ? 0 : 2);
        assert.equal(editor.getBuffer().atomicEditContext, null);

        await editor.insertText("field", { autoIndent: false });
        assert.equal(editor.getText(), "class Record:\n    field\n    value = 1");
        editor.undo();
        assert.equal(editor.getText(), inserted);
        editor.undo();
        assert.equal(editor.getText(), original);
        assert.deepEqual(editor.getCursorBufferPosition().serialize(), [0, 13]);
        editor.redo();
        assert.equal(editor.getText(), inserted);
        assert.deepEqual(editor.getCursorBufferPosition().serialize(), [1, 4]);
        if (notification === "destroy") {
          assert.equal(layer.getMarkerCount(), 0);
          assert.equal(
            markers.every((marker) => marker.isDestroyed()),
            true,
          );
        } else {
          assert.equal(
            markers.every((marker) => layer.getMarker(marker.id) === marker),
            true,
          );
          assert.deepEqual(
            markers.map((marker) => marker.getBufferRange()),
            [editor.getBuffer().getRange(), editor.getBuffer().getRange()],
          );
        }
      });
});
