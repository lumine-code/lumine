const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const TreeSitterLanguageMode = require("../../../../src/syntax/tree-sitter/language-mode");

function expectSameTree(actual, expected, phase) {
  const actualShape = actual.rootNode.toString(),
    expectedShape = expected.rootNode.toString();
  let detail = phase;
  if (actualShape !== expectedShape) {
    let offset = 0;
    while (offset < actualShape.length && actualShape[offset] === expectedShape[offset]) offset++;
    const summary = (tree, shape) => ({
      revision: tree.revision,
      hasError: tree.rootNode.hasError,
      endIndex: tree.rootNode.endIndex,
      shapeLength: shape.length,
      aroundDifference: shape.slice(Math.max(0, offset - 160), offset + 320),
    });
    detail += `: ${JSON.stringify({
      firstDifference: offset,
      actual: summary(actual, actualShape),
      expected: summary(expected, expectedShape),
    })}`;
  }
  // Huge AST strings otherwise truncate before the changed row in CI output.
  assert.equal(actualShape === expectedShape, true, detail);
}

describe("Large-buffer syntax update policy", () => {
  it("resumes a dense root diff without delaying ordinary edits or publishing an obsolete tree", async (t) => {
    const Parser = require("../../../../src/syntax/tree-sitter/parser");
    await lumine.packages.activatePackage("language-javascript");
    const editor = await lumine.workspace.open();
    t.after(() => editor.destroy());
    const buffer = editor.getBuffer();
    const count = Parser.bulkEditLimit;
    const source = (n, value) =>
      Array.from(
        { length: count },
        (_, i) => `// context ${i}\r\nconst item_${i} = ${i < n ? value : 0};`,
      ).join("\r\n");
    const initial = source(0, 0);
    editor.setText(initial);
    editor.setGrammar(lumine.grammars.grammarForScopeName("source.js"));
    await editor.whenGrammarSettled();
    const mode = buffer.getLanguageMode();
    assert.equal(mode.isLargeBuffer(), false);
    mode.editTimeoutMicros = 0;
    buffer.setTextViaDiff(source(count - 1, 1));
    assert.equal(mode.tree.revision, buffer.getTextRevision());
    buffer.setTextViaDiff(initial);
    buffer.clearUndoStack();

    const first = source(count, 1);
    const latest = source(count, 2);
    buffer.setTextViaDiff(first);
    assert.ok(mode.publicationPending);
    assert.equal(mode.tree, null);
    // Explicit reads may still request a synchronous tree while the update waits.
    const forced = mode.rootLanguageLayer.getOrParseTree();
    assert.equal(forced.input, first);
    buffer.setTextViaDiff(latest);
    await editor.whenGrammarSettled();
    assert.equal(mode.tree.revision, buffer.getTextRevision());
    assert.equal(mode.tree.input, latest);
    assert.equal(mode.tree.rootNode.hasError, false);
    assert.notEqual(mode.deferLargeBufferUpdates, true);
    assert.ok(buffer.undo());
    await editor.whenGrammarSettled();
    assert.equal(mode.tree.input, first);
    expectSameTree(mode.tree, forced, "undo after a superseded bulk diff");
    assert.ok(buffer.redo());
    await editor.whenGrammarSettled();
    assert.equal(mode.tree.input, latest);
    buffer.append("\n");
    assert.equal(mode.tree.revision, buffer.getTextRevision());
  });

  it("keeps embedded JavaScript current after a fresh HTML root parse and history replay", async (t) => {
    await lumine.packages.activatePackage("language-javascript");
    await lumine.packages.activatePackage("language-html");
    const grammar = lumine.grammars.grammarForScopeName("text.html.basic");
    const syntax = require.resolve("../../../../spec/fixtures/syntax-worker-analysis.js");
    const source = (value) =>
      [
        "<script>",
        ...Array.from({ length: 128 }, (_, i) => `const value_${i} = ${value}; // 🌍`),
        "</script>",
      ].join("\r\n");
    async function open(text) {
      const editor = await lumine.workspace.open();
      t.after(() => editor.destroy());
      editor.setText(text);
      editor.setGrammar(grammar);
      await editor.whenGrammarSettled();
      return editor;
    }
    const editor = await open(source("0"));
    const reference = await open(source("x"));
    const before = await editor.analyzeSyntax(syntax, "coordinateForest");
    const expected = await reference.analyzeSyntax(syntax, "coordinateForest");
    assert.ok(expected.some(([scope]) => scope === "source.js"));
    const buffer = editor.getBuffer();
    const mode = buffer.getLanguageMode();
    const capture = t.mock.method(mode.document, "captureForRoot");
    buffer.clearUndoStack();
    buffer.setTextViaDiff(source("x"));
    await editor.whenGrammarSettled();
    assert.ok(capture.mock.calls.some(({ result }) => result?.bulkReplacement));
    assert.deepEqual(await editor.analyzeSyntax(syntax, "coordinateForest"), expected);
    assert.ok(buffer.undo());
    await editor.whenGrammarSettled();
    assert.deepEqual(await editor.analyzeSyntax(syntax, "coordinateForest"), before);
    assert.ok(buffer.redo());
    await editor.whenGrammarSettled();
    assert.deepEqual(await editor.analyzeSyntax(syntax, "coordinateForest"), expected);
  });

  it("does not postpone queued root work on retries and bypasses it in synchronous mode", () => {
    const mode = Object.create(TreeSitterLanguageMode.prototype);
    Object.assign(mode, {
      useAsyncParsing: true,
      deferLargeBufferUpdates: true,
      coalesceLargeBufferEdits: true,
      lastLargeBufferEditAt: performance.now(),
      buffer: { getLength: () => 600000 },
    });
    try {
      const pending = mode.waitForRootUpdate();
      const timer = mode.pendingRootUpdateTimer;
      assert.notEqual(timer, null);
      assert.equal(mode.waitForRootUpdate(), pending);
      assert.equal(mode.pendingRootUpdateTimer, timer);
      mode.useAsyncParsing = false;
      assert.equal(mode.waitForRootUpdate(), null);
    } finally {
      mode.cancelPendingRootUpdate();
    }
  });

  it(
    "coalesces multicursor typing and lets explicit syntax demand wake the latest revision",
    { timeout: 30000 },
    async () => {
      await lumine.packages.activatePackage("language-javascript");
      const editor = await lumine.workspace.open();
      try {
        const buffer = editor.getBuffer();
        editor.setText("const value=0;\n".repeat(256));
        editor.setGrammar(lumine.grammars.grammarForScopeName("source.js"));
        await editor.whenGrammarSettled();
        const mode = buffer.getLanguageMode();
        const original = mode.shouldParseSynchronously();
        editor.update({ autoIndent: false });
        const column = editor.beginColumnSelection([0, 6]);
        column.update([255, 6]);
        column.commit();
        editor.insertText("x");
        const pending = mode.pendingRootUpdatePromise;
        assert.ok(pending);
        editor.insertText("a");
        assert.equal(mode.pendingRootUpdatePromise, pending);
        assert.equal(mode.shouldParseSynchronously(), false);
        const release = mode.acquireInputParsePriority(0);
        try {
          assert.equal(mode.pendingRootUpdatePromise, null);
          await editor.whenGrammarSettled();
        } finally {
          release();
        }
        assert.equal(mode.rootLanguageLayer.tree.revision, buffer.getTextRevision());
        assert.equal(mode.tree.input, "const xavalue=0;\n".repeat(256));
        assert.equal(mode.shouldParseSynchronously(), original);
      } finally {
        editor.destroy();
      }
    },
  );

  it("cancels queued root work when the editor closes", { timeout: 30000 }, async (t) => {
    await lumine.packages.activatePackage("language-javascript");
    const editor = await lumine.workspace.open();
    editor.setText("const value = 1;\n".repeat(34000));
    editor.setGrammar(lumine.grammars.grammarForScopeName("source.js"));
    await editor.whenGrammarSettled();
    const mode = editor.getBuffer().getLanguageMode();
    mode.recordSynchronousUpdate(30);
    mode.lastLargeBufferEditAt = performance.now();
    editor.insertText(" ");
    assert.notEqual(mode.pendingRootUpdateTimer, null);
    const parse = t.mock.method(mode, "parseAsync");
    const settled = editor.whenGrammarSettled();
    editor.destroy();
    await settled;
    await new Promise((resolve) => setTimeout(resolve, 70));
    assert.equal(mode.pendingRootUpdateTimer, null);
    assert.equal(parse.mock.callCount(), 0);
  });

  it("does not capture text for cancelled or superseded coalesced ranges", async (t) => {
    let revision = 1;
    const mode = Object.create(TreeSitterLanguageMode.prototype);
    Object.assign(mode, {
      useAsyncParsing: true,
      deferLargeBufferUpdates: true,
      coalesceLargeBufferEdits: true,
      lastLargeBufferEditAt: performance.now(),
      buffer: { getLength: () => 600000, getTextRevision: () => revision },
      document: { capture: t.mock.fn() },
    });
    const controller = new AbortController();
    const cancelled = mode.parseAsync({}, {}, [], { signal: controller.signal });
    controller.abort();
    assert.equal(await cancelled, null);
    mode.lastLargeBufferEditAt = performance.now();
    const superseded = mode.parseAsync({}, {}, []);
    revision++;
    assert.equal(await superseded, null);
    assert.equal(mode.document.capture.mock.callCount(), 0);
  });

  it("budgets large buffers immediately and leaves small buffers synchronous", () => {
    let length = 600000;
    const mode = Object.create(TreeSitterLanguageMode.prototype);
    Object.assign(mode, {
      useAsyncParsing: true,
      synchronousUpdates: true,
      buffer: { getLength: () => length },
    });
    assert.equal(mode.shouldBudgetSynchronousParse(), true);
    assert.equal(mode.shouldParseSynchronously(), true);
    mode.recordSynchronousUpdate(50);
    assert.equal(mode.shouldParseSynchronously(), false);
    length = 100;
    assert.equal(mode.shouldBudgetSynchronousParse(), false);
    assert.equal(mode.shouldParseSynchronously(), true);
    length = 600000;
    mode.useAsyncParsing = false;
    assert.equal(mode.shouldBudgetSynchronousParse(), false);
    assert.equal(mode.shouldParseSynchronously(), true);
  });

  it("defers repeated moderate syntax costs while preserving cheap synchronous updates", () => {
    let length = 600000;
    const mode = Object.create(TreeSitterLanguageMode.prototype);
    Object.assign(mode, {
      useAsyncParsing: true,
      synchronousUpdates: true,
      buffer: { getLength: () => length },
    });
    mode.recordSynchronousUpdate(1);
    assert.equal(mode.shouldParseSynchronously(), true);
    mode.recordSynchronousUpdate(6);
    assert.equal(mode.shouldParseSynchronously(), false);
    length = 100;
    assert.equal(mode.shouldParseSynchronously(), true);
    length = 600000;
    mode.useAsyncParsing = false;
    assert.equal(mode.shouldParseSynchronously(), true);
  });

  it(
    "publishes the latest edited revision and restores it through undo",
    { timeout: 30000 },
    async (t) => {
      await lumine.packages.activatePackage("language-javascript");
      const editor = await lumine.workspace.open();
      const original = "const value = 1;\n".repeat(34000);
      editor.setText(original);
      editor.setGrammar(lumine.grammars.grammarForScopeName("source.js"));
      editor.update({ undoGroupingInterval: 0, autoIndent: false });
      await editor.whenGrammarSettled();
      const mode = editor.getBuffer().getLanguageMode();
      mode.recordSynchronousUpdate(30);
      mode.recordSynchronousUpdate(30);
      assert.equal(mode.shouldParseSynchronously(), false);
      editor.setCursorBufferPosition([17000, 0]);
      const capture = t.mock.method(mode.document, "capture");
      editor.insertText(" ", { autoIndent: false });
      // The first edit after a pause still starts immediately.
      assert.notEqual(capture.mock.callCount(), 0);
      await editor.whenGrammarSettled();
      editor.undo();
      await editor.whenGrammarSettled();
      const acquire = t.mock.method(mode, "acquireParserForLanguage");
      const parse = t.mock.method(mode, "parseAsync");
      for (let i = 0; i < 10; i++) {
        editor.insertText(" ", { autoIndent: false });
        // Let cancellation and update continuations run, without waiting for
        // the quiet-period timer. No obsolete native parse should start.
        if (i > 0) {
          await Promise.resolve();
          await Promise.resolve();
        }
      }
      assert.equal(acquire.mock.callCount(), 0);
      // One initial job can already have been submitted by the transaction
      // boundary. Subsequent edits must share its wait instead of resubmitting.
      assert.ok(parse.mock.callCount() <= 1);
      assert.equal(mode.publicationPending, true);
      await editor.whenGrammarSettled();
      assert.notEqual(acquire.mock.callCount(), 0);
      assert.equal(mode.tree.revision, editor.getBuffer().getTextRevision());
      assert.equal(mode.tree.input, editor.getText());
      for (let i = 0; i < 10; i++) editor.undo();
      await editor.whenGrammarSettled();
      assert.equal(editor.getText(), original);
      assert.equal(mode.tree.input, original);
      editor.insertText(" ", { autoIndent: false });
      const settled = editor.whenGrammarSettled();
      editor.destroy();
      assert.equal(await settled, false);
    },
  );

  it(
    "keeps grouped Python newline indentation and cancels it after immediate undo",
    { timeout: 30000 },
    async () => {
      await lumine.packages.activatePackage("language-python");
      const editor = await lumine.workspace.open();
      const original =
        "value = 1\n".repeat(60000) + "def work():\n    value = 1\n    return value\n";
      editor.setText(original);
      editor.setGrammar(lumine.grammars.grammarForScopeName("source.python"));
      editor.update({ undoGroupingInterval: 10000, autoIndent: true });
      const settle = async () => {
        await editor.whenGrammarSettled();
        await editor.autoIndentAtTransactionEndPromise;
        await editor.whenGrammarSettled();
      };
      try {
        await settle();
        const mode = editor.getBuffer().getLanguageMode();
        mode.recordSynchronousUpdate(30);
        mode.recordSynchronousUpdate(30);
        editor.getBuffer().clearUndoStack();
        editor.setCursorBufferPosition([60001, 13]);
        for (let i = 0; i < 12; i++) editor.insertNewline({ groupUndo: true });
        await settle();
        assert.equal(editor.getLineCount(), original.split("\n").length + 12);
        assert.equal(editor.getCursorBufferPosition().column, 4);
        assert.equal(mode.tree.input, editor.getText());
        editor.undo();
        await settle();
        assert.equal(editor.getText(), original);
        for (let i = 0; i < 12; i++) editor.insertNewline({ groupUndo: true });
        editor.undo();
        await settle();
        assert.equal(editor.getText(), original);
      } finally {
        editor.destroy();
      }
    },
  );

  it(
    "keeps block indentation when text follows a deferred newline immediately",
    { timeout: 30000 },
    async () => {
      await lumine.packages.activatePackage("language-python");
      const editor = await lumine.workspace.open();
      const original = "value = 1\n".repeat(60000) + "def work():\n    if value:\n";
      editor.setText(original);
      editor.setGrammar(lumine.grammars.grammarForScopeName("source.python"));
      editor.update({ undoGroupingInterval: 10000, autoIndent: true });
      const settle = async () => {
        await editor.whenGrammarSettled();
        await editor.autoIndentAtTransactionEndPromise;
        await editor.whenGrammarSettled();
      };
      try {
        await settle();
        const mode = editor.getBuffer().getLanguageMode();
        mode.recordSynchronousUpdate(6);
        editor.getBuffer().clearUndoStack();
        editor.setCursorBufferPosition([60001, 13]);
        editor.insertNewline({ groupUndo: true });
        editor.insertText("return value", { groupUndo: true });
        await settle();
        assert.equal(editor.lineTextForBufferRow(60002), "        return value");
        assert.equal(mode.tree.input, editor.getText());
        editor.undo();
        await settle();
        assert.equal(editor.getText(), original);
      } finally {
        editor.destroy();
      }
    },
  );
});

