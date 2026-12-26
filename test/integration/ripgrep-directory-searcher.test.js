const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("@lumine-code/fs-plus");
const path = require("path");

describe("RipgrepDirectorySearcher", () => {
  it("converts every UTF-8 submatch range from bytes to buffer columns", async () => {
    const projectDirectory = fs.realpathSync.native(
      globalThis.createTempDirectory("ripgrep-unicode-ranges-"),
    );
    const filePath = path.join(projectDirectory, "unicode.txt");
    fs.writeFileSync(filePath, "CAFÉ café\n");
    lumine.project.setPaths([projectDirectory]);
    const results = [];

    await lumine.workspace.scan(/café/giu, {}, (result) => results.push(result));

    assert.equal(results.length, 1);
    assert.deepEqual(
      results[0].matches.map((match) => match.range),
      [
        [
          [0, 0],
          [0, 4],
        ],
        [
          [0, 5],
          [0, 9],
        ],
      ],
    );
  });
  it("uses the original bytes to locate matches after invalid UTF-8", async () => {
    const directory = fs.realpathSync.native(globalThis.createTempDirectory("ripgrep-invalid-"));
    const bytes = Buffer.concat([
      Buffer.from("ε"),
      Buffer.from([0xff]),
      Buffer.from(" needle 😀 needle\r\n"),
    ]);
    fs.writeFileSync(path.join(directory, "mixed.txt"), bytes);
    lumine.project.setPaths([directory]);
    const results = [];
    await lumine.workspace.scan(/needle/g, {}, (result) => results.push(result));
    assert.equal(results.length, 1);
    const line = bytes.toString("utf8").trimEnd();
    const columns = [line.indexOf("needle"), line.lastIndexOf("needle")];
    assert.deepEqual(
      results[0].matches.map((match) => match.range),
      columns.map((column) => [
        [0, column],
        [0, column + 6],
      ]),
    );
    assert.ok(results[0].matches.every((match) => match.lineText === line));
  });

  it("rejects an oversized JSON line explicitly before publishing partial file results", async (t) => {
    const projectDirectory = fs.realpathSync.native(
      globalThis.createTempDirectory("ripgrep-large-line-"),
    );
    fs.writeFileSync(path.join(projectDirectory, "large.txt"), "x".repeat(8 * 1024 * 1024 + 1));
    const Searcher = require("../../src/project/search/ripgrep-directory-searcher");
    const didMatch = t.mock.fn();
    await assert.rejects(
      new Searcher().searchInDirectory(
        { getPath: () => projectDirectory },
        /x+/,
        {
          inclusions: [],
          exclusions: [],
          didSearchPaths() {},
          didMatch,
        },
        { num: 0 },
      ),
      { code: "ERR_PROJECT_SEARCH_RESULT_LIMIT" },
    );
    assert.equal(didMatch.mock.callCount(), 0);
  });

  it("rejects a dense per-file match list explicitly instead of silently truncating it", async (t) => {
    const projectDirectory = fs.realpathSync.native(
      globalThis.createTempDirectory("ripgrep-dense-line-"),
    );
    fs.writeFileSync(path.join(projectDirectory, "dense.txt"), "x ".repeat(100001));
    const Searcher = require("../../src/project/search/ripgrep-directory-searcher");
    const didMatch = t.mock.fn();
    await assert.rejects(
      new Searcher().searchInDirectory(
        { getPath: () => projectDirectory },
        /x/,
        {
          inclusions: [],
          exclusions: [],
          didSearchPaths() {},
          didMatch,
        },
        { num: 0 },
      ),
      { code: "ERR_PROJECT_SEARCH_MATCH_LIMIT" },
    );
    assert.equal(didMatch.mock.callCount(), 0);
  });
});
