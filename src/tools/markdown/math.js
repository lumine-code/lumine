"use strict";

const { randomUUID } = require("node:crypto");
const { createMathSyntax } = require("./math-syntax");
const { createRunElement } = require("../math/presentation");
const { MAX_EXPRESSIONS, MAX_TEX_UNITS } = require("../math/limits");

function escape(text) {
  // Marked previews translate emoji shortcodes on the serialized HTML.
  return text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll(":", "&#58;");
}

function createRenderer() {
  // The text keeps heading slugs stable and remains readable on failure.
  // Never treat attributes supplied by the document as TeX requests.
  const key = "data-lumine-math-" + randomUUID();
  const tokens = [];
  const syntax = createMathSyntax((tex, display, source) => {
    const tag = display ? "div" : "span";
    // Allow a second render of each inline token during heading slugging.
    if (tokens.length >= MAX_EXPRESSIONS * 2 || tex.length > MAX_TEX_UNITS) return escape(source);
    const index = tokens.push({ tex, display, source }) - 1;
    return "<" + tag + " " + key + '="' + index + '">' + escape(source) + "</" + tag + ">";
  });

  async function apply(fragment, { signal, checkHTML, deferSVG, onPending } = {}) {
    signal?.throwIfAborted();
    if (!tokens.length) return fragment;
    // Only collect surviving placeholders, in document order. Parsers can
    // render a heading twice and the host can discard unused footnotes.
    const jobs = [];
    for (const node of fragment.querySelectorAll("[" + key + "]")) {
      const token = tokens[Number(node.getAttribute(key))];
      node.removeAttribute(key);
      if (!token) continue;
      if (
        node.closest("code, pre, kbd, samp, textarea, svg, math") ||
        jobs.length >= MAX_EXPRESSIONS
      ) {
        node.replaceWith(token.source);
        continue;
      }
      jobs.push({ node, token });
    }
    tokens.length = 0;
    if (!jobs.length) return fragment;
    onPending?.(jobs[0].node, jobs.length);
    signal?.throwIfAborted();

    let runs;
    try {
      runs = await lumine.tools.math.renderBatch(
        jobs.map(({ token }) => token),
        { signal },
      );
    } catch (error) {
      signal?.throwIfAborted();
      // A failed worker or an expansion limit must leave the rest of the
      // document readable. The next revision can retry with a fresh worker.
      for (const { node, token } of jobs) node.replaceWith(token.source);
      if (!["ERR_MATH_OUTPUT_LIMIT", "ERR_MATH_INPUT_LIMIT"].includes(error.code))
        console.error("Markdown math rendering failed", error);
      return fragment;
    }
    signal?.throwIfAborted();
    // Account for the exact markup even when the host reuses mounted paths.
    // Serializing the small empty wrapper avoids walking every SVG subtree.
    function prepare(wrapper, markup) {
      if (checkHTML) {
        const shell = wrapper.outerHTML;
        const close = shell.lastIndexOf("</");
        checkHTML(shell.slice(0, close) + markup + shell.slice(close));
      }
      return deferSVG?.(wrapper, markup) === true;
    }

    let deadline = performance.now() + 6;
    for (const [index, { node, token }] of jobs.entries()) {
      if (performance.now() >= deadline) {
        await new Promise((resolve) => setTimeout(resolve, 0));
        signal?.throwIfAborted();
        deadline = performance.now() + 6;
      }
      const { tex } = token;
      const { svg } = runs[index];
      if (!svg) {
        node.replaceWith(token.source);
        continue;
      }
      const wrapper = createRunElement(runs[index], { document: node.ownerDocument, tex }, prepare);
      signal?.throwIfAborted();
      node.replaceWith(wrapper);
    }
    return fragment;
  }

  return {
    ...syntax,
    get hasMath() {
      return tokens.length > 0;
    },
    apply,
  };
}

module.exports = { createRenderer };
