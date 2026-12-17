// npm run test:only -- benchmark/column-typing-spec.js
// Set COLUMN_BENCH_DIRECTORY to a scratch directory for the two saved JS fixtures.
// COLUMN_BENCH_CURSORS defaults to 1000. Use 1400 for the larger stress case.
// Set COLUMN_BENCH_KIND to comments or declarations and launch a fresh
// process per sample to compare the first key with the same startup state.
// COLUMN_BENCH_PACKAGES is an optional JSON array of package names or absolute paths.
// COLUMN_BENCH_OUTPUT is an optional path for the samples, outside the fixtures.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

describe("Sustained column typing in saved files", () => {
  const count = Number(process.env.COLUMN_BENCH_CURSORS ?? 1000);
  assert.ok(Number.isSafeInteger(count) && count > 0, "Use a positive integer cursor count");
  const kinds = ["comments", "declarations"];
  const selected = process.env.COLUMN_BENCH_KIND;
  assert.ok(!selected || kinds.includes(selected), "Unknown column benchmark kind");
  for (const kind of selected ? [selected] : kinds) {
    it(
      "times " + count + " cursors in " + kind,
      async () => {
        jasmine.useRealClock();
        const workspace = lumine.workspace.getElement();
        workspace.style.width = "1200px";
        workspace.style.height = "540px";
        jasmine.attachToDOM(workspace);
        const packages = JSON.parse(process.env.COLUMN_BENCH_PACKAGES ?? '["language-javascript"]');
        let navigation;
        for (const name of packages) {
          const pack = await lumine.packages.activatePackage(name);
          await pack.resourceLoadPromise;
          if (pack.name === "navigation-panel") navigation = pack.mainModule;
        }
        const root = process.env.COLUMN_BENCH_DIRECTORY;
        if (!root) throw new Error("Set COLUMN_BENCH_DIRECTORY to an existing scratch directory");
        const directory = fs.mkdtempSync(path.join(root, "typing-"));
        const file = path.join(directory, "sample.js");
        const lines = Array.from({ length: count + 150 }, (_, i) =>
          kind === "comments"
            ? "  // abcdefghijklmnopqrstuvwxyz 0123456789"
            : "const test" + i + " = Math.floor(12.5);",
        );
        const source = lines.join("\n") + "\n";
        const column = 6;
        let editor;
        try {
          fs.writeFileSync(file, source);
          editor = await lumine.workspace.open(file);
          const element = editor.getElement();
          element.setUpdatedSynchronously(false);
          const grammar = lumine.grammars.grammarForScopeName("source.js");
          assert.ok(grammar, "Activate language-javascript in the benchmark package list");
          if (editor.getGrammar() !== grammar) editor.setGrammar(grammar);
          await editor.whenGrammarSettled();
          navigation?.open();
          element.focus();
          const component = element.getComponent();
          // Keep the entire gesture and the wait for any earlier parser work
          // outside the key timing. Verify every row, including untouched ones.
          const typeColumn = async (at, input) => {
            editor.setCursorBufferPosition([0, at - 1]);
            component.updateSync();
            const session = editor.beginColumnSelection([0, at]);
            session.update([count - 1, at]);
            session.commit();
            component.updateSync();
            assert.equal(editor.getCursorCount(), count);
            await new Promise((resolve) => setTimeout(resolve, 250));

            const samples = [];
            for (const text of input) {
              const start = performance.now();
              await editor.dispatchTextInput({ kind: "insert", text }, () =>
                editor.insertText(text, { groupUndo: true }),
              );
              const edited = performance.now();
              // Include the document update. Measure syntax settlement
              // separately. The compositor is outside the measurement.
              lumine.views.performDocumentUpdate();
              samples.push({ edit: edited - start, throughView: performance.now() - start });
            }
            const settle = performance.now();
            await editor.whenGrammarSettled();
            const syntaxTail = performance.now() - settle;
            for (let i = 0; i < lines.length; i++) {
              const line = lines[i];
              if (i < count) lines[i] = line.slice(0, at) + input + line.slice(at);
              assert.equal(editor.lineTextForBufferRow(i), lines[i]);
            }
            assert.equal(editor.getCursorCount(), count);
            assert.ok(
              editor
                .getCursorBufferPositions()
                .every((p, i) => p.row === i && p.column === at + input.length),
            );
            return { samples, syntaxTail };
          };

          const input = "abcdef".repeat(6);
          const { samples, syntaxTail } = await typeColumn(column, input);
          // The initial burst may wrap the fixture. The remaining cases
          // need one visual row per edited source row to keep identical targets.
          editor.setSoftWrapped(false);
          const repeated = await typeColumn(column + input.length, "xy");
          const separate = await typeColumn(2, "xy");
          // A single outstanding edit outside the block used to send every
          // later column keystroke through one splice per cursor.
          await editor.save();
          assert.equal(editor.getBuffer().getFileState(), "unmodified");
          editor.setCursorBufferPosition([count, 0], { autoscroll: false });
          await editor.insertText("z");
          lines[count] = "z" + lines[count];
          await editor.whenGrammarSettled();
          assert.equal(editor.getBuffer().getFileState(), "modified");
          const unrelated = await typeColumn(column, "xy");
          const scenarios = { repeated, separate, unrelated };
          const values = samples
            .slice(6)
            .map((s) => s.throughView)
            .sort((a, b) => a - b);
          const stats = {
            first: samples[0].throughView,
            repeated: repeated.samples[0].throughView,
            separate: separate.samples[0].throughView,
            unrelated: unrelated.samples[0].throughView,
            median: (values[14] + values[15]) / 2,
            p90: values[26],
            max: values.at(-1),
            within16ms: values.filter((t) => t <= 16).length,
            syntaxTail,
          };
          console.log(JSON.stringify({ count, kind, stats }));
          if (process.env.COLUMN_BENCH_OUTPUT)
            fs.appendFileSync(
              process.env.COLUMN_BENCH_OUTPUT,
              JSON.stringify({ count, kind, packages, stats, samples, scenarios }) + "\n",
            );
        } finally {
          editor?.destroy();
          if (fs.existsSync(file)) fs.unlinkSync(file);
          fs.rmdirSync(directory);
        }
      },
      90000,
    );
  }
});
