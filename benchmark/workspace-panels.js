"use strict";

// Run in a freshly launched development window with the whole package set.
// The project and its session live in the disposable drive.js profile.
const fs = require("node:fs");
const path = require("node:path");
const { execFileSync } = require("node:child_process");
const { parseArgs } = require("node:util");
const { setTimeout: delay } = require("node:timers/promises");
const { connect } = require("../script/drive");

const panels = [
  "tree-view",
  "navigation-panel",
  "outline-view",
  "hierarchy-view",
  "metadata",
  "documentation-view",
  "git-panel",
  "github-panel",
  "jupyter-watches",
  "jupyter-variables",
  "jupyter-inspector",
  "jupyter-repl/output-area",
  "jupyter-monitor",
  "diagnostics",
  "notifications/log",
  "tasks",
];

function fixture(home) {
  const project = fs.mkdtempSync(path.join(home, "panel-project-"));
  const gitConfig = project + ".gitconfig";
  fs.writeFileSync(gitConfig, "", { flag: "wx" });
  const env = { ...process.env };
  for (const key of Object.keys(env)) if (/^GIT_/i.test(key)) delete env[key];
  execFileSync("git", ["init", "--quiet", "--initial-branch=main"], {
    cwd: project,
    env: {
      ...env,
      GIT_CONFIG_GLOBAL: gitConfig,
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_TERMINAL_PROMPT: "0",
    },
    timeout: 30000,
    windowsHide: true,
  });
  for (let i = 0; i < 280; i++)
    fs.writeFileSync(path.join(project, "module-" + i + ".txt"), String(i));
  const files = ["js", "py", "ipy", "dat", "py", "js"].map((extension, index) => {
    const lines = [];
    if (extension === "dat") lines.push("+prog sofimshc", "head Grid", "syst type 3d");
    for (let i = 0; i < 300; i++) {
      const name = "doc" + index + "_" + i;
      if (extension === "js") {
        lines.push(
          "//$// Section " + name,
          "function " + name + "(x) {",
          "  return Math.abs(x * 2) + " + i + ";",
          "}",
        );
      } else if (extension === "dat") {
        lines.push(
          "$ Section " + name,
          "spt no " + (i + 1) + " x " + i + " y 0 z 0",
          "spt no " + (i + 401) + " x " + i + " y 1 z 0",
          "",
        );
      } else {
        lines.push("# Section " + name, "def " + name + "(x):", "    return abs(x * 2) + " + i, "");
      }
    }
    if (extension === "dat") lines.push("end");
    const file = path.join(project, "document-" + index + "." + extension);
    fs.writeFileSync(file, lines.join("\n"));
    return file;
  });
  return { project, files };
}

