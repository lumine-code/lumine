const { test } = require("node:test");
const assert = require("node:assert/strict");
const {
  permits,
  permitsLineJoin,
  permitsBatch,
  advance,
  advanceBatch,
  capture,
} = require("../../../src/syntax/analysis/typing-context");
const Range = require("../../../src/text/range");
const policyFile = require.resolve("../../../spec/fixtures/syntax-content-edit-policy");
const grammar = { contentEditPolicies: new Map([["words", policyFile]]) };
const registry = { grammarForScopeName: () => grammar };
const snapshot = () => ({
  rootRules: [],
  contexts: [
    {
      owner: "source.host",
      policy: "words",
      rules: [{ value: "else", start: true, end: true }],
      ranges: [{ start: { row: 1, column: 0 }, end: { row: 4, column: 0 } }],
    },
  ],
});

test("a word join needs one controlling range over both rows and a current policy", () => {
  const context = snapshot();
  const child = context.contexts[0];
  child.scopeName = "source.child";
  child.controlsIndentation = true;
  const range = new Range([2, 6], [3, 10]);
  function accepted(which = range, text = "m", settings = registry) {
    return permitsLineJoin(context, settings, which, "    na", text, "    na" + text + "e = 1");
  }
  assert.equal(accepted(), true);
  assert.equal(accepted(undefined, "μ"), false);
  assert.equal(accepted(new Range([1, 6], [3, 10])), false);
  assert.equal(accepted(new Range([2, 6], [4, 10])), false);
  assert.equal(accepted(new Range([2, 6], [2, 10])), false);
  assert.equal(accepted(undefined, undefined, { grammarForScopeName: () => null }), false);
  context.contextRows = [2, 2];
  assert.equal(accepted(), false);
  context.contextRows = [2, 3];
  assert.equal(accepted(), true);
  context.rootPolicies = ["unknown"];
  assert.equal(accepted(), false);
  context.rootPolicies = [];
  context.contexts.push({
    ...child,
    ranges: [{ start: { row: 3, column: 0 }, end: { row: 3, column: 4 } }],
  });
  assert.equal(accepted(), false);
  context.contexts.pop();
  child.controlsIndentation = false;
  assert.equal(accepted(), false);
  child.controlsIndentation = true;
  child.rules = [{ value: "name", start: true, end: false }];
  assert.equal(accepted(), false);
  child.rules = null;
  assert.equal(accepted(), false);
});

test("rechecks the whole inserted fragment while typing at a certified join", () => {
  const context = snapshot();
  const child = context.contexts[0];
  child.scopeName = "source.child";
  child.controlsIndentation = true;
  const join = {
    oldRange: new Range([2, 6], [3, 10]),
    newRange: new Range([2, 6], [2, 7]),
    get oldText() {
      throw new Error("read the deleted rows");
    },
  };
  let line = "    name = 1";
  const buffer = { lineForRow: () => line, lineLengthForRow: () => line.length };
  const caret = (column) => new Range([2, column], [2, column]);
  const first = advance(context, registry, join, buffer);
  assert.ok(first && !first.contexts, "retained only the current word");
  assert.equal(permits(first, registry, caret(7), "ł", line), true);
  assert.equal(permits(first, registry, caret(7), "x", line), false);
  assert.equal(permits(first, registry, caret(6), "ł", line), false);
  assert.equal(permits(first, registry, new Range([3, 7], [3, 7]), "ł", line), false);
  assert.equal(permits(first, registry, new Range([2, 7], [2, 8]), "ł", line), false);
  assert.equal(permits(first, registry, caret(7), "ł", "    name = 2"), false);
  assert.equal(permits(first, { grammarForScopeName: () => null }, caret(7), "ł", line), false);
  assert.equal(permitsBatch(first, registry, [caret(7), caret(8)], "ł", buffer, null), false);
  const trigger = { ...child, rules: [{ value: "namłe", start: true, end: false }] };
  const limited = advance({ ...context, contexts: [trigger] }, registry, join, buffer);
  assert.ok(limited);
  assert.equal(permits(limited, registry, caret(7), "ł", line), false);
  const split = { oldRange: caret(7), newRange: new Range([2, 7], [3, 0]) };
  assert.equal(advance(first, registry, split, buffer), null);
  assert.equal(advance(first, registry, join, buffer), null);
  assert.equal(advanceBatch(first, registry, [join], buffer), null);
  const next = { oldRange: caret(7), newRange: new Range([2, 7], [2, 8]), oldText: "" };
  line = "    namłe = 1";
  const second = advance(first, registry, next, buffer);
  assert.ok(permits(second, registry, caret(8), "o", line));
  assert.equal(permits(second, registry, caret(8), "x", line), false);
  assert.equal(advance(context, registry, join, { lineLengthForRow: () => 4097 }), null);
});

