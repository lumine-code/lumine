const TextEditor = require("./text-editor");

// Scope the shared writes to one Save All command. Prompt in the active
// view's window when the same buffer also has an earlier tab elsewhere.
module.exports = class PaneItemSaveBatch {
  constructor(activePane) {
    this.pane = activePane;
    this.preferred = activePane?.getActiveItem();
    this.writes = new Map();
  }

  save(pane, item) {
    if (!(item instanceof TextEditor)) return pane.saveItem(item);
    const buffer = item.getBuffer();
    if (this.writes.has(buffer)) return this.writes.get(buffer);
    const preferred = this.preferred;
    if (
      preferred !== item &&
      preferred instanceof TextEditor &&
      !preferred.isDestroyed() &&
      preferred.getBuffer() === buffer &&
      this.pane.hasAttachedItem(preferred) &&
      typeof preferred.savePendingChanges !== "function"
    ) {
      pane = this.pane;
      item = preferred;
    }
    const write = pane.saveItem(item);
    this.writes.set(buffer, write);
    return write;
  }
};
