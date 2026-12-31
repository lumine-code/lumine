"use strict";

const assert = require("node:assert/strict");
const { test } = require("node:test");
const { copyableElement } = require("../../../spec/helpers/pane-item-fixtures");

function createProgress() {
  const panel = document.createElement("section");
  panel.style.cssText = "position:relative;width:210px;height:120px";
  panel.setAttribute("aria-busy", "false");
  const content = document.createElement("div");
  content.textContent = "Existing value";
  const progress = document.createElement("span");
  progress.className = "dock-refresh-progress";
  progress.setAttribute("aria-hidden", "true");
  panel.append(content, progress);
  globalThis.attachToDOM(panel);
  const opacity = () => Number(getComputedStyle(progress).opacity);
  const setBusy = (busy) => {
    panel.setAttribute("aria-busy", String(busy));
    opacity(); // Flush the new state before inspecting the transition.
  };
  return { panel, content, progress, opacity, setBusy };
}

function opacityTransition(progress) {
  const transition = progress.getAnimations().find((a) => a.transitionProperty === "opacity");
  assert.ok(transition, "Expected an opacity transition");
  transition.pause();
  return transition;
}

test("the base spinner keeps its dimensions without decoding an animated image", () => {
  const reduced = matchMedia("(prefers-reduced-motion: reduce)").matches;
  for (const [size, pixels] of [
    ["tiny", 16],
    ["small", 32],
    ["medium", 48],
    ["large", 64],
  ]) {
    const port = document.createElement("div");
    port.style.cssText = `width:${pixels}px;height:${pixels}px;overflow:auto`;
    const spinner = document.createElement("span");
    spinner.className = "loading-spinner-" + size;
    port.append(spinner);
    globalThis.attachToDOM(port);
    assert.ok(!getComputedStyle(spinner).backgroundImage.includes("url("));
    const ring = () => getComputedStyle(spinner, "::before");
    assert.ok(parseFloat(ring().borderTopWidth) > 0);
    assert.equal(ring().animationName, reduced ? "none" : "dock-loading-spin");
    if (!reduced) {
      assert.equal(ring().animationDelay, "0.2s");
      spinner.dataset.loadingReady = "";
      assert.equal(ring().animationDelay, "0s");
      const rotation = spinner
        .getAnimations({ subtree: true })
        .find((a) => a.animationName === "dock-loading-spin");
      rotation.pause();
      rotation.currentTime = 137.5;
    }
    assert.deepEqual(
      [spinner.offsetWidth, spinner.offsetHeight, port.scrollWidth, port.scrollHeight],
      Array(4).fill(pixels),
    );
  }
});

test("retained tabs and closed docks stop their rings without hiding the restoration placeholder", () => {
  const reduced = matchMedia("(prefers-reduced-motion: reduce)").matches;
  const { workspace } = lumine;
  globalThis.attachToDOM(workspace.getElement());
  const dock = workspace.getBottomDock();
  const item = copyableElement("div", ["bottom"]);
  item.getDefaultLocation = () => "bottom";
  item.getURI = () => "dock-spec://progress";
  const { panel, progress, setBusy } = createProgress();
  const loading = lumine.views.createDockLoadingView({ message: "Fetching" });
  const spinner = document.createElement("span");
  spinner.className = "loading-spinner-small";
  panel.append(loading, spinner);
  item.append(panel);
  workspace.showDockItem(item);
  const wrapper = item.closest(".lumine-dock-content-wrapper");
  assert.ok(wrapper && !wrapper.inert);
  setBusy(true);
  const icon = loading.querySelector(".dock-loading-icon");
  const states = (active) => {
    const name = active && !reduced ? "dock-loading-spin" : "none";
    assert.equal(getComputedStyle(icon, "::after").animationName, name);
    for (const el of [progress, spinner])
      assert.equal(getComputedStyle(el, "::before").animationName, name);
    const running = panel
      .getAnimations({ subtree: true })
      .filter((a) => a.animationName === "dock-loading-spin");
    assert.equal(running.length, active && !reduced ? 3 : 0);
  };
  states(true);
  if (!reduced) {
    assert.equal(getComputedStyle(icon, "::after").animationDelay, "0.2s");
    assert.equal(getComputedStyle(progress, "::before").animationDelay, "0.2s");
    loading.dataset.loadingReady = "";
    assert.equal(getComputedStyle(icon, "::after").animationDelay, "0s");
  }
  panel.setAttribute("data-pane-layout-inactive", "");
  states(false);
  dock.hide();
  assert.ok(wrapper.inert);
  panel.removeAttribute("data-pane-layout-inactive");
  states(false);
  const placeholder = lumine.views.createDockLoadingView({ message: "Restoring" });
  wrapper.after(placeholder);
  assert.equal(
    getComputedStyle(placeholder.querySelector(".dock-loading-icon"), "::after").animationName,
    reduced ? "none" : "dock-loading-spin",
  );
  placeholder.remove();
  dock.show();
  states(true);
});

test("a short refresh never reveals progress or shifts the existing content", () => {
  const { content, progress, opacity, setBusy } = createProgress();
  const geometry = content.getBoundingClientRect().toJSON();
  assert.equal(opacity(), 0);
  assert.equal(getComputedStyle(progress).pointerEvents, "none");
  setBusy(true);
  const entering = opacityTransition(progress);
  entering.currentTime = 199;
  assert.equal(opacity(), 0);
  setBusy(false);
  assert.equal(opacity(), 0);
  assert.equal(getComputedStyle(progress).visibility, "hidden");
  assert.deepEqual(content.getBoundingClientRect().toJSON(), geometry);
});

test("refresh progress fades out without holding a result or flashing on the next request", () => {
  const { panel, content, progress, opacity, setBusy } = createProgress();
  assert.equal(opacity(), 0);
  setBusy(true);
  const entering = opacityTransition(progress);
  entering.finish();
  assert.equal(opacity(), 1);
  content.textContent = "New value";
  setBusy(false);
  const leaving = opacityTransition(progress);
  leaving.currentTime = 159;
  assert.equal(opacity(), 1);
  assert.equal(panel.getAttribute("aria-busy"), "false");
  assert.equal(content.textContent, "New value");
  setBusy(true);
  assert.equal(opacity(), 1);
  setBusy(false);
  opacityTransition(progress).finish();
  assert.equal(opacity(), 0);
});
