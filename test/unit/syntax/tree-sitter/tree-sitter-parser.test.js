const { test, before } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { Parser, Language, Tree } = require("web-tree-sitter");
const DocumentParser = require("../../../../src/syntax/tree-sitter/parser");
const PieceTree = require("../../../../src/text/model/piece-tree");
const { DocumentCore } = require("../../../../src/text/model/document-core");
const TreeSitterDocument = require("../../../../src/syntax/tree-sitter/document");
const scheduler = require("../../../../src/syntax/tree-sitter/scheduler");
let language;
before(async () => {
  await Parser.init();
  const grammarPath = require.resolve("language-javascript/grammars/javascript.json");
  const grammar = require("@lumine-code/season").readFileSync(grammarPath);
  language = await Language.load(
    fs.readFileSync(path.join(path.dirname(grammarPath), grammar.treeSitter.grammar)),
  );
});

test("published node text reads only its requested span rather than a parser-sized chunk", (t) => {
  const parser = new DocumentParser(language);
  const source = new PieceTree("const short = 1;\n//" + "x".repeat(60000));
  try {
    const tree = parser.parseSync(source);
    const node = tree.rootNode.descendantsOfType("identifier")[0];
    const slice = source.slice,
      reads = [];
    t.mock.method(PieceTree.prototype, "slice", function (start, end) {
      if (this === source) reads.push([start, end]);
      return slice.call(this, start, end);
    });
    assert.equal(node.text, "short");
    assert.deepEqual(reads, [[node.startIndex, node.endIndex]]);
  } finally {
    parser.close();
  }
});

test("unchanged earlier parser ranges share storage but retain independent revisions and readers", (t) => {
  const parser = new DocumentParser(language);
  const body = "const café = '🦉';\r\n";
  const text = body + "later";
  const includedRanges = [
    {
      startIndex: 0,
      endIndex: body.length,
      startPosition: { row: 0, column: 0 },
      endPosition: { row: 1, column: 0 },
    },
  ];
  const first = parser.parseSync(new PieceTree(text), { includedRanges, revision: 1 });
  const firstNode = first.rootNode;
  const copies = t.mock.method(Tree.prototype, "copy");
  const second = DocumentParser.reuseSnapshot(first, new PieceTree(text + "!"), {
    includedRanges,
    revision: 2,
    edits: [{ startIndex: text.length, oldEndIndex: text.length, newText: "!" }],
  });
  const cursor = second.walk();
  t.after(() => cursor.delete());
  const third = DocumentParser.reuseSnapshot(second, new PieceTree(text), {
    includedRanges,
    revision: 3,
    edits: [{ startIndex: text.length, oldEndIndex: text.length + 1, newText: "" }],
  });
  parser.close();
  assert.equal(copies.mock.callCount(), 0);
  assert.ok(first !== second && second !== third, "published views must be distinct");
  assert.deepEqual(
    [firstNode.tree.input, cursor.tree.input, third.input],
    [text, text + "!", text],
  );
  assert.deepEqual([first.revision, second.revision, third.revision], [1, 2, 3]);
  assert.equal(third.changedRangesBaseRevision, 2);
  assert.deepEqual(third.changedRanges, []);
  assert.equal(cursor.nodeText, body);
  assert.equal(firstNode.text, body);
  assert.throws(() => third.edit({}), /Cannot edit/);
  assert.throws(() => second.delete(), /lifetimes/);
  const read = second.textCallback;
  second.textCallback = () => "X".repeat(body.length);
  assert.equal(cursor.nodeText, "X".repeat(body.length));
  assert.equal(firstNode.text, body);
  assert.equal(third.rootNode.text, body);
  second.textCallback = read;
  const copy = third.copy();
  try {
    assert.equal(copy.rootNode.text, body);
    copy.edit({
      startIndex: 0,
      oldEndIndex: 0,
      newEndIndex: 1,
      startPosition: { row: 0, column: 0 },
      oldEndPosition: { row: 0, column: 0 },
      newEndPosition: { row: 0, column: 1 },
    });
    assert.equal(copy.rootNode.hasChanges, true);
    assert.equal(firstNode.hasChanges, false);
    assert.equal(cursor.nodeText, body);
    assert.deepEqual(third.getIncludedRanges(), includedRanges);
  } finally {
    copy.delete();
  }
});

test("edits touching or temporarily moving a parser range take the ordinary edit path", (t) => {
  const parser = new DocumentParser(language);
  t.after(() => parser.close());
  const source = "  const value = 1;\nnext";
  const end = source.indexOf("\n");
  const includedRanges = [
    {
      startIndex: 2,
      endIndex: end,
      startPosition: { row: 0, column: 2 },
      endPosition: { row: 0, column: end },
    },
  ];
  const first = parser.parseSync(source, { includedRanges });
  const copies = t.mock.method(Tree.prototype, "copy");
  const restored = DocumentParser.reuseSnapshot(first, source, {
    includedRanges,
    revision: 1,
    edits: [
      { startIndex: 0, oldEndIndex: 0, newText: "x" },
      { startIndex: 0, oldEndIndex: 1, newText: "" },
    ],
  });
  assert.equal(copies.mock.callCount(), 1);
  assert.deepEqual(restored.getIncludedRanges(), includedRanges);
  DocumentParser.reuseSnapshot(restored, source.slice(0, end) + " " + source.slice(end), {
    includedRanges,
    revision: 2,
    edits: [{ startIndex: end, oldEndIndex: end, newText: " " }],
  });
  assert.equal(copies.mock.callCount(), 2);
  assert.equal(restored.input, source);
});

test("journal coordinates avoid traversing inserted text again", (t) => {
  const parser = new DocumentParser(language);
  try {
    const previous = parser.parseSync(new PieceTree("const a = 1;"), { revision: 0 });
    const inserted = new PieceTree("longer");
    const positionAt = PieceTree.prototype.positionAt;
    t.mock.method(PieceTree.prototype, "positionAt", function (index) {
      if (this === inserted) throw new Error("Redundant inserted-text traversal");
      return positionAt.call(this, index);
    });
    const tree = parser.parseSync(new PieceTree("const longer = 1;"), {
      previous,
      revision: 1,
      edits: [
        {
          startIndex: 6,
          oldEndIndex: 7,
          newText: inserted,
          startPosition: { row: 0, column: 6 },
          oldEndPosition: { row: 0, column: 7 },
          newEndPosition: { row: 0, column: 12 },
        },
      ],
    });
    assert.equal(tree.incremental, true);
    assert.equal(tree.rootNode.text, "const longer = 1;");
    assert.equal(previous.rootNode.text, "const a = 1;");
  } finally {
    parser.close();
  }
});

test("JS document snapshots parse incrementally without flattening and preserve old nodes", () => {
  const parser = new DocumentParser(language);
  const document = new DocumentCore('const café = "😀";\r\n'.repeat(2000));
  const reader = new TreeSitterDocument(document);
  const flatten = PieceTree.prototype.toString;
  PieceTree.prototype.toString = () => {
    throw new Error("Unexpected full materialization");
  };
  try {
    const first = reader.capture();
    const before = parser.parseSync(first.text, first);
    const oldNode = before.rootNode.namedChild(0);
    document.transact((draft) => draft.replace(6, 10, "longName"));
    const snapshot = reader.capture(before);
    const after = parser.parseSync(snapshot.text, snapshot);
    assert.equal(after.incremental, true);
    assert.equal(after.revision, 1);
    assert.equal(after.rootNode.namedChild(0).text, 'const longName = "😀";');
    assert.equal(oldNode.text, 'const café = "😀";');
    assert.equal(after.rootNode.hasError, false);
    document.undo();
    const undone = reader.capture(after);
    assert.equal(parser.parseSync(undone.text, undone).rootNode.namedChild(0).text, oldNode.text);
    document.redo();
    // Exercise the fallback for edit descriptions that lack point coordinates.
    const replayed = parser.parseSync(document.getTextSnapshot(), {
      previous: before,
      edits: [{ startIndex: 6, oldEndIndex: 10, newText: "longName" }],
      revision: document.getTextRevision(),
    });
    assert.equal(replayed.rootNode.namedChild(0).text, 'const longName = "😀";');
  } finally {
    PieceTree.prototype.toString = flatten;
    reader.close();
    parser.close();
  }
});

