const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const { isDeepStrictEqual } = require("node:util");
const specClock = require("../../../spec/helpers/test-clock")();
const { ipcRenderer } = require("electron");
const registerDefaultCommands = require("../../../src/commands/defaults/register");
const { SaveConflictedError } = require("../../../src/workspace/panes/pane");
const Config = require("../../../src/config/config");

describe("registerDefaultCommands", () => {
  const macOSOnlyCommands = [
    "application:hide",
    "application:hide-other-applications",
    "application:unhide-all-applications",
    "application:bring-all-windows-to-front",
  ];
  let originalPlatform;

  beforeEach(() => {
    originalPlatform = process.platform;
  });

  afterEach(() => {
    Object.defineProperty(process, "platform", { value: originalPlatform });
  });

  for (const rejected of [false, true]) {
    it(`settles the ${rejected ? "failure" : "completion"} of an asynchronous editing command`, async (t) => {
      const notificationManager = { addError: t.mock.fn() };
      const commands = commandsRegisteredOn("win32", { notificationManager });
      const [listener] = commands.get("editor:indent");
      const result = rejected
        ? Promise.reject(new Error("Indent failed"))
        : Promise.resolve("indented");
      result.catch(() => {});
      const model = {
        getUndoGroupingInterval: () => 100,
        transact: (_interval, fn) => fn(),
        indent: () => result,
      };
      const actual = listener.didDispatch.call({ getModel: () => model }, { stopPropagation() {} });
      if (rejected) {
        await Promise.resolve(actual).then((result) => assert.deepEqual(result, false));
        globalThis.assertCalledWith(
          notificationManager.addError,
          "Unable to complete the editor command.",
          { detail: "editor:indent: Indent failed", dismissable: true },
        );
      } else {
        await Promise.resolve(actual).then((result) => assert.deepEqual(result, "indented"));
        assert.equal(notificationManager.addError.mock.callCount(), 0);
      }
    });
  }

  for (const [command, message, method] of [
    ["editor:log-cursor-scope", "Scopes at Cursor", "getCursorScope"],
    ["editor:log-cursor-syntax-tree-scope", "Syntax tree at Cursor", "getCursorSyntaxTreeScope"],
  ]) {
    it(`keeps ${command} output below its summary`, async (t) => {
      const notificationManager = { addInfo: t.mock.fn() };
      const [listener] = commandsRegisteredOn("win32", { notificationManager }).get(command);
      const model = {
        getUndoGroupingInterval: () => 100,
        transact: (_interval, callback) => callback(),
        getBuffer: () => ({ getLanguageMode: () => ({ asynchronousSyntax: false }) }),
        [method]: () => ({ scopes: ["source.python", "meta[tuple]", "raw`scope"] }),
      };

      await listener.didDispatch.call({ getModel: () => model }, { stopPropagation() {} });

      assert.deepEqual(globalThis.callArgs(notificationManager.addInfo), [
        [
          message,
          {
            detail: "source.python\nmeta[tuple]\nraw`scope",
            dismissable: true,
          },
        ],
      ]);
    });
  }

  // Every registration, keyed by command name. A name registered against more
  // than one selector keeps each listener, in registration order, so a spec
  // naming one cannot silently be handed another.
  function commandsRegisteredOn(platform, overrides = {}) {
    Object.defineProperty(process, "platform", { value: platform });

    const listenersByName = new Map();
    const record = (commandName, listener) => {
      if (!listenersByName.has(commandName)) listenersByName.set(commandName, []);
      listenersByName.get(commandName).push(listener);
    };
    const commandRegistry = {
      // `add(target, name, listener)` and `add(target, commands)` both land
      // here; the second argument says which.
      add(_target, commandNameOrCommands, listener) {
        if (typeof commandNameOrCommands === "string") {
          record(commandNameOrCommands, listener);
        } else {
          for (const [commandName, value] of Object.entries(commandNameOrCommands)) {
            record(commandName, value);
          }
        }
      },
    };

    registerDefaultCommands({
      commandRegistry,
      commandInstaller: {},
      config: {},
      notificationManager: {},
      project: {},
      repositories: {},
      clipboard: {},
      ...overrides,
    });

    return listenersByName;
  }

  function commandNamesRegisteredOn(platform) {
    return new Set(commandsRegisteredOn(platform).keys());
  }

  it("installs the default scopes synchronously and keeps document commands out of mini editors", () => {
    const registrations = [];
    registerDefaultCommands({
      commandRegistry: {
        add(selector, commands) {
          registrations.push([selector, commands]);
        },
      },
    });
    const scopes = [
      ["lumine-workspace", "application:open"],
      ...(process.platform === "darwin" ? [["lumine-workspace", "application:hide"]] : []),
      ["lumine-dock", "dock:hide"],
      ["lumine-dock lumine-pane", "dock:close-pane-and-shrink"],
      ["lumine-pane", "pane:split-left"],
      ["lumine-text-editor", "core:move-left"],
      ["lumine-text-editor:not([readonly])", "core:undo"],
      ["lumine-text-editor", "core:copy"],
      ["lumine-text-editor:not([readonly])", "core:cut"],
      ["lumine-text-editor:not([mini])", "core:move-up"],
      ["lumine-text-editor:not([mini]):not([readonly])", "editor:indent"],
    ];
    assert.equal(registrations.length, scopes.length);
    for (const [index, [selector, name]] of scopes.entries()) {
      const [target, commands] = registrations[index];
      assert.equal(target, selector);
      assert.ok(Object.hasOwn(commands, name), name);
    }
  });

  it("registers the twenty directional pane operations exactly once with descriptions", () => {
    const commands = commandsRegisteredOn("win32");
    for (const direction of ["up", "down", "left", "right"]) {
      for (const command of [
        `window:focus-pane-${direction}`,
        `pane:move-active-item-${direction}`,
        `pane:copy-active-item-${direction}`,
        `pane:split-${direction}-and-move-active-item`,
        `pane:split-${direction}-and-copy-active-item`,
      ]) {
        assert.equal(commands.get(command).length, 1);
        if (command.startsWith("pane:split-"))
          assert.equal(commands.get(command)[0].description, undefined);
        else assert.match(commands.get(command)[0].description, /\.$/);
      }
    }
    for (const oldDirection of ["above", "below", "on-left", "on-right"]) {
      assert.equal(commands.has(`window:focus-pane-${oldDirection}`), false);
      assert.equal(commands.has(`window:move-active-item-to-pane-${oldDirection}`), false);
      assert.equal(commands.has(`window:copy-active-item-to-pane-${oldDirection}`), false);
    }
  });

  describe("window zoom commands", () => {
    const actions = [
      ["window:zoom-in", "zoomIn"],
      ["window:zoom-out", "zoomOut"],
      ["window:reset-zoom", "resetZoom"],
    ];

    it("registers each zoom action once on every platform without font-size aliases", () => {
      for (const platform of ["win32", "linux", "darwin"]) {
        const commands = commandsRegisteredOn(platform);
        for (const [command] of actions) assert.equal(commands.get(command).length, 1);
        for (const command of [
          "window:increase-font-size",
          "window:decrease-font-size",
          "window:reset-font-size",
        ]) {
          assert.equal(commands.has(command), false);
        }
      }
    });

    for (const [command, method] of actions) {
      it(`dispatches ${command} to the saved window after focus changes`, async (t) => {
        const main = { [method]: t.mock.fn(async () => 1.2) };
        const detached = { [method]: t.mock.fn(async () => 1.5) };
        const workspace = {
          getFocusedWindow: t.mock.fn(() => detached),
        };
        const [listener] = commandsRegisteredOn("win32").get(command);

        const mainEvent = { context: { window: main } };
        assert.equal(
          await listener.didDispatch.call({ getModel: () => workspace }, mainEvent),
          1.2,
        );
        assert.deepEqual(globalThis.callArgs(main[method]), [[]]);
        assert.equal(detached[method].mock.callCount(), 0);

        main[method].mock.resetCalls();
        workspace.getFocusedWindow.mock.mockImplementation(() => main);
        const detachedEvent = { context: { window: detached } };
        assert.equal(
          await listener.didDispatch.call({ getModel: () => workspace }, detachedEvent),
          1.5,
        );
        assert.deepEqual(globalThis.callArgs(detached[method]), [[]]);
        assert.equal(main[method].mock.callCount(), 0);
        assert.equal(workspace.getFocusedWindow.mock.callCount(), 0);
      });
    }

    it("does nothing when the captured command context has no window", () => {
      const commands = commandsRegisteredOn("win32");
      for (const [command] of actions) {
        const [listener] = commands.get(command);
        assert.equal(listener.didDispatch({ context: { window: null } }), undefined);
      }
    });
  });

  for (const rejection of [null, "Copy provider failed"]) {
    it(`reports a ${rejection === null ? "null" : "string"} provider rejection at the pane command boundary`, async (t) => {
      const addError = t.mock.fn();
      const commands = commandsRegisteredOn("win32", { notificationManager: { addError } });
      const [listener] = commands.get("pane:split-right-and-copy-active-item");
      const sourcePane = { getActiveItem: () => ({}) };
      const workspace = {
        getActivePane: () => sourcePane,
        copyPaneItem: () => Promise.reject(rejection),
      };
      await assert.doesNotReject(listener.didDispatch.call({ getModel: () => workspace }));
      assert.ok(
        addError.mock.calls.some((call) =>
          isDeepStrictEqual(call.arguments, [
            "Unable to complete the pane operation.",
            {
              detail: String(rejection),
              dismissable: true,
            },
          ]),
        ),
      );
    });
  }

  it("registers macOS application-management commands only on macOS", () => {
    const macOSCommands = commandNamesRegisteredOn("darwin");
    const windowsCommands = commandNamesRegisteredOn("win32");
    const linuxCommands = commandNamesRegisteredOn("linux");

    for (const commandName of macOSOnlyCommands) {
      assert.equal(macOSCommands.has(commandName), true);
      assert.equal(windowsCommands.has(commandName), false);
      assert.equal(linuxCommands.has(commandName), false);
    }
  });

  it("chooses the active path at dispatch and falls back to the first project folder", (t) => {
    const send = t.mock.method(ipcRenderer, "send", () => {});
    let active;
    let paths = ["first", "second"];
    const commands = commandsRegisteredOn("win32", {
      workspace: { getActiveTextEditor: () => active },
      project: { getPaths: () => paths },
    });
    for (const [command, channel] of [
      ["application:open", "open-chosen-any"],
      ["application:open-file", "open-chosen-file"],
      ["application:open-folder", "open-chosen-folder"],
    ]) {
      const [open] = commands.get(command);
      active = { getPath: () => "active.txt" };
      paths = ["first", "second"];
      open();
      active = { getPath: () => undefined };
      open();
      active = null;
      paths = [];
      open();
      assert.deepEqual(globalThis.callArgs(send), [
        [channel, "active.txt"],
        [channel, "first"],
        [channel, undefined],
      ]);
      send.mock.resetCalls();
    }
  });

  it("registers Reload All Windows exactly once on every platform and forwards it to the main process", (t) => {
    const send = t.mock.method(ipcRenderer, "send", () => {});

    for (const platform of ["win32", "linux", "darwin"]) {
      const commands = commandsRegisteredOn(platform);
      const listeners = commands.get("application:reload-all-windows");
      assert.equal(listeners.length, 1);
      const [listener] = listeners;
      const didDispatch = typeof listener === "function" ? listener : listener.didDispatch;

      didDispatch();

      assert.deepEqual(globalThis.callArgs(send), [["command", "application:reload-all-windows"]]);
      send.mock.resetCalls();
    }
  });

  it("forwards Restart Window in Developer Mode once on every platform without the old command alias", (t) => {
    const send = t.mock.method(ipcRenderer, "send", () => {});

    for (const platform of ["win32", "linux", "darwin"]) {
      const commands = commandsRegisteredOn(platform);
      const listeners = commands.get("application:restart-window-in-developer-mode");
      assert.equal(listeners.length, 1);
      assert.equal(commands.has("application:reopen-window-in-dev-mode"), false);
      const [listener] = listeners;
      assert.equal(listener.description, "Restart the current window in developer mode.");

      listener.didDispatch();

      assert.deepEqual(globalThis.callArgs(send), [
        ["command", "application:restart-window-in-developer-mode"],
      ]);
      send.mock.resetCalls();
    }
  });

  it("registers the core commands migrated from Bacadra Tools", () => {
    const commands = commandNamesRegisteredOn("win32");

    assert.equal(commands.has("application:restart-window-in-developer-mode"), true);
    assert.equal(commands.has("git:update-repositories"), true);
    assert.equal(commands.has("editor:collapse-blank-lines"), true);
    assert.equal(commands.has("editor:collapse-content-spaces"), true);
    assert.equal(commands.has("editor:delete-to-next-line-content"), true);
  });

  describe("save command outcomes", () => {
    function dispatchSaveWith(result) {
      const commands = commandsRegisteredOn("win32");
      const [listener] = commands.get("core:save");
      const didDispatch = typeof listener === "function" ? listener : listener.didDispatch;
      return didDispatch.call({
        getModel: () => ({ saveActivePaneItem: () => result }),
      });
    }

    it("settles an expected save cancellation at the native command boundary", async () => {
      const cancellation = new SaveConflictedError("Save cancelled due to conflict");

      await assert.doesNotReject(dispatchSaveWith(Promise.reject(cancellation)));
    });

    it("keeps unexpected save failures observable", async () => {
      const error = new Error("disk failed");

      await assert.rejects(dispatchSaveWith(Promise.reject(error)), (thrown) => thrown === error);
    });
  });

  describe("core file discovery commands", () => {
    function dispatch(commands, commandName) {
      const [listener] = commands.get(commandName);
      const didDispatch = typeof listener === "function" ? listener : listener.didDispatch;
      return didDispatch();
    }

    it("toggles the shared VCS-ignore policy without refreshing explicitly", (t) => {
      let excludeVcsIgnoredPaths = true;
      const config = {
        get: t.mock.fn(() => excludeVcsIgnoredPaths),
        set: t.mock.fn((_keyPath, value) => {
          excludeVcsIgnoredPaths = value;
          return true;
        }),
      };
      const project = { refreshFilePaths: t.mock.fn() };
      const commands = commandsRegisteredOn("win32", { config, project });
      const [listener] = commands.get("core:toggle-vcs-ignored-paths");

      assert.equal(listener.displayName, "Core: Toggle VCS Ignored Paths");
      assert.equal(
        listener.description,
        "Include VCS-ignored paths in project discovery, or exclude them again.",
      );
      assert.equal(dispatch(commands, "core:toggle-vcs-ignored-paths"), true);
      assert.equal(dispatch(commands, "core:toggle-vcs-ignored-paths"), true);
      assert.deepEqual(globalThis.callArgs(config.get), [
        ["core.excludeVcsIgnoredPaths"],
        ["core.excludeVcsIgnoredPaths"],
      ]);
      assert.deepEqual(globalThis.callArgs(config.set), [
        ["core.excludeVcsIgnoredPaths", false],
        ["core.excludeVcsIgnoredPaths", true],
      ]);
      assert.equal(project.refreshFilePaths.mock.callCount(), 0);
    });

    it("toggles the window-local VCS-ignore policy through ordinary config observers", (t) => {
      const keyPath = "core.excludeVcsIgnoredPaths";
      const save = t.mock.fn();
      const config = new Config({ mainSource: "config.json", saveCallback: save });
      config.setSchema("core", {
        type: "object",
        properties: { excludeVcsIgnoredPaths: { type: "boolean", default: true } },
      });
      config.resetUserSettings({});
      const observed = [];
      config.observe(keyPath, (value) => observed.push(value));
      const project = { refreshFilePaths: t.mock.fn() };
      const commands = commandsRegisteredOn("win32", { config, project });
      const commandName = "core:toggle-local-vcs-ignored-paths";
      const [listener] = commands.get(commandName);

      assert.equal(listener.displayName, "Core: Toggle Local VCS Ignored Paths");
      assert.equal(
        listener.description,
        "Include VCS-ignored paths in this window, or exclude them again.",
      );
      assert.equal(dispatch(commands, commandName), true);
      assert.equal(config.get(keyPath), false);
      assert.equal(config.get(keyPath, { includeLocal: false }), true);
      assert.deepEqual(observed, [true, false]);

      assert.equal(dispatch(commands, commandName), true);
      assert.equal(config.get(keyPath), true);
      assert.equal(config.get(keyPath, { includeLocal: false }), true);
      assert.deepEqual(observed, [true, false, true]);
      assert.equal(config.inspect(keyPath).hasLocalOverride, true);
      specClock.tick(10);
      assert.equal(save.mock.callCount(), 0);
      assert.equal(project.refreshFilePaths.mock.callCount(), 0);
    });

    it("refreshes the shared file index on demand", (t) => {
      const refresh = Promise.resolve();
      const project = {
        refreshFilePaths: t.mock.fn(() => refresh),
      };
      const commands = commandsRegisteredOn("win32", { project });
      const [listener] = commands.get("core:refresh-file-index");

      assert.equal(
        listener.description,
        "Crawl the project again and update the shared file index.",
      );
      assert.equal(dispatch(commands, "core:refresh-file-index"), refresh);
      assert.deepEqual(globalThis.callArgs(project.refreshFilePaths), [[]]);
    });
  });

  // The wrappers replace each handler with one of their own, so they are the
  // only thing standing between a descriptor written in one of these maps and
  // the registry. A wrapper that returned a bare function would drop the
  // description in silence; one that assumed a bare function would call
  // `.call` on the descriptor object and throw at dispatch.
  describe("the propagation-stopping wrappers", () => {
    // Both wrappers rebind `this` to the model, so the listener is called the
    // way the registry calls it: on the element, which hands back the model.
    function dispatch(listener) {
      const calls = [];
      const model = {
        moveLeft: () => calls.push("moveLeft"),
        splitSelectionsIntoLines: () => calls.push("splitSelectionsIntoLines"),
        getElement: () => ({ copyOnlySelectedText: () => calls.push("copyOnlySelectedText") }),
        getUndoGroupingInterval: () => 0,
        transact: (_interval, fn) => {
          calls.push("transact");
          fn();
        },
      };
      const element = { getModel: () => model };
      const didDispatch = typeof listener === "function" ? listener : listener.didDispatch;

      didDispatch.call(element, { stopPropagation: () => calls.push("stopPropagation") });
      return calls;
    }

    function listenerFor(commandName) {
      const [listener] = commandsRegisteredOn("win32").get(commandName);
      return listener;
    }

    it("leaves a bare handler bare, still stopping propagation on the model", () => {
      const listener = listenerFor("core:move-left");

      assert.equal(typeof listener, "function");
      assert.deepEqual(dispatch(listener), ["stopPropagation", "moveLeft"]);
    });

    it("carries a descriptor's metadata through stopEventPropagation", () => {
      const listener = listenerFor("editor:split-selections-into-lines");

      assert.equal(
        listener.description,
        "Break each multi-line selection into one selection per line.",
      );
      assert.equal(typeof listener.didDispatch, "function");
      assert.deepEqual(dispatch(listener), ["stopPropagation", "splitSelectionsIntoLines"]);
    });

    it("carries a descriptor's metadata through stopEventPropagationAndGroupUndo", () => {
      const listener = listenerFor("editor:copy-selection");

      assert.equal(
        listener.description,
        "Copy the selection alone, never the whole line when nothing is selected.",
      );
      assert.equal(typeof listener.didDispatch, "function");
      assert.deepEqual(dispatch(listener), ["stopPropagation", "transact", "copyOnlySelectedText"]);
    });
  });
});
