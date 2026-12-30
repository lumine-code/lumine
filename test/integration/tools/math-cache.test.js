"use strict";

const assert = require("node:assert/strict");
const { test } = require("node:test");
const { MathWorkerClient } = require("../../../src/tools/math/client");

// Observe the real transport. A correct-looking SVG alone would miss an
// implementation that still retypesets the whole document for every edit.
function batches(t) {
  const request = t.mock.method(MathWorkerClient.prototype, "request");
  return () =>
    request.mock.calls
      .map((call) => call.arguments)
      .filter(([type]) => type === "batch")
      .map(([, payload]) => payload.map(({ tex, display }) => ({ tex, display })));
}

function formula(tex, display = false) {
  return { tex, display };
}

function glyphs(run) {
  assert.doesNotMatch(run.svg, /data-mjx-error/);
  const codes = run.svg.match(/data-c="[^"]+"/g);
  assert.ok(codes);
  return codes;
}

test("portable equations reuse independent occurrences across edits, undo, redo and splits", async (t) => {
  const submitted = batches(t);
  const { renderBatch } = lumine.tools.math;
  const inline = formula("\\frac{a}{b}");
  const display = formula(inline.tex, true);
  const tag = formula("x\\tag{A.3}", true);
  const other = formula("x\\tag*{A.3}", true);
  const original = [inline, tag, { tex: inline.tex }, display, other, tag];
  const runs = await renderBatch(original);
  assert.deepEqual(submitted(), [[inline, tag, display, other]]);
  assert.deepEqual(
    runs.map(({ tex, display }) => ({ tex, display })),
    [inline, tag, inline, display, other, tag],
  );
  assert.deepEqual(runs[0], runs[2]);
  assert.deepEqual(runs[1], runs[5]);
  assert.notEqual(runs[1].svg, runs[4].svg);
  for (const run of runs) glyphs(run);

  const baseline = runs.map((run) => ({ ...run }));
  runs[0].svg = "not a formula";
  runs[1].tex = "changed";
  runs[1].display = false;
  assert.deepEqual(runs[2], baseline[0]);
  assert.deepEqual(runs[5], baseline[1]);

  const changed = formula("\\frac{a}{c}");
  const revised = original.with(2, changed);
  const edited = await renderBatch(revised);
  assert.notDeepEqual(glyphs(edited[2]), glyphs(baseline[2]));
  assert.deepEqual(edited.with(2, baseline[2]), baseline);
  assert.deepEqual(await renderBatch(original), baseline);
  assert.deepEqual(await renderBatch(revised), edited);
  assert.deepEqual(await renderBatch(original.toReversed()), baseline.toReversed());
  assert.deepEqual(await renderBatch(original.slice(2)), baseline.slice(2));
  assert.deepEqual(await renderBatch(original.slice(0, 2)), baseline.slice(0, 2));
  assert.deepEqual(submitted(), [[inline, tag, display, other], [changed]]);
});

test("definitions and later uses remain ordered and their exact suffix survives a prefix edit", async (t) => {
  const submitted = batches(t);
  const { renderBatch } = lumine.tools.math;
  const symbol = formula("\\gamma");
  const x = formula("x");
  const y = formula("y");
  const defineX = formula("\\def\\gamma{x}");
  const defineY = formula("\\def\\gamma{y}");
  const suffix = [defineX, symbol, symbol, defineY, symbol];
  const original = [symbol, x, y, ...suffix];
  const runs = await renderBatch(original);
  assert.deepEqual(submitted(), [original]);
  assert.notDeepEqual(glyphs(runs[0]), glyphs(runs[4]));
  assert.deepEqual(glyphs(runs[4]), glyphs(runs[1]));
  assert.deepEqual(glyphs(runs[5]), glyphs(runs[1]));
  assert.deepEqual(glyphs(runs[7]), glyphs(runs[2]));

  const z = formula("z");
  const edited = await renderBatch([z, ...suffix]);
  assert.deepEqual(edited.slice(1), runs.slice(3));
  assert.deepEqual(submitted(), [original, [z]]);
  edited[2].svg = "";
  assert.deepEqual((await renderBatch([symbol, ...suffix])).slice(1), runs.slice(3));

  const changed = suffix.with(0, defineY);
  const replaced = await renderBatch([symbol, ...changed]);
  assert.deepEqual(submitted(), [original, [z], changed]);
  assert.deepEqual(glyphs(replaced[2]), glyphs(runs[2]));
  assert.deepEqual(glyphs(replaced[3]), glyphs(runs[2]));
  assert.deepEqual(await renderBatch([symbol]), [runs[0]]);
});