test("stable content uses child indentation rules and fails closed without a policy", () => {
  const context = snapshot();
  assert.equal(permits(context, registry, new Range([2, 10], [2, 10]), "a", "    value="), true);
  assert.equal(permits(context, registry, new Range([2, 7], [2, 7]), "e", "    els"), false);
  assert.equal(permits(context, registry, new Range([2, 10], [2, 10]), "'", "    value="), false);
  assert.equal(permits(context, registry, new Range([2, 10], [2, 10]), "\n", "    value="), false);
  assert.equal(
    permits(
      context,
      { grammarForScopeName: () => null },
      new Range([2, 10], [2, 10]),
      "a",
      "    value=",
    ),
    false,
  );
  context.contexts[0].rules = null;
  assert.equal(permits(context, registry, new Range([2, 10], [2, 10]), "a", "    value="), false);
});

test("range boundaries, excluded holes, overlapping unknown languages and long rows retain preparation", () => {
  const context = snapshot();
  context.contexts[0].ranges = [
    { start: { row: 2, column: 0 }, end: { row: 2, column: 12 } },
    { start: { row: 2, column: 15 }, end: { row: 3, column: 0 } },
  ];
  for (const [start, end] of [
    [0, 0],
    [12, 12],
    [10, 16],
    [15, 16],
  ])
    assert.equal(
      permits(context, registry, new Range([2, start], [2, end]), "a", "    value = one other"),
      false,
    );
  context.contexts.push({ ...context.contexts[0], policy: null });
  assert.equal(
    permits(context, registry, new Range([2, 10], [2, 10]), "a", "    value = one other"),
    false,
  );
  assert.equal(
    permits(snapshot(), registry, new Range([2, 10], [2, 10]), "a", " ".repeat(5000)),
    false,
  );
});

test("safe edits rebase same-row content boundaries and unsafe edits discard ownership", () => {
  const context = snapshot();
  context.contexts[0].ranges[0].end = { row: 2, column: 20 };
  const change = {
    oldRange: new Range([2, 10], [2, 10]),
    newRange: new Range([2, 10], [2, 11]),
    oldText: "",
  };
  const buffer = { lineLengthForRow: () => 21, lineForRow: () => "    value=aaa trailing" };
  assert.equal(advance(context, registry, change, buffer), context);
  assert.deepEqual(context.contexts[0].ranges[0].end, { row: 2, column: 21 });
  const unsafe = { ...change, newRange: new Range([2, 10], [3, 0]) };
  assert.equal(advance(context, registry, unsafe, buffer), null);
});

test("a local suffix proof discards the rest of the injection forest", () => {
  const context = snapshot();
  const owner = context.contexts[0];
  owner.scopeName = "source.child";
  owner.controlsIndentation = true;
  const line = "    name";
  const at = (row, column) => new Range([row, column], [row, column]);
  const target = at(2, line.length);
  assert.equal(permits(context, registry, target, "[", line), true);
  assert.equal(permits(context, registry, at(1, line.length), "[", line), false);
  assert.equal(permits(context, registry, target, "[", line + " x"), false);
  assert.equal(permits(context, registry, target, "[", line, { indentation: false }), false);
  const change = {
    oldRange: target,
    newRange: new Range([2, line.length], [2, line.length + 1]),
    oldText: "",
  };
  const local = advance(context, registry, change, {
    lineLengthForRow: () => line.length + 1,
    lineForRow: () => line + "[",
  });
  assert.equal(local.wordLine.row, 2);
  assert.equal(local.contexts, undefined);
  assert.equal(permits(local, registry, at(2, 9), "0", line + "["), true);
  assert.equal(permits(local, registry, at(2, 10), "]", line + "[0"), true);
  assert.equal(permits(local, registry, at(3, 9), "0", line + "["), false);
  assert.equal(permits(local, registry, at(2, 7), "e", "    els"), false);
  assert.equal(permits(local, registry, at(2, 9), "\n", line + "["), false);
  context.contexts.push({ ...owner });
  assert.equal(permits(context, registry, target, "[", line), false);
  context.contexts.pop();
  owner.controlsIndentation = false;
  assert.equal(permits(context, registry, target, "[", line), false);
});

test("one-row proofs cannot authorize changes at other cursors", () => {
  const context = snapshot();
  const owner = context.contexts[0];
  owner.scopeName = "source.child";
  owner.controlsIndentation = true;
  const line = "    name";
  const buffer = { lineForRow: () => line, lineLengthForRow: () => line.length };
  const at = (row) => new Range([row, line.length], [row, line.length]);
  const ranges = [at(3), at(2)];
  for (const range of ranges) assert.ok(permits(context, registry, range, "[", line));
  assert.equal(permitsBatch(context, registry, ranges, "[", buffer, null, true), false);
  assert.ok(permitsBatch(context, registry, ranges, "x", buffer, null, true));
  const outside = [at(3), at(0)];
  assert.equal(permitsBatch(context, registry, outside, "x", buffer, null, true), false);
  // When the complete rule set already excludes a match, no ownership is needed.
  assert.ok(permitsBatch(context, registry, outside, "x", buffer, owner.rules, true));
});

