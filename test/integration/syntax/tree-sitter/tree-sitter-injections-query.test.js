const { describe, before, after, it } = require("node:test");
const assert = require("node:assert/strict");
const { Parser } = require("web-tree-sitter");
const CSON = require("@lumine-code/season");
const TreeSitterGrammar = require("../../../../src/syntax/tree-sitter/grammar");
const {
  compileInjectionQuery,
  collectInjectionMatches,
} = require("../../../../src/syntax/tree-sitter/injections");

describe("Static Tree-sitter injection query contract", () => {
  let grammar;

  before(async () => {
    const file = require.resolve("language-javascript/grammars/javascript.json");
    grammar = new TreeSitterGrammar(lumine.grammars, file, CSON.readFileSync(file));
    await grammar.getLanguage();
  });

  after(() => {
    return grammar.deactivate();
  });

  function compile(source) {
    const query = grammar.createQuerySync(source);
    return compileInjectionQuery(query, source);
  }

  const regex = (directives = '(#set! injection.language "regex")') => `
    ((regex pattern: (regex_pattern) @injection.content) @injection.owner
      ${directives})`;

  it("compiles stable descriptors with typed range and grouping options", () => {
    const descriptors = compile(
      regex(`
      (#set! injection.language "regex")
      (#set! injection.include-children)
      (#set! injection.include-adjacent-whitespace "false")
      (#set! injection.newlines-between "true")
      (#set! injection.combined "true")
      (#set! injection.combined-max-members "128")
      (#set! injection.language-scope "none")
      (#set! injection.cover-shallower-scopes "true")`),
    );
    assert.deepEqual(descriptors.get(0), {
      patternIndex: 0,
      languageName: "regex",
      includeChildren: true,
      includeAdjacentWhitespace: false,
      newlinesBetween: true,
      combined: true,
      combinedMaxMembers: 128,
      languageScope: null,
      coverShallowerScopes: true,
    });
    assert.equal(Object.isFrozen(descriptors.get(0)), true);
  });

  it("requires one owner and mandatory content", () => {
    assert.throws(
      () => compile('((regex) @injection.content (#set! injection.language "regex"))'),
      { message: /exactly one @injection.owner/ },
    );
    assert.throws(
      () =>
        compile(
          '((regex pattern: (regex_pattern)? @injection.content) @injection.owner (#set! injection.language "regex"))',
        ),
      { message: /at least one @injection.content/ },
    );
    assert.throws(
      () =>
        compile(
          '((regex pattern: (regex_pattern) @injection.content) @injection.owner? (#set! injection.language "regex"))',
        ),
      { message: /exactly one @injection.owner/ },
    );
    assert.throws(
      () =>
        compile(
          '((regex pattern: (regex_pattern) @injection.content @injection.owner) @injection.owner (#set! injection.language "regex"))',
        ),
      { message: /exactly one @injection.owner/ },
    );
  });

  it("accepts one capture per alternative and repeated content", () => {
    assert.equal(
      compile(
        '([(string) @injection.content (template_string) @injection.content] @injection.owner (#set! injection.language "html"))',
      ).size,
      1,
    );
    assert.equal(
      compile(
        '((array (number)+ @injection.content) @injection.owner (#set! injection.language "html"))',
      ).size,
      1,
    );
  });

  it("rejects unknown properties, unsupported predicates and unevaluated assertions", () => {
    assert.throws(() => compile(regex('(#set! injection.langauge "regex")')), {
      message: /unknown property injection.langauge/,
    });
    assert.throws(
      () =>
        compile(regex('(#set! injection.language "regex") (#offset! @injection.content 0 1 0 -1)')),
      { message: /unsupported predicate #offset!/ },
    );
    assert.throws(() => compile(regex('(#set! injection.language "regex") (#is? local)')), {
      message: /unsupported predicate #is\?/,
    });
    assert.throws(
      () => compile(regex('(#set! injection.language "regex") (#set! injection.combined "yes")')),
      { message: /must be true or false/ },
    );
    for (const limit of ["0", "1.5", "Infinity", "9007199254740992"])
      assert.throws(
        () =>
          compile(
            regex(
              `(#set! injection.language "regex") (#set! injection.combined-max-members "${limit}")`,
            ),
          ),
        { message: /positive safe integer/ },
      );
  });

  it("accepts implemented text predicates without treating their operands as captures", () => {
    assert.equal(
      compile(
        regex(
          '(#eq? @injection.content "one+") (#match? @injection.content "^[a-z]+") (#set! injection.language "regex")',
        ),
      ).size,
      1,
    );
  });

  it("rejects capture typos and ambiguous or missing language selection", () => {
    assert.throws(() => compile(regex().replace("injection.content", "injection.contents")), {
      message: /unknown capture @injection.contents/,
    });
    assert.throws(() => compile(regex("")), {
      message: /language capture or injection.language is required/,
    });
    assert.throws(
      () =>
        compile(regex().replace("@injection.content", "@injection.content @injection.language")),
      { message: /not both/ },
    );
  });

  it("attributes errors to the correct pattern after Unicode comments", () => {
    const source = `; żółć\n${regex()}\n${regex("")}`;
    let error;
    try {
      compile(source);
    } catch (caught) {
      error = caught;
    }
    assert.equal(error.name, "QueryError");
    assert.match(source.slice(error.index), /^\(\(regex/);
    assert.ok(error.index > source.indexOf("((regex"));
  });

  it("validates each pattern's language selection", () => {
    const source = `${regex()}\n${regex('(#set! injection.language "html")')}`;
    assert.deepEqual(
      [...compile(source).values()].map(({ languageName }) => languageName),
      ["regex", "html"],
    );
    assert.throws(() => compile(`${regex()}\n${regex("")}`), {
      message: /pattern 2: a language capture/,
    });
  });

  const node = (id, startIndex, endIndex, text = "") => ({ id, startIndex, endIndex, text });
  const capture = (name, value) => ({ name, node: value });
  const owner = () => node(1, 0, 100);

  it("avoids native range reads for repeated captures of the same comment", (t) => {
    const source =
      '((comment) @injection.owner @injection.content (#set! injection.language "todo"))';
    const query = grammar.createQuerySync(source);
    const descriptors = compileInjectionQuery(query, source);
    const parser = new Parser().setLanguage(grammar.getLanguageSync());
    const tree = parser.parse("// TODO one\n// TODO two");
    t.after(() => {
      tree.delete();
      parser.delete();
    });
    const matches = query.matches(tree.rootNode);
    assert.equal(matches.length, 2);
    const [{ node: first }, { node: second }] = matches[0].captures;
    assert.ok(first.equals(second));
    const read = t.mock.getter(Object.getPrototypeOf(first), "endIndex");
    const { records } = collectInjectionMatches(matches, descriptors);
    assert.equal(read.mock.callCount(), 0);
    assert.equal(records.length, 2);
    for (const record of records) {
      assert.equal(record.languageName, "todo");
      assert.equal(record.contentNodes.length, 1);
      assert.ok(record.contentNodes[0].equals(record.node));
    }
  });

  it("checks all distinct captures against a single read of the owner's end", (t) => {
    const host = owner();
    const read = t.mock.fn(() => 100);
    Object.defineProperty(host, "endIndex", { get: read });
    const descriptors = compile(regex());
    const captures = [
      capture("injection.content", node(2, 0, 30)),
      capture("injection.owner", host),
      capture("_helper", node(3, 10, 20)),
      capture("injection.content", node(4, 80, 100)),
    ];
    const { records } = collectInjectionMatches([{ patternIndex: 0, captures }], descriptors);
    assert.equal(read.mock.callCount(), 1);
    assert.deepEqual(
      records[0].contentNodes.map((n) => n.id),
      [2, 4],
    );
    captures.push(capture("_helper", node(5, 0, 101)));
    assert.throws(() => collectInjectionMatches([{ patternIndex: 0, captures }], descriptors), {
      message: /outside its owner/,
    });
  });

  it("aggregates fragments and deduplicates repeated windows", () => {
    const descriptors = compile(regex());
    const host = owner();
    const first = node(2, 5, 10);
    const second = node(3, 15, 20);
    const firstMatch = {
      patternIndex: 0,
      captures: [capture("injection.owner", host), capture("injection.content", first)],
    };
    const { state, records } = collectInjectionMatches([firstMatch], descriptors);
    const result = collectInjectionMatches(
      [
        firstMatch,
        {
          patternIndex: 0,
          captures: [capture("injection.owner", host), capture("injection.content", second)],
        },
      ],
      descriptors,
      state,
    );
    assert.equal(result.records, records);
    assert.equal(records.length, 1);
    assert.equal(records[0].injectionPoint, descriptors.get(0));
    assert.deepEqual(records[0].contentNodes, [first, second]);
  });

  it("keeps different pattern identities and captured languages separate", () => {
    const descriptors = compile(`
      ((call_expression function: (identifier) @injection.language
        arguments: (arguments (string) @injection.content)) @injection.owner)
      ${regex()}`);
    const host = owner();
    const content = node(2, 30, 40);
    const match = (patternIndex, languageName) => ({
      patternIndex,
      captures: [
        capture("injection.owner", host),
        capture("injection.content", content),
        ...(languageName ? [capture("injection.language", node(3, 1, 10, languageName))] : []),
      ],
    });
    const { records } = collectInjectionMatches(
      [match(0, "html"), match(0, "css"), match(1)],
      descriptors,
    );
    assert.deepEqual(
      records.map(({ languageName }) => languageName),
      ["html", "css", "regex"],
    );
    assert.notEqual(records[0].injectionPoint, records[2].injectionPoint);
  });

  it("requires every content and helper capture to lie within its owner", () => {
    const descriptors = compile(regex());
    for (const name of ["injection.content", "_helper"])
      assert.throws(
        () =>
          collectInjectionMatches(
            [
              {
                patternIndex: 0,
                captures: [
                  capture("injection.owner", owner()),
                  capture("injection.content", node(2, 20, 30)),
                  capture(name, node(3, 90, 110)),
                ],
              },
            ],
            descriptors,
          ),
        { message: /outside its owner/ },
      );
  });
});
