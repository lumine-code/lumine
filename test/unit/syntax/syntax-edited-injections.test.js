const { test } = require("node:test");
const assert = require("node:assert/strict");
const LanguageLayer = require("../../../src/syntax/tree-sitter/language-layer");
const openSyntaxDocument = require("../../helpers/syntax-worker-document");

const script = "<script>\nfunction run() {\n    \n</script>\n";
const cases = [
  { languages: ["html", "javascript"], block: script, dedent: "}" },
  {
    languages: ["gfm", "html", "javascript"],
    block: "```html\n" + script + "```\n",
    dedent: "}",
  },
  {
    languages: ["ipython", "python"],
    block: "# %%\nif active:\n    work()\n    \n# %%\nif ready: pass\n",
    dedent: "else",
    combined: true,
  },
];

for (const { languages, block, dedent, combined } of cases) {
  test(`edited ${languages[0]} rows only need a second scan for a combined correction`, async (t) => {
    const text = block.repeat(3);
    const files = languages.map((name) => `language-${name}/grammars/${name}.json`);
    const { host, data } = await openSyntaxDocument({ text, files });
    t.after(() => host.close());
    const index = text.indexOf("    \n", block.length) + 4;
    const row = text.slice(0, index).split("\n").length - 1;
    const scans = [];
    const query = LanguageLayer.prototype._queryStaticInjectionCandidates;
    t.mock.method(LanguageLayer.prototype, "_queryStaticInjectionCandidates", function (...args) {
      const result = query.apply(this, args);
      if (result && this.languageMode.indentationOnly && this.depth === 0)
        scans.push([args[2].row, args[3].row]);
      return result;
    });
    for (const inserted of [dedent, "s"]) {
      scans.length = 0;
      const reply = await host.dispatch("input-indent", {
        ...data,
        target: 2,
        changes: [{ startIndex: index, oldEndIndex: index, text: inserted }],
        ranges: [[row, row]],
        tabLength: 4,
        inline: true,
        options: { isPastedText: false, rowOptions: new Map([[row, { edited: true }]]) },
      });
      assert.deepEqual(reply.value.levels, [[row, inserted === dedent ? 0 : 1]]);
      const expected = [[row - 1, row + 1]];
      if (combined && inserted === dedent) expected.push([0, text.split("\n").length - 1]);
      assert.deepEqual(scans, expected);
      assert.equal(host.sessions.size, 1);
      assert.equal(host.sessions.get(1).buffer.getText(), text);
    }
  });
}