test("checks shared rows in buffer order and bounds their combined text", () => {
  const line = "    ls";
  const buffer = { lineForRow: () => line, lineLengthForRow: () => line.length };
  const check = (ranges, text) =>
    permitsBatch(null, registry, ranges, text, buffer, snapshot().contexts[0].rules);
  const ranges = [new Range([1, 6], [1, 6]), new Range([1, 4], [1, 4])];
  assert.equal(check(ranges, "e"), false);
  assert.equal(check(ranges, "x"), true);
  assert.equal(ranges[0].start.column, 6);
  assert.equal(check(ranges, "x".repeat(2048)), false);
  assert.equal(check(ranges, "\r\n"), false);
  assert.equal(check([...ranges, new Range([1, 5], [2, 0])], "x"), false);
  buffer.lineLengthForRow = () => 4097;
  buffer.lineForRow = () => assert.fail("long line read");
  assert.equal(check(ranges, "x"), false);
});

test("roots without policies do not enumerate injection ranges", () => {
  assert.equal(capture({ publicationPending: true }), null);
  assert.equal(
    capture({ rootLanguageLayer: { grammar: { contentEditPolicies: new Map() } } }),
    null,
  );
});

function wordMode(text) {
  const { PieceTree } = require("../../../src/text/model/text-model");
  const source = new PieceTree(text);
  return {
    buffer: { getTextSnapshot: () => source },
    rootLanguageLayer: {
      grammar: {
        scopeName: "source.words",
        queryPaths: {
          wordIndentation: {
            triggers: ["else"],
            excludeCharacter: "%",
            disabledBy: "words.strict",
          },
        },
      },
    },
  };
}

test("checks word triggers against the full edited line and current grammar settings", () => {
  const context = capture(wordMode("first\n    els"));
  let strict = false;
  const config = {
    get(key, options) {
      assert.equal(key, "words.strict");
      assert.deepEqual(options.scope, ["source.words"]);
      return strict;
    },
  };
  const at = new Range([1, 7], [1, 7]);
  const check = (text, line = "    els") => permits(context, { config }, at, text, line);
  assert.equal(check("x"), true);
  assert.equal(check("e"), false);
  assert.equal(check("e", "    els value"), false);
  assert.equal(check("}"), false);
  assert.equal(check("x", "    </tag>"), false);
  assert.equal(check("x", "    prefix%"), false);
  assert.equal(permits(context, { config }, new Range([1, 4], [1, 7]), "x", "    els"), false);
  strict = true;
  assert.equal(check("x"), false);
});

test("Unicode word indentation requires grammar consent and still rejects triggers", () => {
  const context = capture(wordMode("top\n    "));
  const config = { get: () => false };
  const append = (text, line = "    ") =>
    permits(context, { config }, new Range([1, line.length], [1, line.length]), text, line);
  assert.equal(append("ł"), false);
  context.words.unicodeIdentifiers = true;
  for (const word of ["ł", "π", "𐐀", "e\u0301", "样本_2"]) assert.ok(append(word), word);
  assert.ok(append("\u0301", "    étoile"));
  for (const token of ["😀", "\u0301", "\ud800", "\udc00", "x%", "α.", "α\nβ"])
    assert.equal(append(token), false, token);
  assert.equal(append("e", "    els"), false);
  assert.equal(append("π", "    else "), false);
  const line = "    const ćma = 1";
  const rename = () => permits(context, { config }, new Range([1, 10], [1, 13]), "δ", line);
  assert.equal(rename(), false);
  context.words.allowAfterWord = true;
  assert.ok(rename());
  context.words.unicodeIdentifiers = false;
  assert.equal(rename(), false);
});

test("comment words require an unchanged grammar-approved prefix", () => {
  const mode = wordMode("top\n    // word");
  const context = capture(mode);
  const config = { get: () => false };
  const check = (text, line = "    // word", from = line.length, end = from) =>
    permits(context, { config }, new Range([1, from], [1, end]), text, line);
  assert.equal(check("x"), false);
  for (const invalid of ["", " ", "word", "123", "*".repeat(9), true]) {
    context.words.lineCommentPrefix = invalid;
    assert.equal(capture(mode), null);
  }
  context.words.lineCommentPrefix = "//";
  assert.ok(capture(mode));
  assert.ok(check("x"));
  assert.ok(check("value", "    // word", 7, 11));
  assert.equal(check("ł"), false);
  context.words.unicodeIdentifiers = true;
  assert.ok(check("ł"));
  assert.equal(check("x", "    // word", 5, 5), false);
  assert.equal(check("x", "    // word", 4, 11), false);
  assert.equal(check("x", "    /word"), false);
  assert.equal(check("%"), false);
  assert.equal(check("x", "    // %"), false);
  config.get = () => true;
  assert.equal(check("x"), false);
});

