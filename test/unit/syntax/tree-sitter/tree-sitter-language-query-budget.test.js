const { test } = require("node:test");
const assert = require("node:assert/strict");
const { Query } = require("web-tree-sitter");
const Host = require("../../../../src/syntax/worker/host");
const { configuration } = require("../../../../src/syntax/worker/environment");
const {
  compileInjectionQuery,
  collectInjectionMatches,
} = require("../../../../src/syntax/tree-sitter/injections");
const { QueryBudgetExceeded } = require("../../../../src/syntax/tree-sitter/query/query-budget");
const Point = require("../../../../src/text/point");
const scopeRanges = require("../../../../src/syntax/analysis/scope-ranges");

async function fixture(text = "[1,2,3]", language = "json") {
  const host = new Host();
  for (const [key, schema] of Object.entries(require("../../../../src/config/schema")))
    host.config.setSchema(key, schema);
  const file = require.resolve(`language-${language}/grammars/${language}.json`);
  const definition = require("@lumine-code/season").readFileSync(file);
  await host.dispatch("environment", {
    version: 1,
    configuration: configuration(host.config),
    grammars: [{ file, definition }],
    modules: [],
    specMode: true,
  });
  const data = { session: 1, revision: 0, scopeName: definition.scopeName, path: "example.json" };
  await host.dispatch("open", data);
  await host.dispatch("append", { session: 1, text });
  await host.dispatch("initialize", data);
  await host.dispatch("settle", data);
  const { buffer, mode } = host.sessions.get(1);
  // Structural/semantic fixtures use a deterministic clock. Timeout tests
  // below replace it with an advancing clock and retain the real WASM hooks.
  mode.queryBudget = { now: () => 0 };
  const layer = mode.rootLanguageLayer;
  const queries = [];
  return {
    host,
    data,
    mode,
    layer,
    buffer,
    query(type, source) {
      const query = new Query(layer.language, source);
      if (type === "injectionsQuery")
        query.injectionDescriptors = compileInjectionQuery(query, source);
      queries.push(query);
      layer.queries[type] = query;
      return query;
    },
    close() {
      host.close();
      for (const query of queries) query.delete();
    },
  };
}

test("point scope queries guard native predicates and resolver text without clearing paint state", async () => {
  for (const query of [
    '((string) @string (#match? @string "a"))',
    '((string) @string (#set! adjust.startAfterFirstMatchOf "a+"))',
  ]) {
    const f = await fixture(`["${"a".repeat(65537)}"]`);
    try {
      f.query("highlightsQuery", query);
      const boundaries = [...f.layer.scopeResolver.boundaries];
      let reads = 0;
      f.layer.tree.textCallback = () => {
        reads++;
        throw new Error("must not materialize");
      };
      assert.throws(() => f.layer.scopeMapAtPosition(new Point(0, 2)), {
        code: "ERR_SYNTAX_QUERY_BUDGET",
        reason: "predicate-text-limit",
      });
      assert.equal(reads, 0);
      assert.deepEqual([...f.layer.scopeResolver.boundaries], boundaries);
      assert.equal(f.host.sessions.has(1), true);
    } finally {
      f.close();
    }
  }
});

test("semantic query exhaustion crosses the worker boundary without failing its session", async () => {
  const f = await fixture();
  try {
    f.query("highlightsQuery", "(number) @number @number @number");
    f.mode.queryBudget.maxResults = 1;
    await assert.rejects(
      f.host.dispatch("builtin", {
        ...f.data,
        method: "bufferRangeForScopeAtPosition",
        args: ["number", [0, 1]],
      }),
      {
        name: "AbortError",
        code: "ERR_SYNTAX_QUERY_BUDGET",
      },
    );
    assert.equal(f.host.sessions.has(1), true);
    assert.equal(f.host.sessions.get(1).failure, undefined);
  } finally {
    f.close();
  }
});

