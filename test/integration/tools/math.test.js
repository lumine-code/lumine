"use strict";

const assert = require("node:assert/strict");
const { test } = require("node:test");

function glyphs(run) {
  assert.equal(run.kind, "math");
  assert.doesNotMatch(run.svg, /data-mjx-error/);
  const codes = run.svg.match(/data-c="[^"]+"/g);
  assert.ok(codes);
  return codes;
}

test("math exposes raw TeX, batches and mixed LaTeX with independent definitions", async () => {
  const { render, renderBatch, renderLatexRuns, warm } = lumine.tools.math;
  const [plain] = await Promise.all([render("x^2 + 1"), warm()]);
  assert.equal(plain.display, false);
  assert.match(plain.svg, /<svg/);
  assert.doesNotMatch(plain.svg, /<use|mjx-break/);
  const define = "\\newcommand{\\lumineunit}{x^2 + 1}";
  const use = "\\lumineunit";
  const expressions = [{ tex: define }, { tex: use }, { tex: "\\mathbb{R}", display: true }];
  const task = renderBatch(expressions);
  expressions[1].tex = "changed";
  const [, local, display] = await task;
  assert.deepEqual(glyphs(local), glyphs(plain));
  assert.equal(display.display, true);
  assert.ok(glyphs(display).includes('data-c="211D"'));
  const [text, later] = await renderLatexRuns("Result $\\lumineunit$");
  assert.deepEqual(text, { kind: "text", text: "Result " });
  assert.notDeepEqual(glyphs(later), glyphs(plain));
  const error = await render("\\frac{a}");
  assert.match(error.svg, /data-mjx-error/);
});

test("prose edits can reuse a portable batch without sharing mutable results or macro state", async (t) => {
  const { MathWorkerClient } = require("../../../src/tools/math/client");
  const request = t.mock.method(MathWorkerClient.prototype, "request");
  const { renderBatch } = lumine.tools.math;
  const source = [{ tex: "\\newcommand{\\symboltest}{a}" }, { tex: "\\symboltest" }];
  const result = await renderBatch(source);
  const before = glyphs(result[1]);
  result[1].svg = "";
  const again = await renderBatch(source);
  assert.deepEqual(glyphs(again[1]), before);
  assert.equal(request.mock.callCount(), 1);
  source[0].tex = "\\newcommand{\\symboltest}{b}";
  const changed = await renderBatch(source);
  assert.notDeepEqual(glyphs(changed[1]), before);
  assert.equal(request.mock.callCount(), 2);
  source[1].display = true;
  assert.equal((await renderBatch(source))[1].display, true);
  assert.equal(request.mock.callCount(), 3);
});

test("run elements belong to their host document and never interpret literal text or modified SVG as HTML", async () => {
  const { renderLatexRuns, createElement } = lumine.tools.math;
  const [literal, formula] = await renderLatexRuns("<img> $x^2$");
  const owner = document.implementation.createHTMLDocument();
  const text = createElement(literal, { document: owner });
  assert.equal(text.ownerDocument, owner);
  assert.equal(text.textContent, "<img> ");
  assert.equal(text.querySelector("img"), null);
  const el = createElement(formula, { document: owner });
  assert.equal(el.dataset.tex, "x^2");
  assert.equal(el.querySelector("svg").ownerDocument, owner);
  formula.svg = '<svg onload="bad"></svg><img src="bad">';
  const modified = createElement(formula);
  assert.equal(modified.querySelector("[onload],img"), null);
});

test("copying a partial prose selection keeps the original equations and skips hidden nodes", async (t) => {
  const host = document.createElement("div");
  const md = lumine.tools.markdown;
  host.innerHTML = await md.renderAsync("Before $x$ and $y$ after", { math: true });
  const p = host.firstElementChild;
  document.body.append(host);
  const selection = document.getSelection();
  t.after(() => {
    selection.removeAllRanges();
    host.remove();
  });
  const hidden = document.createElement("span");
  hidden.hidden = true;
  hidden.textContent = "hidden";
  p.insertBefore(hidden, p.lastChild);
  selection.setBaseAndExtent(p.lastChild, 3, p.firstChild, 2);
  assert.equal(md.getSelectionText(selection), "fore $x$ and $y$ af");
  selection.selectAllChildren(p.querySelector(".lumine-math"));
  assert.equal(md.getSelectionText(selection), "$x$");
  selection.setBaseAndExtent(p.firstChild, 0, p.firstChild, 3);
  assert.equal(md.getSelectionText(selection), "Bef");
});

