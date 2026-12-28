"use strict";

const assert = require("node:assert/strict");
const { test } = require("node:test");
const WorkerMode = require("../../../src/syntax/tree-sitter/worker-language-mode");
const Service = require("../../../src/syntax/worker/service");

for (const command of ["moveLineUp", "moveLineDown"]) {
  test(command + " keeps overlapping row groups intact through prepared indentation", async (t) => {
    await lumine.packages.activatePackage("language-javascript");
    const editor = await lumine.workspace.open();
    const service = new Service(lumine.grammars);
    t.after(async () => {
      editor.destroy();
      await service.dispose();
    });
    const original = "zero();\r\none();\r\ntwo();\r\nthree();\r\nfour();";
    editor.update({ autoIndent: true, softTabs: true, tabLength: 2 });
    editor.setText(original);
    const buffer = editor.getBuffer();
    buffer.setLanguageMode(
      new WorkerMode({
        buffer,
        grammar: lumine.grammars.grammarForScopeName("source.js"),
        service,
      }),
    );
    await editor.whenGrammarSettled();
    const ranges = [
      [
        [1, 0],
        [2, 0],
      ],
      [
        [2, 1],
        [3, 2],
      ],
      [
        [3, 3],
        [3, 4],
      ],
    ];
    editor.setSelectedBufferRanges(ranges);
    const selections = editor.getSelections();
    selections[1].setBufferRange(ranges[1], { reversed: true });
    const current = () => editor.getSelections().map((s) => [s.getText(), s.isReversed()]);
    const before = current();
    const up = command === "moveLineUp";
    const expected = up
      ? "one();\r\ntwo();\r\nthree();\r\nzero();\r\nfour();"
      : "zero();\r\nfour();\r\none();\r\ntwo();\r\nthree();\r\n";
    await editor[command]();
    assert.equal(editor.getText(), expected);
    assert.deepEqual(current(), before);
    for (const [i, selection] of editor.getSelections().entries())
      assert.equal(selection, selections[i]);
    editor.undo();
    assert.equal(editor.getText(), original);
    assert.deepEqual(current(), before);
    editor.redo();
    assert.equal(editor.getText(), expected);
    assert.deepEqual(current(), before);
  });
}
