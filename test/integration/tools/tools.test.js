const { describe, it, beforeEach, afterEach } = require("node:test");
const assert = require("node:assert/strict");
const dedent = require("dedent");
const path = require("path");
const TextEditor = require("../../../src/editor/text-editor");

describe("Renders Markdown", () => {
  it("reuses strict description rules separately from ordinary Markdown", (t) => {
    const render = t.mock.method(require("markdown-it").prototype, "render");
    const md = lumine.tools.markdown;
    const strict = { disableMode: "strict", useTaskCheckbox: false };
    const source = "# heading\n\nText<br>ok\n\n- hidden\n\n![alt](image.png)";
    const first = md.render(source, strict);
    const second = md.render("Normal **text**<br/>here\n\n> hidden", strict);
    const ordinary = md.render(source, { useTaskCheckbox: false });
    const ordinaryAgain = md.render(source, { useTaskCheckbox: false });
    const calls = render.mock.calls;
    assert.ok(calls[0].this === calls[1].this, "reuse strict rules");
    assert.ok(calls[2].this === calls[3].this, "reuse normal rules");
    assert.ok(calls[0].this !== calls[2].this, "independent rule sets");
    assert.doesNotMatch(first, /heading|hidden|image\.png/);
    assert.match(first, /Text<br>ok/);
    assert.match(second, /Normal <strong>text<\/strong><br>here/);
    assert.doesNotMatch(second, /hidden/);
    assert.match(ordinary, /<h1>heading/);
    assert.match(ordinary, /image\.png/);
    assert.equal(ordinaryAgain, ordinary);
    const custom = md.render("**bold**", {
      ...strict,
      plugins: [
        (parser) => {
          parser.renderer.rules.strong_open = () => "<em>";
          parser.renderer.rules.strong_close = () => "</em>";
        },
      ],
    });
    assert.match(custom, /<em>bold<\/em>/);
    assert.match(md.render("**bold**", strict), /<strong>bold<\/strong>/);
  });

  it("reuses loaded Markdown tools but checks every cell with its own options", (t) => {
    const tools = require.cache[require.resolve("../../../src/tools/tools")];
    const markdown = lumine.tools.markdown;
    const source = require.cache[require.resolve("../../../src/tools/markdown")];
    assert.ok(source.exports === markdown, "public tools use this renderer");
    const sanitizer = require("dompurify");
    markdown.render("warm up");
    const checks = t.mock.method(sanitizer, "sanitize");
    const imports = [tools, source].map((owner) => t.mock.method(owner, "require"));
    for (let i = 0; i < 20; i++) {
      const row = "Row " + i + " <strong onclick='unsafe()'>label</strong>";
      assert.equal(lumine.tools.markdown.mayContainMath(row), false);
      const html = lumine.tools.markdown.render(row, { breaks: true, html: i % 2 === 0 });
      assert.ok(html.includes("Row " + i + " "));
      if (i % 2 === 0) {
        assert.match(html, /<strong>label<\/strong>/);
        assert.doesNotMatch(html, /onclick/);
      } else {
        assert.match(html, /&lt;strong/);
      }
    }
    assert.equal(checks.mock.callCount(), 20);
    const repeated = imports
      .flatMap((entry) => entry.mock.calls.map((call) => call.arguments[0]))
      .filter((id) => id === "dompurify" || id === "./markdown");
    assert.deepEqual(repeated, []);
  });

  it("reuses ordinary parsers without retaining document state or relaxing sanitization", (t) => {
    const render = t.mock.method(require("markdown-it").prototype, "render");
    const md = lumine.tools.markdown;
    const source = "- [ ] task\n\n<img src=x onerror=bad()>";
    const first = md.render(source, { sanitize: false });
    assert.ok(first.includes("onerror"));
    const second = md.render(source);
    assert.ok(!second.includes("onerror"));
    assert.match(first, /id="cbx_0"/);
    assert.match(second, /id="cbx_0"/);
    assert.ok(
      render.mock.calls[0].this === render.mock.calls[1].this,
      "Reuse the parser for different sanitizer options",
    );
    assert.ok(md.render(source, { html: false }).includes("&lt;img"));
    assert.ok(!md.render(source, { useTaskCheckbox: false }).includes("cbx_"));
    assert.ok(md.render("a\nb", { breaks: true }).includes("<br>"));
    assert.ok(!md.render("a\nb").includes("<br>"));
    assert.ok(!md.render(source).includes("onerror"));
  });

  it("keeps overlapping math parses, custom plugins and literal code independent", async (t) => {
    const md = lumine.tools.markdown;
    const render = t.mock.method(require("markdown-it").prototype, "render");
    const first = md.renderAsync("First $x$ and `$literal$`", { math: true });
    const second = md.renderAsync("Second $y$\n\n```math\nz\n```", { math: true });
    assert.ok(
      render.mock.calls[0].this === render.mock.calls[1].this,
      "Reuse math rules across calls",
    );
    const third = md.renderAsync("$a$\n\n`literal`", {
      math: true,
      plugins: [
        (parser) => {
          parser.renderer.rules.code_inline = () => "<em>plugin</em>";
        },
      ],
    });
    const [a, b, c] = await Promise.all([first, second, third]);
    const formulas = (html) =>
      Array.from(md.convertToDOM(html).querySelectorAll("[data-tex]"), (el) => el.dataset.tex);
    assert.deepEqual(formulas(a), ["x"]);
    assert.ok(a.includes("<code>$literal$</code>"));
    assert.deepEqual(formulas(b), ["y", "z"]);
    assert.deepEqual(formulas(c), ["a"]);
    assert.ok(c.includes("<em>plugin</em>"));
    assert.equal(md.render("$x$"), "<p>$x$</p>\n");
    assert.ok(
      (await md.renderAsync("$z$ and `literal`", { math: true })).includes("<code>literal</code>"),
    );
  });
  for (const block of [
    "> quote\n>\n> > nested",
    "- first\n  - nested\n- last",
    "1. first\n2. last",
  ]) {
    it(
      "keeps the paragraph after a suppressed block in strict mode: " + JSON.stringify(block),
      () => {
        const output = lumine.tools.markdown.render("Before\n\n" + block + "\n\n**After**", {
          disableMode: "strict",
        });
        assert.equal(output, "<p>Before</p>\n<p><strong>After</strong></p>\n");
      },
    );
  }

  it("recognizes a permitted line break after formatted text", () => {
    const output = lumine.tools.markdown.render("**Before**<br/>After", { disableMode: "strict" });
    assert.equal(output, "<p><strong>Before</strong><br>After</p>\n");
  });

  describe("properly when given no opts", () => {
    it("handles bold", () => {
      assert.equal(
        lumine.tools.markdown.render("**Hello World**"),
        "<p><strong>Hello World</strong></p>\n",
      );
    });
  });

  it(`escapes HTML in code blocks properly`, () => {
    let input = dedent`
    Lorem ipsum dolor.

    \`\`\`html
    <p>sit amet</p>
    \`\`\`
    `;

    let expected = dedent`
    <p>Lorem ipsum dolor.</p>
    <pre><code class="language-html">&lt;p&gt;sit amet&lt;/p&gt;
    </code></pre>
    `;

    assert.equal(lumine.tools.markdown.render(input).trim(), expected);
  });

  describe("Markdown-it plugins", () => {
    const renderInlineCode = (markdown) => {
      markdown.renderer.rules.code_inline = () => '<strong onclick="example()">Plugin</strong>';
    };

    it("installs plugins for a single render call", () => {
      assert.equal(
        lumine.tools.markdown.render("`code`", { plugins: [renderInlineCode] }),
        "<p><strong>Plugin</strong></p>\n",
      );
      assert.equal(lumine.tools.markdown.render("`code`"), "<p><code>code</code></p>\n");
    });

    it("applies the configured sanitizer to plugin output", () => {
      const options = { plugins: [renderInlineCode] };
      assert.ok(
        lumine.tools.markdown
          .render("`code`", { ...options, sanitize: false })
          .includes('onclick="example()"'),
      );
      assert.ok(!lumine.tools.markdown.render("`code`", options).includes("onclick"));
    });
  });

  describe("front matter", () => {
    it("renders YAML variables and preserves the document body", () => {
      const output = lumine.tools.markdown.render("---\nvars:\n  title: Hello\n---\n**Body**");
      assert.ok(output.includes("<th>title</th>"));
      assert.ok(output.includes("<td>Hello</td>"));
      assert.ok(output.includes("<strong>Body</strong>"));
    });

    it("accepts JSON data and CRLF delimiters", () => {
      const output = lumine.tools.markdown.render('---json\r\n{"vars":{"count":2}}\r\n---\r\nBody');
      assert.ok(output.includes("<td>2</td>"));
      assert.ok(output.includes("<p>Body</p>"));
    });

    it("handles empty data and null variables", () => {
      assert.equal(lumine.tools.markdown.render("---\n---\nBody"), "<p>Body</p>\n");
      assert.equal(lumine.tools.markdown.render("---\nvars: null\n...\nBody"), "<p>Body</p>\n");
      const output = lumine.tools.markdown.render("---yaml\nvars:\n  empty: null\n---\nBody");
      assert.ok(output.includes("<th>empty</th>"));
      assert.ok(output.includes("<p>Body</p>"));
    });

    for (const language of ["javascript", "js"]) {
      it(`does not execute ${language} front matter`, (t) => {
        const execute = t.mock.fn();
        window.frontMatterExecutionProbe = execute;
        try {
          const output = lumine.tools.markdown.render(
            `---${language}\n(window.frontMatterExecutionProbe(), {vars:{title:123}})\n---\nBody`,
          );
          assert.equal(execute.mock.callCount(), 0);
          assert.ok(output.includes("Body"));
        } finally {
          delete window.frontMatterExecutionProbe;
        }
      });
    }

    it("leaves incomplete delimiters and disabled parsing as Markdown", () => {
      const source = "---\nvars: title\nBody";
      const output = lumine.tools.markdown.render(source);
      assert.ok(output.includes("vars: title"));
      assert.ok(output.includes("Body"));
      assert.ok(
        lumine.tools.markdown
          .render("---\nvars: title\n---\nBody", {
            handleFrontMatter: false,
          })
          .includes("vars: title"),
      );
    });

    it("rejects recursive YAML variables without recursing indefinitely", () => {
      assert.throws(
        () => lumine.tools.markdown.render("---\nvars: &vars\n  loop: *vars\n---\nBody"),
        (error) =>
          error instanceof SyntaxError &&
          error.message === "Front matter contains cyclic variables",
      );
    });
  });

  describe("transforms links correctly", () => {
    it("requires an explicit opt-in for Markdown file URLs on each render", () => {
      const source = "[Document](file:///tmp/document.md)";
      for (const allowFileProtocol of [false, true, false]) {
        const output = lumine.tools.markdown.render(source, { allowFileProtocol });
        assert.equal(
          output,
          allowFileProtocol
            ? '<p><a href="file:///tmp/document.md">Document</a></p>\n'
            : `<p>${source}</p>\n`,
        );
      }
      assert.equal(lumine.tools.markdown.render(source), `<p>${source}</p>\n`);
    });

    it("retains the sanitizer's protocol policy when file URL parsing is enabled", () => {
      assert.equal(
        lumine.tools.markdown.render("[Document](file:///tmp/document.md)", {
          allowFileProtocol: true,
          sanitizeAllowUnknownProtocols: false,
        }),
        "<p><a>Document</a></p>\n",
      );
      for (const destination of ["javascript:alert%281%29", "data:text/html,unsafe"]) {
        assert.ok(
          !lumine.tools.markdown
            .render(`[Unsafe](${destination})`, {
              allowFileProtocol: true,
            })
            .includes("<a"),
        );
      }
    });

    it("makes no changes to a fqdn link", () => {
      assert.equal(
        lumine.tools.markdown.render("[Hello World](https://github.com)"),
        '<p><a href="https://github.com">Hello World</a></p>\n',
      );
    });
    it("resolves incomplete local links", () => {
      assert.equal(
        lumine.tools.markdown.render("[Hello](./readme.md)", {
          rootDomain: "https://github.com/lumine-code/lumine",
        }),
        '<p><a href="https://github.com/lumine-code/lumine/blob/HEAD/readme.md">Hello</a></p>\n',
      );
    });
    it("resolves incomplete root links", () => {
      assert.equal(
        lumine.tools.markdown.render("[Hello](/readme.md)", {
          rootDomain: "https://github.com/lumine-code/lumine",
        }),
        '<p><a href="https://github.com/lumine-code/lumine/blob/HEAD/readme.md">Hello</a></p>\n',
      );
    });
    it("preserves in-page fragment links", () => {
      assert.equal(
        lumine.tools.markdown.render("[Install](#install)", {
          rootDomain: "https://github.com/lumine-code/lumine",
        }),
        '<p><a href="#install">Install</a></p>\n',
      );
    });
    it("still rewrites relative links that contain a fragment", () => {
      assert.equal(
        lumine.tools.markdown.render("[Install](./README.md#install)", {
          rootDomain: "https://github.com/lumine-code/lumine",
        }),
        '<p><a href="https://github.com/lumine-code/lumine/blob/HEAD/README.md#install">Install</a></p>\n',
      );
    });
  });

  describe("handles GitHub headings", () => {
    it("does not add heading ids unless enabled", () => {
      const output = lumine.tools.markdown.render("## Install");
      assert.ok(!output.includes("id="));
      assert.ok(!output.includes("<a"));
    });
    it("adds a safely prefixed id while preserving the fragment href", () => {
      const output = lumine.tools.markdown.render("## Install", {
        useGitHubHeadings: true,
      });
      assert.ok(output.includes('id="user-content-install"'));
      assert.ok(output.includes('href="#install"'));
    });
    it("keeps Unicode and emoji aliases in unique anchors for each render", () => {
      const heading = "## Étude :rocket: `A&B`";
      const options = { useGitHubHeadings: true, useDefaultEmoji: true, sanitize: false };
      const output = lumine.tools.markdown.render(`${heading}\n\n${heading}`, options);
      assert.ok(
        output.includes(
          '<a id="user-content-étude-rocket-ab" class="anchor" href="#étude-rocket-ab" aria-hidden="true"></a>',
        ),
      );
      assert.ok(
        output.includes(
          '<a id="user-content-étude-rocket-ab-1" class="anchor" href="#étude-rocket-ab-1" aria-hidden="true"></a>',
        ),
      );
      assert.ok(output.includes("Étude 🚀 <code>A&amp;B</code>"));
      assert.ok(
        !lumine.tools.markdown
          .render(heading, options)
          .includes('id="user-content-étude-rocket-ab-1"'),
      );
    });
    it("does not inject heading link icons", () => {
      const output = lumine.tools.markdown.render("## Install", {
        useGitHubHeadings: true,
      });
      assert.ok(!output.includes("<svg"));
      assert.ok(!output.includes("octicon"));
    });
    it("keeps DOM-clobbering heading ids after sanitization", () => {
      const output = lumine.tools.markdown.render("## Title", {
        useGitHubHeadings: true,
        sanitize: true,
      });
      assert.ok(output.includes('id="user-content-title"'));
    });
    it("does not rewrite the heading's own fragment href when a rootDomain is set", () => {
      const output = lumine.tools.markdown.render("## Install", {
        useGitHubHeadings: true,
        rootDomain: "https://github.com/lumine-code/lumine",
      });
      assert.ok(output.includes('href="#install"'));
      assert.ok(!output.includes("blob/HEAD"));
    });
  });

  describe("renders task lists", () => {
    it("keeps label ids and task classes for nested lists and non-breaking spaces", () => {
      const output = lumine.tools.markdown.render("- [X] Done\n- [ ] Open\n  - [x]\u00a0Nested", {
        sanitize: false,
      });
      assert.equal(output.match(/<ul class="task-list">/g).length, 2);
      assert.ok(
        output.includes(
          'class="task-list-item"><input type="checkbox" id="cbx_0" checked="true" disabled="true"><label for="cbx_0"> Done</label>',
        ),
      );
      assert.ok(
        output.includes(
          'class="task-list-item"><input type="checkbox" id="cbx_1" disabled="true"><label for="cbx_1"> Open</label>',
        ),
      );
      assert.ok(
        output.includes(
          '<input type="checkbox" id="cbx_2" checked="true" disabled="true"><label for="cbx_2">\u00a0Nested</label>',
        ),
      );
    });

    it("supports wrapping the checkbox, leaving it enabled, and disabling task list rendering", () => {
      const source = "- [ ] Open";
      assert.ok(
        lumine.tools.markdown
          .render(source, {
            taskCheckboxDisabled: false,
            taskCheckboxDivWrap: true,
            sanitize: false,
          })
          .includes(
            '<div class="checkbox"><input type="checkbox" id="cbx_0"><label for="cbx_0"> Open</label></div>',
          ),
      );
      assert.ok(
        lumine.tools.markdown
          .render(source, { useTaskCheckbox: false, sanitize: false })
          .includes("<li>[ ] Open</li>"),
      );
    });
  });

  describe("transforms images correctly", () => {
    it("resolves images relative to a local Markdown file", () => {
      const readmePath = path.join(
        require("node:path").resolve(__dirname, "../../../spec"),
        "fixtures",
        "packages",
        "package-with-index",
        "index.js",
      );

      assert.equal(
        lumine.tools.markdown.render("![Local image](./index.js)", {
          filePath: readmePath,
        }),
        `<p><img src="${lumine.application.getMediaURL(readmePath)}" alt="Local image"></p>\n`,
      );
    });

    it("leaves missing local images unchanged", () => {
      const readmePath = path.join(
        require("node:path").resolve(__dirname, "../../../spec"),
        "fixtures",
        "packages",
        "package-with-index",
        "README.md",
      );

      assert.equal(
        lumine.tools.markdown.render("![Missing](./missing.png)", {
          filePath: readmePath,
        }),
        '<p><img src="./missing.png" alt="Missing"></p>\n',
      );
    });

    it("resolves images against non-GitHub root domains", () => {
      assert.equal(
        lumine.tools.markdown.render("![Remote image](./static/image.png)", {
          rootDomain: "https://example.com/packages/example",
        }),
        '<p><img src="https://example.com/packages/example/static/image.png" alt="Remote image"></p>\n',
      );
    });

    it("properly handles a standard PNG image", () => {
      assert.equal(
        lumine.tools.markdown.render("![Alt Text](/image-link.png)", {
          rootDomain: "https://github.com/lumine-code/lumine",
        }),
        '<p><img src="https://github.com/lumine-code/lumine/raw/HEAD/image-link.png" alt="Alt Text"></p>\n',
      );
    });

    it("handles 'data:image/svg+xml' images", () => {
      assert.equal(
        lumine.tools.markdown.render(
          "![Baseline icon](data:image/svg+xml;base64,SoMeBaSe64cArAcTerS+)",
        ),
        '<p><img src="data:image/svg+xml;base64,SoMeBaSe64cArAcTerS+" alt="Baseline icon"></p>\n',
      );
    });
  });
});

