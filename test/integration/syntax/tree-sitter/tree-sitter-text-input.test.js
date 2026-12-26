const { describe, beforeEach, afterEach, mock, it } = require("node:test");
const assert = require("node:assert/strict");
const TextBuffer = require("../../../../src/buffer/text-buffer");
const TreeSitterGrammar = require("../../../../src/syntax/tree-sitter/grammar");
const TreeSitterLanguageMode = require("../../../../src/syntax/tree-sitter/language-mode");
const TreeSitterDocument = require("../../../../src/syntax/tree-sitter/document");
const CSON = require("@lumine-code/season");
const grammarPath = require.resolve("language-javascript/grammars/javascript.json");

describe("Tree-sitter snapshot text input", () => {
  let buffer, grammar, readers;
  beforeEach(() => {
    buffer = new TextBuffer();
    grammar = null;
    readers = [];
  });
  afterEach(() => {
    for (const reader of readers) reader.close();
    buffer.destroy();
    grammar?.deactivate();
  });
  function document() {
    const reader = new TreeSitterDocument(buffer);
    readers.push(reader);
    return reader;
  }
  async function buildLanguageMode(source) {
    const config = CSON.readFileSync(grammarPath);
    grammar = new TreeSitterGrammar(lumine.grammars, grammarPath, {
      ...config,
      treeSitter: { ...config.treeSitter, injectionsQuery: [] },
    });
    buffer.setText(source);
    const mode = new TreeSitterLanguageMode({
      grammars: lumine.grammars,
      grammar,
      buffer,
      syncTimeoutMicros: 1000000,
    });
    buffer.setLanguageMode(mode);
    await mode.ready;
    return mode;
  }
  function modeWithParser(parser) {
    return Object.assign(Object.create(TreeSitterLanguageMode.prototype), {
      buffer,
      document: document(),
      backgroundSnapshots: new WeakSet(),
      parseDetails: new WeakMap(),
      syncTimeoutMicros: 0,
      acquireParserForLanguage: mock.fn(() => parser),
      releaseParserForLanguage: mock.fn(),
    });
  }

  it("retains exact UTF-16, CRLF and unpaired surrogates in immutable text snapshots", () => {
    const source = "a\r\n😀\r\nbc\n終\r\n\ud83d";
    buffer.setText(source);
    const reader = document();
    const before = reader.capture();
    buffer.append("\ude00", { normalizeLineEndings: false });
    assert.equal(before.text.toString(), source);
    assert.equal(reader.capture().text.toString(), source + "\ude00");
    assert.equal(reader.capture().text.slice(-2), "😀");
  });

  it("replays exact indices when CRLF is split between patch layers", () => {
    buffer.setText("first\nsecond\n");
    const reader = document();
    const previous = reader.capture();
    buffer.insert([0, 5], "\r", { normalizeLineEndings: false });
    buffer.insert([1, 6], "\r", { normalizeLineEndings: false });
    const snapshot = reader.capture(previous);
    assert.equal(snapshot.text.toString(), "first\r\nsecond\r\n");
    assert.deepEqual(
      snapshot.edits.map((edit) => [edit.startIndex, edit.oldEndIndex, edit.newText.toString()]),
      [
        [5, 6, "\r\n"],
        [13, 14, "\r\n"],
      ],
    );
  });

  it("shares one immutable input root per committed revision without flattening", async (t) => {
    const mode = await buildLanguageMode("const alpha = 1;\r\n");
    const getText = t.mock.method(buffer, "getText");
    const getSnapshot = t.mock.method(buffer, "getTextSnapshot");
    buffer.append("const beta = 2;\r\n");
    assert.equal(mode.tree.rootNode.hasError, false);
    assert.deepEqual(
      mode.tree.rootNode.descendantsOfType("identifier").map((node) => node.text),
      ["alpha", "beta"],
    );
    assert.equal(getText.mock.callCount(), 0);
    assert.equal(getSnapshot.mock.callCount(), 1);
    mode.parse(mode.rootLanguage, null, null);
    assert.equal(getText.mock.callCount(), 0);
    assert.equal(getSnapshot.mock.callCount(), 1);
  });

  it("captures exact pending UTF-16 edits without delivering or mutating the transaction event", () => {
    const source = "first\n😀second\n";
    buffer.setText(source);
    const reader = document();
    const previous = reader.capture();
    const events = [];
    buffer.onDidApplyChanges((batch) => events.push(batch));
    let first, latest;
    buffer.transact(() => {
      buffer.insert([0, 5], "\r", { normalizeLineEndings: false });
      first = reader.capture(previous);
      assert.equal(first.previous, previous);
      assert.equal(first.edits.length, 1);
      buffer.insert([1, 2], "\ud800", { normalizeLineEndings: false });
      latest = reader.capture(previous);
      assert.equal(latest.previous, previous);
      assert.equal(latest.edits.length, 2);
      assert.equal(first.edits.length, 1);
      assert.equal(first.text.toString(), "first\r\n😀second\n");
      assert.equal(events.length, 0);
    });
    assert.equal(events.length, 1);
    assert.equal(buffer.getPendingAppliedChanges(), null);
    const published = reader.capture(previous);
    assert.deepEqual(published.edits, latest.edits);
    let replay = previous.text;
    for (const edit of latest.edits)
      replay =
        replay.slice(0, edit.startIndex) + edit.newText.toString() + replay.slice(edit.oldEndIndex);
    assert.equal(replay, buffer.getText());
    assert.equal(Object.isFrozen(latest.edits), true);
  });

  it("keeps submitted background input stable after the buffer changes", async (t) => {
    const source = "const first = 1;";
    buffer.setText(source);
    let entered, finish, submitted;
    const started = new Promise((resolve) => {
      entered = resolve;
    });
    const parser = {
      parse(text) {
        submitted = text;
        entered();
        return new Promise((resolve) => {
          finish = () => resolve({ parsedText: text, input: text });
        });
      },
    };
    const mode = modeWithParser(parser);
    const getText = t.mock.method(buffer, "getText");
    const result = mode.parseAsync({}, null, null);
    await started;
    assert.equal(getText.mock.callCount(), 0);
    buffer.setText("const later = 2;");
    finish();
    const tree = await result;
    assert.equal(submitted.toString(), source);
    assert.equal(tree.input.toString(), source);
    assert.equal(tree.parsedText.toString(), source);
    assert.equal(mode.releaseParserForLanguage.mock.callCount(), 1);
  });

  it("does not acquire a parser when capturing the input fails", async (t) => {
    buffer.setText("const value = 1;");
    const mode = modeWithParser({ parse: () => null });
    t.mock.method(buffer, "getTextSnapshot", () => {
      throw new Error("Cannot freeze text");
    });
    await assert.rejects(mode.parseAsync({}, null, null), { message: /Cannot freeze text/ });
    assert.equal(mode.acquireParserForLanguage.mock.callCount(), 0);
    assert.equal(mode.releaseParserForLanguage.mock.callCount(), 0);
  });

  it("preserves large node text containing CRLF and supplementary characters", async (t) => {
    const prefix = "const value = `";
    const contents = `${"a".repeat(4095 - prefix.length)}\r\n${"b".repeat(4094)}😀${"c".repeat(40000)}`;
    const source = `${prefix}${contents}\`;`;
    const mode = await buildLanguageMode(source);
    const getText = t.mock.method(buffer, "getText", () => {
      throw new Error("Unexpected repeated snapshot copy");
    });
    const tree = mode.parse(mode.rootLanguage, null, null);
    assert.equal(tree.rootNode.hasError, false);
    assert.equal(tree.rootNode.descendantsOfType("template_string")[0].text, `\`${contents}\``);
    assert.equal(getText.mock.callCount(), 0);
  });

  it("keeps retained node text while a new snapshot adopts the edit", async (t) => {
    const mode = await buildLanguageMode("const value = `old text`;\r\n");
    const tree = mode.parse(mode.rootLanguage, null, null);
    const template = tree.rootNode.descendantsOfType("template_string")[0];
    const getText = t.mock.method(buffer, "getText");
    buffer.setTextInRange(
      [
        [0, 15],
        [0, 23],
      ],
      "new text",
    );
    assert.equal(template.text, "`old text`");
    assert.equal(tree.rootNode.hasChanges, false);
    assert.equal(mode.tree.rootNode.descendantsOfType("template_string")[0].text, "`new text`");
    assert.equal(getText.mock.callCount(), 0);
  });
});
