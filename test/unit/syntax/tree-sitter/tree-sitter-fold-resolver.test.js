const assert = require("node:assert/strict");
const { test } = require("node:test");
const FoldResolver = require("../../../../src/syntax/tree-sitter/fold-resolver");
const Host = require("../../../../src/syntax/worker/host");
const { QueryBudgetExceeded } = require("../../../../src/syntax/tree-sitter/query/query-budget");
const { configuration } = require("../../../../src/syntax/worker/environment");

async function openJson(t, text, notify) {
  const host = new Host({ notify });
  t.after(() => host.close());
  for (const [key, schema] of Object.entries(require("../../../../src/config/schema"))) {
    host.config.setSchema(key, schema);
  }
  const file = require.resolve("language-json/grammars/json.json");
  const definition = require("@lumine-code/season").readFileSync(file);
  await host.dispatch("environment", {
    version: 1,
    configuration: configuration(host.config),
    grammars: [{ file, definition }],
    modules: [],
    specMode: true,
  });
  const data = { session: 1, revision: 0, scopeName: definition.scopeName };
  await host.dispatch("open", data);
  await host.dispatch("append", { session: 1, text });
  await host.dispatch("initialize", data);
  await host.dispatch("settle", data);
  const mode = host.sessions.get(1).mode;
  const builtin = async (method, args, options) =>
    (await host.dispatch("builtin", { ...data, method, args }, options)).value;
  return { host, data, mode, builtin };
}

function foldRows(ranges) {
  return ranges.map(({ start, end }) => [start.row, end.row]);
}

test("fold rendering waits for a current tree without forcing a synchronous parse", () => {
  const layer = {
    tree: { rootNode: {} },
    queries: { foldsQuery: {} },
    getOrParseTree(options) {
      assert.deepEqual(options, { force: false });
      return null;
    },
  };
  const resolver = new FoldResolver(null, layer);
  resolver.getOrCreateBoundariesIterator = () => {
    assert.fail("must not query the retained stale tree");
  };
  assert.equal(resolver.getFoldRangeForRow(0), null);
  assert.deepEqual(resolver.getAllFoldRanges(), []);
  resolver.prefillFoldCache({ start: { row: 0, column: 0 }, end: { row: 10, column: 0 } });

  const currentTree = { rootNode: {} };
  layer.tree = currentTree;
  layer.getOrParseTree = () => currentTree;
  let queried = false;
  resolver.getOrCreateBoundariesIterator = (rootNode) => {
    assert.equal(rootNode, currentTree.rootNode);
    queried = true;
    return { key: null };
  };
  assert.equal(resolver.getFoldRangeForRow(0), null);
  assert.equal(queried, true);
});

