const assert = require("node:assert/strict");
const { writeFileSync } = require("node:fs");
const path = require("node:path");
const { test } = require("node:test");
const { setImmediate: nextTurn } = require("node:timers/promises");
const temporaryDirectory = require("../../helpers/temp-directory");
const RipgrepFileCrawler = require("../../../src/project/search/ripgrep-file-crawler");
const RipgrepDirectorySearcher = require("../../../src/project/search/ripgrep-directory-searcher");
const RipgrepProcessQueue = require("../../../src/project/search/ripgrep-process-queue");

function trackStarts(t, owner, method) {
  const starts = [];
  t.mock.method(owner, method, (directory) => {
    const job = Promise.withResolvers();
    job.promise.cancel = t.mock.fn(job.resolve);
    starts.push({ directory, ...job });
    return job.promise;
  });
  return starts;
}

test("the index's separate calls and a multi-root crawl share one launch budget", async (t) => {
  const crawler = new RipgrepFileCrawler();
  const starts = trackStarts(t, crawler, "crawlDirectory");
  const first = crawler.crawl(["a", "b", "c"]);
  const second = crawler.crawl(["d"]);
  const third = crawler.crawl(["e"]);
  assert.equal(starts.length, 0);
  await nextTurn();
  assert.equal(starts.length, 1);
  for (let i = 0; i < 5; i++) await nextTurn();
  assert.deepEqual(
    starts.map((job) => job.directory),
    ["a", "b", "c", "d"],
  );
  starts[1].resolve();
  await nextTurn();
  await nextTurn();
  assert.equal(starts[4].directory, "e");
  for (const job of starts) job.resolve();
  assert.deepEqual(await Promise.all([first, second, third]), [undefined, undefined, undefined]);
});

test("cancelling a scan stops its running and queued roots and keeps other scans alive", async (t) => {
  const searcher = new RipgrepDirectorySearcher();
  const starts = trackStarts(t, searcher, "searchInDirectory");
  const first = searcher.search(["first", "queued"], /a/, {});
  const second = searcher.search(["next"], /b/, {});
  await nextTurn();
  first.cancel();
  first.cancel();
  await first;
  assert.equal(starts[0].promise.cancel.mock.callCount(), 1);
  await nextTurn();
  assert.deepEqual(
    starts.map((job) => job.directory),
    ["first", "next"],
  );
  assert.equal(starts[1].promise.cancel.mock.callCount(), 0);
  starts[1].resolve();
  await second;
});

test("a failed directory retires its batch without starving a later request", async (t) => {
  const searcher = new RipgrepDirectorySearcher();
  const starts = trackStarts(t, searcher, "searchInDirectory");
  const scan = searcher.search(["a", "b", "c"], /a/, {});
  await nextTurn();
  await nextTurn();
  starts[0].reject(new Error("invalid search"));
  await assert.rejects(scan, /invalid search/);
  assert.equal(starts[1].promise.cancel.mock.callCount(), 1);
  const next = searcher.search(["d"], /b/, {});
  await nextTurn();
  assert.deepEqual(
    starts.map((job) => job.directory),
    ["a", "b", "d"],
  );
  starts[2].resolve();
  await next;
});

test("a failed multi-root crawl waits for cancelled siblings to release their directories", async (t) => {
  const crawler = new RipgrepFileCrawler();
  const starts = trackStarts(t, crawler, "crawlDirectory");
  const crawl = crawler.crawl(["bad", "busy"]);
  const failed = t.mock.fn();
  const settled = crawl.catch(failed);
  await nextTurn();
  await nextTurn();
  starts[1].promise.cancel.mock.mockImplementation(() => {});
  const error = new Error("failed to start");
  starts[0].reject(error);
  await nextTurn();
  assert.equal(starts[1].promise.cancel.mock.callCount(), 1);
  assert.equal(failed.mock.callCount(), 0);
  starts[1].resolve();
  await settled;
  assert.equal(failed.mock.calls[0].arguments[0], error);
});

test("cancelling from the first file batch discards the rest of the same chunk", async (t) => {
  const root = temporaryDirectory(t);
  for (let i = 0; i < 250; i++) writeFileSync(path.join(root, String(i)), "");
  const batches = [];
  const crawl = new RipgrepFileCrawler().crawl([root], {
    didFindPaths(paths) {
      batches.push(paths.length);
      crawl.cancel();
    },
  });
  await crawl;
  assert.deepEqual(batches, [100]);
});

test("cancelling while yielding releases the process without publishing the buffered tail", async (t) => {
  const root = temporaryDirectory(t);
  for (let i = 0; i < 215; i++) writeFileSync(path.join(root, String(i)), "");
  const gate = Promise.withResolvers();
  const entered = Promise.withResolvers();
  t.mock.method(RipgrepProcessQueue.prototype, "checkpoint", () => {
    entered.resolve();
    return gate.promise;
  });
  const batches = [];
  const scan = new RipgrepFileCrawler().crawl([root], {
    didFindPaths: (paths) => batches.push(paths.length),
  });
  await entered.promise;
  assert.deepEqual(batches, [100]);
  scan.cancel();
  gate.resolve();
  await scan;
  assert.deepEqual(batches, [100]);
});

test("a failing path consumer rejects its crawl and leaves the queue usable", async (t) => {
  const root = temporaryDirectory(t);
  for (let i = 0; i < 105; i++) writeFileSync(path.join(root, String(i)), "");
  const crawler = new RipgrepFileCrawler();
  const failed = new Error("Cannot accept another batch");
  const consumer = t.mock.fn(() => {
    throw failed;
  });
  await assert.rejects(crawler.crawl([root], { didFindPaths: consumer }), failed);
  assert.equal(consumer.mock.callCount(), 1);
  const next = [];
  await crawler.crawl([root], { didFindPaths: (paths) => next.push(...paths) });
  assert.equal(next.length, 105);
});
