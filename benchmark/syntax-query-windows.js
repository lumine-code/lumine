"use strict";

// Run with node benchmark/syntax-query-windows.js from the editor checkout.
// Compare raw capture identity and geometry outside the timed query windows.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const season = require("@lumine-code/season");
const { Language, Parser, Query } = require("web-tree-sitter");
const SourceParser = require("../src/syntax/tree-sitter/parser");
const createQuery = require("../src/syntax/tree-sitter/query/query");
const { runQuery } = require("../src/syntax/tree-sitter/query/query-budget");
const { PieceTree } = require("../src/text/model/text-model");

const fixtures = [
  [
    "javascript",
    "javascript",
    (i) => `const item${i} = records.filter(record => record.value >= ${i}); // item`,
  ],
  [
    "typescript",
    "TypeScript",
    (i) => `const item${i}: ReadonlyArray<number> = values.map(value => value + ${i});`,
  ],
  ["python", "python", (i) => `item_${i} = [v for v in values if v >= ${i}]  # selected`],
  [
    "html",
    "html",
    (i) => `<section id="row${i}"><script>const item${i} = 42;</script><b>hello</b></section>`,
  ],
  ["gfm", "gfm", (i) => `## Item ${i}\n\n\x60\x60\x60js\nconst item${i} = 42;\n\x60\x60\x60\n`],
  ["css", "css", (i) => `.item-${i} { color: rgb(41, 28, 73); padding: ${i}px; }`],
];
const windows = 32;
const rounds = 7;
const repeats = 2;

function querySource(directory, config, key) {
  return [config[key]]
    .flat()
    .map(
      (name) =>
        "\n" +
        fs
          .readFileSync(path.join(directory, name), "utf8")
          .replaceAll("._LANG_", "." + config.languageSegment),
    )
    .join("");
}
function signature(rows) {
  return rows.map(({ name, patternIndex, node, captures }) =>
    captures
      ? [patternIndex, signature(captures)]
      : [name, patternIndex, node.type, node.startIndex, node.endIndex],
  );
}
function measure(language, root, source, kind, height) {
  const query = createQuery(language, source);
  const reference = new Query(language, source);
  const method = kind === "highlightsQuery" ? "captures" : "matches";
  const range = Array.from({ length: windows }, (_, i) => {
    const row = (i * 17) % 230;
    return { startPosition: { row, column: 0 }, endPosition: { row: row + height, column: 0 } };
  });
  const budget = { method, timeoutMs: 1000 };
  let captures = 0;
  try {
    for (const options of range) {
      const result = runQuery(query, root, options, budget);
      assert.ok(result.complete, result.reason);
      const expected = reference[method](root, options);
      assert.ok(!reference.didExceedMatchLimit());
      assert.deepEqual(signature(result.results), signature(expected));
      captures += result.captureCount;
    }
    assert.ok(captures > 0);
    function sweep() {
      let count = 0;
      for (let i = 0; i < repeats; i++) {
        for (const options of range) {
          const result = runQuery(query, root, options, budget);
          if (!result.complete) throw Error(result.reason);
          count += result.captureCount;
        }
      }
      return count;
    }
    for (let i = 0; i < 2; i++) assert.equal(sweep(), repeats * captures);
    const microseconds = [];
    for (let i = 0; i < rounds; i++) {
      const start = performance.now();
      const count = sweep();
      const time = performance.now() - start;
      assert.equal(count, repeats * captures);
      microseconds.push(Number(((time * 1000) / (windows * repeats)).toFixed(3)));
    }
    return {
      method,
      height,
      patterns: query.patternCount(),
      withTextPredicates: query.textPredicates.filter((row) => row.length).length,
      captures,
      microseconds,
    };
  } finally {
    query.delete();
    reference.delete();
  }
}
async function main() {
  await Parser.init();
  const cases = [];
  for (const [pkg, file, line] of fixtures) {
    const directory = path.resolve(__dirname, "../node_modules/language-" + pkg + "/grammars");
    const { treeSitter: config, scopeName } = season.readFileSync(
      path.join(directory, file + ".json"),
    );
    const language = await Language.load(path.join(directory, config.grammar));
    const parser = new SourceParser(language);
    try {
      const text = Array.from({ length: 256 }, (_, i) => line(i)).join("\n") + "\n";
      const root = parser.parseSync(new PieceTree(text)).rootNode;
      assert.ok(!root.hasError, scopeName);
      const source = querySource(directory, config, "highlightsQuery");
      for (const height of [1, 8])
        cases.push({ scopeName, ...measure(language, root, source, "highlightsQuery", height) });
      if (pkg === "html" || pkg === "gfm")
        cases.push({
          scopeName,
          ...measure(
            language,
            root,
            querySource(directory, config, "injectionsQuery"),
            "injectionsQuery",
            8,
          ),
        });
    } finally {
      parser.close();
    }
  }
  console.log(JSON.stringify({ node: process.version, windows, rounds, repeats, cases }));
}
main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
