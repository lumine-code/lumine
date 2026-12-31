const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const CSON = require("@lumine-code/season");
const TreeSitterGrammar = require("../../../../src/syntax/tree-sitter/grammar");
const TreeSitterLanguageMode = require("../../../../src/syntax/tree-sitter/language-mode");

describe("Tree-sitter update budgets", () => {
  let editor;
  beforeEach(async () => {
    await lumine.packages.activatePackage("language-python");
    editor = await lumine.workspace.open();
    editor.update({ autoIndent: true, tabLength: 4, softTabs: true });
  });
  afterEach(() => {
    return editor?.destroy();
  });
  async function start(text) {
    editor.setText(text);
    lumine.grammars.assignLanguageMode(editor.getBuffer(), "source.python");
    await editor.whenGrammarSettled();
    return editor.getBuffer().getLanguageMode();
  }
  const screen = () =>
    editor.displayLayer.getScreenLines(0, Math.min(10, editor.getScreenLineCount()));

  it(
    "repaints a stationary viewport after bulk comments yield while measuring an offscreen line",
    { timeout: 10000 },
    async (t) => {
      const mode = await start('value = "text"\n'.repeat(2000));
      const draw = () => {
        editor.displayLayer.getScreenLines(800, 820);
        const tokens = editor.tokensForScreenRow(800);
        // The component measures its longest line after requesting the view.
        editor.screenLineForScreenRow(0);
        return tokens;
      };
      draw();
      await editor.whenGrammarSettled();
      let painted = draw();
      mode.syncTimeoutMicros = 0;
      t.mock.method(mode, "shouldParseSynchronously", () => false);
      // A worker reply can arrive after many cheap event-loop turns. Hold an
      // actual parse result behind a timer so repainting cannot rely on turn count.
      const parse = mode.parseAsync.bind(mode);
      let deliveredReplies = 0;
      t.mock.method(mode, "parseAsync", async (...args) => {
        const result = await parse(...args);
        await new Promise((resolve) => setTimeout(resolve, 40));
        deliveredReplies++;
        return result;
      });
      let paintTask = null;
      const subscription = editor.onDidChange(() => {
        if (paintTask) return;
        paintTask = setImmediate(() => {
          paintTask = null;
          painted = draw();
        });
      });
      try {
        editor.selectAll();
        for (const commented of [true, false]) {
          const repliesBefore = deliveredReplies;
          editor.toggleLineCommentsInSelection();
          // No settlement API or extra screen read: only regular change events
          // can refresh the recorded paint. Event-loop turns have no minimum
          // duration, so bound real elapsed time and let reply timers run.
          const deadline = performance.now() + 2000;
          while (performance.now() < deadline) {
            await new Promise((resolve) => setTimeout(resolve, 5));
            if (
              !mode.publicationPending &&
              !mode.presentation.promise &&
              !mode.presentation.timer &&
              !paintTask
            )
              break;
          }
          assert.ok(deliveredReplies > repliesBefore);
          assert.equal(mode.publicationPending, false);
          assert.equal(mode.presentation.promise, null);
          assert.equal(mode.presentation.timer, null);
          assert.equal(
            [...mode.presentation.tiles.values()].every((tile) => !tile.dirty),
            true,
          );
          assert.equal(
            painted
              .map((token) => token.text)
              .join("")
              .startsWith("#"),
            commented,
          );
          assert.equal(
            painted.some((token) =>
              token.scopes.some((scope) => scope.includes("syntax--comment")),
            ),
            commented,
          );
          assert.equal(
            painted.some((token) => token.scopes.some((scope) => scope.includes("syntax--string"))),
            !commented,
          );
        }
      } finally {
        subscription.dispose();
        clearImmediate(paintTask);
      }
    },
  );

  it("retains painted scopes until a budgeted update can publish current syntax", async (t) => {
    const mode = await start('def work():\n    return "value"\n');
    const painted = screen();
    assert.ok(painted[1].tags.filter((tag) => tag < 0).length > 2);
    mode.syncTimeoutMicros = 0;
    t.mock.method(mode, "shouldParseSynchronously", () => false);
    editor.selectAll();
    editor.toggleLineCommentsInSelection();
    assert.equal(mode.publicationPending, true);
    assert.equal(mode.tree, null);
    assert.ok(screen()[1].tags.filter((tag) => tag < 0).length > 2);
    await editor.whenGrammarSettled();
    assert.equal(mode.publicationPending, false);
    assert.equal(
      editor
        .scopeDescriptorForBufferPosition([1, 2])
        .getScopesArray()
        .some((scope) => scope.startsWith("comment.")),
      true,
    );
    editor.undo();
    await editor.whenGrammarSettled();
    assert.equal(editor.getText(), 'def work():\n    return "value"\n');
  });

  it("publishes only the newest revision when another edit supersedes queued work", async (t) => {
    const mode = await start("value = 1\n".repeat(1000));
    mode.syncTimeoutMicros = 0;
    t.mock.method(mode, "shouldParseSynchronously", () => false);
    const published = [];
    mode.onDidChangeHighlighting(() => {
      if (mode.tree) published.push(mode.tree.revision);
    });
    editor.getBuffer().append("first = 2\n");
    editor.getBuffer().append("second = 3\n");
    const revision = editor.getBuffer().getTextRevision();
    await editor.whenGrammarSettled();
    assert.equal(mode.tree.revision, revision);
    assert.equal(mode.tree.input, editor.getText());
    assert.ok(published.length > 0);
    assert.equal(
      published.every((value) => value === revision),
      true,
    );
  });

  it("reuses one parent snapshot while privately planning multicursor newline indentation", async (t) => {
    const source = Array.from(
      { length: 100 },
      (_, i) => `def work_${i}():\n    return ${i}\n`,
    ).join("");
    const mode = await start(source);
    mode.useAsyncParsing = false;
    const parse = t.mock.method(mode, "parse");
    const snapshot = t.mock.method(mode, "captureSyntaxSnapshot");
    const plan = t.mock.method(mode, "suggestedIndentForInputRows");
    editor.setSelectedBufferRanges(
      Array.from({ length: 8 }, (_, i) => {
        const row = i * 20,
          column = editor.lineTextForBufferRow(row).length;
        return [
          [row, column],
          [row, column],
        ];
      }),
    );
    editor.insertNewline();
    await editor.whenGrammarSettled();
    assert.ok(parse.mock.callCount() <= 2);
    assert.equal(snapshot.mock.callCount(), 1);
    assert.equal(plan.mock.callCount(), 1);
    for (const cursor of editor.getCursors())
      assert.equal(editor.lineTextForBufferRow(cursor.getBufferRow()), "    ");
    editor.undo();
    assert.equal(editor.getText(), source);
  });

  it("reuses raw highlight captures while still reevaluating scope predicates", async (t) => {
    const mode = await start("value = 1\n");
    const layer = mode.rootLanguageLayer;
    const query = layer.queries.highlightsQuery;
    const capture = t.mock.method(query, "captures");
    layer.getSyntaxBoundaries({ row: 0, column: 1 }, { row: 0, column: 8 });
    const calls = capture.mock.callCount();
    layer.getSyntaxBoundaries({ row: 0, column: 1 }, { row: 0, column: 8 });
    assert.equal(capture.mock.callCount(), calls);
    assert.equal(calls, 1);
  });

  it("does not parse a transaction again from the post-edit microtask", async (t) => {
    const mode = await start("value = 1\n".repeat(1000));
    mode.syncTimeoutMicros = 0;
    t.mock.method(mode, "shouldParseSynchronously", () => false);
    const parse = t.mock.method(mode, "parseAsync");
    editor.getBuffer().insert([0, 0], "# ");
    await editor.whenGrammarSettled();
    assert.equal(parse.mock.callCount(), 1);
  });

  it("defers an unavailable dedent layer instead of recursively retrying unchanged syntax", async (t) => {
    const mode = await start("first = 1\nsecond = 2\n");
    mode.ensureQueriesForLayersSync("indentsQuery");
    const root = mode.rootLanguageLayer;
    const child = Object.create(root);
    let available = false;
    const { promise: transaction, resolve: finish } = Promise.withResolvers();
    child.getOrParseTree = t.mock.fn(() => (available ? root.tree : null));
    t.mock.method(mode, "controllingLayerAtPoint", (point) => (point.row === 0 ? root : child));
    t.mock.method(mode, "atTransactionEnd", () => transaction);
    const result = mode.indentResolver.suggestedIndentForBufferRow(1, 4);
    assert.equal(typeof result?.then, "function");
    assert.equal(child.getOrParseTree.mock.callCount(), 1);
    available = true;
    finish({ changeCount: 1, parseError: null });
    assert.equal(await result, 0);
    assert.equal(child.getOrParseTree.mock.callCount(), 2);
  });

  it("warms fold queries for the current viewport rather than every changed row", async (t) => {
    const mode = await start("value = 1\n".repeat(2000));
    mode.useAsyncParsing = false;
    editor.displayLayer.getScreenLines(800, 820);
    await editor.whenGrammarSettled();
    mode.ensureQueriesForLayersSync("foldsQuery");
    const captures = t.mock.method(mode.rootLanguageLayer.queries.foldsQuery, "captures");
    mode.syncTimeoutMicros = 1000000;
    await new Promise((resolve) => setImmediate(resolve));
    editor.selectAll();
    editor.toggleLineCommentsInSelection();
    await editor.whenGrammarSettled();
    assert.ok(captures.mock.callCount() > 0);
    assert.ok(captures.mock.callCount() < 4);
    for (const [, options] of globalThis.callArgs(captures)) {
      assert.ok(options.startPosition.row > 700);
      assert.ok(options.endPosition.row < 900);
    }
  });

  it("settles automatic indentation and its syntax before a subsequent command", async (t) => {
    const mode = await start("def work():\n    value = 1\n    return value\n");
    mode.syncTimeoutMicros = 0;
    t.mock.method(mode, "shouldParseSynchronously", () => false);
    editor.setCursorBufferPosition([1, Infinity]);
    editor.insertNewline();
    assert.equal(await editor.whenGrammarSettled(), true);
    assert.equal(editor.lineTextForBufferRow(2), "    ");
    assert.equal(editor.getCursorBufferPosition().column, 4);
    assert.equal(mode.tree.input, editor.getText());
    assert.equal(editor.pendingIndentationPromises?.size ?? 0, 0);
    assert.equal(editor.autoIndentAtTransactionEndPromise, null);
    editor.undo();
    await editor.whenGrammarSettled();
    assert.equal(editor.getText(), "def work():\n    value = 1\n    return value\n");
  });

  it("cancels an already started parse when a newer revision supersedes it", async (t) => {
    const mode = await start("value = 1\n".repeat(1000));
    mode.syncTimeoutMicros = 0;
    t.mock.method(mode, "shouldParseSynchronously", () => false);
    let started, firstSignal;
    const entered = new Promise((resolve) => {
      started = resolve;
    });
    const parse = mode.parseAsync.bind(mode);
    t.mock.method(mode, "parseAsync", (language, previous, ranges, options) =>
      parse(language, previous, ranges, {
        ...options,
        onStart() {
          if (!firstSignal) {
            firstSignal = options.signal;
            started();
          }
          options.onStart?.();
        },
      }),
    );
    editor.getBuffer().append("first = 2\n");
    await entered;
    assert.equal(firstSignal.aborted, false);
    editor.getBuffer().append("second = 3\n");
    assert.equal(firstSignal.aborted, true);
    await mode.atGrammarSettlement();
    assert.equal(mode.tree.input, editor.getText());
    assert.equal(mode.parseAsync.mock.callCount(), 2);
  });

  it("prepares newly visible scopes before their first screen lines are built", async (t) => {
    const mode = await start('value = "text"\n'.repeat(1000));
    const layer = mode.rootLanguageLayer;
    const boundaries = t.mock.method(layer, "getSyntaxBoundaries");
    screen();
    assert.equal(boundaries.mock.callCount(), 0);
    const build = editor.displayLayer.screenLineBuilder.buildScreenLines.bind(
      editor.displayLayer.screenLineBuilder,
    );
    t.mock.method(editor.displayLayer.screenLineBuilder, "buildScreenLines", (...args) => {
      const before = boundaries.mock.callCount();
      const lines = build(...args);
      assert.equal(boundaries.mock.callCount(), before);
      return lines;
    });
    const first = editor.displayLayer.getScreenLines(800, 820);
    assert.ok(first[0].tags.filter((tag) => tag < 0).length > 2);
    assert.ok(boundaries.mock.callCount() > 0);
    boundaries.mock.resetCalls();
    const lines = editor.displayLayer.getScreenLines(800, 820);
    assert.equal(boundaries.mock.callCount(), 0);
    assert.ok(lines[0].tags.filter((tag) => tag < 0).length > 2);
    assert.equal(
      mode.highlightCache.snapshots.every(
        (snapshot) => snapshot.stamp.revision === mode.tree.revision,
      ),
      true,
    );
  });

  it("prepares both visible sides of a large fold without querying its hidden middle", async (t) => {
    const mode = await start('value = "text"\n'.repeat(3000));
    // Measure the work by its actual query ranges. A scheduler pause inside
    // one visible tile can otherwise trigger the separate plain-text fallback.
    mode.queryBudget = { now: () => 0 };
    editor.displayLayer.foldBufferRange([
      [2, 0],
      [2990, 0],
    ]);
    const boundaries = t.mock.method(mode.rootLanguageLayer, "getSyntaxBoundaries");
    const read = () => editor.displayLayer.getScreenLines(0, 10);
    const first = read();
    assert.ok(first[0].tags.filter((tag) => tag < 0).length > 2);
    assert.ok(first.at(-1).tags.filter((tag) => tag < 0).length > 2);
    assert.ok(boundaries.mock.callCount() > 0);
    for (const [start, end] of globalThis.callArgs(boundaries))
      assert.ok(end.row <= 64 || start.row >= 2944, `unexpected fold query ${start} to ${end}`);
    boundaries.mock.resetCalls();
    const lines = read();
    assert.equal(boundaries.mock.callCount(), 0);
    assert.ok(lines[0].tags.filter((tag) => tag < 0).length > 2);
    assert.ok(lines.at(-1).tags.filter((tag) => tag < 0).length > 2);
  });

  it("paints rapid jumps across uncached fragments immediately with an exhausted load budget", async () => {
    const mode = await start('value = "text"\n'.repeat(4000));
    mode.syncTimeoutMicros = 0;
    for (const row of [800, 1600, 3000, 200, 3900, 1200]) {
      const lines = editor.displayLayer.getScreenLines(row, row + 25);
      assert.equal(lines.length, 25);
      assert.equal(
        lines.every((line) => line.tags.filter((tag) => tag < 0).length > 2),
        true,
      );
      assert.equal(mode.presentation.promise, null);
      assert.equal(mode.presentation.timer, null);
    }
  });

  it("refreshes only changed rows for repeated newline insertion and deletion", async (t) => {
    const mode = await start('value = "text"\n'.repeat(2000));
    mode.ensureQueriesForLayersSync("indentsQuery");
    mode.ensureQueriesForLayersSync("foldsQuery");
    editor.setCursorBufferPosition([800, Infinity]);
    const read = () => editor.displayLayer.getScreenLines(790, 830);
    read();
    const queries = t.mock.method(mode.rootLanguageLayer, "getSyntaxBoundaries");
    for (let i = 0; i < 5; i++) {
      editor.insertNewline();
      read();
      editor.backspace();
      const lines = read();
      assert.equal(
        lines.every((line) => line.tags.filter((tag) => tag < 0).length > 2),
        true,
      );
    }
    assert.ok(queries.mock.callCount() > 0);
    assert.equal(
      globalThis.callArgs(queries).every(([start, end]) => end.row - start.row <= 3),
      true,
    );
  });

  it("keeps screen-line construction intact when highlight publication triggers another read", async () => {
    await start(Array.from({ length: 2000 }, (_, row) => `value_${row} = "text"\n`).join(""));
    let nested;
    let reading = false;
    const subscription = editor.onDidChange(() => {
      if (reading) return;
      reading = true;
      nested = editor.screenLineForScreenRow(1700);
    });
    try {
      const lines = editor.displayLayer.getScreenLines(800, 820);
      assert.equal(nested.lineText, 'value_1700 = "text"');
      assert.equal(lines.length, 20);
      for (let index = 0; index < lines.length; index++) {
        assert.equal(lines[index].lineText, `value_${800 + index} = "text"`);
        assert.ok(lines[index].tags.filter((tag) => tag < 0).length > 2);
      }
    } finally {
      subscription.dispose();
    }
  });

  it("rejects staged scopes when an edit supersedes presentation preparation", async (t) => {
    const mode = await start('value = "text"\n'.repeat(1000));
    mode.syncTimeoutMicros = 0;
    t.mock.method(mode, "shouldParseSynchronously", () => false);
    mode.presentation.request(500, 600, false);
    const pending = mode.presentation.flush();
    editor.getBuffer().insert([500, 0], "# ");
    await pending;
    await editor.whenGrammarSettled();
    const matching = mode.highlightCache.snapshots.filter(
      (snapshot) => snapshot.start.row <= 500 && snapshot.end.row > 500,
    );
    assert.ok(matching.length > 0);
    assert.equal(matching.at(-1).stamp.revision, mode.tree.revision);
    assert.equal(
      editor
        .scopeDescriptorForBufferPosition([500, 3])
        .getScopesArray()
        .some((scope) => scope.startsWith("comment.")),
      true,
    );
  });

  it("does not recompute distant prepared fragments for a local equal-height edit", async (t) => {
    const mode = await start("value = 1\n".repeat(1000));
    const secondView = {};
    mode.presentation.requestRanges(editor.displayLayer, [[0, 63]], false);
    mode.presentation.requestRanges(secondView, [[500, 600]], false);
    await mode.atGrammarSettlement();
    mode.useAsyncParsing = false;
    const boundaries = t.mock.method(mode.rootLanguageLayer, "getSyntaxBoundaries");
    editor.setTextInBufferRange(
      [
        [0, 8],
        [0, 9],
      ],
      "2",
    );
    await mode.atGrammarSettlement();
    assert.ok(boundaries.mock.callCount() > 0);
    assert.equal(
      globalThis.callArgs(boundaries).every(([start]) => start.row < 128),
      true,
    );
    assert.equal(mode.presentation.requestsByOwner.has(secondView), true);
  });

  it("waits for current syntax before folding and cancels an obsolete fold command", async (t) => {
    const mode = await start("def work():\n    first = 1\n    return first\n");
    mode.ensureQueriesForLayersSync("foldsQuery");
    mode.syncTimeoutMicros = 0;
    t.mock.method(mode, "shouldParseSynchronously", () => false);
    editor.getBuffer().insert([1, 0], "    # comment\n");
    assert.deepEqual(mode.getFoldableRanges(), []);
    assert.equal(mode.getFoldableRangeContainingPoint([2, 0]), null);
    const pending = editor.foldBufferRow(2);
    assert.notEqual(pending?.then, undefined);
    await pending;
    const folds = editor.unfoldAll();
    assert.equal(folds.length, 1);
    assert.equal(folds[0].end.row, 3);
    editor.getBuffer().insert([1, 0], "    # next\n");
    const obsolete = editor.foldBufferRow(2);
    editor.unfoldAll();
    await obsolete;
    assert.equal(editor.isFoldedAtBufferRow(0), false);
  });

  it("discards an asynchronous indentation hint after another text revision", async (t) => {
    await start("value = 1\nnext = 2\n");
    const { promise: indentHint, resolve } = Promise.withResolvers();
    t.mock.method(editor, "suggestedIndentForBufferRow", () => indentHint);
    const pending = editor.autoIndentBufferRow(1);
    editor.getBuffer().append("later = 3\n");
    resolve(4);
    await pending;
    await editor.whenGrammarSettled();
    assert.equal(editor.lineTextForBufferRow(1), "next = 2");
    editor.undo();
    assert.equal(editor.getText(), "value = 1\nnext = 2\n");
  });

  it("preserves multicursor indentation when the grammar has no indentation query", async () => {
    const source = "    first\n    second\n";
    editor.setText(source);
    const file = require.resolve("language-python/grammars/python.json");
    const config = CSON.readFileSync(file);
    const treeSitter = { ...config.treeSitter };
    delete treeSitter.indentsQuery;
    const grammar = new TreeSitterGrammar(lumine.grammars, file, {
      ...config,
      scopeName: "source.indentless-test",
      treeSitter,
    });
    const mode = new TreeSitterLanguageMode({
      buffer: editor.getBuffer(),
      grammar,
      grammars: lumine.grammars,
    });
    editor.getBuffer().setLanguageMode(mode);
    try {
      await editor.whenGrammarSettled();
      mode.useAsyncParsing = false;
      editor.setSelectedBufferRanges([
        [
          [0, 9],
          [0, 9],
        ],
        [
          [1, 10],
          [1, 10],
        ],
      ]);
      editor.insertNewline();
      await editor.whenGrammarSettled();
      assert.equal(editor.lineTextForBufferRow(1), "    ");
      assert.equal(editor.lineTextForBufferRow(3), "    ");
      editor.undo();
      assert.equal(editor.getText(), source);
    } finally {
      editor.getBuffer().setLanguageMode(null);
      grammar.deactivate();
    }
  });
});