test("piece input parses astral characters split between pieces and retains suspended input", async () => {
  const parser = new DocumentParser(language);
  const source = " ".repeat(32767) + "𐐀 = `" + "line\r\n😀".repeat(12000) + "`;";
  const document = new DocumentCore(source);
  try {
    const snapshot = document.snapshot();
    const pending = parser.parse(snapshot.text, { revision: snapshot.revision });
    document.transact((draft) => draft.replace(0, document.getTextSnapshot().length, "changed"));
    const tree = await pending;
    assert.equal(tree.rootNode.hasError, false);
    assert.equal(tree.rootNode.descendantsOfType("identifier")[0].text, "𐐀");
    assert.equal(tree.rootNode.text, source.slice(tree.rootNode.startIndex));
    assert.equal(tree.input, source);
    assert.equal(document.getText(), "changed");
  } finally {
    parser.close();
  }
});

test("published WASM trees preserve old nodes and cursors across edits", () => {
  const parser = new DocumentParser(language);
  try {
    const source = 'const café = "🦉";\r\n';
    const before = parser.parseSync(source, { revision: 1 });
    const node = before.rootNode,
      cursor = node.walk();
    const text = "// heading\r\n" + source;
    const next = parser.parseSync(text, {
      previous: before,
      edits: [{ startIndex: 0, oldEndIndex: 0, newText: "// heading\r\n" }],
      revision: 2,
    });
    assert.equal(next.input, text);
    assert.equal(next.rootNode.text, text);
    assert.equal(node.text, source);
    assert.equal(cursor.nodeText, source);
    assert.equal(before.revision, 1);
    assert.equal(next.revision, 2);
    assert.equal(next.incremental, true);
    assert.throws(() => before.edit({}), /published/);
    assert.throws(() => before.delete(), /lifetimes/);
    cursor.delete();
  } finally {
    parser.close();
  }
});

test("bounded parser and node-text callbacks retain UTF-16 across chunk boundaries", () => {
  const parser = new DocumentParser(language);
  const source = " ".repeat(4095) + "𐐀 = `" + "a\r\n😀".repeat(10000) + "`;";
  const parse = parser.parser.parse.bind(parser.parser);
  parser.parser.parse = (input, previous, options) => {
    assert.equal(typeof input, "function");
    assert.ok(input(0).length <= 4096);
    return parse(input, previous, options);
  };
  try {
    const tree = parser.parseSync(source);
    assert.equal(tree.rootNode.hasError, false);
    assert.equal(
      tree.rootNode.text,
      source.slice(tree.rootNode.startIndex, tree.rootNode.endIndex),
    );
    assert.equal(tree.rootNode.descendantsOfType("identifier")[0].text, "𐐀");
    assert.ok(tree.textCallback(0).length <= 32768);
    const retained = tree.rootNode.descendantsOfType("template_string")[0];
    assert.equal(retained.text, "`" + "a\r\n😀".repeat(10000) + "`");
  } finally {
    parser.close();
  }
});

test("large edit batches use a fresh parse without editing the previous tree", () => {
  const parser = new DocumentParser(language);
  try {
    const source = "const value = 1;\n".repeat(150);
    const before = parser.parseSync(source);
    before.copy = () => {
      throw new Error("Bulk updates must not copy and edit the old tree");
    };
    const edits = Array.from({ length: 150 }, (_, row) => ({
      startIndex: row * 17,
      oldEndIndex: row * 17,
      newText: "// ",
    })).reverse();
    const next = parser.parseSync(
      source
        .split("\n")
        .map((line) => line && "// " + line)
        .join("\n"),
      { previous: before, edits },
    );
    assert.equal(next.incremental, false);
    assert.equal(
      next.rootNode.namedChildren.every((node) => node.type === "comment"),
      true,
    );
    assert.equal(before.rootNode.namedChildren[0].type, "lexical_declaration");
  } finally {
    parser.close();
  }
});

test("a timed-out parse resumes, can be cancelled, and leaves the parser reusable", async () => {
  const parser = new DocumentParser(language);
  try {
    const text = "const value = 1;\n".repeat(20000);
    const options = { revision: 5, edits: [] };
    assert.equal(parser.tryParseSync(text, { ...options, timeoutMicros: 0 }), null);
    let yielded = false;
    setImmediate(() => {
      yielded = true;
    });
    const tree = await parser.parse(text, options);
    assert.equal(yielded, true);
    assert.equal(tree.rootNode.endIndex, text.length);
    assert.equal(tree.revision, 5);
    const controller = new AbortController();
    const pending = parser.parse(text, { signal: controller.signal });
    controller.abort();
    await assert.rejects(pending, { name: "AbortError" });
    assert.equal(parser.parseSync("let next = 1;").rootNode.hasError, false);
  } finally {
    parser.close();
  }
});

test("resuming a parse preserves its native input callback while reattaching the source", async (t) => {
  const parser = new DocumentParser(language);
  const text = new PieceTree("const value = 1;\n".repeat(1000));
  const nativeParse = parser.parser.parse.bind(parser.parser);
  const inputs = [];
  t.mock.method(parser.parser, "parse", (input, previous, options) => {
    inputs.push(input);
    return nativeParse(input, previous, {
      ...options,
      progressCallback: inputs.length === 1 ? () => true : options.progressCallback,
    });
  });
  try {
    assert.equal(parser.tryParseSync(text, { deadline: Infinity }), null);
    const tree = await parser.parse(text);
    assert.ok(inputs.length > 1);
    assert.ok(inputs.every((input) => input === inputs[0]));
    assert.equal(tree.rootNode.endIndex, text.length);
    assert.equal(tree.rootNode.firstNamedChild.text, "const value = 1;");
    assert.equal(inputs[0](0), "");
  } finally {
    parser.close();
  }
});

test("closing a suspended parse settles without publishing a tree", async () => {
  const parser = new DocumentParser(language);
  const pending = parser.parse("const value = 1;\n".repeat(1000));
  parser.close();
  assert.equal(await pending, null);
  parser.close();
});

test("concurrent calls cannot reset the private tree of a suspended parse", async () => {
  const parser = new DocumentParser(language);
  const controller = new AbortController();
  try {
    const pending = parser.parse("const value = 1;\n".repeat(1000), { signal: controller.signal });
    assert.throws(() => parser.parseSync("let other = 2;"), /active parse/);
    assert.throws(() => parser.tryParseSync("let other = 2;"), /active parse/);
    assert.throws(() => parser.reset(), /active parse/);
    await assert.rejects(parser.parse("let other = 2;"), /active parse/);
    controller.abort();
    await assert.rejects(pending, { name: "AbortError" });
    assert.equal(parser.parseSync("let recovered = 3;").rootNode.hasError, false);
  } finally {
    parser.close();
  }
});

test("logger callbacks cannot reenter parsing or free an executing parser", () => {
  const parser = new DocumentParser(language);
  let called = false;
  const logger = () => {
    if (called) return;
    called = true;
    assert.throws(() => parser.parseSync("other;"), /active parse/);
    assert.throws(() => parser.reset(), /active parse/);
    parser.close();
  };
  parser.setLogger(logger);
  assert.equal(parser.getLogger(), logger);
  assert.equal(parser.parseSync("const value = 1;"), null);
  assert.equal(called, true);
  assert.equal(parser.disposed, true);
  parser.close();
  const next = new DocumentParser(language);
  assert.equal(next.parseSync("const intact = 2;").rootNode.hasError, false);
  next.close();
});

