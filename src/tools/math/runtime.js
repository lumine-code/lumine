"use strict";

const {
  MAX_EXPRESSIONS,
  MAX_TEX_UNITS,
  MAX_INPUT_UNITS,
  MAX_OUTPUT_UNITS,
  MAX_MARKUP_TOKENS,
} = require("./limits");

let engine;

// MathJax 4.1's \unicode stores an explicit font for each code point in a
// module-global cache. Keep that state with the input jax, so a custom font
// in one document cannot change the rendering of a later document. The
// optional [height,depth] preceding a font is unused for SVG output.
function registerUnicode({ Configuration, CommandMap, TexError }) {
  new CommandMap("lumine-unicode", {
    unicode(parser, name) {
      let family = parser.GetBrackets(name, "");
      if (/^(?:\d+(?:\.\d*)?|\.\d+),(?:\d+(?:\.\d*)?|\.\d+)$/.test(family.replaceAll(" ", "")))
        family = parser.GetBrackets(name, "");
      const arg = parser.GetArgument(name).trim().replace(/^x/, "0x");
      const code = Number(arg);
      if (!/^(?:\d+|0x[\da-fA-F]+)$/.test(arg) || code > 0x10ffff)
        throw new TexError("BadUnicode", "Invalid Unicode code point");
      if (family.includes(";")) throw new TexError("BadFont", "Invalid Unicode font");

      const data = parser.configuration.packageData;
      if (!data.has("lumine-unicode")) data.set("lumine-unicode", new Map());
      const fonts = data.get("lumine-unicode");
      if (family) fonts.set(code, family);
      const fontfamily = fonts.get(code);
      const variant = parser.stack.env.font;
      const attributes = {};
      if (fontfamily) {
        attributes.fontfamily = fontfamily;
        if (variant?.includes("bold")) attributes.fontweight = "bold";
        if (variant?.includes("italic") || variant?.includes("-mathit"))
          attributes.fontstyle = "italic";
      } else if (variant) attributes.mathvariant = variant;
      parser.Push(parser.create("token", "mtext", attributes, String.fromCodePoint(code)));
    },
  });
  Configuration.create("lumine-unicode", { handler: { macro: ["unicode", "lumine-unicode"] } });
}

function loadEngine(loadModules) {
  if (engine) return engine;
  const modules = loadModules();
  const { mathjax, TeX, SVG, liteAdaptor, HTMLHandler, FindTeX, Configuration, configurations } =
    modules;

  // Glyphs must register against the same font classes as the base font.
  mathjax.asyncLoad = async (name) => {
    const match = /^@mathjax\/mathjax-newcm-font\/js\/svg\/dynamic\/([\w-]+)\.js$/.exec(name);
    if (!match) throw new Error("Unsupported dynamic MathJax module");
    return modules.loadFont(match[1]);
  };

  const packages = configurations.map((configuration) => configuration.name);
  // MathJax 4.1 mathtools installs a new permanent tag formatter closing
  // over the input jax on every construction. Register the formatter once,
  // then reuse its class with fresh tag state for each document. We already
  // load newcommand and use no legacy colon symbols or preset delimiters.
  const MathtoolsConfiguration = configurations[packages.indexOf("mathtools")];
  const tags = new TeX({ packages }).parseOptions.options.tags;
  Configuration.create("lumine-mathtools", { ...MathtoolsConfiguration, config: null });
  packages[packages.indexOf("mathtools")] = "lumine-mathtools";
  registerUnicode(modules);
  packages[packages.indexOf("unicode")] = "lumine-unicode";

  const adaptor = liteAdaptor();
  const handler = new HTMLHandler(adaptor);
  const fontData = new SVG().font;
  class LatexScanner extends FindTeX {
    // Collect matches as MathJax discovers them. findMath() first allocates
    // an item for every expression and escape, even past the input limit.
    scan(source, push) {
      this.findMathInString({ push }, 0, source);
    }
  }
  const findTeX = new LatexScanner({
    inlineMath: [
      ["$", "$"],
      ["\\(", "\\)"],
    ],
  });

  // Keep the expensive font data warm while isolating all mutable TeX state.
  // TeX.reset() resets counters, but leaves macro definitions intact.
  engine = {
    adaptor,
    findTeX,
    createDocument(inlineBreaks) {
      return handler.create("", {
        InputJax: new TeX({ packages, tags }),
        OutputJax: new SVG({
          fontData,
          fontCache: inlineBreaks ? "local" : "none",
          displayOverflow: "linebreak",
          linebreaks: { inline: inlineBreaks, width: "50em" },
        }),
      });
    },
  };
  return engine;
}

/**
 * Split a text/latex string into text and math runs with MathJax's FindTeX.
 * An item without a display flag is a character replacement (`\$` → `$`) and
 * folds back into the surrounding text.
 */
