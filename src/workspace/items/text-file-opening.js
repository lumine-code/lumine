"use strict";

const waitWithSignal = require("../../base/wait-with-signal");
const TextEditor = require("../../editor/text-editor");
const { LARGE_DOCUMENT_UNITS } = require("../../editor/document-cost-policy");
const { normalizePathOpening } = require("./path-opener-registry");

function initialUnwrappedMetrics(workspace, buffer, options, isCurrent) {
  if (
    options.activateItem === false ||
    (buffer.getTextSnapshot?.().maxLineSpan ?? 0) < LARGE_DOCUMENT_UNITS
  )
    return;

  // A retained buffer can lose its final view on the next turn. Hand its
  // metrics to the new editor synchronously without retaining another view.
  if (buffer.isRetained()) {
    return workspace.getTextEditorsForBuffer(buffer)[0]?.displayLayer.shareUnwrappedMetrics();
  }
  const previous = options.pane?.getActiveItem() ?? workspace.getActiveTextEditor();
  if (!(previous instanceof TextEditor) || !(previous.getDefaultCharWidth() > 0)) return;
  const row =
    Number.isSafeInteger(options.initialLine) && options.initialLine > 0
      ? Math.min(options.initialLine, buffer.getLastRow())
      : 0;
  if (buffer.lineLengthForRow(row) >= LARGE_DOCUMENT_UNITS) {
    // Leave the previous item visible during this request's preparation.
    return previous.displayLayer.prepareUnwrappedMetrics(buffer, row, isCurrent);
  }
}

module.exports = async function openTextFile(
  workspace,
  uri,
  options,
  { probe, requests, openRequest, isCurrent },
) {
  if (!isCurrent()) return;
  const filePath = normalizePathOpening(workspace.project.resolvePath(uri)).uri;
  // A tree preview changes the visible item while leaving keyboard focus
  // in the tree. Only activateItem:false denotes a background read.
  if (openRequest?.filePath && !options.split && options.activateItem !== false) {
    requests.observeFileLoad(openRequest);
  }
  const signal = openRequest?.controller.signal ?? options.signal;
  const fileSize = filePath == null ? -1 : await probe.size(filePath, isCurrent, signal);
  if (!isCurrent()) return;

  if (fileSize >= workspace.config.get("core.warnOnLargeFileLimit") * 1048576) {
    const response = await workspace.applicationDelegate.confirm({
      message: "Open this large file?",
      detail: `This file is ${(fileSize / 1048576).toFixed(1)} MB. Loading it may take time and use substantial memory.`,
      buttons: ["Proceed", "Cancel"],
    });
    if (!isCurrent()) return;
    if (response === 1) throw Object.assign(new Error(), { code: "CANCELLED" });
  }

  const opening = workspace.project.openBufferForEditor(filePath, signal, fileSize);
  let buffer, editor;
  try {
    if (options.activateItem !== false) {
      workspace.grammarRegistry?.prepareFileSyntax?.(filePath, fileSize);
    }
    buffer = await opening.result;
    if (!isCurrent() || buffer.isDestroyed()) return;
    let metrics = initialUnwrappedMetrics(workspace, buffer, options, isCurrent);
    if (metrics?.then) {
      metrics = await metrics;
      if (!isCurrent() || buffer.isDestroyed()) return;
    }
    try {
      const params = { buffer, autoHeight: false, ...options };
      if (metrics) params.initialUnwrappedMetrics = metrics;
      editor = workspace.textEditorFactory.build(params);
    } catch (error) {
      if (openRequest) openRequest.synchronousFailure = { error };
      throw error;
    }
  } finally {
    opening.release();
  }

  // After construction the editor owns the buffer. Until presentation,
  // a failed or superseded preparation must also release the new editor.
  try {
    if (options.activateItem !== false) {
      const preparation = buffer
        .getLanguageMode()
        .prepareInitialHighlighting?.(options.initialLine ?? editor.getCursorBufferPosition().row);
      if (preparation) await waitWithSignal(preparation, signal, () => undefined);
    }
  } catch (error) {
    editor.destroy();
    throw error;
  }
  if (!isCurrent()) {
    editor.destroy();
    return;
  }
  return editor;
};
