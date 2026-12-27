const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const dedent = require("dedent");
const TextBuffer = require("../../../src/buffer/text-buffer");
const { Point, Range } = TextBuffer;
const CSON = require("@lumine-code/season");
const ScopeResolver = require("../../../src/syntax/scopes/scope-resolver.js");
const TreeSitterGrammar = require("../../../src/syntax/tree-sitter/grammar");
const TreeSitterLanguageMode = require("../../../src/syntax/tree-sitter/language-mode");

// Language packages live in their own repositories and arrive through
// node_modules, so resolve them by name rather than by a path into packages/.
function resolve(modulePath) {
  return require.resolve(modulePath);
}

function readGrammarConfig(grammarPath) {
  const config = CSON.readFileSync(grammarPath);
  // Scope tests register their own injection points and isolate package queries.
  return {
    ...config,
    treeSitter: { ...config.treeSitter, injectionsQuery: [] },
  };
}

const jsGrammarPath = resolve("language-javascript/grammars/javascript.json");
let jsConfig = readGrammarConfig(jsGrammarPath);

const jsRegexGrammarPath = resolve("language-regex/grammars/regex.json");
let jsRegexConfig = {
  ...readGrammarConfig(jsRegexGrammarPath),
  injectionNames: ["js-regex"],
};

async function getAllCapturesWithScopeResolver(grammar, languageMode, scopeResolver, layer = null) {
  let query = await grammar.getQuery("highlightsQuery");
  layer = layer ?? languageMode.rootLanguageLayer;
  let { start, end } = languageMode.buffer.getRange();
  let { tree } = layer;
  return {
    captures: query.captures(tree.rootNode, { startPosition: start, endPosition: end }),
    scopeResolver,
  };
}

function makeScopeResolver(languageMode, layer) {
  layer = layer ?? languageMode.rootLanguageLayer;
  return new ScopeResolver(layer, (name) => languageMode.idForScope(name));
}

async function getAllCaptures(grammar, languageMode, layer = null) {
  layer = layer ?? languageMode.rootLanguageLayer;
  let scopeResolver = makeScopeResolver(languageMode, layer);
  return getAllCapturesWithScopeResolver(grammar, languageMode, scopeResolver, layer);
}

async function getAllMatchesWithScopeResolver(...args) {
  let { captures, scopeResolver } = await getAllCapturesWithScopeResolver(...args);
  let matches = [];
  for (let capture of captures) {
    let range = scopeResolver.store(capture);
    if (range) {
      matches.push(capture);
    }
  }
  return matches;
}

async function getAllMatches(...args) {
  let { captures, scopeResolver } = await getAllCaptures(...args);
  let matches = [];
  for (let capture of captures) {
    let range = scopeResolver.store(capture);
    if (range) {
      matches.push(capture);
    }
  }
  return matches;
}

function stringForNodeRange(node) {
  return `${node.startIndex}-${node.endIndex}`;
}

function rangeFromDescriptor(rawRange) {
  let { startPosition, endPosition } = rawRange;
  let start = Point.fromObject(startPosition, true);
  let end = Point.fromObject(endPosition, true);
  return new Range(start, end);
}

