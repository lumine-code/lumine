const TextEditor = require("../../editor/text-editor");

function sharedDocument(item) {
  return item instanceof TextEditor ? item.getBuffer() : item?.getPaneItemDocument?.();
}

// Scope the shared writes to one Save All command. Prompt in the active
// view's window when the same document also has an earlier tab elsewhere.
module.exports = class PaneItemSaveBatch {
  constructor(activePane) {
    this.pane = activePane;
    this.preferred = activePane?.getActiveItem();
    this.writes = new Map();
  }

  save(pane, item) {
    const document = sharedDocument(item);
    if (document == null) return pane.saveDirtyItem(item);
    if (this.writes.has(document)) return this.writes.get(document);
    const preferred = this.preferred;
    if (
      preferred !== item &&
      preferred &&
      this.pane.hasAttachedItem(preferred) &&
      sharedDocument(preferred) === document &&
      this.pane.isItemToSave(preferred)
    ) {
      pane = this.pane;
      item = preferred;
    }
    // A package can synchronously re-enter the batch from a save hook.
    const { promise, resolve, reject } = Promise.withResolvers();
    this.writes.set(document, promise);
    try {
      resolve(pane.saveDirtyItem(item));
    } catch (error) {
      reject(error);
    }
    return promise;
  }
};
