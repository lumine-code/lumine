"use strict";

const { MathWorkerClient } = require("./math/client");
const { BatchCache } = require("./math/batch-cache");
const { markSanitized, createRunElement } = require("./math/presentation");
const waitWithSignal = require("../base/wait-with-signal");

const { MAX_EXPRESSIONS, MAX_TEX_UNITS, MAX_INPUT_UNITS } = require("./math/limits");

function checkInput(units, count = 1) {
  if (units > MAX_INPUT_UNITS || count > MAX_EXPRESSIONS) {
    throw Object.assign(
      new RangeError("Math input exceeds 2 Mi UTF-16 units or 4096 expressions"),
      {
        code: "ERR_MATH_INPUT_LIMIT",
      },
    );
  }
}

function snapshot(expressions) {
  if (!Array.isArray(expressions)) throw new TypeError("Expected an array of math expressions");
  checkInput(0, expressions.length);
  const batch = [];
  let units = 0;
  for (const expression of expressions) {
    const { tex, display = false } = expression;
    if (typeof tex !== "string" || typeof display !== "boolean")
      throw new TypeError("Expected a TeX string and a boolean display flag");
    if (tex.length > MAX_TEX_UNITS)
      throw Object.assign(new RangeError("Math expressions accept at most 16 Ki UTF-16 units"), {
        code: "ERR_MATH_INPUT_LIMIT",
      });
    units += tex.length;
    checkInput(units, batch.length + 1);
    batch.push({ tex, display });
  }
  return batch;
}

// Never expose a mutable cache record, even to an intermediate callback.
function copyRuns(groups) {
  const result = [];
  for (const group of groups) {
    for (const run of group.runs) result.push(markSanitized({ ...run }));
  }
  return result;
}

