"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const openDocument = require("../../helpers/syntax-worker-document");

async function scenario(t, { newline = "\n", large = true, ipy = false, body } = {}) {
  const lines = [
    "# %% First",
    "# " + "a".repeat(large ? 530000 : 60),
    ...(body ?? ["if enabled:", "    first()", "    second()", "    third()", "last()"]),
    "",
  ];
  const text = lines.join(newline);
  const files = ["language-python/grammars/python.json"];
  if (ipy) files.unshift("language-ipython/grammars/ipython.json");
  const { host, data } = await openDocument({ files, text });
  t.after(() => host.close());
  const session = host.sessions.get(data.session);
  const { buffer, mode } = session;
  const initialize = t.mock.method(host, "installMode");
  const loads = () => initialize.mock.callCount();
  const transfer = (row, step, count = 1) => {
    const snap = buffer.getTextSnapshot();
    const a = snap.lineStart(row),
      b = snap.lineStart(row + count);
    const target = step === 1 ? snap.lineStart(row + count + 1) - (b - a) : snap.lineStart(row - 1);
    return [
      { startIndex: a, oldEndIndex: b, text: "" },
      { startIndex: target, oldEndIndex: target, text: snap.slice(a, b) },
    ];
  };
  const edit = async (changes) => {
    await host.dispatch("edit", {
      session: data.session,
      beforeRevision: data.revision,
      revision: ++data.revision,
      changes,
    });
    await host.dispatch("settle", data);
  };
  let nextTarget = 10;
  const prepare = (row, step, extra = {}, signal) =>
    host.dispatch(
      "prepared-indent",
      {
        ...data,
        target: nextTarget++,
        changes: transfer(row, step),
        ranges: [[row + step, row + step]],
        inline: true,
        tabLength: 4,
        options: { isPastedText: false, softTabs: true },
        ...extra,
      },
      { signal },
    );
  return { host, data, buffer, session, mode, loads, prepare, transfer, edit };
}

for (const newline of ["\n", "\r\n"]) {
  test(`reuses all rows of a reversed ${newline.length === 1 ? "LF" : "CRLF"} block move`, async (t) => {
    const { host, buffer, mode, prepare, edit, transfer, loads } = await scenario(t, {
      newline,
      body: ["if ok:", "    first()", "    second()", "    third()", "    last()", "done()"],
    });
    const block = (row, step) =>
      prepare(row, step, {
        changes: transfer(row, step, 2),
        ranges: [[row + step, row + step + 1]],
      });
    const initial = await block(3, 1);
    const expected = {
      count: 2,
      levels: [
        [4, 1],
        [5, 1],
      ],
    };
    assert.deepEqual(initial.value, expected);
    initial.value.levels[0][1] = 90;
    initial.value.levels.pop();
    await edit(transfer(3, 1, 2));
    const snapshot = buffer.getTextSnapshot();
    await block(4, 1);
    await edit(transfer(4, 1, 2));
    const before = loads();
    const result = await block(5, -1);
    assert.deepEqual(result.value, expected);
    result.value.levels[1][1] = 22;
    assert.deepEqual((await block(5, -1)).value, expected);
    assert.equal(loads(), before);
    assert.equal(host.sessions.size, 1);
    await edit(transfer(5, -1, 2));
    assert.ok(snapshot.equals(buffer.getTextSnapshot()));
    assert.equal(mode.rootLanguageLayer.backgroundTree.revision, buffer.getTextRevision());
    assert.equal(mode.rootLanguageLayer.backgroundTree.rootNode.hasError, false);
  });

  test(
    "reuses the exact " +
      (newline.length === 1 ? "LF" : "CRLF") +
      " line-move draft on reversal and still publishes the edit",
    async (t) => {
      const { buffer, mode, loads, prepare, edit, transfer, host, session } = await scenario(t, {
        newline,
      });
      const first = await prepare(3, 1);
      assert.deepEqual(first.value.levels, [[4, 1]]);
      first.value.levels[0][1] = 37;
      await edit(transfer(3, 1));
      const snapshot = buffer.getTextSnapshot();
      await prepare(4, 1);
      await edit(transfer(4, 1));
      const before = loads();
      const broken = mode.rootLanguageLayer.backgroundTree;
      const result = await prepare(5, -1);
      assert.deepEqual(result.value, { count: 1, levels: [[4, 1]] });
      assert.equal(result.revision, session.revision);
      assert.equal(result.generation, session.generation);
      assert.equal(loads(), before);
      assert.ok(mode.rootLanguageLayer.backgroundTree === broken);
      assert.equal(host.sessions.size, 1);
      assert.equal(session.forks.size, 0);
      await edit(transfer(5, -1));
      assert.ok(snapshot.equals(buffer.getTextSnapshot()));
      assert.equal(mode.rootLanguageLayer.backgroundTree.revision, buffer.getTextRevision());
      assert.equal(buffer.lineForRow(4), "    first()");
      assert.equal(mode.rootLanguageLayer.backgroundTree.rootNode.hasError, false);
    },
  );
}