test("disposing a session keeps other documents and pending work alive", async () => {
  const math = lumine.tools.math;
  const a = math.createSession({ inlineBreaks: true });
  const b = math.createSession();
  const definition = b.render("\\newcommand{\\mysymbol}{R}");
  const use = b.render("\\mysymbol");
  const pending = a.render("Q");
  a.dispose();
  a.dispose();
  await assert.rejects(pending, /disposed/);
  await assert.rejects(a.warm(), /disposed/);
  await definition;
  assert.deepEqual(glyphs(await use), glyphs(await math.render("R")));
  b.dispose();
});

test("math validates requests and honors pre-cancellation before conversion", async () => {
  const math = lumine.tools.math;
  await assert.rejects(math.render(123), TypeError);
  await assert.rejects(math.render("x", { display: 1 }), TypeError);
  await assert.rejects(math.renderLatexRuns(["a"]), TypeError);
  await assert.rejects(math.renderBatch(Array(4097).fill({ tex: "a" })), {
    code: "ERR_MATH_INPUT_LIMIT",
  });
  await assert.rejects(math.render("a".repeat(16385)), { code: "ERR_MATH_INPUT_LIMIT" });
  assert.deepEqual(await math.renderBatch([]), []);
  const signal = AbortSignal.abort();
  await assert.rejects(math.render("x", { signal }), { name: "AbortError" });
  await assert.rejects(lumine.tools.markdown.renderAsync("$x$", { math: true, signal }), {
    name: "AbortError",
  });
});

test("async Markdown is opt-in and only submits surviving parser tokens in document order", async (t) => {
  const md = lumine.tools.markdown;
  const spy = t.mock.method(lumine.tools.math, "renderBatch");
  const prose =
    "A price $5 or $10, and " + String.fromCharCode(96) + "$x$" + String.fromCharCode(96);
  assert.equal(await md.renderAsync(prose, { math: true }), md.render(prose));
  assert.equal(await md.renderAsync("$x$"), md.render("$x$"));
  assert.equal(spy.mock.callCount(), 0);
  const html = await md.renderAsync(
    [
      "# $x$",
      "",
      "$\\mathbb{R}$",
      "",
      "$$a * b$$",
      "",
      "<script>notMath()</script>",
      "",
      '<span data-lumine-math="1">literal</span>',
    ].join("\n"),
    { math: true, useGitHubHeadings: true },
  );
  assert.equal(spy.mock.callCount(), 1);
  assert.deepEqual(
    spy.mock.calls[0].arguments[0].map(({ tex }) => tex),
    ["x", "\\mathbb{R}", "a * b"],
  );
  const fragment = md.convertToDOM(html);
  assert.ok(fragment.querySelector("#user-content-x"));
  assert.equal(fragment.querySelectorAll(".lumine-math-inline svg").length, 2);
  assert.equal(fragment.querySelector(".lumine-math-display").getAttribute("aria-label"), "a * b");
  assert.equal(fragment.querySelector("script, [data-mjx-error], use"), null);
  assert.equal(fragment.querySelector("[data-lumine-math]").textContent, "literal");
  assert.doesNotMatch(html, /data-lumine-math-[a-f0-9]/);
});

test("a superseded Markdown conversion never installs SVG and overlong expressions keep literal text", async (t) => {
  const md = lumine.tools.markdown;
  const controller = new AbortController();
  const { promise, resolve } = Promise.withResolvers();
  const spy = t.mock.method(lumine.tools.math, "renderBatch", () => promise);
  const math = md.createMathRenderer();
  const fragment = md.convertToDOM(md.render("$x$", { plugins: [math.markdownIt] }));
  const pending = math.apply(fragment, { signal: controller.signal });
  controller.abort();
  resolve([{ kind: "math", display: false, svg: "<svg></svg>" }]);
  await assert.rejects(pending, { name: "AbortError" });
  assert.equal(fragment.querySelector("svg"), null);
  const long = "$" + "x".repeat(16385) + "$";
  const literal = await md.renderAsync(long, { math: true });
  assert.equal(md.convertToDOM(literal).textContent.trim(), long);
  assert.equal(spy.mock.callCount(), 1);
});

test("Markdown leaves the source visible when the worker reaches a limit", async (t) => {
  const error = Object.assign(new RangeError("limit"), { code: "ERR_MATH_OUTPUT_LIMIT" });
  t.mock.method(lumine.tools.math, "renderBatch", async () => {
    throw error;
  });
  const md = lumine.tools.markdown;
  const text = "Before $a < b$ after";
  const result = md.convertToDOM(await md.renderAsync(text, { math: true }));
  assert.equal(result.textContent.trim(), text);
  assert.equal(result.querySelector("svg"), null);
});
