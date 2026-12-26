const { it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("@lumine-code/fs-plus");
const os = require("node:os");
const path = require("node:path");
const GrammarSelection = require("../../../src/syntax/grammar-selection");

function selector(grammars, options = {}) {
  return new GrammarSelection({
    getGrammars: () => grammars,
    getRevision: () => 1,
    getCustomFileTypes: () => ({}),
    ...options,
  });
}

function fixture(t, contents) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "grammar-selection-"));
  const file = path.join(directory, "test.input");
  fs.writeFileSync(file, contents);
  t.after(() => {
    fs.unlinkSync(file);
    fs.rmdirSync(directory);
  });
  return file;
}

const body = "row\n".repeat(128 * 1024);

it("compares whole path components including empty dotfile components and custom suffixes", () => {
  const grammar = { scopeName: "test", fileTypes: ["js", "d.ts", ".git/config"] };
  const selection = selector([grammar]);
  for (const [file, score] of [
    ["JS", 2],
    ["notjs", 0],
    ["foo.d.TS", 4],
    ["foo.d/ts", 4],
    ["ts", 0],
    ["foo/.Git/config", 11],
    ["foo.git/config", 0],
    [null, -1],
  ])
    assert.equal(selection.getGrammarPathScore(grammar, file), score);
  assert.equal(selection.getGrammarPathScore(grammar, "foo.d.ts", { test: ["ts", "d.ts"] }), 5);
});

it("uses a bounded read for complete multiline prefixes and unrelated content checks", async (t) => {
  const file = fixture(t, "π\r\n日本語\n" + body);
  const match = { scopeName: "prefix", fileTypes: [], firstLineRegex: /^π\r\n日本語$/gu };
  const other = {
    scopeName: "other",
    fileTypes: ["other"],
    firstLineRegex: /^other/,
    contentRegex: /row/,
  };
  const selection = selector([other, match]);
  const syncRead = t.mock.method(fs, "readFileSync");
  const read = t.mock.method(fs.promises, "readFile");
  const score = selection.scoreGrammarWithContents.bind(selection);
  const lengths = [];
  t.mock.method(selection, "scoreGrammarWithContents", (...args) => {
    lengths.push(args[2].length);
    return score(...args);
  });
  const result = selection.selectGrammarWithScore(file);
  assert.equal(result.grammar, match);
  assert.equal(selection.getGrammarScore(match, file), result.score);
  assert.equal(await selection.selectGrammarAsync(file), match);
  assert.equal(match.firstLineRegex.lastIndex, 0);
  assert.ok(lengths.length && lengths.every((length) => length > 0 && length < body.length));
  assert.equal(syncRead.mock.callCount(), 0);
  assert.equal(read.mock.callCount(), 0);
});

it("finishes an unbounded line instead of treating the end of the probe as EOF", async (t) => {
  const text = "a".repeat(512 * 1024) + "🍏\n";
  const file = fixture(t, text);
  const truncated = { scopeName: "truncated", fileTypes: [], firstLineRegex: /^a+$/ };
  const correct = { scopeName: "complete", fileTypes: [], firstLineRegex: /^a+🍏$/u };
  const selection = selector([truncated, correct]);
  assert.equal(selection.selectGrammarWithScore(file).grammar, correct);
  assert.equal(await selection.selectGrammarAsync(file), correct);
});

for (const byPrefix of [false, true]) {
  it(
    "uses the entire UTF-8 document for a content match qualified by " +
      (byPrefix ? "prefix" : "path"),
    async (t) => {
      const text = "START\n" + body + "END";
      const file = fixture(t, text);
      const plain = {
        scopeName: "plain",
        fileTypes: byPrefix ? [] : ["input"],
        firstLineRegex: byPrefix ? /^START$/ : null,
      };
      const specific = { ...plain, scopeName: "specific", contentRegex: /^START[\s\S]+END$/g };
      const selection = selector([plain, specific]);
      const expected = selection.selectGrammarWithScore(file, text);
      assert.equal(expected.grammar, specific);
      assert.deepEqual(selection.selectGrammarWithScore(file), expected);
      assert.equal(selection.getGrammarScore(specific, file), expected.score);
      assert.equal(await selection.selectGrammarAsync(file), specific);
      assert.equal(specific.contentRegex.lastIndex, 0);
    },
  );
}

it("rechecks a partial read if a new grammar generation needs the entire file", async (t) => {
  const file = fixture(t, body + "TRAILER");
  const original = { scopeName: "first", fileTypes: ["input"] };
  const replacement = { scopeName: "next", fileTypes: ["input"], contentRegex: /TRAILER$/ };
  const list = [original];
  const selection = selector(list, { getRevision: () => list.length });
  const score = selection.scoreGrammarWithContents.bind(selection);
  t.mock.method(selection, "scoreGrammarWithContents", (...args) => {
    if (args[0] === original && list.length === 1) list.push(replacement);
    return score(...args);
  });
  assert.equal(await selection.selectGrammarAsync(file), replacement);
});

it("requests full text if a new custom file association becomes eligible during a yield", async (t) => {
  const file = fixture(t, body + "TRAILER");
  const ordinary = { scopeName: "first", fileTypes: ["input"] };
  const eligible = { scopeName: "eligible", fileTypes: [], contentRegex: /TRAILER$/ };
  let types = {};
  const selection = selector([ordinary, eligible], { getCustomFileTypes: () => types });
  const score = selection.scoreGrammarWithContents.bind(selection);
  let clock = 0;
  t.mock.method(performance, "now", () => clock);
  t.mock.method(selection, "scoreGrammarWithContents", (...args) => {
    if (args[0] === ordinary && !types.eligible) {
      setImmediate(() => {
        types = { eligible: ["input"] };
      });
      clock += 10;
    }
    return score(...args);
  });
  assert.equal(await selection.selectGrammarAsync(file), eligible);
});

it("closes a cancelled probe before returning without scoring stale data", async (t) => {
  const file = fixture(t, body);
  const selection = selector([]);
  const controller = new AbortController();
  const open = fs.promises.open.bind(fs.promises);
  let handle;
  t.mock.method(fs.promises, "open", async (...args) => {
    handle = await open(...args);
    controller.abort();
    return handle;
  });
  const score = t.mock.method(selection, "scoreGrammarWithContents");
  await assert.rejects(
    selection.selectGrammarAsync(file, { signal: controller.signal }),
    (error) => error === controller.signal.reason,
  );
  assert.equal(handle.fd, -1);
  assert.equal(score.mock.callCount(), 0);
});