test("keeps independent words in a single gap between verified template rows", () => {
  const context = capture(wordMode("top\n    name"));
  context.excludedRows = [
    [3, 5],
    [9, 10],
  ];
  const config = { get: () => false };
  const buffer = { lineForRow: () => "    name", lineLengthForRow: () => 8 };
  const check = (rows, text = "x") =>
    permitsBatch(
      context,
      { config },
      rows.map((row) => new Range([row, 8], [row, 8])),
      text,
      buffer,
      null,
      true,
    );
  assert.ok(check([8, 6, 7]));
  assert.equal(check([1, 7]), false);
  assert.equal(check([2, 3]), false);
  assert.equal(check([6, 8], "%"), false);
  assert.equal(check([11, 6, 7]), false);
  context.wordRow = 6;
  assert.equal(check([6, 7]), false);
});

test("replaces a selected identifier only after an unchanged leading word", () => {
  const mode = wordMode("top\n    const scale = 1");
  const policy = mode.rootLanguageLayer.grammar.queryPaths.wordIndentation;
  const config = { get: () => false };
  const check = (word, line = "    const scale = 1", from = 10, to = 15) =>
    permits(capture(mode), { config }, new Range([1, from], [1, to]), word, line);
  assert.equal(check("w"), false);
  policy.allowAfterWord = true;
  assert.equal(check("w"), true);
  assert.equal(check("wynik2"), true);
  assert.equal(check("w", "    const sca-e = 1"), false);
  assert.equal(check("w", "    const scale = 1", 4, 9), false);
  assert.equal(check("w", "    else  scale = 1"), false);
  assert.equal(check("w", "    const scale = %"), false);
  for (const word of ["", "a.b", "%", "x y", "\n", "a()"]) assert.equal(check(word), false);
  config.get = () => true;
  assert.equal(check("w"), false);
});

test("keeps a verified root word local after editing a document with delimited regions", () => {
  const mode = wordMode("top\n    name\n%open\n    body\nclose%\n    another");
  const policy = mode.rootLanguageLayer.grammar.queryPaths.wordIndentation;
  policy.excludeNodeType = "quoted";
  policy.allowAfterWord = true;
  const close = { type: "%", startIndex: 33, endIndex: 34 };
  const parent = {
    type: "quoted",
    startIndex: 13,
    startPosition: { row: 2 },
    endIndex: close.endIndex,
    endPosition: { row: 4 },
    lastChild: close,
  };
  mode.rootLanguageLayer.tree = {
    rootNode: {
      hasError: false,
      descendantForIndex(index) {
        assert.equal(index, parent.startIndex);
        return { type: "%", parent };
      },
    },
  };
  const context = capture(mode);
  const config = { get: () => false };
  const at = (row) => new Range([row, 8], [row, 8]);
  const check = (state, row, text) => permits(state, { config }, at(row), text, "    name");
  assert.ok(check(context, 1, "."));
  assert.ok(check(context, 5, "x"));
  for (const row of [2, 3, 4]) assert.equal(check(context, row, "x"), false);
  const change = { oldRange: at(1), newRange: new Range([1, 8], [1, 9]), inserted: "." };
  const local = advance(context, registry, change, {});
  assert.ok(check(local, 1, "x"));
  assert.equal(check(local, 5, "x"), false);
  assert.equal(advance(local, registry, { ...change, inserted: "%" }, {}), null);
  assert.equal(
    advance(local, registry, { ...change, oldRange: new Range([1, 7], [1, 8]) }, {}),
    null,
  );
  close.isMissing = true;
  mode.rootLanguageLayer.tree = { ...mode.rootLanguageLayer.tree };
  assert.equal(capture(mode), null);
  close.isMissing = false;
  mode.rootLanguageLayer.tree = { rootNode: { hasError: true } };
  assert.equal(capture(mode), null);
});

test("requires complete known nodes for every delimiter including template types", () => {
  const text = "top\n%value%\n%type%\ntail";
  const mode = wordMode(text);
  const policy = mode.rootLanguageLayer.grammar.queryPaths.wordIndentation;
  const types = ["string", "literal_type"];
  const nodes = new Map(
    ["%value%", "%type%"].map((item, index) => {
      const startIndex = text.indexOf(item);
      const endIndex = startIndex + item.length;
      const parent = {
        type: types[index],
        startIndex,
        endIndex,
        startPosition: { row: index + 1 },
        endPosition: { row: index + 1 },
        lastChild: { type: "%", startIndex: endIndex - 1, endIndex },
      };
      return [startIndex, { type: "%", parent }];
    }),
  );
  mode.rootLanguageLayer.tree = {
    rootNode: { hasError: false, descendantForIndex: (i) => nodes.get(i) },
  };
  policy.excludeNodeType = "string";
  assert.equal(capture(mode), null);
  policy.excludeNodeType = types;
  assert.deepEqual(capture(mode)?.excludedRows, [
    [1, 1],
    [2, 2],
  ]);
  types.pop();
  assert.equal(capture(mode), null);
  types.push("literal_type", null);
  assert.equal(capture(mode), null);
  types.pop();
  nodes.get(text.indexOf("%type%")).parent.lastChild.isMissing = true;
  mode.rootLanguageLayer.tree = { ...mode.rootLanguageLayer.tree };
  assert.equal(capture(mode), null);
});

