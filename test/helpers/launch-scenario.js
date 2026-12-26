const assert = require("node:assert/strict");
const path = require("path");
const crypto = require("crypto");
const { EventEmitter } = require("events");
const temp = require("@lumine-code/fs-temp").track();
const electron = require("electron");
const LumineApplication = require("../../src/lumine-application");
const { mkdir, writeFile } = require("node:fs/promises");

// These tests use LaunchScenario to manipulate LumineApplication instances that
// (1) are stubbed to only simulate LumineWindow creation and (2) allow you to use a shorthand notation to assert the
// application state after certain launch actions.
//
// Each scenario instance has access to a small set of directories and files created within a dedicated temporary
// directory. For convenience, you may use short names to refer to any of its contents (their basenames, basically).
// Check `LaunchScenario::init()` to see what directories and files are available.
//
// To create an application and its first window, call `await scenario.launch({})`. "Launch" may open multiple windows,
// so it returns a Promise that resolves to an array of StubWindows. Its options argument may be created by
// `parseCommandLine()` from a simulated argv string, or built by hand to include `{pathsToOpen}` and so on.
//
// To create additional windows, call `await scenario.open({})` with similar arguments. `LaunchScenario::open()` returns
// a Promise that resolves to the opened or re-used StubWindows. The one exception is if `urlsToOpen` are provided in the open
// arguments; then it resolves to an Array of StubWindows, because LumineApplication processes each URL individually.
//
// To ensure that the expected windows have been created, call `scenario.assert('')` with a string specifying the
// expected window contents. The specification shorthand language is as follows:
//
// * '[_ _]' describes a single window with no project roots and no open editors.
// * '[_ 1.md]' describes a single window with no project roots and a single editor open on the file `./a/1.md` within
//   the LaunchScenario temporary directory.
// * '[a _]' describes a single window with one project root - the directory `./a` within the LaunchScenario temporary
//   directory - and no open editors.
// * '[a,b 1.md,2.md]' describes a single window with two project roots - the directories `./a` and `./b` - and two
//   open editors - `./a/1.md` and `./b/2.md`.
// * '[a _] [b,c 2.md]' describes two windows, one with a project root of `./a` and no open editors, and another with
//   two project roots, `./b` and `./c`, and one open editor on `./b/2.md`. The windows are listed in their expected
//   creation order.
class StubWindow extends EventEmitter {
  constructor(sinon, loadSettings, options) {
    super();

    this.loadSettings = loadSettings;
    this.windowStateId = loadSettings.windowStateId || crypto.randomUUID();
    this.windowGeometryId = loadSettings.windowGeometryId || this.windowStateId;
    this.loadSettings.windowStateId = this.windowStateId;
    this.loadSettings.windowGeometryId = this.windowGeometryId;
    this.windowStateTransferPending = false;
    this.closing = false;
    this.closed = false;

    this._dimensions = Object.assign({}, loadSettings.windowDimensions) || {
      x: 100,
      y: 100,
    };
    this._position = { x: 0, y: 0 };
    this._locations = [];
    this._rootPaths = new Set();
    this.projectRoots = [];
    this._editorPaths = new Set();

    let resolveClosePromise;
    this.closedPromise = new Promise((resolve) => {
      resolveClosePromise = resolve;
    });

    this.minimize = sinon.spy();
    this.maximize = sinon.spy();
    this.center = sinon.spy();
    this.focus = sinon.spy();
    this.show = sinon.spy();
    this.hide = sinon.spy();
    this.prepareToUnload = sinon.spy();
    this.reload = sinon.stub().callsFake(async ({ loadSettings } = {}) => {
      if (!loadSettings) return;
      Object.assign(this.loadSettings, loadSettings);
      this.devMode = this.loadSettings.devMode;
      this.safeMode = this.loadSettings.safeMode;
    });
    this.close = () => {
      this.closed = true;
      // A real BrowserWindow emits "closed" when it closes. Emit it here too so
      // LumineApplication#addWindow's teardown runs and disposes per-window
      // subscriptions (e.g. the system accent-color listener) rather than
      // leaking them onto the module-level emitter across tests.
      this.browserWindow.emit("closed");
      resolveClosePromise();
    };

    this.replaceEnvironment = sinon.spy();
    this.disableVisualZoom = sinon.spy();
    this.applyDefaultZoomFactor = sinon.spy();

    this.isFocused = sinon
      .stub()
      .returns(options.isFocused !== undefined ? options.isFocused : false);
    this.isMinimized = sinon
      .stub()
      .returns(options.isMinimized !== undefined ? options.isMinimized : false);
    this.isMaximized = sinon
      .stub()
      .returns(options.isMaximized !== undefined ? options.isMaximized : false);

    this.sendURIMessage = sinon.stub().returns(true);
    this.didChangeUserSettings = sinon.spy();
    this.didFailToReadUserSettings = sinon.spy();

    this.isSpec = loadSettings.isSpec !== undefined ? loadSettings.isSpec : false;
    this.devMode = loadSettings.devMode !== undefined ? loadSettings.devMode : false;
    this.safeMode = loadSettings.safeMode !== undefined ? loadSettings.safeMode : false;

    this.browserWindow = new EventEmitter();
    this.browserWindow.isDestroyed = () => this.closed;
    this.browserWindow.webContents = new EventEmitter();
    this.browserWindow.webContents.zoomFactor = 1;
    this.browserWindow.webContents.getZoomFactor = () => this.browserWindow.webContents.zoomFactor;
    this.browserWindow.webContents.setZoomFactor = (factor) => {
      this.browserWindow.webContents.zoomFactor = factor;
    };
    this.browserWindow.webContents.mainFrame = { isDestroyed: () => false };
    this.browserWindow.webContents.send = sinon.spy();
    // Broadcast handlers such as the accent-color listener identify a window
    // by its `webContents` and then relay through `sendToRenderer`, so a stub
    // window needs both or those handlers throw when they fire against it.
    this.sendToRenderer = sinon.spy();

    const locationsToOpen = this.loadSettings.locationsToOpen || [];
    if (!(locationsToOpen.length === 1 && locationsToOpen[0].pathToOpen == null) && !this.isSpec) {
      this.openLocations(locationsToOpen);
    }
  }

