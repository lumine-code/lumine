const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const TextBuffer = require("../../src/text-buffer");
const TextEditor = require("../../src/text-editor");
const TreeSitterDocument = require("../../src/tree-sitter-document");
const fs = require("fs");
const temp = require("@lumine-code/fs-temp");

describe("Tree-sitter revisioned text snapshots", () => {
  let editor, fixturePath, readers;

  beforeEach(async () => {
    readers = [];
    await lumine.packages.activatePackage("language-javascript");
  });

  afterEach(() => {
    for (const reader of readers) reader.close();
    editor?.destroy();
    if (fixturePath) fs.unlinkSync(fixturePath);
    fixturePath = null;
  });

  function readerFor(buffer) {
    const reader = new TreeSitterDocument(buffer);
    readers.push(reader);
    return reader;
  }

  async function buildMode(text) {
    const buffer = new TextBuffer({ text });
    editor = new TextEditor({ buffer });
    assert.equal(lumine.grammars.assignLanguageMode(buffer, "source.js"), true);
    assert.equal(await editor.whenGrammarSettled(), true);
    return { buffer, mode: buffer.getLanguageMode() };
  }

  it("reads neighboring node text without consulting the live buffer", async (t) => {
    const { buffer, mode } = await buildMode(
      Array.from({ length: 200 }, (_, row) => `const value_${row} = ${row};`).join("\r\n"),
    );
    const identifiers = mode.tree.rootNode.descendantsOfType("identifier");
    const ranges = t.mock.method(buffer, "getTextInRange");
    const text = t.mock.method(buffer, "getText");
    assert.deepEqual(
      identifiers.map((node) => node.text),
      Array.from({ length: 200 }, (_, row) => `value_${row}`),
    );
    assert.equal(ranges.mock.callCount(), 0);
    assert.equal(text.mock.callCount(), 0);
  });

  it("preserves long UTF-16 and CRLF input through replacement and undo", async () => {
    const source = Array.from(
      { length: 1800 },
      (_, row) => `const value_${row} = "🐲 ${row}";`,
    ).join("\r\n");
    const { buffer, mode } = await buildMode(source);
    const previous = mode.tree;
    buffer.insert([1, 0], "// \ud800\r\n", { normalizeLineEndings: false });
    await mode.atGrammarSettlement();
    assert.equal(mode.tree.input, buffer.getText());
    assert.equal(mode.tree.rootNode.text, buffer.getText());
    assert.equal(previous.input, source);
    buffer.undo();
    await mode.atGrammarSettlement();
    assert.equal(mode.tree.input, source);
    assert.equal(mode.tree.rootNode.text, source);
  });

  it("publishes edits, undo and redo without changing retained node text", async () => {
    const { buffer, mode } = await buildMode("const alpha = 1;\r\nconst beta = 2;");
    const node = mode.tree.rootNode.descendantsOfType("identifier")[0];
    const current = () => mode.tree.rootNode.descendantsOfType("identifier")[0].text;
    buffer.setTextInRange(
      [
        [0, 6],
        [0, 11],
      ],
      "bravo",
    );
    assert.equal(current(), "bravo");
    assert.equal(node.text, "alpha");
    buffer.undo();
    assert.equal(current(), "alpha");
    buffer.redo();
    assert.equal(current(), "bravo");
    assert.equal(node.text, "alpha");
  });

  it("releases the document cache on destruction while retained snapshots stay valid", async () => {
    const { mode } = await buildMode("const value = 1;");
    const tree = mode.tree;
    assert.equal(mode.document.textSnapshot.text.toString(), tree.input);
    editor.destroy();
    assert.equal(mode.document.closed, true);
    assert.equal(mode.document.textSnapshot, null);
    assert.equal(tree.rootNode.text, "const value = 1;");
  });

  it("exposes changed input to marker and buffer observers before reparsing", async () => {
    const source = "const alpha = 1;";
    const changed = `// changed\n${source}`;
    const { buffer, mode } = await buildMode(source);
    const externalReader = readerFor(buffer);
    assert.equal(externalReader.capture().text.toString(), source);
    const reads = [];
    const marker = buffer.markRange([
      [0, 6],
      [0, 11],
    ]);
    marker.onDidChange(() => reads.push(externalReader.capture().text.toString()));
    buffer.onDidChange(() => reads.push(externalReader.capture().text.toString()));

    buffer.insert([0, 0], "// changed\n");

    assert.deepEqual(reads, [changed, changed]);
    assert.equal(await editor.whenGrammarSettled(), true);
    assert.equal(mode.tree.rootNode.text, changed);
  });

  it("invalidates independent snapshots for sync and async reloads", async () => {
    const source = "const alpha = 1;";
    const { buffer } = await buildMode(source);
    const fixture = temp.openSync("tree-sitter-input-cache");
    fixturePath = fixture.path;
    fs.closeSync(fixture.fd);
    fs.writeFileSync(fixturePath, source);
    buffer.setPath(fixturePath);
    buffer.loadSync({ discardChanges: true });
    await buffer.getFileWatchStartPromise();
    const externalReader = readerFor(buffer);
    assert.equal(externalReader.capture().text.toString(), source);

    const syncSource = "const bravo = 2;";
    fs.writeFileSync(fixturePath, syncSource);
    buffer.loadSync({ discardChanges: true });
    assert.equal(externalReader.capture().text.toString(), syncSource);

    const asyncSource = "const gamma = 3;";
    fs.writeFileSync(fixturePath, asyncSource);
    const reload = buffer.reload();
    assert.equal(externalReader.capture().text.toString(), syncSource);
    await reload;
    assert.equal(buffer.getText(), asyncSource);
    assert.equal(externalReader.capture().text.toString(), asyncSource);
    assert.equal(await editor.whenGrammarSettled(), true);
  });

  it("reads committed text when a synchronous reload observer throws", async () => {
    const source = "const alpha = 1;";
    const changed = "const bravo = 2;";
    const { buffer } = await buildMode(source);
    const fixture = temp.openSync("tree-sitter-input-cache-throw");
    fixturePath = fixture.path;
    fs.closeSync(fixture.fd);
    fs.writeFileSync(fixturePath, changed);
    buffer.setPath(fixturePath);
    const externalReader = readerFor(buffer);
    assert.equal(externalReader.capture().text.toString(), source);
    assert.equal(buffer.getText(), source);
    const subscription = buffer.onWillReload(() => {
      throw new Error("Reload observer failed");
    });

    try {
      assert.throws(() => buffer.loadSync({ discardChanges: true }), {
        message: "Reload observer failed",
      });
    } finally {
      subscription.dispose();
    }

    assert.equal(buffer.getTextInRange(buffer.getRange()), changed);
    assert.equal(externalReader.capture().text.toString(), changed);
    assert.equal(buffer.getText(), changed);
  });

  for (const ending of ["\r", "\n"]) {
    it(`uses exact edit indices when reloading ${JSON.stringify(ending)} as CRLF`, async () => {
      const source = `const first = 1;${ending}const second = 2;`;
      const changed = "const first = 1;\r\nconst second = 2;";
      const { buffer, mode } = await buildMode(source);
      const fixture = temp.openSync("tree-sitter-input-crlf");
      fixturePath = fixture.path;
      fs.closeSync(fixture.fd);
      fs.writeFileSync(fixturePath, source);
      buffer.setPath(fixturePath);
      buffer.loadSync({ discardChanges: true });
      await buffer.getFileWatchStartPromise();
      fs.writeFileSync(fixturePath, changed);
      await buffer.reload();
      assert.equal(await editor.whenGrammarSettled(), true);
      const second = () =>
        mode.tree.rootNode.descendantsOfType("identifier").find((node) => node.text === "second");
      assert.equal(mode.tree.rootNode.endIndex, changed.length);
      assert.equal(second().startIndex, changed.indexOf("second"));
      assert.equal(second().startPosition.row, 1);
      buffer.undo();
      assert.equal(await editor.whenGrammarSettled(), true);
      assert.equal(mode.tree.rootNode.endIndex, source.length);
      assert.equal(second().startIndex, source.indexOf("second"));
      buffer.redo();
      assert.equal(await editor.whenGrammarSettled(), true);
      assert.equal(mode.tree.rootNode.endIndex, changed.length);
      assert.equal(second().startIndex, changed.indexOf("second"));
    });
  }
});