test("reuses only the most recent checked view of a dense template document", () => {
  const text = "%x%\n".repeat(90) + "  name\n  other\n";
  const mode = wordMode(text);
  const { grammar } = mode.rootLanguageLayer;
  grammar.queryPaths.wordIndentation.excludeNodeType = "quoted";
  let probes = 0;
  const root = {
    hasError: false,
    descendantForIndex(index) {
      probes++;
      if (text[index] !== "%") return { parent: root, startIndex: index };
      return {
        type: "%",
        parent: {
          type: "quoted",
          startIndex: index,
          endIndex: index + 3,
          startPosition: { row: index / 4 },
          endPosition: { row: index / 4 },
          lastChild: { type: "%", startIndex: index + 2, endIndex: index + 3 },
        },
      };
    },
  };
  mode.rootLanguageLayer.tree = { rootNode: root };
  const local = capture(mode, [90, 90]);
  assert.equal(probes, 65);
  assert.deepEqual(capture(mode, [90, 90]), local);
  assert.equal(probes, 65);
  assert.notDeepEqual(capture(mode, [91, 91]), local);
  assert.equal(probes, 66);
  assert.deepEqual(capture(mode, [90, 90]), local);
  assert.equal(probes, 67);
  assert.equal(capture(mode), null);
});

test("keeps a bounded same-row word check after replacing or erasing an identifier", () => {
  const context = capture(wordMode("top\n    const scale"));
  context.words.allowAfterWord = true;
  context.excludedRows = [[3, 5]];
  const edit = {
    oldRange: new Range([1, 10], [1, 15]),
    newRange: new Range([1, 10], [1, 11]),
    oldTextSource: "scale",
    newTextSource: "w",
  };
  let final = "    const w";
  const buffer = { lineForRow: () => final, lineLengthForRow: () => final.length };
  const apply = (changes) => advance(context, registry, changes, buffer);
  const local = apply({
    ...edit,
    get oldText() {
      return assert.fail("materialized a lazy old string");
    },
  });
  assert.equal(local?.wordRow, 1);
  assert.equal(local?.excludedRows, undefined);
  assert.equal(apply({ ...edit, oldTextSource: "a[b]c" }), null);
  assert.equal(apply({ ...edit, oldTextSource: "a" }), null);
  assert.equal(apply({ ...edit, newTextSource: "%" }), null);
  assert.equal(apply({ ...edit, oldRange: new Range([1, 10], [2, 15]) }), null);
  final = "    const ";
  assert.equal(
    apply({ ...edit, newTextSource: "", newRange: new Range([1, 10], [1, 10]) })?.wordRow,
    1,
  );
  final = "w".repeat(4097);
  assert.equal(apply(edit), null);
});

test("limits the document proof and rejects unknown injection owners", () => {
  const mode = wordMode("abc");
  assert.equal(capture(wordMode("abc\n%\nxyz")), null);
  const policy = mode.rootLanguageLayer.grammar.queryPaths.wordIndentation;
  const valid = { ...policy };
  for (const invalid of [{ excludeCharacter: "" }, { excludeCharacter: "%%" }, { triggers: [1] }]) {
    Object.assign(policy, valid, invalid);
    assert.equal(capture(mode), null);
  }
  Object.assign(policy, valid);
  mode.grammarRegistry = { rootLanguageRangesByBuffer: new WeakMap([[mode.buffer, {}]]) };
  assert.equal(capture(mode), null);
  mode.grammarRegistry.rootLanguageRangesByBuffer.delete(mode.buffer);
  mode.rootLanguageLayer.grammar.injectionPointsByType = {
    expression: [{ language: () => "child" }],
  };
  assert.equal(capture(mode), null);
});

test("retains word rules only across a complete journal with no new delimiter", () => {
  const context = capture(wordMode("first"));
  const revision = 9;
  const edit = (inserted) => ({ inserted });
  const journal = { beforeRevision: 7, afterRevision: revision, changes: [edit("\n"), edit("  ")] };
  const buffer = { getTextRevision: () => revision, getPendingAppliedChanges: () => journal };
  const check = (change, previous) => advance(context, registry, change, buffer, previous);
  assert.equal(check(edit("a"), 8), context);
  assert.equal(check(edit("%"), 8), null);
  assert.equal(check(edit("a".repeat(4097)), 8), null);
  assert.equal(check(edit("\n  "), 7), context);
  assert.equal(check(edit("a"), 6), null);
  journal.changes[0] = edit("%");
  assert.equal(check(edit("a"), 7), null);
  journal.changes.pop();
  assert.equal(check(edit("a"), 7), null);
});

