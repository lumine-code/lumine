const { test, before } = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const { Parser, Language, Query } = require("web-tree-sitter");
const SourceParser = require("../../../../src/syntax/tree-sitter/parser");
const createQuery = require("../../../../src/syntax/tree-sitter/query/query");
const { runQuery } = require("../../../../src/syntax/tree-sitter/query/query-budget");
let language;
before(async () => {
  await Parser.init();
  language = await Language.load(
    path.resolve(__dirname, "../../../../node_modules/language-json/grammars/json.wasm"),
  );
});
const normalize = (values) =>
  values.map((v) =>
    v.captures
      ? { pattern: v.patternIndex, captures: normalize(v.captures) }
      : {
          name: v.name,
          start: v.node.startIndex,
          end: v.node.endIndex,
          set: v.setProperties,
          asserted: v.assertedProperties,
          refuted: v.refutedProperties,
        },
  );
test("bounded match predicates preserve native captures, quantifiers, negation and predicate order", () => {
  const parser = new SourceParser(language),
    tree = parser.parseSync('["alpha","beta","alpha","🦉","#match?",""]');
  try {
    for (const operator of ["match?", "not-match?", "any-match?", "any-not-match?"])
      for (const pattern of [
        '^"a',
        'a"$',
        '^"alpha"$',
        "[ab]+",
        "^(alpha|beta)",
        "\\btext\\b",
        '^"[a-z]{0,5}"$',
        "",
      ]) {
        const choices = ["alpha", "beta", "🦉", "#match?", ""];
        const operands = choices.map((value) => JSON.stringify(JSON.stringify(value))).join(" ");
        const source = `; Unicode 🦉 and (#match? @ignored "fake")\n((array (string)+ @s) (#not-eq? @s "impossible") (#${operator} @s ${JSON.stringify(pattern)}) (#any-of? @s ${operands}) (#set! kind "value"))`;
        const raw = new Query(language, source),
          bounded = createQuery(language, source);
        try {
          for (const method of ["captures", "matches"])
            assert.deepEqual(
              normalize(bounded[method](tree.rootNode)),
              normalize(raw[method](tree.rootNode)),
              `${operator} ${pattern} ${method}`,
            );
          assert.deepEqual(bounded.predicatesForPattern(0), raw.predicatesForPattern(0));
        } finally {
          raw.delete();
          bounded.delete();
        }
      }
  } finally {
    parser.close();
  }
});
test("only decodes pattern source offsets for mixed native and rewritten text predicates", (t) => {
  const starts = t.mock.method(Query.prototype, "startIndexForPattern");
  const ends = t.mock.method(Query.prototype, "endIndexForPattern");
  const block = [
    "; 🦉 #eq? in a comment",
    "(null) @empty",
    '((number) @n (#any-of? @n "1" "2"))',
    '((number) @n (#match? @n "^[12]$") (#set! role "n") (#custom? @n "a"))',
    '((number) @n (#eq? @n "1") (#not-match? @n "^2$"))',
  ].join("\r\n");
  const source =
    (block + "\r\n").repeat(35) +
    '((number) @n (#match? @n "^1") (#any-of? @n "1" "2") (#not-eq? @n "2"))';
  const raw = new Query(language, source);
  const parser = new SourceParser(language);
  const tree = parser.parseSync("[1,2,null]");
  const query = createQuery(language, source);
  try {
    for (const method of ["matches", "captures"])
      assert.deepEqual(
        normalize(query[method](tree.rootNode)),
        normalize(raw[method](tree.rootNode)),
      );
    assert.deepEqual(query.predicatesForPattern(2), raw.predicatesForPattern(2));
    assert.deepEqual(
      starts.mock.calls.map((call) => call.arguments[0]),
      [140],
    );
    assert.deepEqual(
      ends.mock.calls.map((call) => call.arguments[0]),
      [140],
    );
  } finally {
    raw.delete();
    query.delete();
    parser.close();
  }
});

