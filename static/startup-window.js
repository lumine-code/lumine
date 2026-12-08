const { clearTimeout, setTimeout } = require("node:timers");

function waitForFrame(signal) {
  if (signal.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    let frame;
    const done = () => {
      signal.removeEventListener("abort", done);
      window.cancelAnimationFrame(frame);
      clearTimeout(timeout);
      resolve();
    };
    // Let Chromium render one frame, and keep starting if the window was
    // minimized or occluded before the compositor could run.
    const timeout = setTimeout(done, 75);
    signal.addEventListener("abort", done, { once: true });
    frame = window.requestAnimationFrame(() => {
      frame = window.requestAnimationFrame(done);
    });
  });
}

module.exports = function createStartupWindow(ipcRenderer, settings, startupTime) {
  const chrome = document
    .getElementById("startup-window-template")
    .content.firstElementChild.cloneNode(true);
  const chromeLifetime = new AbortController();
  const invokeWindow = (action) => ipcRenderer.invoke("lumine:window", action);
  const maximize = chrome.querySelector(".startup-maximize");
  let editorStarting = false;
  let cancelled = false;
  let pendingUnload = null;

  const replyToUnload = (request, approved) => {
    cancelled = approved;
    ipcRenderer.send("did-prepare-to-unload", { id: request.id, approved });
  };
  const onUnload = (_event, request) => {
    if (editorStarting) pendingUnload = request;
    else {
      replyToUnload(request, true);
      removeChrome();
    }
  };
  ipcRenderer.on("prepare-to-unload", onUnload);

  function setMaximized(maximized) {
    chrome.toggleAttribute("data-maximized", maximized);
    maximize.setAttribute("aria-label", maximized ? "Restore window" : "Maximize window");
  }
  const windowListeners = {
    "did-maximize-window": () => setMaximized(true),
    "did-unmaximize-window": () => setMaximized(false),
    "did-enter-full-screen": () => chrome.setAttribute("data-fullscreen", ""),
    "did-leave-full-screen": () => chrome.removeAttribute("data-fullscreen"),
  };
  for (const [event, listener] of Object.entries(windowListeners)) ipcRenderer.on(event, listener);

  function bindAction(button, getAction) {
    button.addEventListener(
      "click",
      () => {
        void invokeWindow(getAction()).catch((error) => {
          if (!cancelled) console.error("Unable to operate the startup window", error);
        });
      },
      { signal: chromeLifetime.signal },
    );
  }
  bindAction(chrome.querySelector(".startup-minimize"), () => "minimize");
  bindAction(maximize, () => (chrome.hasAttribute("data-maximized") ? "unmaximize" : "maximize"));
  bindAction(chrome.querySelector(".startup-close"), () => "close");

  function removeChrome() {
    chrome.remove();
    chromeLifetime.abort();
    for (const [event, listener] of Object.entries(windowListeners))
      ipcRenderer.removeListener(event, listener);
  }

  return {
    get cancelled() {
      return cancelled;
    },

    async show() {
      const state = await invokeWindow("getState");
      if (cancelled) return;
      setMaximized(state.maximized);
      chrome.toggleAttribute("data-fullscreen", state.fullScreen);
      const user = settings.userSettings;
      const mode = (user?.global ?? user?.["*"] ?? user)?.theme?.mode;
      const dark =
        mode === "dark" || (mode !== "light" && matchMedia("(prefers-color-scheme: dark)").matches);
      const saved = window.localStorage.getItem("lumine:window-background-color");
      if (saved && CSS.supports("color", saved))
        chrome.style.setProperty("--startup-background", saved);
      chrome.dataset.platform = process.platform;
      chrome.dataset.theme = dark ? "dark" : "light";
      chrome.querySelector(".startup-title").textContent = settings.appName ?? document.title;
      const suffix = settings.safeMode ? "-safe" : settings.devMode ? "-dev" : "";
      chrome.querySelector("img").src = `../resources/app-icons/lumine${suffix}.svg`;
      document.body.append(chrome);
      startupTime.addMarker("window:environment:start-editor-window:display-window");
      await invokeWindow("show");
      await waitForFrame(chromeLifetime.signal);
      if (!cancelled) startupTime.addMarker("window:startup-chrome:frame-opportunity");
    },

    beginEditorStartup() {
      editorStarting = true;
    },

    async finish(prepareToUnload) {
      ipcRenderer.removeListener("prepare-to-unload", onUnload);
      removeChrome();
      const request = pendingUnload;
      pendingUnload = null;
      if (!request) return;
      let approved = false;
      try {
        approved = await prepareToUnload(request);
      } catch (error) {
        console.error("Failed to prepare the window to unload", error);
      }
      replyToUnload(request, approved);
    },

    fail() {
      // An incomplete editor cannot save new workspace state. Preserve the
      // existing snapshot and let the native window close or reload normally.
      editorStarting = false;
      if (pendingUnload) replyToUnload(pendingUnload, true);
      pendingUnload = null;
      removeChrome();
    },
  };
};
