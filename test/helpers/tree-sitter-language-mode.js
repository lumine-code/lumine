const { afterEach } = require("node:test");
const assert = require("node:assert/strict");
const CSON = require("@lumine-code/season");
const TreeSitterGrammar = require("../../src/syntax/tree-sitter/grammar");
const TreeSitterLanguageMode = require("../../src/syntax/tree-sitter/language-mode");

function scm(strings) {
  return strings.join("");
}

function describeBudgetedQueryCalls(query) {
  return query.captures.mock.calls.map(({ arguments: [node, options] }) => [
    node.id,
    options.maxStartDepth,
    typeof options.progressCallback,
    options.matchLimit,
  ]);
}

// Only the injections named by the individual test may create layers.
function grammarSource(modulePath, injectionNames) {
  const path = require.resolve(modulePath);
  const config = CSON.readFileSync(path);
  return {
    path,
    config: {
      ...config,
      injectionNames: injectionNames ?? config.injectionNames,
      treeSitter: { ...config.treeSitter, injectionsQuery: [] },
    },
  };
}

const javascript = grammarSource("language-javascript/grammars/javascript.json", [
  "js",
  "javascript",
]);
const jsdoc = grammarSource("language-javascript/grammars/jsdoc.json", ["jsdoc"]);
const regex = grammarSource("language-regex/grammars/regex.json", ["js-regex"]);
const html = grammarSource("language-html/grammars/html.json", ["html"]);
const ejs = grammarSource("language-html/grammars/ejs.json");
const python = grammarSource("language-python/grammars/python.json");
const cLanguage = grammarSource("language-c/grammars/c.json", ["c"]);

const HTML_INNERHTML_ASSIGNMENT_INJECTION_POINT = {
  type: "assignment_expression",

  language(callExpression) {
    const { firstChild } = callExpression;
    if (firstChild.type === "member_expression") {
      if (firstChild.lastChild.text === "innerHTML") {
        return "html";
      }
    }
  },

  content(callExpression) {
    const { lastChild } = callExpression;
    if (lastChild.type === "template_string") {
      return stringFragmentsOfTemplateString(lastChild);
    }
  },
};

const HTML_TEMPLATE_LITERAL_INJECTION_POINT = {
  type: "call_expression",
  language(node) {
    if (node.lastChild?.type === "template_string" && node.firstChild?.type === "identifier") {
      return node.firstChild?.text;
    }
  },
  content(node) {
    return stringFragmentsOfTemplateString(node.lastChild);
  },
};

const SCRIPT_TAG_INJECTION_POINT = {
  type: "script_element",
  language() {
    return "javascript";
  },
  content(node) {
    return node?.child(1);
  },
};

const JSDOC_INJECTION_POINT = {
  type: "comment",
  language(comment) {
    if (comment.text?.startsWith("/**")) return "jsdoc";
  },
  content(comment) {
    return comment;
  },
};

function stringFragmentsOfTemplateString(templateStringNode) {
  return templateStringNode.children.filter((c) => c.type === "string_fragment");
}

function useGrammars() {
  // Own every temporary grammar, including nested injections and grammars
  // replaced during a test. The registry owns the package grammar lifecycle.
  const subscriptions = new Set();
  afterEach(() => {
    try {
      for (const subscription of subscriptions) subscription.dispose();
    } finally {
      subscriptions.clear();
    }
  });
  return ({ path, config }, overrides = {}, registry = lumine.grammars) => {
    const grammar = new TreeSitterGrammar(registry, path, {
      ...config,
      ...overrides,
      treeSitter: { ...(overrides.treeSitter ?? config.treeSitter) },
    });
    subscriptions.add(grammar.subscriptions);
    return grammar;
  };
}

function attachLanguageMode(buffer, grammar, options) {
  const mode = new TreeSitterLanguageMode({
    grammars: lumine.grammars,
    buffer,
    grammar,
    ...options,
  });
  buffer.setLanguageMode(mode);
  return mode;
}

async function openEditor() {
  const editor = await lumine.workspace.open("");
  editor.displayLayer.reset({ foldCharacter: "…" });
  return editor;
}

function expectTokensToEqual(editor, expected) {
  const display = editor.displayLayer;
  const layers = editor.getBuffer().getLanguageMode().getAllLanguageLayers();
  const baseScopes = new Set();
  for (const { grammar } of layers) {
    if (grammar)
      baseScopes.add(
        grammar.scopeName
          .split(".")
          .map((part) => "syntax--" + part)
          .join(" "),
      );
  }
  const last = editor.getLastScreenRow();
  assert.equal(last + 1, expected.length, "screen row count");
  // Check a warm cache first. Then rebuild from every possible starting row
  // to exercise the highlighting iterator's initial scope reconstruction.
  for (let start = 0; start <= last; start++) {
    if (start > 0) display.clearSpatialIndex();
    display.getScreenLines(start, Infinity);
    for (let row = start; row <= last; row++) {
      const tokens = editor.tokensForScreenRow(row).map(({ text, scopes }) => ({
        text,
        scopes: scopes
          .filter((scope) => !baseScopes.has(scope))
          .map((scope) =>
            scope
              .split(" ")
              .map((part) => part.replace("syntax--", ""))
              .join(" "),
          ),
      }));
      assert.deepEqual(tokens, expected[row], `Tokens on row ${row} starting at row ${start}`);
    }
  }
  display.getScreenLines(0, Infinity);
}

async function createInjectionGrammars(createGrammar) {
  const jsGrammar = createGrammar(javascript);

  await jsGrammar.setQueryForTest(
    "highlightsQuery",
    `
          (comment) @comment
          (property_identifier) @property
          (call_expression (identifier) @function)
          (template_string) @string
          (template_substitution
            ["\${" "}"] @interpolation)
        `,
  );

  jsGrammar.addInjectionPoint(HTML_TEMPLATE_LITERAL_INJECTION_POINT);
  jsGrammar.addInjectionPoint(HTML_INNERHTML_ASSIGNMENT_INJECTION_POINT);
  jsGrammar.addInjectionPoint(JSDOC_INJECTION_POINT);

  const htmlGrammar = createGrammar(html);

  await htmlGrammar.setQueryForTest(
    "highlightsQuery",
    `
          (document) @html
          (tag_name) @tag
          (attribute_name) @attr
        `,
  );

  htmlGrammar.addInjectionPoint(SCRIPT_TAG_INJECTION_POINT);
  return { jsGrammar, htmlGrammar };
}

module.exports = {
  useGrammars,
  attachLanguageMode,
  openEditor,
  expectTokensToEqual,
  createInjectionGrammars,
  describeBudgetedQueryCalls,
  scm,
  HTML_INNERHTML_ASSIGNMENT_INJECTION_POINT,
  HTML_TEMPLATE_LITERAL_INJECTION_POINT,
  SCRIPT_TAG_INJECTION_POINT,
  JSDOC_INJECTION_POINT,
  stringFragmentsOfTemplateString,
  javascript,
  jsdoc,
  regex,
  html,
  ejs,
  python,
  cLanguage,
};
