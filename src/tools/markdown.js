"use strict";

const { renderEditorLines } = require("./highlight-text");
const applyExtensions = require("./markdown/extensions");
const withFrontMatter = require("./markdown/front-matter");
const applyLinks = require("./markdown/links");
const useStrictMode = require("./markdown/strict");

function createRenderer(opts) {
  const MarkdownIt = require("markdown-it");
  const md = new MarkdownIt({ html: opts.html, breaks: opts.breaks });
  const { allowFileProtocol } = opts;
  // Support more image/link formats by default
  const defaultValidateLink = md.validateLink;
  md.validateLink = (url) => {
    if (defaultValidateLink(url)) {
      return true;
    }

    if (allowFileProtocol && /^file:/i.test(url)) {
      return true;
    }

    if (/^data:image\/svg\+xml;/.test(url)) {
      return true;
    }

    return false;
  };
  applyExtensions(md, opts);
  applyLinks(md, opts);
  // Here we can add some simple additions that make code highlighting possible later on,
  // but doesn't actually perform any code highlighting.
  md.options.highlight = function (str, lang) {
    return `<pre><code class="language-${lang}">${md.utils.escapeHtml(str)}</code></pre>`;
  };
  if (opts.disableMode === "strict") useStrictMode(md);
  return md;
}

// Keep only a few parser configurations. Third-party plugins can retain the
// parser or mutate its rules. Heading IDs and path rewrites are document-local.
const parsers = new Map();
const parserFlags = [
  "html",
  "breaks",
  "allowFileProtocol",
  "useTaskCheckbox",
  "taskCheckboxDisabled",
  "taskCheckboxDivWrap",
];

function parserKey(opts, math) {
  if (
    !Array.isArray(opts.plugins) ||
    opts.plugins.length ||
    opts.useGitHubHeadings ||
    opts.useDefaultEmoji ||
    opts.filePath ||
    opts.rootDomain ||
    (opts.disableMode !== "none" && opts.disableMode !== "strict") ||
    parserFlags.some((flag) => typeof opts[flag] !== "boolean")
  ) {
    return null;
  }
  let key = (math ? 2 : 0) + Number(opts.disableMode === "strict");
  for (const flag of parserFlags) key = key * 2 + Number(opts[flag]);
  return key;
}

function parserFor(key, opts, math) {
  const cached = parsers.get(key);
  if (cached) return cached;
  if (math) {
    const { createMathSyntax } = require("./markdown/math-syntax");
    const syntax = createMathSyntax(key === null ? math.placeholder : undefined);
    opts.plugins = [...(opts.plugins ?? []), syntax.markdownIt];
  }
  const parser = createRenderer(opts);
  if (key !== null) {
    if (parsers.size >= 8) parsers.delete(parsers.keys().next().value);
    parsers.set(key, parser);
  }
  return parser;
}

