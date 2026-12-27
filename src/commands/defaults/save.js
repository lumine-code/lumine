"use strict";

const { isSaveCancellationError } = require("../../buffer/file/save-errors");

function settleSaveCommand(result) {
  return Promise.resolve(result).catch((error) => {
    if (!isSaveCancellationError(error)) throw error;
  });
}

function documentItemForCommand(workspace, event) {
  return event?.context
    ? event.context.documentItem
    : workspace.getCenter().getActivePane().getActiveItem();
}

function canSaveItem(item, saveAs = false) {
  if (!item || item.isDestroyed?.()) return false;
  if (saveAs) return typeof item.saveAs === "function";
  const uri = item.getURI?.() ?? item.getUri?.();
  return typeof item[uri == null ? "saveAs" : "save"] === "function";
}

module.exports = { settleSaveCommand, canSaveItem, documentItemForCommand };
