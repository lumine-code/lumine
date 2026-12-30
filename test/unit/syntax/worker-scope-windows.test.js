"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const openDocument = require("../../helpers/syntax-worker-document");

async function setup(t, text) {
  const { host, data } = await openDocument({
    files: [
      "language-ipython/grammars/ipython.json",
      "language-python/grammars/python.json",
      "language-gfm/grammars/gfm.json",
      "language-gfm/grammars/gfm-inline.json",
      "language-hyperlink/grammars/hyperlink.json",
    ],
    text,
  });
  t.after(() => host.close());
  const { mode, buffer } = host.sessions.get(data.session);
  const query = async (positions, onPacket) => {
    const paths = [],
      dictionary = [];
    const result = await host.dispatch(
      "points",
      {
        ...data,
        kind: "scopes",
        positions: new Float64Array(positions.flat()),
      },
      {
        emit({ labels, values }) {
          dictionary.push(...values);
          for (const label of labels) paths.push(dictionary[label]);
          return onPacket?.(labels.length);
        },
      },
    );
    assert.equal(result.value.count, positions.length);
    return paths;
  };
  const edit = async (startIndex, oldEndIndex, text) => {
    await host.dispatch("edit", {
      ...data,
      beforeRevision: data.revision,
      revision: ++data.revision,
      changes: [{ startIndex, oldEndIndex, text }],
    });
    assert.equal((await host.dispatch("settle", data)).syntaxReady, true);
  };
  return { mode, buffer, host, query, edit };
}

for (const newline of ["\n", "\r\n"]) {
  test(`ordered IPython scope batches match individual reads across ${newline.length === 2 ? "CRLF" : "LF"} cell boundaries`, async (t) => {
    const rows = [
      "# %% [markdown]",
      "Some **bold** text and `code` 🦉.",
      "",
      "[link](path) *text*",
      "",
      "~~~python",
      "x = 'hello'",
      "~~~",
      "# %%",
      'print(f"abc {name}")',
      "# %% [raw]",
      "text",
      "# %%",
      "a = 42",
      "",
    ];
    const { mode, query } = await setup(t, rows.join(newline));
    const positions = rows.flatMap((line, row) =>
      Array.from({ length: line.length + 1 }, (_, column) => [row, column]),
    );
    positions.push([1, 0], [1, 0], [1, 9999], [0, 0], [900, 23]);
    const expected = positions.map((point) =>
      mode.scopeDescriptorForPosition(point).getScopesArray(),
    );
    const build = t.mock.method(mode, "buildHighlightIterator");
    const actual = await query(positions);
    assert.deepEqual(actual, expected);
    assert.ok(
      build.mock.callCount() < positions.length / 4,
      `unexpected seeks: ${build.mock.callCount()}`,
    );
    assert.ok(actual.some((scopes) => scopes.includes("source.gfm")));
    assert.ok(actual.some((scopes) => scopes.includes("source.python")));
  });
}

test("distant words never request the intervening source and a wide query limit falls back to exact reads", async (t) => {
  const text = "# %%\na = 42; b = 83; c = 50; d = 10; e = 1" + " ".repeat(6000) + "# end";
  const { mode, query } = await setup(t, text);
  const positions = [
    [1, 0],
    [1, 4],
    [1, 32],
    [1, 6039],
  ];
  const expected = positions.map((point) =>
    mode.scopeDescriptorForPosition(point).getScopesArray(),
  );
  mode.queryBudget = { maxCaptures: 3 };
  const layer = mode
    .getAllInjectionLayers()
    .find((layer) => layer.grammar.scopeName === "source.python");
  const reads = t.mock.method(layer, "getSyntaxBoundaries");
  assert.deepEqual(await query(positions), expected);
  const widths = reads.mock.calls.map(({ arguments: [from, to] }) => to.column - from.column);
  assert.ok(
    widths.some((width) => width > 10),
    "should try a shared window",
  );
  assert.ok(widths.filter((width) => width === 1).length >= 3, "should retry individual locations");
  assert.ok(
    widths.every((width) => width < 128),
    "should skip the distant gap",
  );
});

