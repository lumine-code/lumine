const { describe, it, beforeEach, afterEach } = require("node:test");
const assert = require("node:assert/strict");

describe("Tree-sitter language predicates after equal-width edits", () => {
  let execution;
  const editors = [];
  beforeEach(async () => {
    execution = lumine.grammars.syntaxExecution;
    for (const name of [
      "language-javascript",
      "language-typescript",
      "language-python",
      "language-html",
      "language-gfm",
    ])
      await lumine.packages.activatePackage(name);
  });
  afterEach(() => {
    for (const editor of editors.splice(0)) editor.destroy();
    lumine.grammars.syntaxWorkerService?.dispose();
    lumine.grammars.syntaxWorkerService = null;
    lumine.grammars.syntaxExecution = execution;
  });

  const js = "const result = Array.from(values);";
  const py = "result = Ellipsis";
  const cases = [
    ["source.js", js, "Array", "Other", "support.object.builtin.js"],
    ["source.ts", js, "Array", "Other", "support.object.builtin.ts"],
    ["source.python", py, "Ellipsis", "Existing", "constant.language.ellipsis.python"],
    [
      "text.html.basic",
      "<script>\r\n" + js + "\r\n</script>",
      "Array",
      "Other",
      "support.object.builtin.js",
    ],
    [
      "source.gfm",
      "```python\n" + py + "\n```\n",
      "Ellipsis",
      "Existing",
      "constant.language.ellipsis.python",
    ],
  ];
  for (const owner of ["inline", "worker"]) {
    it(`refreshes direct and embedded scopes through edits, undo and redo in ${owner}`, async () => {
      lumine.grammars.syntaxExecution = owner;
      for (const [scope, text, before, after, builtin] of cases) {
        const editor = lumine.workspace.buildTextEditor();
        editors.push(editor);
        editor.setText(text);
        const buffer = editor.getBuffer();
        assert.ok(lumine.grammars.assignLanguageMode(buffer, scope));
        const start = buffer.positionForCharacterIndex(text.indexOf(before));
        const end = start.translate([0, before.length]);
        async function scopes(expected) {
          await editor.whenGrammarSettled();
          assert.equal(!!buffer.getLanguageMode().asynchronousSyntax, owner === "worker");
          const descriptors = await editor.getScopeDescriptorsForBufferPositions([
            start,
            start.translate([0, 2]),
          ]);
          return descriptors.map((descriptor) => {
            const names = descriptor.getScopesArray();
            assert.equal(names.includes(builtin), expected, `${scope}: ${names.join(" ")}`);
            return names;
          });
        }
        const initial = await scopes(true);
        buffer.setTextInRange([start, end], after);
        const changed = await scopes(false);
        assert.ok(buffer.undo());
        assert.deepEqual(await scopes(true), initial);
        assert.ok(buffer.redo());
        assert.deepEqual(await scopes(false), changed);
      }
    });
  }
});
