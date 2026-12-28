"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const { Parser: WasmParser } = require("web-tree-sitter");
const Parser = require("../../../src/syntax/tree-sitter/parser");
const {
  MAX_MOVE_RANGES,
  recoverCombinedMove,
} = require("../../../src/syntax/tree-sitter/input/pending-move");
const openDocument = require("../../helpers/syntax-worker-document");

// Moving an else above its if temporarily breaks the child grammar while
// the IPython scaffold still owns exactly the same Python source.
async function moveElse(t, newline) {
  const prefix = [
    "# %% First",
    "v = 'σ'",
    "left = 1",
    "right = 2",
    "print(v)",
    "# %% Second",
    "# " + "a".repeat(265000),
    "def trial(x):",
    "",
  ].join(newline);
  const first = ["    if x:", "        return 2", ""].join(newline);
  const second = "    else:" + newline;
  const suffix = [
    "        return 0",
    "print(trial(1))",
    "# " + "b".repeat(265000),
    "# %% Next",
    "%%bash",
    "echo ok",
    "",
  ].join(newline);
  const text = prefix + first + second + suffix;
  const { host, data } = await openDocument({
    files: [
      "language-ipython/grammars/ipython.json",
      "language-python/grammars/python.json",
      "language-shellscript/grammars/bash.json",
    ],
    text,
  });
  t.after(() => host.close());
  const { mode, buffer } = host.sessions.get(data.session);
  const python = () =>
    mode.getAllInjectionLayers().find((l) => l.grammar.scopeName === "source.python");
  const clean = python().tree;
  assert.equal(clean.rootNode.hasError, false);
  const start = prefix.length;
  const remove = (startIndex) => ({
    startIndex,
    oldEndIndex: startIndex + second.length,
    text: "",
  });
  const put = (startIndex) => ({ startIndex, oldEndIndex: startIndex, text: second });
  const apply = async (changes) => {
    await host.dispatch("edit", {
      session: data.session,
      beforeRevision: data.revision,
      revision: ++data.revision,
      changes,
    });
    await host.dispatch("settle", data);
  };
  await apply([remove(start + first.length), put(start)]);
  const broken = python().tree;
  assert.equal(broken.rootNode.hasError, true);
  const parse = t.mock.method(Parser.prototype, "beginCurrent");
  const seeds = () =>
    parse.mock.calls
      .map(({ arguments: args }) => args[1])
      .filter(({ previous }) => previous?.language === clean.language);
  mode.deferLargeBufferUpdates = true;
  return {
    mode,
    python,
    clean,
    broken,
    seeds,
    buffer,
    text,
    apply,
    start,
    prepare: () =>
      host.dispatch("prepared-indent", {
        ...data,
        target: data.session + 1,
        changes: [remove(start), put(start + first.length)],
        ranges: [[10, 10]],
        inline: true,
        tabLength: 4,
        options: { isPastedText: false },
      }),
    restore: () => apply([put(start + first.length + second.length), remove(start)]),
  };
}

for (const newline of ["\n", "\r\n"]) {
  test(`replays both sides of a ${newline.length === 2 ? "CRLF" : "LF"} move from the clean combined child`, async (t) => {
    const { prepare, restore, python, clean, broken, seeds, text, buffer, mode } = await moveElse(
      t,
      newline,
    );
    const result = await prepare();
    assert.deepEqual(result.value.levels, [[10, 1]]);
    assert.ok(
      seeds().some((s) => s.previous === clean && s.edits.length === 4 && s.comparison === null),
    );
    assert.ok(python().tree === broken);
    const parse = t.mock.method(WasmParser.prototype, "parse");
    await restore();
    assert.equal(parse.mock.callCount(), 0);
    assert.ok(
      seeds().some(
        (s) =>
          s.previous === clean &&
          s.preparedMove &&
          s.comparison?.previous === broken &&
          s.comparison.edits.length === 2,
      ),
    );
    const final = python().tree;
    assert.equal(final.changedRangesBaseRevision, broken.revision);
    const capture = mode.document.capture(broken);
    const base = Parser.prepareTree(broken, capture.text, capture);
    try {
      assert.deepEqual(final.changedRanges, base.getChangedRanges(final));
    } finally {
      base.delete();
    }
    assert.ok(buffer.getText() === text);
    assert.ok(final.input === text);
    assert.equal(final.rootNode.hasError, false);
    assert.equal(final.rootNode.toString(), clean.rootNode.toString());
    assert.deepEqual(final.getIncludedRanges(), clean.getIncludedRanges());
    assert.ok(mode.getAllInjectionLayers().some((l) => l.grammar.scopeName === "source.shell"));
    assert.ok(!python().moveCheckpoint);
  });
}

