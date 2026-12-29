"use strict";

const assert = require("node:assert/strict");
const { test } = require("node:test");
const { createMathJaxRuntime } = require("../../../src/tools/math/runtime");
const {
  MAX_EXPRESSIONS,
  MAX_TEX_UNITS,
  MAX_INPUT_UNITS,
} = require("../../../src/tools/math/limits");

function formula(tex, display = false) {
  return { tex, display };
}

function glyphs(run) {
  assert.equal(run.kind, "math");
  assert.doesNotMatch(run.svg, /data-mjx-error/);
  const codes = run.svg.match(/data-c="[^"]+"/g);
  assert.ok(codes);
  return codes;
}

test("portable batches render raw TeX to standalone paths in order, loading glyphs on demand", async () => {
  const renderer = createMathJaxRuntime("portable");
  await renderer.warm();
  const [inline, display, error, last] = await renderer.renderBatch([
    formula("x^2 + 1"),
    formula("\\mathbb{R} \\coloneqq \\mathfrak{g}", true),
    formula("\\frac{1}"),
    formula("\\ce{H2O}"),
  ]);
  assert.equal(inline.display, false);
  assert.equal(display.display, true);
  assert.match(error.svg, /data-mjx-error/);
  assert.ok(glyphs(display).includes('data-c="211D"'));
  for (const { svg } of [inline, display, last]) {
    assert.match(svg, /<path /);
    assert.doesNotMatch(svg, /<use|<defs|<mjx-break|data-mjx-error/);
    assert.equal(svg.match(/<svg/g).length, 1);
  }
});

test("TeX input cannot enable HTML extensions or request arbitrary modules", async () => {
  const renderer = createMathJaxRuntime("extensions");
  const [, link] = await renderer.renderBatch([
    formula("\\require{html}"),
    formula("\\href{https://example.invalid}{x}"),
  ]);
  assert.doesNotMatch(link.svg, /<a\b| href=/);
  const { mathjax } = require("@mathjax/src/mjs/mathjax.js");
  await assert.rejects(
    mathjax.asyncLoad("@mathjax/src/mjs/input/tex/html/HtmlConfiguration.js"),
    /Unsupported dynamic MathJax module/,
  );
});

test("macro definitions follow batch order and disappear on the next revision", async () => {
  const renderer = createMathJaxRuntime("preview");
  const use = formula("\\testmacro");
  const [before] = await renderer.renderBatch([use]);
  const [, next, expected] = await renderer.renderBatch([
    formula("\\newcommand{\\testmacro}{A+1}"),
    use,
    formula("A+1"),
  ]);
  assert.deepEqual(glyphs(next), glyphs(expected));
  assert.notDeepEqual(glyphs(before), glyphs(next));
  const [after] = await renderer.renderBatch([use]);
  assert.deepEqual(glyphs(after), glyphs(before));
});

test("sessions retain independent macros across batch and mixed-text requests until disposal", async () => {
  const renderer = createMathJaxRuntime("sessions");
  const first = { sessionId: 1 };
  const second = { sessionId: 2 };
  const uses = (options) => renderer.renderLatexRuns("$\\sessionmacro$", options);
  await renderer.renderLatexRuns("$\\newcommand{\\sessionmacro}{x+37}$", first);
  await renderer.renderBatch([formula("\\newcommand{\\sessionmacro}{y+19}")], second);
  await renderer.warm();
  const [x, y, unknown] = await renderer.renderBatch([
    formula("x+37"),
    formula("y+19"),
    formula("\\sessionmacro"),
  ]);
  assert.deepEqual(glyphs((await uses(first))[0]), glyphs(x));
  assert.deepEqual(glyphs((await uses(second))[0]), glyphs(y));
  renderer.disposeSession(1);
  assert.deepEqual(glyphs((await uses(first))[0]), glyphs(unknown));
  assert.deepEqual(glyphs((await uses(second))[0]), glyphs(y));
});

