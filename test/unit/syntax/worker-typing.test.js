"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const Parser = require("../../../src/syntax/tree-sitter/parser");
const LanguageMode = require("../../../src/syntax/tree-sitter/language-mode");
const openDocument = require("../../helpers/syntax-worker-document");

const python = "language-python/grammars/python.json";
const ipython = "language-ipython/grammars/ipython.json";

test("slicing ordinary edits leaves direct reads, small layers and error recovery alone", () => {
  const mode = Object.create(LanguageMode.prototype);
  const previous = { rootNode: { hasError: false } };
  let length = 200000;
  mode.buffer = { getLength: () => length };
  mode.useAsyncParsing = true;
  assert.equal(mode.shouldSliceLayerUpdate(previous), false, "inline language mode");
  mode.scopedPresentation = true;
  assert.equal(mode.shouldSliceLayerUpdate(previous), true);
  assert.equal(mode.shouldBudgetSynchronousParse(), false);
  assert.equal(mode.shouldSliceLayerUpdate(null), false);
  assert.equal(
    mode.shouldSliceLayerUpdate(previous, [{ startIndex: 90000, endIndex: 90100 }]),
    false,
  );
  const cell = {
    startIndex: 100,
    endIndex: 20000,
    startPosition: { row: 4, column: 0 },
    endPosition: { row: 904, column: 0 },
  };
  assert.equal(mode.shouldSliceLayerUpdate(previous, [cell]), true, "a tall contiguous cell");
  assert.equal(
    mode.shouldSliceLayerUpdate(previous, [
      { ...cell, endIndex: 200, endPosition: { row: 6, column: 0 } },
      { ...cell, startIndex: 19900, startPosition: { row: 900, column: 0 } },
    ]),
    false,
    "a distant gap between short ranges",
  );
  previous.rootNode.hasError = true;
  assert.equal(mode.shouldSliceLayerUpdate(previous, [cell]), false);
  assert.equal(mode.shouldSliceLayerUpdate(previous), false);
  length = 600000;
  assert.equal(mode.shouldSliceLayerUpdate(previous), true, "keep large-buffer limits");
  previous.rootNode.hasError = false;
  length = 1024;
  assert.equal(mode.shouldSliceLayerUpdate(previous), false);
});

for (const [name, files, newline, scope] of [
  ["Python", [python], "\n", "source.python"],
  ["IPython", [ipython, python], "\r\n", "source.python"],
  ["IPython Markdown", [ipython, "language-gfm/grammars/gfm.json"], "\n", "source.gfm"],
]) {
  test(`a new key retires the pending ${name} parse and its exact caret read`, async (t) => {
    const markdown = scope === "source.gfm";
    const pad = markdown
      ? "prose\n\n".repeat(150)
      : ('value = "sample text 🦉"' + newline).repeat(1500);
    const prefix = markdown ? "# %% [markdown]\n" + pad : pad;
    const row = markdown ? 301 : 1500;
    // A standalone identifier requires parsing even with member reuse enabled.
    const line = "result = math_s";
    const text = prefix + line + newline + pad;
    if (markdown) assert.ok(text.length < 65536, "only the row threshold should apply");
    const { host, data } = await openDocument({ text, files });
    t.after(() => host.close());
    const session = host.sessions.get(data.session);
    const { mode, buffer } = session;
    const tree = (owner) =>
      owner.getAllLanguageLayers().find((layer) => layer.grammar.scopeName === scope).tree;
    const seed = tree(mode);
    const edit = (startIndex, oldEndIndex, text) =>
      host.dispatch("edit", {
        ...data,
        beforeRevision: data.revision,
        revision: ++data.revision,
        changes: [{ startIndex, oldEndIndex, text }],
      });
    const scopes = (column) =>
      host.dispatch("points", {
        ...data,
        kind: "scopes",
        inline: true,
        positions: new Float64Array([row, column]),
      });
    // Exhaust one slice deterministically, even on a fast machine. The next
    // edit arrives before the scheduler grants the continuation another turn.
    const yielded = Promise.withResolvers();
    const attempt = Parser.prototype.tryParseSync;
    let interrupted;
    t.mock.method(Parser.prototype, "tryParseSync", function (source, options) {
      if (!interrupted && options.previous === seed) {
        interrupted = options.signal;
        yielded.resolve(true);
        return null;
      }
      return attempt.call(this, source, options);
    });
    const offset = prefix.length + line.length;
    await edit(offset, offset, "q");
    const stale = scopes(line.length + 1);
    assert.ok(
      await Promise.race([yielded.promise, stale.then(() => false)]),
      "the worker should offer the edited layer a bounded slice",
    );
    const aborted = assert.rejects(stale, { name: "AbortError" });
    await edit(offset + 1, offset + 1, "rt");
    assert.equal(interrupted.aborted, true);
    await aborted;
    const current = await scopes(line.length + 3);
    assert.equal(current.revision, data.revision);
    assert.equal((await host.dispatch("settle", data)).syntaxReady, true);
    assert.equal(buffer.getText(), prefix + line + "qrt" + newline + pad);
    assert.equal(seed.input, text);
    assert.ok(!mode.pendingRootUpdatePromise, "ordinary typing should not wait for a quiet period");
    const fresh = await openDocument({ text: buffer.getText(), files });
    t.after(() => fresh.host.close());
    const expected = await fresh.host.dispatch("points", {
      ...fresh.data,
      kind: "scopes",
      inline: true,
      positions: new Float64Array([row, line.length + 3]),
    });
    assert.deepEqual(current.value, expected.value);
    const freshMode = fresh.host.sessions.get(fresh.data.session).mode;
    assert.equal(tree(mode).revision, buffer.getTextRevision());
    assert.equal(tree(mode).rootNode.toString(), tree(freshMode).rootNode.toString());
    assert.deepEqual(tree(mode).getIncludedRanges(), tree(freshMode).getIncludedRanges());
    await edit(offset, offset + 3, "");
    assert.equal((await host.dispatch("settle", data)).syntaxReady, true);
    assert.equal(tree(mode).input, text);
    assert.equal(tree(mode).revision, buffer.getTextRevision());
  });
}
