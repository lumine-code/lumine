# Rendering mathematics

The core `lumine.tools.math` API renders TeX to SVG in a worker shared by a renderer environment. The first request loads MathJax and its fonts locally. Packages that expect a result soon can call `await lumine.tools.math.warm()` to start that work early. Ordinary Markdown, including code samples with literal dollar signs, needs no worker.

## Choose an input format

Use `render` for one expression without delimiters. The returned math run has `kind: "math"`, the original `tex`, a boolean `display` and a sanitized `svg` fragment. The default output uses paths that travel with the expression, so the HTML works offline and can be copied into a document for printing.

```js
const run = await lumine.tools.math.render("\\frac{a}{b}", { display: true, signal });
signal.throwIfAborted();
equation.replaceChildren(
  lumine.tools.math.createElement(run, { document: equation.ownerDocument }),
);
```

Use `renderBatch` for multiple expressions. The result has one run per expression in the same order. Expressions can use macros defined earlier in that batch. Each new call starts with fresh definitions. A bounded cache can reuse the last complete portable batch when an edit leaves every expression and display flag unchanged.

```js
const runs = await lumine.tools.math.renderBatch(
  [{ tex: "\\newcommand{\\real}{\\mathbb{R}}" }, { tex: "x \\in \\real", display: true }],
  { signal },
);
```

Use `renderLatexRuns(source, { signal })` for mixed text and delimited math such as a Jupyter `text/latex` result. It recognizes LaTeX environments and combines expressions separated by TeX row breaks. Place literal runs (`kind: "text"`) with `textContent`. Only the `svg` field of a math run has passed the SVG filter. A bare `x^2` in mixed input is literal text.

## Markdown

The synchronous `lumine.tools.markdown.render` keeps its existing behavior. Use `renderAsync` with `math: true` to recognize inline `$x$`, ``$`x`$`` and `\(x\)`, standalone `$$` and `\[...\]` blocks, and fences labelled `math`. Inline expressions stay on one line. Display delimiters enclose a block without blank lines. Escaped dollars, ordinary code and link destinations remain literal. Use `mayContainMath(source)` to take the synchronous path immediately when no supported delimiter is present.

```js
const html = await lumine.tools.markdown.renderAsync(source, {
  math: true,
  sanitize: true,
  signal,
});
```

A host with its own Markdown pipeline can create one `lumine.tools.markdown.createMathRenderer()` per parse. Install its `markdownIt` plugin or its `marked` extension before parsing. Sanitize the HTML as usual, remove discarded sections, then await `renderer.apply(fragment, { signal, checkHTML })` on the detached document fragment. The optional `checkHTML` callback receives each generated formula as serialized markup and can throw to enforce the host's document budget. A rejected or cancelled parse should discard its fragment.

Equations use `.lumine-math-inline` and `.lumine-math-display` wrappers with the original expression in `data-tex` and an accessible name. The SVG filter allows generated geometry and rejects active content and external references. The input HTML sanitizer stays independent. Use `lumine.tools.markdown.getSelectionText(selection)` in a copy handler to keep the selected equations as TeX. Calling `selection.toString()` directly can lose glyphs drawn as paths.

## Session ownership

Use `const session = lumine.tools.math.createSession()` when definitions must persist across requests. The session supports `warm`, `render`, `renderBatch` and `renderLatexRuns`. Call `session.dispose()` at the end of its lifetime. Each session has its own definitions. Closing a session cancels its requests and leaves other consumers running. A worker restart loses in-memory definitions.

For views with custom line-breaking styles, `createSession({ inlineBreaks: true })` permits multiple SVGs separated by `mjx-break` elements with local glyph references. Keep all siblings together and use the matching MathJax spacing rules and MJX-ZERO font. Render a fresh copy for each mounting location to keep glyph IDs unique. The default portable mode is suitable for general HTML.

## Cancellation and limits

Pass an `AbortSignal` to cancel superseded work. Queued requests can be removed before dispatch. An active conversion checks cancellation between formulas. Cancellation rejects delivery and may leave already evaluated definitions in a persistent session. Use an independent batch for each editable document revision.

The renderer accepts up to 2 Mi UTF-16 units per request, 4,096 expressions and 16 Ki units per expression. The worker limits output to 8 Mi UTF-16 units and 100,000 markup tokens. Limit failures reject with `ERR_MATH_INPUT_LIMIT` or `ERR_MATH_OUTPUT_LIMIT`. Ordinary TeX errors produce visible error markup with `data-mjx-error`. Markdown retains the literal source when an expression is oversized or conversion is unavailable.