  openPath(pathToOpen, initialLine, initialColumn) {
    return this.openLocations([{ pathToOpen, initialLine, initialColumn }]);
  }

  openLocations(locations) {
    if (this.isClosing()) return false;
    this._locations.push(...locations);
    for (const location of locations) {
      if (location.pathToOpen) {
        if (location.isDirectory) {
          this._rootPaths.add(location.pathToOpen);
        } else if (location.isFile) {
          this._editorPaths.add(location.pathToOpen);
        }
      }
    }

    this.projectRoots = Array.from(this._rootPaths);
    this.projectRoots.sort();

    this.emit("window:locations-opened");
    return true;
  }

  setProjectRoots(projectRoots) {
    this._rootPaths = new Set(projectRoots);
    this.projectRoots = Array.from(this._rootPaths).sort();
    return Promise.resolve();
  }

  setSize(x, y) {
    this._dimensions = { x, y };
  }

  setPosition(x, y) {
    this._position = { x, y };
  }

  isSpecWindow() {
    return this.isSpec;
  }

  isClosing() {
    return this.closing || this.closed;
  }

  hasProjectPaths() {
    return this._rootPaths.size > 0;
  }

  containsLocations(locations) {
    return locations.every((location) => this.containsLocation(location));
  }

  containsLocation(location) {
    if (!location.pathToOpen) return false;

    return Array.from(this._rootPaths).some((projectPath) => {
      if (location.pathToOpen === projectPath) return true;
      if (location.pathToOpen.startsWith(path.join(projectPath, path.sep))) {
        if (!location.exists) return true;
        if (!location.isDirectory) return true;
      }
      return false;
    });
  }

  getDimensions() {
    return Object.assign({}, this._dimensions);
  }
}

class LaunchScenario {
  constructor(sandbox) {
    this.sinon = sandbox;

    this.applications = new Set();
    this.windows = new Set();
    this.root = null;
    this.lumineHome = null;
    this.projectRootPool = new Map();
    this.filePathPool = new Map();

    this.killedPids = [];
    this.originalLumineHome = process.env.LUMINE_HOME;
    this.originalDevMode = process.env.LUMINE_DEV_MODE;
  }

  async init() {
    delete process.env.LUMINE_DEV_MODE;
    this.root = temp.mkdirSync("launch-");
    this.lumineHome = path.join(this.root, ".lumine");
    process.env.LUMINE_HOME = this.lumineHome;
    await Promise.all(
      [".lumine", "a", "b", "c", "d"].map((dir) => mkdir(path.join(this.root, dir))),
    );
    for (const dir of ["a", "b", "c", "d"])
      this.projectRootPool.set(dir, path.join(this.root, dir));
    await Promise.all(
      ["a/1.md", "b/2.md"].map(async (file) => {
        const target = path.join(this.root, file);
        await writeFile(target, "file: " + file + "\n");
        this.filePathPool.set(file, target);
        this.filePathPool.set(path.basename(file), target);
      }),
    );
    this.sinon.stub(electron.app, "quit");
  }

  async preconditions(source) {
    const app = this.addApplication();

    for (const windowSpec of this.parseWindowSpecs(source)) {
      // Construct the requested starting layout directly. Using openPaths()
      // here made the fixture depend on the routing behavior its specs verify,
      // and cannot represent an empty window followed by an occupied one now
      // that new-window requests deliberately claim compatible empty windows.
      const locationsToOpen = [
        ...windowSpec.roots.map((pathToOpen) => ({
          pathToOpen,
          initialLine: null,
          initialColumn: null,
          exists: true,
          isDirectory: true,
          isFile: false,
        })),
        ...windowSpec.editors.map((pathToOpen) => ({
          pathToOpen,
          initialLine: null,
          initialColumn: null,
          exists: true,
          isDirectory: false,
          isFile: true,
        })),
      ];
      const window = app.createWindow({ locationsToOpen });
      app.addWindow(window);
    }
  }

