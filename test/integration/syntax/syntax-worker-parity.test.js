const { describe, beforeEach, it } = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const Service = require("../../../src/syntax/worker/service");
const WorkerMode = require("../../../src/syntax/tree-sitter/worker-language-mode");
const InlineMode = require("../../../src/syntax/tree-sitter/language-mode");
const { PREVIEW_DOCUMENT_UNITS } = require("../../../src/syntax/worker/protocol");
const fixtures = [
  [
    "source.js",
    "// 😀\r\nfunction work(value) {\r\n  return /abc+/g.test(`hello ${value}`);\r\n}\r\n",
  ],
  ["source.python", "# 😀\nclass Example:\n    def method(self):\n        return 'text'\n"],
  [
    "text.html.basic",
    "<style>.item { color: #fff }</style>\n<script>function work() { return 1; }</script>\n",
  ],
  [
    "text.html.php.blade",
    "@if ($value)\n<div>{{ '<fake>' }}</div>\n<x-alert :message=\"$value\" />\n@endif\n",
  ],
  ["source.gfm", '# Title\n\n```js\nfunction work() {}\n```\n\n<div class="item">text</div>\n'],
  ["source.python.ipy", "# %%\nvalue = !echo hello\n# %% [raw]\nraw text\n# %%\nresult = 1\n"],
  ["source.js", "const value = '" + "x".repeat(70000) + "';\n", true],
  ["source.js", "const value = '" + "x".repeat(70000) + "';", true],
  ["source.js", "function work() {\n  return 1;\n}\n".repeat(18000)],
];

async function waitForExactPaint(editor, mode, rows, context, requireCurrent) {
  const buffer = editor.getBuffer();
  const worker = mode.asynchronousSyntax;
  const cache = worker ? mode.cache : mode.highlightCache;
  const missingRows = () => {
    if (mode.publicationPending) return rows;
    const stamp = requireCurrent
      ? {
          revision: buffer.getTextRevision(),
          generation: worker ? mode.session.generation : mode.presentation.generation,
          ...(worker ? { presentation: mode.presentationVersion } : {}),
        }
      : null;
    return rows.filter(
      (row) =>
        !cache.covers(
          buffer.clipPosition([row, 0]),
          buffer.clipPosition([row + 1, 0]),
          stamp,
          (snapshot) => snapshot.quality === "exact",
        ),
    );
  };
  const label = `${context} ${worker ? "worker" : "inline"} ${requireCurrent ? "current " : ""}exact paint`;
  let repaintedGeneration;
  try {
    await conditionPromise(async () => {
      if (missingRows().length === 0) return true;
      if (requireCurrent && !worker && !mode.publicationPending) {
        const presentation = mode.presentation;
        if (presentation.generation !== repaintedGeneration) {
          // Lazy injections can advance the generation for only part of the
          // fixture. Request fresh paint for the retained rows as well.
          presentation.invalidate();
          repaintedGeneration = presentation.generation;
          await presentation.flush();
        }
      }
      return missingRows().length === 0;
    }, label);
  } catch (cause) {
    const coverage = cache.snapshots.map(({ start, end, quality, reason, stamp }) => ({
      start: [start.row, start.column],
      end: [end.row, end.column],
      quality,
      reason,
      revision: stamp?.revision,
      generation: stamp?.generation,
      presentation: stamp?.presentation,
    }));
    throw new Error(
      `${label} still missing rows ${missingRows().join(", ")}. Cached windows ${JSON.stringify(coverage)}`,
      { cause },
    );
  }
}