test("point descriptors query only the target character on a dense long string", async () => {
  const f = await fixture(`"${"\\n".repeat(15000)}"`);
  try {
    const query = f.query("highlightsQuery", "(string) @string (escape_sequence) @escape");
    const windows = [];
    const captures = query.captures;
    query.captures = function (node, options) {
      windows.push([
        f.buffer.characterIndexForPosition(options.startPosition),
        f.buffer.characterIndexForPosition(options.endPosition),
      ]);
      return captures.call(this, node, options);
    };
    f.mode.queryBudget.maxResults = 4;
    const scopes = f.mode.scopeDescriptorForPosition([0, 15001]).getScopesArray();
    assert.ok(scopes.includes("string"));
    assert.ok(scopes.includes("escape"));
    assert.ok(windows.length > 0);
    assert.ok(windows.every(([start, end]) => start === 15001 && end === 15002));
  } finally {
    f.close();
  }
});

test("point descriptors preserve CRLF empty rows and both halves of surrogate pairs", async () => {
  const f = await fixture("/*\r\n\r\n😀\r\n*/", "javascript");
  try {
    const query = f.query("highlightsQuery", "(comment) @comment");
    const windows = [];
    const captures = query.captures;
    query.captures = function (node, options) {
      windows.push([
        f.buffer.characterIndexForPosition(options.startPosition),
        f.buffer.characterIndexForPosition(options.endPosition),
      ]);
      return captures.call(this, node, options);
    };
    for (const point of [
      [1, 0],
      [2, 0],
      [2, 1],
    ]) {
      assert.ok(f.mode.scopeDescriptorForPosition(point).getScopesArray().includes("comment"));
    }
    assert.deepEqual(windows, [
      [4, 6],
      [6, 8],
    ]);
  } finally {
    f.close();
  }
});

test("scope adjustments inspect a bounded prefix of a huge enclosing node", async () => {
  const f = await fixture(`"prefix a${"x".repeat(100000)}"`);
  try {
    f.query("highlightsQuery", '((string) @prefix (#set! adjust.endBeforeFirstMatchOf "a"))');
    f.layer.tree.textCallback = () => {
      throw new Error("must not materialize the whole node");
    };
    assert.ok(f.mode.scopeDescriptorForPosition([0, 2]).getScopesArray().includes("prefix"));
    assert.equal(
      f.mode.scopeDescriptorForPosition([0, 8]).getScopesArray().includes("prefix"),
      false,
    );
  } finally {
    f.close();
  }
});

test("parse-boundary captures use bounded source windows and reject incomplete results", async () => {
  const f = await fixture(`[${"1,".repeat(6000)}2]`);
  try {
    const query = f.query("parseBoundariesQuery", "(number) @parse.boundary");
    const calls = [];
    const captures = query.captures;
    query.captures = function (node, options) {
      calls.push(options);
      return captures.call(this, node, options);
    };
    const result = f.layer.getParseBoundaryCaptures();
    assert.equal(result.length, 6001);
    assert.ok(calls.length > 1);
    assert.ok(
      calls.every(
        (options) =>
          f.buffer.characterIndexForPosition(options.endPosition) -
            f.buffer.characterIndexForPosition(options.startPosition) <=
            8192 && typeof options.progressCallback === "function",
      ),
    );
    f.mode.queryBudget.maxResults = 1;
    assert.throws(() => f.layer.getParseBoundaryCaptures(), {
      code: "ERR_SYNTAX_QUERY_BUDGET",
      reason: "result-limit",
    });
  } finally {
    f.close();
  }
});

test("large static and dynamic injection scans yield even when synchronous parsing is enabled", async () => {
  const f = await fixture(`[${" ".repeat(70000)}1,2,3]`);
  try {
    f.mode.shouldParseSynchronously = () => true;
    const expected = f.layer.tree.rootNode.descendantsOfType("number").map((node) => node.id);
    const pending = f.layer._collectInjectionCandidateNodes(
      f.layer.tree,
      ["number"],
      f.buffer.getRange(),
      f.layer.injectionPointVersion,
    );
    assert.ok(pending instanceof Promise);
    assert.deepEqual(
      (await pending).map((node) => node.id),
      expected,
    );
    f.query(
      "injectionsQuery",
      '((number) @injection.owner @injection.content (#set! injection.language "numbers"))',
    );
    const statics = f.layer._collectStaticInjectionCandidates(
      f.layer.tree,
      f.buffer.getRange(),
      f.layer.injectionPointVersion,
    );
    assert.ok(statics instanceof Promise);
    assert.deepEqual(
      (await statics).map((record) => record.node.id),
      expected,
    );
  } finally {
    f.close();
  }
});

