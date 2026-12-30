"use strict";

const assert = require("node:assert/strict");
const { test } = require("node:test");
const { isIndependent } = require("../../../src/tools/math/independent");
const { createMathJaxRuntime } = require("../../../src/tools/math/runtime");

test("portable symbols and literal tags match independent conversions in either order", async () => {
  const renderer = createMathJaxRuntime("static");
  const items = [
    { tex: "\\gamma_{\\mathrm{F}} \\cdot \\psi \\ge \\frac{a}{b}", display: false },
    { tex: "\\left\\{\\lvert x\\rvert\\,\\right\\}\\tag{A.3}", display: true },
    { tex: "\\mathbb{R}\\ \\text{or }\\sqrt{y}\\tag*{A.3}", display: true },
    { tex: "\\operatorname{rank}(x)\\le\\sum_i n_i", display: true },
  ];
  const expected = [];
  for (const item of items) {
    assert.ok(isIndependent(item.tex), item.tex);
    const [run] = await renderer.renderBatch([item]);
    assert.doesNotMatch(run.svg, /data-mjx-error/);
    expected.push(run);
  }
  assert.deepEqual(await renderer.renderBatch(items.concat(items.toReversed())), [
    ...expected,
    ...expected.toReversed(),
  ]);
});

test("unknown commands, definitions and indirect state changes require ordered conversion", () => {
  for (const tex of [
    "\\newcommand{\\foo}{1}",
    "\\renewcommand{\\gamma}{2}",
    "\\newenvironment{foo}{}{}",
    "\\let\\a=\\gamma",
    "\\newcolumntype{z}{r}",
    "\\DeclareMathOperator{\\foo}{foo}",
    "\\DeclarePairedDelimiter{\\abs}{|}{|}",
    "\\MakeAboxedCommand\\Bboxed\\boxed",
    "\\definecolor{hot}{rgb}{1,0,0}",
    "\\unicode[monospace]{65}",
    "\\mathtoolsset{centercolon=true}",
    "\\newtagform{local}{[}{]}",
    "\\usetagform{local}",
    "a\\tag{1}\\label{key}",
    "\\eqref{key}",
    "\\ref{key}",
    "\\begin{equation}x\\end{equation}",
    "\\tag*{\\text{nested}}",
    "\\tag{A}\\tag{B}",
    "\\text{\\def\\gamma{z}}",
    "\\frac{1}{\\unknown}",
    "\\gammaAlias",
    "\\U{5C}def\\gamma{z}",
    "^^5cdef\\gamma{z}",
    "x% comment\n\\gamma",
    "x\\\\def",
    "x\\",
  ]) {
    assert.equal(isIndependent(tex), false, tex);
  }
});

test("a raw backslash expansion can redefine an otherwise independent symbol", async () => {
  const renderer = createMathJaxRuntime("raw");
  const definition = { tex: "\\U{5C}def\\gamma{z}", display: false };
  const symbol = { tex: "\\gamma", display: false };
  const [before, , after, reference] = await renderer.renderBatch([
    symbol,
    definition,
    symbol,
    { tex: "z", display: false },
  ]);
  assert.equal(isIndependent(definition.tex), false);
  assert.equal(isIndependent(symbol.tex), true);
  const glyphs = (run) => run.svg.match(/data-c="[^"]+"/g);
  assert.notDeepEqual(glyphs(before), glyphs(after));
  assert.deepEqual(glyphs(after), glyphs(reference));
});
