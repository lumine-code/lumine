"use strict";

const fs = require("@lumine-code/fs-plus");
const RecentProjectsMenu = require("../../../commands/menus/recent-projects-menu");
const StartupTime = require("../../startup-time");
const { removeWindowSplash } = require("../window-splash");
const dispatchEditorInput = require("../../../editor/input/input-queue");
const keymapHelpers = require("../../../commands/keymaps/keymap-helpers");

// Loading the native keyboard map can open a display connection. It takes
// a few milliseconds on the first physical key, before textInput fires.
function prepareKeyboardLayout(deadline, pending) {
  if (pending.triedLayout || deadline.timeRemaining() < 6) return;
  pending.triedLayout = true;
  try {
    keymapHelpers.prepareKeyboardLayout();
  } catch (error) {
    // A failed optional load must not prevent the normal lookup on input.
    console.warn("Unable to prepare the keyboard layout", error);
  }
}

// Exercise the real synchronous edit path without registering a document,
// resolving a grammar or constructing a view. Keep the public editor ID
// sequence and the user's files, selections and undo histories untouched.
function prepareFirstEdit() {
  const TextEditor = require("../../../editor/text-editor");
  const TextBuffer = require("../../../buffer/text-buffer");
  const buffer = new TextBuffer({ text: "ab\n" });
  let editor;
  try {
    editor = new TextEditor({ id: -1, buffer, initialColumn: 1, autoIndent: false });
    editor.dispatchTextInput({ kind: "insert", text: "x" }, () =>
      editor.insertText("x", { groupUndo: true }),
    );
  } finally {
    if (editor) editor.destroy();
    else buffer.destroy();
  }
}

