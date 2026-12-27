"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { test } = require("node:test");
const RipgrepFileCrawler = require("../src/project/search/ripgrep-file-crawler");
const WorkspaceSearch = require("../src/project/search/workspace-search");
const TextEditor = require("../src/editor/text-editor");
const TextEditorComponent = require("../src/editor/view/text-editor-component");

const frame = () => new Promise(requestAnimationFrame);

function fixture(roots, files) {
  const parent = globalThis.createTempDirectory("multi-root-");
  const expected = new Set();
  const paths = Array.from({ length: roots }, (_, i) => {
    const dir = path.join(parent, "folder-" + i);
    fs.mkdirSync(dir);
    for (let j = 0; j < files; j++) {
      const file = path.join(dir, j + ".txt");
      expected.add(file);
      fs.writeFileSync(file, "ćma needle\n");
    }
    return dir;
  });
  const directories = paths.map((dir) => ({ getPath: () => dir }));
  return { expected, getPaths: () => paths, getDirectories: () => directories };
}

// Exercise real process startup and stdout delivery while a mounted editor
// scrolls. rAF samples measure renderer scheduling, not display presentation.
test(
  "search and background discovery across many roots during a scroll",
  { timeout: 90000 },
  async (t) => {
    const roots = 48;
    const files = 8;
    const project = fixture(roots, files);
    const crawler = new RipgrepFileCrawler();
    const search = new WorkspaceSearch({ project, config: lumine.config });
    t.after(() => search.dispose());
    const editor = new TextEditor({ softWrapped: false, autoHeight: false, autoWidth: false });
    t.after(() => editor.destroy());
    editor.setText("const value = 42;\n".repeat(20000));
    const component = new TextEditorComponent({ model: editor, updatedSynchronously: false });
    const { element } = component;
    element.style.cssText = "width: 960px; height: 720px";
    globalThis.attachToDOM(element);
    t.after(() => element.remove());
    component.updateSync();
    await frame();

    const kinds = ["search", "discovery", "both"];
    const samples = [];
    const sampleCount = 3;
    // Rotate the starting point so each mode runs first once.
    for (let round = 0; round < sampleCount; round++) {
      for (let i = 0; i < kinds.length; i++) {
        const kind = kinds[(i + round) % kinds.length];
        const top = component.getScrollTop();
        const matches = [];
        const indexed = [];
        const jobs = [];
        let firstMatch, firstBatch;
        const intervals = [];
        let gaps = 0;
        await frame();
        // The frame timestamp can predate our callback and include setup
        // stalls. Measure callback spacing on the same clock as the search.
        const start = performance.now();
        let previous = start;
        if (kind !== "search") {
          // FileIndex issues separate, independently cancellable crawls so that
          // nested roots can retain their own membership.
          for (const dir of project.getPaths()) {
            jobs.push(
              crawler.crawl([dir], {
                didFindPaths(paths) {
                  firstBatch ??= performance.now() - start;
                  for (const p of paths) indexed.push(p);
                },
              }),
            );
          }
        }
        if (kind !== "discovery") {
          jobs.push(
            search.scan(/needle/, { prepareReplacement: true }, (result, error) => {
              if (error) throw error;
              firstMatch ??= performance.now() - start;
              matches.push(result);
            }),
          );
        }
        const launch = performance.now() - start;
        let elapsed, failure;
        const completion = Promise.all(jobs)
          .catch((error) => {
            failure = error;
          })
          .finally(() => {
            elapsed = performance.now() - start;
          });
        try {
          do {
            element.dispatchEvent(
              new WheelEvent("wheel", { bubbles: true, cancelable: true, deltaY: 94 }),
            );
            await frame();
            const now = performance.now();
            intervals.push(now - previous);
            previous = now;
            if (
              component.mountedTileStartRow == null ||
              component.mountedTileEndRow == null ||
              component.getFirstVisibleRow() < component.mountedTileStartRow ||
              component.getLastVisibleRow() >= component.mountedTileEndRow
            )
              gaps++;
          } while (elapsed == null);
          await completion;
          if (failure) throw failure;
        } finally {
          for (const job of jobs) job.cancel();
          await Promise.allSettled(jobs);
        }
        // Check the whole result after timing. A count alone can hide a duplicate
        // path or a lost root, and matching UTF-8 bytes must yield editor columns.
        assert.equal(matches.length, kind === "discovery" ? 0 : roots * files);
        assert.equal(indexed.length, kind === "search" ? 0 : roots * files);
        if (kind !== "discovery") {
          assert.deepEqual(new Set(matches.map(({ filePath }) => filePath)), project.expected);
          for (const result of matches) {
            assert.equal(result.matches.length, 1);
            assert.deepEqual(result.matches[0].range, [
              [0, 4],
              [0, 10],
            ]);
            assert.equal(result.previewReplacement(0, "<$&>"), "<needle>");
          }
        }
        if (kind !== "search") assert.deepEqual(new Set(indexed), project.expected);
        assert.equal(gaps, 0);
        assert.ok(component.getScrollTop() > top);
        const sample = {
          kind,
          roots,
          files,
          launch,
          firstMatch,
          firstBatch,
          elapsed,
          frames: intervals.length,
          maxInterval: Math.max(...intervals),
          gaps,
        };
        samples.push(sample);
        console.log("MULTI_ROOT_SEARCH=" + JSON.stringify(sample));
      }
    }
    const median = (kind, field) => {
      const values = samples
        .filter((sample) => sample.kind === kind)
        .map((sample) => sample[field])
        .sort((a, b) => a - b);
      return values[Math.floor(values.length / 2)];
    };
    const metrics = {
      searchLaunchMs: median("search", "launch"),
      searchFirstMatchMs: median("search", "firstMatch"),
      searchElapsedMs: median("search", "elapsed"),
      discoveryLaunchMs: median("discovery", "launch"),
      discoveryFirstBatchMs: median("discovery", "firstBatch"),
      discoveryElapsedMs: median("discovery", "elapsed"),
      combinedLaunchMs: median("both", "launch"),
      combinedFirstMatchMs: median("both", "firstMatch"),
      combinedFirstBatchMs: median("both", "firstBatch"),
      combinedElapsedMs: median("both", "elapsed"),
      worstFrameIntervalMs: Math.max(...samples.map((sample) => sample.maxInterval)),
      uncoveredFrameCount: samples.reduce((sum, sample) => sum + sample.gaps, 0),
    };
    for (const value of Object.values(metrics)) assert.ok(Number.isFinite(value) && value >= 0);
    console.log(
      "LUMINE_PERF=" +
        JSON.stringify({
          scenario: "multi-root-search",
          parameters: { rootCount: roots, filesPerRoot: files, sampleCount },
          metrics,
        }),
    );
  },
);