test("mixed document and synthetic edits preserve UTF-16 coordinates", () => {
  const parser = new DocumentParser(language);
  try {
    const before = parser.parseSync('let a = "🦉";\r\nlet b = 1;\r\n');
    const text = "//\r\n" + before.input;
    const edits = [
      {
        startIndex: 0,
        oldEndIndex: 0,
        newText: "//\r\n",
        startPosition: { row: 0, column: 0 },
        oldEndPosition: { row: 0, column: 0 },
        newEndPosition: { row: 1, column: 0 },
      },
      { startIndex: 4, oldEndIndex: 7, newText: "let" },
    ];
    const tree = parser.parseSync(text, { previous: before, edits });
    const full = parser.parseSync(text);
    assert.equal(tree.rootNode.toString(), full.rootNode.toString());
    assert.equal(tree.rootNode.text, text);
  } finally {
    parser.close();
  }
});

test("an interrupted incremental parse retains newly included injection content", async () => {
  const regex = await Language.load(
    fs.readFileSync(require.resolve("language-regex/grammars/regex.wasm")),
  );
  const parser = new DocumentParser(regex);
  const source = Array.from({ length: 300 }, (_, i) => `const p${i} = /value${i}+/;\n`).join("");
  function ranges(text) {
    let index = 0;
    return text
      .trimEnd()
      .split("\n")
      .map((line, row) => {
        const start = line.indexOf("/") + 1,
          end = line.lastIndexOf("/");
        const range = {
          startIndex: index + start,
          endIndex: index + end,
          startPosition: { row, column: start },
          endPosition: { row, column: end },
        };
        index += line.length + 1;
        return range;
      });
  }
  try {
    const previous = parser.parseSync(source, { includedRanges: ranges(source) });
    const addition = "const added = /last+/;\n",
      text = source + addition;
    const parse = parser.parser.parse.bind(parser.parser);
    let interrupted = false;
    parser.parser.parse = (input, oldTree, options) =>
      parse(input, oldTree, {
        ...options,
        progressCallback() {
          if (!interrupted && oldTree) {
            interrupted = true;
            return true;
          }
          return false;
        },
      });
    const tree = await parser.parse(text, {
      previous,
      includedRanges: ranges(text),
      revision: 2,
      edits: [{ startIndex: source.length, oldEndIndex: source.length, newText: addition }],
    });
    assert.equal(interrupted, true);
    assert.equal(tree.rootNode.endIndex, ranges(text).at(-1).endIndex);
    assert.equal(tree.rootNode.descendantForIndex(text.lastIndexOf("+")).type, "+");
    assert.equal(previous.input, source);
  } finally {
    parser.close();
  }
});

test("changed boundary hints retain incremental reuse when their source coverage is identical", async (t) => {
  const parser = new DocumentParser(language);
  const control = new Parser().setLanguage(language);
  let controlSeed, controlTree;
  try {
    const line = "const value = 1;\n",
      source = line.repeat(300);
    const previous = parser.parseSync(source);
    const text = source.slice(0, 6) + "w" + source.slice(7);
    const edits = [{ startIndex: 6, oldEndIndex: 7, newText: "w" }];
    const includedRanges = [
      {
        startIndex: 0,
        startPosition: { row: 0, column: 0 },
        endIndex: line.length,
        endPosition: { row: 1, column: 0 },
      },
      {
        startIndex: line.length,
        startPosition: { row: 1, column: 0 },
        endIndex: text.length,
        endPosition: { row: 300, column: 0 },
      },
    ];
    const parse = parser.parser.parse.bind(parser.parser);
    const reset = t.mock.method(parser.parser, "reset");
    const seeds = [];
    let interrupted = false;
    let firstSliceSuspended = false;
    parser.parser.parse = (input, oldTree, options) => {
      seeds.push(oldTree);
      const result = parse(input, oldTree, {
        ...options,
        progressCallback() {
          if (!interrupted && oldTree) {
            interrupted = true;
            return true;
          }
          return false;
        },
      });
      if (seeds.length === 1) firstSliceSuspended = result === null;
      return result;
    };
    const tree = await parser.parse(text, { previous, edits, includedRanges });
    assert.equal(interrupted, true);
    assert.equal(firstSliceSuspended, true, "The first native parse suspended");
    assert.ok(seeds.length > 1, "The parser resumed after suspension");
    assert.equal(reset.mock.callCount(), 0, "The native parser resumed without a reset");
    assert.ok(seeds[0], "The parser received an incremental seed");
    assert.notEqual(seeds[0], previous);
    assert.ok(
      seeds.every((seed) => seed === seeds[0]),
      "Resumed slices used the same edited seed",
    );
    assert.equal(tree.incremental, true);

    // The native parser can rebuild the final statement when it re-lexes EOF.
    // Compare the resumed parse with the subtree reuse of an uninterrupted parse.
    controlSeed = DocumentParser.prepareTree(previous, text, { edits });
    controlTree = control.parse(text, controlSeed, { includedRanges });
    assert.ok(controlTree, "The uninterrupted native parse completed");
    const previousIds = previous.rootNode.namedChildren.map((node) => node.id);
    const reusedStatements = (root) =>
      root.namedChildren.flatMap((node, index) => (node.id === previousIds[index] ? [index] : []));
    const controlReuse = reusedStatements(controlTree.rootNode);
    assert.ok(controlReuse.length > previousIds.length / 3, "The control reused many statements");
    assert.deepEqual(reusedStatements(tree.rootNode), controlReuse);

    assert.deepEqual(tree.getIncludedRanges(), includedRanges);
    assert.equal(tree.rootNode.toString(), controlTree.rootNode.toString());
    assert.equal(tree.rootNode.text, text);
    assert.equal(tree.rootNode.lastNamedChild.endIndex, text.length - 1);
    assert.equal(previous.rootNode.text, source);
  } finally {
    controlTree?.delete();
    controlSeed?.delete();
    control.delete();
    parser.close();
  }
});

test("a long local journal stays incremental and matches a fresh tree after undo", () => {
  const parser = new DocumentParser(language);
  const fresh = new DocumentParser(language);
  const document = new DocumentCore('/* before */\r\nconst café = "😀";\r\n'.repeat(100), {
    historyLimit: 300,
  });
  const reader = new TreeSitterDocument(document);
  const shape = (node) => [
    node.type,
    node.startIndex,
    node.endIndex,
    node.startPosition,
    node.endPosition,
    node.children.map(shape),
  ];
  try {
    const initial = reader.capture();
    const previous = parser.parseSync(initial.text, initial);
    const retained = previous.rootNode.namedChild(1);
    let at = 3;
    for (let i = 0; i < 200; i++) {
      const text = i % 11 === 0 ? "😀\r\n" : "x";
      document.transact((draft) => draft.replace(at, at, text));
      at += text.length;
    }
    const capture = reader.capture(previous);
    assert.equal(capture.edits.length, 1);
    const coordinates = capture.edits.map(
      (edit) =>
        new Proxy(edit, {
          get(target, key) {
            if (key === "newText") throw new Error("Parser must use journal coordinates");
            return Reflect.get(target, key);
          },
        }),
    );
    const updated = parser.parseSync(capture.text, { ...capture, edits: coordinates });
    assert.equal(updated.incremental, true);
    assert.deepEqual(shape(updated.rootNode), shape(fresh.parseSync(capture.text).rootNode));
    for (let i = 0; i < 200; i++) document.undo();
    const undo = reader.capture(updated);
    assert.equal(undo.edits.length, 1);
    const restored = parser.parseSync(undo.text, undo);
    assert.equal(restored.incremental, true);
    assert.deepEqual(shape(restored.rootNode), shape(previous.rootNode));
    assert.equal(retained.text, 'const café = "😀";');
  } finally {
    reader.close();
    parser.close();
    fresh.close();
  }
});

