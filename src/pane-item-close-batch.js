const { fileEditorForItem } = require("./item-text-editors");

function documentForItem(item) {
  return item.getPaneItemDocument?.() ?? fileEditorForItem(item)?.getBuffer() ?? item;
}

function itemRevision(item) {
  return item.getPaneItemRevision?.() ?? fileEditorForItem(item)?.getBuffer().getTextRevision();
}

async function confirmItemsClose(workspace, entries, options = {}) {
  const closing = new Set(entries.map(({ item }) => item));
  const remaining = (workspace?.getPaneItems() ?? []).filter((item) => !closing.has(item));
  const confirmed = new Set();
  const approvals = [];
  for (const { pane, item } of entries) {
    const document = documentForItem(item);
    if (confirmed.has(document)) continue;
    const lastView = !remaining.some((candidate) => documentForItem(candidate) === document);
    const promptOptions = { ...options, lastView };
    if (!(await pane.promptToSaveItem(item, promptOptions))) return false;
    confirmed.add(document);
    // An auxiliary close destroys its last views without a session checkpoint.
    if (options.windowCloseRequested === false && lastView) {
      const revision = itemRevision(item);
      const state = item.getFileState?.();
      approvals.push(
        () =>
          (itemRevision(item) !== revision || item.getFileState?.() !== state) &&
          pane.shouldPromptToSaveItem(item, promptOptions),
      );
    }
  }
  return !approvals.some((hasNewChanges) => hasNewChanges());
}

module.exports = { confirmItemsClose, documentForItem };