describe("Syntax owner parity", () => {
  beforeEach(async () => {
    for (const name of [
      "language-javascript",
      "language-python",
      "language-html",
      "language-css",
      "language-regex",
      "language-php",
      "language-blade",
      "language-gfm",
      "language-ipython",
    ])
      await lumine.packages.activatePackage(name);
  });
  for (const [scope, text, hasLongString] of fixtures)
    it(
      `matches trees, scopes and paint for ${scope} (${text.length} UTF-16 units) through edits and undo`,
      { timeout: 60000 },
      async () => {
        const service = new Service(lumine.grammars);
        const editors = [];
        const exactPaint = !hasLongString && text.length <= PREVIEW_DOCUMENT_UNITS;
        try {
          for (const Mode of [InlineMode, WorkerMode]) {
            const editor = lumine.workspace.buildTextEditor();
            editors.push(editor);
            editor.setText(text);
            editor.getBuffer().setLanguageMode(
              new Mode({
                buffer: editor.getBuffer(),
                grammar: lumine.grammars.grammarForScopeName(scope),
                config: lumine.config,
                grammars: lumine.grammars,
                service,
                // Compare exact tokens independently of scheduler pauses during
                // an inline query. Size and structural limits still apply.
                queryBudget: Mode === InlineMode && exactPaint ? { now: () => 0 } : undefined,
              }),
            );
          }
          const compare = async (phase) => {
            const context = `${scope}, ${phase}`;
            const states = [];
            for (const editor of editors) {
              await editor.whenGrammarSettled();
              const mode = editor.getBuffer().getLanguageMode();
              const rows = [
                ...new Set([
                  0,
                  1,
                  Math.floor(editor.getLastBufferRow() / 2),
                  editor.getLastBufferRow(),
                ]),
              ].filter((row) => row <= editor.getLastBufferRow());
              mode.requestHighlighting(
                editor,
                rows.map((row) => [row, row]),
              );
              if (mode.asynchronousSyntax) await mode.refresh();
              else await mode.presentation.flush();
              const structure = await editor.analyzeSyntax(
                path.join(
                  require("node:path").resolve(__dirname, "../../../spec"),
                  "fixtures/syntax-worker-analysis.js",
                ),
                "structure",
              );
              const positions = rows.flatMap((row) =>
                [0, Math.floor(editor.lineTextForBufferRow(row).length / 2)].map((column) => [
                  row,
                  column,
                ]),
              );
              const scopes = await editor.getScopeDescriptorsForBufferPositions(positions);
              // After an edit, unchanged rows may reuse coordinate-adjusted
              // exact paint. Token equality still checks the retained content.
              if (exactPaint)
                await waitForExactPaint(editor, mode, rows, context, phase === "initial");
              states.push({
                rows,
                positions,
                structure,
                scopes: scopes.map((value) => value.getScopesArray()),
                paint: rows.map((row) =>
                  editor.tokensForScreenRow(row, { highlightingOwner: editor, maxTokens: 64 }),
                ),
              });
              if (hasLongString) {
                const cache = mode.asynchronousSyntax ? mode.cache : mode.highlightCache;
                const limited = cache.snapshots.filter(
                  (snapshot) =>
                    snapshot.stamp?.revision === editor.getBuffer().getTextRevision() &&
                    snapshot.quality === "limited" &&
                    snapshot.reason === "source-window",
                );
                assert.ok(limited.length > 0);
                assert.equal(
                  limited.every((snapshot) => snapshot.events.length < 128),
                  true,
                );
                const insideString = positions.findIndex(
                  ([row, column]) => editor.lineTextForBufferRow(row).length > 70000 && column > 0,
                );
                assert.ok(insideString >= 0);
                assert.equal(
                  states.at(-1).scopes[insideString].some((scope) => scope.startsWith("string.")),
                  true,
                );
              }
              assert.ok(!mode.error);
            }
            const [inline, worker] = states;
            assert.deepEqual(worker.structure, inline.structure, `${context} structure`);
            assert.deepEqual(
              worker.structure.filter((layer) => layer.depth === 0).map((layer) => layer.scope),
              [scope],
              `${context} root grammar`,
            );
            if (scope === "source.python.ipy")
              assert.ok(
                worker.structure.some(
                  (layer) => layer.depth === 1 && layer.scope === "source.python",
                ),
                `${context} direct Python injection`,
              );
            assert.deepEqual(worker.positions, inline.positions, `${context} scope positions`);
            assert.equal(worker.scopes.length, inline.scopes.length, `${context} scope count`);
            assert.deepEqual(worker.rows, inline.rows, `${context} screen rows`);
            for (const [index, position] of inline.positions.entries())
              assert.deepEqual(
                worker.scopes[index],
                inline.scopes[index],
                `${context} scopes at ${position.join(":")}`,
              );
            for (const [index, row] of inline.rows.entries())
              assert.deepEqual(
                worker.paint[index],
                inline.paint[index],
                `${context} tokens at screen row ${row}`,
              );
          };
          await compare("initial");
          for (const editor of editors) editor.getBuffer().insert([0, 0], "\n");
          await compare("edited");
          for (const editor of editors) editor.undo();
          await compare("undone");
          for (const editor of editors) editor.redo();
          await compare("redone");
        } finally {
          for (const editor of editors) editor.destroy();
          service.dispose();
        }
      },
    );
});