/**
 * @public
 * @status public
 *
 * @function renderMarkdown
 * @memberof lumine.tools.markdown
 * @alias render
 * @desc Takes a Markdown document and renders it as HTML.
 * @param {String} content - The Markdown source material.
 * @param {Object} [givenOpts={}] - The optional arguments:
 * @param {String} [givenOpts.renderMode="full"] - Determines how the page is rendered.
 * Valid values "full" or "fragment".
 * @param {Boolean} [givenOpts.html=true] - Whether HTML tags should be allowed.
 * @param {Boolean} [givenOpts.allowFileProtocol=false] - Allow file URLs in Markdown
 * links. The sanitizer's protocol policy still applies.
 * @param {Boolean} [givenOpts.sanitize=true] - If the page content should be sanitized via DOMPurify.
 * @param {Boolean} [givenOpts.sanitizeAllowUnknownProtocols=true] - Controls DOMPurify's
 * own option of 'ALLOW_UNKNOWN_PROTOCOLS'.
 * @param {Boolean} [givenOpts.sanitizeAllowSelfClose=true] - Controls DOMPurify's
 * own option of 'ALLOW_SELF_CLOSE'
 * @param {Boolean} [givenOpts.breaks=false] - If newlines should always be converted
 * into breaklines.
 * @param {Boolean} [givenOpts.handleFrontMatter=true] - Whether YAML or JSON frontmatter
 * data should be processed and displayed. Other language headers remain Markdown.
 * @param {Boolean} [givenOpts.useDefaultEmoji=false] - Whether `markdown-it-emoji` should be enabled.
 * @param {Boolean} [givenOpts.useGitHubHeadings=false] - Whether to add GitHub-style heading anchors.
 * @param {Function[]} [givenOpts.plugins=[]] - Markdown-it plugins installed in order on this
 * render's parser instance, before the built-in extensions.
 * @param {Boolean} [givenOpts.useTaskCheckbox=true] - Whether to render task list markers as checkboxes.
 * @param {Boolean} [givenOpts.taskCheckboxDisabled=true] - Whether task checkboxes are disabled.
 * @param {Boolean} [givenOpts.taskCheckboxDivWrap=false] - Whether to wrap each checkbox and its label in a div.
 * @param {Boolean} [givenOpts.transformImageLinks=true] - Attempt to resolve image URLs.
 * True by default.
 * @param {Boolean} [givenOpts.transformNonFqdnLinks=true] - Attempt to resolve links
 * that are not fully qualified domain names. True by default.
 * @param {String} [givenOpts.rootDomain=""] - The root URL of the online resource.
 * Useful when attempting to resolve any links on the page. Only works for online
 * resources.
 * @param {String} [givenOpts.filePath=""] - The local alternative to `rootDomain`.
 * Used to resolve incomplete paths, but locally on the file system.
 * @param {String} [givenOpts.disableMode="none"] - The level of disabling of markdown features.
 * `none` by default. But supports: "none", "strict"
 * @returns {String} Parsed HTML content.
 */
function renderMarkdown(content, givenOpts = {}) {
  return renderSource(content, givenOpts);
}

// A notebook can render hundreds of distinct fragments on one pass. Keep
// the module lookup lazy, while sanitizing each fragment with its own options.
let sanitizer;
function renderSource(content, givenOpts, math) {
  const defaultOpts = {
    renderMode: "full", // Determines if we are rendering a fragment or full page.
    // Valid values: 'full', 'fragment'
    html: true, // Enable HTML tags in source
    allowFileProtocol: false,
    sanitize: true, // Enable or disable sanitization
    sanitizeAllowUnknownProtocols: true,
    sanitizeAllowSelfClose: true,
    breaks: false, // Convert `\n` in paragraphs into `<br>`
    handleFrontMatter: true, // Determines if Front Matter content should be parsed
    useDefaultEmoji: false, // Use `markdown-it-emoji`
    useGitHubHeadings: false,
    plugins: [],
    useTaskCheckbox: true,
    taskCheckboxDisabled: true,
    taskCheckboxDivWrap: false,
    transformImageLinks: true, // Attempt to resolve image urls
    transformNonFqdnLinks: true, // Attempt to resolve non-FQDN links
    rootDomain: "", // The root URL that should be used for the above 'transform' options
    filePath: "", // The path to the file where this markdown is generated from,
    disableMode: "none", // The level of disabling that should be done on the output.
    // Provides helpful defaults to control how much or how little is disabled:
    // - none: Nothing is disabled
    // - strict: Everything possible is disabled, except what is otherwise needed
  };
  const opts = { ...defaultOpts, ...givenOpts };
  const key = parserKey(opts, math);
  const md = parserFor(key, opts, math);
  const env = math && key !== null ? { math: math.placeholder } : undefined;
  const text = opts.handleFrontMatter ? withFrontMatter(md, content, env) : content;
  const rendered = md.render(text, env);
  if (!opts.sanitize) return rendered;
  sanitizer ??= require("dompurify");
  return sanitizer.sanitize(rendered, {
    ALLOW_UNKNOWN_PROTOCOLS: opts.sanitizeAllowUnknownProtocols,
    ALLOW_SELF_CLOSE_IN_ATTR: opts.sanitizeAllowSelfClose,
  });
}

/**
 * @public
 * @status public
 *
 * @memberof lumine.tools.markdown
 * @desc Check whether Markdown might contain an equation before scheduling asynchronous work.
 * @param {String} source - Markdown input.
 * @returns {Boolean} False when the synchronous renderer is sufficient.
 */
