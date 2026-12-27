"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const path = require("node:path");
const { execFile } = require("node:child_process");
const { promisify } = require("node:util");
const run = promisify(execFile);
const frame = () => new Promise(requestAnimationFrame);

async function fixture() {
  const parent = await fs.realpath(globalThis.createTempDirectory("workspace-lifetime-"));
  const root = path.join(parent, "project");
  const other = path.join(parent, "other");
  await Promise.all([fs.mkdir(root), fs.mkdir(other)]);
  const env = { ...process.env };
  for (const key of Object.keys(env)) if (/^GIT_/i.test(key)) delete env[key];
  const config = path.join(parent, "gitconfig");
  await fs.writeFile(config, "");
  Object.assign(env, {
    GIT_CONFIG_GLOBAL: config,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_TERMINAL_PROMPT: "0",
  });
  const git = (...args) =>
    run(
      lumine.config.get("git.path") || "git",
      [
        "-c",
        "user.name=Workspace test",
        "-c",
        "user.email=test@example.invalid",
        "-c",
        "core.autocrlf=false",
        ...args,
      ],
      { cwd: root, env, windowsHide: true, timeout: 30000 },
    );
  const files = Array.from({ length: 6 }, (_, i) =>
    path.join(i % 2 ? root : other, "file-" + i + ".js"),
  );
  await Promise.all(
    files.map((file, i) =>
      fs.writeFile(
        file,
        Array.from({ length: 800 }, (_, n) => "const doc" + i + "_" + n + " = " + n + ";").join(
          "\n",
        ),
      ),
    ),
  );
  await git("init", "-q", "--initial-branch=main");
  await git("add", "--", ".");
  await git("commit", "-qm", "Initial files");
  await git("branch", "alternate");
  return { root, other, files, git };
}

function childCount() {
  return process.getActiveResourcesInfo().filter((type) => type === "ProcessWrap").length;
}

function counters() {
  return {
    editors: lumine.workspace.getTextEditors().length,
    buffers: lumine.project.getBuffers().length,
    watchers: [...lumine.fileWatchClient.handles.values()].filter((h) => !h.isDisposed).length,
    repositories: lumine.repositories.getRepositories().length,
    workers: lumine.grammars.syntaxWorkerService?.sessions.size ?? 0,
    processes: childCount(),
    elements: document.getElementsByTagName("*").length,
    heap: process.memoryUsage().heapUsed,
  };
}

async function cycle(index, { root, other, files, git }, refs) {
  const { workspace, project, packages, repositories } = lumine;
  project.setPaths(index % 2 ? [root, other] : [other, root]);
  const editors = [];
  const pane = workspace.getActivePane();
  const dock = workspace.getBottomDock();
  const panel = {
    element: document.createElement("section"),
    getTitle: () => "Status",
    getDefaultLocation: () => "bottom",
  };
  try {
    await packages.activatePackage("line-ending");
    for (const file of files) {
      const editor = await workspace.open(file);
      editors.push(editor);
      refs?.push(
        new WeakRef(editor),
        new WeakRef(editor.getBuffer()),
        new WeakRef(editor.getElement()),
      );
      editor.getElement().setUpdatedSynchronously(false);
      await editor.getBuffer().getFileWatchStartPromise();
      await editor.whenGrammarSettled();
      if (lumine.grammars.syntaxExecution === "worker")
        assert.equal(editor.getBuffer().getLanguageMode().asynchronousSyntax, true);
    }
    const repo = await repositories.resolveForPath(root, { refresh: false });
    assert.ok(repo, "Expected a repository for the project");
    await repo.refreshStatusSnapshot();
    const branch = index % 2 ? "main" : "alternate";
    await git("switch", "--quiet", branch);
    await repo.refreshStatusSnapshot();
    assert.equal(repo.getShortHead(), branch);
    dock.getActivePane().activateItem(panel);
    pane.activate();
    for (const i of [1, 3, 4, 0, 2, 5, 0]) {
      const editor = editors[i];
      pane.activateItem(editor, { activatePane: true });
      dock.toggle();
      await frame();
      const element = editor.getElement();
      element.setScrollTop(Math.round(element.getMaxScrollTop() * 0.4));
      await frame();
      assert.equal(workspace.getActiveTextEditor(), editor);
      const row = editor.getFirstVisibleScreenRow();
      assert.ok(row > 0, "Expected a scrolled editor");
      const line = element.querySelector('.line[data-screen-row="' + row + '"]');
      assert.ok(
        line?.textContent.startsWith("const doc" + i + "_" + row + " "),
        "An empty or stale document was presented",
      );
    }
    const target = editors[1];
    target.setTextInBufferRange(
      [
        [0, 0],
        [0, 0],
      ],
      "// pending\n",
    );
    assert.ok(target.getText().startsWith("// pending"));
    target.undo();
    assert.ok(target.getText().startsWith("const doc1_0 "));
    await target.save();
    assert.equal(await fs.readFile(files[1], "utf8"), target.getText());
  } finally {
    dock.hide();
    dock.getActivePane().removeItem(panel);
    for (const editor of editors) editor.destroy();
    if (packages.isPackageLoaded("line-ending"))
      await packages.unloadPackage("line-ending", { serialize: false });
    project.setPaths([]);
    await lumine.fileWatchClient.settlePendingTeardown();
  }
}

