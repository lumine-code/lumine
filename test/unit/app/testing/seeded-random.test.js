"use strict";
const { test } = require("node:test");
const assert = require("node:assert/strict");
const random = require("../../../../spec/helpers/seeded-random");

test("a replay seed including zero leaves explicit regression seeds untouched", (t) => {
  const previous = process.env.LUMINE_TEST_SEED;
  t.after(() => {
    if (previous == null) delete process.env.LUMINE_TEST_SEED;
    else process.env.LUMINE_TEST_SEED = previous;
  });
  const sample = random(42)(1e6);
  process.env.LUMINE_TEST_SEED = "0";
  assert.equal(random.seed(), 0);
  assert.equal(random()(1e6), random(0)(1e6));
  process.env.LUMINE_TEST_SEED = "532";
  assert.equal(random()(1e6), random(532)(1e6));
  assert.equal(random(42)(1e6), sample);
  process.env.LUMINE_TEST_SEED = "not-a-number";
  assert.throws(() => random(), /Invalid test seed/);
});
