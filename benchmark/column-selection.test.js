const { describe, it } = require("node:test");
// node script/test-renderer.js benchmark/column-selection.test.js
// Set COLUMN_BENCH_OUTPUT to save all samples in a JSON file.
// COLUMN_BENCH_PACKAGES accepts a JSON array of package names or absolute paths.
const assert = require("node:assert/strict");
const fs = require("node:fs");

describe("Column selection and multicursor operations", () => {
  it(
    "measures preview frames, publication, overlapping columns and edits",
    { timeout: 300000 },
    async () => {
      const workspace = lumine.workspace.getElement();
      workspace.style.width = "1000px";
      workspace.style.height = "400px";
      globalThis.attachToDOM(workspace);
      const packages = JSON.parse(process.env.COLUMN_BENCH_PACKAGES ?? "[]");
      for (const name of packages) await lumine.packages.activatePackage(name);
      const results = [];
      const line = "0123456789abcdefghij";
      for (const count of [100, 1000, 1400, 5000, 10000]) {
        const samples = [];
        for (let trial = -1; trial < 5; trial++) {
          const editor = await lumine.workspace.open();
          const element = editor.getElement();
          element.setUpdatedSynchronously(false);
          const component = element.getComponent();
          const sample = {};
          const time = async (name, action) => {
            const start = performance.now();
            await action();
            component.updateSync();
            sample[name] = performance.now() - start;
          };
          try {
            editor.setText((line + "\n").repeat(count + 1));
            editor.getBuffer().clearUndoStack();
            component.updateSync();
            const anchor = [0, 3];
            const session = editor.beginColumnSelection(anchor);
            await time("create", () => session.update([count - 1, 3]));
            await time("grow", () => session.update([count, 3]));
            await time("resize", () => session.update([count, 5]));
            await time("shrink", () => session.update([0, 5]));
            // The overview maps and outline share this lazy projection. Time it
            // separately from the viewport-only path, including a width change.
            const listener = editor.onDidChangeSelectionPreview(() =>
              editor.getSelectionPreviewRows(),
            );
            await time("mappedCreate", () => session.update([count - 1, 4]));
            await time("mappedGrow", () => session.update([count, 4]));
            await time("mappedResize", () => session.update([count, 6]));
            assert.deepEqual(editor.getSelectionPreviewRows().cursorRows, [
              { first: 0, last: count },
            ]);
            listener.dispose();
            session.update([count - 1, 3]);
            component.updateSync();
            await time("commit", () => session.commit());
            assert.equal(editor.getCursorCount(), count);
            await time("right", () => editor.moveRight());
            assert.equal(editor.getLastCursor().getBufferPosition().column, 4);
            await time("left", () => editor.moveLeft());
            assert.equal(editor.getLastCursor().getBufferPosition().column, 3);
            for (const [name, action, expected] of [
              ["insert", () => editor.insertText("x"), "012x3456789abcdefghij"],
              ["backspace", () => editor.backspace(), "013456789abcdefghij"],
              ["delete", () => editor.delete(), "012456789abcdefghij"],
              [
                "paste",
                () =>
                  editor.pasteText({ clipboard: { readWithMetadata: () => ({ text: "xyz" }) } }),
                "012xyz3456789abcdefghij",
              ],
            ]) {
              await time(name, action);
              assert.equal(editor.lineTextForBufferRow(count - 1), expected);
              assert.equal(editor.lineTextForBufferRow(count), line);
              await time(name + "Undo", () => editor.undo());
              assert.equal(editor.lineTextForBufferRow(count - 1), line);
              assert.equal(editor.getCursorCount(), count);
            }
            editor.update({ undoGroupingInterval: 10000 });
            for (const text of "xyz") {
              await time("type" + text, () =>
                editor.dispatchTextInput({ kind: "insert", text }, () =>
                  editor.insertText(text, { groupUndo: true }),
                ),
              );
            }
            assert.equal(editor.lineTextForBufferRow(count - 1), "012xyz3456789abcdefghij");
            editor.undo();
            assert.equal(editor.lineTextForBufferRow(count - 1), line);
            assert.equal(editor.getCursorCount(), count);
            const narrow = editor.beginColumnSelection(anchor);
            narrow.update([count - 1, 4]);
            narrow.commit();
            const overlap = editor.beginColumnSelection(anchor, { preserve: true });
            overlap.update([count - 1, 5]);
            component.updateSync();
            await time("overlapCommit", () => overlap.commit());
            assert.equal(editor.getCursorCount(), count);
            assert.equal(editor.getLastSelection().getText(), "34");
            // Also exercise the generic editor path where both sets already
            // own markers, as they do after independent selection commands.
            editor.batchDecorations(() =>
              editor.avoidMergingSelections(() => {
                for (let row = 0; row < count; row++)
                  editor.addSelectionForBufferRange(
                    [
                      [row, 3],
                      [row, 4],
                    ],
                    { autoscroll: false, preserveFolds: true },
                  );
              }),
            );
            assert.equal(editor.getCursorCount(), 2 * count);
            component.updateSync();
            await time("merge", () => editor.mergeIntersectingSelections({ preserveFolds: true }));
            assert.equal(editor.getCursorCount(), count);
            assert.equal(editor.getLastSelection().getText(), "34");
            if (trial >= 0) samples.push(sample);
          } finally {
            editor.destroy();
          }
        }
        const median = Object.fromEntries(
          Object.keys(samples[0]).map((key) => [
            key,
            samples.map((s) => s[key]).sort((a, b) => a - b)[2],
          ]),
        );
        console.log(JSON.stringify({ count, median }));
        results.push({ count, packages, median, samples });
        if (process.env.COLUMN_BENCH_OUTPUT)
          fs.writeFileSync(process.env.COLUMN_BENCH_OUTPUT, JSON.stringify(results, null, 2));
      }
    },
  );
});
