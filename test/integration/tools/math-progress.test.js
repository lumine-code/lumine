"use strict";

const assert = require("node:assert/strict");
const { test } = require("node:test");
const { MathWorkerClient } = require("../../../src/tools/math/client");

// Observe requests going to the real worker, including any speculative batch.
function observeRequests(t) {
  const request = t.mock.method(MathWorkerClient.prototype, "request");
  return () =>
    request.mock.calls
      .filter(({ arguments: [type] }) => type === "batch")
      .map(({ arguments: [, batch, options] }) => ({ batch, signal: options.signal }));
}

const formula = (tex, display = false) => ({ tex, display });
const unique = () => Array.from({ length: 256 }, (_, i) => formula("x_{" + i + "}"));
const sourceOf = (runs) => runs.map(({ tex, display }) => ({ tex, display }));
const sent = (requests) => requests.flatMap(({ batch }) => sourceOf(batch));

test("cold portable progress gives independent sanitized runs in order and typesets each key once", async (t) => {
  const requests = observeRequests(t);
  const { renderBatch } = lumine.tools.math;
  const tag = formula("x\\tag{A.3}", true);
  const terms = unique();
  const inline = terms[0];
  const display = formula(inline.tex, true);
  const expressions = [tag, tag, ...terms, display, inline, tag];
  const received = [];
  let active = false;
  const final = await renderBatch(expressions, {
    async onProgress(runs, offset) {
      assert.equal(active, false, "wait for the previous callback");
      active = true;
      assert.equal(offset, received.length);
      assert.ok(runs.length > 0 && offset + runs.length <= expressions.length);
      if (offset === 0) {
        assert.ok(runs.length < expressions.length, "deliver a prefix before the final result");
        assert.ok(requests().length <= 2, "at most one batch may run ahead");
        assert.match(runs[0].svg, /<svg/);
        assert.doesNotMatch(runs[0].svg, /mjx-eqn:|data-mjx-error|<use\b/);
      }
      await Promise.resolve();
      for (const run of runs) {
        received.push({ ...run });
        run.svg = "";
        run.tex = "edited by the consumer";
      }
      runs.length = 0;
      active = false;
    },
  });
  assert.equal(active, false);
  assert.ok(received.length > 0);
  assert.deepEqual(sourceOf(received), expressions.slice(0, received.length));
  assert.deepEqual(sourceOf(final), expressions);
  assert.ok(received.every((run, i) => run.svg && run.svg === final[i].svg));
  assert.ok(requests().length > 1);
  assert.deepEqual(sent(requests()), [tag, ...terms, display]);

  const count = requests().length;
  final[0].svg = "";
  assert.equal(final[1].svg, received[0].svg);
  const warm = await renderBatch(expressions, {
    onProgress(runs) {
      for (const run of runs) run.svg = "";
    },
  });
  assert.equal(warm[0].svg, received[0].svg);
  assert.equal(requests().length, count);
});

test("a definition and its entire suffix cross the worker boundary together during progress", async (t) => {
  const requests = observeRequests(t);
  const { renderBatch } = lumine.tools.math;
  const gamma = formula("\\gamma");
  const prefix = [formula("a"), formula("b"), gamma, ...unique()];
  const first = formula("\\def\\gamma{a}");
  const second = formula("\\def\\gamma{b}");
  const suffix = [first, ...Array(240).fill(gamma), second, gamma];
  const progress = t.mock.fn();
  const runs = await renderBatch(prefix.concat(suffix), { onProgress: progress });
  assert.ok(progress.mock.callCount() > 0);
  assert.deepEqual(sent(requests()), prefix.concat(suffix));
  const tail = requests().at(-1).batch;
  assert.ok(tail.length >= suffix.length);
  assert.deepEqual(sourceOf(tail.slice(-suffix.length)), suffix);

  const glyphs = (run) => run.svg.match(/data-c="[^"]+"/g);
  assert.notDeepEqual(glyphs(runs[0]), glyphs(runs[2]));
  assert.deepEqual(glyphs(runs[prefix.length + 1]), glyphs(runs[0]));
  assert.deepEqual(glyphs(runs.at(-3)), glyphs(runs[0]));
  assert.deepEqual(glyphs(runs.at(-1)), glyphs(runs[1]));
});

