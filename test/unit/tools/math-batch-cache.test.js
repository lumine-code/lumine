"use strict";

const assert = require("node:assert/strict");
const { test } = require("node:test");
const { BatchCache } = require("../../../src/tools/math/batch-cache");
const { MAX_MARKUP_TOKENS } = require("../../../src/tools/math/limits");

function setup(options, generate = (tex) => "<svg>" + tex + "</svg>") {
  const submitted = [];
  const cache = new BatchCache(options);
  const nothing = () => {};
  const request = async (input) => {
    submitted.push(input.map((expression) => expression.tex));
    return input.map((item) => ({ ...item, kind: "math", svg: generate(item.tex) }));
  };
  const render = (items, { sanitize = nothing, check = nothing } = {}) =>
    cache.render(
      items.map((tex) => ({ tex, display: false })),
      request,
      sanitize,
      check,
    );
  return { cache, render, submitted };
}

test("hits refresh recency and an ordered group is evicted as a unit", async () => {
  const { cache, render, submitted } = setup({ maxExpressions: 3 });
  const group = ["\\def\\gamma{a}", "\\gamma"];
  await render(["a", "b", "c"]);
  await render(["a"]);
  await render(group);
  await render(["a", ...group]);
  await render(["d"]);
  await render(group);
  assert.deepEqual(submitted, [["a", "b", "c"], group, ["d"]]);
  await render(["c", "e"]);
  await render(group);
  assert.deepEqual(submitted.at(-1), group);
  cache.clear();
  assert.equal(cache.entries.size, 0);
  assert.equal(cache.units, 0);
  assert.equal(cache.expressions, 0);
  await render(group);
  assert.equal(submitted.length, 6);
});

test("charge the serialized key, source and filtered SVG without displacing useful entries for an oversize result", async () => {
  const { cache, render, submitted } = setup({ maxUnits: 100 });
  await render(["a", "a"]);
  const weight = cache.units;
  assert.ok(weight > 0);
  await render(["b"], {
    sanitize(runs) {
      runs[0].svg = "x".repeat(101);
    },
  });
  assert.equal(cache.units, weight);
  await render(["a", "b"]);
  assert.deepEqual(submitted, [["a"], ["b"], ["b"]]);
  assert.ok(cache.units <= 100);
});

test("failed, cancelled and incomplete sanitization cannot publish partial hits", async () => {
  const { cache, render, submitted } = setup();
  let stopped = false;
  await assert.rejects(
    render(["a", "b"], {
      sanitize(runs) {
        runs[0].svg = "changed";
        stopped = true;
      },
      check() {
        if (stopped) throw new Error("cancelled");
      },
    }),
    /cancelled/,
  );
  await assert.rejects(
    render(["a"], {
      sanitize() {
        throw new Error("filter");
      },
    }),
    /filter/,
  );
  await assert.rejects(
    cache.render(
      [{ tex: "a", display: false }],
      async () => [],
      () => {},
      () => {},
    ),
    /Incomplete/,
  );
  assert.equal(cache.entries.size, 0);
  await render(["a", "b"]);
  assert.deepEqual(submitted, [["a", "b"], ["a"], ["a", "b"]]);
});

test("overlapping renders publish a common key once and charge each emitted occurrence", async () => {
  const { cache, render } = setup();
  const gate = Promise.withResolvers();
  const first = render(["x"], { sanitize: () => gate.promise });
  await render(["x"]);
  const units = cache.units;
  gate.resolve();
  await first;
  assert.equal(cache.units, units);
  assert.equal(cache.expressions, 1);
  const large = setup({}, () => "<".repeat(Math.ceil(MAX_MARKUP_TOKENS / 2) + 1));
  let filters = 0;
  await large.render(["x"], {
    sanitize(runs) {
      filters++;
      runs[0].svg = "<svg/>";
    },
  });
  await assert.rejects(large.render(["x", "x"]), { code: "ERR_MATH_OUTPUT_LIMIT" });
  await assert.rejects(
    large.render(["x", "y"], {
      sanitize() {
        filters++;
      },
    }),
    { code: "ERR_MATH_OUTPUT_LIMIT" },
  );
  assert.equal(filters, 1);
  assert.equal(large.cache.entries.size, 1);
});
