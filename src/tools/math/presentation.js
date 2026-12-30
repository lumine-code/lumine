"use strict";

// Keep result records usable as plain data. Only an unchanged fragment from
// the worker's validation path may skip filtering at the DOM boundary.
const verified = new WeakMap();

function markSanitized(run) {
  verified.set(run, run.svg);
  return run;
}

function createRunElement(run, { document: owner = document, tex = run.tex } = {}, deferSVG) {
  if (run.kind === "text") {
    const span = owner.createElement("span");
    span.style.whiteSpace = "pre-wrap";
    span.textContent = run.text;
    return span;
  }
  const { svg, display } = run;
  if (run.kind !== "math" || typeof svg !== "string") throw new TypeError("Expected a math run");
  const wrapper = owner.createElement(display ? "div" : "span");
  wrapper.className = "lumine-math " + (display ? "lumine-math-display" : "lumine-math-inline");
  wrapper.setAttribute("role", "math");
  if (tex != null) {
    wrapper.dataset.tex = tex;
    wrapper.setAttribute("aria-label", tex);
  }
  if (display) wrapper.style.cssText = "text-align:center;overflow-x:auto;margin:0.5em 0";
  const markup = verified.get(run) === svg ? svg : require("./sanitize").sanitizeMath(svg);
  if (!deferSVG?.(wrapper, markup)) wrapper.innerHTML = markup;
  return wrapper;
}

module.exports = { createRunElement, markSanitized };