test("anchored predicates inspect a bounded edge of a huge node while unknown negatives remain limited", () => {
  const parser = new SourceParser(language),
    tree = parser.parseSync('"' + "x".repeat(300000) + 'tail"');
  try {
    for (const [pattern, expected] of [
      ['^"x', true],
      ['tail"$', true],
      ['^"missing', false],
      ['^"x"$', false],
    ]) {
      const query = createQuery(language, `((string) @s (#match? @s ${JSON.stringify(pattern)}))`);
      try {
        const result = runQuery(
          query,
          tree.rootNode,
          {},
          { now: () => 0, maxPredicateTextLength: 64 },
        );
        assert.equal(result.complete, true, pattern);
        assert.equal(result.results.length > 0, expected, pattern);
      } finally {
        query.delete();
      }
    }
    const query = createQuery(language, '((string) @s (#match? @s "missing"))');
    try {
      const result = runQuery(
        query,
        tree.rootNode,
        {},
        { now: () => 0, maxPredicateTextLength: 65536 },
      );
      assert.equal(result.complete, false);
      assert.equal(result.reason, "predicate-text-limit");
    } finally {
      query.delete();
    }
  } finally {
    parser.close();
  }
});

test("Unicode query source indices preserve bounded predicates across pattern boundaries", () => {
  const parser = new SourceParser(language),
    tree = parser.parseSync('"' + "x".repeat(300000) + 'tail"');
  const comment = "; " + "é🦉".repeat(100) + "\r\n";
  const source =
    comment +
    '((string) @head (#match? @head "^\\"x"))\r\n' +
    comment +
    '((string) @tail (#match? @tail "tail\\"$") (#set! position "tail"))\r\n' +
    '((string) @absent (#match? @absent "^\\"missing"))';
  const query = createQuery(language, source);
  try {
    for (const method of ["captures", "matches"]) {
      const result = runQuery(
        query,
        tree.rootNode,
        {},
        { method, now: () => 0, maxPredicateTextLength: 64 },
      );
      assert.equal(result.complete, true, method);
      assert.equal(result.reason, null, method);
      const captures =
        method === "captures" ? result.results : result.results.flatMap((match) => match.captures);
      assert.deepEqual(
        captures.map((capture) => capture.name),
        ["head", "tail"],
      );
      const properties =
        method === "captures" ? captures[1].setProperties : result.results[1].setProperties;
      assert.equal(properties.position, "tail");
    }
  } finally {
    query.delete();
    parser.close();
  }
});
test("custom directives and invalid predicates keep the native validation contract", () => {
  for (const source of [
    '((string) @s (#MATCH? @s "x"))',
    '((string) @s (#custom? @s "(#match? @s nope)"))',
  ]) {
    const raw = new Query(language, source),
      bounded = createQuery(language, source);
    try {
      assert.deepEqual(bounded.predicatesForPattern(0), raw.predicatesForPattern(0));
    } finally {
      raw.delete();
      bounded.delete();
    }
  }
  for (const source of [
    '((string) @s (#match? "x" "x"))',
    "((string) @s (#match? @s))",
    '((string) @s (#match? @s "["))',
  ]) {
    assert.throws(() => new Query(language, source));
    assert.throws(() => createQuery(language, source));
  }
});

test("a fatal native metadata failure is propagated without retrying or deleting poisoned state", () => {
  const originalCount = Query.prototype.patternCount,
    originalDelete = Query.prototype.delete;
  const trap = new WebAssembly.RuntimeError("query metadata trap");
  let calls = 0,
    deletes = 0;
  Query.prototype.patternCount = () => {
    calls++;
    throw trap;
  };
  Query.prototype.delete = () => {
    deletes++;
  };
  try {
    assert.throws(
      () => createQuery(language, '((string) @s (#match? @s "^x"))'),
      (error) => error === trap,
    );
    assert.equal(calls, 1);
    assert.equal(deletes, 0);
  } finally {
    Query.prototype.patternCount = originalCount;
    Query.prototype.delete = originalDelete;
  }
});

