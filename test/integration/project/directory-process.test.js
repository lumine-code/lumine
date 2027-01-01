"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { it } = require("node:test");
const RipgrepFileCrawler = require("../../../src/project/search/ripgrep-file-crawler");
const RipgrepDirectorySearcher = require("../../../src/project/search/ripgrep-directory-searcher");

it("cancels the first link-aware batch without losing adjacent searches or literal path scopes", async () => {
  const root = fs.realpathSync.native(globalThis.createTempDirectory("index-search-"));
  const folders = ["project one", "project two", "project three"].map((name) => {
    const dir = path.join(root, name);
    fs.mkdirSync(dir);
    fs.writeFileSync(path.join(dir, "wynik-δ.txt"), "język 😀 target\n");
    return dir;
  });
  for (let i = 0; i < 125; i++) fs.writeFileSync(path.join(folders[0], i + ".txt"), "");
  const first = [];
  const selected = [];
  const crawler = new RipgrepFileCrawler();
  const request = crawler.crawl([folders[0]], {
    linkScan: { links: new Map() },
    didFindPaths(paths) {
      first.push(...paths);
      request.cancel();
    },
  });
  const neighbor = crawler.crawl([folders[0]], {
    linkScan: { links: new Map(), scopes: ["wynik-δ.txt"] },
    didFindPaths: (paths) => selected.push(...paths),
  });
  const results = [];
  const searcher = new RipgrepDirectorySearcher();
  const scan = searcher.search(
    folders.map((dir) => ({ getPath: () => dir })),
    /target/,
    {
      inclusions: [],
      exclusions: [],
      didMatch: (result) => results.push(result),
      didSearchPaths() {},
    },
  );
  try {
    await Promise.all([request, neighbor, scan]);
    assert.equal(first.length, 100);
    assert.deepEqual(selected, [path.join(folders[0], "wynik-δ.txt")]);
    assert.equal(results.length, folders.length);
    assert.deepEqual(
      new Set(results.map((r) => r.filePath)),
      new Set(folders.map((dir) => path.join(dir, "wynik-δ.txt"))),
    );
    for (const result of results) {
      assert.equal(result.matches.length, 1);
      assert.deepEqual(result.matches[0].range, [
        [0, 9],
        [0, 15],
      ]);
    }
  } finally {
    for (const job of [request, neighbor, scan]) job.cancel();
    await Promise.allSettled([request, neighbor, scan]);
  }
});