test("validates a complete batch against every inserted fragment without reading a lazy string", () => {
  const context = capture(wordMode("first"));
  const buffer = { getTextRevision: () => 132 };
  const edits = Array.from({ length: 128 }, () => ({ newText: "a" }));
  const apply = (previous = 4) => advanceBatch(context, registry, edits, buffer, previous);
  assert.equal(apply(), context);
  assert.equal(apply(3), null);
  edits[120] = { newText: "%" };
  assert.equal(apply(), null);
  edits[120] = {
    get newText() {
      return assert.fail("materialized a lazy batch insertion");
    },
  };
  assert.equal(apply(), null);
  edits[120] = { newTextSource: "a".repeat(4097) };
  assert.equal(apply(), null);
  edits.fill({ newText: "a".repeat(1024) });
  assert.equal(apply(), null);
});

test("only advances injected word checks through independent edits on distinct rows", () => {
  const insert = (row) => ({
    oldRange: new Range([row, 8], [row, 8]),
    newRange: new Range([row, 8], [row, 9]),
    oldText: "",
    newText: "x",
  });
  const edits = [insert(2), insert(3)];
  let final = "    namex";
  const buffer = {
    getTextRevision: () => 9,
    lineLengthForRow: () => final.length,
    lineForRow: () => final,
  };
  const apply = (batch) => advanceBatch(snapshot(), registry, batch, buffer, 7);
  assert.ok(apply(edits));
  assert.equal(apply([insert(2), insert(2)]), null);
  assert.equal(apply([insert(2), insert(5)]), null);
  assert.equal(apply([{ ...insert(2), newRange: new Range([2, 8], [3, 0]) }, insert(3)]), null);
  assert.equal(apply([{ ...insert(2), oldRange: new Range([2, 8], [2, 9]) }, insert(3)]), null);
  final = "    name%";
  assert.equal(apply(edits), null);
});

test("reconstructs injected rows from bounded replacements and rejects incomplete batches", () => {
  const replacement = (row, oldText = "scale") => ({
    oldRange: new Range([row, 8], [row, 8 + oldText.length]),
    newRange: new Range([row, 8], [row, 9]),
    oldText,
    newText: "x",
  });
  const first = replacement(2);
  const second = replacement(3);
  const buffer = {
    getTextRevision: () => 11,
    lineLengthForRow: () => 9,
    lineForRow: () => "    namex",
  };
  const apply = (edit, revision = 9) =>
    advanceBatch(snapshot(), registry, [first, edit], buffer, revision);
  assert.ok(apply(second));
  assert.equal(apply(second, 8), null);
  assert.equal(apply(first), null);
  assert.equal(apply(replacement(3, "a%")), null);
  assert.equal(apply(replacement(3, "a".repeat(4097))), null);
  assert.equal(apply({ ...second, oldText: "s" }), null);
  assert.equal(apply({ ...second, oldRange: new Range([3, 8], [4, 13]) }), null);
  assert.equal(apply({ ...second, newRange: new Range([3, 8], [3, 8]) }), null);
  const deletion = { ...second, newText: "", newRange: new Range([3, 8], [3, 8]) };
  assert.ok(apply(deletion));
  assert.equal(apply({ ...deletion, oldText: "sc%le" }), null);
  assert.equal(apply({ ...deletion, newText: undefined }), null);
  assert.equal(apply({ ...second, newRange: new Range([3, 8], [3, 10]) }), null);
  assert.equal(
    apply({
      ...second,
      get oldText() {
        return assert.fail("materialized a lazy batch deletion");
      },
    }),
    null,
  );
  const context = snapshot();
  context.contexts[0].ranges[0].end.row = 100;
  const large = Array.from({ length: 64 }, (_, i) => replacement(i + 2, "a".repeat(1024)));
  assert.equal(
    advanceBatch(context, registry, large, { ...buffer, getTextRevision: () => 65 }, 1),
    null,
  );
});

