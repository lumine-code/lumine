const { test } = require("node:test");
const assert = require("node:assert/strict");
const { usesSyntaxIndentation } = require("../../../src/syntax/indentation/typing-rules");
const WorkerMode = require("../../../src/syntax/tree-sitter/worker-language-mode");
const TextBuffer = require("../../../src/buffer/text-buffer");
const Range = require("../../../src/text/range");

test("typing without an ownership context checks the candidate without reading the whole old line", (t) => {
  const buffer = new TextBuffer("if ready:\r\n    scal\r\n    els");
  t.after(() => buffer.destroy());
  const mode = {
    buffer,
    typingContext: null,
    typingContextRevision: buffer.getTextRevision(),
    typingIndentationRules: [{ value: "else", start: true, end: true }],
    typingIndentationEpoch: "now",
    getSyntaxRequestEpoch: () => "now",
  };
  const tree = buffer.getTextSnapshot();
  const offsets = t.mock.method(tree.constructor.prototype, "offsetAt");
  const slices = t.mock.method(tree.constructor.prototype, "slice");
  const check = (row, column) =>
    WorkerMode.prototype.mayIndentEditedText.call(
      mode,
      new Range([row, column], [row, column]),
      "e",
    );
  assert.equal(check(1, 6), false);
  assert.equal(offsets.mock.calls.filter((call) => call.this === tree).length, 1);
  assert.deepEqual(
    slices.mock.calls.filter((call) => call.this === tree).map((call) => call.arguments),
    [
      [11, 17],
      [17, 19],
    ],
  );
  assert.equal(check(2, 7), true);
  mode.typingIndentationEpoch = "old";
  assert.equal(check(1, 6), true);
});

test("a short replacement in a giant line never materializes the old line for a typing policy", (t) => {
  const buffer = new TextBuffer("head\n    " + "x".repeat(10000));
  t.after(() => buffer.destroy());
  const tree = buffer.getTextSnapshot();
  const read = tree.slice;
  t.mock.method(tree.constructor.prototype, "slice", function (from, to) {
    if (this === tree)
      assert.ok(to - from <= 4096, "Only the retained parts of the line should be read");
    return read.call(this, from, to);
  });
  const mode = {
    buffer,
    typingContext: { contexts: [] },
    typingContextRevision: buffer.getTextRevision(),
    typingIndentationRules: null,
    typingIndentationEpoch: "current",
    getSyntaxRequestEpoch: () => "current",
  };
  const selection = new Range([1, 4], [1, 10004]);
  assert.equal(WorkerMode.prototype.mayIndentEditedText.call(mode, selection, "x"), true);
});

test("plain indentation requires proof across all possible injection grammars", () => {
  const plain = { queryPaths: {} };
  const indented = { queryPaths: { indentsQuery: "indents.scm" } };
  const root = {
    queryPaths: { injectionsQuery: "injections.scm" },
    queryCache: new Map([
      ["injectionsQuery", { injectionDescriptors: new Map([[0, { languageName: "child" }]]) }],
    ]),
  };
  const mode = { grammar: root, grammarForLanguageString: () => plain };
  assert.equal(usesSyntaxIndentation({ grammar: plain }), false);
  assert.equal(usesSyntaxIndentation({ grammar: indented }), true);
  assert.equal(usesSyntaxIndentation(mode), false);
  mode.grammarForLanguageString = () => indented;
  assert.equal(usesSyntaxIndentation(mode), true);
  mode.grammarForLanguageString = () => root;
  assert.equal(usesSyntaxIndentation(mode), false);
  root.queryCache.get("injectionsQuery").injectionDescriptors.set(1, {});
  assert.equal(usesSyntaxIndentation(mode), true);
  root.queryCache.clear();
  assert.equal(usesSyntaxIndentation(mode), true);
  assert.equal(
    usesSyntaxIndentation({ grammar: { ...plain, injectionPointsByType: { string: [{}] } } }),
    true,
  );
  const callback = { ...plain, injectionPointsByType: { string: [{ language: "child" }] } };
  assert.equal(
    usesSyntaxIndentation({ grammar: callback, grammarForLanguageString: () => plain }),
    false,
  );
  assert.equal(
    usesSyntaxIndentation({ grammar: callback, grammarForLanguageString: () => indented }),
    true,
  );
});

test("missing or obsolete indentation metadata cannot bypass syntax", () => {
  const mode = { getSyntaxRequestEpoch: () => "new", typingIndentationEpoch: "new" };
  const canSkip = () => WorkerMode.prototype.canIndentWithoutSyntax.call(mode);
  assert.equal(canSkip(), false);
  mode.usesSyntaxIndentation = false;
  assert.equal(canSkip(), true);
  mode.typingIndentationEpoch = "old";
  assert.equal(canSkip(), false);
});
