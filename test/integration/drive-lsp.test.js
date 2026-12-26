const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");
const {
  assertExpectation,
  assertResult,
  normalizeManifest,
  rendererExpression,
  valuesAtPath,
} = require("../../script/drive-lsp");

describe("drive LSP conformance support", () => {
  const manifestPath = path.join(__dirname, "../../spec", "fixtures", "lsp", "matrix.json");

  it("validates and resolves a conformance manifest", () => {
    const manifest = normalizeManifest(
      {
        adapter: "ide-example",
        project: "project",
        file: "project/example.txt",
        checks: [{ name: "hover", method: "textDocument/hover" }],
      },
      manifestPath,
    );
    assert.equal(manifest.timeout, 30000);
    assert.equal(manifest.project, path.join(path.dirname(manifestPath), "project"));
    assert.equal(manifest.file, path.join(path.dirname(manifestPath), "project", "example.txt"));
  });

  it("rejects incomplete and duplicate checks", () => {
    assert.throws(() => normalizeManifest({ adapter: "ide-example", checks: [] }, manifestPath));
    assert.throws(
      () =>
        normalizeManifest(
          {
            adapter: "ide-example",
            timeout: -1,
            checks: [{ name: "hover", method: "textDocument/hover" }],
          },
          manifestPath,
        ),
      /timeout must be a non-negative number/,
    );
    assert.throws(
      () =>
        normalizeManifest(
          {
            adapter: "ide-example",
            checks: [
              { name: "same", kind: "restart" },
              { name: "same", method: "textDocument/hover" },
            ],
          },
          manifestPath,
        ),
      /duplicate check name/,
    );
  });

  it("allows explicit retries only for safe read requests with expectations", () => {
    const valid = normalizeManifest(
      {
        adapter: "ide-example",
        checks: [
          {
            name: "completion",
            method: "textDocument/completion",
            retry: { timeout: 2000, interval: 25 },
            expect: { path: "items.*.label", includes: "ready" },
          },
        ],
      },
      manifestPath,
    );
    assert.deepEqual(valid.checks[0].retry, { timeout: 2000, interval: 25 });

    for (const check of [
      { name: "mutation", method: "workspace/executeCommand", retry: true, expect: {} },
      { name: "no expectation", method: "textDocument/hover", retry: true },
      { name: "bad timeout", method: "textDocument/hover", retry: { timeout: -1 }, expect: {} },
    ]) {
      assert.throws(() =>
        normalizeManifest({ adapter: "ide-example", checks: [check] }, manifestPath),
      );
    }
  });

  it("reads ordinary and wildcard result paths", () => {
    const value = { items: [{ label: "one" }, { label: "two" }] };
    assert.equal(valuesAtPath(value, "items.0.label"), "one");
    assert.deepEqual(valuesAtPath(value, "items.*.label"), ["one", "two"]);
  });

  it("asserts result types, sizes, inclusion and patterns", () => {
    const value = { items: [{ label: "FROM" }, { label: "WHERE" }] };
    assert.doesNotThrow(() =>
      assertExpectation("completion", value, {
        path: "items.*.label",
        type: "array",
        minLength: 2,
        includes: "FROM",
        matches: "WHERE",
      }),
    );
    assert.throws(
      () => assertExpectation("completion", value, { path: "items.*.label", includes: "SELECT" }),
      /does not include/,
    );
  });

  it("builds a self-contained asynchronous renderer expression", () => {
    const manifest = {
      adapter: "ide-example",
      timeout: 1000,
      config: { "ide-example.features.hover": true },
      checks: [
        {
          name: "resolve",
          method: "completionItem/resolve",
          retry: true,
          expect: { path: "label", equals: "RUN" },
          paramsFrom: {
            $: {
              check: "completion",
              path: "$",
              find: { path: "label", equals: "RUN" },
              select: "command",
            },
          },
        },
      ],
    };
    const expression = rendererExpression(manifest);
    assert.ok(expression.includes("async function runInRenderer"));
    assert.ok(expression.includes('"adapter":"ide-example"'));
    assert.ok(expression.includes('"ide-example.features.hover":true'));
    assert.ok(expression.includes('"find":{"path":"label","equals":"RUN"}'));
    assert.ok(expression.includes('"select":"command"'));
    assert.ok(expression.includes("expectationMatches"));
    assert.ok(expression.includes('"retry":true'));
    assert.ok(expression.includes("new AbortController()"));
    assert.ok(expression.includes("request({ signal: controller.signal })"));
    assert.ok(expression.includes("Math.min(interval, wait)"));
  });

  it("reads diagnostics through the manager's canonical URI lookup", () => {
    const expression = rendererExpression({
      adapter: "ide-example",
      timeout: 1000,
      checks: [{ name: "diagnostics", kind: "diagnostics", minLength: 1 }],
    });
    assert.ok(expression.includes("manager.diagnosticsFor(session, uri)"));
    assert.ok(!expression.includes("candidate.uri === uri"));
  });

  it("matches every named renderer result against the manifest", () => {
    const manifest = {
      adapter: "ide-example",
      checks: [
        {
          name: "symbols",
          method: "textDocument/documentSymbol",
          expect: { type: "array", minLength: 1 },
        },
        {
          name: "restart",
          kind: "restart",
          expect: { path: "current", equals: "running" },
        },
      ],
    };
    assert.deepEqual(
      assertResult(manifest, {
        adapter: "ide-example",
        state: "running",
        results: [
          { name: "symbols", value: [{ name: "Example" }] },
          { name: "restart", value: { previous: "stopped", current: "running" } },
        ],
      }),
      ["symbols", "restart"],
    );
  });
});