test("reuses explicit whitespace preservation inside a multiline string", async (t) => {
  const { prepare, loads } = await scenario(t, {
    body: ['text = """', "  custom", "body", "end", '"""'],
  });
  const first = await prepare(3, 1);
  const before = loads();
  assert.deepEqual(first.value.levels, [[4, null]]);
  assert.deepEqual((await prepare(3, 1)).value, first.value);
  assert.equal(loads(), before);
});

test("keeps the extent and preserved whitespace of each requested block independent", async (t) => {
  const { prepare, transfer, loads } = await scenario(t, {
    body: ['text = """', "  alpha", " beta", " gamma", "   delta", " epsilon", '"""'],
  });
  const request = (end) => prepare(3, 1, { changes: transfer(3, 1, 2), ranges: [[4, end]] });
  const pair = await request(5);
  assert.deepEqual(pair.value, {
    count: 2,
    levels: [
      [4, null],
      [5, null],
    ],
  });
  const afterPair = loads();
  assert.deepEqual((await request(4)).value, { count: 1, levels: [[4, null]] });
  assert.deepEqual((await request(6)).value, {
    count: 3,
    levels: [
      [4, null],
      [5, null],
      [6, null],
    ],
  });
  assert.equal(loads(), afterPair + 2);
  assert.deepEqual((await request(5)).value, pair.value);
  assert.equal(loads(), afterPair + 2);
});

test("bounds retained answers and expires them on session invalidation", async (t) => {
  const { host, session, prepare } = await scenario(t, {
    body: Array.from({ length: 24 }, (_, i) => "value" + i + " = 1"),
  });
  for (let row = 3; row < 16; row++) await prepare(row, 1);
  assert.ok(host.lineMoveIndent.entries.length > 0 && host.lineMoveIndent.entries.length <= 8);
  host.abortJobs(session);
  assert.equal(host.lineMoveIndent, null);
});

test("a cached indentation never crosses a content, option, syntax or owner change", async (t) => {
  const { host, session, buffer, prepare, loads, edit, mode } = await scenario(t);
  const miss = async (extra) => {
    const before = loads();
    await prepare(3, 1, extra);
    assert.equal(loads(), before + 1);
  };
  await miss();
  const before = loads();
  await prepare(3, 1);
  assert.equal(loads(), before);
  await miss({ tabLength: 2 });
  await miss({ options: { isPastedText: false, softTabs: false } });
  await miss({ options: { isPastedText: false, softTabs: true, skipDedentCheck: true } });
  await miss({ ranges: [[3, 3]] });
  await miss({ ranges: [[3, 4]] });
  const end = buffer.getTextSnapshot().lineStart(6);
  await edit([{ startIndex: end, oldEndIndex: end + 1, text: "p" }]);
  await miss();
  mode.invalidateSyntaxRequestEpoch();
  await miss();
  await host.dispatch("path", { session: session.id, path: "changed.py" });
  await miss();
  host.closeSession(session.id);
  assert.equal(host.sessions.size, 0);
  assert.ok(!host.lineMoveIndent);
});

test("cancelled indentation cannot reuse or retain its private draft", async (t) => {
  const { host, session, prepare, loads } = await scenario(t);
  await prepare(3, 1);
  const before = loads();
  const controller = new AbortController();
  const dispatch = host.dispatch.bind(host);
  t.mock.method(host, "dispatch", async (op, data, options) => {
    const result = await dispatch(op, data, options);
    if (op === "edit" && data.session !== session.id) controller.abort();
    return result;
  });
  await assert.rejects(prepare(3, 1, {}, controller.signal), { name: "AbortError" });
  assert.equal(loads(), before);
  assert.equal(host.sessions.size, 1);
  assert.equal(session.forks.size, 0);
});

for (const options of [{ large: false }, { ipy: true }]) {
  test(
    "still discovers the current syntax of " +
      (options.ipy ? "injected Python" : "a small document"),
    async (t) => {
      const { host, prepare, loads } = await scenario(t, options);
      const first = await prepare(3, 1);
      const before = loads();
      const next = await prepare(3, 1);
      assert.deepEqual(next.value, first.value);
      assert.equal(loads(), before + 1);
      assert.ok(!host.lineMoveIndent);
    },
  );
}
