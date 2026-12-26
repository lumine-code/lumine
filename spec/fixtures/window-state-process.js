const assert = require("node:assert/strict");
const { app, BrowserWindow, screen } = require("electron");
const WindowStateStore = require("../../src/app/main/window-state-store");
const { windowStateOptions } = require("../../src/app/main/window-state-persistence");

const name = "lumine-window-restart-spec";
const stage = process.env.LUMINE_WINDOW_STATE_STAGE;
const nativeTrace = [];
const nativeTraceStartedAt = Date.now();
let nativeTraceSequence = 0;

function recordNativeState(window, point, args) {
  const entry = {
    sequence: ++nativeTraceSequence,
    elapsedMs: Date.now() - nativeTraceStartedAt,
    stage,
    point,
    ...(args ? { args } : {}),
  };
  try {
    if (window.isDestroyed()) entry.destroyed = true;
    else {
      Object.assign(entry, {
        visible: window.isVisible(),
        maximized: window.isMaximized(),
        fullScreen: window.isFullScreen(),
        minimized: window.isMinimized(),
        bounds: window.getBounds(),
        normalBounds: window.getNormalBounds(),
      });
    }
  } catch (error) {
    entry.error = error.message;
  }
  nativeTrace.push(entry);
  if (nativeTrace.length > 64) nativeTrace.shift();
}

function traceNativeTransitions(window) {
  for (const event of [
    "show",
    "maximize",
    "unmaximize",
    "enter-full-screen",
    "leave-full-screen",
    "move",
    "resize",
    "resized",
  ])
    window.on(event, () => recordNativeState(window, `event:${event}`));
  for (const method of ["maximize", "setFullScreen"]) {
    const original = window[method];
    window[method] = function (...args) {
      recordNativeState(window, `call:${method}`, args);
      try {
        return Reflect.apply(original, this, args);
      } finally {
        recordNativeState(window, `return:${method}`, args);
      }
    };
  }
}

app.setPath("userData", process.env.LUMINE_WINDOW_STATE_PROFILE);

async function change(window, event, operation, complete, description = event) {
  if (complete()) return;
  await new Promise((resolve, reject) => {
    const events = [...new Set([event, "move", "resize"])];
    let observed = event === "resize";
    const cleanup = () => {
      clearTimeout(timeout);
      clearInterval(boundsPoll);
      for (const [name, listener] of listeners) window.removeListener(name, listener);
    };
    const changed = () => {
      if (observed && complete()) {
        cleanup();
        resolve();
      }
    };
    const timeout = setTimeout(() => {
      cleanup();
      reject(
        new Error(
          `Missing native ${description}: ${JSON.stringify({
            bounds: window.getBounds(),
            normalBounds: window.getNormalBounds(),
            maximized: window.isMaximized(),
            fullScreen: window.isFullScreen(),
            minimized: window.isMinimized(),
          })}`,
        ),
      );
    }, 10000);
    const listeners = events.map((name) => [
      name,
      () => {
        if (name === event) observed = true;
        changed();
      },
    ]);
    // X11 can update getNormalBounds() after the final move/resize notification.
    // Recheck the requested geometry within the same deadline.
    const boundsPoll =
      process.platform === "linux" && event === "resize" ? setInterval(changed, 25) : null;
    for (const [name, listener] of listeners) window.on(name, listener);
    operation();
    if (event === "resize") changed();
  });
}

function modeEvent(window, event) {
  return change(
    window,
    event,
    () => {},
    () => (event === "maximize" ? window.isMaximized() : window.isFullScreen()),
  );
}

const matchesBounds = (window, expected) => {
  const actual = window.getNormalBounds();
  return Object.keys(expected).every((key) => actual[key] === expected[key]);
};

