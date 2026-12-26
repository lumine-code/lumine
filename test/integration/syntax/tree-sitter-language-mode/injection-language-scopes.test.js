const { it, beforeEach, afterEach } = require("node:test");
const assert = require("node:assert/strict");
const TextBuffer = require("../../../../src/buffer/text-buffer");
const {
  useGrammars,
  attachLanguageMode,
  SCRIPT_TAG_INJECTION_POINT,
  javascript,
  html,
} = require("../../../helpers/tree-sitter-language-mode");

const createGrammar = useGrammars();
let buffer;
beforeEach(() => {
  buffer = new TextBuffer();
});
afterEach(() => buffer.destroy());
async function scriptScopes(languageScope, text = "<script>\nhello();\n</script>\n<div>\n</div>") {
  const script = createGrammar(javascript);
  const htmlGrammar = createGrammar(html);
  htmlGrammar.addInjectionPoint({ ...SCRIPT_TAG_INJECTION_POINT, languageScope });
  lumine.grammars.addGrammar(script);
  lumine.grammars.addGrammar(htmlGrammar);
  buffer.setText(text);
  const mode = attachLanguageMode(buffer, htmlGrammar);
  await mode.ready;
  return (row) => mode.scopeDescriptorForPosition([row, 1]).getScopesArray();
}

for (const [title, languageScope, expected] of [
  ["omits the injected grammar's base scope when `languageScope` is `null`", null, null],
  [
    "uses a custom base scope on the injected layer when `languageScope` is a string",
    "source.js.embedded",
    "source.js.embedded",
  ],
  [
    "uses a custom base scope on the injected layer when `languageScope` is a function",
    (grammar) => grammar.scopeName + ".custom",
    "source.js.custom",
  ],
]) {
  it(title, async () => {
    const scopes = await scriptScopes(languageScope);
    assert.equal(scopes(1).includes("source.js"), false);
    if (expected) assert.ok(scopes(1).includes(expected));
  });
}

it("allows multiple base scopes on the injected layer when `languageScope` is a function", async () => {
  const scopes = await scriptScopes(
    (grammar, _buffer, range) => [grammar.scopeName, "meta.line" + range.start.row],
    "<script>\nhello();\n</script>\n<div>\n</div>\n<script>\ngoodbye();</script>",
  );
  for (const [row, start, other] of [
    [1, 0, 5],
    [6, 5, 0],
  ]) {
    const actual = scopes(row);
    assert.ok(actual.includes("source.js"));
    assert.ok(actual.includes("meta.line" + start));
    assert.ok(!actual.includes("meta.line" + other));
  }
});