function mayContainMath(source) {
  return source.includes("$") || /\\[([]|(?:`{3}|~{3})[ \t]*math(?:\s|$)/i.test(source);
}

/**
 * @public
 * @status public
 *
 * @memberof lumine.tools.markdown
 * @desc Create math extensions for one Markdown parse. Install markdownIt or marked, then await apply on the sanitized fragment.
 * @returns {Object} Parser extensions, a hasMath flag and apply(fragment, options). The optional onPending(firstPlaceholder, count) callback identifies the start of pending math. Return a function from it to receive (nextPlaceholder, readyCount) as consecutive equations become available. Pass a signal to cancel. The checkHTML callback receives each generated formula before insertion. A host that reconciles existing elements can return true from deferSVG(wrapper, svg) to take responsibility for inserting that sanitized SVG.
 */
function createMathRenderer() {
  return require("./markdown/math").createRenderer();
}

/**
 * @public
 * @status public
 *
 * @memberof lumine.tools.markdown
 * @alias renderAsync
 * @desc Render Markdown with optional asynchronous equation conversion. Accepts the same options as render.
 * @param {String} content - Markdown source.
 * @param {Object} [options] - Markdown rendering options.
 * @param {Boolean} [options.math=false] - Convert delimited TeX and math fences to portable SVG.
 * @param {AbortSignal} [options.signal] - Cancel a superseded render.
 * @returns {Promise<String>} Rendered HTML.
 */
async function renderMarkdownAsync(content, options = {}) {
  const { signal } = options;
  signal?.throwIfAborted();
  if (!options.math || !mayContainMath(content)) return renderMarkdown(content, options);
  const math = require("./markdown/math").createDocument();
  const html = renderSource(content, options, math);
  signal?.throwIfAborted();
  if (!math.hasMath) return html;
  const template = document.createElement("template");
  template.innerHTML = html;
  await math.apply(template.content, { signal });
  signal?.throwIfAborted();
  return template.innerHTML;
}

/**
 * @public
 * @status public
 *
 * @memberof lumine.tools.markdown
 * @desc Return selected text with the TeX source of selected equations in place of their SVG paths.
 * @param {Selection} selection - A browser selection from the host document.
 * @returns {String} Selected prose and delimited equations.
 */
function getSelectionText(selection) {
  if (!selection?.rangeCount || selection.isCollapsed) return selection?.toString() ?? "";
  return require("./markdown/selection")(selection);
}

/**
 * @public
 * @status public
 *
 * @function applySyntaxHighlighting
 * @memberof lumine.tools.markdown
 * @async
 * @desc Uses Lumine's built-in Syntax Highlighting system to apply the same syntax
 * highlighting to code blocks within markdown. Modifies the existing object passed.
 * @param {Element|DocumentFragment} content - The HTML Node/Fragment to apply syntax highlighting on.
 * Will modify the original object.
 * @param {Object} [givenOpts={}] - Optional Arguments:
 * @param {Function|null} [givenOpts.syntaxScopeNameFunc=null] - A function that can be called with
 * any given language ID from a code block scope, and returns the grammar source id
 * that should be used to perform syntax highlighting.
 * @param {String} [givenOpts.renderMode="full"] - Whether we are rendering a document fragment
 * or a full document. Valid values: "full", "fragment".
 * @param {Object|null} [givenOpts.grammar=null] - The grammar of the source file. Carryover from
 * original `markdown-preview` functionality.
 * @param {Boolean} [givenOpts.autoWidth=false] - Whether the editors standing in for code
 * blocks size themselves to their longest line ("fragment" mode only). A code block
 * otherwise takes the width its container gives it, which is nothing at all when the
 * container is sized by its content — a tooltip, a popover. Pass true there.
 */
function applySyntaxHighlighting(content, givenOpts = {}) {
  const defaultOpts = {
    syntaxScopeNameFunc: null, // Function used to resolve codeblock fences language id
    // to a Lumine Grammar source. Should be a function that takes the declared scope and returns a source,
    grammar: null,
    renderMode: "full", // Just like in `renderMarkdown` this can be full or fragment
    autoWidth: false, // Whether a code block reports its own width to the layout
  };

  const opts = { ...defaultOpts, ...givenOpts };

  const scopeForFenceName = (fence) => {
    if (typeof opts.syntaxScopeNameFunc == "function") {
      return opts.syntaxScopeNameFunc(fence);
    } else {
      // We could build one in, or just return default
      return "text.plain";
    }
  };

  let defaultLanguage;
  const fontFamily = lumine.config.get("editor.fontFamily");

  if ((opts.grammar != null ? opts.grammar.scopeName : undefined) === "source.litcoffee") {
    // This behavior is carried over from `markdown-preview` but it's purpose and need
    // is not fully understood.
    defaultLanguage = "coffee";
  } else {
    defaultLanguage = "text";
  }

  if (fontFamily) {
    for (const codeElement of content.querySelectorAll("code")) {
      codeElement.style.fontFamily = fontFamily;
    }
  }

  const renderAsEditor = opts.renderMode === "fragment";

  const promises = [];
  for (const preElement of content.querySelectorAll("pre")) {
    const codeBlock = preElement.firstElementChild ?? preElement;
    const className = codeBlock.getAttribute("class");
    const fenceName = className != null ? className.replace(/^language-/, "") : defaultLanguage;

    const editor = lumine.workspace.buildTextEditor({
      readOnly: true,
      keyboardInputEnabled: false,
      autoWidth: opts.autoWidth,
    });

    preElement.classList.add("editor-colors", `lang-${fenceName}`);
    editor.setText(codeBlock.textContent.replace(/\r?\n$/, ""), { bypassReadOnly: true });
    lumine.grammars.assignLanguageMode(editor, scopeForFenceName(fenceName));
    editor.setVisible(true);

    if (renderAsEditor) {
      const editorElement = editor.getElement();
      editorElement.setUpdatedSynchronously(true);
      preElement.parentNode.insertBefore(editorElement, preElement);
      promises.push(makeLumineEditorNonInteractive(editorElement, preElement));
    } else {
      promises.push(convertLumineEditorToStandardElement(editor, preElement));
    }
  }
  return Promise.all(promises);
}

/**
 * @public
 * @status public
 *
 * @function convertToDOM
 * @memberof lumine.tools.markdown
 * @desc Parse an HTML string into a detached DocumentFragment.
 * This should be done if you need access to APIs available on the DOM itself.
 * @param {String} content - The HTML String.
 * @returns {DocumentFragment} The parsed fragment. This function does not sanitize HTML.
 */
function convertToDOM(content) {
  const template = document.createElement("template");
  template.innerHTML = content;
  const fragment = template.content.cloneNode(true);
  return fragment;
}

function makeLumineEditorNonInteractive(editorElement, preElement) {
  preElement.remove();
  editorElement.setAttributeNode(document.createAttribute("gutter-hidden")); // Hide gutter
  editorElement.removeAttribute("tabindex"); // Make read-only
  editorElement.classList.add("non-interactive"); // Render no caret

  // A stand-in for a `<pre>` does not take the mouse either. Left alone, a
  // drag across it starts a selection in an editor the reader cannot type in
  // or copy from; suppressed, the drag selects the text natively, the way it
  // reads on the page. Capture, so the component's own handler on the content
  // element never sees the event.
  editorElement.addEventListener("mousedown", (event) => event.stopPropagation(), true);

  // Remove line decorations from code blocks.
  for (const cursorLineDecoration of editorElement.getModel().cursorLineDecorations) {
    cursorLineDecoration.destroy();
  }
}

async function convertLumineEditorToStandardElement(editor, preElement) {
  const preWasHidden = preElement.hidden;
  preElement.hidden = true;
  try {
    const lines = await renderEditorLines(editor);
    if (lines) preElement.replaceChildren(lines);
  } finally {
    preElement.hidden = preWasHidden;
    if (!editor.isDestroyed()) editor.destroy();
  }
}

module.exports = {
  render: renderMarkdown,
  renderAsync: renderMarkdownAsync,
  mayContainMath,
  createMathRenderer,
  getSelectionText,
  applySyntaxHighlighting,
  convertToDOM,
};