// Serialized into the isolated renderer. Keep timing and first-frame
// validation together so CDP request latency cannot mask a stale first paint.
async function install(home) {
  function check(condition, message) {
    if (!condition) throw new Error("Panel benchmark: " + message);
  }
  const workspace = lumine.workspace;
  const pane = workspace.getCenter().getActivePane();
  const initialItems = pane.getItems();
  const blank = initialItems.every(
    (item) =>
      item.getURI?.() === "lumine://about" ||
      (item.isEmpty?.() && !item.getPath?.() && item.getFileState?.() === "unmodified"),
  );
  check(
    process.env.LUMINE_HOME === home && process.env.LUMINE_DISABLE_WINDOW_STATE_PERSISTENCE === "1",
    "use an isolated drive.js profile",
  );
  check(
    !window.workspacePanels &&
      blank &&
      !lumine.project.getPaths().length &&
      workspace.getCenter().getPanes().length === 1,
    "start without open files, projects or splits",
  );
  const frame = () => new Promise(requestAnimationFrame);
  const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const now = () => performance.now();
  const round = (n) => Math.round(n * 100) / 100;
  const summary = (samples) => {
    if (!samples.length) return null;
    const sorted = samples.toSorted((a, b) => a - b);
    const q = (p) => round(sorted[Math.ceil(sorted.length * p) - 1]);
    return { count: samples.length, p50: q(0.5), p95: q(0.95), max: q(1) };
  };
  const focused = () => document.hasFocus() && document.visibilityState === "visible";
  const documents = [];
  const records = [];
  const moduleFor = (name) => {
    const pkg = lumine.packages.getActivePackage(name);
    check(pkg?.mainModule, "activate " + name);
    return pkg.mainModule;
  };
  const visible = (el) =>
    el?.checkVisibility({
      visibilityProperty: true,
      opacityProperty: true,
      contentVisibilityAuto: true,
    });

  async function cadence() {
    const gaps = [];
    let before = await frame();
    for (let i = 0; i < 40; i++) {
      const next = await frame();
      gaps.push(next - before);
      before = next;
    }
    check(focused(), "window lost focus");
    return summary(gaps).p50;
  }
  async function start({ project, files }) {
    lumine.project.setPaths([project]);
    const grammars = [
      "source.js",
      "source.python",
      "source.python.ipy",
      "source.sofistik",
      "source.python",
      "source.js",
    ];
    for (const [i, file] of files.entries()) {
      const editor = await workspace.open(file, {
        opener: "text-editor",
        pending: false,
        preservePending: true,
      });
      const element = editor.getElement();
      element.focus();
      await editor.whenGrammarSettled();
      check(editor.getGrammar().scopeName === grammars[i], "wrong grammar on document " + i);
      editor.setSoftWrapped(false);
      const row = 590 + i * 20;
      editor.setCursorBufferPosition([row + 12, 9]);
      await frame();
      await frame();
      element.setScrollTop(element.component.getLineHeight() * row);
      await frame();
      await frame();
      documents.push({ editor, top: element.getScrollTop() });
    }
    await wait(800);
    return {
      type: "window",
      grammars,
      startupItems: initialItems.length,
      packages: lumine.packages.getActivePackages().length,
      themes: lumine.themes.getActiveThemeNames(),
      viewport: [innerWidth, innerHeight],
      scale: devicePixelRatio,
      electron: process.versions.electron,
      wheelGain: lumine.config.get("core.wheelScrollMultiplier"),
      editorWheelGain: documents.map(({ editor }) => editor.getWheelScrollMultiplier()),
      softWrap: documents.map(({ editor }) => editor.isSoftWrapped()),
      cadenceMs: await cadence(),
    };
  }
  function checkEditor({ editor, top }) {
    const el = editor.getElement();
    check(pane.getActiveItem() === editor && visible(el), "wrong or hidden editor");
    check(Math.abs(top - el.getScrollTop()) <= 1, "document moved on return");
    const view = el.component,
      first = view.getFirstVisibleRow(),
      last = view.getLastVisibleRow();
    check(
      first < last && first >= view.mountedTileStartRow && last < view.mountedTileEndRow,
      "uncovered rows",
    );
    const port = view.nativeScroll?.port ?? view.refs.contentViewport ?? view.refs.scrollContainer;
    const viewport = port.getBoundingClientRect();
    const middle = Math.floor((first + last) / 2);
    for (const row of [first, middle, last]) {
      const line = view.lineComponentForRow(row)?.element;
      const text = editor.screenLineForScreenRow(row).lineText;
      check(
        line?.isConnected && line.textContent === (text || " "),
        "stale text at screen row " + row,
      );
      if (row === middle) {
        const bounds = line.getBoundingClientRect();
        check(
          bounds.height > 0 &&
            bounds.top >= viewport.top - 1 &&
            bounds.bottom <= viewport.bottom + 1,
          "the middle row is outside the viewport",
        );
      }
    }
  }
  function readable({ item, dock }) {
    const root = lumine.views.getView(item);
    if (
      !root?.hasAttribute("data-active-pane-item") ||
      !dock.isContentVisible() ||
      workspace.paneForItem(item)?.getActiveItem() !== item
    )
      return false;
    const el = getComputedStyle(root).display === "contents" ? root.firstElementChild : root;
    if (!visible(el)) return false;
    const r = el.getBoundingClientRect();
    const mask = dock.getElement().querySelector(".lumine-dock-mask").getBoundingClientRect();
    return r.left < mask.right && r.right > mask.left && r.top < mask.bottom && r.bottom > mask.top;
  }

  async function preparePanels() {
    // Keep the source of the outline and navigation rows independent of
    // the requested switch count. This fixture has 300 JS functions.
    const source = documents.at(-1);
    pane.activateItem(source.editor, { activatePane: true });
    await frame();
    await frame();
    checkEditor(source);
  }
  async function open(id) {
    const before = now();
    let item;
    switch (id) {
      case "tree-view":
        item = moduleFor(id).getTreeViewInstance();
        await item.show(false, "left");
        break;
      case "navigation-panel":
        item = moduleFor(id).open({ location: "right", focus: false });
        break;
      case "outline-view":
        item = moduleFor(id).getOutlineView();
        item.show({ location: "right", focus: false });
        break;
      case "hierarchy-view":
        item = moduleFor(id).getView();
        item.show({ focus: false });
        break;
      case "metadata":
        item = await moduleFor(id).showForItem(pane.getActiveItem(), { focus: false });
        break;
      default: {
        const uri =
          id === "git-panel"
            ? "lumine-git://dock-item/git"
            : id === "github-panel"
              ? "lumine-github://dock-item/github"
              : "lumine://" + id;
        item = await workspace.open(uri, {
          activatePane: false,
          searchAllPanes: true,
          pending: false,
        });
        check(item?.getURI?.() === uri, "wrong opener for " + id);
      }
    }
    const dock = workspace.paneContainerForItem(item);
    check(dock && dock !== workspace.getCenter(), "no dock for " + id);
    const record = { id, item, dock };
    // Opening without taking focus can add the first item to a closed
    // dock. Exercise the same presentation as its package's Show command.
    if (!dock.isVisibilityRequested() || workspace.paneForItem(item).getActiveItem() !== item)
      workspace.showDockItem(item, { focus: false });
    records.push(record);
    const actionMs = round(now() - before);
    let frames = 0;
    do {
      await frame();
      frames++;
    } while (!readable(record) && frames < 120);
    check(readable(record), "hidden panel " + id);
    const shellMs = round(now() - before);
    await wait(180);
    check(readable(record), "panel disappeared " + id);
    return { type: "panel", id, dock: dock.getLocation(), actionMs, shellMs, frames };
  }
  function show({ item, dock }) {
    if (!dock.isContentVisible()) dock.show();
    workspace.paneForItem(item).activateItem(item);
  }
  let wheel;
  async function point() {
    const record = records.at(-1),
      root = lumine.views.getView(record.item);
    const candidates = [
      root,
      ...root.querySelectorAll(
        "[data-lumine-scroll-navigation],[data-scrollbar],[data-scroll-wheel],.lumine-scrollport,.native-key-bindings",
      ),
    ];
    for (const port of candidates) {
      if (
        !visible(port) ||
        port.clientHeight < 24 ||
        port.scrollHeight - port.clientHeight < 40 ||
        !["auto", "scroll"].includes(getComputedStyle(port).overflowY)
      )
        continue;
      const rect = port.getBoundingClientRect();
      const x = Math.round(rect.left + rect.width / 2),
        y = Math.round(rect.top + rect.height / 2);
      if (!port.contains(document.elementFromPoint(x, y))) continue;
      port.scrollTop = 0;
      await frame();
      await frame();
      const sample = (wheel = {
        port,
        record,
        document: documents.find((doc) => pane.getActiveItem() === doc.editor),
        top: port.scrollTop,
        cadenceMs: await cadence(),
        frames: [],
        inputQueue: [],
        changes: 0,
      });
      sample.onWheel = (event) => {
        if (!event.isTrusted) return;
        const time = now();
        sample.start ??= time;
        sample.end = time;
        sample.inputQueue.push(time - event.timeStamp);
      };
      sample.onScroll = () => {
        sample.end = now();
        sample.changes++;
      };
      port.addEventListener("wheel", sample.onWheel, { passive: true, capture: true });
      port.addEventListener("scroll", sample.onScroll, { passive: true });
      const tick = (time) => {
        if (sample !== wheel) return;
        sample.frames.push(time);
        requestAnimationFrame(tick);
      };
      requestAnimationFrame(tick);
      return { x, y };
    }
  }
  async function wheelEnd() {
    const { record, port, document, top, cadenceMs, frames, onScroll } = wheel;
    await wait(320);
    const { changes, inputQueue, onWheel, start, end } = wheel;
    wheel = null;
    port.removeEventListener("wheel", onWheel, true);
    port.removeEventListener("scroll", onScroll);
    check(inputQueue.length > 0, "missing wheel events for " + record.id);
    const active = frames.filter((time) => time >= start - cadenceMs && time <= end + cadenceMs);
    const intervals = active.slice(1).map((time, index) => time - active[index]);
    const before = port.scrollTop;
    check(before > top, "stationary wheel on " + record.id);
    if (document) checkEditor(document);
    record.dock.hide();
    await frame();
    await frame();
    show(record);
    await frame();
    const first = port.scrollTop;
    await frame();
    await frame();
    check(readable(record) && port.isConnected, "lost port on " + record.id);
    return {
      cadenceMs,
      changes,
      inputQueueMs: summary(inputQueue),
      frameMs: summary(intervals),
      missed: missedFrames(intervals, cadenceMs),
      displacement: round(before - top),
      firstDrift: round(first - before),
      finalDrift: round(port.scrollTop - before),
    };
  }
  function missedFrames(intervals, cadenceMs) {
    return intervals.reduce((sum, t) => sum + Math.max(0, Math.round(t / cadenceMs) - 1), 0);
  }
  async function transitions(mode, count, includeSamples) {
    const docks = [workspace.getLeftDock(), workspace.getRightDock(), workspace.getBottomDock()];
    const open = mode === "open" || mode === "mixed";
    for (const dock of docks) {
      if (open) show(records.find((r) => r.dock === dock));
      else dock.hide();
    }
    pane.activateItem(documents.at(-1).editor, { activatePane: true });
    documents.at(-1).editor.getElement().focus();
    await wait(300);
    const cadenceMs = await cadence();
    const actions = [],
      samples = [],
      ready = [],
      intervals = [];
    let previous = await frame();
    for (let i = 0; i < count; i++) {
      const current = documents[i % documents.length];
      const panel = mode === "mixed" ? records[i % records.length] : null;
      const checkFrame = () => {
        checkEditor(current);
        check(
          current.editor.getElement().contains(document.activeElement),
          "focus left the editor",
        );
        if (panel) check(readable(panel), "wrong panel on return to " + panel.id);
      };
      const start = now();
      if (panel) show(panel);
      // Separate a dock change from document activation without adding
      // layout reads (or another clock read in the default pass).
      const panelMs = panel && includeSamples ? now() - start : 0;
      pane.activateItem(current.editor, { activatePane: true });
      actions.push(now() - start);
      const next = await frame();
      checkFrame();
      ready.push(now() - start);
      intervals.push(next - previous);
      previous = await frame();
      checkFrame();
      intervals.push(previous - next);
      if (includeSamples) {
        samples.push({
          document: i % documents.length,
          panel: panel?.id,
          panelMs: round(panelMs),
          documentMs: round(actions[i] - panelMs),
          actionMs: round(actions[i]),
          readyMs: round(ready[i]),
          firstFrameMs: round(intervals.at(-2)),
          secondFrameMs: round(intervals.at(-1)),
        });
      }
    }
    check(focused(), "window lost focus");
    return {
      type: "tabs",
      mode,
      cadenceMs,
      actionMs: summary(actions),
      readyMs: summary(ready),
      firstCycleMs: summary(ready.slice(0, documents.length)),
      returnMs: summary(ready.slice(documents.length)),
      frameMs: summary(intervals),
      missed: missedFrames(intervals, cadenceMs),
      samples: includeSamples ? samples : undefined,
    };
  }
  window.workspacePanels = { start, preparePanels, open, point, wheelEnd, transitions };
}

