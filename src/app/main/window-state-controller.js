const WRITE_INTERVAL_MS = 100;
const MAX_COORDINATE = 0x7fffffff;

function validWindowBounds(bounds) {
  return (
    bounds != null &&
    ["x", "y", "width", "height"].every(
      (key) => Number.isInteger(bounds[key]) && Math.abs(bounds[key]) <= MAX_COORDINATE,
    ) &&
    bounds.width > 0 &&
    bounds.height > 0
  );
}

function createWindowStateController({ window, saved, clampBounds, write, report, onDispose }) {
  // Compare against the actual disk record before adapting it to the current
  // displays, so closing an adjusted window commits the new rectangle.
  let lastWritten = saved && JSON.stringify(saved);
  if (saved) saved.bounds = clampBounds(saved.bounds);
  let state = saved;
  let timer;
  let frozen = false;
  let disposed = false;
  let restoreRequested = false;
  let restoreCalled = false;
  let showReady = true;
  let showRestore;
  let pendingRestore = Boolean(saved);
  let applyingRestore = false;
  let awaitingMaximizedRestore = false;
  let maximizeRestoreObserved = false;
  let fullscreenRestore;
  let awaitingFullscreenCompletion = false;
  let awaitingNormalGeometry = false;
  let normalExitObserved = false;
  const listeners = [];
  const isDestroyed = () => window.isDestroyed?.() === true;
  const cancelWrite = () => {
    clearTimeout(timer);
    timer = undefined;
  };
  const cancelRestoreContinuation = () => {
    clearImmediate(showRestore);
    showRestore = undefined;
    clearImmediate(fullscreenRestore);
    fullscreenRestore = undefined;
    awaitingMaximizedRestore = false;
    maximizeRestoreObserved = false;
  };
  const mode = (method) => window[method]?.() === true;

  const restoredModeMatches = () => {
    if (saved.fullScreen) return !awaitingFullscreenCompletion && mode("isFullScreen");
    return !mode("isFullScreen") && mode("isMaximized") === saved.maximized;
  };

  const capture = (event) => {
    if (frozen || disposed || isDestroyed()) return;
    // Some native backends replace their restored rectangle while minimizing a
    // maximized window. Keep the entire last visible state until it is restored.
    if (mode("isMinimized")) return;
    if (pendingRestore) {
      if (!restoreCalled || applyingRestore || !restoredModeMatches()) return;
      pendingRestore = false;
    }
    // Native backends can expose the work area as the restored rectangle while
    // fullscreen or already maximized. Read new normal bounds when entering
    // maximization, then retain them through later presentation-only resizes.
    const fullScreen = mode("isFullScreen");
    const maximized = mode("isMaximized");
    const specialMode = fullScreen || maximized;
    if (specialMode) {
      awaitingNormalGeometry = false;
      normalExitObserved = false;
    } else if (event === "resized" || event === "bounds-changed") {
      // macOS can leave its zoomed mode through setFrame or a manual resize
      // without emitting unmaximize. Accept the completed normal rectangle.
      awaitingNormalGeometry = false;
      normalExitObserved = false;
    } else if (event === "unmaximize" || event === "leave-full-screen") {
      // A window manager can publish the normal mode before configuring its
      // restored rectangle. Closing from this event must keep the cached bounds.
      awaitingNormalGeometry = true;
      normalExitObserved = true;
    } else if (state && (state.maximized || state.fullScreen)) {
      awaitingNormalGeometry = true;
      normalExitObserved = false;
    } else if (
      awaitingNormalGeometry &&
      normalExitObserved &&
      (event === "move" || event === "resize")
    ) {
      awaitingNormalGeometry = false;
      normalExitObserved = false;
    }
    const retainBounds =
      state && (fullScreen || (maximized && state.maximized) || awaitingNormalGeometry);
    let bounds = retainBounds ? state.bounds : (window.getNormalBounds?.() ?? window.getBounds?.());
    if (!bounds && window.getPosition && window.getSize) {
      const [x, y] = window.getPosition();
      const [width, height] = window.getSize();
      bounds = { x, y, width, height };
    }
    if (!validWindowBounds(bounds)) bounds = state?.bounds;
    if (!bounds) return;
    state = {
      bounds: { ...bounds },
      // Fullscreen can temporarily clear the native maximized flag. Retain the
      // backing window's mode so leaving fullscreen restores the same surface.
      maximized: fullScreen ? (state?.maximized ?? maximized) : maximized,
      fullScreen,
    };
  };

  const flush = () => {
    cancelWrite();
    if (!state) return;
    const serialized = JSON.stringify(state);
    if (serialized === lastWritten) return;
    try {
      write(state);
      lastWritten = serialized;
    } catch (error) {
      report(error);
    }
  };

  const changed = (event, immediate) => {
    if (frozen || disposed) return;
    try {
      capture(event);
      if (pendingRestore) return;
      if (immediate) flush();
      else if (!timer) {
        timer = setTimeout(flush, WRITE_INTERVAL_MS);
        timer.unref?.();
      }
    } catch (error) {
      report(error);
    }
  };

  const stop = (save) => {
    if (disposed) return;
    cancelRestoreContinuation();
    if (save) flush();
    disposed = true;
    cancelWrite();
    for (const [event, listener] of listeners) window.removeListener(event, listener);
    onDispose();
  };

  const continueFullscreenRestore = () => {
    if (
      !awaitingMaximizedRestore ||
      !maximizeRestoreObserved ||
      fullscreenRestore ||
      frozen ||
      disposed ||
      isDestroyed()
    )
      return;
    try {
      // Cocoa reports maximize inside its zoom-completion delegate. Start the
      // next native transition after that callback has finished unwinding. A
      // backend may also publish its maximized getter only after notification.
      fullscreenRestore = setImmediate(() => {
        fullscreenRestore = undefined;
        if (frozen || disposed || isDestroyed()) return;
        try {
          if (!mode("isMaximized")) return;
          awaitingMaximizedRestore = false;
          maximizeRestoreObserved = false;
          applyingRestore = true;
          try {
            if (!mode("isFullScreen")) {
              awaitingFullscreenCompletion = true;
              window.setFullScreen?.(true);
            }
          } finally {
            applyingRestore = false;
          }
        } catch (error) {
          cancelRestoreContinuation();
          pendingRestore = false;
          report(error);
        }
        try {
          capture();
        } catch (error) {
          report(error);
        }
      });
      fullscreenRestore.unref?.();
    } catch (error) {
      cancelRestoreContinuation();
      report(error);
    }
  };

  const applyRestore = () => {
    if (restoreCalled || frozen || disposed || isDestroyed()) return;
    restoreCalled = true;
    if (!saved) return;
    applyingRestore = true;
    try {
      const fullscreenFulfilled =
        saved.fullScreen && !awaitingFullscreenCompletion && mode("isFullScreen");
      if (saved.maximized && !fullscreenFulfilled) {
        const maximized = mode("isMaximized");
        awaitingMaximizedRestore = saved.fullScreen;
        maximizeRestoreObserved = maximized;
        if (!maximized) window.maximize?.();
        // A visible window may already report maximized while Cocoa's zoom
        // delegate is unwinding. Apply the same transition barrier either way.
        continueFullscreenRestore();
      }
      if (frozen || disposed || isDestroyed()) return;
      const deferFullscreen = awaitingMaximizedRestore || fullscreenRestore;
      if (!deferFullscreen && saved.fullScreen !== mode("isFullScreen")) {
        awaitingFullscreenCompletion = saved.fullScreen;
        window.setFullScreen?.(saved.fullScreen);
      }
      if (!saved.maximized && !saved.fullScreen && mode("isMaximized")) window.unmaximize?.();
    } catch (error) {
      cancelRestoreContinuation();
      pendingRestore = false;
      report(error);
    } finally {
      applyingRestore = false;
    }
    capture();
  };

  const controller = {
    restore() {
      if (restoreRequested || frozen || disposed || isDestroyed()) return;
      restoreRequested = true;
      if (!saved || showReady) applyRestore();
    },
    boundsChanged() {
      if (frozen || disposed || isDestroyed()) return;
      try {
        if (mode("isMinimized") || mode("isMaximized") || mode("isFullScreen")) return;
        changed("bounds-changed", false);
      } catch (error) {
        report(error);
      }
    },
    freeze() {
      if (frozen || disposed) return;
      cancelRestoreContinuation();
      try {
        capture();
      } catch (error) {
        report(error);
      }
      frozen = true;
      flush();
    },
    dispose() {
      // Closed HWNDs have invalid bounds. The event cache or pre-hide freeze
      // is authoritative here, including on the forced-destroy path.
      stop(true);
    },
  };

  const listen = (event, listener) => {
    window.on(event, listener);
    listeners.push([event, listener]);
  };
  listen("show", () => {
    if (!saved || showReady || showRestore || frozen || disposed || isDestroyed()) return;
    try {
      // Showing a hidden Cocoa window is asynchronous. Its mode transitions
      // must start after the first actual show notification has unwound.
      showRestore = setImmediate(() => {
        showRestore = undefined;
        if (frozen || disposed || isDestroyed()) return;
        try {
          if (window.isVisible?.() === false) return;
          showReady = true;
          if (restoreRequested) applyRestore();
        } catch (error) {
          report(error);
        }
      });
      showRestore.unref?.();
    } catch (error) {
      report(error);
    }
  });
  for (const event of ["move", "resize", "resized"])
    listen(event, () => {
      changed(event, false);
      continueFullscreenRestore();
    });
  for (const event of [
    "maximize",
    "unmaximize",
    "enter-full-screen",
    "leave-full-screen",
    "restore",
  ])
    listen(event, () => {
      if (event === "enter-full-screen") awaitingFullscreenCompletion = false;
      changed(event, true);
      if (event === "maximize" && awaitingMaximizedRestore) {
        maximizeRestoreObserved = true;
        continueFullscreenRestore();
      }
    });
  listen("closed", controller.dispose);
  // Native restoration may still be deferred until Show(). Capture memory now,
  // but never replace native fallback state merely by constructing a window.
  try {
    showReady = window.isVisible?.() !== false;
    capture();
  } catch (error) {
    report(error);
  }
  return { controller, discard: () => stop(false) };
}

module.exports = { createWindowStateController, validWindowBounds };
