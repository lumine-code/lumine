const { Emitter, CompositeDisposable, Disposable } = require("@lumine-code/event-kit");
const PanelContainer = require("../layout/panel-container");
const Panel = require("../layout/panel");
const ModalFlow = require("../../ui/dialogs/modal-flow");

/**
 * @public
 * @status public
 *
 * A presentation window belonging to one workspace. Documents and packages
 * belong to the workspace; this object owns the window's presentation lifetime.
 */
module.exports = class EditorWindow {
  constructor({ workspace, editorContainer, windowService, main = false, requestClose }) {
    this.workspace = workspace;
    this.editorContainer = editorContainer;
    this.windowService = windowService;
    this.main = main;
    this.persistentId = main ? "main" : windowService.persistentId;
    this.requestClose = requestClose;
    this.emitter = new Emitter();
    this.subscriptions = new CompositeDisposable();
    this.destroyed = false;
    this.willDestroyCallbacks = new Set();
    this.didDestroyCallbacks = new Set();
    this.domWindow = null;
    this.element = null;
    editorContainer.editorWindow = this;
    this.panelContainers = main
      ? workspace.panelContainers
      : Object.fromEntries(
          ["header", "footer", "modal"].map((location) => [
            location,
            new PanelContainer({
              location,
              viewRegistry: workspace.viewRegistry,
            }),
          ]),
        );
    if (!main && workspace.viewRegistry) {
      this.subscriptions.add({
        dispose: () => {
          for (const container of Object.values(this.panelContainers)) container.destroy();
        },
      });
    }
  }

  /** @category Window Information */

  /**
   * @public
   * @status public
   *
   * Get the native identity of this window.
   * @returns {Number} The native window ID.
   */
  getId() {
    return this.windowService.getId();
  }

  /**
   * @public
   * @status public
   *
   * Determine whether this is the workspace's main window.
   * @returns {Boolean} Whether this is the main presentation.
   */
  isMain() {
    return this.main;
  }

  /**
   * @public
   * @status public
   *
   * Get the shared workspace owning this window.
   * @returns {Workspace} The shared workspace.
   */
  getWorkspace() {
    return this.workspace;
  }

  /**
   * @public
   * @status public
   *
   * Get this window's local document pane container.
   * @returns {PaneContainer} The window-local document container.
   */
  getEditorContainer() {
    return this.editorContainer;
  }

  /** @category DOM Access */

  /**
   * @public
   * @status public
   *
   * Get the DOM document used by this presentation.
   * @returns {Document|null} The presentation document, or null before attachment and after destruction.
   */
  getDocument() {
    return this.domWindow?.document ?? null;
  }

  /**
   * @public
   * @status public
   *
   * Get the DOM window used by this presentation.
   * @returns {Window|null} The physical DOM window, or null before attachment and after destruction.
   */
  getDOMWindow() {
    return this.domWindow;
  }

  /**
   * @public
   * @status extended
   *
   * Send a message to an embedded frame from its physical parent window.
   * @param {HTMLIFrameElement} frame - A frame belonging to this window's document.
   * @param {*} message - Structured-cloneable message data.
   * @param {String} [origin="*"] - The expected target origin, or "*" for an opaque sandbox.
   * @param {Array<MessagePort>} [ports=[]] - Transferable ports owned by the caller.
   * @category Frame Messaging
   */
  postMessageToFrame(frame, message, origin = "*", ports = []) {
    if (this.destroyed || frame.ownerDocument !== this.getDocument())
      throw new Error("The embedded frame does not belong to this editor window.");
    if (this.main) frame.contentWindow.postMessage(message, origin, ports);
    else this.domWindow.luminePresentation.postMessage(frame.contentWindow, message, origin, ports);
  }

  /**
   * @public
   * @status public
   *
   * Get this window's workspace command root.
   * @returns {HTMLElement|null} The workspace command root, or null before attachment and after destruction.
   */
  getElement() {
    if (this.main && !this.destroyed && !this.element && this.domWindow)
      this.element = this.workspace.getElement();
    return this.element;
  }

  /** @category Panels */

  /**
   * @public
   * @status public
   *
   * Add a panel to this window's title bar region.
   * @param {Object} options - Panel item, visibility and priority.
   * @returns {Panel} The window-local panel.
   */
  addHeaderPanel(options) {
    return this.panelContainers.header.addPanel(new Panel(options, this.workspace.viewRegistry));
  }

  /**
   * @public
   * @status public
   *
   * Add a panel to this window's status bar region.
   * @param {Object} options - Panel item, visibility and priority.
   * @returns {Panel} The window-local panel.
   */
  addFooterPanel(options) {
    return this.panelContainers.footer.addPanel(new Panel(options, this.workspace.viewRegistry));
  }

  /**
   * @public
   * @status public
   *
   * Add a modal panel to this presentation's own document.
   * @param {Object} options - Panel content, visibility and modal options.
   * @param {Boolean|Function} [options.dismissOnBlur=false] - Hide after an outside click or same-document focus departure. A synchronous predicate must return true to permit dismissal. Window blur preserves the panel. Supplying this option enables autoFocus unless explicitly disabled.
   * @returns {Panel} The local modal panel.
   */
  addModalPanel(options) {
    const panel = new Panel(options, this.workspace.viewRegistry);
    panel.flowKeeper = this.getModalFlow();
    return this.panelContainers.modal.addPanel(panel);
  }

  /**
   * @public
   * @status extended
   *
   * Observe this window's existing and newly added modal panels.
   * @param {Function} callback - Receives each Panel once; observe its visibility and destruction separately.
   * @returns {Disposable} Stops observing new panels.
   */
  observeModalPanels(callback) {
    const container = this.panelContainers.modal;
    const subscription = container.onDidAddPanel(({ panel }) => callback(panel));
    try {
      for (const panel of container.getPanels()) callback(panel);
    } catch (error) {
      subscription.dispose();
      throw error;
    }
    return subscription;
  }

  /** @private Own a separate breadcrumb trail for this document. */
  getModalFlow() {
    if (this.main) return this.workspace.getModalFlow();
    if (!this.modalFlow) {
      this.modalFlow = new ModalFlow(this);
      this.subscriptions.add(new Disposable(() => this.modalFlow.destroy()));
    }
    return this.modalFlow;
  }

  /** @private */
  getPanelContainers() {
    return this.panelContainers;
  }

  /** @private Bind presentation only after its document and root are ready. */
  setPresentation(domWindow, element) {
    if (this.destroyed) throw new Error("The editor window has been destroyed.");
    this.domWindow = domWindow;
    this.element = element;
    this.emitter.emit("did-set-presentation", this);
  }

  /**
   * @public
   * @status public
   *
   * Determine whether this presentation has been destroyed.
   * @returns {Boolean}
   * @category Lifecycle
   */
  isDestroyed() {
    return this.destroyed;
  }

  /** @category Event Subscription */

  /**
   * @public
   * @status public
   *
   * Subscribe before the window's presentation is released.
   * @param {Function} callback - Receives this EditorWindow before its presentation is released.
   * @returns {Disposable} Dispose to remove the callback.
   * @param {EditorWindow} callback.window - The window being destroyed.
   */
  onWillDestroy(callback) {
    this.willDestroyCallbacks.add(callback);
    return new Disposable(() => this.willDestroyCallbacks.delete(callback));
  }

  /**
   * @public
   * @status public
   *
   * Subscribe after the window's presentation is released.
   * @param {Function} callback - Receives this EditorWindow after its presentation is released.
   * @returns {Disposable} Dispose to remove the callback.
   * @param {EditorWindow} callback.window - The destroyed window.
   */
  onDidDestroy(callback) {
    this.didDestroyCallbacks.add(callback);
    return new Disposable(() => this.didDestroyCallbacks.delete(callback));
  }

  /**
   * @public
   * @status public
   *
   * Subscribe when the native window gains focus.
   * @param {Function} callback - Called when the documented window lifecycle event occurs.
   * @returns {Disposable} Dispose to remove the callback.
   */
  onDidFocus(callback) {
    return this.windowService.onDidFocus(callback);
  }

  /**
   * @public
   * @status public
   *
   * Subscribe when the native window loses focus.
   * @param {Function} callback - Called when the documented window lifecycle event occurs.
   * @returns {Disposable} Dispose to remove the callback.
   */
  onDidBlur(callback) {
    return this.windowService.onDidBlur(callback);
  }

  /**
   * @public
   * @status public
   *
   * Subscribe when this native window is maximized.
   * @param {Function} callback - The observer.
   * @returns {Disposable} Dispose to unsubscribe.
   */
  onDidMaximize(callback) {
    return this.windowService.onDidMaximize(callback);
  }

  /**
   * @public
   * @status public
   *
   * Subscribe when this native window leaves maximization.
   * @param {Function} callback - The observer.
   * @returns {Disposable} Dispose to unsubscribe.
   */
  onDidUnmaximize(callback) {
    return this.windowService.onDidUnmaximize(callback);
  }

  /**
   * @public
   * @status public
   *
   * Subscribe when this native window enters fullscreen.
   * @param {Function} callback - The observer.
   * @returns {Disposable} Dispose to unsubscribe.
   */
  onDidEnterFullScreen(callback) {
    return this.windowService.onDidEnterFullScreen(callback);
  }

  /**
   * @public
   * @status public
   *
   * Subscribe when this native window leaves fullscreen.
   * @param {Function} callback - The observer.
   * @returns {Disposable} Dispose to unsubscribe.
   */
  onDidLeaveFullScreen(callback) {
    return this.windowService.onDidLeaveFullScreen(callback);
  }

  /** @category Window Geometry */

  /**
   * @public
   * @status public
   *
   * Set the native bounds of this presentation.
   * @param {Object} bounds - x, y, width and height.
   * @returns {Promise} Completes when the bounds have been applied.
   * @param {Number} bounds.x - The integer horizontal screen position.
   * @param {Number} bounds.y - The integer vertical screen position.
   * @param {Number} bounds.width - The positive integer window width.
   * @param {Number} bounds.height - The positive integer window height.
   */
  setBounds(bounds) {
    if (this.windowService.setBounds) return this.windowService.setBounds(bounds);
    return Promise.all([
      this.windowService.setPosition(bounds.x, bounds.y),
      this.windowService.setSize(bounds.width, bounds.height),
    ]);
  }

  /**
   * @public
   * @status public
   *
   * Set the document path represented by this native window.
   * @param {String} filename - The current path, or an empty string.
   * @returns {Promise} Completes after the native property is set.
   * @category Native Presentation
   */
  setRepresentedFilename(filename) {
    return this.windowService.setRepresentedFilename(filename);
  }

  /**
   * @public
   * @status public
   *
   * Set the attachment offset of native sheets in this window.
   * @param {Number} offset - The title bar height in pixels.
   * @returns {Promise|undefined} Completes when supported by the platform.
   * @category Native Presentation
   */
  setSheetOffset(offset) {
    return this.windowService.setSheetOffset?.(offset);
  }

  /** @category Dialogs */

  /**
   * @public
   * @status public
   *
   * Choose resources in a native dialog attached to this window.
   * @param {Object} [options={}] - Electron open dialog options.
   * @returns {Promise<Object>} The selected filePaths or a cancelled result.
   */
  showOpenDialog(options = {}) {
    return this.windowService.showOpenDialog(options);
  }

  /**
   * @public
   * @status public
   *
   * Choose a save path in a native dialog attached to this window.
   * @param {Object} [options={}] - Electron save dialog options.
   * @returns {Promise<Object>} The selected filePath or a cancelled result.
   */
  showSaveDialog(options = {}) {
    return this.windowService.showSaveDialog(options);
  }

  /**
   * @public
   * @status public
   *
   * Ask for a decision in a native dialog attached to this window.
   * @param {Object} options - The message, detail and button labels.
   * @returns {Promise<Number>} The selected button index.
   */
  confirm(options) {
    return this.windowService.confirm(options);
  }

  /**
   * @public
   * @status public
   *
   * Read the native window's state.
   * @returns {Promise<Object>} The native window state snapshot.
   * @category Window Information
   */
  getState() {
    return this.windowService.getState();
  }

  /** @category Window Zoom */

  /**
   * @public
   * @status public
   *
   * Get the zoom factor of this window's interface and content.
   * @returns {Promise<Number>} The zoom factor, where `1` means 100 percent.
   */
  getZoomFactor() {
    return this.windowService.getZoomFactor();
  }

  /**
   * @public
   * @status public
   *
   * Get this window's applied zoom and configured default together.
   * @returns {Promise<Object>} A snapshot with `factor` and `defaultFactor`, where `1` means 100 percent.
   */
  getZoomState() {
    return this.windowService.getZoomState();
  }

  /**
   * @public
   * @status public
   *
   * Observe applied changes to this window's zoom or its default.
   * @param {Function} callback - Receives a snapshot with `factor` and `defaultFactor`, where `1` means 100 percent.
   * @returns {Disposable} Dispose to unsubscribe.
   * @category Event Subscription
   */
  onDidChangeZoomState(callback) {
    return this.windowService.onDidChangeZoomState(callback);
  }

  /**
   * @public
   * @status public
   *
   * Observe changes to this window's applied zoom factor.
   * @param {Function} callback - Receives the new factor, where `1` means 100 percent.
   * @returns {Disposable} Dispose to unsubscribe.
   * @category Event Subscription
   */
  onDidChangeZoomFactor(callback) {
    return this.windowService.onDidChangeZoomFactor(callback);
  }

  /**
   * @public
   * @status public
   *
   * Increase this window's scale by five percentage points.
   * @returns {Promise<Number>} The applied zoom factor, limited to `5`.
   */
  zoomIn() {
    return this.windowService.zoomIn();
  }

  /**
   * @public
   * @status public
   *
   * Decrease this window's scale by five percentage points.
   * @returns {Promise<Number>} The applied zoom factor, limited to `0.25`.
   */
  zoomOut() {
    return this.windowService.zoomOut();
  }

  /**
   * @public
   * @status public
   *
   * Restore this window's zoom to the configured `core.zoomFactor`.
   * @returns {Promise<Number>} The applied default zoom factor.
   */
  resetZoom() {
    return this.windowService.resetZoom();
  }

  /** @category Window Management */

  /**
   * @public
   * @status public
   *
   * Show this native window without changing its document or pane layout.
   * @returns {Promise<void>} Resolves when the native window has been shown.
   */
  show() {
    return this.windowService.show();
  }

  /**
   * @public
   * @status public
   *
   * Focus this window.
   * @returns {Promise<void>}
   */
  focus() {
    return this.windowService.focus();
  }

  /**
   * @public
   * @status public
   *
   * Minimize this window.
   * @returns {Promise<void>}
   */
  minimize() {
    return this.windowService.minimize();
  }

  /**
   * @public
   * @status public
   *
   * Maximize this window.
   * @returns {Promise<void>}
   */
  maximize() {
    return this.windowService.maximize();
  }

  /**
   * @public
   * @status public
   *
   * Restore this window from maximization.
   * @returns {Promise<void>}
   */
  unmaximize() {
    return this.windowService.unmaximize();
  }

  /**
   * @public
   * @status public
   *
   * Request a coordinated close of this window.
   * @returns {Promise<Boolean|void>} The workspace close decision, or completion of the native close request when no workspace coordinator is installed.
   */
  close() {
    return this.requestClose ? this.requestClose(this) : this.windowService.close();
  }

  /** @private Release presentation resources without destroying document models. */
  destroy() {
    if (this.destroyed) return;
    this.destroyed = true;
    const errors = [];
    const attempt = (callback) => {
      try {
        callback();
      } catch (error) {
        errors.push(error);
      }
    };
    for (const callback of [...this.willDestroyCallbacks]) attempt(() => callback(this));
    this.willDestroyCallbacks.clear();
    attempt(() => this.subscriptions.dispose());
    this.element = null;
    this.domWindow = null;
    for (const callback of [...this.didDestroyCallbacks]) attempt(() => callback(this));
    this.didDestroyCallbacks.clear();
    attempt(() => this.emitter.dispose());
    if (errors.length === 1) throw errors[0];
    if (errors.length) throw new AggregateError(errors, "Unable to release the editor window.");
  }
};