test("absent fixed targets can skip population while raw scans retain their descriptors", async () => {
  const f = await fixture();
  try {
    const query = f.query(
      "injectionsQuery",
      '((number) @injection.owner @injection.content (#set! injection.language "numbers"))',
    );
    const range = f.buffer.getRange();
    const matches = query.matches;
    let calls = 0;
    query.matches = function (...args) {
      calls++;
      return matches.apply(this, args);
    };
    const records = await f.layer._collectStaticInjectionCandidates(
      f.layer.tree,
      range,
      f.layer.injectionPointVersion,
    );
    const nodes = f.layer.tree.rootNode.descendantsOfType("number");
    const descriptor = query.injectionDescriptors.get(0);
    assert.deepEqual(
      records.map(({ node, injectionPoint, languageName, contentNodes }) => {
        assert.equal(injectionPoint, descriptor);
        assert.equal(languageName, "numbers");
        return [node.id, contentNodes.map((content) => content.id)];
      }),
      nodes.map(({ id }) => [id, [id]]),
    );
    assert.ok(calls > 0);

    calls = 0;
    await f.layer._performPopulateInjections(range);
    assert.equal(calls, 0);
    assert.equal(f.layer.childLayerMarkers.size, 0);
  } finally {
    f.close();
  }
});

test("unknown dynamic types retain matching nodes through a bounded cursor fallback", async () => {
  const f = await fixture();
  try {
    const types = ["number", "not_an_existing_type"];
    const expected = f.layer.tree.rootNode.descendantsOfType("number").map((node) => node.id);
    const result = f.layer._collectInjectionCandidateNodes(
      f.layer.tree,
      types,
      f.buffer.getRange(),
      f.layer.injectionPointVersion,
    );
    assert.ok(!(result instanceof Promise));
    assert.deepEqual(
      f.layer._collectInjectionCandidateNodes(
        f.layer.tree,
        ["_"],
        f.buffer.getRange(),
        f.layer.injectionPointVersion,
      ),
      [],
    );
    assert.deepEqual(
      result.map((node) => node.id),
      expected,
    );
    f.mode.queryBudget.maxResults = 1;
    assert.throws(
      () =>
        f.layer._collectInjectionCandidateNodes(
          f.layer.tree,
          types,
          f.buffer.getRange(),
          f.layer.injectionPointVersion,
        ),
      { code: "ERR_SYNTAX_QUERY_BUDGET", reason: "result-limit" },
    );
  } finally {
    f.close();
  }
});

test("static injection language text cannot escape its budget or publish partial topology", async () => {
  const f = await fixture(`["${"a".repeat(65537)}"]`);
  try {
    f.query("injectionsQuery", "(string) @injection.owner @injection.content @injection.language");
    let reads = 0,
      reconciled = 0;
    f.layer.tree.textCallback = () => {
      reads++;
      throw new Error("must not materialize");
    };
    f.layer._reconcileInjections = () => {
      reconciled++;
    };
    await assert.rejects(f.layer._performPopulateInjections(f.buffer.getRange()), {
      code: "ERR_SYNTAX_QUERY_BUDGET",
      reason: "predicate-text-limit",
    });
    assert.equal(reads, 0);
    assert.equal(reconciled, 0);
    assert.equal(f.layer.childLayerMarkers.size, 0);
  } finally {
    f.close();
  }
});

