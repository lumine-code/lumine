const { ipcMain } = require("electron");
const { randomUUID } = require("node:crypto");

const COMMITTED_CLOSE_TIMEOUT_MS = 8000;
const FORCE_CLOSE_TIMEOUT_MS = 2000;

module.exports = class WindowUnloadRequest {
  #window;
  #onFinish;
  #resolve;

  constructor(browserWindow, reason, onFinish) {
    this.#window = browserWindow;
    this.#onFinish = onFinish;
    this.id = randomUUID();
    this.reason = reason;
    this.committed = false;
    this.completed = false;
    this.promise = new Promise((resolve) => (this.#resolve = resolve));
  }

  listen() {
    ipcMain.on("did-prepare-to-unload", this.#onReply);
    this.#window.once("closed", this.#onClosed);
  }

  #onReply = (event, result) => {
    if (
      event.sender === this.#window.webContents &&
      result &&
      typeof result === "object" &&
      result.id === this.id
    )
      this.finish(this.committed || result.approved === true);
  };

  #onClosed = () => {
    this.dispose();
    this.finish(true);
  };

  finish(approved) {
    if (this.completed) return;
    this.completed = true;
    ipcMain.removeListener("did-prepare-to-unload", this.#onReply);
    if (!approved) this.dispose();
    this.#onFinish(approved);
    this.#resolve(approved);
  }

  // Give the hidden renderer time to finish cleanup. If normal close still
  // gets stuck, release the native window after its beforeunload grace period.
  startCloseTimeout(close) {
    this.closeTimer = setTimeout(() => {
      if (this.#window.isDestroyed()) return;
      console.warn("Window cleanup did not finish after committing its close");
      this.destroyTimer = setTimeout(() => {
        if (!this.#window.isDestroyed()) this.#window.destroy();
      }, FORCE_CLOSE_TIMEOUT_MS);
      this.destroyTimer.unref?.();
      close();
    }, COMMITTED_CLOSE_TIMEOUT_MS);
    this.closeTimer.unref?.();
  }

  dispose() {
    clearTimeout(this.closeTimer);
    clearTimeout(this.destroyTimer);
    ipcMain.removeListener("did-prepare-to-unload", this.#onReply);
    this.#window.removeListener("closed", this.#onClosed);
  }
};
