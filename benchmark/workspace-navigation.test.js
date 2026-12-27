"use strict";

const assert = require("node:assert/strict");
const path = require("node:path");
const { test } = require("node:test");
const { navigationTiming } = require("./helpers/navigation-timing");

const frame = () => new Promise(requestAnimationFrame);
const round = (ms) => Math.round(ms * 100) / 100;

const visibility = { contentVisibilityAuto: true, opacityProperty: true, visibilityProperty: true };

// Only the first six tabs need editor models. The other pane items put real
// pressure on title disambiguation, style invalidation and horizontal layout.
function paneItem(id, location = "center") {
  const element = document.createElement("section");
  const file = path.join(__dirname, "folders", String(id), "index.js");
  element.textContent = "Panel " + id;
  return {
    element,
    canCopy: () => false,
    getPath: () => file,
    getTitle: () => "index.js",
    getLongTitle: () => file,
    getDefaultLocation: () => location,
  };
}

function checkFrame(pane, bar, document) {
  const { editor, element, token, top } = document;
  assert.ok(pane.getActiveItem() === editor, "The model changed during activation");
  assert.ok(bar.activeTab?.item === editor, "The tab bar is showing another item");
  assert.ok(element.isConnected && element.checkVisibility(visibility));
  const active = pane.getElement().itemViews.querySelectorAll(":scope > [data-active-pane-item]");
  assert.ok(active.length === 1 && active[0] === element, "Expected exactly one current view");
  assert.ok(Math.abs(element.getScrollTop() - top) <= 1, "The document lost its scroll position");
  const first = editor.getFirstVisibleScreenRow();
  const last = editor.getLastVisibleScreenRow();
  assert.ok(last > first, "Empty document viewport");
  const visible = new Set();
  for (const line of element.querySelectorAll(".line[data-screen-row]")) {
    const row = Number(line.dataset.screenRow);
    if (row < first || row > last) continue;
    const text = line.textContent;
    assert.ok(text.startsWith(token) && text.endsWith("end" + row), "Stale row " + row);
    visible.add(row);
  }
  assert.equal(visible.size, last - first + 1, "Missing document rows");
}

function checkDock(dock) {
  const item = dock.getActivePane().getActiveItem();
  // Side masks keep an invisible strip for the toggle. The bottom mask
  // instead clips its still-mounted content to zero height.
  const mask = dock.getElement().querySelector(".lumine-dock-mask");
  const { width, height } = mask.getBoundingClientRect();
  assert.equal(
    width > 0 && height > 0 && mask.checkVisibility(visibility),
    dock.isContentVisible(),
  );
  if (dock.isContentVisible()) assert.ok(item.element.checkVisibility(visibility));
}

async function makeDocument(pane, index) {
  const editor = lumine.workspace.buildTextEditor({ autoHeight: false, softWrapped: false });
  const token = "DOC" + index + "·";
  const prefix = token + "const label = 'naïve 😀'; " + "x".repeat(34);
  editor.setText(Array.from({ length: 60000 }, (_, row) => prefix + " end" + row).join("\n"));
  const element = editor.getElement();
  element.setUpdatedSynchronously(false);
  pane.activateItem(editor, { activatePane: true });
  await frame();
  assert.ok(element.querySelector(".line:not(.dummy)")?.textContent?.startsWith(token));
  await frame();
  element.setScrollTop(Math.round((0.08 + index * 0.14) * element.getMaxScrollTop()));
  await frame();
  await frame();
  const top = element.getScrollTop();
  assert.ok(top > 0);
  return { editor, element, token, top };
}

