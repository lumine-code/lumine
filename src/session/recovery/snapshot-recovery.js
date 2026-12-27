"use strict";

const { SESSION_STATE_VERSION } = require("../storage/state-schema");

const DIRTY_FLAGS = ["modified", "dirty", "isModified"];
const RAW_CONTENT_KEYS = new Set([
  "text",
  "content",
  "contents",
  "source",
  "rows",
  "cells",
  "notebookData",
]);

function isRecord(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function parseSnapshot(serialized) {
  let state;
  try {
    state = JSON.parse(serialized)?.value;
  } catch {
    return null;
  }
  // Unknown state versions may use a different recovery contract. Retention
  // must not turn an unreadable snapshot into permanent loss of user work.
  if (!isRecord(state) || state.version !== SESSION_STATE_VERSION) return null;
  if (
    state.project != null &&
    (!isRecord(state.project) || !Array.isArray(state.project.buffers))
  ) {
    return null;
  }
  if (
    state.project?.buffers.some(
      (buffer) =>
        !isRecord(buffer) || (buffer.filePath != null && typeof buffer.filePath !== "string"),
    )
  )
    return null;
  if (state.workspace != null && !isRecord(state.workspace)) return null;
  if (
    state.workspace?.paneContainers != null &&
    (!isRecord(state.workspace.paneContainers) ||
      Object.values(state.workspace.paneContainers).some(
        (container) => container != null && !isRecord(container),
      ))
  )
    return null;
  if (state.documentStates != null && !isRecord(state.documentStates)) return null;
  return state;
}

function someObject(root, predicate) {
  const pending = [root];
  while (pending.length > 0) {
    const value = pending.pop();
    if (value === null || typeof value !== "object") continue;
    if (predicate(value)) return true;
    for (const child of Object.values(value)) {
      if (child !== null && typeof child === "object") pending.push(child);
    }
  }
  return false;
}

function containsRecovery(state) {
  if (
    state.project?.buffers.some(
      (buffer) => !isRecord(buffer) || Object.hasOwn(buffer, "text") || !buffer.filePath,
    )
  ) {
    return true;
  }
  if (
    someObject(state, (value) => {
      if (DIRTY_FLAGS.some((flag) => value[flag] === true)) return true;
      if (value.fileState != null && value.fileState !== "unmodified") return true;
      // A source controller can retain an untitled buffer outside Project.
      // An explicitly clean projection is rebuildable; an unclassified one
      // may be the only copy of edits from an older package generation.
      if (
        Object.hasOwn(value, "text") &&
        Object.hasOwn(value, "defaultMarkerLayerId") &&
        !value.filePath &&
        value.fileState !== "unmodified"
      ) {
        return true;
      }
      return false;
    })
  ) {
    return true;
  }
  // Pane items may own documents outside the core buffer registry. Unknown
  // serialized source, cell or row data is preserved rather than assuming a
  // package can reconstruct it from disk.
  return someObject(state.workspace, (value) =>
    Object.entries(value).some(
      ([key, content]) =>
        RAW_CONTENT_KEYS.has(key) && content != null && typeof content !== "number",
    ),
  );
}

module.exports = { parseSnapshot, containsRecovery };
