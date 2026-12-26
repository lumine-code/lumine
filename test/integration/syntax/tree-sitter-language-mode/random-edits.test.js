const { describe, it, beforeEach } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const TextBuffer = require("../../../../src/buffer/text-buffer");
const TextEditor = require("../../../../src/editor/text-editor");
const TreeSitterLanguageMode = require("../../../../src/syntax/tree-sitter/language-mode");
const createRandom = require("../../../../spec/helpers/seeded-random");
const { getRandomBufferRange, buildRandomLines } = require("../../../../spec/helpers/random");
const { openEditor, javascript } = require("../../../helpers/tree-sitter-language-mode");

let editor, buffer;
beforeEach(async () => {
  editor = await openEditor();
  buffer = editor.getBuffer();
});
describe("highlighting after random changes", () => {
  it("matches the highlighting of a freshly-opened editor", { timeout: 60000 }, async () => {
    const text = fs.readFileSync(
      path.resolve(__dirname, "../../../../spec/fixtures/sample.js"),
      "utf8",
    );
    lumine.grammars.loadGrammarSync(javascript.path);
    lumine.grammars.assignLanguageMode(buffer, "source.js");

    const initialSeed = createRandom.seed() >>> 0;
    for (let i = 0; i < 10; i++) {
      const seed = initialSeed + i;
      const replay = `LUMINE_TEST_SEED=${initialSeed}, trial ${i + 1}`;
      const random = createRandom(seed);

      // Parse the initial content and render all of the screen lines.
      buffer.setText(text);
      buffer.clearUndoStack();
      const languageModeA = buffer.getLanguageMode();
      assert.equal(languageModeA instanceof TreeSitterLanguageMode, true, replay);
      await languageModeA.ready;
      editor.displayLayer.getScreenLines();

      // Make several random edits.
      for (let j = 0, editCount = 1 + random(4); j < editCount; j++) {
        const editRoll = random(10);
        const range = getRandomBufferRange(random, buffer);

        if (editRoll < 2) {
          const linesToInsert = buildRandomLines(random, range.getExtent().row + 1);
          buffer.setTextInRange(range, linesToInsert);
        } else if (editRoll < 5) {
          buffer.delete(range);
        } else {
          const linesToInsert = buildRandomLines(random, 3);
          buffer.insert(range.start, linesToInsert);
        }

        await buffer.getLanguageMode().nextTransaction;
        editor.displayLayer.getScreenLines();
      }

      // Revert the edits, because Tree-sitter's error recovery is somewhat path-dependent,
      // and we want a state where the tree parse result is guaranteed.
      while (buffer.undo()) {
        /* revert every edit */
      }

      // Each undo queues another parse. Wait for them to settle, or the
      // incremental highlighting below is read while it is still catching up
      // and reports scopes that simply have not been applied yet.
      await languageModeA.atTransactionEnd();

      // Create a fresh buffer and editor with the same text.
      assert.equal(buffer.getText(), text, replay);
      const buffer2 = new TextBuffer(text);
      const editor2 = new TextEditor({ buffer: buffer2 });
      try {
        lumine.grammars.assignLanguageMode(buffer2, "source.js");

        // Verify that the two buffers have the same syntax highlighting.
        const languageModeB = buffer2.getLanguageMode();
        assert.equal(languageModeB instanceof TreeSitterLanguageMode, true, replay);
        await languageModeB.ready;
        await languageModeB.atTransactionEnd();
        assert.deepEqual(
          languageModeA.tree.rootNode.toString(),
          languageModeB.tree.rootNode.toString(),
          replay,
        );

        await Promise.all([
          languageModeA.atGrammarSettlement(),
          languageModeB.atGrammarSettlement(),
        ]);

        assert.equal(editor.getScreenLineCount(), editor2.getScreenLineCount(), replay);
        for (let j = 0, n = editor.getScreenLineCount(); j < n; j++) {
          const tokens1 = editor.tokensForScreenRow(j);
          const tokens2 = editor2.tokensForScreenRow(j);
          assert.deepEqual(tokens1, tokens2, `${replay}, screen line: ${j}`);
        }
      } finally {
        editor2.destroy();
      }
    }
  });
});