function splitRuns(findTeX, source) {
  const runs = [];
  const pushText = (text) => {
    if (!text) return;
    const last = runs[runs.length - 1];
    if (last && last.kind === "text") {
      last.text += text;
    } else {
      runs.push({ kind: "text", text });
    }
  };

  let at = 0;
  let count = 0;
  findTeX.scan(source, (item) => {
    pushText(source.slice(at, item.start.n));
    if (item.display == null) {
      pushText(item.math);
    } else {
      if (++count > MAX_EXPRESSIONS) throw inputLimitError();
      runs.push({ tex: item.math, display: item.display });
    }
    at = item.end.n;
  });
  pushText(source.slice(at));

  // FindTeX is a page scanner, so with processEscapes enabled it reads `\\`
  // between two delimited formulae as an escaped backslash replacement. That
  // turns `$a$ \\[5pt] $b$` into math, the literal text `\[5pt]`, and math.
  // In a text/latex bundle the same token is TeX's row separator. Put formulae
  // connected only by that separator back into one conversion, where MathJax
  // handles the optional star and line-leading dimension itself. A multiline
  // conversion is display math so MathJax lays out the requested vertical
  // leading in the SVG rather than emitting independent inline SVG segments.
  const joined = [];
  const rowBreak = /^\s*\\(\*?(?:\[[^\]\r\n]*\])?)\s*$/;
  for (let i = 0; i < runs.length; i++) {
    const run = runs[i];
    if (run.kind === "text" || run.display) {
      joined.push(run);
      continue;
    }

    let tex = run.tex;
    let end = i;
    while (end + 2 < runs.length) {
      const separator = runs[end + 1];
      const next = runs[end + 2];
      const match = separator.kind === "text" ? rowBreak.exec(separator.text) : null;
      if (!match || next.kind === "text" || next.display) break;
      tex += ` \\\\${match[1]} ${next.tex}`;
      end += 2;
    }

    if (end === i) {
      joined.push(run);
    } else {
      joined.push({ tex, display: true });
      i = end;
    }
  }
  return joined;
}

function inputLimitError() {
  return Object.assign(
    new RangeError("Math rendering input exceeds the expression or source limit."),
    {
      code: "ERR_MATH_INPUT_LIMIT",
    },
  );
}

function outputLimitError() {
  return Object.assign(new RangeError("Rendered math exceeds the output budget."), {
    code: "ERR_MATH_OUTPUT_LIMIT",
  });
}

// The worker dispatches one request at a time, including when convertPromise
// yields to load glyphs. A session owns its macro definitions until disposal.
function createMathJaxRuntime(idPrefix, loadModules = require("./load-modules").fromSource) {
  const sessions = new Map();
  let nextId = 0;

  async function render(expressions, { sessionId, inlineBreaks = false, signal }) {
    // Validate the full request, including rows joined by splitRuns, before
    // any conversion can mutate a session's definitions. MathJax's own
    // maxBuffer only constrains macro expansion, not initial source size.
    let input = 0;
    for (const { tex } of expressions) {
      if (tex == null) continue;
      input += tex.length;
      if (input > MAX_INPUT_UNITS || tex.length > MAX_TEX_UNITS) throw inputLimitError();
    }
    const runs = [];
    let units = 0;
    let tokens = 0;
    let deadline = performance.now() + 8;
    let doc;
    for (const expression of expressions) {
      // Promise continuations alone don't admit queued worker messages.
      if (signal && performance.now() >= deadline) {
        if (globalThis.scheduler?.yield) await globalThis.scheduler.yield();
        else await new Promise((resolve) => setTimeout(resolve, 0));
        deadline = performance.now() + 8;
      }
      signal?.throwIfAborted();
      if (expression.kind === "text") {
        units += expression.text.length;
        if (units > MAX_OUTPUT_UNITS) throw outputLimitError();
        runs.push(expression);
        continue;
      }

      if (!doc) {
        doc = sessions.get(sessionId) ?? engine.createDocument(inlineBreaks);
        if (sessionId != null) sessions.set(sessionId, doc);
      }
      // A local font cache uses SVG fragment references. Its counter starts
      // over in every document, and old results can outlive the worker.
      if (inlineBreaks) doc.outputJax.options.localID = idPrefix + "-" + ++nextId;
      const { tex, display } = expression;
      const node = await doc.convertPromise(tex, { display });
      signal?.throwIfAborted();
      const svg = engine.adaptor.innerHTML(node);
      units += svg.length;
      if (units > MAX_OUTPUT_UNITS) throw outputLimitError();
      for (let i = svg.indexOf("<"); i >= 0; i = svg.indexOf("<", i + 1)) {
        if (++tokens > MAX_MARKUP_TOKENS) throw outputLimitError();
      }
      runs.push({ kind: "math", tex, display, svg });
    }
    return runs;
  }

  return {
    async warm() {
      loadEngine(loadModules);
    },
    async renderBatch(expressions, options = {}) {
      options.signal?.throwIfAborted();
      if (expressions.length > MAX_EXPRESSIONS) throw inputLimitError();
      loadEngine(loadModules);
      return render(expressions, options);
    },
    async renderLatexRuns(source, options = {}) {
      options.signal?.throwIfAborted();
      if (source.length > MAX_INPUT_UNITS) throw inputLimitError();
      const { findTeX } = loadEngine(loadModules);
      return render(splitRuns(findTeX, source), options);
    },
    disposeSession(sessionId) {
      sessions.delete(sessionId);
    },
  };
}

module.exports = { createMathJaxRuntime };
