const { test } = require("node:test");
const assert = require("node:assert/strict");
const BoundedJsonLines = require("../../src/base/bounded-json-lines");

test("JSON message budgets apply before joining split chunks", () => {
  const messages = [];
  const parser = new BoundedJsonLines((message) => messages.push(message), 20);
  parser.write('{"text":"');
  parser.write("123456789");
  assert.throws(() => parser.write('123456789"}\n'), { code: "ERR_PROJECT_SEARCH_RESULT_LIMIT" });
  assert.deepEqual(messages, []);
  assert.equal(parser.units, 0);
});

test("many bounded messages in one chunk and split Unicode remain exact", () => {
  const messages = [];
  const parser = new BoundedJsonLines((message) => messages.push(message), 20);
  parser.write('{"x":"😀"}\n'.repeat(40) + '{"x":');
  parser.write('"café"}\n');
  assert.equal(messages.length, 41);
  assert.equal(messages[40].x, "café");
});

test("a message filling the budget can split inside a surrogate pair", () => {
  const messages = [];
  const value = { text: "A😀B" };
  const line = JSON.stringify(value);
  const parser = new BoundedJsonLines((message) => messages.push(message), line.length);
  const split = line.indexOf("😀") + 1;
  parser.write(line.slice(0, split));
  assert.doesNotThrow(() => parser.write(line.slice(split)));
  assert.deepEqual(messages, []);
  parser.write("\n");
  assert.deepEqual(messages, [value]);
});

test("a blank line at a chunk boundary does not hide the next message", () => {
  const messages = [];
  const parser = new BoundedJsonLines((message) => messages.push(message), 16);
  parser.write('{"id":1}\n');
  parser.write('\n{"id":2}\n');
  assert.deepEqual(messages, [{ id: 1 }, { id: 2 }]);
});
