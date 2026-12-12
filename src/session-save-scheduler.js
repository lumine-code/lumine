const timers = require("node:timers");
const MAX_WAIT_MS = 15_000;

// Limit automatic checkpoints to one active write and one trailing request.
// Explicit saves and project transitions are ordered by ProjectStateController.
module.exports = class SessionSaveScheduler {
  #debounce;
  #deadline;
  #idle;
  #writing = false;
  #pendingWindow;
  #paused = false;
  #disposed = false;

  constructor(mainWindow, save) {
    this.mainWindow = mainWindow;
    this.save = save;
  }

  request(window, delay) {
    if (this.#disposed) return;
    this.#cancelCallbacks();
    this.#pendingWindow = window ?? this.mainWindow;
    if (this.#paused) return;
    // Busy windows can keep cancelling their idle callbacks. Place a bound
    // on one burst of input without overlapping a write already in progress.
    this.#deadline ??= timers.setTimeout(() => {
      this.#deadline = undefined;
      this.#cancelCallbacks();
      if (!this.#writing) void this.#flush();
    }, MAX_WAIT_MS);
    this.#debounce = timers.setTimeout(() => {
      this.#debounce = undefined;
      this.#requestIdle();
    }, delay);
  }

  #requestIdle() {
    if (!this.#pendingWindow || this.#writing || this.#paused || this.#debounce) return;
    const window = this.#pendingWindow.closed ? this.mainWindow : this.#pendingWindow;
    if (!window.requestIdleCallback) return void this.#flush();
    const idle = { window };
    this.#idle = idle;
    idle.handle = window.requestIdleCallback(
      () => {
        if (this.#idle !== idle) return;
        this.#idle = undefined;
        void this.#flush();
      },
      { timeout: 1000 },
    );
  }

  async #flush() {
    timers.clearTimeout(this.#deadline);
    this.#deadline = undefined;
    this.#pendingWindow = undefined;
    this.#writing = true;
    try {
      await this.save();
    } catch (error) {
      if (error?.code !== "ABORT_ERR" && !this.#disposed)
        console.error("Unable to save the workspace snapshot", error);
    } finally {
      this.#writing = false;
      this.#requestIdle();
    }
  }

  #cancelCallbacks() {
    timers.clearTimeout(this.#debounce);
    this.#debounce = undefined;
    const idle = this.#idle;
    this.#idle = undefined;
    if (idle && !idle.window.closed) idle.window.cancelIdleCallback?.(idle.handle);
  }

  releaseWindow(window) {
    if (this.#pendingWindow !== window) return;
    this.#pendingWindow = this.mainWindow;
    if (this.#idle?.window === window) {
      this.#cancelCallbacks();
      this.#requestIdle();
    }
  }

  pause() {
    this.#paused = true;
    timers.clearTimeout(this.#deadline);
    this.#deadline = undefined;
    this.#cancelCallbacks();
  }

  resume() {
    this.#paused = false;
    this.#requestIdle();
  }

  dispose() {
    this.#disposed = true;
    this.#pendingWindow = undefined;
    this.pause();
  }
};
