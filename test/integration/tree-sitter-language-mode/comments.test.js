const { describe, it, beforeEach, afterEach } = require("node:test");
const assert = require("node:assert/strict");
const { constant } = require("@lumine-code/underscore-plus");
const TextBuffer = require("../../../src/buffer/text-buffer");
const { Point } = require("../../../src/buffer/text-buffer");
const {
  useGrammars,
  attachLanguageMode,
  HTML_TEMPLATE_LITERAL_INJECTION_POINT,
  SCRIPT_TAG_INJECTION_POINT,
  javascript,
  html,
} = require("../../helpers/tree-sitter-language-mode");

const createGrammar = useGrammars();
let buffer;
beforeEach(() => {
  buffer = new TextBuffer();
});
afterEach(() => buffer.destroy());
describe(".commentStringsForPosition(position)", () => {
  beforeEach(() => {
    lumine.config.unset("editor.commentDelimiters", { scopeSelector: ".source.js" });
    lumine.config.unset("editor.commentStart", { scopeSelector: ".source.js" });
    lumine.config.unset("editor.commentEnd", { scopeSelector: ".source.js" });
    lumine.config.unset("editor.commentDelimiters", { scopeSelector: ".text.html.basic" });
    lumine.config.unset("editor.commentStart", { scopeSelector: ".text.html.basic" });
    lumine.config.unset("editor.commentEnd", { scopeSelector: ".text.html.basic" });
  });

  it("returns the correct comment strings for nested languages", async () => {
    const jsGrammar = createGrammar(javascript);

    jsGrammar.addInjectionPoint(HTML_TEMPLATE_LITERAL_INJECTION_POINT);

    const htmlGrammar = createGrammar(html);

    htmlGrammar.addInjectionPoint(SCRIPT_TAG_INJECTION_POINT);

    lumine.grammars.addGrammar(jsGrammar);
    lumine.grammars.addGrammar(htmlGrammar);

    lumine.config.set(
      "editor.commentDelimiters",
      {
        line: "//",
        block: ["/*", "*/"],
      },
      { scopeSelector: ".source.js" },
    );

    lumine.config.set("editor.commentStart", "//", { scopeSelector: ".source.js" });

    lumine.config.set(
      "editor.commentDelimiters",
      {
        block: ["<!--", "-->"],
      },
      { scopeSelector: ".text.html.basic" },
    );

    lumine.config.set("editor.commentStart", "<!--", { scopeSelector: ".text.html.basic" });

    lumine.config.set("editor.commentEnd", "-->", { scopeSelector: ".text.html.basic" });

    const languageMode = attachLanguageMode(buffer, htmlGrammar);
    await languageMode.ready;

    buffer.setText(
      `
<div>hi</div>
<script>
  const node = document.getElementById('some-id');
  node.innerHTML = html \`
    <span>bye</span>
  \`
</script>
      `.trim(),
    );

    const htmlCommentStrings = {
      commentStartString: "<!--",
      commentEndString: "-->",
      commentDelimiters: {
        line: undefined,
        block: ["<!--", "-->"],
      },
    };
    const jsCommentStrings = {
      commentStartString: "//",
      commentEndString: undefined,
      commentDelimiters: {
        line: "//",
        block: ["/*", "*/"],
      },
    };

    // Needs a short delay to allow injection grammars to be loaded.
    await languageMode.nextTransaction;

    assert.deepEqual(languageMode.commentStringsForPosition(new Point(0, 0)), htmlCommentStrings);
    assert.deepEqual(languageMode.commentStringsForPosition(new Point(1, 0)), htmlCommentStrings);
    assert.deepEqual(languageMode.commentStringsForPosition(new Point(2, 0)), jsCommentStrings);
    assert.deepEqual(languageMode.commentStringsForPosition(new Point(3, 0)), jsCommentStrings);
    assert.deepEqual(languageMode.commentStringsForPosition(new Point(4, 0)), htmlCommentStrings);
    assert.deepEqual(languageMode.commentStringsForPosition(new Point(5, 0)), {
      // This is the curveball. Original position is inside the HTML, so
      // that's what the delimiters will be. But `commentStartString` will be
      // `// ` because it looks up the scope of the first non-whitespace
      // content on the row.
      commentStartString: "//",
      commentEndString: undefined,
      commentDelimiters: {
        line: undefined,
        block: ["<!--", "-->"],
      },
    });
    assert.deepEqual(languageMode.commentStringsForPosition(new Point(6, 0)), htmlCommentStrings);
  });

  it("uses grammar comment settings when config data is missing", async () => {
    const jsGrammar = createGrammar(javascript);

    jsGrammar.addInjectionPoint(HTML_TEMPLATE_LITERAL_INJECTION_POINT);

    const htmlGrammar = createGrammar(html);

    htmlGrammar.addInjectionPoint(SCRIPT_TAG_INJECTION_POINT);

    lumine.grammars.addGrammar(jsGrammar);
    lumine.grammars.addGrammar(htmlGrammar);

    const languageMode = attachLanguageMode(buffer, htmlGrammar);
    await languageMode.ready;

    buffer.setText(
      `
<div>hi</div>
<script>
  const node = document.getElementById('some-id');
  node.innerHTML = html \`
    <span>bye</span>
  \`
</script>
      `.trim(),
    );

    const htmlCommentStrings = {
      commentStartString: "<!--",
      commentEndString: "-->",
      commentDelimiters: {
        line: undefined,
        block: ["<!--", "-->"],
      },
    };
    const jsCommentStrings = {
      commentStartString: "//",
      commentEndString: undefined,
      commentDelimiters: {
        line: "//",
        block: ["/*", "*/"],
      },
    };

    // Needs a short delay to allow injection grammars to be loaded.
    await languageMode.nextTransaction;

    assert.deepEqual(languageMode.commentStringsForPosition(new Point(0, 0)), htmlCommentStrings);
    assert.deepEqual(languageMode.commentStringsForPosition(new Point(1, 0)), htmlCommentStrings);
    assert.deepEqual(languageMode.commentStringsForPosition(new Point(2, 0)), jsCommentStrings);
    assert.deepEqual(languageMode.commentStringsForPosition(new Point(3, 0)), jsCommentStrings);
    assert.deepEqual(languageMode.commentStringsForPosition(new Point(4, 0)), htmlCommentStrings);
    assert.deepEqual(languageMode.commentStringsForPosition(new Point(5, 0)), {
      // This is the curveball. Original position is inside the HTML, so
      // that's what the delimiters will be. But `commentStartString` will be
      // `// ` because it looks up the scope of the first non-whitespace
      // content on the row.
      commentStartString: "//",
      commentEndString: undefined,
      commentDelimiters: {
        line: undefined,
        block: ["<!--", "-->"],
      },
    });
    assert.deepEqual(languageMode.commentStringsForPosition(new Point(6, 0)), htmlCommentStrings);
  });

  it("constructs the right comment settings when grammar data is missing", async (t) => {
    const jsGrammar = createGrammar(javascript);

    jsGrammar.addInjectionPoint(HTML_TEMPLATE_LITERAL_INJECTION_POINT);

    const htmlGrammar = createGrammar(html);

    t.mock.method(
      jsGrammar,
      "getCommentDelimiters",
      constant({
        line: undefined,
        block: undefined,
      }),
    );
    t.mock.method(
      htmlGrammar,
      "getCommentDelimiters",
      constant({
        line: undefined,
        block: undefined,
      }),
    );

    lumine.config.set(
      "editor.commentDelimiters",
      {
        line: "//",
        block: ["/*", "*/"],
      },
      { scopeSelector: ".source.js" },
    );

    lumine.config.set(
      "editor.commentDelimiters",
      {
        block: ["<!--", "-->"],
      },
      { scopeSelector: ".text.html.basic" },
    );

    htmlGrammar.addInjectionPoint(SCRIPT_TAG_INJECTION_POINT);

    lumine.grammars.addGrammar(jsGrammar);
    lumine.grammars.addGrammar(htmlGrammar);

    const languageMode = attachLanguageMode(buffer, htmlGrammar);
    await languageMode.ready;

    buffer.setText(
      `
<div>hi</div>
<script>
  const node = document.getElementById('some-id');
  node.innerHTML = html \`
    <span>bye</span>
  \`
</script>
      `.trim(),
    );

    const htmlCommentStrings = {
      commentStartString: "<!--",
      commentEndString: "-->",
      commentDelimiters: {
        line: undefined,
        block: ["<!--", "-->"],
      },
    };
    const jsCommentStrings = {
      commentStartString: "//",
      commentEndString: undefined,
      commentDelimiters: {
        line: "//",
        block: ["/*", "*/"],
      },
    };

    // Needs a short delay to allow injection grammars to be loaded.
    await languageMode.nextTransaction;

    assert.deepEqual(languageMode.commentStringsForPosition(new Point(0, 0)), htmlCommentStrings);
    assert.deepEqual(languageMode.commentStringsForPosition(new Point(1, 0)), htmlCommentStrings);
    assert.deepEqual(languageMode.commentStringsForPosition(new Point(2, 0)), jsCommentStrings);
    assert.deepEqual(languageMode.commentStringsForPosition(new Point(3, 0)), jsCommentStrings);
    assert.deepEqual(languageMode.commentStringsForPosition(new Point(4, 0)), htmlCommentStrings);
    assert.deepEqual(languageMode.commentStringsForPosition(new Point(5, 0)), {
      // This is the curveball. Original position is inside the HTML, so
      // that's what the delimiters will be. But `commentStartString` will be
      // `// ` because it looks up the scope of the first non-whitespace
      // content on the row.
      commentStartString: "//",
      commentEndString: undefined,
      commentDelimiters: {
        line: undefined,
        block: ["<!--", "-->"],
      },
    });
    assert.deepEqual(languageMode.commentStringsForPosition(new Point(6, 0)), htmlCommentStrings);
  });
});
