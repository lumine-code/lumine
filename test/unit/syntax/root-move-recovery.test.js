"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const Parser = require("../../../src/syntax/tree-sitter/parser");
const { pendingMoveInput } = require("../../../src/syntax/tree-sitter/input/pending-move");
const openDocument = require("../../helpers/syntax-worker-document");

// Moving a closing brace or an else above its opening block leaves a
// temporary error. The next draft must still inspect the exact new text.
async function setup(t, language, newline, adjust = false) {
  const python = language === "python";
  const prefix = python
    ? ["# π", "def score(x):", ""].join(newline)
    : ["// π", "const value = 2;", ""].join(newline);
  const block = (
    python ? ["    if x:", "        return 2", ""] : ["function score(x) {", "  return x + 1;", ""]
  ).join(newline);
  const closer = (python ? "    else:" : "}") + newline;
  const suffix = (python ? ["        return 0", "print(score(1))", ""] : ["score(1);", ""]).join(
    newline,
  );
  const text = prefix + block + closer + suffix;
  const { host, data } = await openDocument({
    files: ["language-" + language + "/grammars/" + language + ".json"],
    text,
  });
  t.after(() => host.close());
  const { mode, buffer } = host.sessions.get(data.session);
  const layer = mode.rootLanguageLayer;
  const clean = layer.backgroundTree;
  assert.equal(clean.rootNode.hasError, false);
  const apply = async (changes) => {
    await host.dispatch("edit", {
      session: data.session,
      beforeRevision: data.revision,
      revision: ++data.revision,
      changes,
    });
    await host.dispatch("settle", data);
  };
  const start = prefix.length;
  const insert = (index, string) => ({ startIndex: index, oldEndIndex: index, text: string });
  const remove = (index, string) => ({
    startIndex: index,
    oldEndIndex: index + string.length,
    text: "",
  });
  const moved = (adjust ? "  " : "") + closer;
  const edits = [remove(start + block.length, closer), insert(start, closer)];
  if (adjust) edits.push(insert(start, "  "));
  await apply(edits);
  const broken = layer.backgroundTree;
  assert.equal(broken.rootNode.hasError, true);
  const parse = t.mock.method(Parser.prototype, "beginCurrent");
  const seeds = () => parse.mock.calls.map(({ arguments: args }) => args[1]);
  const prepare = (signal) =>
    host.dispatch(
      "prepared-indent",
      {
        ...data,
        target: data.session + 1,
        changes: [remove(start, moved), insert(start + block.length, moved)],
        ranges: [[4, 4]],
        inline: true,
        tabLength: 4,
        options: { isPastedText: false },
      },
      { signal },
    );
  return {
    host,
    data,
    mode,
    buffer,
    layer,
    text,
    clean,
    broken,
    prepare,
    seeds,
    apply,
    restore: () =>
      apply([insert(start + block.length + moved.length, moved), remove(start, moved)]),
  };
}

for (const language of ["python", "javascript"]) {
  for (const newline of ["\n", "\r\n"]) {
    const eol = newline === "\n" ? "LF" : "CRLF";
    test(
      "restores a clean " + language + " root for a private " + eol + " move draft",
      async (t) => {
        const { buffer, layer, clean, broken, text, seeds, prepare, restore } = await setup(
          t,
          language,
          newline,
        );
        const source = buffer.getTextSnapshot();
        const response = await prepare();
        assert.deepEqual(response.value.levels, [[4, language === "python" ? 1 : 0]]);
        assert.ok(
          seeds().some(
            (seed) =>
              seed.previous === clean && seed.edits.length === 4 && seed.comparison === null,
          ),
        );
        assert.ok(buffer.getTextSnapshot() === source);
        assert.ok(layer.backgroundTree === broken);
        await restore();
        assert.equal(buffer.getText(), text);
        assert.equal(layer.backgroundTree.rootNode.toString(), clean.rootNode.toString());
        assert.equal(layer.backgroundTree.revision, buffer.getTextRevision());
        assert.ok(!layer.moveCheckpoint);
      },
    );
  }
}

test("keeps a leading indentation repair in the replay and retires it after other edits", async (t) => {
  const { layer, clean, seeds, prepare, apply } = await setup(t, "javascript", "\n", true);
  const response = await prepare();
  assert.deepEqual(response.value.levels, [[4, 0]]);
  assert.ok(
    seeds().some(
      (seed) => seed.previous === clean && seed.edits.length === 5 && seed.comparison === null,
    ),
  );
  await apply([{ startIndex: 0, oldEndIndex: 0, text: " " }]);
  assert.ok(!layer.moveCheckpoint);
});