it(
  "replays from one error-free root checkpoint and releases it when history is unavailable",
  { timeout: 30000 },
  async (t) => {
    await lumine.packages.activatePackage("language-javascript");
    const editor = await lumine.workspace.open();
    const original = "export function value() { return 1; }\n".repeat(18000);
    editor.setText(original);
    editor.setGrammar(lumine.grammars.grammarForScopeName("source.js"));
    editor.update({ autoIndent: false, undoGroupingInterval: 0 });
    await editor.whenGrammarSettled();
    const mode = editor.getBuffer().getLanguageMode(),
      layer = mode.rootLanguageLayer;
    const first = layer.errorFreeTree;
    try {
      assert.equal(first, mode.tree);
      assert.equal(first.rootNode.hasError, false);
      mode.recordSynchronousUpdate(30);
      mode.recordSynchronousUpdate(30);
      editor.setCursorBufferPosition([17000, 0]);
      editor.insertText("a");
      await editor.whenGrammarSettled();
      assert.equal(layer.backgroundHasErrors, true);
      assert.equal(layer.errorFreeTree, first);
      const displayedRevision = mode.tree.revision;
      const { Tree } = require("web-tree-sitter");
      const comparisons = t.mock.method(Tree.prototype, "getChangedRanges");
      const capture = t.mock.method(mode.document, "capture");
      for (let i = 0; i < 200; i++) editor.insertText(i % 12 === 11 ? " " : "a");
      await editor.whenGrammarSettled();
      assert.equal(
        globalThis.callArgs(capture).some((args) => args[0] === first),
        true,
      );
      assert.equal(mode.tree.incremental, true);
      assert.equal(mode.parseDetails.get(mode.tree).incremental, true);
      assert.notEqual(mode.parseDetails.get(mode.tree).changedRanges, undefined);
      assert.equal(mode.tree.changedRangesBaseRevision, displayedRevision);
      assert.equal(comparisons.mock.callCount(), 1);
      assert.equal(mode.tree.revision, editor.getBuffer().getTextRevision());
      assert.equal(mode.tree.input, editor.getText());
      const Parser = require("../../../../src/syntax/tree-sitter/parser");
      const reference = new Parser(mode.tree.language);
      try {
        expectSameTree(
          mode.tree,
          reference.parseSync(editor.getBuffer().getTextSnapshot()),
          "checkpoint replay of invalid input",
        );
      } finally {
        reference.close();
      }
      editor.getBuffer().delete([
        [17000, 0],
        [17000, 201],
      ]);
      await editor.whenGrammarSettled();
      assert.equal(mode.tree.rootNode.hasError, false);
      assert.equal(mode.tree.revision, editor.getBuffer().getTextRevision());
      assert.equal(mode.tree.input, original);
      expectSameTree(mode.tree, first, "repaired valid input");
      assert.equal(
        mode.parseDetails
          .get(mode.tree)
          .changedRanges.some(
            (range) => range.startPosition.row <= 17000 && range.endPosition.row >= 17000,
          ),
        true,
      );
      assert.equal(layer.errorFreeTree, mode.tree);
      assert.equal(first.input, original);
      editor.setCursorBufferPosition([17000, 0]);
      editor.insertText("a");
      await editor.whenGrammarSettled();
      mode.document.clearHistory();
      editor.insertText("a");
      await editor.whenGrammarSettled();
      assert.equal(layer.errorFreeTree, null);
      assert.equal(mode.tree.input, editor.getText());
    } finally {
      editor.destroy();
    }
    assert.equal(layer.errorFreeTree, null);
  },
);