test("disjoint journals retain the bulk fallback instead of widening one edit across untouched text", () => {
  const parser = new DocumentParser(language);
  const document = new DocumentCore("let a = 1;\n".repeat(300));
  const reader = new TreeSitterDocument(document);
  try {
    const first = reader.capture();
    const before = parser.parseSync(first.text, first);
    for (let i = 0; i < 150; i++)
      document.transact((draft) => draft.replace(i * 11 + 4, i * 11 + 5, "b"));
    const capture = reader.capture(before);
    assert.equal(capture.edits.length, 150);
    const tree = parser.parseSync(capture.text, capture);
    assert.equal(tree.incremental, false);
    assert.equal(tree.rootNode.hasError, false);
  } finally {
    reader.close();
    parser.close();
  }
});

function localInjectionDocument({ error = false } = {}) {
  const prefix = "parent text\r\n";
  const suffix = "more parent text\r\n";
  const bodyPrefix = error ? "const ???;\r\n" : "";
  const line = "let café = '😀'; // 😀\r\n";
  const source = prefix + bodyPrefix + line.repeat(3000) + suffix;
  const document = new DocumentCore(source);
  const reader = new TreeSitterDocument(document);
  const range = (text, startIndex = prefix.length, endIndex = text.length - suffix.length) => ({
    startIndex,
    endIndex,
    startPosition: text.positionAt(startIndex),
    endPosition: text.positionAt(endIndex),
  });
  const replace = ({ count = 128, stride = 1, inserted = "🦉x", touchStart = false } = {}) => {
    let delta = 0;
    document.transact((draft) => {
      for (let edit = 0; edit < count; edit++) {
        const index =
          prefix.length +
          bodyPrefix.length +
          line.lastIndexOf("😀") +
          edit * stride * line.length +
          delta;
        draft.replace(index, index + 2, inserted);
        delta += inserted.length - 2;
      }
      if (touchStart) draft.replace(prefix.length, prefix.length, " ");
    });
  };
  return { source, reader, range, replace, rowUnits: line.length };
}

function observeLocalInjectionReplay(t, onFirstEdit) {
  const parser = new DocumentParser(language);
  const fresh = new DocumentParser(language);
  const { source, reader, range, replace } = localInjectionDocument();
  t.after(() => {
    reader.close();
    parser.close();
    fresh.close();
  });
  const { text } = reader.capture();
  const previousRanges = [range(text)];
  const previous = parser.parseSync(text, { includedRanges: previousRanges });
  replace({ count: 512 });
  const snapshot = reader.capture(previous);
  assert.equal(snapshot.edits.length, 512);
  const includedRanges = [range(snapshot.text)];
  const expected = fresh.parseSync(snapshot.text, { includedRanges });
  const options = { ...snapshot, includedRanges, allowLocalInjectionReuse: true };
  const edited = [];
  const deleted = [];
  const seeds = [];
  const copy = previous.copy;
  // Idle disposal can delete unrelated published trees between parse slices.
  t.mock.method(previous, "copy", function () {
    const tree = copy.call(this);
    const edit = tree.edit;
    const dispose = tree.delete;
    t.mock.method(tree, "edit", function (change) {
      edit.call(this, change);
      edited.push(this);
      if (edited.length === 1) onFirstEdit();
    });
    t.mock.method(tree, "delete", function () {
      deleted.push(this);
      return dispose.call(this);
    });
    return tree;
  });
  const parse = parser.parser.parse.bind(parser.parser);
  t.mock.method(parser.parser, "parse", (input, oldTree, config) => {
    seeds.push(oldTree);
    return parse(input, oldTree, config);
  });
  return { parser, previous, previousRanges, source, options, expected, edited, deleted, seeds };
}

function assertPartialReplayDiscarded({ edited, deleted, seeds, previous }) {
  assert.equal(edited.length, 1, "the remaining 511 native edits must not run");
  assert.notEqual(edited[0], previous, "only the private copy may be edited");
  assert.deepEqual(deleted, edited, "the partially edited copy must be deleted exactly once");
  assert.deepEqual(seeds, [], "native parsing must wait while the slice is exhausted");
}

function assertFreshLocalInjection(
  { source, previous, previousRanges, options, expected, edited, deleted, seeds },
  actual,
) {
  assert.equal(edited.length, 1);
  assert.deepEqual(deleted, edited);
  assert.deepEqual(seeds, [null], "the fallback must start a fresh native parse");
  assert.equal(actual.revision, options.revision);
  assert.equal(actual.incremental, false);
  assert.deepEqual(actual.getIncludedRanges(), expected.getIncludedRanges());
  assert.equal(actual.rootNode.toString(), expected.rootNode.toString());
  assert.deepEqual(previous.getIncludedRanges(), previousRanges, "the original tree stays intact");
  assert.equal(previous.input, source);
}

test("local injection replay stops at the supplied sync deadline and resumes with a fresh parse", async (t) => {
  let now = 0;
  const replay = observeLocalInjectionReplay(t, () => {
    now = 20;
  });
  const { parser, options } = replay;
  t.mock.method(performance, "now", () => now);
  assert.equal(
    parser.tryParseSync(options.text, { ...options, deadline: 10, timeoutMicros: 1_000_000 }),
    null,
  );
  assertPartialReplayDiscarded(replay);
  assertFreshLocalInjection(replay, await parser.parse(options.text, options));
});

test("local injection replay starts on scheduler admission and respects the effective slice deadline", async (t) => {
  let now = 0;
  let callerDeadline = 10;
  const replay = observeLocalInjectionReplay(t, () => {
    now = 20;
  });
  const { parser, options } = replay;
  const { signal } = new AbortController();
  const priority = () => -100;
  t.mock.method(performance, "now", () => now);
  t.mock.method(scheduler, "runSlices", async (operation, request) => {
    await Promise.resolve();
    assert.equal(request.signal, signal);
    assert.equal(request.priority, priority);
    assert.equal(replay.edited.length, 0, "bulk replay must wait for scheduler admission");
    assert.equal(operation(0).done, false);
    assert.equal(replay.edited.length, 0, "an exhausted scheduler allowance must not edit a tree");
    assert.equal(operation(100).done, false);
    assertPartialReplayDiscarded(replay);
    callerDeadline = 100;
    const result = operation(30);
    assert.equal(result.done, true);
    return result.value;
  });
  const next = await parser.parse(options.text, {
    ...options,
    deadlineForSlice: () => callerDeadline,
    signal,
    priority,
  });
  assertFreshLocalInjection(replay, next);
});

test("plain synchronous parsing falls back when local injection replay exhausts the shared deadline", (t) => {
  let now = 0;
  const replay = observeLocalInjectionReplay(t, () => {
    now = 20;
  });
  const { parser, options } = replay;
  t.mock.method(performance, "now", () => now);
  const allowance = t.mock.method(scheduler, "deadline", () => 10);
  const next = parser.parseSync(options.text, options);
  assert.equal(allowance.mock.callCount(), 1);
  assertFreshLocalInjection(replay, next);
});

test("cancelling local injection replay deletes its private copy and never invokes the parser", (t) => {
  const controller = new AbortController();
  const replay = observeLocalInjectionReplay(t, () => controller.abort());
  const { parser, options } = replay;
  t.mock.method(performance, "now", () => 0);
  assert.throws(
    () =>
      parser.tryParseSync(options.text, { ...options, deadline: 10, signal: controller.signal }),
    { name: "AbortError" },
  );
  assertPartialReplayDiscarded(replay);
  assert.equal(parser.pending, null);
  const next = parser.parseSync(options.text, { ...options, allowLocalInjectionReuse: false });
  assertFreshLocalInjection(replay, next);
});