test("does not take an independent whitespace edit for an indentation repair", async (t) => {
  const { layer, apply } = await setup(t, "javascript", "\n");
  assert.ok(layer.moveCheckpoint);
  await apply([{ startIndex: 0, oldEndIndex: 0, text: " " }]);
  assert.ok(layer.backgroundTree.rootNode.hasError);
  assert.ok(!layer.moveCheckpoint);
});

test("does not reuse the saved root after a cancelled request and a grammar epoch change", async (t) => {
  const { host, mode, layer, clean, broken, prepare, seeds } = await setup(t, "python", "\n");
  assert.ok(layer.moveCheckpoint);
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(prepare(controller.signal), { name: "AbortError" });
  assert.equal(host.sessions.size, 1);
  assert.ok(layer.backgroundTree === broken);
  const epoch = mode.getSyntaxRequestEpoch();
  t.mock.method(mode, "getSyntaxRequestEpoch", () => epoch + 1);
  await prepare();
  assert.ok(!seeds().some((seed) => seed.previous === clean));
});

test("starts another private move while the current root is waiting to publish", async (t) => {
  const { mode, clean, seeds, prepare } = await setup(t, "javascript", "\n");
  const ready = t.mock.method(mode, "waitForHighlightRange", async () => ({}));
  const pending = mode.publicationPending;
  const count = mode.transactionChangeCount;
  mode.publicationPending = true;
  mode.transactionChangeCount = 1;
  mode.invalidateSyntaxSnapshot();
  try {
    assert.deepEqual((await prepare()).value.levels, [[4, 0]]);
    assert.equal(ready.mock.callCount(), 0);
    assert.ok(seeds().some((seed) => seed.previous === clean && seed.edits.length === 4));
  } finally {
    mode.publicationPending = pending;
    mode.transactionChangeCount = count;
  }
});

test("replays a pending transfer after a temporary error without forcing the visible parser", async (t) => {
  const { host, data, buffer, mode, layer, clean, broken, seeds, prepare } = await setup(
    t,
    "python",
    "\r\n",
  );
  const gate = Promise.withResolvers();
  mode.synchronousUpdates = false;
  const wait = t.mock.method(mode, "waitForRootUpdate", () => gate.promise);
  const acquire = mode.acquireInputParsePriority.bind(mode);
  const demand = t.mock.method(mode, "acquireInputParsePriority", (priority) => {
    gate.resolve();
    return acquire(priority);
  });
  const start = buffer.getTextSnapshot().lineStart(1);
  const end = buffer.getTextSnapshot().lineStart(2);
  const line = buffer.getTextSnapshot().slice(0, start);
  try {
    await host.dispatch("edit", {
      session: data.session,
      beforeRevision: data.revision,
      revision: ++data.revision,
      changes: [
        { startIndex: end, oldEndIndex: end, text: line },
        { startIndex: 0, oldEndIndex: start, text: "" },
      ],
    });
    wait.mock.restore();
    const before = buffer.getText();
    assert.ok(layer.backgroundTree === broken);
    const response = await prepare();
    assert.equal(response.value.levels.length, 1);
    assert.equal(demand.mock.callCount(), 0);
    assert.ok(seeds().some((seed) => seed.previous === clean && seed.edits.length === 6));
    assert.ok(layer.backgroundTree === broken);
    assert.equal(buffer.getText(), before);
    gate.resolve();
    await host.dispatch("settle", data);
    assert.equal(layer.backgroundTree.revision, buffer.getTextRevision());
  } finally {
    gate.resolve();
  }
});

