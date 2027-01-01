const { Emitter } = require("@lumine-code/event-kit");
const classTokens = require("../../ui/class-tokens");

/**
 * @public
 * @status extended
 *
 * A container representing a panel on the edges of the editor window.
 * You should not create a `Panel` directly, instead use {@link Workspace#addTopPanel}
 * and friends to add panels.
 *
 * Examples: status-bar and search-panel both use panels.
 */
module.exports = class Panel {
  /**
   * @category Construction and Destruction
   */

  constructor(
    { item, autoFocus, dismissOnBlur = false, restoreFocus, visible, priority, className, crumb },
    viewRegistry,
  ) {
    this.destroyed = false;
    this.item = item;
    if (typeof dismissOnBlur !== "boolean" && typeof dismissOnBlur !== "function")
      throw new TypeError("dismissOnBlur must be a boolean or synchronous predicate.");
    this.dismissOnBlur = dismissOnBlur;
    this.autoFocus = autoFocus == null ? dismissOnBlur !== false : autoFocus;
    this.restoreFocus = restoreFocus == null ? true : restoreFocus;
    this.visible = visible == null ? true : visible;
    this.priority = priority == null ? 100 : priority;
    this.className = className;
    this.crumb = crumb;
    // Assigned by the workspace for modal panels; the keeper of the window's
    // modal breadcrumb trail (see Workspace::addPanel and src/ui/dialogs/modal-flow.js).
    this.flowKeeper = null;
    // True only while the modal flow hides this panel to move to another step.
    // Owners that treat an unrequested hide as a cancel consult it to tell a
    // flow transition apart from a dismissal.
    this.flowTransition = false;
    this.viewRegistry = viewRegistry;
    this.emitter = new Emitter();
  }

  /**
   * @public
   * @status public
   *
   * Destroy and remove this panel from the UI.
   */
  destroy() {
    if (this.destroyed) return;
    this.destroyed = true;
    this.hide();
    if (this.element) this.element.remove();
    this.emitter.emit("did-destroy", this);
    return this.emitter.dispose();
  }

  getElement() {
    if (!this.element) {
      this.element = document.createElement("lumine-panel");
      this.syncElementVisibility();
      if (this.className) this.element.classList.add(...classTokens(this.className));
      this.element.appendChild(this.viewRegistry.getView(this.item));
    }
    return this.element;
  }

  /** @private */
  syncElementVisibility() {
    if (!this.element) return;
    this.element.toggleAttribute("data-panel-hidden", !this.visible);
    this.element.style.display = this.visible ? "" : "none";
  }

  /**
   * @category Event Subscription
   */

  /**
   * @public
   * @status public
   *
   * Invoke the given callback when this panel is hidden or shown.
   *
   * @param {Function} callback - to be called when the panel's visibility changes.
   * @param {Boolean} callback.visible - true when the panel has been shown
   * @returns {Disposable} on which `.dispose()` can be called to unsubscribe.
   */
  onDidChangeVisible(callback) {
    return this.emitter.on("did-change-visible", callback);
  }

  /** @private */
  onWillShow(callback) {
    return this.emitter.on("will-show", callback);
  }

  /** @private */
  onWillHide(callback) {
    return this.emitter.on("will-hide", callback);
  }

  /**
   * @public
   * @status public
   *
   * Invoke the given callback when this panel is destroyed.
   *
   * @param {Function} callback - to be called when the panel is destroyed.
   * @param {Panel} callback.panel - this panel
   * @returns {Disposable} on which `.dispose()` can be called to unsubscribe.
   */
  onDidDestroy(callback) {
    return this.emitter.once("did-destroy", callback);
  }

  /** @private */
  onDidEndModalFlow(callback) {
    return this.emitter.on("did-end-modal-flow", callback);
  }

  /** @private */
  didEndModalFlow(reason) {
    this.emitter.emit("did-end-modal-flow", reason);
  }

  /**
   * @category Panel Details
   */

  /**
   * @public
   * @status public
   *
   * Get the content item displayed by this panel.
   *
   * @returns {*} panel's item.
   */
  getItem() {
    return this.item;
  }

  /** @private A pending operation may temporarily prevent click-away dismissal. */
  shouldDismissOnBlur() {
    return typeof this.dismissOnBlur === "function"
      ? this.dismissOnBlur() === true
      : this.dismissOnBlur;
  }

  /**
   * @public
   * @status public
   *
   * Get the stacking priority assigned to this panel.
   *
   * @returns {Number} indicating this panel's priority.
   */
  getPriority() {
    return this.priority;
  }

  getClassName() {
    return this.className;
  }

  /**
   * @public
   * @status public
   *
   * Determine whether this panel is shown.
   *
   * @returns {Boolean} true when the panel is visible.
   * @category Visibility
   */
  isVisible() {
    return this.visible;
  }

  /**
   * @public
   * @status public
   *
   * Hide this panel.
   * @category Visibility
   */
  hide() {
    let wasVisible = this.visible;
    if (wasVisible) this.emitter.emit("will-hide", this);
    this.visible = false;
    this.syncElementVisibility();
    if (wasVisible) this.emitter.emit("did-change-visible", this.visible);
  }

  /**
   * @public
   * @status public
   *
   * Show this panel.
   *
   * @param {Object} [options]
   * @param {String|Boolean} [options.crumb] - Modal panels only. A `String`, or `true` to use the label the panel declared when it was added. The panel announces "display me now and take me into the breadcrumb": the modal that is visible at this moment becomes the previous entry of the window's modal trail, the breadcrumb strip shows the path, and `modal:go-back` (Shift-Escape) or a click on an earlier crumb returns to it. Without `crumb` the panel is shown standalone, exactly as before — and showing a modal standalone ends whatever trail another flow had built.
   * @category Visibility
   */
  show(options) {
    if (options != null) {
      for (const key of Object.keys(options)) {
        if (key !== "crumb") {
          throw new TypeError(`Panel::show received an unknown option "${key}"`);
        }
      }
      if ("crumb" in options) {
        if (typeof options.crumb !== "string" && options.crumb !== true) {
          throw new TypeError("The crumb option must be a string or true");
        }
        if (!this.flowKeeper) {
          throw new Error("The crumb option is only supported on modal panels");
        }
        this.flowKeeper.showStep(this, options.crumb === true ? this.crumb : options.crumb);
        return;
      }
    }
    let wasVisible = this.visible;
    if (!wasVisible) this.emitter.emit("will-show", this);
    this.visible = true;
    this.syncElementVisibility();
    if (!wasVisible) this.emitter.emit("did-change-visible", this.visible);
  }
};
