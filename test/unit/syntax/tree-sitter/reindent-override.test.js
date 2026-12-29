"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const openDocument = require("../../../helpers/syntax-worker-document");

async function fixture(t, text) {
  const { host, data } = await openDocument({ text });
  t.after(() => host.close());
  const { mode, buffer } = host.sessions.get(data.session);
  return { host, data, buffer, resolver: mode.indentResolver };
}

for (const newline of ["\n", "\r\n"]) {
  test(`uses the current Python block after a large ${newline.length === 2 ? "CRLF" : "LF"} comment`, async (t) => {
    const header = "  # " + "x".repeat(70000);
    const text = [
      "setup()",
      header,
      "",
      "if ready:",
      "    first()",
      "    second()",
      "last()",
      "",
    ].join(newline);
    const { resolver } = await fixture(t, text);
    const query = t.mock.method(resolver, "captureQuery");
    const result = [];
    for await (const batch of resolver.scanSuggestedIndentation([[3, 5]], 4, {
      isPastedText: false,
    }))
      result.push(...batch);
    assert.deepEqual(result, [
      [3, 0],
      [4, 1],
      [5, 1],
    ]);
    // @none and @match describe these rows without querying an earlier
    // statement. Check the actual ranges requested from Tree-sitter.
    assert.equal(query.mock.callCount(), 3);
    assert.ok(
      query.mock.calls.every(({ arguments: args }) => args[3].startPosition.column === Infinity),
    );
  });
}

test("keeps a block move valid when it lands immediately after an oversized comment", async (t) => {
  const header = "# " + "x".repeat(70000) + "\n";
  const first = "previous()\n";
  const moved = "if ready:\n    first()\n    second()\n";
  const source = header + first + moved + "last()\n";
  const { host, data, buffer } = await fixture(t, source);
  const start = header.length + first.length;
  const result = await host.dispatch("prepared-indent", {
    ...data,
    target: 2,
    changes: [
      { startIndex: header.length, oldEndIndex: header.length, text: moved },
      { startIndex: start + moved.length, oldEndIndex: start + 2 * moved.length, text: "" },
    ],
    ranges: [[1, 3]],
    inline: true,
    tabLength: 4,
    options: { isPastedText: false, softTabs: true },
  });
  assert.deepEqual(result.value, {
    count: 3,
    levels: [
      [1, 0],
      [2, 1],
      [3, 1],
    ],
  });
  assert.equal(buffer.getText(), source);
  assert.equal(host.sessions.size, 1);
});

test("still enforces the comparison budget when a row has no independent rule", async (t) => {
  const { resolver } = await fixture(
    t,
    "# " + "x".repeat(70000) + "\nvalue = 1\n" + " ".repeat(70000) + "\nnext()\n",
  );
  const tooLarge = { code: "ERR_SYNTAX_QUERY_BUDGET", reason: "range-limit" };
  assert.throws(() => resolver.suggestedIndentForBufferRow(1, 4), tooLarge);
  assert.throws(
    () =>
      resolver.suggestedIndentForBufferRow(1, 4, { isReindenting: true, skipDedentCheck: true }),
    tooLarge,
  );
  assert.throws(
    () => resolver.suggestedIndentForBufferRow(3, 4, { isReindenting: true }),
    tooLarge,
  );
  assert.throws(
    () => resolver.suggestedIndentForBufferRow(2, 4, { isReindenting: true }),
    tooLarge,
  );
});