  launch(options) {
    const app = options.app || this.addApplication();
    delete options.app;

    if (options.pathsToOpen) {
      options.pathsToOpen = this.convertPaths(options.pathsToOpen);
    }

    return app.launch(options);
  }

  open(options) {
    if (this.applications.size === 0) {
      return this.launch(options);
    }

    let app = options.app;
    if (!app) {
      const apps = Array.from(this.applications);
      app = apps[apps.length - 1];
    } else {
      delete options.app;
    }

    if (options.pathsToOpen) {
      options.pathsToOpen = this.convertPaths(options.pathsToOpen);
    }
    options.preserveFocus = true;

    return app.openWithOptions(options);
  }

  assert(source) {
    // Window order matters. Within a window compare exact paths, independent
    // of insertion order, without dropping duplicate actual entries.
    const expected = this.parseWindowSpecs(source).map(({ roots, editors }) => ({
      roots: [...new Set(roots)].sort(),
      editors: [...new Set(editors)].sort(),
    }));
    const actual = Array.from(this.windows, (win) => ({
      roots: [...win._rootPaths].sort(),
      editors: [...win._editorPaths].sort(),
    }));
    assert.deepEqual(actual, expected);
  }

  async destroy() {
    try {
      await Promise.all(Array.from(this.applications, (app) => app.destroy()));
    } finally {
      this.sinon.restore();
      for (const [key, value] of [
        ["LUMINE_HOME", this.originalLumineHome],
        ["LUMINE_DEV_MODE", this.originalDevMode],
      ]) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  }

  addApplication(options = {}) {
    const app = new LumineApplication({
      resourcePath: path.resolve(__dirname, "../.."),
      lumineHomeDirPath: this.lumineHome,
      preserveFocus: true,
      killProcess: (pid) => {
        this.killedPids.push(pid);
      },
      ...options,
    });
    this.sinon.stub(app, "createWindow").callsFake((loadSettings) => {
      const newWindow = new StubWindow(this.sinon, loadSettings, options);
      newWindow.lumineApplication = app;
      this.windows.add(newWindow);
      return newWindow;
    });
    // A `--test` window normally resolves a real on-disk test runner and calls
    // `process.exit(1)` when it can't find a `package.json` root. The scenario's
    // temp project roots have none, so short-circuit resolution; these tests
    // only care about how spec windows sit alongside regular windows.
    this.sinon.stub(app, "resolveTestRunnerPath").callsFake((testPath) => testPath);
    this.sinon
      .stub(app.storageFolder, "load")
      .callsFake(() => Promise.resolve(options.applicationJson || { version: "1", windows: [] }));
    this.sinon.stub(app.storageFolder, "store").callsFake(() => Promise.resolve());
    this.applications.add(app);
    return app;
  }

  getApplication(index) {
    const app = Array.from(this.applications)[index];
    if (!app) {
      throw new Error(`Application ${index} does not exist`);
    }
    return app;
  }

  getWindow(index) {
    const window = Array.from(this.windows)[index];
    if (!window) {
      throw new Error(`Window ${index} does not exist`);
    }
    return window;
  }

  convertRootPath(shortRootPath) {
    if (shortRootPath.startsWith("lumine://") || shortRootPath.startsWith("remote://")) {
      return shortRootPath;
    }

    const fullRootPath = this.projectRootPool.get(shortRootPath);
    if (!fullRootPath) {
      throw new Error(`Unexpected short project root path: ${shortRootPath}`);
    }
    return fullRootPath;
  }

  convertEditorPath(shortEditorPath) {
    const [truncatedPath, ...suffix] = shortEditorPath.split(/(?=:)/);
    const fullEditorPath = this.filePathPool.get(truncatedPath);
    if (!fullEditorPath) {
      throw new Error(`Unexpected short editor path: ${shortEditorPath}`);
    }
    return fullEditorPath + suffix.join("");
  }

  convertPaths(paths) {
    return paths.map((shortPath) => {
      if (shortPath.startsWith("lumine://") || shortPath.startsWith("remote://")) {
        return shortPath;
      }

      const fullRoot = this.projectRootPool.get(shortPath);
      if (fullRoot) {
        return fullRoot;
      }

      const [truncatedPath, ...suffix] = shortPath.split(/(?=:)/);
      const fullEditor = this.filePathPool.get(truncatedPath);
      if (fullEditor) {
        return fullEditor + suffix.join("");
      }

      throw new Error(`Unexpected short path: ${shortPath}`);
    });
  }

  parseWindowSpecs(source) {
    const specs = [];

    const rx = /\s*\[(?:_|(\S+)) (?:_|(\S+))\]/g;
    let match = rx.exec(source);

    while (match) {
      const roots = match[1]
        ? match[1].split(",").map((shortPath) => this.convertRootPath(shortPath))
        : [];
      const editors = match[2]
        ? match[2].split(",").map((shortPath) => this.convertEditorPath(shortPath))
        : [];
      specs.push({ roots, editors });

      match = rx.exec(source);
    }

    return specs;
  }
}

module.exports = LaunchScenario;