test("nested divided folds reuse local pairs and stop scanning after distant ends", async (t) => {
  const host = new Host();
  try {
    for (const [key, schema] of Object.entries(require("../../../../src/config/schema")))
      host.config.setSchema(key, schema);
    const file = require.resolve("language-python/grammars/python.json");
    const definition = require("@lumine-code/season").readFileSync(file);
    await host.dispatch("environment", {
      version: 1,
      configuration: configuration(host.config),
      grammars: [{ file, definition }],
      modules: [],
      specMode: true,
    });
    const data = { session: 1, revision: 0, scopeName: "source.python" };
    await host.dispatch("open", data);
    const text = "if outer:\n    if inner:\n        action()\n    done()\n".repeat(500);
    await host.dispatch("append", { session: 1, text });
    await host.dispatch("initialize", data);
    await host.dispatch("settle", data);
    const mode = host.sessions.get(1).mode;
    mode.queryBudget = { now: () => 0 };
    mode.ensureQueriesForLayersSync("foldsQuery");
    const layer = mode.rootLanguageLayer;
    const resolver = layer.foldResolver;
    resolver.reset();
    const query = layer.queries.foldsQuery,
      captures = query.captures;
    const windows = [];
    t.mock.method(query, "captures", function (node, options) {
      windows.push(options);
      return captures.call(this, node, options);
    });
    const outer = resolver.getFoldRangeForRow(0),
      inner = resolver.getFoldRangeForRow(1);
    assert.equal(outer.end.row, 3);
    assert.equal(inner.end.row, 2);
    assert.equal(windows.length, 1);
    assert.ok(windows[0].endPosition.row <= 301);

    await layer.grammar.setQueryForTest(
      "foldsQuery",
      `
      ((identifier) @fold.start (#match? @fold.start "^(outer|inner)$"))
      ((identifier) @fold.end (#eq? @fold.end "done"))
    `,
    );
    // The nested start is at the end of the outer fold's initial local window.
    const innerStart = 301;
    const innerEnd = 700;
    const outerEnd = 1100;
    const unmatchedStart = outerEnd + 3;
    const lines = Array(outerEnd + 1 + 2000).fill("value = 1");
    lines[0] = "outer";
    lines[innerStart] = "inner";
    lines[innerEnd] = "done";
    lines[outerEnd] = "done";
    lines[unmatchedStart] = "inner";
    const distant = lines.join("\n");
    await host.dispatch("edit", {
      session: 1,
      beforeRevision: 0,
      revision: 1,
      changes: [{ startIndex: 0, oldEndIndex: text.length, text: distant }],
    });
    await host.dispatch("settle", { ...data, revision: 1 });
    const distantQuery = layer.queries.foldsQuery,
      distantCaptures = distantQuery.captures;
    windows.length = 0;
    t.mock.method(distantQuery, "captures", function (node, options) {
      windows.push(options);
      return distantCaptures.call(this, node, options);
    });

    resolver.reset();
    assert.deepEqual(foldRows([resolver.getFoldRangeForRow(0)]), [[0, outerEnd - 1]]);
    assertBoundedScan(outerEnd);

    resolver.reset();
    windows.length = 0;
    const { value: workerFold } = await host.dispatch("builtin", {
      ...data,
      revision: 1,
      method: "getFoldRangeForRow",
      args: [innerStart, 4],
    });
    assert.deepEqual(foldRows([workerFold]), [[innerStart, innerEnd - 1]]);
    assertBoundedScan(innerEnd);

    resolver.reset();
    windows.length = 0;
    assert.equal(resolver.getFoldRangeForRow(unmatchedStart), null);
    const lastRow = lines.length - 1;
    assert.equal(windows.at(-1).endPosition.row, lastRow);
    assertBoundedScan(lastRow);

    function assertBoundedScan(endRow) {
      assert.ok(windows.length > 1);
      for (const { startPosition, endPosition } of windows) {
        const span = endPosition.row - startPosition.row;
        assert.ok(span <= 512, `fold scan queried a ${span}-row window`);
        assert.ok(endPosition.row <= endRow + 512, `fold scan continued beyond row ${endRow}`);
      }
    }
  } finally {
    host.close();
  }
});

test("divided fold predicates can read range data from before the search window", async (t) => {
  const text = `[\n  true,\n${"  0,\n".repeat(299)}  1,\n  2,\n  false\n]`;
  const { mode, builtin } = await openJson(t, text);
  const layer = mode.rootLanguageLayer;
  await layer.grammar.setQueryForTest(
    "foldsQuery",
    `
    (true) @fold.start
    ((array (number) @_IGNORE_)
      (#eq? @_IGNORE_ "1")
      (#set! adjust.startAt nextNamedSibling.startPosition)
      (#set! adjust.endAt nextNamedSibling.endPosition)
      (#set! permitted "yes"))
    ((number) @fold.end
      (#eq? @fold.end "2")
      (#is? test.rangeWithData "permitted yes"))
    (false) @fold.end
    `,
  );
  // The marker on row 301 deliberately transfers data to the mate on row 302.
  t.mock.method(Object.getPrototypeOf(layer.scopeResolver), "warnAboutExceededRange", () => {});
  mode.queryBudget = { now: () => 0 };
  mode.ensureQueriesForLayersSync("foldsQuery");
  const resolver = layer.foldResolver;

  assert.deepEqual(foldRows([resolver.getFoldRangeForRow(1)]), [[1, 301]]);
  resolver.reset();
  assert.deepEqual(foldRows([await builtin("getFoldRangeForRow", [1, 4])]), [[1, 301]]);
});