test("keeps only the first word on a new interior row with one approved indentation owner", () => {
  const context = snapshot();
  const owner = context.contexts[0];
  owner.scopeName = "source.child";
  owner.controlsIndentation = true;
  const insert = (start, end) => ({
    oldRange: new Range(start, start),
    newRange: new Range(start, end),
  });
  const change = insert([2, 6], [3, 4]);
  const journal = {
    beforeRevision: 7,
    afterRevision: 9,
    changes: [insert([2, 6], [3, 0]), insert([3, 0], [3, 4])],
  };
  const buffer = {
    getTextRevision: () => 9,
    getPendingAppliedChanges: () => journal,
    lineLengthForRow: (row) => (row === 2 ? 6 : 4),
    lineForRow: (row) => (row === 2 ? "ready:" : "    "),
  };
  const update = () => advance(context, registry, change, buffer, 7);
  const next = update();
  const at = (row, column) => new Range([row, column], [row, column]);
  assert.ok(permits(next, registry, at(3, 4), "start", "    "));
  assert.ok(permits(next, registry, at(3, 7), "x", "    els"));
  assert.equal(permits(next, registry, at(3, 7), "e", "    els"), false);
  assert.equal(permits(next, registry, at(3, 4), "%time", "    "), false);
  assert.equal(permits(next, registry, at(4, 4), "x", "    "), false);
  assert.equal(permits(next, registry, at(3, 4), "x", "    suffix"), false);
  owner.controlsIndentation = false;
  assert.equal(update(), null);
  owner.controlsIndentation = true;
  owner.scopeName = "source.other";
  assert.equal(update(), null);
  owner.scopeName = "source.child";
  context.contexts.push(owner);
  assert.equal(update(), null);
  context.contexts.pop();
  journal.changes[1] = insert([3, 1], [3, 4]);
  assert.equal(update(), null);
  journal.changes[1] = insert([3, 0], [3, 4]);
  owner.ranges[0].end.row = 3;
  assert.equal(update(), null);
});

test("policy exceptions and asynchronous results cannot opt an edit into the fast path", (t) => {
  require(policyFile);
  const edit = () => permits(snapshot(), registry, new Range([2, 10], [2, 10]), "a", "    value=");
  const policy = t.mock.method(require.cache[policyFile], "exports", () => {
    throw new Error("Policy failed");
  });
  assert.equal(edit(), false);
  policy.mock.mockImplementation(() => Promise.reject(new Error("Policies must be synchronous")));
  assert.equal(edit(), false);
  policy.mock.mockImplementation(() => "true");
  assert.equal(edit(), false);
});

test("provisional metadata retains only same-revision ownership and exact metadata replaces it", () => {
  const Mode = require("../../../src/syntax/tree-sitter/worker-language-mode");
  const context = snapshot();
  const mode = {
    typingContext: context,
    typingContextRevision: 8,
    typingIndentationEpoch: "current",
    getSyntaxRequestEpoch: () => "current",
  };
  const result = {
    queries: [],
    grammars: [],
    typingContext: null,
    typingContextRevision: 8,
    syntaxReady: false,
  };
  Mode.prototype.receiveMetadata.call(mode, result);
  assert.equal(mode.typingContext, context);
  Mode.prototype.receiveMetadata.call(mode, { ...result, typingContextRevision: 9 });
  assert.equal(mode.typingContext, null);
  mode.typingContext = context;
  Mode.prototype.receiveMetadata.call(mode, {
    ...result,
    typingContextRevision: 9,
    syntaxReady: true,
  });
  assert.equal(mode.typingContext, null);
});

test("capture bounds ownership and refuses a target-owned content filter", () => {
  const child = {
    grammar: {
      queryPaths: { indentsQuery: "empty.scm" },
      queryCache: new Map([["indentsQuery", { typingIndentationRules: [] }]]),
      injectionPointsByType: {},
    },
    injectionPoint: { contentEditPolicy: "words" },
    currentRangesLayer: { getMarkerCount: () => 1 },
    getCurrentRanges: () => [new Range([1, 0], [4, 0])],
  };
  const mode = {
    grammarForLanguageString: () => null,
    rootLanguageLayer: {
      tree: { rootNode: { hasError: false } },
      grammar: { ...grammar, scopeName: "source.host", queryPaths: {}, injectionPointsByType: {} },
      childLayerMarkers: new Set([{ languageLayer: child }]),
    },
  };
  assert.equal(capture(mode).contexts[0].policy, "words");
  mode.rootLanguageLayer.tree.rootNode.hasError = true;
  assert.equal(capture(mode), null);
  mode.rootLanguageLayer.tree.rootNode.hasError = false;
  mode.rootLanguageLayer.grammar.injectionPointsByType = { item: [{ language: () => "dynamic" }] };
  assert.equal(capture(mode), null);
  mode.rootLanguageLayer.grammar.injectionPointsByType.item[0].contentEditPolicy = "words";
  assert.deepEqual(capture(mode).rootPolicies, ["words"]);
  mode.rootLanguageLayer.grammar.injectionPointsByType = {};
  child.grammar.injectionContentRegex = /allowed/;
  assert.equal(capture(mode).contexts[0].policy, null);
  child.currentRangesLayer.getMarkerCount = () => 129;
  assert.equal(capture(mode), null);
});

