const path = require("path");
const fs = require("fs");
const { pathToFileURL } = require("url");
const MarkdownIt = require("markdown-it");

// Helper Markdown Components
const mdComponents = {
  deps: {
    domPurify: null,
    yaml: null,
    markdownItEmoji: null,
  },
  // Regex Declarations
  reg: {
    localLinks: {
      currentDir: new RegExp(/^\.\//),
      rootDir: new RegExp(/^\//),
    },
    globalLinks: {
      base64: new RegExp(/^data:image\/.*;base64/, "i"),
    },
  },
};

function addGitHubHeadingLinks(markdown) {
  const sluggerModule = require("github-slugger");
  const slugger = new (sluggerModule.default ?? sluggerModule)();
  let Token;
  markdown.core.ruler.push("github_heading_links", (state) => {
    Token = state.Token;
  });

  markdown.renderer.rules.heading_open = (tokens, index, options, env, renderer) => {
    const children = tokens[index + 1].children;
    if (children?.length) {
      // Slug emoji aliases and preserve the spacing between rendered text fragments.
      const inline = children.map((token) =>
        token.type === "emoji" ? { ...token, content: token.markup } : token,
      );
      const text = renderer
        .renderInline(inline, options, env)
        .split(/<[^>]+>/)
        .map((fragment) => fragment.trim())
        .filter(Boolean)
        .join(" ")
        .replace(/&[a-z#][a-z0-9]{1,31};/gi, (entity) => markdown.utils.unescapeAll(entity))
        .replace(/[<>]/g, "");
      const slug = slugger.slug(text);
      const link = new Token("link_open", "a", 1);
      // Prefix the id so it survives DOMPurify. GitHub links keep the bare fragment.
      link.attrSet("id", `user-content-${slug}`);
      link.attrSet("class", "anchor");
      link.attrSet("href", `#${slug}`);
      link.attrSet("aria-hidden", "true");
      children.unshift(link, new Token("link_close", "a", -1));
    }

    return renderer.renderToken(tokens, index, options);
  };
}

function parseFrontMatter(content) {
  const opening = /^\uFEFF?---(?:(yaml|yml|json))?[ \t]*\r?\n/.exec(content);
  if (!opening) return { content, data: null };
  const remainder = content.slice(opening[0].length);
  const closing = /^(?:---|\.\.\.)[ \t]*(?:\r?\n|$)/m.exec(remainder);
  if (!closing) return { content, data: null };

  const source = remainder.slice(0, closing.index);
  let data;
  if (opening[1] === "json") {
    data = source.trim() ? JSON.parse(source) : null;
  } else {
    mdComponents.deps.yaml ??= require("yaml");
    data = mdComponents.deps.yaml.parse(source);
  }
  return { content: remainder.slice(closing.index + closing[0].length), data };
}

function addTaskListCheckboxes(markdown, { taskCheckboxDisabled, taskCheckboxDivWrap }) {
  markdown.core.ruler.after("inline", "task_list_checkboxes", ({ tokens, Token }) => {
    const makeToken = (type, tag, nesting, attrs = null) =>
      Object.assign(new Token(type, tag, nesting), { attrs });
    let nextId = 0;
    for (let index = 2; index < tokens.length; index++) {
      const inline = tokens[index];
      const item = tokens[index - 2];
      if (
        inline.type !== "inline" ||
        tokens[index - 1].type !== "paragraph_open" ||
        item.type !== "list_item_open"
      ) {
        continue;
      }
      const marker = /^\[([xX \u00a0])\][ \u00a0]/.exec(inline.content);
      if (!marker) continue;

      const id = `cbx_${nextId++}`;
      const checkbox = makeToken("checkbox_input", "input", 0, [
        ["type", "checkbox"],
        ["id", id],
      ]);
      if (marker[1].toLowerCase() === "x") checkbox.attrPush(["checked", "true"]);
      if (taskCheckboxDisabled === true) checkbox.attrPush(["disabled", "true"]);
      const children = inline.children;
      children[0].content = children[0].content.slice(3);
      children.unshift(checkbox, makeToken("label_open", "label", 1, [["for", id]]));
      children.push(makeToken("label_close", "label", -1));
      if (taskCheckboxDivWrap) {
        children.unshift(makeToken("checkbox_open", "div", 0, [["class", "checkbox"]]));
        children.push(makeToken("checkbox_close", "div", -1));
      }
      item.attrSet("class", "task-list-item");
      for (let parent = index - 3; parent >= 0; parent--) {
        if (tokens[parent].level !== item.level - 1) continue;
        tokens[parent].attrSet("class", "task-list");
        break;
      }
    }
  });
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
  // First we will setup our markdown renderer instance according to the opts provided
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

  let opts = { ...defaultOpts, ...givenOpts };

  const validateRootDomain = () => {
    return typeof opts.rootDomain === "string" && opts.rootDomain.length > 1;
  };

  const validateFilePath = () => {
    return typeof opts.filePath === "string" && opts.filePath.length > 1;
  };

  const cleanRootDomain = () => {
    // We will also remove any trailing `/` as link resolvers down the line add them in
    return opts.rootDomain.replace(".git", "").replace(/\/$/, "");
  };

  const markdownItOpts = {
    html: opts.html,
    breaks: opts.breaks,
  };

  let md = new MarkdownIt(markdownItOpts);

  // Support more image/link formats by default
  const defaultValidateLink = md.validateLink;
  md.validateLink = (url) => {
    if (defaultValidateLink(url)) {
      return true;
    }

    if (opts.allowFileProtocol && /^file:/i.test(url)) {
      return true;
    }

    if (/^data:image\/svg\+xml;/.test(url)) {
      return true;
    }

    return false;
  };

  for (const plugin of opts.plugins) {
    md.use(plugin);
  }
  if (opts.useDefaultEmoji) {
    mdComponents.deps.markdownItEmoji ??= require("markdown-it-emoji").full;
    md.use(mdComponents.deps.markdownItEmoji, {});
  }
  if (opts.useGitHubHeadings) {
    addGitHubHeadingLinks(md);
  }
  if (opts.useTaskCheckbox) {
    addTaskListCheckboxes(md, opts);
  }
  if (opts.transformImageLinks && (validateRootDomain() || validateFilePath())) {
    // Here we will take any links for images provided in the content, and do
    // our best to ensure they can accurately resolve.
    const defaultImageRenderer = md.renderer.rules.image; // We want to keep access to this

    const hasRootDomain = validateRootDomain();
    const hasFilePath = validateFilePath();
    const hasGitHubRoot = hasRootDomain && opts.rootDomain.includes("github.");

    const isFile = (filePath) => {
      try {
        return fs.statSync(filePath).isFile();
      } catch {
        return false;
      }
    };

    const resolveLocalImage = (source) => {
      if (!hasFilePath) return null;

      if (mdComponents.reg.localLinks.rootDir.test(source)) {
        if (isFile(source)) return pathToFileURL(source).href;

        const [rootDirectory] = lumine.project.relativizePath(opts.filePath);
        if (!rootDirectory) return null;

        const candidate = path.join(
          rootDirectory,
          source.replace(mdComponents.reg.localLinks.rootDir, ""),
        );
        return isFile(candidate) ? pathToFileURL(candidate).href : null;
      }

      const candidate = path.resolve(
        path.dirname(opts.filePath),
        source.replace(mdComponents.reg.localLinks.currentDir, ""),
      );
      return isFile(candidate) ? pathToFileURL(candidate).href : null;
    };

    const resolveRemoteImage = (source) => {
      if (!hasRootDomain) return null;

      const relativeSource = source
        .replace(mdComponents.reg.localLinks.currentDir, "")
        .replace(mdComponents.reg.localLinks.rootDir, "");
      if (hasGitHubRoot) {
        return `${cleanRootDomain()}/raw/HEAD/${relativeSource}`;
      }
      return `${cleanRootDomain()}/${relativeSource}`;
    };

    md.renderer.rules.image = (tokens, idx, options, env, self) => {
      const token = tokens[idx];
      const source = token.attrGet("src");
      const isRelative =
        !source.startsWith("http") && !mdComponents.reg.globalLinks.base64.test(source);

      if (isRelative) {
        token.attrSet("src", resolveLocalImage(source) ?? resolveRemoteImage(source) ?? source);
      } else if (source.startsWith("https://github.com") && source.includes("/blob/")) {
        token.attrSet("src", source.replace("/blob/", "/raw/"));
      }

      // pass token to default renderer
      return defaultImageRenderer(tokens, idx, options, env, self);
    };
  }
  if (validateRootDomain() && opts.transformNonFqdnLinks) {
    md.core.ruler.after("inline", "fix-links", (state) => {
      state.tokens.forEach((blockToken) => {
        if (blockToken.type === "inline" && blockToken.children) {
          blockToken.children.forEach((token) => {
            if (token.type === "link_open") {
              token.attrs.forEach((attr) => {
                if (attr[0] === "href") {
                  let link = attr[1];

                  if (
                    opts.transformNonFqdnLinks &&
                    mdComponents.reg.localLinks.currentDir.test(link)
                  ) {
                    attr[1] = `${cleanRootDomain()}/blob/HEAD/${link.replace(mdComponents.reg.localLinks.currentDir, "")}`;
                  } else if (
                    opts.transformNonFqdnLinks &&
                    mdComponents.reg.localLinks.rootDir.test(link)
                  ) {
                    attr[1] = `${cleanRootDomain()}/blob/HEAD/${link.replace(mdComponents.reg.localLinks.rootDir, "")}`;
                  } else if (
                    opts.transformNonFqdnLinks &&
                    !link.startsWith("http") &&
                    !link.startsWith("#")
                  ) {
                    attr[1] = `${cleanRootDomain()}/blob/HEAD/${link.replace(".git", "")}`;
                  }
                }
              });
            }
          });
        }
      });
    });
  }

  // Here we can add some simple additions that make code highlighting possible later on,
  // but doesn't actually perform any code highlighting.
  md.options.highlight = function (str, lang) {
    return `<pre><code class="language-${lang}">${md.utils.escapeHtml(str)}</code></pre>`;
  };

  // Process disables
  if (opts.disableMode === "strict") {
    // Easy Disable
    md.disable("lheading");

    // Disable Code Blocks
    md.renderer.rules.code_block = (tokens, idx, _options, _env, _self) => {
      if (tokens[idx].type === "code_block") {
        return "";
      }
    };

    // Disable Code Fences
    md.renderer.rules.fence = (tokens, idx, _options, _env, _self) => {
      if (tokens[idx].type === "fence") {
        return "";
      }
    };

    // Disable Images
    md.renderer.rules.image = (tokens, idx, _options, _env, _self) => {
      // Double check this is an image
      if (tokens[idx].type === "image") {
        return "";
      }
    };

    // Only support line breaks in HTML that's inline
    md.inline.ruler.before("html_inline", "only_allow_line_breaks", (state) => {
      // Determine how to best handle this to only allow line breaks. Research needed
      if (state.src.charAt(state.pos) === "<") {
        // We only want to act once on the beginning of the inline element
        // Then confirm if it's the item we expect
        const textAfterPending = state.src.replace(state.pending, "");
        const match = textAfterPending.match(/^<br\s*\/?>/);
        if (match) {
          // We define breakline as a custom Token Type
          let token = state.push("html_inline", "breakline", 0);
          token.content = "<br>";
          state.pos += match[0].length;
          return true;
        }
      }
    });

    // Disable Heading
    md.block.ruler.before("heading", "strip_heading", (state, startLine, _endLine) => {
      let pos = state.bMarks[startLine] + state.tShift[startLine];

      if (state.src.charAt(pos) === "#") {
        let max = state.eMarks[startLine];

        const isSpace = () => {
          let code = state.src.charCodeAt(pos);
          switch (code) {
            case 0x09:
            case 0x20:
              return true;
          }
          return false;
        };

        let level = 1;

        let ch = state.src.charAt(++pos);
        while (ch === "#" && pos < max && level <= 6) {
          level++;
          ch = state.src.charAt(++pos);
        }

        if (level > 6 || (pos < max && !isSpace())) {
          return false;
        }
        // Now that we are confident we are within a heading, lets strip it
        state.pos += level;
        state.line = startLine + 1;
        return true;
      }
    });

    const stripAllTokensTill = (tokens, initIdx, endType) => {
      // This function will loop a given set of tokens, stripping them of all data
      // (converting them to empty text tokens)
      // until the specified token is reached. Which it will also strip to text,
      // then return
      let idx = initIdx;
      while (idx < tokens.length) {
        tokens[idx].type = "text";
        tokens[idx].content = "";

        if (tokens[idx].type == endType) {
          break;
        }

        idx++;
      }
      return;
    };

    // Disable blockquotes
    md.renderer.rules.blockquote_open = (tokens, idx, _options, _env, _self) => {
      stripAllTokensTill(tokens, idx, "blockquote_close");
      return "";
    };

    // Disable Bullet lists
    md.renderer.rules.bullet_list_open = (tokens, idx, _options, _env, _self) => {
      stripAllTokensTill(tokens, idx, "bullet_list_close");
      return "";
    };

    // Disable Ordered lists
    md.renderer.rules.ordered_list_open = (tokens, idx, _options, _env, _self) => {
      stripAllTokensTill(tokens, idx, "ordered_list_close");
      return "";
    };

    // Ensure that only breaklines are supported as inline raw HTML
    md.renderer.rules.html_inline = (tokens, idx, _options, _env, _self) => {
      if (tokens[idx].type === "html_inline") {
        // Here we can build an allow list of inline HTML elements to keep.
        if (tokens[idx].tag !== "breakline") {
          return "";
        } else {
          return tokens[idx].content;
        }
      }
    };

    // Ensure nothing is supported as block HTML
    md.renderer.rules.html_block = (tokens, idx, _options, _env, _self) => {
      if (tokens[idx].type === "html_block") {
        return "";
      }
    };
  }

  let textContent;

  if (opts.handleFrontMatter) {
    const { content: body, data } = parseFrontMatter(content);
    const vars = data?.vars;
    const ancestors = new Set();

    const renderYamlTable = (variables) => {
      if (variables == null || typeof variables !== "object") {
        return "";
      }
      if (ancestors.has(variables)) throw new SyntaxError("Front matter contains cyclic variables");
      ancestors.add(variables);

      const entries = Object.entries(variables);

      if (!entries.length) {
        ancestors.delete(variables);
        return "";
      }

      const markdownRows = [
        entries.map((entry) => entry[0]),
        entries.map((_entry) => "--"),
        entries.map((entry) => {
          if (entry[1] !== null && typeof entry[1] === "object" && !Array.isArray(entry[1])) {
            // Remove all newlines, or they ruin formatting of parent table
            return md.render(renderYamlTable(entry[1])).replace(/\n/g, "");
          } else {
            return entry[1];
          }
        }),
      ];

      ancestors.delete(variables);
      return markdownRows.map((row) => "| " + row.join(" | ") + " |").join("\n") + "\n";
    };

    textContent = renderYamlTable(vars) + "\n" + body;
  } else {
    textContent = content;
  }

  let rendered = md.render(textContent);

  if (opts.sanitize) {
    mdComponents.deps.domPurify ??= require("dompurify");

    rendered = mdComponents.deps.domPurify.sanitize(rendered, {
      ALLOW_UNKNOWN_PROTOCOLS: opts.sanitizeAllowUnknownProtocols,
      ALLOW_SELF_CLOSE_IN_ATTR: opts.sanitizeAllowSelfClose,
    });
  }

  return rendered;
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

function convertLumineEditorToStandardElement(editor, preElement) {
  return new Promise((resolve) => {
    const controller = new AbortController();
    const preWasHidden = preElement.hidden;
    let destroySubscription;
    let finished = false;
    preElement.hidden = true;

    const finish = (copyLines) => {
      // Grammar settlement and editor destruction can race. Exactly one path
      // owns the DOM replacement and the temporary editor's cleanup.
      if (finished) return;
      finished = true;
      destroySubscription?.dispose();
      controller.abort();

      try {
        if (copyLines && !editor.isDestroyed()) {
          // Build from the display model rather than the editor DOM. A public
          // HTMLFragment may still be detached, in which case the component
          // deliberately does not render.
          editor.update({ unwrappedLineLengthLimit: Infinity });
          editor.displayLayer.clearSpatialIndex();
          const replacement = document.createDocumentFragment();
          for (let row = 0; row < editor.getScreenLineCount(); row++) {
            const line = document.createElement("div");
            line.className = "line";
            const openScopes = [];
            const scopeElements = [line];

            for (const token of editor.tokensForScreenRow(row)) {
              let sharedScopeCount = 0;
              while (
                sharedScopeCount < openScopes.length &&
                sharedScopeCount < token.scopes.length &&
                openScopes[sharedScopeCount] === token.scopes[sharedScopeCount]
              ) {
                sharedScopeCount++;
              }
              openScopes.length = sharedScopeCount;
              scopeElements.length = sharedScopeCount + 1;

              for (let index = sharedScopeCount; index < token.scopes.length; index++) {
                const span = document.createElement("span");
                span.className = token.scopes[index];
                scopeElements[scopeElements.length - 1].appendChild(span);
                openScopes.push(token.scopes[index]);
                scopeElements.push(span);
              }
              scopeElements[scopeElements.length - 1].appendChild(
                document.createTextNode(token.text),
              );
            }
            replacement.appendChild(line);
          }
          preElement.replaceChildren(replacement);
        }
      } catch {
        // Keep the Markdown renderer's original code element when parsing,
        // rendering, or extracting rendered lines fails.
      }

      preElement.hidden = preWasHidden;
      try {
        if (!editor.isDestroyed()) editor.destroy();
      } catch {
        // The source code is already preserved in the original pre element.
      }
      resolve();
    };

    destroySubscription = editor.onDidDestroy(() => finish(false));
    Promise.resolve()
      .then(() => editor.whenGrammarSettled({ signal: controller.signal }))
      .then(
        (settled) => finish(settled),
        () => finish(false),
      );
  });
}

module.exports = {
  render: renderMarkdown,
  applySyntaxHighlighting,
  convertToDOM,
};