test("worker fold commands enumerate and locate nested folds beyond the range limit", async (t) => {
  const entries = "  [\n    1\n  ],\n".repeat(260);
  const long = "x".repeat(600000);
  const text = `[\n${entries}  [\n    "${long}",\n    "${long}"\n  ]\n]\n`;
  const { builtin } = await openJson(t, text);
  const innerStart = 781;
  const outerEnd = 785;

  const all = foldRows(await builtin("getFoldableRanges", [4]));
  assert.equal(all.length, 262);
  assert.deepEqual(all[0], [0, outerEnd]);
  assert.deepEqual(all.at(-1), [innerStart, outerEnd - 1]);
  assert.deepEqual(foldRows(await builtin("getFoldableRangesAtIndentLevel", [0, 4])), [all[0]]);
  assert.deepEqual(foldRows(await builtin("getFoldableRangesAtIndentLevel", [1, 4])), all.slice(1));

  const inner = await builtin("getFoldableRangeContainingPoint", [[innerStart + 1, 6], 4]);
  assert.deepEqual(foldRows([inner]), [all.at(-1)]);
  const outer = await builtin("getFoldableRangeContainingPoint", [[innerStart, 0], 4]);
  assert.deepEqual(foldRows([outer]), [all[0]]);
});

test(
  "a distant divided fold is paired across capture windows after color and local markers",
  { timeout: 3000 },
  async (t) => {
    const long = "x".repeat(600000);
    const text = `[\n  true,\n  [\n    1\n  ],\n${"\n".repeat(350)}  "${long}",\n  "${long}",\n  false\n]\n`;
    const observed = [];
    const deferred = Promise.withResolvers();
    const { host, data, mode, builtin } = await openJson(t, text, (event) => {
      if (event.event === "paint-folds") observed.push(event);
      if (event.deferred) deferred.resolve(event);
    });
    // Exercise local and distant range collection independently of machine
    // load. A separate case below drives the timeout path explicitly.
    mode.queryBudget = { now: () => 0 };
    await mode.rootLanguageLayer.grammar.setQueryForTest(
      "foldsQuery",
      "(true) @fold.start\n(false) @fold.end\n(array) @fold",
    );
    await host.dispatch(
      "view",
      { ...data, ranges: [[0, 4]], stream: true },
      {
        emit(packet) {
          if (packet.kind === "end") observed.push("color");
        },
      },
    );
    assert.equal(observed[0], "color");
    const local = observed.find((event) => event.event === "paint-folds" && !event.deferred);
    assert.ok(local?.folds.some(([row, fold]) => row === 2 && fold));
    assert.ok(!observed.some((event) => event.deferred));
    const distant = await deferred.promise;
    assert.deepEqual(foldRows([distant.folds.find(([row]) => row === 1)[1]]), [[1, 356]]);
    assert.deepEqual(foldRows([await builtin("getFoldRangeForRow", [1, 4])]), [[1, 356]]);
  },
);