test("inline long-line presentation retains its limited quality in the highlight cache", async () => {
  const f = await fixture(`[${"1,".repeat(10000)}2]`);
  try {
    // This checks deterministic source clipping; real timeout/cancellation
    // behavior is covered independently with advancing clocks and callbacks.
    f.mode.queryBudget.now = () => 0;
    const query = f.layer.queries.highlightsQuery;
    const captures = query.captures;
    const queriedLengths = [];
    query.captures = function (node, options) {
      queriedLengths.push(
        f.buffer.characterIndexForPosition(options.endPosition) -
          f.buffer.characterIndexForPosition(options.startPosition),
      );
      return captures.call(this, node, options);
    };
    f.mode.highlightCache.clear();
    f.mode.presentation.requestRanges(f, [[0, 0]], false);
    f.mode.presentation.invalidate();
    await f.mode.presentation.flush();
    assert.ok(f.mode.highlightCache.snapshots.length > 0);
    assert.ok(
      f.mode.highlightCache.snapshots.some(
        (snapshot) => snapshot.quality === "limited" && snapshot.reason === "source-window",
      ),
    );
    assert.ok(queriedLengths.length > 0);
    assert.ok(queriedLengths.every((length) => length <= 2048));
  } finally {
    f.close();
  }
});

test("interrupted static and dynamic injection windows yield and retry exact bounded work", async () => {
  for (const kind of ["static", "dynamic"]) {
    const f = await fixture();
    try {
      let now = 0,
        calls = 0,
        yields = 0;
      f.mode.queryBudget = { now: () => now, timeoutMs: 25 };
      f.mode._yieldForInjectionCandidateScan = async () => {
        yields++;
      };
      const query =
        kind === "static"
          ? f.query(
              "injectionsQuery",
              '((number) @injection.owner @injection.content (#set! injection.language "test"))',
            )
          : new Query(f.layer.language, "(number) @candidate");
      const method = kind === "static" ? "matches" : "captures";
      const original = query[method];
      query[method] = function (node, options) {
        if (++calls === 1) {
          now = 100;
          assert.equal(options.progressCallback({}), true);
        }
        return original.call(this, node, options);
      };
      if (kind === "dynamic") f.layer.grammar._getOrCreateInternalQuerySync = () => query;
      try {
        const result =
          kind === "static"
            ? f.layer._collectStaticInjectionCandidates(
                f.layer.tree,
                f.buffer.getRange(),
                f.layer.injectionPointVersion,
              )
            : f.layer._collectInjectionCandidateNodes(
                f.layer.tree,
                ["number"],
                f.buffer.getRange(),
                f.layer.injectionPointVersion,
              );
        assert.ok(result instanceof Promise);
        assert.equal((await result).length, 3);
        assert.equal(calls, 2);
        assert.equal(yields, 1);
        assert.equal(f.host.sessions.has(1), true);
      } finally {
        if (kind === "dynamic") query.delete();
      }
    } finally {
      f.close();
    }
  }
});

test("injection retries are finite, skip structural limits and stop on invalidation", async () => {
  for (const kind of ["persistent", "structural", "cancelled"]) {
    const f = await fixture();
    try {
      let now = 0,
        calls = 0,
        yields = 0;
      f.mode.queryBudget = {
        now: () => now,
        timeoutMs: 25,
        ...(kind === "structural" ? { maxResults: 1 } : {}),
      };
      f.mode._yieldForInjectionCandidateScan = async () => {
        yields++;
        if (kind === "cancelled") f.layer.injectionPointVersion++;
      };
      const query = f.query(
        "injectionsQuery",
        '((number) @injection.owner @injection.content (#set! injection.language "test"))',
      );
      const original = query.matches;
      query.matches = function (node, options) {
        calls++;
        if (kind !== "structural") {
          now += 100;
          assert.equal(options.progressCallback({}), true);
        }
        return original.call(this, node, options);
      };
      const run = () =>
        f.layer._collectStaticInjectionCandidates(
          f.layer.tree,
          f.buffer.getRange(),
          f.layer.injectionPointVersion,
        );
      if (kind === "structural") {
        assert.throws(run, { reason: "result-limit" });
        assert.equal(calls, 1);
        assert.equal(yields, 0);
      } else if (kind === "cancelled") {
        assert.equal(await run(), null);
        assert.equal(calls, 1);
        assert.equal(yields, 1);
      } else {
        await assert.rejects(run(), { reason: "timeout" });
        assert.equal(calls, 3);
        assert.equal(yields, 2);
      }
    } finally {
      f.close();
    }
  }
});