test(
  "navigate editors, reposition text and toggle docks in one workspace",
  { timeout: 240000 },
  async (t) => {
    const workspace = lumine.workspace;
    lumine.config.set("editor.softWrap", false);
    lumine.config.set("theme.mode", "dark");
    lumine.config.set("theme.dark", ["one-night-ui", "one-night-syntax"]);
    const view = workspace.getElement();
    view.style.cssText = "position:fixed;left:0;top:0;width:990px;height:610px";
    globalThis.attachToDOM(view);
    lumine.packages.loadPackage("one-theme");
    await lumine.themes.activateThemes();
    t.after(() => lumine.themes.deactivateThemes());
    assert.ok(lumine.themes.getActiveThemes().some((theme) => theme.name === "one-night-ui"));

    const pane = workspace.getActivePane();
    const tabs = await lumine.packages.activatePackage("tabs");
    const bar = tabs.mainModule.tabBarViews.get(pane);
    const documents = [];
    for (let i = 0; i < 6; i++) documents.push(await makeDocument(pane, i));

    const left = workspace.getLeftDock();
    const bottom = workspace.getBottomDock();
    left.getActivePane().activateItem(paneItem("side", "left"));
    bottom.getActivePane().activateItem(paneItem("footer", "bottom"));
    left.hide();
    bottom.hide();
    pane.activate();

    const sizes = [6, 180, 600];
    const metrics = {};
    for (const count of sizes) {
      const start = performance.now();
      const previous = pane.getItems().length;
      for (let i = previous; i < count; i++) pane.addItem(paneItem(i), { index: i });
      const addMs = performance.now() - start;
      await frame();
      await frame();
      assert.equal(pane.getItems().length, count);
      assert.equal(bar.getTabs().length, count);

      const activation = [],
        ready = [],
        intervals = [];
      let last = await frame();
      for (let i = 0; i < 60; i++) {
        const current = documents[(i * 5 + 2) % documents.length];
        const begin = performance.now();
        pane.activateItem(current.editor, { activatePane: true });
        activation.push(performance.now() - begin);
        if (i % 5 === 0) left.toggle();
        if (i % 7 === 0) bottom.toggle();
        if (i % 3 === 0) {
          current.element.setScrollTop(current.top + (i % 2 === 0 ? 37 : -31));
          current.top = current.element.getScrollTop();
        }
        const next = await frame();
        intervals.push(next - last);
        last = next;
        checkFrame(pane, bar, current);
        checkDock(left);
        checkDock(bottom);
        // The animation timestamp can precede this action. Read the clock
        // after checking the actual DOM in the first callback instead.
        ready.push(performance.now() - begin);
        if (i % documents.length === documents.length - 1) {
          const settled = await frame();
          intervals.push(settled - last);
          checkFrame(pane, bar, current);
          checkDock(left);
          checkDock(bottom);
          last = await frame();
        }
      }
      left.hide();
      bottom.hide();
      await frame();
      const measurement = {
        tabs: count,
        added: count - previous,
        addMs: round(addMs),
        transitions: activation.length,
        frames: intervals.length,
        ...navigationTiming(activation, intervals, ready),
      };
      console.log("WORKSPACE_NAVIGATION=" + JSON.stringify(measurement));
      metrics["tabs" + count + "ActivationP95Ms"] = measurement.activationMs.p95;
      metrics["tabs" + count + "ActivationOver33msCount"] = measurement.activationOver33ms;
      metrics["tabs" + count + "FrameP95Ms"] = measurement.frameIntervalMs.p95;
      metrics["tabs" + count + "FrameMaxMs"] = measurement.frameIntervalMs.max;
      metrics["tabs" + count + "FrameOver33msCount"] = measurement.over33ms;
      metrics["tabs" + count + "ReadyP95Ms"] = measurement.readyMs.p95;
      metrics["tabs" + count + "ReadyMaxMs"] = measurement.readyMs.max;
    }
    console.log(
      "LUMINE_PERF=" +
        JSON.stringify({
          scenario: "navigation",
          parameters: {
            editorCount: documents.length,
            rowsPerEditor: 60000,
            transitionsPerSize: 60,
            framesPerSize: 70,
          },
          metrics,
        }),
    );
  },
);