for (const count of [128, 512]) {
  test(`one stable injection reuses a local ${count}-splice journal with full invalidation`, async (t) => {
    const parser = new DocumentParser(language);
    const fresh = new DocumentParser(language);
    const { source, reader, range, replace } = localInjectionDocument();
    try {
      const { text } = reader.capture();
      const previous = parser.parseSync(text, { includedRanges: [range(text)] });
      assert.equal(previous.rootNode.hasError, false);
      replace({ count });
      const snapshot = reader.capture(previous);
      assert.equal(snapshot.edits.length, count);
      const includedRanges = [range(snapshot.text)];
      const seeds = [];
      const parse = parser.parser.parse.bind(parser.parser);
      let interrupted = false;
      t.mock.method(parser.parser, "parse", (input, oldTree, options) => {
        seeds.push(oldTree);
        return parse(input, oldTree, {
          ...options,
          progressCallback() {
            if (count === 512 && !interrupted) {
              interrupted = true;
              return true;
            }
            return false;
          },
        });
      });
      const clock = t.mock.method(performance, "now", () => 0);
      let next;
      try {
        next = await parser.parse(snapshot.text, {
          ...snapshot,
          includedRanges,
          allowLocalInjectionReuse: true,
        });
      } finally {
        clock.mock.restore();
      }
      assert.ok(seeds[0], "the binding must receive a private old tree");
      assert.ok(seeds.every((seed) => seed === seeds[0]));
      assert.equal(interrupted, count === 512);
      if (interrupted) assert.ok(seeds.length > 1);
      const expected = fresh.parseSync(snapshot.text, { includedRanges });
      assert.equal(next.revision, snapshot.revision);
      assert.equal(next.incremental, false);
      assert.equal(next.changedRangesBaseRevision, null);
      assert.deepEqual(next.changedRanges, []);
      assert.equal(next.rootNode.toString(), expected.rootNode.toString());
      assert.deepEqual(next.rootNode.endPosition, expected.rootNode.endPosition);
      assert.deepEqual(next.getIncludedRanges(), expected.getIncludedRanges());
      const index = snapshot.text.offsetAt({ row: count + 1, column: 7 });
      const positions = (tree) => {
        const node = tree.rootNode.descendantForIndex(index);
        return [node.startIndex, node.endIndex, node.startPosition, node.endPosition];
      };
      assert.deepEqual(positions(next), positions(expected));
      assert.equal(previous.input, source);
    } finally {
      reader.close();
      parser.close();
      fresh.close();
    }
  });
}

test("a previous tree with many ranges falls back without reading its included ranges", (t) => {
  const parser = new DocumentParser(language);
  const { reader, range, replace, rowUnits } = localInjectionDocument();
  try {
    const { text } = reader.capture();
    const { startIndex } = range(text);
    const oldRanges = Array.from({ length: 256 }, (_, index) => {
      const start = startIndex + index * 2 * rowUnits;
      return range(text, start, start + rowUnits);
    });
    const previous = parser.parseSync(text, { includedRanges: oldRanges });
    assert.equal(previous.rootNode.hasError, false);
    assert.deepEqual(previous.getIncludedRanges(), oldRanges);
    const readRanges = t.mock.method(previous, "getIncludedRanges", () =>
      assert.fail("bulk reuse must reject the previous tree before reading its ranges"),
    );
    replace();
    const snapshot = reader.capture(previous);
    assert.equal(snapshot.edits.length, 128);
    const includedRanges = [range(snapshot.text)];
    const parse = parser.parser.parse.bind(parser.parser);
    const native = t.mock.method(parser.parser, "parse", (input, oldTree, options) => {
      assert.equal(oldTree, null);
      return parse(input, oldTree, options);
    });
    const next = parser.tryParseSync(snapshot.text, {
      ...snapshot,
      includedRanges,
      allowLocalInjectionReuse: true,
      deadline: Number.MAX_SAFE_INTEGER,
    });
    assert.equal(readRanges.mock.callCount(), 0);
    assert.equal(native.mock.callCount(), 1);
    assert.equal(next.revision, snapshot.revision);
    assert.deepEqual(next.getIncludedRanges(), includedRanges);
  } finally {
    reader.close();
    parser.close();
  }
});

for (const reason of [
  "disabled",
  "more than 512 splices",
  "wide edit span",
  "large inserted text",
  "edit on the ownership boundary",
  "moved ownership",
  "multiple included ranges",
  "previous syntax errors",
]) {
  test(`the local injection fallback still parses fresh with ${reason}`, (t) => {
    const parser = new DocumentParser(language);
    const { reader, range, replace, rowUnits } = localInjectionDocument({
      error: reason === "previous syntax errors",
    });
    try {
      const { text } = reader.capture();
      const previous = parser.parseSync(text, { includedRanges: [range(text)] });
      assert.equal(previous.rootNode.hasError, reason === "previous syntax errors");
      replace({
        count: reason === "more than 512 splices" ? 513 : 128,
        stride: reason === "wide edit span" ? 12 : 1,
        inserted: reason === "large inserted text" ? "🦉".repeat(17) : "🦉x",
        touchStart: reason === "edit on the ownership boundary",
      });
      const snapshot = reader.capture(previous);
      const owned = range(snapshot.text);
      const includedRanges =
        reason === "moved ownership"
          ? [range(snapshot.text, owned.startIndex + rowUnits + 1)]
          : reason === "multiple included ranges"
            ? [
                range(snapshot.text, owned.startIndex, owned.startIndex + rowUnits + 1),
                range(snapshot.text, owned.startIndex + 2 * (rowUnits + 1)),
              ]
            : [owned];
      const parse = parser.parser.parse.bind(parser.parser);
      t.mock.method(parser.parser, "parse", (input, oldTree, options) => {
        assert.equal(oldTree, null);
        return parse(input, oldTree, options);
      });
      const next = parser.parseSync(snapshot.text, {
        ...snapshot,
        includedRanges,
        allowLocalInjectionReuse: reason !== "disabled",
      });
      assert.equal(next.revision, snapshot.revision);
      assert.equal(next.incremental, false);
    } finally {
      reader.close();
      parser.close();
    }
  });
}

test("a suspended incremental parse with earlier errors restarts fresh before resuming", async () => {
  const parser = new DocumentParser(language);
  const fresh = new DocumentParser(language);
  try {
    const prefix = "export function value() { return 1; }\n".repeat(1000);
    const before = new PieceTree(prefix + "aaexport function last() { return 2; }\n");
    const previous = parser.parseSync(before);
    assert.equal(previous.rootNode.hasError, true);
    const start = prefix.length + 2;
    const inserted = "aaaa aaaa aaaa aaaa aaaa\n".repeat(400);
    const text = before.replace(start, start, inserted);
    const parse = parser.parser.parse.bind(parser.parser);
    let suspended = false;
    parser.parser.parse = (input, oldTree, options) =>
      parse(input, oldTree, {
        ...options,
        progressCallback: () => {
          if (!suspended) {
            suspended = true;
            return true;
          }
          return false;
        },
      });
    const point = before.positionAt(start);
    const result = await parser.parse(text, {
      previous,
      edits: [
        {
          startIndex: start,
          oldEndIndex: start,
          newEndIndex: start + inserted.length,
          startPosition: point,
          oldEndPosition: point,
          newEndPosition: text.positionAt(start + inserted.length),
          newText: inserted,
        },
      ],
    });
    assert.equal(suspended, true);
    assert.equal(result.incremental, false);
    assert.equal(result.rootNode.toString(), fresh.parseSync(text).rootNode.toString());
    assert.equal(previous.input, before.toString());
  } finally {
    parser.close();
    fresh.close();
  }
});

