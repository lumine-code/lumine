const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const { createWindowStateController, validWindowBounds } = require("./window-state-controller");

function normalizeState(state) {
  if (
    !validWindowBounds(state?.bounds) ||
    typeof state.maximized !== "boolean" ||
    typeof state.fullScreen !== "boolean"
  )
    return null;
  const { x, y, width, height } = state.bounds;
  return {
    bounds: { x, y, width, height },
    maximized: state.maximized,
    fullScreen: state.fullScreen,
  };
}

// Geometry belongs to the native window identity, independently of documents.
// Each identity has its own atomic file, so one closing window cannot overwrite
// another window's state or leave a partially written profile-wide document.
module.exports = class WindowStateStore {
  #controllers = new Map();

  constructor({ directory, displayService, onError } = {}) {
    if (typeof directory !== "string" || !directory)
      throw new TypeError("A window state directory is required");
    this.directory = directory;
    this.displayService = displayService;
    this.onError =
      onError ??
      ((error, name) => console.error(`Unable to persist window state for ${name}`, error));
  }

  pathForName(name) {
    if (typeof name !== "string" || !name)
      throw new TypeError("A window state identity is required");
    const digest = crypto.createHash("sha256").update(name).digest("hex");
    return path.join(this.directory, `${digest}.json`);
  }

  read(name) {
    let record;
    try {
      record = JSON.parse(fs.readFileSync(this.pathForName(name), "utf8"));
    } catch (error) {
      if (error.code === "ENOENT" || error instanceof SyntaxError) return null;
      throw error;
    }
    if (record?.version !== 1 || record.name !== name) return null;
    return normalizeState(record);
  }

  write(name, state) {
    const normalized = normalizeState(state);
    if (!normalized) throw new TypeError("Invalid window state");
    const destination = this.pathForName(name);
    fs.mkdirSync(this.directory, { recursive: true });
    const temporary = `${destination}.${process.pid}.${crypto.randomUUID()}.tmp`;
    try {
      fs.writeFileSync(temporary, JSON.stringify({ version: 1, name, ...normalized }), {
        encoding: "utf8",
        flag: "wx",
      });
      fs.renameSync(temporary, destination);
    } catch (error) {
      try {
        fs.unlinkSync(temporary);
      } catch {
        // The original write/rename error is the useful failure to report.
      }
      throw error;
    }
  }

  clear(name) {
    this.#controllers.get(name)?.discard();
    try {
      fs.unlinkSync(this.pathForName(name));
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
  }

  clampBounds(bounds) {
    const area = this.displayService?.getDisplayMatching?.(bounds)?.workArea;
    if (!validWindowBounds(area)) return { ...bounds };
    const width = Math.min(bounds.width, area.width);
    const height = Math.min(bounds.height, area.height);
    return {
      x: Math.max(area.x, Math.min(bounds.x, area.x + area.width - width)),
      y: Math.max(area.y, Math.min(bounds.y, area.y + area.height - height)),
      width,
      height,
    };
  }

  getWindowOptions(name) {
    const state = this.#readForRestore(name);
    return state && this.clampBounds(state.bounds);
  }

  #readForRestore(name) {
    try {
      return this.read(name);
    } catch (error) {
      this.onError(error, name);
      return null;
    }
  }

  track(window, name) {
    this.pathForName(name);
    // A replacement generation must not be overwritten by its retired window's
    // delayed writes or eventual `closed` event.
    this.#controllers.get(name)?.controller.dispose();
    const saved = this.#readForRestore(name);
    let entry;
    entry = createWindowStateController({
      window,
      saved,
      clampBounds: (bounds) => this.clampBounds(bounds),
      write: (state) => this.write(name, state),
      report: (error) => this.onError(error, name),
      onDispose: () => {
        if (this.#controllers.get(name) === entry) this.#controllers.delete(name);
      },
    });
    this.#controllers.set(name, entry);
    return entry.controller;
  }
};
