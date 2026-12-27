"use strict";

const {
  awaitLifecycleCleanup,
  captureLifecycleError,
  throwLifecycleErrors,
} = require("../../base/lifecycle-errors");

async function releaseEditorWindow(workspace, window) {
  const container = window.getEditorContainer();
  const domWindow = window.getDOMWindow();
  const failures = [];
  const center = workspace.getCenter();
  // Native closure is independent of model destruction. Even a failing
  // package disposer must leave the window unregistered and its host closed.
  captureLifecycleError(failures, () => workspace.runWindowMutation(() => container.destroy()));
  captureLifecycleError(failures, () => center.removePaneContainer(container));
  captureLifecycleError(failures, () => window.destroy());
  await awaitLifecycleCleanup(failures, () => window.windowService.close());
  const views = workspace.viewRegistry;
  if (
    views.animationFrameWindow === domWindow ||
    views.preferredAnimationFrameWindow === domWindow
  ) {
    captureLifecycleError(failures, () =>
      views.setAnimationFrameWindow(workspace.getMainWindow()?.getDOMWindow()),
    );
  }
  throwLifecycleErrors(failures, "Unable to release the editor window.");
}

async function releaseWindows(workspace, windows, guard) {
  const failures = [];
  for (const window of windows) {
    // A replacement layout may have adopted the remaining presentations.
    // Stop only on cancellation, not on an individual teardown failure.
    if (guard) {
      try {
        guard();
      } catch (error) {
        failures.push(error);
        break;
      }
    }
    if (!window.isDestroyed())
      await awaitLifecycleCleanup(failures, () => workspace.releaseEditorWindow(window));
  }
  throwLifecycleErrors(failures, "Unable to release all editor windows.");
}

async function discardEditorWindows(workspace) {
  const cleanup = workspace.beginWindowCleanup();
  try {
    // Recovery can remove its source before native show/focus settles.
    await workspace.whenWindowOperationsIdle({ prepareToUnload: false });
    await releaseWindows(
      workspace,
      workspace.getWindows().filter((window) => !window.isMain()),
    );
  } finally {
    cleanup.dispose();
  }
}

module.exports = { releaseEditorWindow, releaseWindows, discardEditorWindows };
