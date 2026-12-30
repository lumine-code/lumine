"use strict";

const assert = require("node:assert/strict");
const { test } = require("node:test");
const fs = require("node:fs/promises");
const path = require("node:path");
const GitHost = require("../src/git/host/git-host");
const { navigationTiming } = require("./helpers/navigation-timing");

const packages = [
  "tabs",
  "wrap-guide",
  "tree-view",
  "metadata",
  "status-bar",
  "search-panel",
  "navigation-panel",
  "git-panel",
];
const count = 600;
const opened = 18;
const frame = () => new Promise(requestAnimationFrame);
const visible = { contentVisibilityAuto: true, opacityProperty: true, visibilityProperty: true };

// Spread the opened files throughout the sorted change list. Returning to Git
// must replace the visible window, even if several hidden selections intervened.
async function createProject(t) {
  const root = await fs.realpath(globalThis.createTempDirectory("panel-reveal-"));
  const repository = await lumine.repositories.initialize(root, { initialBranch: "main" });
  const previous = lumine.project.getPaths();
  t.after(async () => {
    lumine.project.setPaths(previous);
    await lumine.repositories.forget(repository);
  });
  const operations = repository.getOperations();
  await operations.setConfig("user.name", "Panel benchmark");
  await operations.setConfig("user.email", "panels@example.invalid");
  const files = Array.from({ length: count }, (_, i) =>
    path.join(root, "file-" + String(i).padStart(3, "0") + ".js"),
  );
  const inputs = new Set(
    Array.from({ length: opened }, (_, i) => Math.round((i * (count - 1)) / (opened - 1))),
  );
  for (let start = 0; start < count; start += 24) {
    await Promise.all(
      files.slice(start, start + 24).map((file, j) => {
        const index = start + j;
        const text = inputs.has(index)
          ? Array.from({ length: 1200 }, (_, row) => `const doc${index}_${row} = ${row};`).join(
              "\n",
            )
          : "// pending\n";
        return fs.writeFile(file, text);
      }),
    );
  }
  lumine.project.setPaths([root]);
  lumine.repositories.setActiveRepository(repository);
  return Array.from(inputs, (index) => files[index]);
}

function checkDocument({ editor, top }, bar) {
  const element = editor.getElement();
  assert.ok(bar.activeTab?.item === editor, "Wrong active tab");
  const strip = bar.element.getBoundingClientRect();
  const tab = bar.activeTab.element.getBoundingClientRect();
  assert.ok(
    tab.width > 0 && tab.left >= strip.left - 1 && tab.right <= strip.right + 1,
    "Clipped active tab",
  );
  assert.ok(document.activeElement === element.getInputElement(), "Focus left the document");
  assert.ok(Math.abs(element.getScrollTop() - top) <= 1, "Document scrolled during reveal");
  const rows = [editor.getFirstVisibleScreenRow(), editor.getLastVisibleScreenRow()];
  assert.ok(rows[1] > rows[0]);
  for (const row of rows) {
    const line = element.querySelector(`.line[data-screen-row="${row}"]`);
    const number = element.querySelector(`.line-number[data-screen-row="${row}"]`);
    assert.ok(
      line?.checkVisibility(visible) && number?.checkVisibility(visible),
      "Missing text or gutter",
    );
    assert.equal(line.textContent, editor.lineTextForBufferRow(row));
    assert.equal(number.textContent.trim(), String(row + 1));
    assert.ok(
      Math.abs(line.getBoundingClientRect().top - number.getBoundingClientRect().top) <= 1,
      "Gutter drift",
    );
  }
}

function checkGit(list, file) {
  const row = list.querySelector(".is-selected");
  assert.equal(
    row?.querySelector(".git-panel-FilePatchListView-path")?.textContent,
    path.basename(file),
  );
  const item = row.getBoundingClientRect(),
    port = list.getBoundingClientRect();
  assert.ok(
    item.height > 0 && item.top >= port.top - 1 && item.bottom <= port.bottom + 1,
    "Selected change outside list",
  );
  return [item.top, port.top, list.scrollTop];
}