test("an edit retires a scope batch paused after its first packet", async (t) => {
  const { query, edit } = await setup(t, "# %%\n" + "value = 1\n".repeat(300));
  const coordinates = Array.from({ length: 300 }, (_, row) => [row + 1, 0]);
  const first = Promise.withResolvers(),
    release = Promise.withResolvers();
  const packets = [];
  const aborted = assert.rejects(
    query(coordinates, (n) => {
      packets.push(n);
      first.resolve();
      return release.promise;
    }),
    { name: "AbortError" },
  );
  await first.promise;
  try {
    await edit(4, 4, " [markdown]");
    await aborted;
    assert.deepEqual(packets, [256]);
    const paths = await query(coordinates);
    assert.ok(paths.every((path) => path.includes("source.gfm")));
  } finally {
    release.resolve();
  }
});

test("typing in Python after editing Markdown does not rediscover unchanged paragraphs", async (t) => {
  const text = "# %% [markdown]\r\n" + "some prose\r\n\r\n".repeat(90) + "# %%\r\nvalue = 1\r\n";
  const { host, mode, buffer, edit, query } = await setup(t, text);
  const callback = t.mock.fn((node) => (node.text.includes("://") ? node : null));
  for (const [scope, type] of [
    ["source.gfm", "latex_block_content"],
    ["source.gfm.inline", "inline"],
  ]) {
    const registration = host.grammars.addInjectionPoint(scope, {
      type,
      language: "hyperlink",
      contentDependsOnlyOnNode: true,
      includeChildren: true,
      content: callback,
    });
    t.after(() => registration.dispose());
  }
  await mode.atGrammarSettlement();
  const position = text.indexOf("prose");
  await edit(position, position, "more ");
  const layers = () => mode.getAllInjectionLayers();
  const markdown = layers().find((layer) => layer.grammar.scopeName === "source.gfm");
  const paragraphs = layers().filter((layer) => layer.grammar.scopeName === "source.gfm.inline");
  assert.equal(paragraphs.length, 90);
  assert.ok(callback.mock.callCount() > 0);
  callback.mock.resetCalls();
  const rescan = t.mock.method(markdown, "_populateInjections");
  const end = buffer.getText().indexOf("value") + 5;
  await edit(end, end, "s");
  assert.equal(rescan.mock.callCount(), 0);
  assert.equal(callback.mock.callCount(), 0);
  for (const layer of paragraphs) {
    assert.ok(
      !layer.destroyed && layer.canHighlightRevision(buffer.getTextRevision()),
      "An existing inline layer should be current",
    );
  }
  const target = buffer.getText().lastIndexOf("prose");
  await edit(target, target + 5, "https://example.com");
  assert.ok(callback.mock.callCount() > 0);
  assert.ok(layers().some((layer) => layer.grammar.scopeName === "text.hyperlink"));
  await edit(target, target + "https://example.com".length, "prose");
  assert.ok(!layers().some((layer) => layer.grammar.scopeName === "text.hyperlink"));
  const fresh = await setup(t, buffer.getText());
  const positions = [
    [1, 4],
    [179, 6],
    [182, 0],
  ];
  assert.deepEqual(await query(positions), await fresh.query(positions));
});

test("editing one Markdown paragraph only inspects nearby child owners during discovery", async (t) => {
  const text = "# %% [markdown]\r\n" + "some prose\r\n\r\n".repeat(150) + "# %%\r\nvalue = 1\r\n";
  const { mode, edit, buffer, query } = await setup(t, text);
  const markdown = mode
    .getAllInjectionLayers()
    .find((layer) => layer.grammar.scopeName === "source.gfm");
  assert.equal(markdown.childLayerMarkers.size, 150);
  const distant = [...markdown.childLayerMarkers].find(
    (marker) => marker.getRange().start.row === 1,
  );
  let reads = 0,
    discovering = false;
  const original = distant.getRange.bind(distant);
  t.mock.method(distant, "getRange", () => {
    if (discovering) reads++;
    return original();
  });
  const populate = markdown._performPopulateInjections.bind(markdown);
  const scan = t.mock.method(markdown, "_performPopulateInjections", (...args) => {
    discovering = true;
    try {
      return populate(...args);
    } finally {
      discovering = false;
    }
  });
  const position = text.lastIndexOf("prose");
  await edit(position, position, "**new** ");
  assert.ok(scan.mock.callCount() > 0);
  assert.equal(reads, 0);
  assert.ok(markdown.childLayerMarkers.has(distant));
  const fresh = await setup(t, buffer.getText());
  const positions = [
    [1, 4],
    [299, 8],
    [299, 15],
    [302, 0],
  ];
  assert.deepEqual(await query(positions), await fresh.query(positions));
  await edit(position, position + 8, "");
  assert.equal(buffer.getText(), text);
  assert.equal(reads, 0);
});
