const fs = require("node:fs");
const path = require("node:path");
const { EventEmitter } = require("node:events");
const createStartupWindow = require("../static/startup-window");

describe("Startup window", () => {
  let ipcRenderer, startupWindow, temporaryTemplate, frames;

  beforeEach(() => {
    temporaryTemplate = null;
    if (!document.getElementById("startup-window-template")) {
      const html = fs.readFileSync(path.join(__dirname, "../static/index.html"), "utf8");
      const assets = new DOMParser().parseFromString(html, "text/html");
      temporaryTemplate = document.importNode(
        assets.getElementById("startup-window-template"),
        true,
      );
      document.body.append(temporaryTemplate);
    }

    ipcRenderer = new EventEmitter();
    ipcRenderer.invoke = jasmine.createSpy().and.resolveTo({ maximized: false, fullScreen: false });
    ipcRenderer.send = jasmine.createSpy();
    frames = [];
    spyOn(window, "requestAnimationFrame").and.callFake((callback) => frames.push(callback));
    spyOn(window, "cancelAnimationFrame");
    startupWindow = createStartupWindow(ipcRenderer, { appName: "Lumine" }, { addMarker() {} });
  });

  afterEach(() => {
    startupWindow.fail();
    temporaryTemplate?.remove();
  });

  async function showUntilPaint() {
    const showing = startupWindow.show();
    await Promise.resolve();
    await Promise.resolve();
    expect(ipcRenderer.invoke).toHaveBeenCalledWith("lumine:window", "show");
    return { showing };
  }

  it("closes before the editor starts even if the compositor has yet to render", async () => {
    const { showing } = await showUntilPaint();
    document.querySelector("#startup-window .startup-close").click();
    expect(ipcRenderer.invoke).toHaveBeenCalledWith("lumine:window", "close");

    ipcRenderer.emit("prepare-to-unload", null, { id: "close-before-editor" });
    await showing;

    expect(ipcRenderer.send).toHaveBeenCalledOnceWith("did-prepare-to-unload", {
      id: "close-before-editor",
      approved: true,
    });
    expect(startupWindow.cancelled).toBe(true);
    expect(document.getElementById("startup-window")).toBeNull();
  });

  it("hands a close during restoration to the editor and honors its veto", async () => {
    const { showing } = await showUntilPaint();
    frames.shift()();
    frames.shift()();
    await showing;
    startupWindow.beginEditorStartup();

    const request = { id: "close-during-editor-startup" };
    ipcRenderer.emit("prepare-to-unload", null, request);
    expect(ipcRenderer.send).not.toHaveBeenCalled();
    const prepareEditorToUnload = jasmine.createSpy().and.resolveTo(false);
    await startupWindow.finish(prepareEditorToUnload);

    expect(prepareEditorToUnload).toHaveBeenCalledOnceWith(request);
    expect(ipcRenderer.send).toHaveBeenCalledOnceWith("did-prepare-to-unload", {
      id: request.id,
      approved: false,
    });
    expect(startupWindow.cancelled).toBe(false);
    expect(ipcRenderer.listenerCount("prepare-to-unload")).toBe(0);
    expect(document.getElementById("startup-window")).toBeNull();
  });
});