function createMath() {
  const client = new MathWorkerClient();
  const cache = new BatchCache();
  const lifetime = new AbortController();
  let nextSession = 0;

  function renderer(sessionId, inlineBreaks) {
    let disposed = false;

    function check(signal) {
      signal?.throwIfAborted();
      if (disposed || client.closed) throw new Error("Math session was disposed");
    }

    async function convert(type, payload, signal) {
      const runs = await client.request(type, payload, { sessionId, inlineBreaks, signal });
      check(signal);
      await sanitize(runs, signal);
      check(signal);
      return runs;
    }

    async function sanitize(runs, signal) {
      const { sanitizeMath } = require("./math/sanitize");
      // Chromium parsing and validation are on the renderer thread. Give
      // interactive edits a chance to abort long batches between slices.
      let until = performance.now() + 6;
      for (const run of runs) {
        if (run.kind === "math") {
          run.svg = sanitizeMath(run.svg, { inlineBreaks });
          markSanitized(run);
        }
        if (performance.now() >= until) {
          await globalThis.scheduler.yield();
          check(signal);
          until = performance.now() + 6;
        }
      }
    }

    /**
     * @public
     * @status public
     *
     * Typeset TeX off the UI thread using locally installed MathJax. Each
     * request starts with fresh definitions. Use a session when a series
     * of requests should share definitions.
     *
     * @memberof lumine.tools
     */
    const math = {
      /**
       * @public
       * @status public
       *
       * Render one TeX expression without delimiters to a sanitized SVG fragment.
       * @param {String} tex - TeX source.
       * @param {Object} [options] - Conversion options.
       * @param {Boolean} [options.display=false] - Use display style.
       * @param {AbortSignal} [options.signal] - Cancel this request.
       * @returns {Promise<Object>} A math run with kind, tex, display and svg fields.
       */
      async render(tex, { display = false, signal } = {}) {
        const [run] = await math.renderBatch([{ tex, display }], { signal });
        return run;
      },

      /**
       * @public
       * @status public
       *
       * Convert expressions in order. TeX definitions last for this batch or its enclosing session.
       * @param {Object[]} expressions - Records with a tex string and optional display boolean.
       * @param {Object} [options] - Conversion options.
       * @param {AbortSignal} [options.signal] - Cancel this batch.
       * @param {Function} [options.onProgress] - Receive provisional, consecutive portable runs and their starting index. Each callback can return a promise. Persistent sessions always deliver one complete result.
       * @returns {Promise<Object[]>} One math run per expression, in input order.
       */
      async renderBatch(expressions, { signal, onProgress } = {}) {
        check(signal);
        const payload = snapshot(expressions);
        if (!payload.length) return [];
        if (sessionId != null) return convert("batch", payload, signal);
        const controller = onProgress ? new AbortController() : null;
        const work = controller
          ? AbortSignal.any([lifetime.signal, controller.signal, signal].filter(Boolean))
          : signal;
        let offset = 0;
        const report =
          onProgress &&
          ((groups) => {
            const runs = copyRuns(groups);
            const start = offset;
            offset += runs.length;
            return waitWithSignal(onProgress(runs, start), work);
          });
        try {
          const groups = await cache.render(
            payload,
            (missing) => client.request("batch", missing, { signal: work }),
            (raw) => sanitize(raw, work),
            () => check(work),
            report,
          );
          check(work);
          return copyRuns(groups);
        } catch (error) {
          // A failed consumer no longer needs the slice running ahead of it.
          controller?.abort(error);
          throw error;
        }
      },

      /**
       * @public
       * @status public
       *
       * Split mixed LaTeX text into literal text and typeset math runs. Use render for bare TeX.
       * @param {String} source - Text with delimited math or LaTeX environments.
       * @param {Object} [options] - Conversion options.
       * @param {AbortSignal} [options.signal] - Cancel this request.
       * @returns {Promise<Object[]>} Text runs have kind and text fields. Math runs have kind, tex, display and svg fields.
       */
      async renderLatexRuns(source, { signal } = {}) {
        check(signal);
        if (typeof source !== "string") throw new TypeError("Expected LaTeX source text");
        checkInput(source.length);
        if (!source) return [];
        return convert("latex", source, signal);
      },

      /**
       * @public
       * @status public
       *
       * Create a detached element for a text or math run. The wrapper preserves
       * TeX for copying and an accessible name for assistive technology.
       * @param {Object} run - A result from render or an entry in a batch or mixed result.
       * @param {Object} [options] - Presentation options.
       * @param {Document} [options.document] - The destination document.
       * @param {String} [options.tex] - Override the TeX label.
       * @returns {HTMLElement} An inline span or a display block.
       */
      createElement(run, options = {}) {
        return createRunElement(run, options);
      },

      /**
       * @public
       * @status public
       *
       * Start the math worker early when an upcoming request is likely.
       * @param {Object} [options] - Startup options.
       * @param {AbortSignal} [options.signal] - Stop waiting for the worker.
       * @returns {Promise<void>} Resolves when the renderer is ready.
       */
      async warm({ signal } = {}) {
        check(signal);
        await client.request("warm", null, { sessionId, signal });
        check(signal);
      },

      /**
       * @public
       * @status public
       *
       * Create an isolated renderer that retains TeX definitions across requests until disposed.
       * @param {Object} [options] - Session options.
       * @param {Boolean} [options.inlineBreaks=false] - Allow wrapping with sibling SVGs and MathJax break elements.
       * @returns {Object} Session with render, renderBatch, renderLatexRuns, warm and dispose methods.
       */
      createSession({ inlineBreaks = false } = {}) {
        if (client.closed) throw new Error("Math renderer was disposed");
        if (typeof inlineBreaks !== "boolean") throw new TypeError("Expected boolean inlineBreaks");
        return renderer(++nextSession, inlineBreaks);
      },
    };

    if (sessionId == null) return math;
    const { render, renderBatch, renderLatexRuns, warm } = math;
    return { render, renderBatch, renderLatexRuns, warm, dispose };

    function dispose() {
      if (disposed) return;
      disposed = true;
      client.disposeSession(sessionId);
    }
  }

  return {
    api: renderer(undefined, false),
    dispose() {
      cache.clear();
      client.dispose();
      lifetime.abort(new Error("Math renderer was disposed"));
    },
  };
}

module.exports = { createMath };