it(
  "budgets the first large edit and resumes the same native job and parser lease",
  { timeout: 30000 },
  async (t) => {
    await lumine.packages.activatePackage("language-javascript");
    const editor = await lumine.workspace.open();
    editor.setText("export function value() { return 1; }\n".repeat(18000));
    editor.setGrammar(lumine.grammars.grammarForScopeName("source.js"));
    editor.update({ autoIndent: false });
    await editor.whenGrammarSettled();
    await new Promise(setImmediate);
    const mode = editor.getBuffer().getLanguageMode();
    const parser = mode.getOrCreateParserForLanguage(mode.rootLanguage);
    const nativeParse = parser.parser.parse.bind(parser.parser),
      inputs = [];
    let interrupted = false;
    t.mock.method(parser.parser, "parse", (input, old, options) => {
      inputs.push(input);
      return nativeParse(input, old, {
        ...options,
        progressCallback: (state) => {
          if (!interrupted) {
            interrupted = true;
            return true;
          }
          return options.progressCallback(state);
        },
      });
    });
    const acquire = t.mock.method(mode, "acquireParserForLanguage");
    const release = t.mock.method(mode, "releaseParserForLanguage");
    const capture = t.mock.method(mode.document, "capture");
    try {
      assert.notEqual(mode.deferLargeBufferUpdates, true);
      editor.setCursorBufferPosition([17000, 0]);
      editor.insertText("a", { autoIndent: false });
      assert.equal(mode.shouldParseSynchronously(), false);
      assert.equal(mode.publicationPending, true);
      assert.equal(release.mock.callCount(), 0);
      await editor.whenGrammarSettled();
      assert.equal(interrupted, true);
      assert.ok(inputs.length > 1);
      assert.equal(
        inputs.every((input) => input === inputs[0]),
        true,
      );
      assert.equal(capture.mock.callCount(), 1);
      assert.equal(acquire.mock.callCount(), 1);
      assert.equal(release.mock.callCount(), 1);
      assert.equal(mode.tree.input, editor.getText());
      assert.equal(mode.tree.revision, editor.getBuffer().getTextRevision());
    } finally {
      editor.destroy();
    }
  },
);

