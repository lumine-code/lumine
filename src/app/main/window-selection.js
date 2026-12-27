"use strict";

// Renderer requests with an explicit destination (for example a drop with
// here: true) inherit its mode when the caller supplied no flags.
function windowMode(devMode, safeMode, target) {
  return {
    devMode: process.env.LUMINE_DEV_MODE === "1" || Boolean(devMode ?? target?.devMode),
    safeMode: Boolean(safeMode ?? target?.safeMode),
  };
}

function compatible(window, { devMode, safeMode }) {
  return (
    !window.isSpecWindow() &&
    Boolean(window.devMode) === devMode &&
    Boolean(window.safeMode) === safeMode
  );
}

// getLastFocusedWindow already excludes closing windows and preserves focus
// order. Apply the same mode check at every level of the search.
function selectPathWindow(getLastFocusedWindow, locations, options) {
  if (!locations.some((location) => location.pathToOpen)) return;
  const { window, newWindow, windowStateId, reuseEmptyWindow, addToLastWindow } = options;
  const find = (accept) =>
    getLastFocusedWindow(
      (candidate) => compatible(candidate, options) && (!accept || accept(candidate)),
    );
  const empty = (candidate) => !candidate.hasProjectPaths();
  if (newWindow) {
    // Restoring a saved window must preserve its own identity.
    if (!windowStateId && reuseEmptyWindow) return find(empty);
    return;
  }
  if (window && !window.isClosing() && compatible(window, options)) return window;

  const owner = find((candidate) => candidate.containsLocations(locations));
  if (owner) return owner;
  if (addToLastWindow) return find();
  const available = find(empty);
  if (available) return available;
  if (locations.every((location) => !location.isDirectory)) return find();
}

function selectURIWindow(getLastFocusedWindow, location, mode) {
  if (location) {
    const owner = getLastFocusedWindow(
      (window) => compatible(window, mode) && window.containsLocation(location),
    );
    if (owner) return owner;
  }
  return getLastFocusedWindow((window) => compatible(window, mode));
}

module.exports = { windowMode, selectPathWindow, selectURIWindow };