test(
  "reveal a populated Git panel, project search and scrolled documents",
  { timeout: 180000 },
  async (t) => {
    const { workspace } = lumine;
    GitHost.reset();
    GitHost.setForkModeForTesting(true);
    t.after(() => {
      GitHost.reset();
      GitHost.setForkModeForTesting(null);
    });
    // The spec window never emits the normal session restoration notification.
    t.mock.method(lumine.window, "whenLoaded", async () => 0);
    const host = workspace.getElement();
    host.style.cssText = "position:fixed;left:0;top:0;width:1320px;height:840px";
    globalThis.attachToDOM(host);
    lumine.config.set("editor.softWrap", false);
    lumine.config.set("theme.mode", "dark");
    lumine.config.set("theme.dark", ["one-night-ui", "one-night-syntax"]);
    lumine.packages.loadPackage("one-theme");
    await lumine.themes.activateThemes();
    t.after(() => lumine.themes.deactivateThemes());
    const files = await createProject(t);
    for (const language of ["language-javascript", "language-text"])
      await (
        await lumine.packages.activatePackage(language)
      ).resourceLoadPromise;
    const fleet = {};
    for (const name of packages) {
      const pkg = await lumine.packages.activatePackage(name);
      assert.equal(
        await fs.realpath(pkg.path),
        await fs.realpath(path.resolve(__dirname, "../..", name)),
      );
      fleet[name] = pkg.mainModule;
    }
    const pane = workspace.getCenter().getActivePane();
    const bar = fleet.tabs.tabBarViews.get(pane);
    const tree = fleet["tree-view"].getTreeViewInstance();
    await tree.show(false, "left");
    const git = await workspace.open("lumine-git://dock-item/git", {
      activatePane: false,
      location: "right",
    });
    const gitRoot = lumine.views.getView(git);
    await globalThis.conditionPromise(
      () =>
        gitRoot
          .querySelector(".git-panel-StagingView-summary")
          ?.textContent.startsWith(count + " files"),
      "load real Git changes",
      30000,
    );
    const list = gitRoot.querySelector(".git-panel-StagingView-unstaged");
    assert.ok(list.clientHeight > 0 && list.scrollHeight > list.clientHeight);
    const documents = [];
    for (const [i, file] of files.entries()) {
      const editor = await workspace.open(file);
      const element = editor.getElement();
      element.setUpdatedSynchronously(false);
      await editor.whenGrammarSettled();
      await frame();
      element.setScrollTop(Math.round(element.getMaxScrollTop() * (0.1 + i / 32)));
      await frame();
      assert.ok(!editor.isSoftWrapped() && element.getScrollTop() > 0);
      documents.push({ editor, file, top: element.getScrollTop() });
    }
    const navigation = fleet["navigation-panel"].open({ location: "right", focus: false });
    const metadata = await fleet.metadata.showForItem(pane.getActiveItem(), { focus: false });
    const panels = [git, navigation, metadata];
    const right = workspace.getRightDock().getActivePane();
    const search = fleet["search-panel"].provideSearchControl();
    search.showProjectFind();
    search.hideProjectFind();
    pane.activate();
    const calibration = [];
    let previous = await frame();
    for (let i = 0; i < 20; i++) {
      const next = await frame();
      calibration.push(next - previous);
      previous = next;
    }
    const cadence = calibration.toSorted((a, b) => a - b)[9];
    const samples = [],
      intervals = [];
    for (let i = 0; i < 36; i++) {
      const current = documents[(i * 7) % opened],
        panel = panels[i % panels.length];
      const open = i % 4 === 0;
      const start = performance.now();
      if (open) search.showProjectFind();
      else if (search.isProjectFindVisible()) search.hideProjectFind();
      const shown = performance.now();
      right.activateItem(panel);
      const dock = performance.now();
      pane.activateItem(current.editor, { activatePane: true });
      const activated = performance.now();
      const inspect = () => {
        checkDocument(current, bar);
        assert.equal(search.isProjectFindVisible(), open);
        assert.ok(right.getActiveItem() === panel, "Wrong visible dock tab");
        const positions = panel === git ? checkGit(list, current.file) : [];
        if (open) {
          const view = fleet["search-panel"].projectFindView;
          for (const field of [view.findEditor, view.replaceEditor, view.pathsEditor]) {
            const element = field.getElement();
            const rect = element.getBoundingClientRect();
            assert.ok(
              element.querySelector(".placeholder-text")?.checkVisibility(visible) &&
                rect.width > 0 &&
                rect.height > 0,
              "Hidden search input",
            );
            positions.push(rect.top, rect.width, rect.height);
          }
        }
        return positions;
      };
      const first = await frame();
      const positions = inspect();
      const ready = performance.now();
      const second = await frame();
      assert.deepEqual(inspect(), positions, "A visible row or search input jumped on frame two");
      intervals.push(first - previous, second - first);
      previous = second;
      samples.push({
        i,
        search: shown - start,
        dock: dock - shown,
        document: activated - dock,
        activation: activated - start,
        ready: ready - start,
      });
    }
    const timing = navigationTiming(
      samples.map((s) => s.activation),
      intervals,
      samples.map((s) => s.ready),
    );
    const missed = intervals.reduce((n, ms) => n + Math.max(0, Math.round(ms / cadence) - 1), 0);
    console.log(
      "REVEAL=" +
        JSON.stringify({
          count,
          opened,
          cadence,
          missed,
          ...timing,
          first: samples[0],
          viewport: [innerWidth, innerHeight],
          themes: lumine.themes.getActiveThemeNames(),
          samples,
        }),
    );
  },
);
