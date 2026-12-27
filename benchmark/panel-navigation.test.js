"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const path = require("node:path");
const { execFile } = require("node:child_process");
const { test } = require("node:test");
const { promisify } = require("node:util");
const { navigationTiming } = require("./helpers/navigation-timing");
const GitHost = require("../src/git/host/git-host");

const run = promisify(execFile);
const frame = () => new Promise(requestAnimationFrame);
const visibility = { contentVisibilityAuto: true, opacityProperty: true, visibilityProperty: true };
const parameters = { documents: 18, rows: 1200, cells: 120, transitions: 36 };
const names = [
  "tabs",
  "wrap-guide",
  "tree-view",
  "metadata",
  "status-bar",
  "search-panel",
  "navigation-panel",
  "git-panel",
  "jupyter-view",
];

function sourceLine(index, row) {
  return row % 40 === 0
    ? "//$// Section " + index + "-" + row
    : "const doc" + index + "_" + row + " = " + row + ";";
}

async function fixture() {
  // Keep the repository, notebook and package state in the temporary test profile.
  const parent = await fs.realpath(globalThis.createTempDirectory("panel-navigation-"));
  const root = path.join(parent, "project");
  await fs.mkdir(root);
  const files = Array.from({ length: parameters.documents }, (_, index) =>
    path.join(root, "document-" + index + ".js"),
  );
  await Promise.all(
    files.map((file, index) =>
      fs.writeFile(
        file,
        Array.from({ length: parameters.rows }, (_, row) => sourceLine(index, row)).join("\n"),
      ),
    ),
  );
  const notebook = path.join(root, "cells.ipynb");
  await fs.writeFile(
    notebook,
    JSON.stringify({
      nbformat: 4,
      nbformat_minor: 5,
      metadata: {},
      cells: Array.from({ length: parameters.cells }, (_, index) => ({
        id: "cell-" + index,
        cell_type: "code",
        metadata: {},
        outputs: [],
        execution_count: null,
        source: "value = " + index + "\n",
      })),
    }),
  );
  const env = { ...process.env };
  for (const key of Object.keys(env)) if (/^GIT_/i.test(key)) delete env[key];
  const config = path.join(parent, "gitconfig");
  await fs.writeFile(config, "");
  Object.assign(env, {
    GIT_CONFIG_GLOBAL: config,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_TERMINAL_PROMPT: "0",
  });
  await run(lumine.config.get("git.path") || "git", ["init", "--quiet", "--initial-branch=main"], {
    cwd: root,
    env,
    windowsHide: true,
    timeout: 30000,
  });
  return { root, files, notebook };
}

async function activateFleet() {
  const owner = path.resolve(__dirname, "../..");
  const modules = {};
  for (const name of names) {
    const pack = await lumine.packages.activatePackage(name);
    assert.equal(
      await fs.realpath(pack.path),
      await fs.realpath(path.join(owner, name)),
      name + " must come from the measured checkout",
    );
    modules[name] = pack.mainModule;
  }
  return modules;
}

function checkDock(dock, item) {
  assert.ok(dock.isContentVisible());
  assert.ok(dock.getActivePane().getActiveItem() === item);
  const active = lumine.views.getView(item);
  assert.ok(active.hasAttribute("data-active-pane-item"), "Wrong panel in the active pane");
  // A package can use display:contents for its host element.
  const content =
    getComputedStyle(active).display === "contents" ? active.firstElementChild : active;
  assert.ok(content?.checkVisibility(visibility), "Hidden panel " + item.getTitle());
  const rect = content.getBoundingClientRect();
  const mask = dock.getElement().querySelector(".lumine-dock-mask").getBoundingClientRect();
  assert.ok(
    Math.max(rect.left, mask.left) < Math.min(rect.right, mask.right) &&
      Math.max(rect.top, mask.top) < Math.min(rect.bottom, mask.bottom),
    "Clipped panel " + item.getTitle(),
  );
}

function checkDocument({ editor, top, index }) {
  const element = editor.getElement();
  assert.ok(element.checkVisibility(visibility));
  assert.ok(Math.abs(element.getScrollTop() - top) <= 1, "Document scroll drift");
  const first = editor.getFirstVisibleScreenRow();
  const last = editor.getLastVisibleScreenRow();
  assert.ok(last > first);
  for (const row of [first, last]) {
    const line = element.querySelector('.line[data-screen-row="' + row + '"]');
    assert.equal(line?.textContent, sourceLine(index, row));
  }
}

