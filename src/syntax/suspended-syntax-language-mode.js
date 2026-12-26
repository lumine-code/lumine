const NullLanguageMode = require("./null-language-mode");
const Notification = require("../ui/notification");

const SIZE_LIMIT = Object.freeze({ available: false, reason: "size" });

module.exports = class SuspendedSyntaxLanguageMode extends NullLanguageMode {
  constructor({ buffer, grammar }) {
    super({ buffer, grammar });
    this.syntaxAvailability = SIZE_LIMIT;
  }

  notify(notifications, enable) {
    if (!notifications || this.notification) return;
    let action = enable;
    const notification = new Notification("warning", "Syntax analysis is paused", {
      dismissable: true,
      description: "This document reached the syntax size limit. Editing and saving are available.",
      detail: this.buffer.getPath() || "Untitled document",
      buttons: [{ text: "Enable Syntax Analysis", onDidClick: () => action?.() }],
    });
    this.notification = notification;
    // The notification log can outlive the mode and its document.
    notification.onDidDismiss(() => (action = null));
    notifications.addNotification(notification);
  }

  endRowForFoldAtRow() {
    return undefined;
  }

  isFoldableAtRowForRendering() {
    return false;
  }

  getFoldableRangeContainingPoint() {
    return null;
  }

  getFoldableRangesAtIndentLevel() {
    return [];
  }

  getFoldableRanges() {
    return [];
  }

  dismissNotification() {
    this.notification?.dismiss();
    this.notification = null;
  }

  destroy() {
    this.dismissNotification();
    super.destroy();
  }
};