// Package registration and document restoration share one startup sequence.
// The first shell layout can be shown before grammar resolution finishes.
module.exports = class WindowStartup {
  #env;
  #session;
  #commandInstaller;
  #startupIdle;
  #editIdle;
  #recentProjectsMenu;

  constructor(env, session, commandInstaller) {
    this.#env = env;
    this.#session = session;
    this.#commandInstaller = commandInstaller;
  }

  get hasIdleWork() {
    return this.#startupIdle != null;
  }

  disposeMenu() {
    this.#recentProjectsMenu?.dispose();
    this.#recentProjectsMenu = null;
  }

  #assertCurrent(scheduler) {
    if (!this.#session.isCurrent(scheduler))
      throw Object.assign(new Error("Window startup was cancelled"), { code: "ABORT_ERR" });
  }

  #announceStartupPhase(name) {
    const env = this.#env;
    void env.hooks.trigger(name).catch((error) => {
      if (!this.#session.destroyed && !this.#session.resetting)
        console.error("Startup hook failed", name, error);
    });
  }

  cancelIdle() {
    const env = this.#env;
    const pending = this.#startupIdle;
    this.#startupIdle = null;
    if (pending?.id != null) env.domWindow.cancelIdleCallback(pending.id);
    const edit = this.#editIdle;
    this.#editIdle = null;
    if (edit) env.domWindow.cancelIdleCallback(edit.id);
  }

  // V8 compiles the edit transaction lazily. Let the first real input win
  // whenever startup is busy. Never force preparation on a timer.
  scheduleFirstEdit() {
    const env = this.#env;
    if (
      this.#editIdle ||
      dispatchEditorInput.hasHandledTextInput ||
      this.#session.destroyed ||
      env.unloading
    )
      return;
    const pending = (this.#editIdle = { attempts: 0, preparedEditor: false, triedLayout: false });
    const prepare = (deadline) => {
      if (this.#editIdle !== pending) return;
      this.#editIdle = null;
      if (this.#session.destroyed || env.unloading) return;
      if (!pending.preparedEditor && dispatchEditorInput.hasHandledTextInput) return;
      // Prioritize the transaction when it fits. A shorter idle period can
      // still prepare the keyboard map, before or after the transaction.
      if (!pending.preparedEditor && deadline.timeRemaining() >= 12) {
        prepareFirstEdit();
        pending.preparedEditor = true;
      }
      prepareKeyboardLayout(deadline, pending);
      if ((!pending.preparedEditor || !pending.triedLayout) && ++pending.attempts < 8) {
        this.#editIdle = pending;
        pending.id = env.domWindow.requestIdleCallback(prepare);
      }
    };
    pending.id = env.domWindow.requestIdleCallback(prepare);
  }

  scheduleIdle() {
    const env = this.#env;
    const pending = (this.#startupIdle = {});
    const current = () =>
      this.#startupIdle === pending && !this.#session.destroyed && !env.unloading;
    // Both the window and package activation can finish first. A failed
    // resource batch is already reported during restore and is also settled.
    const schedule = () => {
      if (!current()) return;
      pending.id = env.domWindow.requestIdleCallback(
        () => {
          if (!current()) return;
          this.#startupIdle = null;
          StartupTime.addMarker("window:idle");
          this.#announceStartupPhase("core:window-idle");
          env.scheduleGitHostWarmup();
          this.scheduleFirstEdit();
        },
        { timeout: 1000 },
      );
    };
    const activation = env.packages.getPendingInitialActivation();
    if (activation) void activation.then(schedule, schedule);
    else schedule();
  }

  async startEditorWindow() {
    const env = this.#env;
    StartupTime.addMarker("window:environment:start-editor-window:start");
    // The window accepts input while packages and document owners are still
    // restoring. A partial layout must never replace its recovery snapshot.
    const scheduler = this.#session.scheduler;
    this.#assertCurrent(scheduler);
    this.#session.initialState = "restoring";
    scheduler?.pause();

    env.disposables.add(
      env.applicationDelegate.onDidChangeUserSettings((settings) =>
        env.config.resetUserSettings(settings),
      ),
      env.applicationDelegate.onDidFailToReadUserSettings(({ message, ...options }) =>
        env.notifications.addError(message, options),
      ),
    );

    try {
      if (env.applicationDelegate.getWindowLoadSettings().clearWindowState) {
        await Promise.all([env.stateStore.clear(), env.projectStateIndex.clear()]);
        this.#assertCurrent(scheduler);
      }

      env.unloading = false;
      await this.#session.storageReady;
      this.#assertCurrent(scheduler);
    } catch (error) {
      if (this.#session.isCurrent(scheduler)) this.#session.initialState = "failed";
      throw error;
    }

    const updateProcessEnvPromise = env.updateProcessEnvAndTriggerHooks();

    let display;
    if (!env.window.isHeadless()) {
      StartupTime.addMarker("window:environment:start-editor-window:display-window");
      display = env.displayWindow();
    }
    const loadStatePromise = Promise.all([env.loadState(), display]).then(([state]) =>
      this.#restoreEditorWindow(state, scheduler),
    );
    const loadHistoryPromise = env.history.loadState().then(() => {
      if (this.#session.isCurrent(scheduler)) this.#restoreProjectMenu();
    });

    const output = await Promise.all([
      loadStatePromise
        .catch((error) => {
          if (this.#session.isCurrent(scheduler) && this.#session.initialState === "restoring")
            this.#session.initialState = "failed";
          throw error;
        })
        .finally(() => {
          if (scheduler === this.#session.scheduler)
            env.document.body.classList.remove("is-restoring-workspace");
        }),
      loadHistoryPromise,
      updateProcessEnvPromise,
    ]);

    StartupTime.addMarker("window:environment:start-editor-window:end");
    if (this.#session.isCurrent(scheduler)) {
      this.#announceStartupPhase("core:window-restored");
    }

    return output;
  }

  #subscribeToWindowRequests() {
    const env = this.#env;
    env.disposables.add(env.applicationDelegate.onDidOpenLocations(env.openLocations.bind(env)));
    env.disposables.add(
      env.applicationDelegate.onApplicationMenuCommand(
        env.dispatchApplicationMenuCommand.bind(env),
      ),
    );
    env.disposables.add(
      env.applicationDelegate.onAuxiliaryWindowCommand(({ id, command, args }) => {
        const presentation = env.workspace.getWindows().find((window) => window.getId() === id);
        if (presentation)
          env.dispatchApplicationMenuCommand(command, args?.[0], presentation, args?.[1]);
      }),
    );
    env.disposables.add(env.applicationDelegate.onURIMessage(env.dispatchURIMessage.bind(env)));
    env.disposables.add(
      env.applicationDelegate.onDidRequestUnload(env.prepareToUnloadEditorWindow.bind(env)),
    );
  }

  #observeWaitSessions() {
    const env = this.#env;
    let previousProjectPaths = env.project.getPaths();
    env.disposables.add(
      env.project.onDidChangePaths((newPaths) => {
        for (let path of previousProjectPaths) {
          if (env.pathsWithWaitSessions.has(path) && !newPaths.includes(path)) {
            env.applicationDelegate.didClosePathWithWaitSession(path);
          }
        }
        previousProjectPaths = newPaths;
        env.applicationDelegate.setProjectRoots(newPaths);
      }),
    );
    env.disposables.add(
      env.workspace.onDidDestroyPaneItem(({ item }) => {
        const path = item.getPath && item.getPath();
        if (env.pathsWithWaitSessions.has(path)) {
          env.applicationDelegate.didClosePathWithWaitSession(path);
        }
      }),
    );
  }

  #restoreProjectMenu() {
    const env = this.#env;
    if (this.#session.destroyed) return;
    this.#recentProjectsMenu?.dispose();
    this.#recentProjectsMenu = new RecentProjectsMenu({
      menu: env.menu,
      commands: env.commands,
      history: env.history,
      config: env.config,
      open: (paths) =>
        env.application.openWindow({
          pathsToOpen: paths,
          safeMode: env.window.isSafeMode(),
          devMode: env.window.isDevMode(),
        }),
    });
    this.#recentProjectsMenu.update();
  }

  async #restoreEditorWindow(state, scheduler) {
    const env = this.#env;
    const assertCurrent = () => this.#assertCurrent(scheduler);
    assertCurrent();
    this.#commandInstaller.installLumineCommand(false, (error) => {
      if (error) console.warn(error.message);
    });

    this.#subscribeToWindowRequests();
    env.registerDefaultTargetForKeymaps();

    // An install interrupted by a crash or a quit leaves its staging and
    // backup directories behind, and a backup holding a native module can
    // only be deleted before anything loads it.
    env.sweepInterruptedInstalls();

    StartupTime.addMarker("window:environment:start-editor-window:load-packages");
    // Document recovery is staged before synchronous bootstrap. Preferences
    // are already loaded in their global and project storage scopes.
    await env.packages.storage.switchProject(
      state?.project?.paths ??
        env.applicationDelegate.getWindowLoadSettings().initialProjectRoots ??
        [],
    );
    assertCurrent();
    if (state) env.packages.restoreDocumentStates(state.documentStates ?? {});
    else env.packages.documentStates = {};
    await env.packages.loadInitialPackages();
    assertCurrent();
    StartupTime.addMarker("window:environment:start-editor-window:load-packages:end");
    this.#announceStartupPhase("core:window-restoring");

    // The main process already classified the folders supplied at launch,
    // but open-locations is delivered only after the renderer reports that
    // it has loaded. Seed those roots before activation so every package's
    // synchronous facade sees the real project instead of an empty one.
    env.project.addPaths(
      env.applicationDelegate.getWindowLoadSettings().initialProjectRoots ?? [],
      { exact: true },
    );

    // Reserve the saved dock geometry before package activation can open a
    // default item. Restored views can appear as soon as they mount, but
    // keep the empty center's logo and tips out of the provisional layout.
    const workspace = env.workspace;
    workspace.beginInitialDockRestore(state?.workspace);
    try {
      env.document.body.classList.add("is-restoring-workspace");
      env.document.body.appendChild(workspace.getElement());
      this.#observeWaitSessions();
      StartupTime.addMarker("window:environment:start-editor-window:activate-packages");
      const activation = env.packages.activate();
      const shellReady = env.packages.getInitialShellReadiness() ?? activation;
      if (shellReady !== activation) {
        void activation.catch((error) => console.error("Initial package resources failed", error));
      }
      StartupTime.addMarker("window:environment:start-editor-window:activate-packages:end");
      const loadSettings = env.applicationDelegate.getWindowLoadSettings();
      const initialDockContext = {
        hasProject: (loadSettings.initialProjectRoots?.length ?? 0) > 0,
        hasOpenFiles: loadSettings.hasOpenFiles,
        hasPaneItemTransfer: Boolean(loadSettings.paneItemTransfer),
      };
      env.workspace.prepareDefaultDockItems(initialDockContext);
      // The themed shell has its final dimensions before documents finish
      // restoring. Hand off at its first layout, independent of file openers.
      const revealShell = () => {
        if (this.#session.isCurrent(scheduler))
          return env.views.updateDocument(() => {
            if (this.#session.isCurrent(scheduler)) removeWindowSplash(env.document);
          });
      };

      const startTime = Date.now();
      StartupTime.addMarker("window:environment:start-editor-window:deserialize-state");
      const readiness = await Promise.allSettled([
        Promise.resolve(shellReady).finally(revealShell),
        env.deserialize(state, { documentStatesStaged: true }, assertCurrent),
      ]);
      assertCurrent();
      for (const result of readiness) if (result.status === "rejected") throw result.reason;
      StartupTime.addMarker("window:environment:start-editor-window:restore:end");
      env.deserializeTimings.lumine = Date.now() - startTime;
      // Saved project paths can omit roots requested for this launch. Restore
      // that intent before revealing dock contents, rather than waiting for
      // the open-locations message delivered after the window reports loaded.
      env.project.addPaths(loadSettings.initialProjectRoots ?? [], { exact: true });
      await env.workspace.openDefaultDockItems(initialDockContext);
    } finally {
      if (this.#session.isCurrent(scheduler)) workspace.endInitialDockRestore();
    }

    assertCurrent();
    this.#session.initialState = "ready";
    scheduler?.resume();
    env.keymaps.loadUserKeymap();
    if (!env.window.isSafeMode() && fs.isFileSync(env.getUserInitScriptPath())) {
      const startup = env.packages.getPendingInitialActivation();
      if (startup) await startup;
      assertCurrent();
      env.requireUserInitScript();
    }

    env.menu.update();

    StartupTime.addMarker("window:environment:start-editor-window:open-editor");
    const initialTransfer = env.applicationDelegate.getWindowLoadSettings().paneItemTransfer;
    if (initialTransfer) {
      try {
        const startup = env.packages.getPendingInitialActivation();
        if (startup) await startup;
        assertCurrent();
        await env.paneItemTransfers.acceptInitialTransfer(initialTransfer);
      } catch (error) {
        assertCurrent();
        env.notifications.addWarning("Unable to restore the transferred pane item", {
          detail: error.message,
        });
      }
    }
    assertCurrent();
    await env.openInitialEmptyEditorIfNecessary();
  }
};