describe("lumine.tools.highlightText", () => {
  it("renders a literal diff including the trailing blank line", async () => {
    await lumine.packages.activatePackage("language-diff");
    const text = "+ <new> & **file**\n! changed\n- old/\n";
    const lines = await lumine.tools.highlightText(text, "source.diff");
    assert.equal(Array.from(lines.children, (line) => line.textContent).join("\n"), text);
    assert.equal(lines.querySelector("new"), null);
    assert.notEqual(lines.querySelector(".syntax--inserted"), null);
    assert.notEqual(lines.querySelector(".syntax--changed"), null);
    assert.notEqual(lines.querySelector(".syntax--deleted"), null);
  });

  it("highlights every diff line beyond the worker's initial viewport", async () => {
    await lumine.packages.activatePackage("language-diff");
    const execution = lumine.grammars.syntaxExecution;
    lumine.grammars.syntaxExecution = "worker";
    try {
      const markers = ["+", "!", "-"];
      const scopes = ["inserted", "changed", "deleted"];
      const rows = Array.from({ length: 322 }, (_, i) => `${markers[i % 3]} assets/file-${i}.png`);
      const lines = await lumine.tools.highlightText(rows.join("\n"), "source.diff");
      assert.deepEqual(
        Array.from(lines.children, (line) => line.textContent),
        rows,
      );
      const highlighted = Array.from(
        lines.children,
        (line, i) => line.querySelector(`.syntax--${scopes[i % 3]}`)?.textContent,
      );
      assert.deepEqual(highlighted, rows);
    } finally {
      lumine.grammars.syntaxExecution = execution;
    }
  });

  it("skips missing grammars and disposes pending editors on cancellation", async (t) => {
    await lumine.packages.activatePackage("language-json");
    const build = t.mock.method(lumine.workspace, "buildTextEditor");
    assert.equal(await lumine.tools.highlightText("{}", "source.unregistered"), null);
    assert.equal(build.mock.callCount(), 0);
    const neverSettled = new Promise(() => {});
    t.mock.method(TextEditor.prototype, "whenGrammarSettled", () => neverSettled);
    const controller = new AbortController();
    const pending = lumine.tools.highlightText("{}", "source.json", { signal: controller.signal });
    const editor = build.mock.calls.at(-1).result;
    controller.abort();
    assert.equal(await pending, null);
    assert.equal(editor.isDestroyed(), true);
  });
});

