const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const nativeSetTimeout = window.setTimeout.bind(window);
const nativeClearTimeout = window.clearTimeout.bind(window);

describe("The spec window renderer", () => {
  it("stays hidden after later native focus and presentation requests", async (t) => {
    if (!require("../../../../src/platform/get-window-load-settings")().offscreen)
      return t.skip("Requires an offscreen window");
    const { ipcRenderer } = require("electron");

    assert.equal(await lumine.window.isVisible(), false);
    for (const action of ["focus", "show", "showInactive", "minimize", "maximize", "unmaximize"]) {
      await ipcRenderer.invoke("lumine:window", action);
      assert.equal(await lumine.window.isVisible(), false);
    }
    await lumine.window.setFullScreen(true);
    assert.equal(await lumine.window.isVisible(), false);
    window.focus();
    await new Promise((resolve) => requestAnimationFrame(resolve));
    assert.equal(await lumine.window.isVisible(), false);
  });

  it("delivers animation frames promptly while running offscreen", async (t) => {
    if (!require("../../../../src/platform/get-window-load-settings")().offscreen)
      return t.skip("Requires an offscreen window");

    const frames = new Promise((resolve) => {
      let remaining = 5;
      const next = () => {
        if (--remaining === 0) {
          resolve();
        } else {
          requestAnimationFrame(next);
        }
      };
      requestAnimationFrame(next);
    });
    let timeoutId;
    const timeout = new Promise((resolve, reject) => {
      timeoutId = nativeSetTimeout(
        () =>
          reject(new Error("The offscreen spec window delivered fewer than five frames in 1.5s")),
        1500,
      );
    });

    try {
      await Promise.race([frames, timeout]);
    } finally {
      nativeClearTimeout(timeoutId);
    }
  });
});