test("cooperative injection scans refine timed-out windows without losing owners or fragments", async () => {
  const text = `[\r\n${Array.from({ length: 24 }, (_, i) => `"value${i}😀"`).join(",\r\n")}\r\n]`;
  for (const [kind, synchronous] of [
    ["static", false],
    ["static", true],
    ["dynamic", false],
    ["dynamic", true],
  ]) {
    const f = await fixture(text);
    try {
      let now = 0;
      const successfulWindows = [];
      const rejectedWindows = [];
      f.mode.shouldParseSynchronously = () => synchronous;
      f.mode.injectionCandidateChunkCodeUnits = 128;
      f.mode.queryBudget = { now: () => now, timeoutMs: 25 };
      f.mode._yieldForInjectionCandidateScan = async () => {};
      const query =
        kind === "static"
          ? f.query(
              "injectionsQuery",
              '((array (string) @injection.content) @injection.owner (#set! injection.language "unknown") (#set! injection.combined))',
            )
          : new Query(f.layer.language, "(string) @candidate");
      const method = kind === "static" ? "matches" : "captures";
      const original = query[method];
      const identity = (records) =>
        records.map((record) => [
          record.node.id,
          record.languageName,
          record.injectionPoint.combined,
          record.contentNodes.map((node) => node.id),
        ]);
      const whole = original.call(query, f.layer.tree.rootNode);
      const expected =
        kind === "static"
          ? identity(collectInjectionMatches(whole, query.injectionDescriptors).records)
          : whole.map(({ node }) => node.id);
      query[method] = function (node, options) {
        const start = f.buffer.characterIndexForPosition(options.startPosition);
        const end = f.buffer.characterIndexForPosition(options.endPosition);
        if (end - start > 16) {
          rejectedWindows.push([start, end]);
          now += 100;
          assert.equal(options.progressCallback({}), true);
          return [];
        }
        successfulWindows.push([start, end]);
        return original.call(this, node, options);
      };
      if (kind === "dynamic") f.layer.grammar._getOrCreateInternalQuerySync = () => query;
      try {
        const result = await (kind === "static"
          ? f.layer._collectStaticInjectionCandidates(
              f.layer.tree,
              f.buffer.getRange(),
              f.layer.injectionPointVersion,
            )
          : f.layer._collectInjectionCandidateNodes(
              f.layer.tree,
              ["string"],
              f.buffer.getRange(),
              f.layer.injectionPointVersion,
            ));
        assert.deepEqual(
          kind === "static" ? identity(result) : result.map((node) => node.id),
          expected,
        );
        assert.ok(rejectedWindows.length > 0);
        if (synchronous) assert.deepEqual(rejectedWindows[0], [0, text.length]);
        let end = 0;
        for (const [start, next] of successfulWindows) {
          assert.equal(start, end);
          assert.ok(next > start && next - start <= 16);
          for (const boundary of [start, next]) {
            assert.notEqual(text.slice(boundary - 1, boundary + 1), "\r\n");
            assert.ok(
              !/[\uD800-\uDBFF][\uDC00-\uDFFF]/.test(text.slice(boundary - 1, boundary + 1)),
            );
          }
          end = next;
        }
        assert.equal(end, text.length);
        assert.equal(f.mode.queryBudget.timeoutMs, 25);
      } finally {
        if (kind === "dynamic") query.delete();
      }
    } finally {
      f.close();
    }
  }
});

