const { test } = require("node:test");
const assert = require("node:assert/strict");
const BoundedJsonLines = require("../../../src/base/bounded-json-lines");

test("JSON message budgets apply before joining split chunks", () => {
  const parser = new BoundedJsonLines(20);
  assert.deepEqual(parser.read('{"text":"'), []);
  assert.deepEqual(parser.read("123456789"), []);
  assert.throws(() => parser.read('123456789"}\n'), { code: "ERR_PROJECT_SEARCH_RESULT_LIMIT" });
  assert.equal(parser.units, 0);
});

test("each completed message gets a fresh budget within a chunk", () => {
  const parser = new BoundedJsonLines(20);
  const items = parser.read('{"x":"😀"}\n'.repeat(40) + '{"x":');
  assert.equal(items.length, 40);
  assert.ok(items.every((item) => item.x === "😀"));
  assert.deepEqual(parser.read('"café"}\n'), [{ x: "café" }]);
});

test("a message filling the budget can split inside a surrogate pair", () => {
  const value = { text: "A😀B" };
  const line = JSON.stringify(value);
  const parser = new BoundedJsonLines(line.length);
  const split = line.indexOf("😀") + 1;
  assert.deepEqual(parser.read(line.slice(0, split)), []);
  let pending;
  assert.doesNotThrow(() => {
    pending = parser.read(line.slice(split));
  }, "an exact fit must be accepted before the terminating newline");
  assert.deepEqual(pending, []);
  assert.deepEqual(parser.read("\n"), [value]);
});

test("a blank line at a chunk boundary does not hide the next message", () => {
  const parser = new BoundedJsonLines(16);
  assert.deepEqual(parser.read('{"id":1}\n'), [{ id: 1 }]);
  assert.deepEqual(parser.read('\n{"id":2}\n'), [{ id: 2 }]);
});
