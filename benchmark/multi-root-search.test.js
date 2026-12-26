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
  const paths = Array.from({ length: roots }, (_, i) => {
    const dir = path.join(parent, "folder-" + i);
    fs.mkdirSync(dir);
    for (let j = 0; j < files; j++) {
      fs.writeFileSync(path.join(dir, j + ".txt"), "ćma needle\n");
    }
    return dir;
  });
  const directories = paths.map((dir) => ({ getPath: () => dir }));
  return { getPaths: () => paths, getDirectories: () => directories };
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

    for (const kind of ["search", "discovery", "both"]) {
      const matches = new Set();
      const indexed = new Set();
      const jobs = [];
      let firstMatch, firstBatch;
      const intervals = [];
      let gaps = 0;
      let previous = await frame();
      const start = performance.now();
      if (kind !== "search") {
        // FileIndex issues separate, independently cancellable crawls so that
        // nested roots can retain their own membership.
        for (const dir of project.getPaths()) {
          jobs.push(
            crawler.crawl([dir], {
              didFindPaths(paths) {
                firstBatch ??= performance.now() - start;
                for (const p of paths) indexed.add(p);
              },
            }),
          );
        }
      }
      if (kind !== "discovery") {
        jobs.push(
          search.scan(/needle/, { prepareReplacement: true }, ({ filePath }) => {
            firstMatch ??= performance.now() - start;
            matches.add(filePath);
          }),
        );
      }
      const launch = performance.now() - start;
      let elapsed;
      const completion = Promise.all(jobs).finally(() => {
        elapsed = performance.now() - start;
      });
      try {
        do {
          element.dispatchEvent(
            new WheelEvent("wheel", { bubbles: true, cancelable: true, deltaY: 94 }),
          );
          const now = await frame();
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
      } finally {
        for (const job of jobs) job.cancel();
      }
      assert.equal(matches.size, kind === "discovery" ? 0 : roots * files);
      assert.equal(indexed.size, kind === "search" ? 0 : roots * files);
      assert.equal(gaps, 0);
      console.log(
        "MULTI_ROOT_SEARCH=" +
          JSON.stringify({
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
          }),
      );
    }
    assert.ok(component.getScrollTop() > 0);
  },
);