test("local typing proofs reject uninspected neighbors of the same combined owner", () => {
  const indexed = new Range([1, 0], [8, 0]);
  const child = {
    grammar: {
      queryPaths: { indentsQuery: "empty.scm" },
      queryCache: new Map([["indentsQuery", { typingIndentationRules: [] }]]),
    },
    injectionPoint: { contentEditPolicy: "words" },
    currentRangesLayer: {
      getMarkerCount: () => 2000,
      findMarkers({ intersectsRowRange }) {
        assert.deepEqual(intersectsRowRange, [2, 4]);
        return [{ getRange: () => indexed }];
      },
    },
    getCurrentRanges: () => assert.fail("walked all combined members"),
  };
  const root = {
    tree: { rootNode: { hasError: false } },
    grammar: { ...grammar, scopeName: "source.host", queryPaths: {} },
    childLayerMarkers: new Set(Array.from({ length: 200 }, () => ({}))),
  };
  const mode = {
    grammarForLanguageString: () => null,
    rootLanguageLayer: root,
    injectionsMarkerLayer: {
      getMarkerCount: () => 200,
      findMarkers({ intersectsRowRange }) {
        assert.deepEqual(intersectsRowRange, [2, 4]);
        return [{ languageLayer: child, parentLanguageLayer: root }];
      },
    },
  };
  const context = capture(mode, [2, 4]);
  const line = "    value=";
  const at = (row) => new Range([row, line.length], [row, line.length]);
  assert.ok(permits(context, registry, at(2), "x", line));
  assert.equal(permits(context, registry, at(5), "x", line), false);
  assert.equal(permits(context, registry, at(5), "[", line), false);
  const buffer = { lineForRow: () => line, lineLengthForRow: () => line.length };
  assert.equal(permitsBatch(context, registry, [at(2), at(5)], "x", buffer, null, true), false);
  assert.equal(capture(mode), null);
  mode.hasExternalInjectionContent = true;
  assert.equal(capture(mode, [2, 4]), null);
  mode.hasExternalInjectionContent = false;
  root.rootRangesRestricted = true;
  assert.equal(capture(mode, [2, 4]), null);
});

test("a controlling child can reject indentation independently of opaque parent rules", () => {
  const context = snapshot();
  context.rootRules = null;
  context.contexts[0].controlsIndentation = true;
  const edit = () => permits(context, registry, new Range([2, 10], [2, 10]), "a", "    value=");
  assert.equal(edit(), true);
  context.contexts[0].controlsIndentation = false;
  assert.equal(edit(), false);
  context.contexts[0].controlsIndentation = true;
  context.rootOwner = "source.host";
  context.rootPolicies = ["missing"];
  assert.equal(edit(), false);
  context.rootPolicies = ["words"];
  assert.equal(edit(), true);
});

test("static queries validate policy identifiers without treating them as executable paths", () => {
  const { compileInjectionQuery } = require("../../../src/syntax/tree-sitter/injections");
  const properties = { "injection.language": "python", "injection.content-edit-policy": "words" };
  const query = {
    patternCount: () => 1,
    startIndexForPattern: () => 0,
    captureNames: ["injection.owner", "injection.content"],
    captureQuantifiers: [[3, 3]],
    predicatesForPattern: () => [],
    assertedProperties: [{}],
    refutedProperties: [{}],
    setProperties: [properties],
  };
  assert.equal(compileInjectionQuery(query).get(0).contentEditPolicy, "words");
  for (const invalid of ["", "../policy.js", "Words", "two words", null]) {
    properties["injection.content-edit-policy"] = invalid;
    assert.throws(() => compileInjectionQuery(query), /must name a content edit policy/);
  }
});

test("a policy reached through an alias resolves once while edits, registration and exports stay live", (t) => {
  const localPolicies = new Map([["words", policyFile.slice(0, -3)]]);
  const settings = { grammarForScopeName: () => ({ contentEditPolicies: localPolicies }) };
  const context = snapshot();
  const permitsWord = () =>
    permits(context, settings, new Range([2, 10], [2, 10]), "a", "    value=");
  const previous = require.cache[policyFile];
  const initial = require(policyFile);
  const loaded = require.cache[policyFile];
  t.after(() => {
    loaded.exports = initial;
    if (previous) require.cache[policyFile] = previous;
    else delete require.cache[policyFile];
  });
  const reader = require.cache[require.resolve("../../../src/syntax/analysis/typing-context")];
  const loads = t.mock.method(reader, "require");
  let calls = 0;
  loaded.exports = (edit) => {
    calls++;
    return initial(edit);
  };
  for (let i = 0; i < 128; i++) assert.equal(permitsWord(), true);
  assert.equal(calls, 128);
  assert.equal(loads.mock.callCount(), 1);

  loaded.exports = () => false;
  assert.equal(permitsWord(), false);
  loaded.exports = () => {
    throw new Error("retired");
  };
  assert.equal(permitsWord(), false);
  delete require.cache[policyFile];
  assert.equal(permitsWord(), true);
  assert.equal(loads.mock.callCount(), 2);
  assert.ok(require.cache[policyFile] !== loaded, "reloaded policy");
  localPolicies.set("words", policyFile + ".missing");
  assert.equal(permitsWord(), false);
  localPolicies.delete("words");
  assert.equal(permitsWord(), false);
  localPolicies.set("words", policyFile);
  assert.equal(permitsWord(), true);
});
