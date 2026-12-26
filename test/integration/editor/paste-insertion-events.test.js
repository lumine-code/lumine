const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const TextEditor = require("../../../src/editor/text-editor");

describe("Paste insertion notifications", () => {
  let editor, mode, release, rejectPaste, gate, events;
  beforeEach(() => {
    editor = new TextEditor({ autoIndent: true });
    editor.setText("\n\n");
    editor.setSelectedBufferRanges([
      [
        [0, 0],
        [0, 0],
      ],
      [
        [1, 0],
        [1, 0],
      ],
    ]);
    mode = editor.getBuffer().getLanguageMode();
    mode.atTransactionEnd = () => Promise.resolve();
    gate = new Promise((resolve, reject) => {
      release = resolve;
      rejectPaste = reject;
    });
    mode.suggestedIndentForBufferRows = () => gate;
    events = [];
    editor.onDidInsertText((event) =>
      events.push({
        text: event.text,
        range: event.range.serialize(),
        observed: editor.getTextInBufferRange(event.range),
      }),
    );
  });
  afterEach(() => {
    release(new Map());
    editor.destroy();
  });
  const paste = () =>
    editor.pasteText({
      autoIndent: true,
      clipboard: { readWithMetadata: () => ({ text: "foo();\nbar();" }) },
    });

  for (const action of ["settle", "edit", "grammar", "failure"]) {
    it(`notifies every insertion before correction and preserves it after ${action}`, async (t) => {
      const pending = paste();
      assert.equal(events.length, 2);
      assert.equal(
        events.every((event) => event.text === event.observed && event.text === "foo();\nbar();"),
        true,
      );
      if (action === "edit") editor.getBuffer().append("// later");
      if (action === "grammar") editor.getBuffer().setLanguageMode(null);
      if (action === "failure") {
        t.mock.method(console, "error", () => {});
        // Let the correction enter the provider before rejecting its response.
        await Promise.resolve();
        const error = new Error("Indent query failed");
        rejectPaste(error);
        await assert.rejects(pending, (thrown) => thrown === error);
      } else {
        release(
          new Map([
            [0, 1],
            [1, 1],
            [3, 1],
            [4, 1],
          ]),
        );
        await pending;
      }
      assert.equal(events.length, 2);
    });
  }

  it("delivers later insertions when an earlier insertion observer edits the buffer", async () => {
    let inserted = false;
    editor.onDidInsertText(() => {
      if (!inserted) {
        inserted = true;
        editor.getBuffer().append("// observer");
      }
    });
    const pending = paste();
    release(new Map());
    await pending;
    assert.equal(events.length, 2);
    assert.equal(editor.getText().endsWith("// observer"), true);
  });
});

describe("Whitespace-only paste with the whitespace package", () => {
  it("does not recreate whitespace removed by its insertion observer", async (t) => {
    await lumine.packages.activatePackage("language-javascript");
    await lumine.packages.activatePackage("whitespace");
    lumine.config.set("whitespace.removeTrailingWhitespace", true);
    lumine.config.set("whitespace.ignoreWhitespaceOnlyLines", false);
    const editor = await lumine.workspace.open();
    try {
      editor.setText("function work() {\n    \n}\n");
      editor.update({ tabLength: 4, softTabs: true });
      lumine.grammars.assignLanguageMode(editor.getBuffer(), "source.js");
      await editor.whenGrammarSettled();
      editor.setCursorBufferPosition([1, 4]);
      const mode = editor.getBuffer().getLanguageMode();
      const plan = t.mock.method(mode, "suggestedIndentForPastedRanges");
      const events = [];
      editor.onDidInsertText((event) => events.push(event.text));
      await editor.pasteText({
        autoIndent: true,
        clipboard: { readWithMetadata: () => ({ text: "\n" }) },
      });
      await editor.whenGrammarSettled();
      assert.equal(editor.getText(), "function work() {\n\n\n}\n");
      assert.equal(plan.mock.callCount(), 0);
      assert.deepEqual(events, ["\n"]);
    } finally {
      editor.destroy();
    }
  });
});