test("cooperative injection refinement fails closed at minimum windows and structural limits", async () => {
  for (const kind of ["static", "dynamic"]) {
    for (const reason of ["timeout", "result-limit", "cancelled"]) {
      const f = await fixture();
      try {
        let now = 0,
          calls = 0,
          yields = 0;
        f.mode.shouldParseSynchronously = () => false;
        f.mode.injectionCandidateChunkCodeUnits = 4;
        f.mode.queryBudget = { now: () => now, timeoutMs: 25 };
        f.mode._yieldForInjectionCandidateScan = async () => {
          if (++yields === 3 && reason === "cancelled") f.layer.injectionPointVersion++;
        };
        const query =
          kind === "static"
            ? f.query(
                "injectionsQuery",
                '((number) @injection.owner @injection.content (#set! injection.language "unknown"))',
              )
            : new Query(f.layer.language, "(number) @candidate");
        const method = kind === "static" ? "matches" : "captures";
        query[method] = function (_node, options) {
          calls++;
          if (reason === "result-limit") throw new QueryBudgetExceeded(reason);
          now += 100;
          assert.equal(options.progressCallback({}), true);
          return [];
        };
        if (kind === "dynamic") f.layer.grammar._getOrCreateInternalQuerySync = () => query;
        try {
          const pending =
            kind === "static"
              ? f.layer._collectStaticInjectionCandidates(
                  f.layer.tree,
                  f.buffer.getRange(),
                  f.layer.injectionPointVersion,
                )
              : f.layer._collectInjectionCandidateNodes(
                  f.layer.tree,
                  ["number"],
                  f.buffer.getRange(),
                  f.layer.injectionPointVersion,
                );
          if (reason === "cancelled") {
            assert.equal(await pending, null);
            assert.equal(calls, 3);
          } else {
            await assert.rejects(pending, { reason });
            assert.equal(calls, reason === "timeout" ? 6 : 1);
            if (reason === "result-limit") assert.equal(yields, 0);
          }
        } finally {
          if (kind === "dynamic") query.delete();
        }
      } finally {
        f.close();
      }
    }
  }
});

test("failed static windows cannot modify accumulated topology before a retry", async () => {
  const f = await fixture();
  try {
    let fail = true;
    const descriptor = new Map([[0, { patternIndex: 0 }]]);
    const match = (id, text) => {
      const node = {
        id,
        startIndex: id,
        endIndex: id + 1,
        get text() {
          if (id === 2 && fail) throw new QueryBudgetExceeded("timeout");
          return text;
        },
      };
      return {
        patternIndex: 0,
        captures: ["injection.owner", "injection.content", "injection.language"].map((name) => ({
          name,
          node,
        })),
      };
    };
    const previous = collectInjectionMatches([match(0, "previous")], descriptor).state;
    const query = {
      injectionDescriptors: descriptor,
      matches: () => [match(1, "first"), match(2, "second")],
    };
    const run = () =>
      f.layer._queryStaticInjectionCandidates(
        f.layer.tree,
        query,
        f.buffer.getRange().start,
        f.buffer.getRange().end,
        f.layer.injectionPointVersion,
        previous,
      );
    assert.throws(run, { reason: "timeout" });
    assert.equal(previous.records.length, 1);
    assert.equal(previous.patterns.get(0).size, 1);
    fail = false;
    assert.deepEqual(
      run().records.map((record) => record.languageName),
      ["previous", "first", "second"],
    );
  } finally {
    f.close();
  }
});

test("small exact scope queries retry a transient timeout once but preserve structural failures", async () => {
  const f = await fixture();
  try {
    const result = [[], new Map()];
    let calls = 0;
    f.layer.getBudgetedSyntaxBoundaries = () => {
      if (++calls === 1) throw new QueryBudgetExceeded("timeout");
      return result;
    };
    assert.equal(f.layer.getSyntaxBoundaries(new Point(0, 0), new Point(0, 1)), result);
    assert.equal(calls, 2);
    calls = 0;
    f.layer.getBudgetedSyntaxBoundaries = () => {
      calls++;
      throw new QueryBudgetExceeded("capture-limit");
    };
    assert.throws(() => f.layer.getSyntaxBoundaries(new Point(0, 0), new Point(0, 1)), {
      reason: "capture-limit",
    });
    assert.equal(calls, 1);
  } finally {
    f.close();
  }
});