for (const inserted of ["\n", "\r\n\r\n", "const prefix = '🦉';\n", "/* prefix\n", "{"])
  test(`resuming an unrestricted leading insertion keeps incremental reuse (${JSON.stringify(inserted)})`, async () => {
    const parser = new DocumentParser(language);
    const fresh = new DocumentParser(language);
    try {
      const source = new PieceTree("function method(value) { return value + 1; }\n".repeat(2000));
      const previous = parser.parseSync(source);
      const text = source.replace(0, 0, inserted);
      const parse = parser.parser.parse.bind(parser.parser);
      let interrupted = false;
      parser.parser.parse = (input, oldTree, options) =>
        parse(input, oldTree, {
          ...options,
          progressCallback() {
            if (!interrupted && oldTree) {
              interrupted = true;
              return true;
            }
            return false;
          },
        });
      const result = await parser.parse(text, {
        previous,
        edits: [{ startIndex: 0, oldEndIndex: 0, newText: inserted }],
        revision: 1,
      });
      const expected = fresh.parseSync(text);
      assert.equal(interrupted, true);
      assert.equal(result.incremental, true);
      assert.equal(result.rootNode.toString(), expected.rootNode.toString());
      assert.equal(result.rootNode.endIndex, text.length);
      assert.deepEqual(result.rootNode.endPosition, expected.rootNode.endPosition);
      assert.equal(previous.input, source.toString());
    } finally {
      parser.close();
      fresh.close();
    }
  });

test("a fresh Python parse suspended in error recovery matches uninterrupted coordinates", async (t) => {
  const python = await Language.load(
    fs.readFileSync(require.resolve("language-python/grammars/python.wasm")),
  );
  const source = new PieceTree('longer\r\n = "😀終"\r\nprint(longer\r\n)\r\n'.repeat(80));
  const parser = new DocumentParser(python);
  const coordinates = (node) => [
    node.type,
    node.startIndex,
    node.endIndex,
    node.startPosition,
    node.endPosition,
    node.children.map(coordinates),
  ];
  try {
    const expected = coordinates(parser.parseSync(source).rootNode);
    const parse = parser.parser.parse.bind(parser.parser);
    let remaining;
    t.mock.method(parser.parser, "parse", (input, old, options) =>
      parse(input, old, {
        ...options,
        progressCallback: (state) => --remaining === 0 || options.progressCallback(state),
      }),
    );
    for (const boundary of [7, 9, 12, 33, 68]) {
      remaining = boundary;
      assert.equal(parser.tryParseSync(source, { deadline: Infinity }), null);
      assert.deepEqual(coordinates(parser.parseSync(source).rootNode), expected);
      assert.equal(parser.pending, null);
    }
  } finally {
    parser.close();
  }
});

test("a second suspension preserves the first complete recovery tree and releases the native job", (t) => {
  const parser = new DocumentParser(language);
  const source = "let = ;\n".repeat(150);
  const parse = parser.parser.parse.bind(parser.parser);
  let calls = 0;
  t.mock.method(performance, "now", () => 0);
  t.mock.method(parser.parser, "parse", (input, old, options) => {
    const attempt = ++calls;
    return parse(input, old, {
      ...options,
      progressCallback: () => attempt === 1 || attempt === 3,
    });
  });
  try {
    const step = () => parser.tryParseSync(source, { deadline: 4 });
    assert.equal(step(), null);
    assert.equal(step(), null);
    const complete = parser.pending.parsedTree;
    assert.ok(complete.rootNode.hasError);
    // Publication wraps the native tree in its lifetime owner.
    const rootId = complete.rootNode.id;
    const published = step();
    assert.equal(published.rootNode.id, rootId);
    assert.equal(published.rootNode.text, source);
    assert.equal(calls, 3);
    assert.equal(parser.pending, null);
    assert.equal(parser.parseSync("let ok = 1;").rootNode.hasError, false);
  } finally {
    parser.close();
  }
});

test("resumed leading edits preserve Python external-scanner state", async () => {
  const python = await Language.load(
    fs.readFileSync(require.resolve("language-python/grammars/python.wasm")),
  );
  const source = new PieceTree(
    "def method(value):\n    if value:\n        return value + 1\n    return 0\n\n".repeat(1500),
  );
  for (const inserted of ["\n", "\r\n\r\n", "# prefix\n", "if True:\n", "    "]) {
    const parser = new DocumentParser(python),
      fresh = new DocumentParser(python);
    try {
      const previous = parser.parseSync(source);
      const text = source.replace(0, 0, inserted);
      const parse = parser.parser.parse.bind(parser.parser);
      let interrupted = false;
      parser.parser.parse = (input, oldTree, options) =>
        parse(input, oldTree, {
          ...options,
          progressCallback() {
            if (!interrupted && oldTree) {
              interrupted = true;
              return true;
            }
            return false;
          },
        });
      const result = await parser.parse(text, {
        previous,
        edits: [{ startIndex: 0, oldEndIndex: 0, newText: inserted }],
      });
      const expected = fresh.parseSync(text);
      assert.equal(interrupted, true);
      assert.equal(result.incremental, true);
      assert.equal(
        result.rootNode.toString(),
        expected.rootNode.toString(),
        JSON.stringify(inserted),
      );
      assert.deepEqual(result.rootNode.endPosition, expected.rootNode.endPosition);
    } finally {
      parser.close();
      fresh.close();
    }
  }
});

test("one or two deadlines at the same recovery point preserve the uninterrupted tree", (t) => {
  const { Tree } = require("web-tree-sitter");
  const parser = new DocumentParser(language),
    reference = new DocumentParser(language),
    source = new PieceTree("export function value() { return 1; }\n".repeat(190)),
    start = source.lineStart(5),
    typed = "a" + ("a".repeat(11) + " ").repeat(16) + "a".repeat(8),
    text = source.replace(start, start, typed);
  try {
    const healthy = parser.parseSync(source, { revision: 1 }),
      displayed = parser.parseSync(source.replace(start, start, "a"), { revision: 2 }),
      expected = reference.parseSync(text);
    assert.equal(displayed.rootNode.hasError, true);
    assert.equal(expected.rootNode.hasError, true);
    const options = {
      previous: healthy,
      edits: [{ startIndex: start, oldEndIndex: start, newText: typed }],
      comparison: {
        previous: displayed,
        edits: [{ startIndex: start + 1, oldEndIndex: start + 1, newText: typed.slice(1) }],
      },
      revision: 3,
      deadline: 4,
    };
    const parse = parser.parser.parse.bind(parser.parser);
    const compare = t.mock.method(Tree.prototype, "getChangedRanges");
    let now = 0,
      remaining,
      extraChecks;
    t.mock.method(performance, "now", () => now);
    t.mock.method(parser.parser, "parse", (input, old, config) =>
      parse(input, old, {
        ...config,
        progressCallback(state) {
          // With this prefix the first native progress check lands in the
          // ambiguous statement following the inserted identifiers.
          if (now >= options.deadline) extraChecks++;
          else if (remaining > 0 && state.currentOffset >= start * 2) {
            remaining--;
            now = options.deadline;
          }
          return config.progressCallback(state);
        },
      }),
    );
    for (const deadlines of [1, 2]) {
      remaining = deadlines;
      extraChecks = 0;
      compare.mock.resetCalls();
      for (let i = 0; i < deadlines; i++) {
        now = 0;
        assert.equal(parser.tryParseSync(text, options), null);
      }
      assert.equal(remaining, 0);
      assert.equal(compare.mock.callCount(), 0);
      now = 0;
      const result = parser.parseSync(text, options);
      assert.ok(
        result.rootNode.toString() === expected.rootNode.toString(),
        `checkpoint AST after ${deadlines} deadline(s)`,
      );
      assert.equal(extraChecks, deadlines - 1);
      assert.equal(result.incremental, true);
      assert.equal(result.changedRangesBaseRevision, displayed.revision);
      assert.equal(compare.mock.callCount(), 1);
      assert.equal(parser.pending, null);
    }
  } finally {
    parser.close();
    reference.close();
  }
});

