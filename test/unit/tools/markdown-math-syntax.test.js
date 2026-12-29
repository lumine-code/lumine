"use strict";

const assert = require("node:assert/strict");
const { test } = require("node:test");
const MarkdownIt = require("markdown-it");
const { createMathSyntax } = require("../../../src/tools/markdown/math-syntax");

function render(source) {
  const calls = [];
  const syntax = createMathSyntax((tex, display, raw) => {
    calls.push({ tex, display, raw });
    return display ? "<div>math</div>" : "<span>math</span>";
  });
  const md = new MarkdownIt({ html: true }).use(syntax.markdownIt);
  return { html: md.render(source), calls };
}

test("inline delimiters protect TeX before Markdown processes escapes, emphasis and links", () => {
  const formulas = [
    ["$x_i *b* c_1$", "x_i *b* c_1"],
    ["$`\\sqrt{a_b} + \\$4`$", "\\sqrt{a_b} + \\$4"],
    ["\\(p < q & q > r\\)", "p < q & q > r"],
    ["$\\text{\\$10}$", "\\text{\\$10}"],
  ];
  const { calls, html } = render("*Before " + formulas.map(([raw]) => raw).join(" and ") + ".*");
  assert.deepEqual(
    calls,
    formulas.map(([raw, tex]) => ({ tex, display: false, raw })),
  );
  assert.equal(
    html,
    "<p><em>Before " + formulas.map(() => "<span>math</span>").join(" and ") + ".</em></p>\n",
  );
});

test("dollars in currency, escaped text, unclosed spans and mismatched displays stay literal", () => {
  const before = "Cost $5 or $10. Escaped \\$x\\$. Too loose $ a $; not $$inline$$ or $$x$.";
  const { calls, html } = render(before + "\nMissing $end\n\n$x$$y$");
  assert.deepEqual(
    calls.map(({ tex }) => tex),
    ["x", "y"],
  );
  assert.ok(html.includes(before.replaceAll("\\$", "$")));
});

test("only link labels consume math, preserving image labels, URLs and HTML attributes", () => {
  const { calls, html } = render(
    '[$x$](https://example.test/$a$) ![a $b$](image.png) <span title="$c$">text</span>',
  );
  assert.deepEqual(calls, [{ tex: "x", display: false, raw: "$x$" }]);
  assert.match(html, /href="https:\/\/example.test\/\$a\$"><span>math<\/span>/);
  assert.ok(html.includes('alt="a $b$"'));
  assert.ok(html.includes('title="$c$"'));
});

test("currency and paths do not consume later markup, while inequalities remain intact", () => {
  const source =
    "From $5 to $7. **$a$** and $10 <code>$raw$</code>. " +
    "./test/$x$ https://example.test/$a$/b $x<y>z$ and $`a<b>c`$";
  const { calls, html } = render(source);
  assert.deepEqual(
    calls.map(({ tex }) => tex),
    ["a", "x<y>z", "a<b>c"],
  );
  assert.ok(html.includes("<strong><span>math</span></strong>"));
  assert.ok(html.includes("<code>$raw$</code>"));
});

test("code spans, indented code, non-math fences and raw HTML code remain opaque", () => {
  const source =
    "`$x$` <code>$y$</code> <kbd>$z$</kbd>\n\n    $a$\n\n~~~tex\n$b$\n~~~\n\n<pre>$c$</pre>";
  assert.deepEqual(render(source), {
    html: new MarkdownIt({ html: true }).render(source),
    calls: [],
  });
});

test("amount guards preserve numeric sequences and a slash between adjacent formulas", () => {
  const { calls } = render("$1, 2, 3$ and $a$/$b$ with $1<x>2$");
  assert.deepEqual(
    calls.map(({ tex }) => tex),
    ["1, 2, 3", "a", "b", "1<x>2"],
  );
});

test("display blocks interrupt paragraphs and keep setext markers and TeX row breaks literal", () => {
  const tex = "\\begin{aligned}\na\n=\nb \\\\[3pt]\nc &= d\n\\end{aligned}";
  for (const [left, right] of [
    ["$$", "$$"],
    ["\\[", "\\]"],
  ]) {
    const raw = left + "\n" + tex + "\n" + right;
    const { html, calls } = render(("Before\n" + raw + "\nAfter").replaceAll("\n", "\r\n"));
    assert.deepEqual(calls, [{ tex, display: true, raw }]);
    assert.equal(html, "<p>Before</p>\n<div>math</div>\n<p>After</p>\n");
  }
});

test("display blocks stay inside their list and quote containers", () => {
  const { html, calls } = render("> $$\n> a = b\n> $$\n\n- $$c$$\n\n- $$\n  d\n  $$");
  assert.deepEqual(
    calls.map(({ tex }) => tex),
    ["a = b", "c", "d"],
  );
  assert.ok(calls.every(({ display }) => display));
  assert.match(html, /<blockquote>\n<div>math<\/div>/);
  assert.equal(html.match(/<li>\n<div>math<\/div>/g).length, 2);
});

test("only nonempty math fences request display math", () => {
  const { html, calls } = render("```math\nx + y\n```\n\n~~~math\n~~~\n\n~~~maths\nz\n~~~");
  assert.deepEqual(calls, [{ tex: "x + y", display: true, raw: "```math\nx + y\n```" }]);
  assert.ok(html.includes('class="language-math"'));
  assert.ok(html.includes('class="language-maths"'));
});

test("incomplete displays stop at paragraph and code boundaries", () => {
  const { calls } = render("$$\nunfinished\n\n~~~text\n$$\n~~~\n\n$$x$$");
  assert.deepEqual(calls, [{ tex: "x", display: true, raw: "$$x$$" }]);
});

test("long runs of unpaired delimiters preserve the following prose", () => {
  const { calls, html } = render("\\(".repeat(4096) + "\n" + "$".repeat(8192) + "\n\nAfter");
  assert.deepEqual(calls, []);
  assert.ok(html.endsWith("<p>After</p>\n"));
});