it("returns a queued first-edit lease after cancellation without starting another parse", async (t) => {
  const scheduler = require("../../../../src/syntax/tree-sitter/scheduler"),
    releases = [];
  const blockers = Array.from({ length: scheduler.concurrency }, () =>
    scheduler.run(() => new Promise((resolve) => releases.push(resolve))),
  );
  await new Promise(setImmediate);
  const parser = {
    pending: {},
    tryParseSync: t.mock.fn(() => null),
    parse: t.mock.fn(),
    reset() {
      this.pending = null;
    },
  };
  const mode = Object.assign(Object.create(TreeSitterLanguageMode.prototype), {
    useAsyncParsing: true,
    syncTimeoutMicros: 5000,
    buffer: { getLength: () => 600000 },
    document: { capture: () => ({ text: "text", revision: 1, previous: null, edits: [] }) },
    backgroundSnapshots: new WeakSet(),
    parseDetails: new WeakMap(),
    acquireParserForLanguage: () => parser,
    releaseParserForLanguage: t.mock.fn(),
  });
  try {
    const controller = new AbortController();
    const pending = mode.parse({}, null, null, { resumable: true, signal: controller.signal });
    controller.abort();
    assert.equal(await pending, null);
    assert.equal(parser.parse.mock.callCount(), 0);
    assert.equal(parser.pending, null);
    assert.equal(mode.releaseParserForLanguage.mock.callCount(), 1);
  } finally {
    releases.forEach((resolve) => resolve());
    await Promise.all(blockers);
  }
});