test("regular expression predicates handle empty, interleaved and repeated captures", () => {
  for (const operator of ["match?", "not-match?", "any-match?", "any-not-match?"]) {
    const query = createQuery(language, `((string) @s (#${operator} @s "^ok"))`);
    const reference = new Query(language, `((string) @s (#${operator} @s "^ok"))`);
    try {
      for (const names of [[], ["x"], ["ok"], ["ok", "x"], ["x", "ok"], ["x", "x"], ["ok", "ok"]]) {
        const captures = [
          { name: "other", node: { text: "ok" } },
          ...names.flatMap((text) => [
            { name: "s", node: { text } },
            { name: "other", node: { text: "x" } },
          ]),
        ];
        assert.equal(
          query.textPredicates[0][0](captures),
          reference.textPredicates[0][0](captures),
        );
      }
    } finally {
      query.delete();
      reference.delete();
    }
  }
});

test("literal equality can rule out a different length without reading an oversized node", () => {
  const parser = new SourceParser(language);
  const tree = parser.parseSync('"' + "x".repeat(131072) + '"');
  try {
    for (const operator of ["eq?", "not-eq?", "any-eq?", "any-not-eq?"]) {
      const query = createQuery(language, `((string) @s (#${operator} @s "short"))`);
      try {
        for (const method of ["captures", "matches"]) {
          const result = runQuery(
            query,
            tree.rootNode,
            {},
            { method, maxPredicateTextLength: 4, now: () => 0 },
          );
          assert.ok(result.complete, result.reason);
          assert.equal(result.captureCount, operator.includes("not-") ? 1 : 0);
        }
      } finally {
        query.delete();
      }
    }
  } finally {
    parser.close();
  }
});

test("equal UTF-16 lengths still require exact text and foreign readers are authoritative", () => {
  const parser = new SourceParser(language);
  const tree = parser.parseSync('"🦉"');
  const query = createQuery(language, '((string) @s (#eq? @s "\\"ab\\""))');
  try {
    const budget = { now: () => 0, maxPredicateTextLength: 3 };
    assert.equal(runQuery(query, tree.rootNode, {}, budget).reason, "predicate-text-limit");
    assert.equal(
      runQuery(query, tree.rootNode, {}, { ...budget, maxPredicateTextLength: 4 }).captureCount,
      0,
    );
    tree.textCallback = () => '"ab"';
    assert.equal(
      runQuery(query, tree.rootNode, {}, { ...budget, maxPredicateTextLength: 4 }).captureCount,
      1,
    );
    const failure = new Error("foreign read");
    tree.textCallback = () => {
      throw failure;
    };
    const mismatch = createQuery(language, '((string) @s (#eq? @s "longer"))');
    try {
      assert.throws(
        () => runQuery(mismatch, tree.rootNode, {}, { now: () => 0 }),
        (error) => error === failure,
      );
    } finally {
      mismatch.delete();
    }
  } finally {
    query.delete();
    parser.close();
  }
});

test("literal, capture and regular expression predicates keep native order and quantifiers", () => {
  const parser = new SourceParser(language);
  const tree = parser.parseSync("[1,2,1]");
  try {
    for (const operator of ["eq?", "not-eq?", "any-eq?", "any-not-eq?"]) {
      const source = `((array (number) @a (number) @b) (#not-eq? @a @b) (#${operator} @a "1") (#match? @b "^[12]$") (#set! role "n"))`;
      const raw = new Query(language, source),
        query = createQuery(language, source);
      try {
        for (const method of ["captures", "matches"])
          assert.deepEqual(
            normalize(query[method](tree.rootNode)),
            normalize(raw[method](tree.rootNode)),
          );
        assert.deepEqual(query.predicatesForPattern(0), raw.predicatesForPattern(0));
        const predicate = query.textPredicates[0][1],
          native = raw.textPredicates[0][1];
        for (const input of [[], ["1"], ["2"], ["1", "2"], ["2", "1"]]) {
          const captures = input.map((text) => ({ name: "a", node: { text } }));
          assert.equal(predicate(captures), native(captures));
        }
      } finally {
        query.delete();
        raw.delete();
      }
    }
  } finally {
    parser.close();
  }
});
