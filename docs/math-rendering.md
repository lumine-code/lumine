# Rendering mathematics

The core `lumine.tools.math` API renders TeX to SVG in a worker shared by a renderer environment. The first request loads MathJax and its fonts locally. Packages that expect a result soon can call `await lumine.tools.math.warm()` to start that work early. Ordinary Markdown, including code samples with literal dollar signs, needs no worker.

## Building the worker

See the [first-render measurements](first-response-2026-12-31.md) for cold loading, repeated expressions and different equations.

`npm run build` prepares the TeX engine and the base SVG font in `dist/mathjax/` before rebuilding native dependencies. For changes to the engine imports or MathJax dependencies, run `node script/build-math.js` and reload the editor. A checkout without the generated entry uses the installed source modules. Packaging rebuilds the same graph and includes its generated files and the original dependency notices.

The worker loads extra glyphs on demand. The engine and the glyph modules must share the same font classes. The packaged application smoke test renders `\mathbb{R}` to check this path, since an ordinary ASCII expression uses only the base font.

## Choose an input format

Use `render` for one expression without delimiters. The returned math run has `kind: "math"`, the original `tex`, a boolean `display` and a sanitized `svg` fragment. The default output uses paths that travel with the expression, so the HTML works offline and can be copied into a document for printing.

```js
const run = await lumine.tools.math.render("\\frac{a}{b}", { display: true, signal });
signal.throwIfAborted();
equation.replaceChildren(
  lumine.tools.math.createElement(run, { document: equation.ownerDocument }),
);
```

Use `renderBatch` for multiple expressions. The result has one run per expression in the same order. Expressions can use macros defined earlier in that batch. Each new call starts with fresh definitions.

```js
const runs = await lumine.tools.math.renderBatch(
  [{ tex: "\\newcommand{\\real}{\\mathbb{R}}" }, { tex: "x \\in \\real", display: true }],
  { signal },
);
```

Use `renderLatexRuns(source, { signal })` for mixed text and delimited math such as a Jupyter `text/latex` result. It recognizes LaTeX environments and combines expressions separated by TeX row breaks. Place literal runs (`kind: "text"`) with `textContent`. Only the `svg` field of a math run has passed the SVG filter. A bare `x^2` in mixed input is literal text.

## Incremental rendering

For a long document, pass `onProgress(runs, offset)` to `renderBatch` to receive consecutive portions of the result while the worker continues. The callback receives sanitized copies starting at the zero-based input index `offset` and may return a promise. Only one further worker request can run ahead. The callback is optional and may never run, for example on a full cache hit. Always await the complete result and handle any remaining entries. Discard provisional content on failure or cancellation. Persistent sessions only return the complete result.

The renderer converts repeated independent expressions once and reuses their sanitized SVG across edits, undo and redo. Both the exact TeX source and display mode must match. Each occurrence gets its own result record, so changing one result leaves later calls unaffected.

The first expression that might change TeX state starts an ordered group containing the rest of the batch. A definition can even change the meaning of a built-in symbol such as `\gamma`. The renderer reuses this group only when the entire sequence matches. Unrecognized commands take the conservative path. Persistent sessions and mixed LaTeX strings always run in order.

Each environment keeps up to 4,096 cached expressions and 4 Mi UTF-16 units of serialized keys, sources and sanitized SVG. The least recently used results are evicted first. Every occurrence counts toward the output limits, including repetitions, even on a cache hit.

## Markdown

The built-in renderer reuses up to eight Markdown parser configurations. Each parse has its own equation placeholders and each output goes through its requested sanitizer settings. Custom plugins, GitHub heading IDs, emoji, link roots, file paths and strict mode get a fresh parser.

The synchronous `lumine.tools.markdown.render` keeps its existing behavior. Use `renderAsync` with `math: true` to recognize inline `$x$`, ``$`x`$`` and `\(x\)`, standalone `$$` and `\[...\]` blocks, and fences labelled `math`. Inline expressions stay on one line. Display delimiters enclose a block without blank lines. Escaped dollars, ordinary code and link destinations remain literal. Use `mayContainMath(source)` to take the synchronous path immediately when no supported delimiter is present.

```js
const html = await lumine.tools.markdown.renderAsync(source, {
  math: true,
  sanitize: true,
  signal,
});
```

A host with its own Markdown pipeline can create one `lumine.tools.markdown.createMathRenderer()` per parse. Install its `markdownIt` plugin or its `marked` extension before parsing. Sanitize the HTML as usual, remove discarded sections, then await `renderer.apply(fragment, { signal, checkHTML })` on the detached document fragment. The optional `checkHTML` callback receives each generated formula as serialized markup and can throw to enforce the host's document budget. A rejected or cancelled parse should discard its fragment.

The optional `onPending(firstPlaceholder, count)` callback runs before conversion, after collecting the surviving equations in document order. A viewer can display complete, sanitized introductory blocks before the first placeholder. To continue as equations become available, return a function `(nextPlaceholder, readyCount) => …` from `onPending`. It can return a promise. Only move complete blocks before the next placeholder into the view. Keep the rest detached until the next callback or until `apply` resolves. If conversion fails, `apply` restores the literal sources even in earlier blocks. If `apply` rejects or is cancelled, remove all provisional content.

Hosts that reconcile a detached fragment with a live view may also supply `deferSVG(wrapper, svg)` to `apply`. The callback receives the new, empty wrapper and validated SVG after the budget check. Returning `true` leaves the wrapper empty. The host must then either preserve an identical mounted result or insert the supplied markup during reconciliation. Keep this association outside authored HTML, compare the actual SVG as well as the source, and handle newly inserted subtrees. Leave the callback out for standalone output.

Equations use `.lumine-math-inline` and `.lumine-math-display` wrappers with the original expression in `data-tex` and an accessible name. The SVG filter allows generated geometry and rejects active content and external references. The input HTML sanitizer stays independent. Use `lumine.tools.markdown.getSelectionText(selection)` in a copy handler to keep the selected equations as TeX. Calling `selection.toString()` directly can lose glyphs drawn as paths.

## Session ownership

Use `const session = lumine.tools.math.createSession()` when definitions must persist across requests. The session supports `warm`, `render`, `renderBatch` and `renderLatexRuns`. Call `session.dispose()` at the end of its lifetime. Each session has its own definitions. Closing a session cancels its requests and leaves other consumers running. A worker restart loses in-memory definitions.

For views with custom line-breaking styles, `createSession({ inlineBreaks: true })` permits multiple SVGs separated by `mjx-break` elements with local glyph references. Keep all siblings together and use the matching MathJax spacing rules and MJX-ZERO font. Render a fresh copy for each mounting location to keep glyph IDs unique. The default portable mode is suitable for general HTML.

## Cancellation and limits

Pass an `AbortSignal` to cancel superseded work. Queued requests can be removed before dispatch. An active conversion checks cancellation between formulas. Cancellation rejects delivery and may leave already evaluated definitions in a persistent session. Use an independent batch for each editable document revision.

The renderer accepts up to 2 Mi UTF-16 units per request, 4,096 expressions and 16 Ki units per expression. The worker limits output to 8 Mi UTF-16 units and 100,000 markup tokens. Limit failures reject with `ERR_MATH_INPUT_LIMIT` or `ERR_MATH_OUTPUT_LIMIT`. Ordinary TeX errors produce visible error markup with `data-mjx-error`. Markdown retains the literal source when an expression is oversized or conversion is unavailable.
