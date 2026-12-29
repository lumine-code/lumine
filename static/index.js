(function () {
  const startWindowTime = Date.now();
  const { ipcRenderer } = require("electron");
  const path = require("node:path");
  const { createRequire, enableCompileCache } = require("node:module");

  // Changes can arrive while the initial snapshot is in flight. Replay them
  // through the same revision check as subsequent updates.
  const pending = [];
  let receiveSettings = (...args) => pending.push(args);
  function captureUserSettings(_event, message, settings, revision) {
    if (message === "did-change-user-settings") receiveSettings(settings, revision);
  }
  ipcRenderer.on("message", captureUserSettings);
  ipcRenderer.invoke("lumine:window-bootstrap").then(startWindow).catch(handleSetupError);

  function handleSetupError(error) {
    ipcRenderer.removeListener("message", captureUserSettings);
    ipcRenderer
      .invoke("lumine:setup-error", error?.stack || String(error))
      .catch((ipcError) => console.error(ipcError));
    console.error(error.stack || error);
  }

  async function startWindow({ loadSettings, startupMarkers }) {
    // Electron gives non-file documents a synthetic module with no filename.
    // Bind both the entry and DevTools to the checkout or ASAR chosen by main.
    const load = createRequire(path.join(loadSettings.resourcePath, "static", "index.js"));
    globalThis.require = load;
    load("../src/platform/electron-rm-sync-compatibility");
    const getWindowLoadSettings = load("../src/platform/get-window-load-settings");
    const { readWindowSplash, showWindowSplash, removeWindowSplash } = load(
      "../src/app/renderer/window-splash",
    );
    const StartupTime = load("../src/app/startup-time");
    getWindowLoadSettings.set(loadSettings);
    receiveSettings = getWindowLoadSettings.updateUserSettings;
    for (const args of pending) receiveSettings(...args);
    pending.length = 0;
    if (startupMarkers) StartupTime.importData(startupMarkers);
    else StartupTime.setStartTime(startWindowTime);
    StartupTime.addMarker("window:start", startWindowTime);

    const layout = readWindowSplash(window);
    if (layout.background) document.documentElement.style.backgroundColor = layout.background;
    if (document.readyState !== "complete") {
      await new Promise((resolve) => window.addEventListener("load", resolve, { once: true }));
    }

    try {
      if (!loadSettings.isSpec && !loadSettings.headless)
        showWindowSplash(document, layout, loadSettings);
      document.documentElement.style.removeProperty("background-color");
      StartupTime.addMarker("window:onload:start");
      let startTime = Date.now();

      process.on("unhandledRejection", (error, promise) => {
        console.error("Unhandled promise rejection %o with error: %o", promise, error);
      });
      process.resourcesPath = path.normalize(process.resourcesPath);
      if (!process.env.LUMINE_HOME && loadSettings.lumineHome)
        process.env.LUMINE_HOME = loadSettings.lumineHome;
      enableCompileCache(path.join(process.env.LUMINE_HOME, "compile-cache", "v8"));
      const FileSystemBlobStore = load("../src/platform/loader/file-system-blob-store");
      const blobStore = FileSystemBlobStore.load(path.join(process.env.LUMINE_HOME, "blob-store"));

      if (loadSettings.profileStartup) {
        // Exclude the profiler setup and one-second arming delay from load time.
        const elapsed = Date.now() - startTime;
        await ipcRenderer.invoke("lumine:profile-startup");
        await new Promise((resolve) => setTimeout(resolve, 1000));
        console.profile("startup");
        startTime = Date.now() - elapsed;
      }

      StartupTime.addMarker("window:setup-window:start");
      const loadWindowEntry = load("../src/app/renderer/load-window-entry");
      const initialize = loadWindowEntry(
        loadSettings,
        () => load(loadSettings.windowInitializationScript),
        installPackageLoader,
      );

      StartupTime.addMarker("window:initialize:start");
      // The application delegate takes over synchronously during initialization.
      ipcRenderer.removeListener("message", captureUserSettings);
      await initialize({ blobStore });
      StartupTime.addMarker("window:initialize:end");
      await ipcRenderer.invoke("lumine:window", "loaded");
      const endTime = Date.now();
      StartupTime.addMarker("window:setup-window:end", endTime);
      global.lumine?.setWindowLoadTime(endTime - startTime);
      if (loadSettings.profileStartup) console.profileEnd("startup");
    } catch (error) {
      removeWindowSplash(document);
      throw error;
    } finally {
      StartupTime.addMarker("window:onload:end");
    }

    function installPackageLoader() {
      const CompileCache = load("../src/platform/loader/compile-cache");
      CompileCache.setLumineHomeDirectory(process.env.LUMINE_HOME);
      CompileCache.install(process.resourcesPath, load);
      load("../src/platform/loader/module-cache").register(loadSettings);
    }
  }
})();