describe("ScopeResolver", () => {
  let editor, buffer, grammar;

  beforeEach(async () => {
    grammar = new TreeSitterGrammar(lumine.grammars, jsGrammarPath, jsConfig);
    editor = await lumine.workspace.open("");
    buffer = editor.getBuffer();
    lumine.grammars.addGrammar(grammar);
  });

  afterEach(() => {
    lumine.grammars.clearScopeConfigCaches();
  });

  it("resolves all scopes in absence of any tests or adjustments", async () => {
    await grammar.setQueryForTest(
      "highlightsQuery",
      `
      (comment) @comment
      (string) @string
      "=" @operator
    `,
    );

    const languageMode = new TreeSitterLanguageMode({ grammar, buffer, grammars: lumine.grammars });
    buffer.setLanguageMode(languageMode);
    buffer.setText(dedent`
      // this is a comment
      const foo = "ahaha";
    `);
    await languageMode.ready;

    let { scopeResolver, captures } = await getAllCaptures(grammar, languageMode);

    for (let capture of captures) {
      let { node } = capture;
      let range = scopeResolver.store(capture);
      assert.equal(stringForNodeRange(range), stringForNodeRange(node));
    }
  });

  it("interpolates magic tokens in scope names", async () => {
    await grammar.setQueryForTest(
      "highlightsQuery",
      `
      (lexical_declaration kind: _ @declaration._TYPE_)
    `,
    );

    const languageMode = new TreeSitterLanguageMode({ grammar, buffer, grammars: lumine.grammars });
    buffer.setLanguageMode(languageMode);
    buffer.setText(dedent`
      // this is a comment
      const foo = "ahaha";
      let bar = 'troz'
    `);
    await languageMode.ready;

    let { captures } = await getAllCaptures(grammar, languageMode);

    let names = captures.map(({ name, node }) => {
      return ScopeResolver.interpolateName(name, node);
    });
    names.sort();

    assert.deepEqual(names, ["declaration.const", "declaration.let"]);
  });

  it("does not apply any scopes on an empty capture", async () => {
    await grammar.setQueryForTest(
      "highlightsQuery",
      `
      (lexical_declaration kind: _ @let
        (#match? @let "let"))
    `,
    );

    const languageMode = new TreeSitterLanguageMode({ grammar, buffer, grammars: lumine.grammars });
    buffer.setLanguageMode(languageMode);
    buffer.setText(dedent`
      // this is a comment
      const foo = "ahaha";
      let bar = 'troz'
    `);
    await languageMode.ready;

    let { scopeResolver, captures } = await getAllCaptures(grammar, languageMode);

    // Build a fake capture whose `startPosition` is equal to its `endPosition`.
    let fakeCapture = { ...captures[0] };
    fakeCapture.node = {
      startIndex: fakeCapture.node.startIndex,
      endIndex: fakeCapture.node.startIndex,
      startPosition: fakeCapture.node.startPosition,
      endPosition: fakeCapture.node.startPosition,
    };

    let prevBoundaries = scopeResolver.boundaries.size;
    let result = scopeResolver.store(fakeCapture);
    assert.notEqual(result, false);
    assert.equal(scopeResolver.boundaries.size, prevBoundaries);
  });

  it("clips renderer boundaries without changing the capture range", async () => {
    const languageMode = new TreeSitterLanguageMode({ grammar, buffer, grammars: lumine.grammars });
    buffer.setLanguageMode(languageMode);
    buffer.setText("abc\r\ndef");
    await languageMode.ready;

    const scopeResolver = makeScopeResolver(languageMode);
    const node = {
      startPosition: { row: 0, column: 0 },
      startIndex: 0,
      endPosition: { row: 0, column: 4 },
      endIndex: 4,
    };

    assert.equal(scopeResolver.store({ name: "comment", node }), node);
    assert.deepEqual(
      [...scopeResolver].map(([point]) => point),
      [Point(0, 0), Point(0, 3)],
    );
    assert.deepEqual(node.endPosition, { row: 0, column: 4 });
    assert.equal(node.endIndex, 4);
  });

  it("does not emit boundaries when clipping collapses a capture", async () => {
    const languageMode = new TreeSitterLanguageMode({ grammar, buffer, grammars: lumine.grammars });
    buffer.setLanguageMode(languageMode);
    buffer.setText("abc\r\ndef");
    await languageMode.ready;

    const scopeResolver = makeScopeResolver(languageMode);
    const node = {
      startPosition: { row: 0, column: 3 },
      startIndex: 3,
      endPosition: { row: 0, column: 4 },
      endIndex: 4,
    };

    assert.equal(scopeResolver.store({ name: "comment", node }), node);
    assert.equal(scopeResolver.boundaries.size, 0);
  });

  it("clips boundaries stored directly by language layers", async () => {
    const languageMode = new TreeSitterLanguageMode({ grammar, buffer, grammars: lumine.grammars });
    buffer.setLanguageMode(languageMode);
    buffer.setText("abc\r\ndef");
    await languageMode.ready;

    const scopeResolver = makeScopeResolver(languageMode);
    scopeResolver.setBoundary({ row: 0, column: 4 }, 1, "close", { root: true });

    assert.deepEqual(
      [...scopeResolver].map(([point]) => point),
      [Point(0, 3)],
    );
  });

  it("nests shared capture boundaries by range rather than capture order", async () => {
    const languageMode = new TreeSitterLanguageMode({ grammar, buffer, grammars: lumine.grammars });
    buffer.setLanguageMode(languageMode);
    buffer.setText("abcdef");
    await languageMode.ready;

    const capture = (name, startIndex, endIndex) => ({
      name,
      node: {
        startIndex,
        endIndex,
        startPosition: Point(0, startIndex),
        endPosition: Point(0, endIndex),
      },
    });
    const captures = [capture("outer", 0, 6), capture("opening", 0, 1), capture("closing", 5, 6)];
    for (const ordered of [captures, [...captures].reverse()]) {
      const resolver = new ScopeResolver(languageMode.rootLanguageLayer, (name) => name);
      for (const item of ordered) resolver.store(item);
      const boundaries = [...resolver].map(([point, data]) => [
        point.column,
        data.open,
        data.close,
      ]);
      assert.deepEqual(boundaries, [
        [0, ["outer", "opening"], []],
        [1, [], ["opening"]],
        [5, ["closing"], []],
        [6, [], ["closing", "outer"]],
      ]);
      resolver.destroy();
    }
  });

  it("preserves identical-range precedence and keeps language scopes outside captures", async () => {
    const languageMode = new TreeSitterLanguageMode({ grammar, buffer, grammars: lumine.grammars });
    buffer.setLanguageMode(languageMode);
    buffer.setText("abcdef");
    await languageMode.ready;
    const resolver = new ScopeResolver(languageMode.rootLanguageLayer, (name) => name);
    const node = (endIndex) => ({
      startIndex: 0,
      endIndex,
      startPosition: Point(0, 0),
      endPosition: Point(0, endIndex),
    });
    resolver.store({ name: "opening", node: node(1) });
    resolver.store({ name: "first", node: node(6) });
    resolver.setBoundary(Point(0, 0), "direct", "open");
    resolver.store({ name: "second", node: node(6) });
    resolver.store({ name: "second", node: node(6) });
    resolver.setBoundary(Point(0, 6), "direct", "close");
    resolver.setBoundary(Point(0, 0), "inner-language", "open", { root: true });
    resolver.setBoundary(Point(0, 0), "outer-language", "open", { root: true });
    resolver.setBoundary(Point(0, 6), "inner-language", "close", { root: true });
    resolver.setBoundary(Point(0, 6), "outer-language", "close", { root: true });
    const boundaries = [...resolver];
    assert.deepEqual(boundaries[0][1].open, [
      "outer-language",
      "inner-language",
      "direct",
      "first",
      "second",
      "second",
      "opening",
    ]);
    assert.deepEqual(boundaries.at(-1)[1].close, [
      "second",
      "second",
      "first",
      "direct",
      "inner-language",
      "outer-language",
    ]);
    resolver.destroy();
  });

  it("orders boundaries using the adjusted and clipped capture ranges", async () => {
    const languageMode = new TreeSitterLanguageMode({ grammar, buffer, grammars: lumine.grammars });
    buffer.setLanguageMode(languageMode);
    buffer.setText("abcdef\r\n");
    await languageMode.ready;
    const resolver = new ScopeResolver(languageMode.rootLanguageLayer, (name) => name);
    const node = (endIndex) => ({
      startIndex: 0,
      endIndex,
      startPosition: Point(0, 0),
      endPosition: Point(0, endIndex),
    });
    resolver.store({ name: "opening", node: node(6), setProperties: { "adjust.offsetEnd": -5 } });
    resolver.store({ name: "inner", node: node(6), setProperties: { "adjust.offsetStart": 1 } });
    resolver.store({ name: "outer", node: node(7) });
    assert.deepEqual(
      [...resolver].map(([point, data]) => [point.column, data.open, data.close]),
      [
        [0, ["outer", "opening"], []],
        [1, ["inner"], ["opening"]],
        [6, [], ["inner", "outer"]],
      ],
    );
    resolver.destroy();
  });

  it("renders nested JavaScript delimiters with the same scope order as point queries", async () => {
    await grammar.setQueryForTest(
      "highlightsQuery",
      `
        ["{" "}"] @punctuation.bracket.js
        ((call_expression
          function: (identifier) @_IGNORE_.name
          arguments: (arguments (_) @meta.object.js))
          (#match? @_IGNORE_.name "^wrapper$"))
      `,
    );
    const languageMode = new TreeSitterLanguageMode({ grammar, buffer, grammars: lumine.grammars });
    buffer.setLanguageMode(languageMode);
    const text = "wrapper({value: 1});";
    buffer.setText(text);
    await languageMode.ready;

    let column = 0;
    for (const token of editor.tokensForScreenRow(0)) {
      for (let offset = 0; offset < token.text.length; offset++) {
        if (!"{}".includes(token.text[offset])) continue;
        const point = Point(0, column + offset);
        const scopes = languageMode.scopeDescriptorForPosition(point).getScopesArray();
        assert.deepEqual(
          token.scopes,
          scopes.map((scope) =>
            scope
              .split(".")
              .map((part) => "syntax--" + part)
              .join(" "),
          ),
          "at " + point.column,
        );
        assert.equal(token.scopes.at(-1), "syntax--punctuation syntax--bracket syntax--js");
      }
      column += token.text.length;
    }
  });

  it("retains crossing adjusted scopes when an earlier scope closes", async () => {
    await grammar.setQueryForTest(
      "highlightsQuery",
      `
        ((identifier) @meta.left.js (#set! adjust.offsetEnd -2))
        ((identifier) @meta.right.js (#set! adjust.offsetStart 2))
      `,
    );
    const languageMode = new TreeSitterLanguageMode({ grammar, buffer, grammars: lumine.grammars });
    buffer.setLanguageMode(languageMode);
    buffer.setText("abcdef");
    await languageMode.ready;
    assert.deepEqual(
      editor.tokensForScreenRow(0).map(({ text, scopes }) => [text, scopes]),
      [
        ["ab", ["syntax--source syntax--js", "syntax--meta syntax--left syntax--js"]],
        [
          "cd",
          [
            "syntax--source syntax--js",
            "syntax--meta syntax--left syntax--js",
            "syntax--meta syntax--right syntax--js",
          ],
        ],
        ["ef", ["syntax--source syntax--js", "syntax--meta syntax--right syntax--js"]],
      ],
    );
  });

  it("does not apply any scopes when @_IGNORE_ is used", async () => {
    await grammar.setQueryForTest(
      "highlightsQuery",
      `
      (lexical_declaration kind: _ @_IGNORE_
        (#match? @_IGNORE_ "const"))
      (lexical_declaration kind: _ @let
        (#match? @let "let"))
    `,
    );

    const languageMode = new TreeSitterLanguageMode({ grammar, buffer, grammars: lumine.grammars });
    buffer.setLanguageMode(languageMode);
    buffer.setText(dedent`
      // this is a comment
      const foo = "ahaha";
      let bar = 'troz'
    `);
    await languageMode.ready;

    let { scopeResolver, captures } = await getAllCaptures(grammar, languageMode);

    for (let capture of captures) {
      let { name } = capture;
      let result = scopeResolver.store(capture);
      if (name === "_IGNORE_") {
        assert.equal(!!result, false);
      } else {
        assert.equal(!!result, true);
      }
    }
  });

  it("does not apply any scopes when multiple @_IGNORE_s are used", async () => {
    await grammar.setQueryForTest(
      "highlightsQuery",
      `
      (variable_declarator
        (identifier) @_IGNORE_.identifier
        (string) @_IGNORE_.string
      )
    `,
    );

    const languageMode = new TreeSitterLanguageMode({ grammar, buffer, grammars: lumine.grammars });
    buffer.setLanguageMode(languageMode);
    buffer.setText(dedent`
      // this is a comment
      const foo = "ahaha";
      let bar = false
    `);
    await languageMode.ready;

    let { scopeResolver, captures } = await getAllCaptures(grammar, languageMode);

    for (let capture of captures) {
      let { name } = capture;
      let result = scopeResolver.store(capture);
      if (name.startsWith("_IGNORE_")) {
        assert.equal(!!result, false);
      } else {
        assert.equal(!!result, true);
      }
    }
  });

  describe("adjustments", () => {
    it("adjusts ranges with (#set! adjust.startAt)", async () => {
      await grammar.setQueryForTest(
        "highlightsQuery",
        `
      ((try_statement) @try.plus.brace
        (#set! adjust.endAt
          firstChild.nextSibling.firstChild.endPosition))
      `,
      );

      const languageMode = new TreeSitterLanguageMode({
        grammar,
        buffer,
        grammars: lumine.grammars,
      });
      buffer.setLanguageMode(languageMode);
      buffer.setText(dedent`
        try { x++ } catch (e) {}
      `);
      await languageMode.ready;

      let { scopeResolver, captures } = await getAllCaptures(grammar, languageMode);

      let capture = captures[0];
      let range = scopeResolver.store(capture);

      assert.equal(buffer.getTextInRange(rangeFromDescriptor(range)), "try {");
    });

    it("adjusts ranges with (#set! adjust.endAt)", async () => {
      await grammar.setQueryForTest(
        "highlightsQuery",
        `
        ((object) @object.interior
          (#set! adjust.startAt firstChild.endPosition)
          (#set! adjust.endAt lastChild.startPosition))
      `,
      );

      const languageMode = new TreeSitterLanguageMode({
        grammar,
        buffer,
        grammars: lumine.grammars,
      });
      buffer.setLanguageMode(languageMode);
      buffer.setText(dedent`
        {from: 'x', to: 'y'}
      `);
      await languageMode.ready;

      let { scopeResolver, captures } = await getAllCaptures(grammar, languageMode);

      let capture = captures[0];
      let range = scopeResolver.store(capture);

      assert.equal(buffer.getTextInRange(rangeFromDescriptor(range)), `from: 'x', to: 'y'`);
    });

    it("adjusts ranges with (#set! adjust.offset(Start|End))", async () => {
      // Same result as the previous test, but with a different technique.
      await grammar.setQueryForTest(
        "highlightsQuery",
        `
        ((object) @object.interior
          (#set! adjust.offsetStart 1)
          (#set! adjust.offsetEnd -1))
      `,
      );

      const languageMode = new TreeSitterLanguageMode({
        grammar,
        buffer,
        grammars: lumine.grammars,
      });
      buffer.setLanguageMode(languageMode);
      buffer.setText(dedent`
        {from: 'x', to: 'y'}
      `);
      await languageMode.ready;

      let { scopeResolver, captures } = await getAllCaptures(grammar, languageMode);

      let capture = captures[0];
      let range = scopeResolver.store(capture);

      assert.equal(buffer.getTextInRange(rangeFromDescriptor(range)), `from: 'x', to: 'y'`);
    });

    it("warns about adjustments outside the original capture without throwing", async (t) => {
      await grammar.setQueryForTest(
        "highlightsQuery",
        `
        ((comment) @too-early
          (#set! adjust.startAt previousSibling.startPosition))
        ((comment) @too-late
          (#set! adjust.endAt nextSibling.endPosition))
        ((comment) @offset-too-early
          (#set! adjust.offsetStart -10))
        ((comment) @offset-too-late
          (#set! adjust.offsetEnd 10))
      `,
      );

      const languageMode = new TreeSitterLanguageMode({
        grammar,
        buffer,
        grammars: lumine.grammars,
      });
      buffer.setLanguageMode(languageMode);
      buffer.setText(dedent`
        let foo = "this is a line above a comment"
        // this is a comment that wants to fly too close to the sun
        let bar = "this is a line below a comment"
      `);
      t.mock.method(languageMode, "isRowCommented", () => false);
      await languageMode.ready;

      let { scopeResolver, captures } = await getAllCaptures(grammar, languageMode);

      // Exceeding the capture's range warns — it used to throw in dev mode,
      // killing the whole highlight pass — but the adjustment is still
      // honored, matching what production always did.
      t.mock.method(console, "warn", () => {});
      for (let capture of captures) {
        assert.doesNotThrow(() => {
          scopeResolver.store(capture);
        });
      }
      let exceededWarnings = globalThis
        .callArgs(console.warn)
        .filter((args) => String(args[0]).includes("Cannot extend past original range"));
      assert.equal(exceededWarnings.length, captures.length);
    });

    it("adjusts a range around a regex match with `adjust.startAndEndAroundFirstMatchOf`", async () => {
      await grammar.setQueryForTest(
        "highlightsQuery",
        `
      ((comment) @todo
        (#set! adjust.startAndEndAroundFirstMatchOf "\\\\sTODO(?=:)"))
      `,
      );

      const languageMode = new TreeSitterLanguageMode({
        grammar,
        buffer,
        grammars: lumine.grammars,
      });
      buffer.setLanguageMode(languageMode);
      buffer.setText(dedent`
        // TODO: Do something
        // TODO (don't actually do it)
      `);
      await languageMode.ready;

      let { scopeResolver, captures } = await getAllCaptures(grammar, languageMode);

      let capture = captures[0];
      scopeResolver.store(capture);
      let range;

      let matched = [];
      for (let capture of captures) {
        range = scopeResolver.store(capture);
        if (range) {
          matched.push(range);
        }
      }

      assert.equal(matched.length, 1);

      assert.equal(buffer.getTextInRange(rangeFromDescriptor(matched[0])), ` TODO`);
    });
  });

  describe("tests", () => {
    it("selects zero-based repeated field indices without counting extras", (t) => {
      const children = [0, 1, 2, 3].map((id) => ({ id, isNamed: true }));
      const parent = {
        id: 10,
        childrenForFieldName: t.mock.fn((field) =>
          field === "value" ? [children[0], { id: 99, isNamed: false }, ...children.slice(1)] : [],
        ),
      };
      const instance = { fieldIndexCache: new Map() };
      const test = (id, wanted) =>
        ScopeResolver.TESTS.fieldIndex({ id, parent }, wanted, null, instance);
      assert.deepEqual(
        children.filter((child) => test(child.id, "value even")).map(({ id }) => id),
        [0, 2],
      );
      assert.deepEqual(
        children.filter((child) => test(child.id, "value odd")).map(({ id }) => id),
        [1, 3],
      );
      assert.equal(test(2, "value 2"), true);
      assert.equal(test(2, "value 0"), false);
      assert.equal(test(99, "value even"), false);
      assert.equal(test(2, "missing even"), false);
      assert.equal(test(2, "value -1"), false);
      assert.equal(test(2, "value other"), false);
      assert.equal(parent.childrenForFieldName.mock.callCount(), 2);
      assert.equal(ScopeResolver.TESTS.fieldIndex({ id: 2 }, "value even"), false);
    });

    it("rejects scopes for ranges that have already been claimed by another capture with (#set! capture.final)", async () => {
      await grammar.setQueryForTest(
        "highlightsQuery",
        `
        (comment) @comment
        (string) @string0
        ((string) @string1
          (#set! capture.final))

        (string) @string2
        "=" @operator
      `,
      );

      const languageMode = new TreeSitterLanguageMode({
        grammar,
        buffer,
        grammars: lumine.grammars,
      });
      buffer.setLanguageMode(languageMode);
      buffer.setText(dedent`
        // this is a comment
        const foo = "ahaha";
      `);
      await languageMode.ready;

      let { scopeResolver, captures } = await getAllCaptures(grammar, languageMode);

      for (let capture of captures) {
        let { name } = capture;
        let result = scopeResolver.store(capture);
        if (name === "string0") {
          assert.equal(!!result, true);
        }
        if (name === "string1") {
          assert.equal(!!result, true);
        }
        if (name === "string2") {
          assert.equal(!!result, false);
        }
      }
    });

    it("rejects scopes for ranges that have already been claimed if set with (#set! capture.shy true)", async () => {
      await grammar.setQueryForTest(
        "highlightsQuery",
        `
        (comment) @comment
        (string "\\"") @string.double
        ((string) @string.other (#set! capture.shy true))
        "=" @operator
      `,
      );

      const languageMode = new TreeSitterLanguageMode({
        grammar,
        buffer,
        grammars: lumine.grammars,
      });
      buffer.setLanguageMode(languageMode);
      buffer.setText(dedent`
        // this is a comment
        const foo = "ahaha";
        const bar = 'troz'
      `);
      await languageMode.ready;

      let { scopeResolver, captures } = await getAllCaptures(grammar, languageMode);

      let first = true;
      for (let capture of captures) {
        let { name } = capture;
        let result = scopeResolver.store(capture);
        // First string.other should fail; second should succeed.
        if (name === "string.other") {
          let expected = first ? false : true;
          first = false;
          assert.equal(!!result, expected);
        }
      }
    });

    it("rejects scopes for ranges that fail test.first or test.last", async () => {
      await grammar.setQueryForTest(
        "highlightsQuery",
        `
        ((string_fragment) @impossible.first
          (#is? test.first true))
        ((string_fragment) @impossible.last
          (#is? test.last true))
        ((string) "'" @punctuation.first
          (#is? test.first true))
        ((string) "'" @punctuation.last
          (#is? test.last true))
      `,
      );

      const languageMode = new TreeSitterLanguageMode({
        grammar,
        buffer,
        grammars: lumine.grammars,
      });
      buffer.setLanguageMode(languageMode);
      buffer.setText(dedent`
        // this is a comment
        const foo = "ahaha";
        const bar = 'troz'
      `);
      await languageMode.ready;

      let { scopeResolver, captures } = await getAllCaptures(grammar, languageMode);

      for (let capture of captures) {
        let { node, name } = capture;
        let result = scopeResolver.store(capture);
        // Impossible for string_fragment to be the first or last child.
        if (name.startsWith("impossible")) {
          assert.equal(!!result, false);
        }

        if (name === "punctuation.first") {
          assert.equal(node.id, node.parent.lastChild.id);
        } else if (name === "punctuation.last") {
          assert.equal(node.id, node.parent.firstChild.id);
        }
      }
    });

    it("supports test.firstOfType and test.lastOfType", async () => {
      await grammar.setQueryForTest(
        "highlightsQuery",
        `
        (formal_parameters (identifier) @first-param
          (#is? test.firstOfType identifier))
        (formal_parameters (identifier) @last-param
          (#is? test.lastOfType identifier))

        (formal_parameters "," @first-comma
          (#is? test.firstOfType ","))
        (formal_parameters "," @last-comma
          (#is? test.lastOfType ","))
      `,
      );

      const languageMode = new TreeSitterLanguageMode({
        grammar,
        buffer,
        grammars: lumine.grammars,
      });
      buffer.setLanguageMode(languageMode);
      buffer.setText(dedent`
        function foo (bar, baz, thud, troz) {}
      `);
      await languageMode.ready;

      let { scopeResolver, captures } = await getAllCaptures(grammar, languageMode);

      let matched = [];
      for (let capture of captures) {
        let range = scopeResolver.store(capture);
        if (range) {
          matched.push([capture, range]);
        }
      }

      assert.equal(matched.length, 4);

      assert.deepEqual(
        matched.map((pair) => {
          return pair[0].name;
        }),
        ["first-param", "first-comma", "last-comma", "last-param"],
      );
    });

    it("supports test.lastTextOnRow through query matches", async () => {
      await grammar.setQueryForTest(
        "highlightsQuery",
        `
        ("||" @hanging-logical-operator
          (#is? test.lastTextOnRow true))
      `,
      );

      const languageMode = new TreeSitterLanguageMode({
        grammar,
        buffer,
        grammars: lumine.grammars,
      });
      buffer.setLanguageMode(languageMode);
      buffer.setText(dedent`
        let x = foo ||
          bar;

        let y = foo || bar;
      `);
      await languageMode.ready;

      let { scopeResolver, captures } = await getAllCaptures(grammar, languageMode);

      let matched = [];
      for (let capture of captures) {
        let range = scopeResolver.store(capture);
        if (range) {
          matched.push(capture);
        }
      }

      assert.equal(matched.length, 1);
      assert.equal(matched[0].node.startPosition.row, 0);

      assert.deepEqual(
        matched.map((capture) => capture.name),
        ["hanging-logical-operator"],
      );
    });

    it("supports test.firstTextOnRow", async () => {
      await grammar.setQueryForTest(
        "highlightsQuery",
        `
        ("||" @hanging-logical-operator
          (#is? test.firstTextOnRow true))
      `,
      );

      const languageMode = new TreeSitterLanguageMode({
        grammar,
        buffer,
        grammars: lumine.grammars,
      });
      buffer.setLanguageMode(languageMode);
      buffer.setText(dedent`
        let x = foo
          || bar;

        let y = foo || bar;
      `);
      await languageMode.ready;

      let { scopeResolver, captures } = await getAllCaptures(grammar, languageMode);

      let matched = [];
      for (let capture of captures) {
        let range = scopeResolver.store(capture);
        if (range) {
          matched.push(capture);
        }
      }

      assert.equal(matched.length, 1);
      assert.equal(matched[0].node.startPosition.row, 1);

      assert.deepEqual(
        matched.map((capture) => capture.name),
        ["hanging-logical-operator"],
      );
    });

    it("reuses positive and negative ancestor results only within one tree and pass", () => {
      const resolver = new ScopeResolver({ buffer, grammar });
      const test = (node, type) =>
        ScopeResolver.TESTS.descendantOfType(node, type, undefined, resolver);
      let reads = 0;
      const tree = {};
      const outer = { id: 1, type: "function", tree };
      const parent = {
        id: 2,
        type: "block",
        tree,
        get parent() {
          reads++;
          return outer;
        },
      };
      for (let id = 3; id < 103; id++) {
        const node = { id, type: "identifier", parent, tree };
        assert.equal(test(node, "function method"), true);
        assert.equal(test(node, "comment"), false);
      }
      assert.equal(reads, 2);
      assert.equal(test(parent, "block"), false);
      assert.equal(test({ tree, parent }, "block"), true);
      assert.equal(reads, 3);
      const other = {};
      assert.equal(
        test({ tree: other, parent: { id: 2, type: "comment", tree: other } }, "comment"),
        true,
      );
      resolver.reset();
      assert.equal(test({ tree, parent }, "comment"), false);
      assert.equal(reads, 4);
      resolver.destroy();
    });

    it("supports test.descendantOfType", async () => {
      await grammar.setQueryForTest(
        "highlightsQuery",
        `
        ("," @comma-inside-function
          (#is? test.descendantOfType function_declaration))
      `,
      );

      const languageMode = new TreeSitterLanguageMode({
        grammar,
        buffer,
        grammars: lumine.grammars,
      });
      buffer.setLanguageMode(languageMode);
      buffer.setText(dedent`
        let foo, bar, baz;
        function foo (one, two, three) {}
      `);
      await languageMode.ready;

      let matched = await getAllMatches(grammar, languageMode);

      assert.equal(matched.length, 2);
      assert.equal(
        matched.every((cap) => {
          return cap.node.startPosition.row === 1;
        }),
        true,
      );
    });

    it("supports test.descendantOfType (multiple values)", async () => {
      await grammar.setQueryForTest(
        "highlightsQuery",
        `
        ("," @comma-inside-function
          (#is? test.descendantOfType "function_declaration generator_function_declaration"))
      `,
      );

      const languageMode = new TreeSitterLanguageMode({
        grammar,
        buffer,
        grammars: lumine.grammars,
      });
      buffer.setLanguageMode(languageMode);
      buffer.setText(dedent`
        let foo, bar, baz;
        function foo (one, two, three) {}
        function* bar(one, two, three) {}
      `);
      await languageMode.ready;

      let matched = await getAllMatches(grammar, languageMode);

      assert.equal(matched.length, 4);
      assert.equal(
        matched.every((cap, index) => {
          let expectedRow = index >= 2 ? 2 : 1;
          return cap.node.startPosition.row === expectedRow;
        }),
        true,
      );
    });

    it("supports test.typeAt and test.textAt", async () => {
      await grammar.setQueryForTest(
        "highlightsQuery",
        `
        ((identifier) @target-argument
          (#is? test.typeAt "parent arguments")
          (#is? test.textAt "parent.previousNamedSibling target"))
      `,
      );

      const languageMode = new TreeSitterLanguageMode({
        grammar,
        buffer,
        grammars: lumine.grammars,
      });
      buffer.setLanguageMode(languageMode);
      buffer.setText("target(one); other(two);");
      await languageMode.ready;

      const matched = await getAllMatches(grammar, languageMode);
      assert.equal(matched.length, 1);
      assert.equal(matched[0].name, "target-argument");
      assert.equal(matched[0].node.text, "one");
    });

    it("supports test.matchAt with a relative node descriptor and cached regex", async () => {
      await grammar.setQueryForTest(
        "highlightsQuery",
        `
        ((identifier) @target-argument
          (#is? test.typeAt "parent arguments")
          (#is? test.matchAt "parent.previousNamedSibling ^target(?:Async)?$"))
      `,
      );

      const languageMode = new TreeSitterLanguageMode({
        grammar,
        buffer,
        grammars: lumine.grammars,
      });
      buffer.setLanguageMode(languageMode);
      buffer.setText("target(one); other(two); targetAsync(three);");
      await languageMode.ready;

      const matched = await getAllMatches(grammar, languageMode);
      assert.deepEqual(
        matched.map((capture) => capture.node.text),
        ["one", "three"],
      );
      assert.equal(languageMode.rootLanguageLayer.scopeResolver.patternCache.size, 1);
    });

    it("supports test.field from a field value rooted capture", async () => {
      await grammar.setQueryForTest(
        "highlightsQuery",
        `
        ((identifier) @function-name
          (#is? test.field function))
      `,
      );

      const languageMode = new TreeSitterLanguageMode({
        grammar,
        buffer,
        grammars: lumine.grammars,
      });
      buffer.setLanguageMode(languageMode);
      buffer.setText("target(one); other(two);");
      await languageMode.ready;

      const matched = await getAllMatches(grammar, languageMode);
      assert.deepEqual(
        matched.map((capture) => capture.node.text),
        ["target", "other"],
      );
    });

    it("supports test.ancestorOfType", async () => {
      await grammar.setQueryForTest(
        "highlightsQuery",
        `
        ((function_declaration) @function-with-semicolons
          (#is? test.ancestorOfType ";"))
      `,
      );

      const languageMode = new TreeSitterLanguageMode({
        grammar,
        buffer,
        grammars: lumine.grammars,
      });
      buffer.setLanguageMode(languageMode);
      buffer.setText(dedent`
        function foo () {}
        function bar () {
          console.log(false);
        }
      `);
      await languageMode.ready;

      let matched = await getAllMatches(grammar, languageMode);

      assert.equal(matched.length, 1);
      assert.equal(matched[0].node.text.includes("function bar"), true);
    });

    it("supports test.ancestorOfType (multiple values)", async () => {
      await grammar.setQueryForTest(
        "highlightsQuery",
        `
        ((function_declaration) @function-with-semicolons-or-booleans
          (#is? test.ancestorOfType "; false"))
      `,
      );

      const languageMode = new TreeSitterLanguageMode({
        grammar,
        buffer,
        grammars: lumine.grammars,
      });
      buffer.setLanguageMode(languageMode);
      buffer.setText(dedent`
        function foo () {}
        function bar () {
          console.log(false);
        }
        function baz () {
          console.log(false)
        }
      `);
      await languageMode.ready;

      let matched = await getAllMatches(grammar, languageMode);

      assert.equal(matched.length, 2);
      assert.equal(matched[0].node.text.includes("function ba"), true);
      assert.equal(matched[1].node.text.includes("function ba"), true);
    });

    it("supports test.descendantOfNodeWithData (without value)", async () => {
      await grammar.setQueryForTest(
        "highlightsQuery",
        `
        ((function_declaration) @_IGNORE_
          (#match? @_IGNORE_ "foo")
          (#set! isSpecialFunction true))

        ("," @special-comma
          (#is? test.descendantOfNodeWithData isSpecialFunction))
      `,
      );

      const languageMode = new TreeSitterLanguageMode({
        grammar,
        buffer,
        grammars: lumine.grammars,
      });
      buffer.setLanguageMode(languageMode);
      buffer.setText(dedent`
        function foo (bar, baz, thud) {}
        function bar (lorem, ipsum, dolor) {}
      `);
      await languageMode.ready;

      let matched = await getAllMatches(grammar, languageMode);

      assert.equal(matched.length, 2);
      assert.equal(
        matched.every((cap) => {
          return cap.node.startPosition.row === 0 && cap.node.text === ",";
        }),
        true,
      );
    });

    it("supports test.descendantOfNodeWithData (with right value)", async () => {
      await grammar.setQueryForTest(
        "highlightsQuery",
        `
        ((function_declaration) @_IGNORE_
          (#match? @_IGNORE_ "foo" )
          (#set! isSpecialFunction "troz"))

        ("," @special-comma
          (#is? test.descendantOfNodeWithData "isSpecialFunction troz"))
      `,
      );

      const languageMode = new TreeSitterLanguageMode({
        grammar,
        buffer,
        grammars: lumine.grammars,
      });
      buffer.setLanguageMode(languageMode);
      buffer.setText(dedent`
        function foo (bar, baz, thud) {}
        function bar (lorem, ipsum, dolor) {}
      `);
      await languageMode.ready;

      let matched = await getAllMatches(grammar, languageMode);

      assert.equal(matched.length, 2);
      assert.equal(
        matched.every((cap) => {
          return cap.node.startPosition.row === 0 && cap.node.text === ",";
        }),
        true,
      );
    });

    it("supports test.descendantOfNodeWithData (with wrong value)", async () => {
      await grammar.setQueryForTest(
        "highlightsQuery",
        `
        ((function_declaration) @_IGNORE_
          (#match? @_IGNORE_ "foo")
          (#set! isSpecialFunction "troz"))

        ("," @special-comma
          (#is? test.descendantOfNodeWithData "isSpecialFunction zort"))
      `,
      );

      const languageMode = new TreeSitterLanguageMode({
        grammar,
        buffer,
        grammars: lumine.grammars,
      });
      buffer.setLanguageMode(languageMode);
      buffer.setText(dedent`
        function foo (bar, baz, thud) {}
        function bar (lorem, ipsum, dolor) {}
      `);
      await languageMode.ready;

      let matched = await getAllMatches(grammar, languageMode);

      // Wrong value, so test shouldn't pass.
      assert.equal(matched.length, 0);
    });

    it("supports test.type", async () => {
      await grammar.setQueryForTest(
        "highlightsQuery",
        `
        (formal_parameters _ @function-comma
          (#is? test.type ","))
      `,
      );

      const languageMode = new TreeSitterLanguageMode({
        grammar,
        buffer,
        grammars: lumine.grammars,
      });
      buffer.setLanguageMode(languageMode);
      buffer.setText(dedent`
        function foo (bar, baz, thud) {}
      `);
      await languageMode.ready;

      let matched = await getAllMatches(grammar, languageMode);

      assert.equal(matched.length, 2);
      assert.equal(
        matched.every((cap) => {
          return cap.node.text === ",";
        }),
        true,
      );
    });

    it("supports test.type with multiple types", async () => {
      await grammar.setQueryForTest(
        "highlightsQuery",
        `
        (formal_parameters _ @thing
          (#is? test.type ", identifier"))
      `,
      );

      const languageMode = new TreeSitterLanguageMode({
        grammar,
        buffer,
        grammars: lumine.grammars,
      });
      buffer.setLanguageMode(languageMode);
      buffer.setText(dedent`
        function foo (bar, baz, thud) {}
      `);
      await languageMode.ready;

      let matched = await getAllMatches(grammar, languageMode);

      assert.equal(matched.length, 5);
    });

    it("supports test.hasError", async () => {
      await grammar.setQueryForTest(
        "highlightsQuery",
        `
        ((statement_block) @messed-up-statement-block
          (#is? test.hasError true))
      `,
      );

      const languageMode = new TreeSitterLanguageMode({
        grammar,
        buffer,
        grammars: lumine.grammars,
      });
      buffer.setLanguageMode(languageMode);
      buffer.setText(dedent`
        function foo (bar, baz, thud) {
          if !troz zort();
        }
      `);
      await languageMode.ready;

      let matched = await getAllMatches(grammar, languageMode);

      assert.equal(matched.length, 1);
      assert.equal(
        matched.every((cap) => {
          return cap.name === "messed-up-statement-block" && cap.node.hasError;
        }),
        true,
      );
    });

    it("supports test.root", async () => {
      await grammar.setQueryForTest(
        "highlightsQuery",
        `
        ((_) @is-root
          (#is? test.root true))
      `,
      );

      const languageMode = new TreeSitterLanguageMode({
        grammar,
        buffer,
        grammars: lumine.grammars,
      });
      buffer.setLanguageMode(languageMode);
      buffer.setText(dedent`
        function foo (bar, baz, thud) {
          if (!troz) { zort(); }
        }
      `);
      await languageMode.ready;

      let matched = await getAllMatches(grammar, languageMode);

      assert.equal(matched.length, 1);
      assert.equal(
        matched.every((cap) => {
          return cap.name === "is-root" && cap.node.type === "program" && !cap.node.parent;
        }),
        true,
      );
    });

    it("supports test.lastTextOnRow", async () => {
      await grammar.setQueryForTest(
        "highlightsQuery",
        `
        ("||" @orphaned-operator
          (#is? test.lastTextOnRow true))
      `,
      );

      const languageMode = new TreeSitterLanguageMode({
        grammar,
        buffer,
        grammars: lumine.grammars,
      });
      buffer.setLanguageMode(languageMode);
      buffer.setText(dedent`
        function foo (bar, baz, thud) {
          if (true || false) { console.log('logic!'); }
          return true ||
            false;
        }
      `);
      await languageMode.ready;

      let matched = await getAllMatches(grammar, languageMode);
      assert.equal(matched.length, 1);
      for (let cap of matched) {
        assert.equal(cap.name, "orphaned-operator");
        assert.equal(cap.node.type, "||");
        assert.equal(cap.node.startPosition.row, 2);
      }
    });

    it("supports test.rangeWithData (without value)", async () => {
      await grammar.setQueryForTest(
        "highlightsQuery",
        `
        ((true) @_IGNORE_ (#set! isTrue true))
        ([ (true) (false) ] @optimistic-boolean
          (#is? test.rangeWithData isTrue))
      `,
      );

      const languageMode = new TreeSitterLanguageMode({
        grammar,
        buffer,
        grammars: lumine.grammars,
      });
      buffer.setLanguageMode(languageMode);
      buffer.setText(dedent`
        function foo (bar, baz, thud) {
          if (true || false) { console.log('logic!'); }
          return true || false;
        }
      `);
      await languageMode.ready;

      let matched = await getAllMatches(grammar, languageMode);

      assert.equal(matched.length, 2);
      for (let cap of matched) {
        assert.equal(cap.name, "optimistic-boolean");
        assert.equal(cap.node.text, "true");
      }
    });

    it("supports test.rangeWithData (with right value)", async () => {
      await grammar.setQueryForTest(
        "highlightsQuery",
        `
        ((true) @_IGNORE_ (#set! isTrue "exactly"))
        ([ (true) (false) ] @optimistic-boolean
          (#is? test.rangeWithData "isTrue exactly"))
      `,
      );

      const languageMode = new TreeSitterLanguageMode({
        grammar,
        buffer,
        grammars: lumine.grammars,
      });
      buffer.setLanguageMode(languageMode);
      buffer.setText(dedent`
        function foo (bar, baz, thud) {
          if (true || false) { console.log('logic!'); }
          return true || false;
        }
      `);
      await languageMode.ready;

      let matched = await getAllMatches(grammar, languageMode);

      assert.equal(matched.length, 2);
      for (let cap of matched) {
        assert.equal(cap.name, "optimistic-boolean");
        assert.equal(cap.node.text, "true");
      }
    });

    it("supports test.rangeWithData (with wrong value)", async () => {
      await grammar.setQueryForTest(
        "highlightsQuery",
        `
        ((true) @_IGNORE_ (#set! isTrue "perhaps"))
        ([ (true) (false) ] @optimistic-boolean
          (#is? test.rangeWithData "isTrue exactly"))
      `,
      );

      const languageMode = new TreeSitterLanguageMode({
        grammar,
        buffer,
        grammars: lumine.grammars,
      });
      buffer.setLanguageMode(languageMode);
      buffer.setText(dedent`
        function foo (bar, baz, thud) {
          if (true || false) { console.log('logic!'); }
          return true || false;
        }
      `);
      await languageMode.ready;

      let matched = await getAllMatches(grammar, languageMode);

      // Values don't match, so the test shouldn't pass.
      assert.equal(matched.length, 0);
    });

    it("supports test.startsOnSameRowAs", async () => {
      await grammar.setQueryForTest(
        "highlightsQuery",
        `
        ((false) @non-hanging-false
          (#is? test.startsOnSameRowAs parent.startPosition))
      `,
      );

      const languageMode = new TreeSitterLanguageMode({
        grammar,
        buffer,
        grammars: lumine.grammars,
      });
      buffer.setLanguageMode(languageMode);
      buffer.setText(dedent`
        function foo (bar, baz, thud) {
          if (true || false) { console.log('logic!'); }
          return true ||
            false;
        }
      `);
      await languageMode.ready;

      let matched = await getAllMatches(grammar, languageMode);

      assert.equal(matched.length, 1);
      for (let cap of matched) {
        assert.equal(cap.name, "non-hanging-false");
        assert.equal(cap.node.text, "false");
        assert.equal(cap.node.startPosition.row, 1);
      }
    });

    it("supports test.endsOnSameRowAs", async () => {
      await grammar.setQueryForTest(
        "highlightsQuery",
        `
        ((true) @non-hanging-true
          (#is? test.endsOnSameRowAs parent.endPosition))
      `,
      );

      const languageMode = new TreeSitterLanguageMode({
        grammar,
        buffer,
        grammars: lumine.grammars,
      });
      buffer.setLanguageMode(languageMode);
      buffer.setText(dedent`
        function foo (bar, baz, thud) {
          if (true || false) { console.log('logic!'); }
          return true ||
            false;
        }
      `);
      await languageMode.ready;

      let matched = await getAllMatches(grammar, languageMode);

      assert.equal(matched.length, 1);
      for (let cap of matched) {
        assert.equal(cap.name, "non-hanging-true");
        assert.equal(cap.node.text, "true");
        assert.equal(cap.node.startPosition.row, 1);
      }
    });

    it("supports test.config (with no arguments)", async () => {
      lumine.config.set("core.careAboutBooleans", true);

      await grammar.setQueryForTest(
        "highlightsQuery",
        `
        ([(true) (false)] @boolean
          (#is? test.config core.careAboutBooleans))
      `,
      );

      const languageMode = new TreeSitterLanguageMode({
        grammar,
        buffer,
        config: lumine.config,
        grammars: lumine.grammars,
      });
      buffer.setLanguageMode(languageMode);
      buffer.setText(dedent`
        function foo (bar, baz, thud) {
          if (true || false) { console.log('logic!'); }
          return true || false;
        }
      `);
      await languageMode.ready;

      let matched = await getAllMatches(grammar, languageMode);
      assert.equal(matched.length, 4);

      lumine.config.set("core.careAboutBooleans", false);

      matched = await getAllMatches(grammar, languageMode);
      assert.equal(matched.length, 0);
    });

    it("supports test.config (with boolean arguments)", async () => {
      lumine.config.set("core.careAboutBooleans", true);

      await grammar.setQueryForTest(
        "highlightsQuery",
        `
        ([(true) (false)] @boolean
          (#is? test.config "core.careAboutBooleans true"))
      `,
      );

      const languageMode = new TreeSitterLanguageMode({
        grammar,
        buffer,
        config: lumine.config,
        grammars: lumine.grammars,
      });
      buffer.setLanguageMode(languageMode);
      buffer.setText(dedent`
        function foo (bar, baz, thud) {
          if (true || false) { console.log('logic!'); }
          return true || false;
        }
      `);
      await languageMode.ready;

      let matched = await getAllMatches(grammar, languageMode);
      assert.equal(matched.length, 4);

      lumine.config.set("core.careAboutBooleans", false);

      matched = await getAllMatches(grammar, languageMode);
      assert.equal(matched.length, 0);
    });

    it("supports test.config (with number arguments)", async () => {
      lumine.config.set("core.careAboutBooleans", 0);

      await grammar.setQueryForTest(
        "highlightsQuery",
        `
        ([(true) (false)] @boolean
        (#is? test.config "core.careAboutBooleans 0"))
      `,
      );

      const languageMode = new TreeSitterLanguageMode({
        grammar,
        buffer,
        config: lumine.config,
        grammars: lumine.grammars,
      });
      buffer.setLanguageMode(languageMode);
      buffer.setText(dedent`
        function foo (bar, baz, thud) {
        if (true || false) { console.log('logic!'); }
        return true || false;
        }
      `);
      await languageMode.ready;

      let matched = await getAllMatches(grammar, languageMode);
      assert.equal(matched.length, 4);

      lumine.config.set("core.careAboutBooleans", 1);

      matched = await getAllMatches(grammar, languageMode);
      assert.equal(matched.length, 0);
    });

    it("supports test.config (with string arguments)", async () => {
      lumine.config.set("core.careAboutBooleans", "something");

      await grammar.setQueryForTest(
        "highlightsQuery",
        `
        ([(true) (false)] @boolean
        (#is? test.config "core.careAboutBooleans something"))
      `,
      );

      const languageMode = new TreeSitterLanguageMode({
        grammar,
        buffer,
        config: lumine.config,
        grammars: lumine.grammars,
      });
      buffer.setLanguageMode(languageMode);
      buffer.setText(dedent`
        function foo (bar, baz, thud) {
          if (true || false) { console.log('logic!'); }
          return true || false;
        }
      `);
      await languageMode.ready;

      let scopeResolver = makeScopeResolver(languageMode);

      let matched = await getAllMatchesWithScopeResolver(grammar, languageMode, scopeResolver);
      assert.equal(matched.length, 4);

      lumine.config.set("core.careAboutBooleans", "something-else");

      matched = await getAllMatchesWithScopeResolver(grammar, languageMode, scopeResolver);
      assert.equal(matched.length, 0);

      lumine.config.set("core.careAboutBooleans", "something", {
        scopeSelector: `.${grammar.scopeName}`,
      });

      matched = await getAllMatchesWithScopeResolver(grammar, languageMode, scopeResolver);
      assert.equal(matched.length, 4);

      lumine.config.set("core.careAboutBooleans", "something");

      lumine.config.set("core.careAboutBooleans", "something-else", {
        scopeSelector: `.${grammar.scopeName}`,
      });
      matched = await getAllMatchesWithScopeResolver(grammar, languageMode, scopeResolver);
      assert.equal(matched.length, 0);
    });

    it("supports test.injection", async () => {
      await grammar.setQueryForTest(
        "highlightsQuery",
        `
        ((escape_sequence) @regex-escape
          (#is? test.injection true))
      `,
      );

      let regexGrammar = new TreeSitterGrammar(lumine.grammars, jsRegexGrammarPath, jsRegexConfig);
      await regexGrammar.setQueryForTest(
        "highlightsQuery",
        `
        ((control_escape) @regex-escape
          (#is? test.injection true))
      `,
      );

      lumine.grammars.addGrammar(regexGrammar);

      grammar.addInjectionPoint({
        type: "regex_pattern",
        language: () => "js-regex",
        content: (node) => node,
        languageScope: null,
      });

      const languageMode = new TreeSitterLanguageMode({
        grammar,
        buffer,
        config: lumine.config,
        grammars: lumine.grammars,
      });
      buffer.setText(String.raw`
        function foo (bar, baz, thud) {
          let newline = "\n";
          let newlineRegex = /lor\nem/;
        }
      `);
      buffer.setLanguageMode(languageMode);
      await languageMode.ready;

      let layers = languageMode.getAllLanguageLayers();
      assert.equal(layers.length, 2);
      let matched = [];
      for (let layer of layers) {
        let results = await getAllMatches(layer.grammar, languageMode, layer);
        matched.push(...results);
      }

      assert.equal(matched.length, 1);
      for (let cap of matched) {
        assert.equal(cap.node.startPosition.row, 3);
      }
    });
  });
});
