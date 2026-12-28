"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const { Parser } = require("web-tree-sitter");
const Endpoint = require("../../../src/syntax/worker/endpoint");
const DocumentParser = require("../../../src/syntax/tree-sitter/parser");
const openDocument = require("../../helpers/syntax-worker-document");

async function prepare(t, { embedded = false, ending = "\n", broken = false, large = false } = {}) {
  const files = ["language-python/grammars/python.json"];
  if (embedded) files.unshift("language-ipython/grammars/ipython.json");
  const prefix = embedded ? "# %% First" + ending : "";
  const first = "value = '🎵'" + ending;
  const second = "answer = 42" + ending;
  const suffix =
    "print(answer)" +
    ending +
    (broken ? "bad = (" : "") +
    (large ? "#" + "x".repeat(512 * 1024) : "");
  const text = prefix + first + second + suffix;
  const { host, data } = await openDocument({ text, files });
  t.after(() => host.close());
  const session = host.sessions.get(data.session);
  const { mode, buffer } = session;
  const previous = mode.rootLanguageLayer.backgroundTree;
  const start = prefix.length;
  const remove = { startIndex: start, oldEndIndex: start + first.length, text: "" };
  const insert = (index) => ({ startIndex: index, oldEndIndex: index, text: first });
  const row = embedded ? 2 : 1;
  const request = {
    ...data,
    target: data.session + 1,
    changes: [remove, insert(start + second.length)],
    ranges: [[row, row]],
    inline: true,
    tabLength: 4,
    options: { isPastedText: false },
  };
  // The endpoint releases the transport signal even after a successful
  // response. The next live edit is a separate request.
  const { promise, resolve } = Promise.withResolvers();
  const endpoint = new Endpoint({ dispatch: host.dispatch.bind(host), send: resolve });
  t.after(() => endpoint.close());
  endpoint.receive({ type: "request", id: 1, operation: "prepared-indent", data: request });
  const result = await promise;
  assert.equal(result.type, "result");
  assert.deepEqual(result.value.value.levels, [[row, 0]]);
  assert.equal(buffer.getText(), text);
  assert.equal(host.sessions.size, 1);
  const parse = t.mock.method(Parser.prototype, "parse");
  const changes = [insert(start + first.length + second.length), remove];
  const apply = async (edits = changes) => {
    await host.dispatch("edit", {
      session: data.session,
      beforeRevision: data.revision,
      revision: ++data.revision,
      changes: edits,
    });
    await host.dispatch("settle", data);
    return mode.rootLanguageLayer.backgroundTree;
  };
  return {
    host,
    data,
    session,
    mode,
    buffer,
    previous,
    parse,
    changes,
    apply,
    text,
    expected: prefix + second + first + suffix,
  };
}

for (const embedded of [false, true]) {
  for (const ending of ["\n", "\r\n"]) {
    const name = (embedded ? "IPython" : "Python") + (ending.length === 2 ? " CRLF" : " LF");
    test(`reuses the exact ${name} move and computes changes against the live tree`, async (t) => {
      const { mode, buffer, previous, parse, apply, text, expected } = await prepare(t, {
        embedded,
        ending,
      });
      const tree = await apply();
      assert.equal(parse.mock.callCount(), 0);
      assert.notEqual(tree, previous);
      assert.equal(previous.input, text);
      assert.equal(tree.input, expected);
      assert.equal(tree.revision, buffer.getTextRevision());
      assert.equal(tree.changedRangesBaseRevision, previous.revision);
      const capture = mode.document.capture(previous);
      const base = DocumentParser.prepareTree(previous, capture.text, capture);
      try {
        assert.deepEqual(tree.changedRanges, base.getChangedRanges(tree));
      } finally {
        base.delete();
      }
      const python = embedded ? mode.getAllInjectionLayers()[0] : mode.rootLanguageLayer;
      assert.equal(python.grammar.scopeName, "source.python");
      assert.equal(python.tree.revision, buffer.getTextRevision());
      assert.equal(python.tree.rootNode.namedChildren[0].text, "answer = 42");
      assert.equal(python.tree.rootNode.namedChildren[1].text, "value = '🎵'");
      assert.equal(mode.preparedMove, null);
      await apply([{ startIndex: 0, oldEndIndex: 0, text: "# ok" + ending }]);
      assert.ok(parse.mock.callCount() > 0);
    });
  }
}

test("rediscovers the child when its exact parser ranges change", async (t) => {
  const { mode, apply, parse } = await prepare(t, { embedded: true });
  const [python] = mode.getAllInjectionLayers();
  const previous = python.tree;
  assert.equal(previous.getIncludedRanges().length, 1);
  t.mock.method(python, "getParseRanges", ([range]) => {
    // Split the same source at the next line. The ranges supplied to the
    // parser have changed even though their union is identical.
    const row = range.startPosition.row + 1;
    const position = { row, column: 0 };
    const index = mode.buffer.characterIndexForPosition(position);
    return [
      { ...range, endIndex: index, endPosition: position },
      { ...range, startIndex: index, startPosition: position },
    ];
  });
  await apply();
  assert.ok(parse.mock.callCount() > 0);
  assert.equal(python.tree.getIncludedRanges().length, 2);
  assert.equal(python.tree.rootNode.namedChildren[0].text, "answer = 42");
  assert.equal(previous.rootNode.namedChildren[0].text, "value = '🎵'");
});

test("keeps a large single root on the coalesced line move path", async (t) => {
  const { mode, apply, parse, expected } = await prepare(t, { large: true });
  assert.ok(mode.isLargeBuffer());
  assert.equal(mode.rootLanguageLayer.childLayerMarkers.size, 0);
  assert.ok(!mode.preparedMove);
  const tree = await apply();
  assert.ok(parse.mock.callCount() > 0);
  assert.ok(tree.input === expected);
});

test("drops a prepared move when the worker document is closed", async (t) => {
  const { host, data, mode } = await prepare(t);
  assert.ok(mode.preparedMove);
  host.closeSession(data.session);
  assert.equal(mode.preparedMove, null);
});

for (const reason of ["different text", "indentation", "epoch", "path", "syntax errors"]) {
  test(`parses a move normally after ${reason}`, async (t) => {
    const { host, data, mode, changes, apply, parse, buffer } = await prepare(t, {
      broken: reason === "syntax errors",
    });
    if (reason === "different text") changes[0].text = changes[0].text.replace("value", "other");
    if (reason === "indentation") changes.push({ startIndex: 0, oldEndIndex: 0, text: " " });
    if (reason === "epoch") mode.invalidateSyntaxRequestEpoch();
    if (reason === "path") await host.dispatch("path", { ...data, path: "other.py" });
    const tree = await apply();
    assert.ok(parse.mock.callCount() > 0);
    assert.equal(tree.input, buffer.getText());
    assert.ok(!mode.preparedMove);
    if (reason === "different text") assert.match(tree.rootNode.text, /other =/);
  });
}
