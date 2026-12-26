const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("@lumine-code/fs-plus");
const path = require("path");
const RipgrepProcessQueue = require("../../../src/project/search/ripgrep-process-queue");
const RipgrepDirectorySearcher = require("../../../src/project/search/ripgrep-directory-searcher");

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

  it("can cancel a dense line between batches without publishing an incomplete file", async (t) => {
    const dir = fs.realpathSync.native(globalThis.createTempDirectory("ripgrep-held-"));
    const text = "😀 ż item ".repeat(12000);
    fs.writeFileSync(path.join(dir, "dense.txt"), text);
    const ready = Promise.withResolvers();
    const gate = Promise.withResolvers();
    const pause = t.mock.method(RipgrepProcessQueue.prototype, "checkpoint", () => {
      ready.resolve();
      return gate.promise;
    });
    const searcher = new RipgrepDirectorySearcher();
    const roots = [{ getPath: () => dir }];
    const didMatch = t.mock.fn();
    const didSearchPaths = t.mock.fn();
    const options = { inclusions: [], exclusions: [], didMatch, didSearchPaths };
    const request = searcher.search(roots, /item/g, options);
    await ready.promise;
    request.cancel();
    gate.resolve();
    await request;
    assert.equal(didMatch.mock.callCount(), 0);
    assert.equal(didSearchPaths.mock.callCount(), 0);
    pause.mock.restore();

    await searcher.search(roots, /item/g, options);
    assert.equal(didMatch.mock.callCount(), 1);
    const result = didMatch.mock.calls[0].arguments[0];
    assert.equal(result.matches.length, 12000);
    for (const i of [0, 511, 512, 1023, 2048, 11999]) {
      const col = i * "😀 ż item ".length + "😀 ż ".length;
      assert.deepEqual(result.matches[i].range, [
        [0, col],
        [0, col + 4],
      ]);
    }
  });

  it("rejects an oversized JSON line explicitly before publishing partial file results", async (t) => {
    const projectDirectory = fs.realpathSync.native(
      globalThis.createTempDirectory("ripgrep-large-line-"),
    );
    fs.writeFileSync(path.join(projectDirectory, "large.txt"), "x".repeat(8 * 1024 * 1024 + 1));
    const didMatch = t.mock.fn();
    await assert.rejects(
      new RipgrepDirectorySearcher().searchInDirectory(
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
    const didMatch = t.mock.fn();
    await assert.rejects(
      new RipgrepDirectorySearcher().searchInDirectory(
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
