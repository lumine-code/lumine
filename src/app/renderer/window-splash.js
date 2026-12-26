"use strict";

// Each editor window has its own storage partition. Keep only the chrome's
// geometry and colors here, never document data or a copy of the workspace.
const KEY = "lumine:window-splash";
const ID = "lumine-window-splash";

function saveWindowSplash(window, workspace) {
  if (!workspace?.isConnected || !workspace.clientWidth || !workspace.clientHeight) return;
  const { header, footer, left, right, bottom } = workspace.panelContainers;
  const mask = left.querySelector(".lumine-dock-mask");
  const divider = left.querySelector(".lumine-dock-resize-handle");
  const background = window.getComputedStyle(workspace).backgroundColor;
  // The outgoing document hides its body while packages remove their styles.
  workspace.ownerDocument.documentElement.style.backgroundColor = background;
  const layout = {
    background,
    panel: mask ? window.getComputedStyle(mask).backgroundColor : background,
    border: divider ? window.getComputedStyle(divider).borderRightColor : "transparent",
    header: header.offsetHeight,
    footer: footer.offsetHeight,
    left: left.offsetWidth,
    right: right.offsetWidth,
    bottom: bottom.offsetHeight,
  };
  try {
    window.localStorage.setItem(KEY, JSON.stringify(layout));
  } catch {
    // A window can still close normally when local storage is unavailable.
  }
}

function readWindowSplash(window) {
  try {
    const storage = window.localStorage;
    const saved = JSON.parse(storage.getItem(KEY));
    if (typeof saved?.background === "string") return saved;
    return { background: storage.getItem("lumine:window-background-color") };
  } catch {
    return {};
  }
}

function showWindowSplash(document, layout, { clearWindowState } = {}) {
  const splash = document.createElement("div");
  splash.id = ID;
  splash.setAttribute("aria-hidden", "true");
  splash.style.cssText = "position:fixed;inset:0;z-index:2147483647;display:grid;overflow:hidden";
  splash.style.backgroundColor = layout.background || "var(--app-background-color, Canvas)";
  if (!clearWindowState) {
    const size = (n) => (Number.isFinite(n) && n > 0 ? n : 0);
    const header = size(layout.header);
    const footer = size(layout.footer);
    const left = size(layout.left);
    const right = size(layout.right);
    const bottom = size(layout.bottom);
    // Mirror the limits of the real docks if the window reopened smaller.
    const limit = left && right ? "33%" : "50%";
    splash.style.gridTemplateColumns = `min(${left}px, ${limit}) 1fr min(${right}px, ${limit})`;
    splash.style.gridTemplateRows = `${header}px 1fr min(${bottom}px, 50% - ${(header + footer) / 2}px) ${footer}px`;
    function part(area, edge, panel = false) {
      const element = document.createElement("div");
      element.style.gridArea = area;
      element.style[edge] = "1px solid";
      element.style.borderColor = layout.border;
      if (panel) element.style.backgroundColor = layout.panel;
      splash.append(element);
      return element;
    }
    if (header) part("1 / 1 / 2 / 4", "borderBottom").style.webkitAppRegion = "drag";
    if (footer) part("4 / 1 / 5 / 4", "borderTop");
    if (left) part("2 / 1 / 4 / 2", "borderRight", true);
    if (right) part("2 / 3 / 4 / 4", "borderLeft", true);
    if (bottom) part("3 / 2 / 4 / 3", "borderTop", true);
  }
  document.body.append(splash);
}

function removeWindowSplash(document) {
  document.getElementById?.(ID)?.remove();
}

module.exports = { saveWindowSplash, readWindowSplash, showWindowSplash, removeWindowSplash };