it(
  "budgets the first newline and preserves deferred indentation and undo",
  { timeout: 30000 },
  async () => {
    await lumine.packages.activatePackage("language-python");
    const editor = await lumine.workspace.open();
    const original = "value = 1\n".repeat(60000) + "def work():\n    return 1\n";
    editor.setText(original);
    editor.setGrammar(lumine.grammars.grammarForScopeName("source.python"));
    editor.update({ autoIndent: true, undoGroupingInterval: 10000 });
    await editor.whenGrammarSettled();
    const mode = editor.getBuffer().getLanguageMode();
    try {
      assert.notEqual(mode.deferLargeBufferUpdates, true);
      mode.syncTimeoutMicros = 0;
      mode.editTimeoutMicros = 0;
      editor.getBuffer().clearUndoStack();
      editor.setCursorBufferPosition([60000, 11]);
      editor.insertNewline({ groupUndo: true });
      assert.equal(mode.shouldParseSynchronously(), false);
      await editor.whenGrammarSettled();
      await editor.autoIndentAtTransactionEndPromise;
      await editor.whenGrammarSettled();
      assert.equal(editor.getCursorBufferPosition().column, 4);
      assert.equal(mode.tree.input, editor.getText());
      editor.undo();
      await editor.whenGrammarSettled();
      assert.equal(editor.getText(), original);
    } finally {
      editor.destroy();
    }
  },
);
