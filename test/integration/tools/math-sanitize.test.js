"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const { sanitizeMath } = require("../../../src/tools/math/sanitize");

function render(svg, options) {
  const fragment = document.createElement("template");
  fragment.innerHTML = sanitizeMath(svg, options);
  return fragment.content;
}

test("portable math preserves glyphs, transforms, colors and the surrounding text baseline", () => {
  const fragment =
    render(`<svg width="2ex" height="3ex" role="img" viewBox="0 -3 2 3" style="vertical-align: -0.5ex">
    <g fill="#9a4400" stroke="currentColor" transform="translate(2,3) scale(0.7)">
      <path data-c="31" d="M1 2L3 4Z"></path>
      <text font-family="serif" font-size="884px">λ &amp; μ</text>
    </g>
  </svg>`);
  const svg = fragment.querySelector("svg");
  assert.equal(svg.getAttribute("viewBox"), "0 -3 2 3");
  assert.equal(svg.style.verticalAlign, "-0.5ex");
  assert.equal(svg.style.overflow, "visible");
  const group = svg.querySelector("g");
  assert.equal(group.getAttribute("fill"), "#9a4400");
  assert.equal(group.getAttribute("stroke"), "currentColor");
  assert.equal(group.getAttribute("transform"), "translate(2,3) scale(0.7)");
  assert.equal(group.querySelector("path").getAttribute("d"), "M1 2L3 4Z");
  assert.equal(group.querySelector("text").textContent, "λ & μ");
});

test("portable math includes visible error text and table borders without a page stylesheet", () => {
  const fragment = render(`<svg>
    <g data-mml-node="merror" data-mjx-error="Missing argument">
      <rect data-background="true"></rect>
      <g><text>Missing argument</text></g>
    </g>
    <g data-mml-node="mtable"><line class="mjx-dashed" data-line="v"></line></g>
  </svg>`);
  const error = fragment.querySelector("[data-mjx-error]");
  assert.equal(error.textContent, "Missing argument");
  assert.ok(error.querySelector("g").hasAttribute("fill"));
  assert.notEqual(
    error.querySelector("rect").getAttribute("fill"),
    error.querySelector("g").getAttribute("fill"),
  );
  assert.ok(fragment.querySelector("line").hasAttribute("stroke-width"));
  assert.ok(fragment.querySelector("line").hasAttribute("stroke-dasharray"));
});

test("math retains equation labels without links and excludes active elements, styles and external paint", () => {
  const fragment =
    render(`<svg onload="bad" style="position:fixed; vertical-align: 0.1ex; background:url(https://example.invalid)">
    <a href="https://example.invalid"><text>Label 1</text></a>
    <foreignObject><p>foreign</p></foreignObject>
    <script>bad</script>
    <style>bad</style>
    <image href="https://example.invalid"/>
    <animate attributeName="href"/>
    <g id="outside" class="user" onclick="bad" fill="url(https://example.invalid)" stroke="url(#outside)" style="font-family: url(bad)">
      <path d="M0 0" style="stroke-width:3; filter:url(bad)" />
    </g>
  </svg><div>outside</div>`);
  assert.deepEqual(
    Array.from(fragment.querySelectorAll("*"), (node) => node.localName),
    ["svg", "text", "g", "path"],
  );
  assert.equal(fragment.textContent, "Label 1");
  assert.equal(fragment.querySelector("svg").style.verticalAlign, "0.1ex");
  assert.equal(parseFloat(fragment.querySelector("path").style.strokeWidth), 3);
  assert.doesNotMatch(fragment.firstChild.outerHTML, /bad|url\(|example|outside|fixed|class=/);
});

test("wrapped math binds glyphs only to paths defined within the same result", () => {
  const svg = `<svg>
    <use xlink:href="#MJX-worker-A"></use>
    <defs><path id="MJX-worker-A" d="M0 0"></path><path id="other"></path></defs>
    <g id="MJX-worker-B"></g>
  </svg><mjx-break size="3" onload="bad"><span>bad</span></mjx-break><svg>
    <use href="#MJX-worker-A" xlink:href="https://example.invalid"></use>
    <use href="#MJX-worker-B"></use>
    <use href="#other"></use>
    <use href="https://example.invalid"></use>
  </svg>`;
  const fragment = render(svg, { inlineBreaks: true });
  assert.equal(fragment.querySelectorAll("[id]").length, 1);
  assert.equal(fragment.querySelectorAll("use").length, 2);
  for (const use of fragment.querySelectorAll("use")) {
    assert.equal(use.getAttribute("xlink:href"), "#MJX-worker-A");
    assert.equal(use.hasAttribute("href"), false);
  }
  const space = fragment.querySelector("mjx-break");
  assert.equal(space.getAttribute("size"), "3");
  assert.equal(space.hasAttribute("onload"), false);
  assert.equal(space.textContent, " ");
  assert.equal(render(svg).querySelector("use, defs, mjx-break, [id]"), null);
  const isolated = render('<svg><use href="#MJX-worker-A"></use></svg>', { inlineBreaks: true });
  assert.equal(isolated.querySelector("use"), null);
});
