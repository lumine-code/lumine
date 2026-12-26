const { describe, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");

describe("Independent edit batches with syntax layers", () => {
  const editors = [];

  afterEach(() => {
    for (const editor of editors.splice(0)) editor.destroy();
  });

  function forest(editor) {
    return editor.analyzeSyntax(
      path.join(__dirname, "../../../spec", "fixtures/syntax-worker-analysis.js"),
      "coordinateForest",
    );
  }

  for (const replacement of ["longer", "longer\r\n"])
    for (const fixture of [
      { package: "language-javascript", scope: "source.js", line: 'const foo = "😀終"; foo;\r\n' },
      {
        package: "language-python",
        scope: "source.python",
        // Keep the assignment valid across a newline. During error recovery
        // Python can parse print(...) as a call or a print_statement depending
        // on where the parser suspended, even on two fresh parses.
        line: '(foo) = "😀終"\r\nprint(foo)\r\n',
      },
      {
        package: "language-python",
        scope: "source.python",
        // A multiline replacement exposes the invalid token after the comment.
        // This exercises recovery without the ambiguous print production.
        line: '(foo) = "😀終"\r\nvisit(foo) # foo?\r\n',
        recovery: true,
      },
      {
        package: "language-html",
        scope: "text.html.basic",
        line: '<script>const foo = "😀終"; foo;</script><p>foo</p>\r\n',
      },
    ]) {
      it(`matches a fresh parse, including all node coordinates, for ${fixture.scope}${fixture.recovery ? " with a trailing comment" : ""} replacing with ${JSON.stringify(replacement)}`, async (t) => {
        await lumine.packages.activatePackage(fixture.package);
        if (fixture.package === "language-html")
          await lumine.packages.activatePackage("language-javascript");
        const source = fixture.line.repeat(80);
        const actual = await lumine.workspace.open();
        editors.push(actual);
        const expected = await lumine.workspace.open();
        editors.push(expected);
        for (const editor of [actual, expected]) {
          editor.setText(source);
          assert.equal(lumine.grammars.assignLanguageMode(editor.getBuffer(), fixture.scope), true);
          await editor.whenGrammarSettled();
        }
        const originalForest = await forest(expected);
        if (fixture.package === "language-html") assert.ok(originalForest.length > 1);
        const buffer = actual.getBuffer();
        buffer.clearUndoStack();
        const changes = [...source.matchAll(/foo/g)].map((match) => ({
          range: [
            buffer.positionForCharacterIndex(match.index),
            buffer.positionForCharacterIndex(match.index + 3),
          ],
          text: replacement,
        }));
        const mode = buffer.getLanguageMode();
        const notify = mode.bufferDidChangeBatch.bind(mode);
        const batches = t.mock.method(mode, "bufferDidChangeBatch", (change, count, edits) => {
          const guarded = Object.create(change);
          for (const name of ["oldText", "newText"])
            Object.defineProperty(guarded, name, {
              get() {
                throw new Error("Parser invalidation must use explicit coordinates");
              },
            });
          return notify(guarded, count, edits);
        });
        const applied = [];
        const subscription = buffer.onDidApplyChanges((batch) => applied.push(batch));
        buffer.setTextInIndependentRanges(changes);
        assert.equal(batches.mock.callCount(), 1);
        assert.equal(applied[0].changes.length, changes.length);
        expected.setText(source.replace(/foo/g, replacement));
        expected.getBuffer().setLanguageMode(null);
        assert.equal(lumine.grammars.assignLanguageMode(expected.getBuffer(), fixture.scope), true);
        await actual.whenGrammarSettled();
        await expected.whenGrammarSettled();
        const changedForest = await forest(expected);
        assert.equal(actual.getText(), expected.getText());
        if (fixture.recovery)
          assert.equal(changedForest.flat(Infinity).includes("ERROR"), replacement.includes("\n"));
        assert.deepEqual(await forest(actual), changedForest);
        actual.undo();
        await actual.whenGrammarSettled();
        assert.equal(actual.getText(), source);
        assert.deepEqual(await forest(actual), originalForest);
        actual.redo();
        await actual.whenGrammarSettled();
        assert.deepEqual(await forest(actual), changedForest);
        subscription.dispose();
      });
    }
});