test("uses normal recovery when the next move still leaves a misplaced else", async (t) => {
  const { apply, start, clean, broken, seeds, python, prepare } = await moveElse(t, "\n");
  await prepare();
  const line = "    if x:\n";
  const from = start + "    else:\n".length;
  const to = from + line.length + "        return 2\n".length;
  await apply([
    { startIndex: to, oldEndIndex: to, text: line },
    { startIndex: from, oldEndIndex: from + line.length, text: "" },
  ]);
  assert.ok(python().tree.rootNode.hasError);
  assert.ok(seeds().some((s) => s.previous === clean && s.comparison?.previous === broken));
  assert.ok(seeds().some((s) => s.previous === broken));
  assert.ok(seeds().every((s) => !s.preparedMove));
  assert.ok(!python().moveCheckpoint);
});

test("does not recover across moves in two different Python cells", async (t) => {
  const { apply, buffer, clean, seeds, python } = await moveElse(t, "\n");
  assert.ok(python().moveCheckpoint);
  const from = buffer.characterIndexForPosition([2, 0]);
  const to = buffer.characterIndexForPosition([4, 0]);
  const line = "left = 1\n";
  await apply([
    { startIndex: to, oldEndIndex: to, text: line },
    { startIndex: from, oldEndIndex: from + line.length, text: "" },
  ]);
  assert.deepEqual(python().tree.getIncludedRanges(), clean.getIncludedRanges());
  assert.equal(buffer.lineForRow(2), "right = 2");
  assert.equal(buffer.lineForRow(3), "left = 1");
  assert.ok(seeds().length > 0);
  assert.ok(seeds().every((s) => s.previous !== clean));
  assert.ok(!python().moveCheckpoint);
});

test("drops a combined checkpoint for a partial-line edit", async (t) => {
  const { apply, start, clean, seeds, python } = await moveElse(t, "\n");
  await apply([{ startIndex: start + 1, oldEndIndex: start + 1, text: " " }]);
  assert.ok(seeds().length > 0);
  assert.ok(seeds().every((s) => s.previous !== clean));
  assert.ok(!python().moveCheckpoint);
});

test("does not copy an old combined checkpoint into a new grammar epoch", async (t) => {
  const { prepare, mode, clean, seeds } = await moveElse(t, "\n");
  mode.invalidateSyntaxRequestEpoch();
  await prepare();
  assert.ok(seeds().length > 0);
  assert.ok(seeds().every((s) => s.previous !== clean));
});

test("declines a shifted range, a boundary crossing or an oversized combined injection", async (t) => {
  const { python, clean, broken } = await moveElse(t, "\n");
  const layer = python();
  const ranges = clean.getIncludedRanges();
  const edits = layer.moveCheckpoint.edits;
  const capture = { previous: broken, edits };
  const shifted = ranges.map((r) => ({ ...r, startIndex: r.startIndex + 1 }));
  assert.equal(recoverCombinedMove(layer, capture, shifted), null);
  const atBoundary = edits.map((e) => ({
    ...e,
    startIndex: ranges[1].startIndex,
    oldEndIndex: ranges[1].startIndex + e.oldEndIndex - e.startIndex,
    newEndIndex: ranges[1].startIndex + e.newEndIndex - e.startIndex,
  }));
  assert.equal(recoverCombinedMove(layer, { previous: broken, edits: atBoundary }, ranges), null);
  const read = t.mock.method(clean, "getIncludedRanges");
  assert.equal(recoverCombinedMove(layer, capture, new Array(MAX_MOVE_RANGES + 1)), null);
  assert.equal(read.mock.callCount(), 0);
});
