const { it, afterEach } = require("node:test");
const assert = require("node:assert/strict");
const {
  saveWindowSplash,
  readWindowSplash,
  showWindowSplash,
  removeWindowSplash,
} = require("../../../src/app/renderer/window-splash");

function presentation(value) {
  const entries = new Map([["lumine:window-splash", value]]);
  return {
    getComputedStyle: window.getComputedStyle.bind(window),
    localStorage: {
      getItem: (key) => entries.get(key) ?? null,
      setItem: (key, data) => entries.set(key, data),
    },
  };
}

afterEach(() => {
  removeWindowSplash(document);
  document.documentElement.style.removeProperty("background-color");
});

it("reuses the window's themed bars and dock bounds without any pane content", () => {
  const host = presentation();
  const workspace = lumine.workspace.getElement();
  workspace.style.cssText =
    "position:fixed;inset:0;background-color:rgb(10,20,30);--tool-panel-border-color:rgb(40,50,60)";
  workspace.panelContainers.header.style.height = "36px";
  workspace.panelContainers.footer.style.height = "28px";
  attachToDOM(workspace);
  lumine.workspace.getLeftDock().setState({ visible: true, size: 195 });
  lumine.workspace.getRightDock().setState({ visible: true, size: 125 });
  lumine.workspace.getBottomDock().setState({ visible: true, size: 120 });
  saveWindowSplash(host, workspace);
  const layout = readWindowSplash(host);
  assert.equal(document.documentElement.style.backgroundColor, layout.background);
  showWindowSplash(document, layout);
  const splash = document.getElementById("lumine-window-splash");
  assert.equal(splash.textContent, "");
  assert.equal(splash.getAttribute("aria-hidden"), "true");
  assert.equal(getComputedStyle(splash).backgroundColor, "rgb(10, 20, 30)");
  const [header, footer, left, right, bottom] = splash.children;
  assert.equal(getComputedStyle(left).borderRightColor, "rgb(40, 50, 60)");
  for (const [part, location] of [
    [header, "header"],
    [footer, "footer"],
    [left, "left"],
    [right, "right"],
    [bottom, "bottom"],
  ]) {
    assert.deepEqual(
      part.getBoundingClientRect().toJSON(),
      workspace.panelContainers[location].getBoundingClientRect().toJSON(),
      location,
    );
  }
});

it("caps the cached docks when the window opens on a smaller display", () => {
  const host = presentation(
    JSON.stringify({
      background: "black",
      header: 34,
      footer: 26,
      left: 5000,
      right: 5000,
      bottom: 5000,
    }),
  );
  showWindowSplash(document, readWindowSplash(host));
  const [, , left, right, bottom] = document.getElementById("lumine-window-splash").children;
  assert.equal(left.offsetWidth, Math.round(innerWidth * 0.33));
  assert.equal(right.offsetWidth, left.offsetWidth);
  assert.equal(bottom.offsetHeight, Math.round((innerHeight - 60) / 2));
});

it("ignores stale geometry on reset and tolerates missing or corrupt startup data", () => {
  for (const value of [null, "{", JSON.stringify({ background: "black", left: 240 })]) {
    showWindowSplash(document, readWindowSplash(presentation(value)), { clearWindowState: true });
    assert.equal(document.getElementById("lumine-window-splash").childElementCount, 0);
    removeWindowSplash(document);
    assert.equal(document.getElementById("lumine-window-splash"), null);
  }
});