test("checkpoint replay restarts at most once and only on a changed line", (t) => {
  const parser = new DocumentParser(language);
  try {
    const source = new PieceTree("const x = 1;\n".repeat(90)),
      start = source.lineStart(45),
      prefix = "// opening comment\n",
      typed = "q",
      text = source.replace(start, start, typed).replace(0, 0, prefix);
    const options = {
      previous: parser.parseSync(source),
      edits: [
        { startIndex: start, oldEndIndex: start, newText: typed },
        { startIndex: 0, oldEndIndex: 0, newText: prefix },
      ],
      comparison: {
        previous: parser.parseSync(source.replace(start, start, typed)),
        edits: [{ startIndex: 0, oldEndIndex: 0, newText: prefix }],
      },
      deadline: 4,
    };
    const reset = t.mock.method(parser.parser, "reset");
    const controller = new AbortController();
    let now = 0,
      offset,
      cancel = false;
    t.mock.method(performance, "now", () => now);
    const parse = t.mock.method(parser.parser, "parse", (_input, _seed, config) => {
      now = options.deadline;
      if (cancel) controller.abort();
      assert.equal(config.progressCallback({ currentOffset: offset * 2 }), true);
      return null;
    });
    const pauseAt = (index, signal) => {
      now = 0;
      offset = index;
      assert.equal(parser.tryParseSync(text, { ...options, signal }), null);
    };
    pauseAt(text.lineStart(45));
    const seed = parser.pending.oldTree;
    assert.ok(seed);
    assert.equal(reset.mock.callCount(), 0);
    pauseAt(text.lineStart(46) + 4);
    assert.equal(reset.mock.callCount(), 1);
    // At the original interruption point a resource stop is unconditional.
    const runtime = require("../../../../src/syntax/tree-sitter/runtime");
    const stop = t.mock.method(runtime, "shouldStopParse", () => true);
    pauseAt(text.lineStart(46) + 4);
    stop.mock.restore();
    pauseAt(text.lineStart(46) + 5);
    assert.equal(reset.mock.callCount(), 1);
    assert.ok(parser.pending.oldTree === seed);
    cancel = true;
    assert.throws(() => pauseAt(text.lineStart(46) + 4, controller.signal), { name: "AbortError" });
    assert.equal(parser.pending, null);
    parse.mock.restore();
    assert.equal(parser.parseSync(text, options).incremental, true);
    assert.equal(parser.pending, null);
  } finally {
    parser.close();
  }
});

test("cancelled checkpoint replay preserves the latest source and repaired valid AST", async (t) => {
  const parser = new DocumentParser(language),
    reference = new DocumentParser(language),
    document = new DocumentCore("export function value() { return 1; }\n".repeat(18000)),
    reader = new TreeSitterDocument(document);
  try {
    const firstInput = reader.capture(),
      healthy = parser.parseSync(firstInput.text, firstInput),
      start = firstInput.text.lineStart(17000);
    document.transact((draft) => draft.replace(start, start, "a"));
    const damagedInput = reader.capture(healthy),
      displayed = parser.parseSync(damagedInput.text, damagedInput);
    assert.equal(displayed.rootNode.hasError, true);
    for (let i = 0; i < 200; i++)
      document.transact((draft) =>
        draft.replace(start + i + 1, start + i + 1, i % 12 === 11 ? " " : "a"),
      );
    const input = reader.capture(healthy),
      comparison = reader.capture(displayed),
      nativeParse = parser.parser.parse.bind(parser.parser),
      controller = new AbortController();
    let callbacks = 0,
      cancel = true;
    t.mock.method(parser.parser, "parse", (source, previous, options) =>
      nativeParse(source, previous, {
        ...options,
        progressCallback: () => {
          callbacks++;
          if (cancel && callbacks === 100) {
            controller.abort();
            return true;
          }
          return callbacks % 3 === 0;
        },
      }),
    );
    await assert.rejects(
      parser.parse(input.text, { ...input, comparison, signal: controller.signal }),
      { name: "AbortError" },
    );
    assert.equal(callbacks, 100);
    assert.equal(parser.pending, null);
    cancel = false;
    const tree = await parser.parse(input.text, { ...input, comparison });
    assert.equal(tree.incremental, true);
    assert.equal(tree.changedRangesBaseRevision, displayed.revision);
    assert.equal(tree.revision, document.getTextRevision());
    assert.equal(tree.input, input.text.toString());
    assert.equal(tree.rootNode.toString(), reference.parseSync(input.text).rootNode.toString());
    document.transact((draft) => draft.replace(start, start + 201, ""));
    const repairedInput = reader.capture(healthy),
      repairedComparison = reader.capture(tree),
      repaired = await parser.parse(repairedInput.text, {
        ...repairedInput,
        comparison: repairedComparison,
      });
    assert.equal(repaired.rootNode.hasError, false);
    assert.equal(repaired.revision, document.getTextRevision());
    assert.equal(repaired.input, firstInput.text.toString());
    assert.equal(repaired.rootNode.toString(), healthy.rootNode.toString());
    assert.equal(
      repaired.rootNode.toString(),
      reference.parseSync(repairedInput.text).rootNode.toString(),
    );
  } finally {
    reader.close();
    parser.close();
    reference.close();
  }
});

test("a separate comparison base computes ranges once against the displayed revision", (t) => {
  const { Tree } = require("web-tree-sitter");
  const parser = new DocumentParser(language),
    document = new DocumentCore('const café = "😀";\r\n');
  const reader = new TreeSitterDocument(document);
  try {
    const first = reader.capture(),
      healthy = parser.parseSync(first.text, first);
    const start = document.getText().indexOf('"');
    document.transact((d) => d.replace(start, start + 4, ""));
    const damagedInput = reader.capture(healthy),
      displayed = parser.parseSync(damagedInput.text, damagedInput);
    assert.equal(displayed.rootNode.hasError, true);
    document.undo();
    const input = reader.capture(healthy),
      comparison = reader.capture(displayed);
    const edited = DocumentParser.prepareTree(displayed, input.text, comparison);
    const expected = edited.getChangedRanges(healthy);
    edited.delete();
    assert.ok(expected.length > 0);
    const copies = [],
      disposed = [],
      compared = [];
    for (const base of [healthy, displayed]) {
      const copy = base.copy.bind(base);
      t.mock.method(base, "copy", () => {
        const tree = copy();
        copies.push({ base, tree });
        return tree;
      });
    }
    const compare = Tree.prototype.getChangedRanges,
      dispose = Tree.prototype.delete;
    t.mock.method(Tree.prototype, "getChangedRanges", function (next) {
      compared.push(this);
      return compare.call(this, next);
    });
    t.mock.method(Tree.prototype, "delete", function () {
      if (copies.some((c) => c.tree === this)) disposed.push(this);
      return dispose.call(this);
    });
    const tree = parser.parseSync(input.text, { ...input, comparison });
    assert.equal(tree.incremental, true);
    assert.equal(tree.changedRangesBaseRevision, displayed.revision);
    assert.deepEqual(tree.changedRanges, expected);
    assert.equal(compared.length, 1);
    assert.equal(compared[0], copies.find((c) => c.base === displayed).tree);
    assert.equal(copies.length, 2);
    assert.deepEqual(new Set(disposed), new Set(copies.map((c) => c.tree)));
    assert.equal(disposed.length, 2);
    assert.equal(tree.rootNode.toString(), healthy.rootNode.toString());
    assert.equal(displayed.input, damagedInput.text.toString());
    assert.ok(Object.isFrozen(tree.changedRanges));
  } finally {
    reader.close();
    parser.close();
  }
});

