// npm run test:only -- benchmark/column-typing-spec.js
// Set COLUMN_BENCH_DIRECTORY to a scratch directory for the two saved JS fixtures.
// COLUMN_BENCH_CURSORS defaults to 1000. Use 1400 for the larger stress case.
// COLUMN_BENCH_PACKAGES is an optional JSON array of package names or absolute paths.
// COLUMN_BENCH_OUTPUT is an optional path for the samples, outside the fixtures.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

describe("Sustained column typing in saved files", () => {
  const count = Number(process.env.COLUMN_BENCH_CURSORS ?? 1000);
  assert.ok(Number.isSafeInteger(count) && count > 0, "Use a positive integer cursor count");
  for (const kind of ["comments", "declarations"]) {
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
          editor.setCursorBufferPosition([0, column - 1]);
          element.getComponent().updateSync();
          const session = editor.beginColumnSelection([0, column]);
          session.update([count - 1, column]);
          session.commit();
          element.getComponent().updateSync();
          assert.equal(editor.getCursorCount(), count);
          await new Promise((resolve) => setTimeout(resolve, 250));

          const samples = [];
          const input = "abcdef".repeat(6);
          for (const text of input) {
            const start = performance.now();
            await editor.dispatchTextInput({ kind: "insert", text }, () =>
              editor.insertText(text, { groupUndo: true }),
            );
            const edited = performance.now();
            // Include model and document updates, not the compositor or syntax settlement.
            lumine.views.performDocumentUpdate();
            samples.push({ edit: edited - start, throughView: performance.now() - start });
          }
          const settle = performance.now();
          await editor.whenGrammarSettled();
          const syntaxTail = performance.now() - settle;
          for (let i = 0; i < lines.length; i++) {
            const line = lines[i];
            assert.equal(
              editor.lineTextForBufferRow(i),
              i < count ? line.slice(0, column) + input + line.slice(column) : line,
            );
          }
          assert.equal(editor.getCursorCount(), count);
          assert.ok(
            editor
              .getCursorBufferPositions()
              .every((p, i) => p.row === i && p.column === column + input.length),
          );
          const values = samples
            .slice(6)
            .map((s) => s.throughView)
            .sort((a, b) => a - b);
          const stats = {
            first: samples[0].throughView,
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
              JSON.stringify({ count, kind, packages, stats, samples }) + "\n",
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
