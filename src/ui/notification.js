const { Emitter } = require("@lumine-code/event-kit");

/**
 * @public
 * @status public
 *
 * A notification to the user containing a message and type.
 *
 * The message is a concise authored Markdown summary. Paths, error messages and
 * other raw data belong in `options.detail`, which is displayed literally. Use
 * `options.description` for authored Markdown explanations and links.
 */
module.exports = class Notification {
  constructor(type, message, options = {}) {
    this.type = type;
    this.message = message;
    this.options = options;
    this.emitter = new Emitter();
    this.timestamp = new Date();
    this.pinned = false;
    this.dismissed = false;
    this.displayed = false;
    this.validate();
    // Installed packages may still supply the original option.
    this.persistent = !!(options.persistent ?? options.dismissable);
  }

  validate() {
    if (typeof this.message !== "string") {
      throw new Error(`Notification must be created with string message: ${this.message}`);
    }

    if (this.options === null || typeof this.options !== "object" || Array.isArray(this.options)) {
      throw new Error(`Notification must be created with an options object: ${this.options}`);
    }
  }

  /**
   * @category Event Subscription
   */

  /**
   * @public
   * @status public
   *
   * Invoke the given callback when the notification is dismissed.
   *
   * @param {Function} callback - to be called when the notification is dismissed.
   * @returns {Disposable} on which `.dispose()` can be called to unsubscribe.
   */
  onDidDismiss(callback) {
    return this.emitter.on("did-dismiss", callback);
  }

  /**
   * @public
   * @status public
   *
   * Invoke the given callback when the notification is displayed.
   *
   * @param {Function} callback - to be called when the notification is displayed.
   * @returns {Disposable} on which `.dispose()` can be called to unsubscribe.
   */
  onDidDisplay(callback) {
    return this.emitter.on("did-display", callback);
  }

  getOptions() {
    return this.options;
  }

  /**
   * @category Methods
   */

  /**
   * @public
   * @status public
   *
   * Get the notification severity.
   *
   * @returns {String} type.
   */
  getType() {
    return this.type;
  }

  /**
   * @public
   * @status public
   *
   * Get the authored Markdown source of the notification summary.
   *
   * @returns {String} message.
   */
  getMessage() {
    return this.message;
  }

  getTimestamp() {
    return this.timestamp;
  }

  getDetail() {
    return this.options.detail;
  }

  isEqual(other) {
    // Even identical progress messages are distinct steps in the popup and log.
    if (typeof this.options.sequence === "symbol" || typeof other.options.sequence === "symbol")
      return this === other;
    return (
      this.getMessage() === other.getMessage() &&
      this.getType() === other.getType() &&
      this.persistent === other.persistent &&
      this.getDetail() === other.getDetail()
    );
  }

  /**
   * @public
   * @status extended
   *
   * Close a temporary or persistent notification. Manual dismissal and
   * timeout both notify `onDidDismiss` subscribers once per display. Closing a
   * sequence step also dismisses earlier steps, including pinned ones. Reopening
   * a dismissed message from the log leaves it outside its original sequence.
   */
  dismiss() {
    if (this.isDismissed()) return;
    this.dismissed = true;
    this.emitter.emit("did-dismiss", this);
  }

  /**
   * @public
   * @status public
   *
   * Check whether the notification has been closed.
   *
   * @returns {Boolean} True after dismissal and false when reopened from the log.
   */
  isDismissed() {
    return this.dismissed;
  }

  /**
   * @public
   * @status public
   *
   * Check whether the notification stays open until dismissed.
   *
   * @returns {Boolean} True for persistent notifications and messages pinned by the user.
   */
  isPersistent() {
    return this.pinned || this.persistent;
  }

  makePersistent() {
    // Keep the original persistence for duplicate detection in the log.
    this.pinned = true;
  }

  // Older versions of the notifications view use this to decide whether to start a timer.
  isDismissable() {
    return this.isPersistent() || !!this.options.dismissable;
  }

  wasDisplayed() {
    return this.displayed;
  }

  setDisplayed(displayed) {
    this.displayed = displayed;
    if (displayed) this.dismissed = false;
    this.emitter.emit("did-display", this);
  }

  getIcon() {
    if (this.options.icon != null) return this.options.icon;
    switch (this.type) {
      case "fatal":
        return "bug";
      case "error":
        return "flame";
      case "warning":
        return "alert";
      case "info":
        return "info";
      case "success":
        return "check";
      case "hint":
        return "light-bulb";
    }
  }
};
