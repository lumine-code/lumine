"use strict";

const { CompositeDisposable, Disposable } = require("@lumine-code/event-kit");
const { setTimeout: delay } = require("node:timers/promises");
const { saveWindowSplash } = require("../window-splash");
const GitHost = require("../../../git/host/git-host");
const { FINAL_CLOSE_SNAPSHOT } = require("./window-session");
const {
  awaitLifecycleCleanup,
  captureLifecycleError,
  throwLifecycleErrors,
} = require("../../../base/lifecycle-errors");

// How long any one package may take to deactivate while the window is going
// away. Generous, because a package doing real work on the way out — writing a
// file, asking a language server to leave — should be allowed to finish; the
// bound exists so that one which never finishes cannot hold the window open.
const UNLOAD_DEACTIVATION_TIMEOUT_MS = 2000;
const UNLOAD_PREPARATION_TIMEOUT_MS = 8000;

async function preparePackages(env, signal) {
  const packages = env.packages
    .getActivePackages()
    .filter((pack) => typeof pack.mainModule?.prepareToUnloadWindow === "function");
  if (!packages.length && !env.project.writes.pending) return true;
  const deadline = new AbortController();
  try {
    await Promise.race([
      Promise.all(packages.map(async (pack) => pack.mainModule.prepareToUnloadWindow(signal))).then(
        () => env.project.writes.whenIdle(),
      ),
      delay(UNLOAD_PREPARATION_TIMEOUT_MS, undefined, { signal: deadline.signal }).then(() => {
        throw new Error("Timed out waiting for background operations to stop.");
      }),
    ]);
    return true;
  } catch (error) {
    console.error(error);
    env.notifications.addError("Unable to finish background operations before closing", {
      detail: error?.message ?? String(error),
      dismissable: true,
    });
    return false;
  } finally {
    deadline.abort();
  }
}

function suspendInput(env, suspension) {
  const presentations = env.workspace?.getWindows() ?? [];
  const documents = new Set([env.document, ...presentations.map((window) => window.getDocument())]);
  for (const document of documents) {
    const body = document?.body;
    if (!body || body.inert) continue;
    const focus = document.hasFocus() ? document.activeElement : null;
    suspension.add(
      new Disposable(() => {
        body.inert = false;
        if (focus?.isConnected) focus.focus({ preventScroll: true });
      }),
    );
    body.inert = true;
  }
}

async function prepareToUnloadEditorWindow(env, session, startup, { id }) {
  if (session.initialState === "restoring" || session.resetting || session.destroyed) return false;
  const scheduler = session.scheduler;
  const current = () => session.isCurrent(scheduler);
  const canPersist = session.initialState === "ready";
  scheduler?.pause();
  const preparation = new AbortController();
  const save = async (final = false) => {
    if (!current()) return false;
    // Failed startup leaves the previous session intact. Use normal
    // document prompts for any edits still present in the visible window.
    if (!canPersist) return true;
    try {
      const options = { isUnloading: true };
      if (final) options[FINAL_CLOSE_SNAPSHOT] = true;
      await env.saveState(options);
      return current();
    } catch (error) {
      if (!current()) return false;
      console.error(error);
      env.notifications.addError("Unable to save the workspace before closing", {
        detail: error.message,
        dismissable: true,
      });
      return false;
    }
  };
  try {
    await env.workspace?.whenWindowOperationsIdle();
    if (!(await save())) return false;

    const closing =
      !env.workspace ||
      (await env.workspace.confirmClose({
        windowCloseRequested: canPersist,
        projectHasPaths: env.project.getPaths().length > 0,
      }));

    if (!current()) return false;
    if (closing) {
      // Let opt-in packages drain external writers while close can still be
      // declined. After commit, the native window may force teardown.
      if (!(await preparePackages(env, preparation.signal))) return false;
      // Confirmation can save or rename documents. Preserve that final state
      // before deactivation can release their shared recovery payloads.
      if (!(await save(true))) return false;
      // The native window remains visible until it acknowledges the close.
      // Keep the durable checkpoint ahead of any further interactive input.
      const suspension = new CompositeDisposable();
      const resumeIdle = startup.hasIdleWork;
      startup.cancelIdle();
      env.unloading = true;
      try {
        suspendInput(env, suspension);
        await env.applicationDelegate.commitWindowUnload(id);
        if (!current()) {
          suspension.dispose();
          return false;
        }
      } catch (error) {
        env.unloading = false;
        const failures = [error];
        captureLifecycleError(failures, () => suspension.dispose());
        if (resumeIdle && current()) captureLifecycleError(failures, () => startup.scheduleIdle());
        throwLifecycleErrors(failures, "Unable to commit window unload");
      }
      await finishUnload(env);
    } else if (env.workspace) env.workspace.windowLifecycleChanging = false;
    return closing;
  } finally {
    if (!env.unloading) {
      preparation.abort();
      if (current()) {
        if (env.workspace) env.workspace.windowLifecycleChanging = false;
        if (canPersist) scheduler?.resume();
      }
    }
  }
}