test("persistent renderers keep one ordered request even when progress is requested", async (t) => {
  const requests = observeRequests(t);
  const expressions = unique();
  const onProgress = t.mock.fn();
  for (const inlineBreaks of [false, true]) {
    const session = lumine.tools.math.createSession({ inlineBreaks });
    try {
      const result = await session.renderBatch(expressions, { onProgress });
      assert.deepEqual(sourceOf(result), expressions);
    } finally {
      session.dispose();
    }
  }
  assert.equal(onProgress.mock.callCount(), 0);
  assert.deepEqual(
    requests().map(({ batch }) => sourceOf(batch)),
    [expressions, expressions],
  );
});

test("a cached Markdown batch can be cancelled while the host is displaying a prefix", async (t) => {
  const md = lumine.tools.markdown;
  await lumine.tools.math.render("z");
  const requests = observeRequests(t);
  const renderer = md.createMathRenderer();
  const fragment = md.convertToDOM(
    md.render("$z$\n\n".repeat(150), { plugins: [renderer.markdownIt] }),
  );
  const controller = new AbortController();
  const gate = Promise.withResolvers();
  t.after(() => gate.resolve());
  const called = Promise.withResolvers();
  const result = renderer.apply(fragment, {
    signal: controller.signal,
    onPending: () => (next, count) => {
      assert.equal(next.textContent, "$z$");
      called.resolve(count);
      return gate.promise;
    },
  });
  const count = await Promise.race([called.promise, result.then(() => 0)]);
  assert.ok(count > 0 && count < 150);
  controller.abort();
  await assert.rejects(result, { name: "AbortError" });
  assert.equal(requests().length, 0);
  assert.equal(fragment.querySelectorAll(".lumine-math").length, count);
});

test("disposing the renderer stops waiting for a stalled progress callback", async (t) => {
  const renderer = require("../../../src/tools/math").createMath();
  t.after(() => renderer.dispose());
  const gate = Promise.withResolvers();
  t.after(() => gate.resolve());
  const called = Promise.withResolvers();
  const result = renderer.api.renderBatch(unique(), {
    onProgress() {
      called.resolve(true);
      return gate.promise;
    },
  });
  assert.ok(await Promise.race([called.promise, result.then(() => false)]));
  renderer.dispose();
  await assert.rejects(result, /disposed/);
});

for (const reason of ["abort", "callback rejection"]) {
  test(
    "progress " + reason + " retires speculative work without publishing a partial cache",
    async (t) => {
      const requests = observeRequests(t);
      const { renderBatch } = lumine.tools.math;
      const expressions = unique();
      const controller = new AbortController();
      const error = new Error(reason);
      let deliveries = 0;
      const pending = renderBatch(expressions, {
        signal: reason === "abort" ? controller.signal : undefined,
        async onProgress() {
          deliveries++;
          await Promise.resolve();
          if (reason === "abort") controller.abort(error);
          else throw error;
        },
      });
      await assert.rejects(pending, (failure) => failure === error);
      const firstAttempt = requests();
      assert.ok(firstAttempt.length >= 1 && firstAttempt.length <= 2);
      assert.ok(firstAttempt.slice(1).every(({ signal }) => signal?.aborted));

      // A real request behind the retired job acts as a barrier for late replies.
      const final = await renderBatch(expressions);
      assert.deepEqual(sourceOf(final), expressions);
      assert.deepEqual(sent(requests().slice(firstAttempt.length)), expressions);
      assert.equal(deliveries, 1);
    },
  );
}

test("later progress counts earlier cache hits and repeated expressions toward the output budget", async (t) => {
  const { renderBatch } = lumine.tools.math;
  const warm = formula("x^2 + 1");
  const cold = formula("x^2 + 2");
  await renderBatch([warm]);
  const requests = observeRequests(t);
  const terms = unique();
  // Each half fits independently. Together they exceed 8 Mi UTF-16 units,
  // even though the worker sees each distinct cold expression only once.
  const source = [warm, ...terms, ...Array(1849).fill(warm), ...Array(1850).fill(cold)];
  const progress = t.mock.fn();
  await assert.rejects(renderBatch(source, { onProgress: progress }), {
    code: "ERR_MATH_OUTPUT_LIMIT",
  });
  assert.ok(progress.mock.callCount() > 0);
  assert.deepEqual(sent(requests()), [...terms, cold]);
  const attempts = requests().length;
  await renderBatch([warm, terms[0], cold]);
  assert.deepEqual(sent(requests().slice(attempts)), [terms[0], cold]);
});