async function main() {
  const { values } = parseArgs({
    options: {
      home: { type: "string" },
      port: { type: "string" },
      switches: { type: "string" },
      samples: { type: "boolean", default: false },
    },
  });
  const port = Number(values.port),
    count = Number(values.switches ?? 48);
  if (
    !values.home ||
    !Number.isInteger(port) ||
    port < 1 ||
    port > 65535 ||
    !Number.isInteger(count) ||
    count < 16 ||
    count > 1000
  )
    throw new Error(
      "Usage: node benchmark/workspace-panels.js --home DIR --port N [--switches 48] [--samples]",
    );
  const home = path.resolve(values.home);
  const client = await connect({ port, requireLoadedPage: true });
  const call = (name, ...args) =>
    client.evaluate("window.workspacePanels." + name + "(..." + JSON.stringify(args) + ")");
  const print = (value) => console.log(JSON.stringify(value));
  try {
    await client.evaluate("(" + install + ")(" + JSON.stringify(home) + ")");
    print(await call("start", fixture(home)));
    print(await call("transitions", "tabs", count, values.samples));
    await call("preparePanels");
    for (const id of panels) {
      const panel = await call("open", id);
      const point = await call("point");
      if (point) {
        for (let i = 0; i < 12; i++) {
          await client.send("Input.dispatchMouseEvent", {
            type: "mouseWheel",
            ...point,
            deltaX: 0,
            deltaY: i < 9 ? 82 : -82,
          });
          await delay(19);
        }
        panel.wheel = await call("wheelEnd");
      }
      print(panel);
    }
    for (const mode of ["open", "mixed", "hidden"])
      print(await call("transitions", mode, count, values.samples));
  } finally {
    client.close();
  }
}

main().catch((error) => {
  console.error(error.message.split("\n")[0]);
  process.exitCode = 1;
});