async function finishUnload(env) {
  const failures = [];
  captureLifecycleError(failures, () => env.grammars.beginWindowUnload());
  // Package deactivation removes themes and UI before navigation. Conceal
  // the document first so the surviving editor cannot paint without its
  // layout and styles.
  captureLifecycleError(failures, () => hideWindowContent(env));
  // Every orderly unload deactivates, reload included. Skipping it there
  // used to be how a package that would not finish deactivating was kept
  // from hanging the reload; `timeout` is that guarantee now, and it holds
  // for every package rather than for the one that misbehaved. The cost is
  // the slowest single deactivation, since they run concurrently.
  //
  // What this buys is a teardown that happens while the environment is
  // still whole: deactivation finishes, the reply crosses to the main
  // process, and only then does the window navigate. Anything a package
  // deferred to a later frame on its way out therefore runs before
  // `destroy()` takes the workspace away.
  await awaitLifecycleCleanup(failures, () =>
    env.packages.deactivatePackages({ timeout: UNLOAD_DEACTIVATION_TIMEOUT_MS }),
  );
  await awaitLifecycleCleanup(failures, () => env.packages.storage.close());
  // Watchers are not package-owned, and stopping them only from the later
  // DOM unload hook is too late for a caller that must release a project or
  // configuration directory before the renderer disappears. In
  // particular, Windows keeps the directory undeletable until the watcher
  // worker confirms its handles are closed.
  await awaitLifecycleCleanup(failures, () => env.fileWatchClient.close());
  captureLifecycleError(failures, () => env.stateStore.close());
  captureLifecycleError(failures, () => env.projectStateIndex.close());
  captureLifecycleError(failures, () => env.workspace.closeStateStore());
  // The saved session has committed to unloading. Cleanup errors cannot
  // return the partially deactivated, concealed document to active use.
  for (const error of failures) console.error("Failed to finish window cleanup", error);
}

// Native unload may also run without an orderly close. Release every
// synchronous owner now and observe asynchronous shutdown failures.
function unloadEditorWindow(env, gitAuthBroker) {
  const failures = [];
  const capture = (callback) => captureLifecycleError(failures, callback);
  const close = (label, callback) =>
    capture(() => {
      void Promise.resolve(callback()).catch((error) =>
        console.error("Unable to close " + label, error),
      );
    });
  env.unloading = true;
  capture(() => hideWindowContent(env));
  close("file watchers", () => env.fileWatchClient.close());
  capture(() => env.stateStore.close());
  capture(() => env.projectStateIndex.close());
  close("package storage", () => env.packages.storage.close());
  capture(() => env.workspace?.closeStateStore());
  capture(() => GitHost.reset());
  close("Git credential broker", () => gitAuthBroker?.terminate());
  capture(() => env.secrets?.dispose());
  if (env.project) capture(() => env.saveBlobStoreSync());
  throwLifecycleErrors(failures, "Unable to release all native window resources");
}

function hideWindowContent(env) {
  // The native unload event can follow an orderly teardown or run alone.
  // Remember the layout once, while the panels and theme are still mounted.
  if (!env.document.body.classList.contains("is-unloading")) {
    if (!env.window.isSpecMode()) saveWindowSplash(env.domWindow, env.workspace?.element);
    env.document.body.classList.add("is-unloading");
  }
  // Inline styles survive stylesheet teardown. Keep layout intact for cleanup
  // and suppress transitions so no partially dismantled frame can appear.
  env.document.body.style.setProperty("transition", "none", "important");
  env.document.body.style.setProperty("opacity", "0", "important");
}

module.exports = { prepareToUnloadEditorWindow, unloadEditorWindow };