for (const reason of ["timeout", "match-limit"]) {
  test(`fold paint handles a ${reason} after an exact color tile`, async (t) => {
    const painted = [];
    const updated = Promise.withResolvers();
    const { host, data, mode } = await openJson(t, "[\n  [\n    true\n  ]\n]\n", (event) => {
      if (event.event !== "paint-folds") return;
      painted.push(event);
      if (event.deferred) updated.resolve(event.folds);
    });
    mode.queryBudget = { now: () => 0 };
    await mode.rootLanguageLayer.grammar.setQueryForTest("foldsQuery", "(array) @fold");
    const schedule = t.mock.method(host, "scheduleDeferredPaintFolds");
    const lookup = t.mock.method(mode, "getFoldRangeForRow");
    lookup.mock.mockImplementationOnce(() => {
      throw new QueryBudgetExceeded(reason);
    });
    await host.dispatch(
      "view",
      { ...data, ranges: [[0, 4]], stream: true },
      {
        emit(packet) {
          if (packet.kind === "end") painted.push(packet.quality);
        },
      },
    );
    assert.equal(painted[0], "exact");
    assert.equal(lookup.mock.callCount(), 1);
    if (reason === "match-limit") {
      assert.equal(schedule.mock.callCount(), 0);
      assert.equal(painted.length, 2);
      assert.deepEqual(
        painted[1].folds,
        Array.from({ length: 5 }, (_, row) => [row, null]),
      );
      return;
    }
    assert.equal(painted.length, 1);
    assert.equal(schedule.mock.callCount(), 1);
    const folds = await updated.promise;
    assert.deepEqual(
      folds.filter(([, fold]) => fold).map(([row]) => row),
      [0, 1],
    );
    assert.equal(painted.length, 2);
  });
}

test("a failed deferred fold lookup clears unconfirmed hints without continuing the scan", async (t) => {
  const { host, mode } = await openJson(t, "[\n  [\n    true\n  ]\n]\n");
  const lookup = t.mock.method(mode, "getWorkerFoldRangeForRow", async () => {
    throw new QueryBudgetExceeded("timeout");
  });
  const updates = [];
  await host.resolveDeferredPaintFolds(
    mode,
    new Map([1, 2, 3].map((row) => [row, []])),
    () => {},
    new AbortController().signal,
    (rows) => updates.push(...rows),
  );
  assert.equal(lookup.mock.callCount(), 1);
  assert.deepEqual(updates, [
    [1, null],
    [2, null],
    [3, null],
  ]);
});

test("fold scans discard cancelled work and distinguish an exhausted budget", async (t) => {
  const { host, mode, builtin } = await openJson(
    t,
    `[\n  true,\n${"  [1],\n".repeat(700)}  false\n]`,
  );
  mode.queryCaptureChunkRows = 1;
  const controller = new AbortController();
  const originalYield = host.yieldForInput;
  const mock = t.mock.method(host, "yieldForInput", (...args) => {
    controller.abort();
    return originalYield.apply(host, args);
  });
  await assert.rejects(builtin("getFoldableRanges", [4], { signal: controller.signal }), {
    name: "AbortError",
  });
  assert.equal(mock.mock.callCount(), 1);
  assert.equal(mode.rootLanguageLayer.foldResolver.currentPreparedRanges(), null);
  mock.mock.restore();

  mode.queryBudget = { timeoutMs: 0 };
  await assert.rejects(builtin("getFoldableRanges", [4]), {
    name: "QueryBudgetExceeded",
    code: "ERR_SYNTAX_QUERY_BUDGET",
    reason: "timeout",
  });
  mode.queryBudget = undefined;
  assert.deepEqual(foldRows(await builtin("getFoldableRanges", [4])), [[0, 703]]);
  mode.invalidateSyntaxRequestEpoch();
  assert.equal(mode.rootLanguageLayer.foldResolver.currentPreparedRanges(), null);

  await mode.rootLanguageLayer.grammar.setQueryForTest(
    "foldsQuery",
    "(true) @fold.start\n(false) @fold.end",
  );
  mode.queryBudget = { now: () => 0 };
  const rowController = new AbortController();
  let forwardYields = 0;
  const rowMock = t.mock.method(host, "yieldForInput", (...args) => {
    if (++forwardYields === 2) rowController.abort();
    return originalYield.apply(host, args);
  });
  await assert.rejects(builtin("getFoldRangeForRow", [1, 4], { signal: rowController.signal }), {
    name: "AbortError",
  });
  assert.equal(forwardYields, 2);
  rowMock.mock.restore();
  assert.deepEqual(foldRows([await builtin("getFoldRangeForRow", [1, 4])]), [[1, 701]]);
});