test("suspended jobs defer comparison copies and changing the comparison resets the job", (t) => {
  const parser = new DocumentParser(language);
  try {
    const healthy = parser.parseSync("let x = 1;", { revision: 1 });
    const displayed = parser.parseSync("let y = 1;", { revision: 2 });
    const copies = [];
    const copy = healthy.copy.bind(healthy);
    t.mock.method(healthy, "copy", () => {
      const tree = copy();
      const dispose = tree.delete.bind(tree);
      let deleted = false;
      tree.delete = () => {
        assert.equal(deleted, false);
        deleted = true;
        dispose();
      };
      copies.push(() => deleted);
      return tree;
    });
    t.mock.method(displayed, "copy", () => {
      throw Error("Must not prepare a cancelled comparison");
    });
    t.mock.method(parser.parser, "parse", () => null);
    const comparison = { previous: displayed, edits: [] };
    const options = { previous: healthy, edits: [], comparison, timeoutMicros: 1000000 };
    assert.equal(parser.tryParseSync("let x = 1;", options), null);
    const first = parser.pending;
    assert.equal(parser.tryParseSync("let x = 1;", options), null);
    assert.equal(parser.pending, first);
    assert.equal(copies.length, 1);
    assert.equal(
      parser.tryParseSync("let x = 1;", { ...options, comparison: { ...comparison } }),
      null,
    );
    assert.notEqual(parser.pending, first);
    assert.equal(copies.length, 2);
    assert.equal(copies[0](), true);
    parser.close();
    assert.equal(copies[1](), true);
    assert.equal(parser.pending, null);
  } finally {
    parser.close();
  }
});

test("failed comparison preparation and range queries release private trees", (t) => {
  const { Tree } = require("web-tree-sitter"),
    parser = new DocumentParser(language);
  try {
    const healthy = parser.parseSync("let x = 1;", { revision: 1 }),
      displayed = parser.parseSync("let y = 1;", { revision: 2 });
    const copies = [],
      disposed = new Map(),
      dispose = Tree.prototype.delete;
    for (const base of [healthy, displayed]) {
      const copy = base.copy.bind(base);
      t.mock.method(base, "copy", () => {
        const tree = copy();
        copies.push(tree);
        return tree;
      });
    }
    t.mock.method(Tree.prototype, "delete", function () {
      disposed.set(this, (disposed.get(this) ?? 0) + 1);
      return dispose.call(this);
    });
    const options = {
      previous: healthy,
      edits: [],
      comparison: {
        previous: displayed,
        edits: [
          {
            startIndex: 0,
            oldEndIndex: 0,
            get newText() {
              throw Error("prepare failure");
            },
          },
        ],
      },
    };
    assert.throws(() => parser.parseSync("let x = 1;", options), /prepare failure/);
    assert.equal(parser.pending, null);
    assert.equal(copies.length, 2);
    for (const tree of copies) assert.equal(disposed.get(tree), 1);
    t.mock.method(Tree.prototype, "getChangedRanges", () => {
      throw Error("compare failure");
    });
    assert.throws(
      () =>
        parser.parseSync("let x = 1;", {
          ...options,
          comparison: { previous: displayed, edits: [] },
        }),
      /compare failure/,
    );
    assert.equal(parser.pending, null);
    assert.equal(copies.length, 4);
    for (const tree of copies) assert.equal(disposed.get(tree), 1);
    // Each failed job also releases the newly parsed, unpublished result.
    assert.equal(disposed.size, 6);
    for (const count of disposed.values()) assert.equal(count, 1);
  } finally {
    parser.close();
  }
});

test("fresh and explicitly untracked parses do not prepare a comparison tree", (t) => {
  const parser = new DocumentParser(language);
  try {
    const previous = parser.parseSync("let x = 1;", { revision: 7 });
    const displayed = parser.parseSync("let y = 1;", { revision: 8 });
    t.mock.method(displayed, "copy", () => {
      throw Error("Unused comparison");
    });
    const edits = Array.from({ length: DocumentParser.bulkEditLimit }, () => ({
      startIndex: 0,
      oldEndIndex: 0,
      newText: "",
    }));
    const fresh = parser.parseSync("let x = 1;", {
      previous,
      edits,
      comparison: { previous: displayed, edits: [] },
    });
    assert.equal(fresh.incremental, false);
    assert.equal(fresh.changedRangesBaseRevision, null);
    assert.deepEqual(fresh.changedRanges, []);
    const untracked = parser.parseSync("let x = 1;", { previous, comparison: null });
    assert.equal(untracked.incremental, true);
    assert.equal(untracked.changedRangesBaseRevision, null);
    const normal = parser.parseSync("let x = 1;", { previous });
    assert.equal(normal.changedRangesBaseRevision, previous.revision);
    assert.throws(
      () => parser.parseSync("let x = 1;", { previous, comparison: { previous: {} } }),
      /published tree/,
    );
    assert.equal(parser.pending, null);
  } finally {
    parser.close();
  }
});

test("a completed native tree waits for the next slice without parsing twice", (t) => {
  const { Tree } = require("web-tree-sitter"),
    parser = new DocumentParser(language);
  try {
    const previous = parser.parseSync("let x = 1;", { revision: 1 });
    const options = { previous, edits: [], revision: 2, deadline: 10 };
    let now = 0,
      parses = 0,
      comparisons = 0;
    t.mock.method(performance, "now", () => now);
    const parse = parser.parser.parse.bind(parser.parser),
      compare = Tree.prototype.getChangedRanges;
    t.mock.method(parser.parser, "parse", (input, old, config) => {
      parses++;
      const tree = parse(input, old, { ...config, progressCallback: () => false });
      now = 20;
      return tree;
    });
    t.mock.method(Tree.prototype, "getChangedRanges", function (other) {
      comparisons++;
      return compare.call(this, other);
    });
    assert.equal(parser.tryParseSync("let x = 1;", options), null);
    assert.ok(parser.pending.parsedTree);
    assert.equal(comparisons, 0);
    now = 0;
    const tree = parser.tryParseSync("let x = 1;", options);
    assert.equal(tree.input, "let x = 1;");
    assert.equal(tree.revision, 2);
    assert.equal(parses, 1);
    assert.equal(comparisons, 1);
    assert.equal(parser.pending, null);
  } finally {
    parser.close();
  }
});

test("cancellation, replacement and close dispose staged native results", async (t) => {
  const { Tree } = require("web-tree-sitter");
  let now = 0;
  t.mock.method(performance, "now", () => now);
  for (const action of ["abort", "replace", "close"]) {
    const parser = new DocumentParser(language);
    const dispose = Tree.prototype.delete,
      disposed = new Map();
    const deleteSpy = t.mock.method(Tree.prototype, "delete", function () {
      disposed.set(this, (disposed.get(this) ?? 0) + 1);
      return dispose.call(this);
    });
    try {
      const previous = parser.parseSync("let x = 1;");
      const parse = parser.parser.parse.bind(parser.parser);
      t.mock.method(parser.parser, "parse", (input, old, config) => {
        const result = parse(input, old, { ...config, progressCallback: () => false });
        now = 20;
        return result;
      });
      const controller = new AbortController(),
        options = { previous, edits: [], revision: 2, deadline: 10, signal: controller.signal };
      now = 0;
      assert.equal(parser.tryParseSync("let x = 1;", options), null);
      const { oldTree, parsedTree } = parser.pending;
      if (action === "abort") {
        controller.abort();
        await assert.rejects(parser.parse("let x = 1;", options), { name: "AbortError" });
      } else if (action === "replace") {
        parser.parseSync("let y = 2;", { revision: 3 });
      } else parser.close();
      assert.equal(disposed.get(oldTree), 1);
      assert.equal(disposed.get(parsedTree), 1);
      assert.equal(parser.pending, null);
    } finally {
      parser.close();
      deleteSpy.mock.restore();
    }
  }
});