async function exercise(cycles, observe) {
  const { workspace, packages } = lumine;
  const view = workspace.getElement();
  view.style.cssText = "position:fixed;left:0;top:0;width:990px;height:610px";
  globalThis.attachToDOM(view);
  const files = await fixture();
  await packages.activatePackage("tabs");
  await packages.activatePackage("language-javascript");
  const original = lumine.project.getPaths();
  const initial = counters();
  let peakHeap = initial.heap;
  let latest;
  const durations = [];
  try {
    for (let i = 0; i < cycles; i++) {
      const start = performance.now();
      const refs = observe ? [] : null;
      await cycle(i, files, refs);
      await frame();
      await frame();
      await globalThis.conditionPromise(
        () => lumine.repositories.getRepositories().length <= initial.repositories,
        "release repositories",
      );
      await lumine.fileWatchClient.settlePendingTeardown();
      // A Git child can close just after its final response was delivered.
      await globalThis.conditionPromise(
        () => childCount() <= initial.processes,
        "close Git children",
        15000,
        20,
      );
      const state = counters();
      const elapsedMs = performance.now() - start;
      peakHeap = Math.max(peakHeap, state.heap);
      durations.push(elapsedMs);
      latest = state;
      console.log("WORKSPACE_CYCLE=" + JSON.stringify({ cycle: i + 1, elapsedMs, state }));
      for (const field of [
        "editors",
        "buffers",
        "watchers",
        "repositories",
        "workers",
        "processes",
      ])
        assert.ok(
          state[field] <= initial[field],
          field +
            " retained after cycle " +
            (i + 1) +
            ": " +
            state[field] +
            " vs " +
            initial[field],
        );
      assert.equal(packages.isPackageLoaded("line-ending"), false);
      if (observe) await observe(i, state, refs);
    }
  } finally {
    lumine.project.setPaths(original);
  }
  durations.sort((a, b) => a - b);
  return {
    scenario: "workspace-lifecycle",
    parameters: {
      cycles,
      documents: files.files.length,
      roots: 2,
      syntax: lumine.grammars.syntaxExecution,
    },
    metrics: {
      cycleMedianMs: durations[Math.floor((cycles - 1) / 2)],
      slowestCycleMs: durations.at(-1),
      peakSampledHeapBytes: peakHeap,
      additionalElementCount: Math.max(0, latest.elements - initial.elements),
      additionalProcessCount: Math.max(0, latest.processes - initial.processes),
      retainedWatcherCount: Math.max(0, latest.watchers - initial.watchers),
      retainedBufferCount: Math.max(0, latest.buffers - initial.buffers),
    },
  };
}

module.exports = { exercise };