test("scope conversion checks its budget before further batches rather than rejecting finished work", async () => {
  const f = await fixture(`[${"1,".repeat(100)}2]`);
  try {
    let now = 0,
      converted = 0;
    f.mode.queryBudget = { now: () => now, timeoutMs: 25 };
    f.query("highlightsQuery", "(number) @number");
    const store = f.layer.scopeResolver.store.bind(f.layer.scopeResolver);
    f.layer.scopeResolver.store = (capture) => {
      converted++;
      const value = store(capture);
      now = 100;
      return value;
    };
    const result = f.layer.getSyntaxBoundaries(f.buffer.getRange().start, f.buffer.getRange().end, {
      presentation: true,
    });
    assert.equal(result[2], "timeout");
    assert.equal(converted, 32);
  } finally {
    f.close();
  }
});

test("a synchronous static failure still observes an already pending dynamic query failure", async () => {
  const f = await fixture();
  try {
    const failure = new QueryBudgetExceeded("capture-limit");
    f.layer._collectInjectionCandidateNodes = () =>
      Promise.reject(new QueryBudgetExceeded("timeout"));
    f.layer._collectStaticInjectionCandidates = () => {
      throw failure;
    };
    assert.throws(
      () => f.layer._performPopulateInjections(f.buffer.getRange()),
      (error) => error === failure,
    );
    await new Promise(setImmediate);
  } finally {
    f.close();
  }
});

test("ordinary 180 KiB JavaScript comments preserve exact injection routing and healthy syntax", async () => {
  const f = await fixture("const value = 1;\n", "javascript");
  try {
    const before = f.buffer.getLength();
    await f.host.dispatch("edit", {
      ...f.data,
      beforeRevision: 0,
      revision: 1,
      changes: [{ startIndex: before, oldEndIndex: before, text: `/*${"x".repeat(180000)}*/\n` }],
    });
    await f.host.dispatch("settle", { ...f.data, revision: 1 });
    assert.equal(f.host.sessions.has(1), true);
    assert.equal(f.host.sessions.get(1).failure, undefined);
    assert.equal(f.mode.tree.rootNode.hasError, false);
    assert.equal(f.mode.tree.rootNode.endIndex, f.buffer.getLength());
  } finally {
    f.close();
  }
});

test("native injection text predicates retain a hard cap above ordinary comments", async () => {
  const f = await fixture(`"${"a".repeat(1024 * 1024 + 1)}"`);
  try {
    f.query(
      "injectionsQuery",
      '((string) @injection.owner @injection.content (#match? @injection.content "^a") (#set! injection.language "test"))',
    );
    let reads = 0;
    f.layer.tree.textCallback = () => {
      reads++;
      throw new Error("must not materialize");
    };
    await assert.rejects(f.layer._performPopulateInjections(f.buffer.getRange()), {
      code: "ERR_SYNTAX_QUERY_BUDGET",
      reason: "predicate-text-limit",
    });
    assert.equal(reads, 0);
  } finally {
    f.close();
  }
});

test("exact scope scans bound huge rows and preserve Unicode, CRLF and enclosing scopes", async () => {
  const first = `"${"x".repeat(8189)}😀"`;
  const second = `"${"y".repeat(10000)}"`;
  const text = `[${first},\r\n${second}]`;
  const f = await fixture(text);
  try {
    const query = f.query("highlightsQuery", "(array) @array (string) @string");
    const calls = [];
    const captures = query.captures;
    query.captures = function (node, options) {
      const start = f.buffer.characterIndexForPosition(options.startPosition);
      const end = f.buffer.characterIndexForPosition(options.endPosition);
      calls.push([start, end]);
      return captures.call(this, node, options);
    };
    const merged = [];
    for (const { range, scopes } of scopeRanges(f.mode, f.buffer.getRange())) {
      const previous = merged.at(-1);
      if (previous && previous.scopes.join("\0") === scopes.join("\0")) previous.end = range.end;
      else merged.push({ start: range.start, end: range.end, scopes });
    }
    const base = [f.mode.grammar.scopeName, "array"];
    const firstEnd = 1 + first.length;
    const secondStart = firstEnd + 3;
    const expected = [
      [0, 1, base],
      [1, firstEnd, [...base, "string"]],
      [firstEnd, secondStart, base],
      [secondStart, secondStart + second.length, [...base, "string"]],
      [secondStart + second.length, text.length, base],
    ].map(([start, end, scopes]) => ({
      start: f.buffer.positionForCharacterIndex(start),
      end: f.buffer.positionForCharacterIndex(end),
      scopes,
    }));
    assert.deepEqual(merged, expected);
    assert.ok(calls.length > 2);
    for (const [start, end] of calls) {
      assert.ok(end - start <= 8192);
      for (const boundary of [start, end]) {
        const before = text.charCodeAt(boundary - 1),
          after = text.charCodeAt(boundary);
        assert.ok(!(before >= 0xd800 && before <= 0xdbff && after >= 0xdc00 && after <= 0xdfff));
        assert.notEqual(text.slice(boundary - 1, boundary + 1), "\r\n");
      }
    }
  } finally {
    f.close();
  }
});