describe("Highlights markdown code blocks", () => {
  let container;
  const codeSource = "const first = 1;\nconst second = 2;";
  const fencedCode = `\`\`\`js\n${codeSource}\n\`\`\``;

  beforeEach(() => {
    container = document.createElement("div");
    // A box sized by what it holds — a hover tooltip, a completion's
    // documentation — which is where a code block has to report its own width.
    container.style.position = "absolute";
    container.style.width = "max-content";
    globalThis.attachToDOM(container);
  });

  afterEach(() => {
    for (const element of container.querySelectorAll("lumine-text-editor")) {
      element.getModel().destroy();
    }
    container.remove();
  });

  async function render(markdown, opts) {
    const fragment = lumine.tools.markdown.convertToDOM(lumine.tools.markdown.render(markdown));
    await lumine.tools.markdown.applySyntaxHighlighting(fragment, {
      renderMode: "fragment",
      ...opts,
    });
    container.appendChild(fragment);
    return container.querySelector("lumine-text-editor");
  }

  function startFullRender(markdown = fencedCode, { attach = true, ...options } = {}) {
    const fragment = lumine.tools.markdown.convertToDOM(lumine.tools.markdown.render(markdown));
    const preElement = fragment.querySelector("pre");
    const promise = lumine.tools.markdown.applySyntaxHighlighting(fragment, {
      renderMode: "full",
      ...options,
    });
    if (attach) container.appendChild(fragment);
    return {
      fragment,
      preElement,
      promise,
    };
  }

  it("swaps each fence for an editor that renders no caret", async () => {
    const element = await render("```js\nconst answer = 42;\n```");
    assert.equal(container.querySelector("pre"), null);
    assert.equal(element.getModel().getText(), "const answer = 42;");
    assert.equal(element.getModel().isReadOnly(), true);
    assert.equal(element.classList.contains("non-interactive"), true);
    assert.equal(getComputedStyle(element.querySelector(".cursors")).display, "none");
  });

  it("uses automatic plain text when a fence does not resolve to a grammar", async () => {
    await lumine.packages.activatePackage("language-text");
    const element = await render("```unknown-language\nplain content\n```", {
      syntaxScopeNameFunc: () => "source.unknown-language",
    });

    assert.equal(element.getModel().getGrammar().scopeName, "text.plain");
  });

  it("sizes a code block to its longest line when asked to", async () => {
    const element = await render("```js\nconst theAnswerToEverything = 42;\n```", {
      autoWidth: true,
    });
    assert.equal(element.getModel().getAutoWidth(), true);
    // Without a width of its own the block fills a container that is itself
    // waiting on the block, and the whole box collapses to nothing.
    assert.ok(container.getBoundingClientRect().width > 100);
  });

  it("waits for a cold grammar, copies the ready rendering, and destroys its editor", async (t) => {
    let editor;
    let grammarSignal;
    let settleGrammar;
    t.mock.method(TextEditor.prototype, "whenGrammarSettled", function ({ signal } = {}) {
      editor = this;
      grammarSignal = signal;
      return new Promise((resolve) => {
        settleGrammar = resolve;
      });
    });

    const { fragment, preElement, promise } = startFullRender();
    await conditionPromise(() => Boolean(settleGrammar));

    assert.equal(grammarSignal.aborted, false);
    assert.equal(preElement.querySelector("code").textContent, `${codeSource}\n`);
    assert.equal(preElement.hidden, true);
    assert.equal(fragment.querySelector("lumine-text-editor"), null);

    settleGrammar(true);
    await promise;

    assert.deepEqual(
      Array.from(preElement.children, (line) => line.textContent),
      ["const first = 1;", "const second = 2;"],
    );
    assert.equal(preElement.querySelector("code"), null);
    assert.equal(preElement.hidden, false);
    assert.equal(editor.isDestroyed(), true);
    assert.equal(grammarSignal.aborted, true);
  });

  it("renders full mode before its document fragment is attached", async (t) => {
    await lumine.packages.activatePackage("language-javascript");
    const whenGrammarSettled = TextEditor.prototype.whenGrammarSettled;
    let editor;
    t.mock.method(TextEditor.prototype, "whenGrammarSettled", function (options) {
      editor = this;
      return whenGrammarSettled.call(this, options);
    });
    const { fragment, preElement, promise } = startFullRender(fencedCode, {
      attach: false,
      syntaxScopeNameFunc: () => "source.js",
    });

    await promise;

    assert.equal(fragment.isConnected, false);
    assert.deepEqual(
      Array.from(preElement.children, (line) => line.textContent),
      ["const first = 1;", "const second = 2;"],
    );
    assert.notEqual(preElement.querySelector(".syntax--storage.syntax--type"), null);
    assert.notEqual(preElement.querySelector(".syntax--constant.syntax--numeric"), null);
    assert.equal(fragment.querySelector("lumine-text-editor"), null);
    assert.equal(editor.isDestroyed(), true);

    container.appendChild(fragment);
    assert.equal(preElement.hidden, false);
  });

  it("keeps a long physical line intact in full mode", async () => {
    const source = "x".repeat(600);
    const { preElement, promise } = startFullRender(`\`\`\`text\n${source}\n\`\`\``, {
      attach: false,
    });

    await promise;

    assert.equal(preElement.querySelectorAll(".line").length, 1);
    assert.equal(preElement.textContent, source);
  });

  it("preserves the source and finishes when grammar settlement reports failure", async (t) => {
    let editor;
    const waitForGrammar = t.mock.method(TextEditor.prototype, "whenGrammarSettled", function () {
      editor = this;
      return Promise.resolve(false);
    });

    const { fragment, preElement, promise } = startFullRender();
    await promise;

    assert.equal(waitForGrammar.mock.callCount(), 1);
    assert.equal(preElement.querySelector("code").textContent, `${codeSource}\n`);
    assert.equal(preElement.hidden, false);
    assert.equal(preElement.querySelectorAll(".line").length, 0);
    assert.equal(fragment.querySelector("lumine-text-editor"), null);
    assert.equal(editor.isDestroyed(), true);
  });

  it("preserves the source and finishes when grammar settlement rejects", async (t) => {
    let editor;
    t.mock.method(TextEditor.prototype, "whenGrammarSettled", function () {
      editor = this;
      return Promise.reject(new Error("parser load failed"));
    });

    const { fragment, preElement, promise } = startFullRender();
    await promise;

    assert.equal(preElement.querySelector("code").textContent, `${codeSource}\n`);
    assert.equal(preElement.querySelectorAll(".line").length, 0);
    assert.equal(fragment.querySelector("lumine-text-editor"), null);
    assert.equal(editor.isDestroyed(), true);
  });

  it("aborts and finishes when its temporary editor is destroyed", async (t) => {
    let editor;
    let grammarSignal;
    t.mock.method(TextEditor.prototype, "whenGrammarSettled", function ({ signal } = {}) {
      editor = this;
      grammarSignal = signal;
      return new Promise(() => {});
    });

    const { fragment, preElement, promise } = startFullRender();
    await conditionPromise(() => Boolean(grammarSignal));
    editor.destroy();
    await promise;

    assert.equal(grammarSignal.aborted, true);
    assert.equal(preElement.querySelector("code").textContent, `${codeSource}\n`);
    assert.equal(fragment.querySelector("lumine-text-editor"), null);
  });

  it("finishes only once when grammar settlement races editor destruction", async (t) => {
    let editor;
    let settleGrammar;
    t.mock.method(TextEditor.prototype, "whenGrammarSettled", function () {
      editor = this;
      return new Promise((resolve) => {
        settleGrammar = resolve;
      });
    });

    const { preElement, promise } = startFullRender();
    let completionCount = 0;
    promise.then(() => completionCount++);
    await conditionPromise(() => Boolean(settleGrammar));

    editor.destroy();
    settleGrammar(true);
    await promise;
    await Promise.resolve();

    assert.equal(completionCount, 1);
    assert.equal(preElement.children.length, 1);
    assert.equal(preElement.querySelector("code").textContent, `${codeSource}\n`);
  });
});

describe("Removes diacritics", () => {
  it("folds combining accents onto the base letter", () => {
    assert.equal(lumine.tools.removeDiacritics("café"), "cafe");
    assert.equal(lumine.tools.removeDiacritics("żółw"), "zolw");
  });

  it("folds letters that carry their stroke in the codepoint", () => {
    // These have no decomposed form, so a plain NFD normalize would leave them
    // alone. The table-driven fold is what keeps them matchable.
    assert.equal(lumine.tools.removeDiacritics("Øl"), "Ol");
    assert.equal(lumine.tools.removeDiacritics("Łódź"), "Lodz");
  });

  it("expands ligatures rather than dropping them", () => {
    assert.equal(lumine.tools.removeDiacritics("Æther"), "AEther");
  });

  it("leaves text with nothing to fold untouched", () => {
    assert.equal(lumine.tools.removeDiacritics("plain ascii"), "plain ascii");
    assert.equal(lumine.tools.removeDiacritics(""), "");
  });
});