app
  .whenReady()
  .then(async () => {
    const area = screen.getPrimaryDisplay().workArea;
    const rectangle = (inset, size) => ({
      x: area.x + Math.floor(area.width * inset),
      y: area.y + Math.floor(area.height * inset),
      width: Math.floor(area.width * size),
      height: Math.floor(area.height * size),
    });
    // Reuse the initial display's exact targets across every process and mode.
    const bounds = process.env.LUMINE_WINDOW_STATE_TARGET_BOUNDS
      ? JSON.parse(process.env.LUMINE_WINDOW_STATE_TARGET_BOUNDS)
      : {
          initial: rectangle(0.08, 0.5),
          resized: rectangle(0.1, 0.55),
          final: rectangle(0.12, 0.6),
        };
    const store = new WindowStateStore({
      directory: process.env.LUMINE_WINDOW_STATE_DIRECTORY,
      displayService: screen,
    });
    const window = new BrowserWindow({
      ...(stage === "initial" ? bounds.initial : { x: 16, y: 16, width: 400, height: 300 }),
      ...windowStateOptions(name, { enabled: true, store }, BrowserWindow),
      frame: false,
      // Non-focusable Linux windows bypass the window manager and cannot maximize.
      focusable: process.platform !== "win32",
      show: false,
    });
    traceNativeTransitions(window);
    const state = store.track(window, name);
    // Native window state can be restored before any renderer navigation.
    const snapshot = store.read(name);
    const shown = change(window, "show", () => {}, () => window.isVisible());
    const restored = snapshot?.fullScreen
      ? modeEvent(window, "enter-full-screen")
      : snapshot?.maximized
        ? modeEvent(window, "maximize")
        : Promise.resolve();
    // Maximizing a hidden macOS window emits a synthetic early event. Show it
    // first so the armed listener observes completion of the native zoom.
    window.showInactive();
    state.restore();
    // Normal mode restoration also starts after the actual show callback unwinds.
    // Observe that startup boundary before issuing this stage's next operation.
    await shown;
    await new Promise(setImmediate);
    await restored;
    const expectedNormalBounds =
      stage === "initial"
        ? bounds.initial
        : snapshot && !snapshot.fullScreen && !snapshot.maximized
          ? snapshot.bounds
          : null;
    if (process.platform === "linux" && expectedNormalBounds) {
      // Showing a normal X11 window can precede the window manager's placement.
      await change(
        window,
        "resize",
        () => {},
        () => matchesBounds(window, expectedNormalBounds),
        "normal window placement",
      );
    }
    const start = {
      bounds: window.getNormalBounds(),
      maximized: window.isMaximized(),
    };
    if (stage === "maximize") {
      assert.deepEqual(start, { bounds: bounds.initial, maximized: false });
      await change(
        window,
        "maximize",
        () => window.maximize(),
        () => window.isMaximized(),
      );
    } else if (stage === "unmaximize") {
      assert.deepEqual(start, { bounds: bounds.initial, maximized: true });
      await change(
        window,
        "unmaximize",
        () => window.unmaximize(),
        () => !window.isMaximized(),
      );
    } else if (stage === "resize") {
      assert.deepEqual(start, { bounds: bounds.initial, maximized: false });
      await change(
        window,
        "resize",
        () => window.setBounds(bounds.resized),
        () => matchesBounds(window, bounds.resized),
      );
      assert.deepEqual(window.getNormalBounds(), bounds.resized);
    } else if (stage === "resize-maximize") {
      assert.deepEqual(start, { bounds: bounds.resized, maximized: false });
      await change(
        window,
        "resize",
        () => window.setBounds(bounds.final),
        () => matchesBounds(window, bounds.final),
      );
      await change(
        window,
        "maximize",
        () => window.maximize(),
        () => window.isMaximized(),
      );
    } else if (stage === "minimize") {
      assert.deepEqual(start, { bounds: bounds.final, maximized: true });
      await change(
        window,
        "minimize",
        () => window.minimize(),
        () => window.isMinimized(),
      );
    } else if (stage === "final") {
      assert.deepEqual(start, { bounds: bounds.final, maximized: true });
    } else if (stage === "fullscreen") {
      assert.deepEqual(start, { bounds: bounds.final, maximized: true });
      await change(
        window,
        "enter-full-screen",
        () => window.setFullScreen(true),
        () => window.isFullScreen(),
      );
    } else if (stage === "verify-fullscreen") {
      assert.deepEqual(store.read(name).bounds, bounds.final);
      assert.equal(window.isFullScreen(), true);
    } else if (stage === "leave-fullscreen") {
      const trace = (point) => {
        if (process.platform !== "linux") return;
        console.log(
          `WINDOW_STATE_TRANSITION ${JSON.stringify({
            point,
            maximized: window.isMaximized(),
            fullScreen: window.isFullScreen(),
            bounds: window.getBounds(),
            normalBounds: window.getNormalBounds(),
          })}`,
        );
      };
      await change(
        window,
        "leave-full-screen",
        () => window.setFullScreen(false),
        () => !window.isFullScreen(),
      );
      trace("before-maximize-barrier");
      // X11 restores the backing maximized mode after leaving fullscreen.
      if (process.platform === "linux" && snapshot?.maximized)
        await modeEvent(window, "maximize");
      if (process.platform === "darwin" && snapshot?.maximized) {
        // Cocoa can finish leaving the Space before restoring the backing zoom.
        await change(
          window,
          "resize",
          () => {},
          () => window.isMaximized(),
          "restore the backing maximized mode",
        );
        await new Promise(setImmediate);
      }
      trace("after-maximize-barrier");
      await change(
        window,
        "unmaximize",
        () => window.unmaximize(),
        () => !window.isMaximized(),
      );
      trace("after-unmaximize");
      await change(
        window,
        "resize",
        () => {},
        () => matchesBounds(window, bounds.final),
      );
      assert.equal(window.isMaximized(), false);
      assert.deepEqual(window.getNormalBounds(), bounds.final);
    } else if (stage === "verify-normal") {
      assert.deepEqual(start, { bounds: bounds.final, maximized: false });
    } else if (stage === "explicit-resize") {
      assert.deepEqual(start, { bounds: bounds.final, maximized: false });
      // On macOS setBounds exits zoom directly through setFrame, without the
      // unmaximize event. Exercise that platform's implicit mode change too.
      if (process.platform === "darwin") {
        await change(
          window,
          "maximize",
          () => window.maximize(),
          () => window.isMaximized(),
        );
      }
      // Start the next native operation after the mode delegate has unwound.
      await new Promise((resolve) => setImmediate(resolve));
      await change(
        window,
        "resize",
        () => {
          window.setBounds(bounds.resized);
          state.boundsChanged();
        },
        () => matchesBounds(window, bounds.resized),
        "explicit resize target",
      );
      assert.equal(window.isMaximized(), false);
      assert.deepEqual(window.getNormalBounds(), bounds.resized);
    } else if (stage === "verify-explicit-resize") {
      assert.deepEqual(start, { bounds: bounds.resized, maximized: false });
    }
    // No persistence-settle delay: save and tear down in the same turn as the
    // observed native change, including a resize immediately before maximizing.
    state.freeze();
    assert.equal(Object.hasOwn(store.read(name), "kiosk"), false);
    const result = {
      stage,
      start,
      targets: bounds,
      area,
      actual: {
        maximized: window.isMaximized(),
        fullScreen: window.isFullScreen(),
        minimized: window.isMinimized(),
        bounds: window.getNormalBounds(),
      },
      saved: store.read(name),
    };
    await new Promise((resolve, reject) => {
      process.stdout.write(`WINDOW_STATE_RESULT ${JSON.stringify(result)}\n`, (error) => {
        if (error) reject(error);
        else resolve();
      });
    });
    if (process.platform === "darwin" && result.actual.fullScreen) {
      // Release the fullscreen Space before the next fixture process opens its
      // window. The saved fullscreen intent remains frozen during teardown.
      await new Promise(setImmediate);
      await change(
        window,
        "leave-full-screen",
        () => window.setFullScreen(false),
        () => !window.isFullScreen(),
        "leave fullscreen before fixture exit",
      );
      assert.deepEqual(store.read(name), result.saved);
    }
    // Let the native mode callback unwind. The snapshot has already been
    // frozen and reported, so teardown can bypass the page's close handshake.
    await new Promise(setImmediate);
    window.destroy();
    app.exit(0);
  })
  .catch((error) => {
    console.error(`WINDOW_STATE_TRACE ${JSON.stringify(nativeTrace)}`);
    console.error(error);
    for (const window of BrowserWindow.getAllWindows()) window.destroy();
    app.exit(1);
  });
