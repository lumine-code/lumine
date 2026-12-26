const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const TextBuffer = require("../../../../src/buffer/text-buffer");
const TreeSitterGrammar = require("../../../../src/syntax/tree-sitter/grammar");
const TreeSitterLanguageMode = require("../../../../src/syntax/tree-sitter/language-mode");
const CSON = require("@lumine-code/season");
const WebTreeSitter = require("web-tree-sitter");
const scheduler = require("../../../../src/syntax/tree-sitter/scheduler");
const grammarPath = require.resolve("language-javascript/grammars/javascript.json");

describe("WASM Tree-sitter document snapshots", () => {
  let buffer, grammar, mode;
  beforeEach(() => {
    const config = CSON.readFileSync(grammarPath);
    grammar = new TreeSitterGrammar(lumine.grammars, grammarPath, {
      ...config,
      treeSitter: { ...config.treeSitter, injectionsQuery: [] },
    });
    buffer = new TextBuffer();
  });
  afterEach(() => {
    buffer.destroy();
    grammar.deactivate();
  });
  function begin(text) {
    buffer.setText(text);
    mode = new TreeSitterLanguageMode({ buffer, grammar, grammars: lumine.grammars });
    buffer.setLanguageMode(mode);
    return mode;
  }
  async function start(text) {
    begin(text);
    await mode.ready;
    await mode.atGrammarSettlement();
    return mode.tree;
  }

  it("clips tag-matching probes before an empty line without mutating the position", async () => {
    await start("const value = 1;\n\n");
    const position = Object.freeze({ row: 1, column: -1 });
    assert.doesNotThrow(() => mode.getSyntaxNodeAtPosition(position));
    assert.equal(
      mode.getSyntaxNodeAtPosition(position)?.id,
      mode.getSyntaxNodeAtPosition({ row: 1, column: 0 })?.id,
    );
    assert.equal(position.column, -1);
  });

  it("loads the WASM backend and preserves old nodes and cursors", async () => {
    const tree = await start('const café = "🦉";\r\n');
    assert.equal(tree instanceof WebTreeSitter.Tree, true);
    const node = tree.rootNode,
      cursor = node.walk(),
      revision = tree.revision;
    buffer.insert([0, 0], "// header\r\n");
    assert.notEqual(mode.tree, tree);
    await mode.atGrammarSettlement();
    assert.equal(mode.tree.revision, buffer.getTextRevision());
    assert.equal(mode.tree.input, buffer.getText());
    assert.equal(mode.tree.rootNode.hasError, false);
    assert.equal(node.text, 'const café = "🦉";\r\n');
    assert.equal(cursor.nodeText, node.text);
    assert.equal(tree.revision, revision);
  });

  it("consumes sequential edits, undo, redo and rollback revisions", async () => {
    await start("let one = 1;\r\nlet two = 2;\r\n");
    buffer.transact(() => {
      buffer.insert([0, 0], "// \ud800\n");
      buffer.setTextInRange(
        [
          [1, 4],
          [1, 7],
        ],
        "longName",
      );
    });
    await mode.atGrammarSettlement();
    const updated = buffer.getText();
    assert.equal(mode.tree.input, updated);
    buffer.undo();
    await mode.atGrammarSettlement();
    assert.equal(mode.tree.input, buffer.getText());
    buffer.redo();
    await mode.atGrammarSettlement();
    assert.equal(mode.tree.input, updated);
    const checkpoint = buffer.createCheckpoint();
    buffer.append("trailing;");
    buffer.revertToCheckpoint(checkpoint);
    await mode.atGrammarSettlement();
    assert.equal(mode.tree.input, updated);
    assert.equal(mode.tree.revision, buffer.getTextRevision());
  });

  it("keeps readiness pending when an early edit starts the initial update", async () => {
    await grammar.getLanguage();
    await grammar.getQuery("highlightsQuery");
    begin("before;");
    buffer.setText("const after = 1;");
    await mode.ready;
    assert.notEqual(mode.tree, null);
    assert.equal(mode.tree.input, buffer.getText());
    assert.equal(mode.tree.revision, buffer.getTextRevision());
    assert.equal(mode.rootLanguageLayer.updating, false);
    assert.equal(mode.synchronousUpdates, true);
  });

  it("discards an initial asynchronous result delayed across another revision", async (t) => {
    begin("before;");
    const original = mode.parseAsync.bind(mode);
    let release, started;
    const entered = new Promise((resolve) => {
      started = resolve;
    });
    let delay = true;
    t.mock.method(mode, "parseAsync", async (...args) => {
      const tree = await original(...args);
      if (delay) {
        delay = false;
        started();
        await new Promise((resolve) => {
          release = resolve;
        });
      }
      return tree;
    });
    const published = [];
    mode.onDidChangeHighlighting(() => {
      if (mode.tree) published.push([mode.tree.revision, mode.tree.input]);
    });
    await entered;
    buffer.setText("after;");
    release();
    await mode.atGrammarSettlement();
    assert.equal(mode.tree.input, "after;");
    assert.ok(published.length > 0);
    assert.equal(
      published.every(
        ([revision, text]) => revision === buffer.getTextRevision() && text === "after;",
      ),
      true,
    );
  });

  it("closing the buffer settles pending WASM work without publication", async (t) => {
    begin("const value = 1;\n".repeat(20000));
    const changed = t.mock.fn();
    mode.onDidChangeHighlighting(changed);
    const parse = mode.parseAsync.bind(mode);
    let started;
    const entered = new Promise((resolve) => {
      started = resolve;
    });
    t.mock.method(mode, "parseAsync", (language, previous, ranges, options) =>
      parse(language, previous, ranges, {
        ...options,
        onStart() {
          options.onStart?.();
          started();
        },
      }),
    );
    await entered;
    buffer.destroy();
    await mode.ready;
    assert.equal(changed.mock.callCount(), 0);
  });

  it("keeps queued parser ranges paired with their original input revision", async () => {
    await start("// header\nconst original = 1;\n");
    const previous = mode.tree;
    let release;
    const gate = new Promise((resolve) => {
      release = resolve;
    });
    const blockers = Array.from({ length: scheduler.concurrency }, () => scheduler.run(() => gate));
    const ranges = [
      {
        startIndex: 10,
        endIndex: previous.input.length,
        startPosition: { row: 1, column: 0 },
        endPosition: { row: 2, column: 0 },
      },
    ];
    const pending = mode.parseAsync(grammar.getLanguageSync(), previous, ranges);
    buffer.setText("short;");
    release();
    try {
      const snapshot = await pending;
      assert.equal(snapshot.input, previous.input);
      assert.equal(snapshot.revision, previous.revision);
      assert.equal(snapshot.rootNode.text, "const original = 1;\n");
      assert.equal(mode.tree.input, "short;");
    } finally {
      release();
      await Promise.all(blockers);
    }
  });
});