test("portable cache entries never hide session effects or duplicate wrapped glyph IDs", async (t) => {
  const submitted = batches(t);
  const { render, createSession } = lumine.tools.math;
  const symbol = formula("\\gamma");
  const definition = formula("\\def\\gamma{z}");
  const ordinary = await render(symbol.tex);
  const persistent = createSession();
  const wrapped = createSession({ inlineBreaks: true });
  t.after(() => {
    persistent.dispose();
    wrapped.dispose();
  });

  assert.deepEqual(await persistent.render(symbol.tex), ordinary);
  const [, local] = await persistent.renderBatch([definition, symbol]);
  assert.notDeepEqual(glyphs(local), glyphs(ordinary));
  assert.deepEqual(await persistent.render(symbol.tex), local);
  assert.deepEqual(await render(symbol.tex), ordinary);
  const [first, second] = await wrapped.renderBatch([symbol, symbol]);
  const third = await wrapped.render(symbol.tex);
  const ids = new Set();
  for (const run of [first, second, third]) {
    assert.deepEqual(glyphs(run), glyphs(ordinary));
    const id = run.svg.match(/\bid="([^"]+)"/)?.[1];
    assert.ok(id);
    assert.ok(run.svg.includes('href="#' + id + '"'));
    ids.add(id);
  }
  assert.equal(ids.size, 3);
  assert.deepEqual(submitted(), [
    [symbol],
    [symbol],
    [definition, symbol],
    [symbol],
    [symbol, symbol],
    [symbol],
  ]);
});

test("the output limit counts each occurrence in a mix of warm and cold equations", async () => {
  const { renderBatch } = lumine.tools.math;
  const left = Array(2048).fill(formula("x^2 + 1"));
  const right = Array(2048).fill(formula("x^2 + 2"));
  assert.equal((await renderBatch(left)).length, left.length);
  await assert.rejects(renderBatch(left.concat(right)), { code: "ERR_MATH_OUTPUT_LIMIT" });
  assert.equal((await renderBatch(right)).length, right.length);
  // Both distinct formulas now fit in the cache. Expansion still counts.
  await assert.rejects(renderBatch(right.concat(left)), { code: "ERR_MATH_OUTPUT_LIMIT" });
});

test("the pending notification sees only surviving math and can retire a parse before submission", async (t) => {
  const submitted = batches(t);
  const md = lumine.tools.markdown;
  const renderer = md.createMathRenderer();
  const fragment = md.convertToDOM(
    md.render("Intro.\n\n$x$\n\n$$y$$\n\n$z$", {
      plugins: [renderer.markdownIt],
    }),
  );
  fragment.querySelectorAll("p")[1].remove();
  const controller = new AbortController();
  const signals = [];
  await assert.rejects(
    renderer.apply(fragment, {
      signal: controller.signal,
      onPending(first, count) {
        signals.push([first.textContent, count]);
        controller.abort();
      },
    }),
    { name: "AbortError" },
  );
  assert.deepEqual(signals, [["$$y$$", 2]]);
  assert.deepEqual(submitted(), []);
  assert.equal(fragment.querySelector("svg"), null);
});

test("deferred SVG is filtered, fully budgeted and only used for the requested wrappers", async () => {
  const md = lumine.tools.markdown;
  const parse = () => {
    const renderer = md.createMathRenderer();
    const fragment = md.convertToDOM(
      md.render("$a < b$ and $a < b$\n\n$$x\\tag{2}$$", {
        plugins: [renderer.markdownIt],
      }),
    );
    return { renderer, fragment };
  };
  const full = parse();
  await full.renderer.apply(full.fragment);
  const markup = Array.from(
    full.fragment.querySelectorAll(".lumine-math"),
    (node) => node.outerHTML,
  );
  assert.equal(markup.length, 3);
  const { renderer, fragment } = parse();
  const checked = [];
  const deferred = [];
  await renderer.apply(fragment, {
    checkHTML: (html) => checked.push(html),
    deferSVG(wrapper, svg) {
      assert.equal(wrapper.childNodes.length, 0);
      assert.match(svg, /^<svg/);
      assert.equal(checked.length, deferred.length + 1);
      deferred.push(svg);
      return deferred.length === 2;
    },
  });
  assert.deepEqual(checked, markup);
  const wrappers = fragment.querySelectorAll(".lumine-math");
  assert.equal(wrappers[0].outerHTML, markup[0]);
  assert.equal(wrappers[1].childNodes.length, 0);
  assert.equal(wrappers[2].outerHTML, markup[2]);
  wrappers[1].innerHTML = deferred[1];
  assert.equal(wrappers[1].outerHTML, markup[1]);
  const blocked = parse();
  let visits = 0;
  await assert.rejects(
    blocked.renderer.apply(blocked.fragment, {
      checkHTML() {
        throw new RangeError("document limit");
      },
      deferSVG() {
        visits++;
      },
    }),
    /document limit/,
  );
  assert.equal(visits, 0);
});