test("exact scope scans reject stale and inexact results instead of completing a partial scan", async () => {
  const f = await fixture("[1,2,3]");
  try {
    const iterator = scopeRanges(f.mode, f.buffer.getRange());
    assert.equal(iterator.next().done, false);
    f.mode.invalidateSyntaxConfiguration();
    assert.throws(() => iterator.next(), { name: "AbortError" });
    f.mode.buildHighlightIterator = () => ({ seek: () => [], limitedReason: "source-window" });
    assert.throws(() => [...scopeRanges(f.mode, f.buffer.getRange())], {
      code: "ERR_SYNTAX_QUERY_BUDGET",
      reason: "source-window",
    });
  } finally {
    f.close();
  }
});

test("a later scope window exhausting its query budget fails the entire exact scan", async () => {
  const f = await fixture(`["${"x".repeat(18000)}"]`);
  try {
    const query = f.query("highlightsQuery", "(array) @array (string) @string");
    const captures = query.captures;
    let calls = 0,
      ranges = 0;
    query.captures = function (...args) {
      calls++;
      return captures.apply(this, args);
    };
    query.didExceedMatchLimit = () => calls >= 2;
    assert.throws(
      () => {
        for (const _range of scopeRanges(f.mode, f.buffer.getRange())) ranges++;
      },
      { code: "ERR_SYNTAX_QUERY_BUDGET", reason: "match-limit" },
    );
    assert.ok(ranges > 0);
    assert.equal(calls, 2);
  } finally {
    f.close();
  }
});

test("optional boundary limits preserve original included ranges and healthy syntax", async () => {
  const f = await fixture();
  try {
    f.query("parseBoundariesQuery", "(number) @parse.boundary");
    f.mode.queryBudget.maxResults = 1;
    const included = [
      {
        startIndex: 0,
        endIndex: f.buffer.getLength(),
        startPosition: new Point(0, 0),
        endPosition: f.buffer.getEndPosition(),
      },
    ];
    assert.equal(f.layer.getParseRanges(included), included);
    assert.equal(f.layer.parseBoundaryLimitedReason, "result-limit");
    assert.deepEqual(f.layer.parseCompactionEdits, []);
    assert.equal(f.layer.getParseRanges(null), null);
    assert.equal(f.layer.tree.rootNode.hasError, false);
    assert.equal(f.host.sessions.has(1), true);
  } finally {
    f.close();
  }
});

test("boundary fallback discards tentative fragment compaction after a later budget failure", async () => {
  const f = await fixture(`[${"1,".repeat(100)}2]`);
  try {
    f.query("parseBoundariesQuery", '[(number) "," "[" "]"] @parse.boundary');
    const capture = f.layer.getParseBoundaryCaptures.bind(f.layer);
    const dirty = f.layer.treeIsDirty;
    let passes = 0;
    f.layer.getParseBoundaryCaptures = (tree) => {
      if (++passes === 2) f.mode.queryBudget.maxResults = 1;
      return capture(tree);
    };
    assert.equal(f.layer.getParseRanges(null), null);
    assert.equal(passes, 2);
    assert.equal(f.layer.parseBoundaryLimitedReason, "result-limit");
    assert.deepEqual(f.layer.parseCompactionEdits, []);
    assert.equal(f.layer.treeIsDirty, dirty);
    assert.equal(f.layer.tree.rootNode.hasChanges, false);
  } finally {
    f.close();
  }
});