for (const newline of ["\n", "\r\n"]) {
  test(`replays two pending comment moves and their indentation at ${newline.length === 1 ? "LF" : "CRLF"} boundaries`, async (t) => {
    const text = ["def run():", "  # π", "  # second", "    x = 1", "    return x", ""].join(
      newline,
    );
    const { host, data } = await openDocument({ text });
    t.after(() => host.close());
    const { mode, buffer } = host.sessions.get(data.session);
    const layer = mode.rootLanguageLayer;
    const clean = layer.backgroundTree;
    const gate = Promise.withResolvers();
    mode.synchronousUpdates = false;
    const waiting = t.mock.method(mode, "waitForRootUpdate", () => gate.promise);
    const acquire = mode.acquireInputParsePriority.bind(mode);
    const demand = t.mock.method(mode, "acquireInputParsePriority", (priority) => {
      gate.resolve();
      return acquire(priority);
    });
    const parse = t.mock.method(Parser.prototype, "beginCurrent");
    const transfer = (down) => {
      const source = buffer.getTextSnapshot();
      const row = down ? 1 : 2;
      const start = source.lineStart(row);
      const end = source.lineStart(row + 2);
      const dest = source.lineStart(down ? 4 : 1);
      const insert = { startIndex: dest, oldEndIndex: dest, text: source.slice(start, end) };
      const remove = { startIndex: start, oldEndIndex: end, text: "" };
      return down ? [insert, remove] : [remove, insert];
    };
    const prepare = () =>
      host.dispatch("prepared-indent", {
        ...data,
        target: 7,
        changes: transfer(true),
        ranges: [[2, 3]],
        inline: true,
        tabLength: 4,
        options: { isPastedText: false },
      });
    try {
      for (const down of [true, false]) {
        const changes = transfer(down);
        const start =
          buffer.getTextSnapshot().lineStart(1) + (down ? "    x = 1".length + newline.length : 0);
        const second = start + (down ? "    # π" : "  # π").length + newline.length;
        for (const index of [start, second]) {
          changes.push({
            startIndex: index,
            oldEndIndex: index + (down ? 2 : 4),
            text: down ? "    " : "  ",
          });
        }
        await host.dispatch("edit", {
          session: data.session,
          beforeRevision: data.revision,
          revision: ++data.revision,
          changes,
        });
      }
      waiting.mock.restore();
      assert.equal(buffer.getText(), text);
      assert.ok(layer.backgroundTree === clean, "live parsing is still waiting");
      const pending = await prepare();
      assert.equal(demand.mock.callCount(), 0);
      assert.ok(
        parse.mock.calls.some(
          ({ arguments: [, seed] }) => seed.previous === clean && seed.edits.length === 10,
        ),
      );
      assert.ok(layer.backgroundTree === clean, "the draft does not publish to the live layer");
      // An independent column-zero edit resembles another indentation
      // correction. It must not be joined to either move.
      const edits = mode.document.capture(clean).edits;
      const next = (offset = 0) =>
        pendingMoveInput(
          {
            mode,
            source: buffer.getTextSnapshot(),
            epoch: mode.getSyntaxRequestEpoch(),
            draftRevision: 0,
          },
          edits.slice(offset, offset + 2),
        );
      assert.ok(next());
      assert.ok(!next(4), "continuing in the same direction waits for the current parse");
      const whitespace = async (oldEndIndex, text) =>
        host.dispatch("edit", {
          session: data.session,
          beforeRevision: data.revision,
          revision: ++data.revision,
          changes: [{ startIndex: 0, oldEndIndex, text }],
        });
      await whitespace(0, " ");
      assert.ok(!next(), "the extra edit requires a fresh baseline");
      await whitespace(1, "");
      gate.resolve();
      await host.dispatch("settle", data);
      assert.deepEqual(pending.value, (await prepare()).value);
      assert.equal(buffer.getText(), text);
      assert.equal(host.sessions.size, 1);
    } finally {
      gate.resolve();
    }
  });
}

test("retains a bounded exact journal across a held key, then releases it", async (t) => {
  const { layer, buffer, apply, clean, seeds, prepare } = await setup(t, "javascript", "\n");
  for (let i = 0; i < 48; i++) {
    const snapshot = buffer.getTextSnapshot(),
      start = snapshot.lineStart(1),
      end = snapshot.lineStart(2);
    await apply([
      { startIndex: end, oldEndIndex: end, text: snapshot.slice(0, start) },
      { startIndex: 0, oldEndIndex: start, text: "" },
    ]);
    assert.ok(layer.backgroundTree.rootNode.hasError);
    if (i === 17) {
      assert.deepEqual((await prepare()).value.levels, [[4, 0]]);
      assert.ok(seeds().some((s) => s.previous === clean && s.edits.length === 40));
    }
  }
  assert.ok(!layer.moveCheckpoint);
});
