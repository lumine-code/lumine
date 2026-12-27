"use strict";

const assert = require("node:assert/strict");
const { test } = require("node:test");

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