function checkSelectedTab(bar, editor) {
  assert.ok(bar.activeTab?.item === editor);
  const strip = bar.element.getBoundingClientRect();
  const tab = bar.activeTab.element.getBoundingClientRect();
  assert.ok(
    tab.width > 0 && tab.left >= strip.left - 1 && tab.right <= strip.right + 1,
    "Selected tab outside the visible strip",
  );
  return strip.width;
}

test(
  "navigate live editors and a notebook with package docks and project find",
  { timeout: 240000 },
  async (t) => {
    const { workspace, packages } = lumine;
    // Specs normally run Git in the renderer. Use the same transport as a
    // regular window so spawning Git processes cannot block animation frames.
    GitHost.reset();
    GitHost.setForkModeForTesting(true);
    t.after(() => {
      GitHost.reset();
      GitHost.setForkModeForTesting(null);
    });
    const host = workspace.getElement();
    host.style.cssText = "position:fixed;left:0;top:0;width:1320px;height:840px";
    globalThis.attachToDOM(host);
    lumine.config.set("editor.softWrap", false);
    lumine.config.set("theme.mode", "dark");
    lumine.config.set("theme.dark", ["one-night-ui", "one-night-syntax"]);
    packages.loadPackage("one-theme");
    await lumine.themes.activateThemes();
    t.after(() => lumine.themes.deactivateThemes());
    const { root, files, notebook } = await fixture();
    const original = lumine.project.getPaths();
    t.after(() => lumine.project.setPaths(original));
    lumine.project.setPaths([root]);
    for (const name of ["language-javascript", "language-json", "language-python", "language-text"])
      await (
        await packages.activatePackage(name)
      ).resourceLoadPromise;
    const fleet = await activateFleet();
    const pane = workspace.getCenter().getActivePane();
    const tree = fleet["tree-view"].getTreeViewInstance();
    await tree.show(false, "left");
    const left = workspace.getLeftDock(),
      right = workspace.getRightDock();
    const git = await workspace.open("lumine-git://dock-item/git", {
      activatePane: false,
      location: "right",
    });
    assert.equal(git.getURI(), "lumine-git://dock-item/git");
    const notebookItem = await workspace.open(notebook, { opener: "jupyter-view" });
    await notebookItem._sourceEditorSetupPromise;
    const view = notebookItem.view;
    await globalThis.conditionPromise(
      () => view.props.cells.length === parameters.cells,
      "load notebook cells",
    );
    const activeIndex = parameters.cells - 20;
    notebookItem.setActiveCell(activeIndex);
    view.scrollToCell(activeIndex);
    const selected = () => view.getCellView("cell-" + activeIndex);
    await globalThis.conditionPromise(() => selected()?.editor, "mount the active notebook cell");
    const bar = fleet.tabs.tabBarViews.get(pane);
    const documents = [];
    for (const [index, file] of files.entries()) {
      const editor = await workspace.open(file);
      const element = editor.getElement();
      element.setUpdatedSynchronously(false);
      await editor.whenGrammarSettled();
      await frame();
      element.setScrollTop(Math.round(element.getMaxScrollTop() * (0.1 + index / 32)));
      await frame();
      const top = element.getScrollTop();
      assert.ok(top > 0);
      documents.push({ editor, top, index });
    }
    const opening = performance.now();
    const navigation = fleet["navigation-panel"].open({ location: "right", focus: false });
    await globalThis.conditionPromise(
      () =>
        lumine.views
          .getView(navigation)
          .textContent.includes("Section " + (parameters.documents - 1) + "-"),
      "open navigation tree with document headings",
    );
    const openHeadingsMs = performance.now() - opening;
    const metadata = await fleet.metadata.showForItem(pane.getActiveItem(), { focus: false });
    const panels = [git, navigation, metadata];
    const search = fleet["search-panel"].provideSearchControl();
    search.showProjectFind();
    search.hideProjectFind();
    pane.activate();
    for (const panel of panels)
      assert.ok(workspace.paneContainerForItem(panel) === right, panel.getTitle());
    await globalThis.conditionPromise(
      () => tree.visibleRows?.length >= files.length + 2,
      "populate the tree",
    );
    await frame();
    await frame();
    assert.equal(pane.getItems().length, parameters.documents + 1);
    assert.ok(GitHost.instance().child, "Expected the production Git worker");
    // Pair each action with its first two animation callbacks. The readiness
    // clock includes the checks against layout and text in the first callback.
    const activations = [],
      intervals = [],
      ready = [];
    let previous = await frame();
    for (let i = 0; i < parameters.transitions; i++) {
      const current = documents[(i * 7) % documents.length];
      const panel = panels[i % panels.length];
      const openSearch = i % 4 === 0;
      const start = performance.now();
      if (openSearch) search.showProjectFind();
      else if (search.isProjectFindVisible()) search.hideProjectFind();
      right.getActivePane().activateItem(panel);
      pane.activateItem(current.editor, { activatePane: true });
      activations.push(performance.now() - start);
      const inspect = () => {
        assert.ok(pane.getActiveItem() === current.editor);
        assert.ok(bar.activeTab?.item === current.editor);
        assert.equal(search.isProjectFindVisible(), openSearch);
        if (openSearch)
          assert.ok(fleet["search-panel"].projectFindView.element.checkVisibility(visibility));
        checkDock(left, tree);
        checkDock(right, panel);
        checkDocument(current);
      };
      const next = await frame();
      intervals.push(next - previous);
      inspect();
      ready.push(performance.now() - start);
      previous = await frame();
      intervals.push(previous - next);
      inspect();
    }
    const timing = navigationTiming(activations, intervals, ready);
    // The headings must catch up to the last selected editor after a burst.
    const last = documents[((parameters.transitions - 1) * 7) % documents.length];
    const started = performance.now();
    right.getActivePane().activateItem(navigation);
    await globalThis.conditionPromise(
      () => lumine.views.getView(navigation).textContent.includes("Section " + last.index + "-"),
      "publish current navigation headings",
    );
    const headingsMs = performance.now() - started;
    // Let the resize observer run before checking the post-layout strip.
    // The last document was revealed at the old width, before the dock opened.
    const tail = documents.at(-1);
    left.hide();
    await frame();
    await frame();
    pane.activateItem(tail.editor, { activatePane: true });
    await frame();
    const wide = checkSelectedTab(bar, tail.editor);
    left.show();
    await frame();
    await frame();
    assert.ok(checkSelectedTab(bar, tail.editor) < wide);
    checkDocument(tail);
    // Establish a settled reference position before alternating widths.
    pane.activateItem(notebookItem, { activatePane: true });
    await frame();
    await frame();
    const port = view.cellsContainer;
    const offset = () =>
      selected().element.getBoundingClientRect().top - port.getBoundingClientRect().top;
    const anchor = offset(),
      top = port.scrollTop;
    assert.ok(top > 0);
    pane.activateItem(last.editor, { activatePane: true });
    await frame();
    let maxScrollDriftPx = 0;
    const returns = [];
    for (let i = 0; i < 6; i++) {
      if (i % 2) left.hide();
      else left.show();
      await frame();
      const start = performance.now();
      pane.activateItem(notebookItem, { activatePane: true });
      for (let n = 0; n < 2; n++) {
        await frame();
        const cell = selected();
        assert.equal(notebookItem.activeCellIndex, activeIndex);
        assert.ok(
          cell?.editor && cell.element.checkVisibility(visibility),
          "Blank active notebook cell",
        );
        const line = cell.editorElement.querySelector('.line[data-screen-row="0"]');
        assert.ok(
          line?.textContent.includes("value = " + activeIndex) && line.checkVisibility(visibility),
        );
        const rect = line.getBoundingClientRect(),
          bounds = port.getBoundingClientRect();
        assert.ok(rect.bottom > bounds.top && rect.top < bounds.bottom, "Missing notebook anchor");
        maxScrollDriftPx = Math.max(
          maxScrollDriftPx,
          Math.abs(top - port.scrollTop),
          Math.abs(anchor - offset()),
        );
        if (!n) returns.push(performance.now() - start);
      }
      pane.activateItem(documents[i].editor, { activatePane: true });
      await frame();
      checkDocument(documents[i]);
    }
    assert.ok(maxScrollDriftPx <= 1, "Notebook scroll drift of " + maxScrollDriftPx + "px");
    console.log(
      "LUMINE_PERF=" +
        JSON.stringify({
          scenario: "panels",
          parameters: { ...parameters, notebookReturns: returns.length, gitHost: "worker" },
          metrics: {
            activationP95Ms: timing.activationMs.p95,
            frameP95Ms: timing.frameIntervalMs.p95,
            maxFrameGapMs: timing.frameIntervalMs.max,
            frameOver33msCount: timing.over33ms,
            readyP95Ms: timing.readyMs.p95,
            firstReadyMs: Math.round(ready[0] * 10) / 10,
            secondReadyMs: Math.round(ready[1] * 10) / 10,
            readyMaxMs: timing.readyMs.max,
            openHeadingsMs: Math.round(openHeadingsMs * 10) / 10,
            headingsMs: Math.round(headingsMs * 10) / 10,
            maxScrollDriftPx,
            notebookMaxMs: Math.round(Math.max(...returns) * 10) / 10,
          },
        }),
    );
  },
);