test("mathtools tag formats stay local without registering a class on every revision", async (t) => {
  const renderer = createMathJaxRuntime("formats");
  await renderer.warm();
  const { TagsFactory } = require("@mathjax/src/mjs/input/tex/Tags.js");
  const add = t.mock.method(TagsFactory, "add");
  const def = formula("\\newtagform{local}{[}{]}", true);
  const use = formula("\\usetagform{local}x\\tag{a}", true);
  const [, defined] = await renderer.renderBatch([def, use]);
  assert.ok(glyphs(defined).includes('data-c="5B"'));
  const [missing] = await renderer.renderBatch([use]);
  assert.match(missing.svg, /data-mjx-error="Undefined tag form/);
  assert.equal(
    add.mock.calls.some(({ arguments: [name] }) => name.startsWith("MathtoolsTags-")),
    false,
  );
});

test("explicit Unicode fonts stay local to their session and ordinary Unicode commands still work", async () => {
  const renderer = createMathJaxRuntime("unicode");
  const options = { sessionId: 1 };
  const use = formula("\\unicode{65}");
  await renderer.renderBatch([formula("\\unicode[.7,.3][monospace]{x41}")], options);
  const [normal, raw, char, error] = await renderer.renderBatch([
    use,
    formula("\\U{2B}"),
    formula('\\char"41'),
    formula("\\unicode{0x110000}"),
  ]);
  assert.deepEqual(glyphs(normal), ['data-c="41"']);
  assert.deepEqual(glyphs(raw), ['data-c="2B"']);
  assert.deepEqual(glyphs(char), ['data-c="1D434"']);
  assert.match(error.svg, /data-mjx-error/);
  const [custom] = await renderer.renderBatch([use], options);
  assert.match(custom.svg, /font-family: monospace/);
});

test("mixed LaTeX keeps text and escapes, joining only neighboring rows", async () => {
  const renderer = createMathJaxRuntime("mixed");
  const [start, rows, middle, inline, end] = await renderer.renderLatexRuns(
    "Cost \\$3. $a$ \\\\[5pt] $b$, \\(x^2\\).",
  );
  assert.deepEqual(start, { kind: "text", text: "Cost $3. " });
  assert.equal(rows.display, true);
  assert.match(rows.svg, /data-lineleading="5pt"/);
  assert.deepEqual(middle, { kind: "text", text: ", " });
  assert.equal(inline.display, false);
  assert.deepEqual(end, { kind: "text", text: "." });
});

test("wrapped inline SVG fragments use unique local path ids across calls, sessions and workers", async () => {
  const renderer = createMathJaxRuntime("original");
  const first = { sessionId: 1, inlineBreaks: true };
  const source = "$x^2 + 1$";
  const ids = new Set();
  for (const [worker, options] of [
    [renderer, first],
    [renderer, first],
    [renderer, { ...first, sessionId: 2 }],
    [createMathJaxRuntime("replacement"), first],
  ]) {
    const [{ svg }] = await worker.renderLatexRuns(source, options);
    assert.match(svg, /<mjx-break/);
    const local = new Set();
    for (const [, id] of svg.matchAll(/\bid="([^"]+)"/g)) {
      assert.equal(ids.has(id), false);
      ids.add(id);
      local.add(id);
    }
    const references = [...svg.matchAll(/href="#([^"]+)"/g)];
    assert.ok(references.length);
    for (const [, href] of references) assert.ok(local.has(href));
  }
});

test("large batches yield to queued cancellations and later requests can proceed", async () => {
  const renderer = createMathJaxRuntime("cancel");
  const controller = new AbortController();
  const signal = controller.signal;
  const timer = setTimeout(() => controller.abort(), 0);
  try {
    await assert.rejects(
      renderer.renderBatch(Array(MAX_EXPRESSIONS).fill(formula("x^2")), { signal }),
      {
        name: "AbortError",
      },
    );
  } finally {
    clearTimeout(timer);
  }
  await assert.rejects(renderer.renderLatexRuns("$a$", { signal }), { name: "AbortError" });
  glyphs((await renderer.renderBatch([formula("x^2")]))[0]);
});

test("over-budget mixed LaTeX rejects before changing macros and respects joined row lengths", async () => {
  const renderer = createMathJaxRuntime("mixed-limits");
  const session = { sessionId: 1 };
  const source = "$\\limitmacro$";
  const before = await renderer.renderLatexRuns(source, session);
  const row = "$" + "x".repeat(MAX_TEX_UNITS / 2) + "$";
  for (const oversized of [
    "$x$ ".repeat(MAX_EXPRESSIONS + 1),
    "x".repeat(MAX_INPUT_UNITS + 1),
    "$" + "x".repeat(MAX_TEX_UNITS + 1) + "$",
    row + " \\\\ " + row,
  ]) {
    await assert.rejects(
      renderer.renderLatexRuns("$\\newcommand{\\limitmacro}{1}$ " + oversized, session),
      {
        code: "ERR_MATH_INPUT_LIMIT",
      },
    );
  }
  assert.deepEqual(await renderer.renderLatexRuns(source, session), before);
});

test("excessive input and expanded SVG stop before worker delivery", async () => {
  const renderer = createMathJaxRuntime("limits");
  await assert.rejects(renderer.renderBatch([formula("x".repeat(MAX_TEX_UNITS + 1))]), {
    code: "ERR_MATH_INPUT_LIMIT",
  });
  // Complex glyph outlines exhaust the size budget first. Short horizontal
  // paths stay under 8 Mi but exceed 100,000 opening and closing tags.
  const large = formula("\\text{" + "M".repeat(2600) + "}");
  await assert.rejects(renderer.renderBatch(Array(10).fill(large)), {
    code: "ERR_MATH_OUTPUT_LIMIT",
  });
  const many = formula("\\text{" + "-".repeat(1000) + "}");
  await assert.rejects(renderer.renderBatch(Array(50).fill(many)), {
    code: "ERR_MATH_OUTPUT_LIMIT",
  });
  assert.deepEqual(await renderer.renderLatexRuns("plain"), [{ kind: "text", text: "plain" }]);
});
