const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const { isDeepStrictEqual } = require("node:util");
const CSON = require("@lumine-code/season");
const TextBuffer = require("../../src/text-buffer");
const TreeSitterGrammar = require("../../src/tree-sitter-grammar");
const TreeSitterLanguageMode = require("../../src/tree-sitter-language-mode");

describe("Tree-sitter optional query loading", () => {
  let grammar, buffers, modes, extraGrammars, registrations, paintJobs;
  function deferred() {
    let resolve, reject;
    const promise = new Promise((yes, no) => {
      resolve = yes;
      reject = no;
    });
    return { promise, resolve, reject };
  }
  async function waitFor(condition) {
    for (let i = 0; i < 100; i++) {
      if (condition()) return;
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
    throw new Error("Timed out waiting for optional query loading");
  }
  async function mode(text = "function alpha() {}\nfunction beta() {}") {
    const buffer = new TextBuffer({ text });
    buffers.push(buffer);
    const result = new TreeSitterLanguageMode({
      buffer,
      grammar,
      config: lumine.config,
      grammars: lumine.grammars,
    });
    modes.push(result);
    buffer.setLanguageMode(result);
    await result.ready;
    return result;
  }
  beforeEach(async (t) => {
    buffers = [];
    modes = [];
    extraGrammars = [];
    registrations = [];
    paintJobs = [];
    t.mock.method(TreeSitterLanguageMode.prototype, "scheduleAfterHighlightPaint", (callback) => {
      const job = { callback, cancelled: false };
      paintJobs.push(job);
      return () => {
        job.cancelled = true;
      };
    });
    const file = require.resolve("language-javascript/grammars/javascript.json");
    const config = CSON.readFileSync(file);
    // Keep this fixture focused on staged query loading as the shipped grammar adds injections.
    grammar = new TreeSitterGrammar(lumine.grammars, file, {
      ...config,
      treeSitter: { ...config.treeSitter, injectionsQuery: [] },
    });
    await grammar.getLanguage();
  });
  afterEach(() => {
    for (const buffer of buffers) buffer.destroy();
    for (const registration of registrations) registration.dispose();
    for (const extra of extraGrammars) extra.deactivate();
    grammar.deactivate();
  });

  it("parses and highlights before compiling cold folding and indentation queries", async (t) => {
    const get = t.mock.method(grammar, "getQuery");
    const languageMode = await mode();
    assert.deepEqual(
      get.mock.calls
        .map((call) => call.arguments)
        .map(([type]) => type)
        .sort(),
      ["highlightsQuery"],
    );
    assert.ok(languageMode.tree);
    assert.ok(languageMode.rootLanguageLayer.queries.highlightsQuery);
    assert.equal(languageMode.rootLanguageLayer.queries.foldsQuery, undefined);
    assert.equal(languageMode.rootLanguageLayer.queries.indentsQuery, undefined);
    assert.equal(paintJobs.length, 1);
    // Reading the gutter and pre-filling caches must not undo the staging.
    assert.equal(languageMode.isFoldableAtRowForRendering(0), false);
    languageMode.prefillFoldCache(languageMode.buffer.getRange());
    await languageMode.atGrammarSettlement();
    assert.equal(get.mock.callCount(), 1);
    assert.equal(languageMode.hasQuery("tagsQuery"), true);
    assert.equal(languageMode.hasQuery("localsQuery"), true);
    assert.equal(grammar.queryCache.has("tagsQuery"), false);
    assert.equal(grammar.queryCache.has("localsQuery"), false);
  });

  it("compiles deferred queries separately and refreshes the gutter after folds arrive", async (t) => {
    const languageMode = await mode("function alpha() {\n  return 1;\n}");
    const layer = languageMode.rootLanguageLayer;
    assert.equal(languageMode.isFoldableAtRowForRendering(0), false);
    const update = t.mock.method(languageMode, "emitRangeUpdate");
    paintJobs[0].callback();
    await waitFor(() => layer.queries.foldsQuery && paintJobs.length === 2);
    assert.equal(layer.queries.indentsQuery, undefined);
    assert.notEqual(update.mock.callCount(), 0);
    assert.equal(languageMode.isFoldableAtRow(0), true);
    paintJobs[1].callback();
    await waitFor(() => layer.queries.indentsQuery);
  });

  it("keeps semantic snapshot tokens through lazy folding paint invalidation", async (t) => {
    const languageMode = await mode("function alpha() {\n  return 1;\n}");
    const buffer = languageMode.buffer;
    const tree = languageMode.tree;
    const revision = buffer.getTextRevision();
    const token = buffer.getSyntaxSnapshotToken();
    const generation = languageMode.presentation.generation;
    assert.notEqual(token, null);
    assert.equal(languageMode.rootLanguageLayer.queries.foldsQuery, undefined);

    await languageMode.rootLanguageLayer.ensureQuery("foldsQuery");

    assert.ok(languageMode.presentation.generation > generation);
    assert.equal(languageMode.tree, tree);
    assert.equal(buffer.getTextRevision(), revision);
    assert.equal(buffer.getSyntaxSnapshotToken(), token);
    const layers = t.mock.method(languageMode, "getAllLanguageLayers");
    for (let index = 0; index < 100; index++) assert.equal(buffer.getSyntaxSnapshotToken(), token);
    assert.equal(layers.mock.callCount(), 0);
  });

  for (const queryType of ["foldsQuery", "tagsQuery"]) {
    it(`invalidates semantic snapshot tokens when ${queryType} definitions change`, async () => {
      const languageMode = await mode();
      const buffer = languageMode.buffer;
      const tree = languageMode.tree;
      const revision = buffer.getTextRevision();
      const token = buffer.getSyntaxSnapshotToken();

      await grammar.setQueryForTest(queryType, "(identifier) @name");
      await languageMode.atGrammarSettlement();

      assert.equal(buffer.getTextRevision(), revision);
      assert.equal(languageMode.tree, tree);
      assert.notEqual(buffer.getSyntaxSnapshotToken(), token);
    });
  }

  it("answers the first explicit fold and indent requests before idle work runs", async (t) => {
    // Ordinary JavaScript braces use editor regex indentation settings; give
    // this standalone mode a query whose result proves the cold demand works.
    grammar.indentsQuery = '"{" @indent\n"}" @dedent';
    const languageMode = await mode("function alpha() {\n  return 1;\n}");
    const compile = t.mock.method(grammar, "_createQuery");
    assert.equal(languageMode.isFoldableAtRowForRendering(0), false);
    assert.equal(languageMode.isFoldableAtRow(0), true);
    const range = languageMode.getFoldRangeForRow(0);
    assert.equal(range.start.row, 0);
    assert.equal(range.end.row, 2);
    assert.equal(languageMode.suggestedIndentForBufferRow(1, 2), 1);
    assert.equal(compile.mock.callCount(), 2);
    // A pending background callback sees the demanded handles and skips them.
    paintJobs[0].callback();
    await languageMode.atGrammarSettlement();
    assert.equal(compile.mock.callCount(), 2);
  });

  it("attaches warm ancillary query handles immediately without a paint callback", async (t) => {
    const folds = await grammar.getQuery("foldsQuery");
    const indents = await grammar.getQuery("indentsQuery");
    const compile = t.mock.method(grammar, "_createQuery");
    const languageMode = await mode();
    assert.equal(languageMode.rootLanguageLayer.queries.foldsQuery, folds);
    assert.equal(languageMode.rootLanguageLayer.queries.indentsQuery, indents);
    assert.deepEqual(paintJobs, []);
    assert.equal(compile.mock.callCount(), 1); // highlights remains cold.
  });

  it("cancels queued ancillary work when the buffer is destroyed", async (t) => {
    const languageMode = await mode();
    const compile = t.mock.method(grammar, "_createQuery");
    languageMode.buffer.destroy();
    assert.equal(paintJobs[0].cancelled, true);
    paintJobs[0].callback();
    await Promise.resolve();
    assert.equal(compile.mock.callCount(), 0);
  });

  it("waits for a rendering frame before scheduling cancellable idle compilation", async (t) => {
    TreeSitterLanguageMode.prototype.scheduleAfterHighlightPaint.mock.restore();
    const frames = [],
      idle = [];
    const frame = t.mock.method(window, "requestAnimationFrame", (callback) => {
      frames.push(callback);
      return frames.length;
    });
    const cancelFrame = t.mock.method(window, "cancelAnimationFrame", () => {});
    t.mock.method(window, "requestIdleCallback", (callback) => {
      idle.push(callback);
      return idle.length;
    });
    const languageMode = await mode();
    const compile = t.mock.method(grammar, "_createQuery");
    assert.equal(frame.mock.callCount(), 1);
    assert.deepEqual(idle, []);
    await languageMode.atGrammarSettlement();
    assert.equal(compile.mock.callCount(), 0);
    frames[0]();
    assert.equal(idle.length, 1);
    assert.equal(compile.mock.callCount(), 0);
    idle[0]();
    await waitFor(() => languageMode.rootLanguageLayer.queries.foldsQuery && frames.length === 2);
    assert.equal(compile.mock.callCount(), 1);
    languageMode.buffer.destroy();
    assert.ok(cancelFrame.mock.calls.some((call) => isDeepStrictEqual(call.arguments, [2])));
  });

  it("cancels idle work after the frame when its layer is destroyed", async (t) => {
    TreeSitterLanguageMode.prototype.scheduleAfterHighlightPaint.mock.restore();
    let afterFrame;
    t.mock.method(window, "requestAnimationFrame", (callback) => {
      afterFrame = callback;
      return 17;
    });
    t.mock.method(window, "requestIdleCallback", () => 23);
    const cancelIdle = t.mock.method(window, "cancelIdleCallback", () => {});
    const languageMode = await mode();
    afterFrame();
    languageMode.buffer.destroy();
    assert.ok(cancelIdle.mock.calls.some((call) => isDeepStrictEqual(call.arguments, [23])));
  });

  it("includes an already-started ancillary load in grammar settlement", async (t) => {
    const languageMode = await mode();
    const layer = languageMode.rootLanguageLayer;
    const query = await grammar.createQuery("(statement_block) @fold");
    const pending = deferred();
    const getQuery = grammar.getQuery.bind(grammar);
    t.mock.method(grammar, "getQuery", (type) =>
      type === "foldsQuery" ? pending.promise : getQuery(type),
    );
    paintJobs[0].callback();
    await waitFor(() => layer.queryLoadPromises.size === 1);
    let settled = false;
    const settlement = languageMode.atGrammarSettlement().then(() => {
      settled = true;
    });
    await Promise.resolve();
    assert.equal(settled, false);
    pending.resolve(query);
    await settlement;
    assert.equal(layer.queries.foldsQuery, query);
    assert.equal(settled, true);
    // A synthetic query is retained by the layer rather than the grammar cache.
    // The afterEach buffer cleanup releases its only handle.
  });

  it("reports a broken ancillary query once and recovers after a source fix", async (t) => {
    const languageMode = await mode();
    grammar.foldsQuery = "(no_such_node) @fold";
    const report = t.mock.method(grammar, "reportQueryError", () => {});
    assert.equal(languageMode.getFoldRangeForRow(0), null);
    assert.equal(languageMode.getFoldRangeForRow(0), null);
    assert.equal(report.mock.callCount(), 1);
    await grammar.setQueryForTest("foldsQuery", "(statement_block) @fold");
    await languageMode.atGrammarSettlement();
    assert.ok(languageMode.rootLanguageLayer.queries.foldsQuery);
    assert.equal(report.mock.callCount(), 1);
  });

  it("does not retain a late ancillary handle after destruction", async (t) => {
    const languageMode = await mode();
    const layer = languageMode.rootLanguageLayer;
    const pending = deferred();
    const query = await grammar.createQuery("(statement_block) @fold");
    grammar.cacheQuery("foldsQuery", query);
    t.mock.method(grammar, "getQuery", () => pending.promise);
    paintJobs[0].callback();
    const load = layer.queryLoadPromises.get("foldsQuery");
    languageMode.buffer.destroy();
    pending.resolve(query);
    await load;
    assert.deepEqual(layer.queries, {});
    assert.ok([...grammar.queryCache.values()].includes(query));
  });

  it("stops deferred compilation when the grammar generation is discarded", async (t) => {
    const languageMode = await mode();
    const compile = t.mock.method(grammar, "_createQuery");
    grammar.deactivate();
    paintJobs[0].callback();
    await languageMode.atGrammarSettlement();
    assert.equal(compile.mock.callCount(), 0);
    assert.equal(paintJobs.length, 1);
  });

  it("does not warm a reactivated grammar from its old standalone layer", async (t) => {
    const languageMode = await mode();
    const language = grammar.getLanguageSync();
    const compile = t.mock.method(grammar, "_createQuery");
    grammar.deactivate();
    grammar.activate();
    await grammar.getLanguage();
    assert.equal(grammar.getLanguageSync(), language);
    paintJobs[0].callback();
    await Promise.resolve();
    assert.equal(compile.mock.callCount(), 0);
    assert.equal(languageMode.rootLanguageLayer.queries.foldsQuery, undefined);
    assert.equal(paintJobs.length, 1);
  });

  it("shares a true compiled Query across concurrent requests and layers", async (t) => {
    const first = await mode();
    const second = await mode();
    const compile = t.mock.method(grammar, "_createQuery");
    const groups = await Promise.all([
      first.getQueryCaptureGroups("tagsQuery"),
      first.getQueryCaptureGroups("tagsQuery"),
      second.getQueryCaptureGroups("tagsQuery"),
    ]);
    assert.equal(
      groups.every((group) => group.length === 1),
      true,
    );
    assert.equal(compile.mock.callCount(), 1);
    const query = grammar.queryCache.get("tagsQuery");
    assert.equal(first.rootLanguageLayer.queries.tagsQuery, query);
    assert.equal(second.rootLanguageLayer.queries.tagsQuery, query);
    assert.equal(await grammar.getQuery("tagsQuery"), query);
    assert.equal(grammar.queryCache.get("tagsQuery"), query);
    first.destroy();
    second.destroy();
    assert.ok([...grammar.queryCache.values()].includes(query));
  });

  it("does not eagerly compile a cold optional query after its source changes", async (t) => {
    const languageMode = await mode();
    const compile = t.mock.method(grammar, "_createQuery");
    grammar.tagsQuery = "(identifier) @changed";
    grammar.emitter.emit("did-change-query", { queryType: "tagsQuery" });
    await languageMode.atGrammarSettlement();
    assert.equal(compile.mock.callCount(), 0);
    assert.equal(languageMode.rootLanguageLayer.queries.tagsQuery, undefined);
    const groups = await languageMode.getQueryCaptureGroups("tagsQuery");
    assert.equal(compile.mock.callCount(), 1);
    assert.deepEqual(
      groups[0].captures.map((capture) => capture.name),
      ["changed", "changed"],
    );
  });

  it("keeps settlement pending while a requested optional load is in flight", async (t) => {
    const languageMode = await mode();
    const pending = deferred();
    const query = await grammar.createQuery("(identifier) @name");
    grammar.cacheQuery("tagsQuery", query);
    t.mock.method(grammar, "getQuery", () => pending.promise);
    const request = languageMode.getQueryCaptureGroups("tagsQuery");
    await waitFor(() => languageMode.rootLanguageLayer.queryLoadPromises.size === 1);
    let settled = false;
    const settlement = languageMode.atGrammarSettlement().then(() => {
      settled = true;
    });
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.equal(settled, false);
    pending.resolve(query);
    await Promise.all([request, settlement]);
    assert.equal(settled, true);
  });

  it("drops late optional results after destruction without retaining their handles", async (t) => {
    const languageMode = await mode();
    const pending = deferred();
    const query = await grammar.createQuery("(identifier) @name");
    grammar.cacheQuery("tagsQuery", query);
    t.mock.method(grammar, "getQuery", () => pending.promise);
    const request = languageMode.getQueryCaptureGroups("tagsQuery");
    await waitFor(() => languageMode.rootLanguageLayer.queryLoadPromises.size === 1);
    const layer = languageMode.rootLanguageLayer;
    languageMode.destroy();
    pending.resolve(query);
    assert.deepEqual(await request, []);
    assert.deepEqual(layer.queries, {});
    assert.ok([...grammar.queryCache.values()].includes(query));
  });

  it("reports a broken optional query once on demand and retries after a source fix", async (t) => {
    const languageMode = await mode();
    grammar.tagsQuery = "(no_such_node) @name";
    const report = t.mock.method(grammar, "reportQueryError", () => {});
    const compile = t.mock.method(grammar, "_createQuery");
    assert.deepEqual(await languageMode.getQueryCaptureGroups("tagsQuery"), []);
    assert.deepEqual(await languageMode.getQueryCaptureGroups("tagsQuery"), []);
    assert.equal(report.mock.callCount(), 1);
    assert.ok(report.mock.calls.at(-1).arguments[0] instanceof Error);
    assert.equal(typeof report.mock.calls.at(-1).arguments[0].index, "number");
    assert.equal(report.mock.calls.at(-1).arguments[1], "tagsQuery");
    assert.equal(compile.mock.callCount(), 1);
    grammar.tagsQuery = "(identifier) @name";
    grammar.emitter.emit("did-change-query", { queryType: "tagsQuery" });
    await languageMode.atGrammarSettlement();
    const groups = await languageMode.getQueryCaptureGroups("tagsQuery");
    assert.equal(groups[0].captures.length, 2);
  });

  it("ignores aborts from a discarded generation without phantom notifications", async (t) => {
    const languageMode = await mode();
    const pending = deferred();
    const report = t.mock.method(grammar, "reportQueryError", () => {});
    t.mock.method(grammar, "getQuery", () => pending.promise);
    const request = languageMode.getQueryCaptureGroups("tagsQuery");
    await waitFor(() => languageMode.rootLanguageLayer.queryLoadPromises.size === 1);
    grammar.deactivate();
    const error = new Error("obsolete query generation");
    error.name = "AbortError";
    pending.reject(error);
    assert.deepEqual(await request, []);
    assert.equal(report.mock.callCount(), 0);
  });

  it("retries the latest source when a query changes during its first requested load", async (t) => {
    const languageMode = await mode();
    const pending = deferred();
    const original = grammar.getQuery.bind(grammar);
    let requests = 0;
    t.mock.method(grammar, "getQuery", (type) => {
      if (type === "tagsQuery" && ++requests === 1) return pending.promise;
      return original(type);
    });
    const stale = await grammar.createQuery("(identifier) @stale");
    const request = languageMode.getQueryCaptureGroups("tagsQuery");
    await waitFor(() => requests === 1);
    grammar.tagsQuery = "(identifier) @latest";
    grammar.emitter.emit("did-change-query", { queryType: "tagsQuery" });
    pending.resolve(stale);
    const groups = await request;
    assert.deepEqual(
      groups[0].captures.map((capture) => capture.name),
      ["latest", "latest"],
    );
    assert.equal(
      languageMode.rootLanguageLayer.queries.tagsQuery,
      grammar.queryCache.get("tagsQuery"),
    );
    assert.deepEqual(
      stale.captures(languageMode.tree.rootNode).map((capture) => capture.name),
      ["stale", "stale"],
    );
  });

  it("loads an optional query declared only by a nested language layer", async () => {
    delete grammar.tagsQuery;
    delete grammar.queryPaths.tagsQuery;
    const file = require.resolve("language-html/grammars/html.json");
    const nested = new TreeSitterGrammar(lumine.grammars, file, {
      ...CSON.readFileSync(file),
      injectionNames: ["optional-query-html"],
    });
    extraGrammars.push(nested);
    await nested.getLanguage();
    nested.tagsQuery = "(text) @name";
    registrations.push(lumine.grammars.addGrammar(nested));
    grammar.addInjectionPoint({
      type: "template_string",
      language: () => "optional-query-html",
      content: (node) => node.children.filter((child) => child.type === "string_fragment"),
    });
    const languageMode = await mode("const value = html `<b>alpha</b>`;");
    assert.equal(languageMode.hasQuery("tagsQuery"), true);
    assert.equal(nested.queryCache.has("tagsQuery"), false);
    const groups = await languageMode.getQueryCaptureGroups("tagsQuery");
    assert.equal(groups.length, 1);
    assert.equal(groups[0].grammar, nested);
    assert.equal(groups[0].captures[0].node.text, "alpha");
    const nestedLayer = languageMode
      .getAllInjectionLayers()
      .find((layer) => layer.grammar === nested);
    assert.equal(nestedLayer.queries.tagsQuery, await nested.getQuery("tagsQuery"));
  });

  it("returns no captures for a request aborted while its optional query was loading", async (t) => {
    const languageMode = await mode();
    const pending = deferred();
    const query = await grammar.createQuery("(identifier) @name");
    grammar.cacheQuery("tagsQuery", query);
    t.mock.method(grammar, "getQuery", () => pending.promise);
    const controller = new AbortController();
    const request = languageMode.getQueryCaptureGroups("tagsQuery", { signal: controller.signal });
    await waitFor(() => languageMode.rootLanguageLayer.queryLoadPromises.size === 1);
    controller.abort();
    pending.resolve(query);
    assert.deepEqual(await request, []);
    assert.equal(languageMode.rootLanguageLayer.queries.tagsQuery, query);
  });
});
