"use strict";

const { randomUUID } = require("node:crypto");
const { createMathSyntax } = require("./math-syntax");
const waitWithSignal = require("../../base/wait-with-signal");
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

function createDocument() {
  // The text keeps heading slugs stable and remains readable on failure.
  // Never treat attributes supplied by the document as TeX requests.
  const key = "data-lumine-math-" + randomUUID();
  const tokens = [];
  function placeholder(tex, display, source) {
    const tag = display ? "div" : "span";
    // Allow a second render of each inline token during heading slugging.
    if (tokens.length >= MAX_EXPRESSIONS * 2 || tex.length > MAX_TEX_UNITS) return escape(source);
    const index = tokens.push({ tex, display, source }) - 1;
    return "<" + tag + " " + key + '="' + index + '">' + escape(source) + "</" + tag + ">";
  }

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
    const progress = onPending?.(jobs[0].node, jobs.length);
    const progressive = typeof progress === "function";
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

    let installed = 0;
    async function install(runs, offset) {
      const end = offset + runs.length;
      // A single reply can cover many repeated or cached occurrences. Split
      // large replies too, without flushing tiny tails a second time.
      let next = installed === 0 ? 16 : installed + 80;
      let deadline = performance.now() + 6;
      signal?.throwIfAborted();
      while (installed < end) {
        if (performance.now() >= deadline) {
          await globalThis.scheduler.yield();
          signal?.throwIfAborted();
          deadline = performance.now() + 6;
        }
        const job = jobs[installed];
        const { node, token } = job;
        const run = runs[installed - offset];
        const replacement = run.svg
          ? createRunElement(run, { document: node.ownerDocument, tex: token.tex }, prepare)
          : node.ownerDocument.createTextNode(token.source);
        signal?.throwIfAborted();
        node.replaceWith(replacement);
        job.node = replacement;
        installed++;
        if (
          progressive &&
          installed < jobs.length &&
          (installed === end || (installed === next && end - next >= 24))
        ) {
          next = installed + 80;
          await waitWithSignal(progress(jobs[installed].node, installed), signal);
          signal?.throwIfAborted();
        }
      }
    }

    let consumerFailed = false;
    async function onProgress(runs, offset) {
      try {
        await install(runs, offset);
      } catch (error) {
        consumerFailed = true;
        throw error;
      }
    }

    let runs;
    try {
      runs = await lumine.tools.math.renderBatch(
        jobs.map(({ token }) => token),
        { signal, onProgress: progressive ? onProgress : undefined },
      );
    } catch (error) {
      signal?.throwIfAborted();
      if (consumerFailed) throw error;
      // Revert even a previously published prefix on conversion failure.
      // The document budget and the host's own errors still reject above.
      for (const { node, token } of jobs) node.replaceWith(token.source);
      if (!["ERR_MATH_OUTPUT_LIMIT", "ERR_MATH_INPUT_LIMIT"].includes(error.code))
        console.error("Markdown math rendering failed", error);
      return fragment;
    }
    await install(runs, 0);
    return fragment;
  }

  return {
    placeholder,
    get hasMath() {
      return tokens.length > 0;
    },
    apply,
  };
}

function createRenderer() {
  const document = createDocument();
  return {
    ...createMathSyntax(document.placeholder),
    get hasMath() {
      return document.hasMath;
    },
    apply: document.apply,
  };
}

module.exports = { createRenderer, createDocument };
