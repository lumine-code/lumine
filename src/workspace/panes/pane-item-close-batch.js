const { fileEditorForItem } = require("../items/item-text-editors");

function documentForItem(item) {
  return item.getPaneItemDocument?.() ?? fileEditorForItem(item)?.getBuffer() ?? item;
}

function remainingDocuments(workspace, closing) {
  const documents = new Set();
  for (const item of workspace?.getPaneItems() ?? []) {
    if (!closing.has(item) && !item.isDestroyed?.()) documents.add(documentForItem(item));
  }
  return documents;
}

function currentView({ pane, item, index, document }) {
  return (
    !pane.isDestroyed?.() &&
    pane.itemAtIndex(index) === item &&
    !item.isDestroyed?.() &&
    documentForItem(item) === document
  );
}

function saveState(item) {
  const buffer = fileEditorForItem(item)?.getBuffer();
  return {
    revision: item.getPaneItemRevision?.(),
    textRevision: buffer?.getTextRevision(),
    pathRevision: buffer?.getPathRevision(),
    uri: item.getURI?.() ?? item.getUri?.(),
    fileState: item.getFileState?.(),
    pending: item.hasPendingChanges?.() === true,
  };
}

function needsNewApproval(view, options, before, after) {
  return (
    (before.revision !== after.revision ||
      before.textRevision !== after.textRevision ||
      before.pathRevision !== after.pathRevision ||
      before.uri !== after.uri ||
      before.fileState !== after.fileState ||
      before.pending !== after.pending) &&
    view.pane.shouldPromptToSaveItem(view.item, options)
  );
}

async function confirmItemsClose(workspace, entries, options = {}, commit) {
  if (!entries.length) return commit ? commit() : true;
  // Callers supply all tabs in each closing pane, in pane order. Use their
  // slots for constant-time ownership checks while prompts are pending.
  const paneSizes = new Map();
  const closing = new Map();
  for (const { pane, item } of entries) {
    const index = paneSizes.get(pane) ?? 0;
    paneSizes.set(pane, index + 1);
    closing.set(item, { pane, item, index, document: documentForItem(item) });
  }

  const remaining = remainingDocuments(workspace, closing);
  const approvals = new Map();
  for (const view of closing.values()) {
    const { pane, item, document } = view;
    if (approvals.has(document)) continue;
    if (!currentView(view)) return false;
    const lastView = !remaining.has(document);
    const promptOptions = { ...options, lastView };
    const before = lastView && saveState(item);
    if (!(await pane.promptToSaveItem(item, promptOptions))) return false;
    if (!currentView(view)) return false;
    // Saving can legitimately change a revision. A discard may not cover
    // edits made during the prompt or during a later document's save.
    const after = lastView && saveState(item);
    if (lastView && needsNewApproval(view, promptOptions, before, after)) return false;
    approvals.set(document, { view, promptOptions, after });
  }

  for (const [pane, size] of paneSizes) {
    if (pane.itemAtIndex(size) !== undefined) return false;
  }
  for (const view of closing.values()) if (!currentView(view)) return false;

  let surviving;
  for (const [document, { view, promptOptions, after }] of approvals) {
    if (promptOptions.lastView) {
      if (needsNewApproval(view, promptOptions, after, saveState(view.item))) return false;
    } else {
      // Another window may have closed its copy while we were waiting.
      surviving ??= remainingDocuments(workspace, closing);
      if (
        !surviving.has(document) &&
        view.pane.shouldPromptToSaveItem(view.item, { ...options, lastView: true })
      )
        return false;
    }
  }
  // Two panes can both observe the other's split. Commit before yielding
  // so the second validation sees whether that other view still exists.
  return commit ? commit() : true;
}

module.exports = { confirmItemsClose, documentForItem, saveState, needsNewApproval };
