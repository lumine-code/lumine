const path = require("path");
const resourceRoot = require("../platform/resource-root");
const { Emitter, Disposable, CompositeDisposable } = require("@lumine-code/event-kit");
const fs = require("@lumine-code/fs-plus");
const ProjectDirectory = require("../project/project-directory");
const Dock = require("./layout/dock");
const DefaultDockItems = require("./layout/default-dock-items");
const Model = require("../base/model");
const StateStore = require("../session/state-store");
const TextEditor = require("../editor/text-editor");
const { LARGE_DOCUMENT_UNITS } = require("../editor/document-cost-policy");
const NullGrammar = require("../syntax/null-grammar");
const Panel = require("./layout/panel");
const PanelContainer = require("./layout/panel-container");
const ModalFlow = require("../ui/dialogs/modal-flow");
const WorkspaceCenter = require("./workspace-center");
const WorkspaceSearch = require("../project/search/workspace-search");
const EditorWindow = require("./editor-window");
const transferPaneLayout = require("./panes/pane-window-transfer");
const waitWithSignal = require("../base/wait-with-signal");
const { fileEditorForItem, embeddedEditorForItem } = require("./items/item-text-editors");
const { confirmItemsClose } = require("./panes/pane-item-close-batch");
const PaneItemSaveBatch = require("./panes/pane-item-save-batch");
const { createWorkspaceElement } = require("./workspace-element");
const layoutDrag = require("./layout/layout-drag");
const layoutResize = require("../ui/layout-resize");
// Builds detached dialog models and their optional modal hosts with this
// window's services.
const ModalDialogFactory = require("../ui/dialogs/modal-dialog-factory");
const FileDocumentRegistry = require("./items/file-document-registry");
const ItemOpenRequestManager = require("./items/item-open-request-manager");
const TextFileProbe = require("./items/text-file-probe");
const { PathOpenerRegistry, normalizePathOpening } = require("./items/path-opener-registry");
const ItemRegistry = require("./items/item-registry");
const EditorBufferObservers = require("./items/editor-buffer-observers");
const WorkspaceItemIndex = require("./items/item-index");
const CommandAvailabilityObserver = require("../commands/availability-observer");
const { defaultLocationForItem, allowedLocationsForItem } = require("./panes/pane-item-locations");
const { captureLifecycleError, throwLifecycleErrors } = require("../base/lifecycle-errors");

function protocolForURI(uri) {
  try {
    return new URL(uri).protocol;
  } catch {
    return null;
  }
}

const STOPPED_CHANGING_ACTIVE_PANE_ITEM_DELAY = 100;
const OPEN_INTERRUPTED = Symbol("open interrupted");
const ALL_LOCATIONS = ["center", "left", "right", "bottom"];
const DOCK_SPLIT_METHODS = new Map([
  ["left", ["findLeftmostSibling", "splitLeft"]],
  ["right", ["findRightmostSibling", "splitRight"]],
  ["up", ["findTopmostSibling", "splitUp"]],
  ["down", ["findBottommostSibling", "splitDown"]],
]);

function hasPaneItemsToDeserialize(root) {
  if (!root) return false;
  if (root.deserializer === "Pane") return root.items?.some((item) => item != null) ?? false;
  if (root.deserializer === "PaneAxis") return root.children.some(hasPaneItemsToDeserialize);
  // A custom deserializer can create an editor even without serialized items.
  return true;
}

/**
 * @public
 * @status essential
 *
 * Manages the shared workspace and its presentation windows.
 * An instance of this class is available via the `lumine.workspace` global.
 *
 * Interact with this object to open files, be notified of current and future
 * editors, and manipulate panes. To add panels, use {@link Workspace#addTopPanel}
 * and friends.
 *
 * ## Workspace Items
 *
 * The term "item" refers to anything that can be displayed
 * in a pane within the workspace, either in the {@link WorkspaceCenter} or in one
 * of the three {@link Dock Docks}. The workspace expects items to conform to the
 * following interface:
 *
 * ### Required Methods
 *
 * #### `getTitle()`
 *
 * Returns a `String` containing the title of the item to display on its
 * associated tab.
 *
 * ### Optional Methods
 *
 * #### `copy({signal})`
 *
 * Returns a fresh live item or a Promise for one, with an independent detached
 * view root. If omitted, copy and split-copy operations silently resolve to
 * null without changing panes, focus or preview state. Focus and move,
 * including split-move, remain available. Views may share
 * their underlying document, but own their subscriptions, selection and viewport.
 * Honor the AbortSignal before publishing a copy and release abandoned resources.
 * Serialization and URI openers are not substitutes for this copy contract.
 * Copy factories capture document and view state before awaiting initialization.
 * Retargeting items emit `onDidChangeURI` after every document publication, even
 * if its URI returns to an earlier value. Moving and copying promote previews
 * only after committing and invoke `terminatePendingState()` to cancel pending reuse.
 *
 * #### `canCopy()`
 *
 * Returns a Boolean to restrict an item's copy capability. Returning false
 * silently skips copy and split-copy without notifications or changes to panes,
 * focus or preview state. If omitted, a callable `copy()` method enables copying.
 * Returning true does not enable copying when the item has no `copy()` method.
 *
 * #### `getSingletonKey()`
 *
 * Returns a namespaced non-empty String to allow one item per logical resource
 * in this workspace. A constant key identifies a workspace tool; a resource key
 * permits separate result sets. Omit it or return null when uniqueness is not
 * required. Resource uniqueness is independent of copy capability.
 * Changing a singleton key emits `onDidChangeSingletonKey`, or `onDidChangeURI`
 * when the key follows the URI. Reopening a key activates its existing item.
 *
 * #### `getPaneItemRevision()`
 *
 * Returns a monotonic document revision so asynchronous copies detect document
 * replacement with an unchanged URI. Omit it when the item does not retarget its
 * document, or use `onDidChangeURI` when its URI always changes with the document.
 *
 * #### Presentation window lifecycle
 *
 * `didAttachToWindow({window, document})` synchronously binds presentation-only
 * listeners after first mounting or DOM adoption. Use that document and its
 * defaultView for UI, while retaining workspace-owned models and resources.
 *
 * `prepareWindowChange({sourceWindow, targetWindow})` may asynchronously capture
 * state that DOM adoption cannot retain, such as an iframe's browsing context.
 * Its returned state is passed to `didChangeWindow({...context, state})` after
 * movement. Rollback invokes that method with reversed windows and
 * `rollback: true`; a preparation cancelled before movement invokes
 * `cancelWindowChange({...context, state})`. A returned state may implement
 * `dispose()` to release temporary resources after commit or rollback.
 * These methods preserve the live document, terminal or kernel; they do not
 * reopen an item through its URI. Layout mutations in participating windows
 * remain locked while their presentation operation is pending.
 *
 * `getPaneItemDocument()` may return a shared document object used by independent
 * views. Close batches confirm that document once, passing `lastView` to
 * `shouldPromptToSave`. Text editors use their buffer as the document identity.
 *
 * #### `getElement()`
 *
 * If your item already *is* a DOM element, you do not need to implement this
 * method. Otherwise it should return the element you want to display to
 * represent this item.
 *
 * A large view can opt into retaining layout between tab switches by setting
 * `data-retain-pane-layout` on a plain, non-interactive `div` root. Keep focus,
 * scrolling and controls inside that root. While inactive its box retains its
 * dimensions, so use `data-active-pane-item` to determine which view is current.
 * The browser skips rendering and interaction with the inactive contents.
 *
 * #### `destroy()`
 *
 * Destroys the item. This will be called when the item is removed from its
 * parent pane.
 *
 * #### `onDidDestroy(callback)`
 *
 * Called by the workspace so it can be notified when the item is destroyed.
 * Must return a `Disposable`.
 *
 * #### `serialize()`
 *
 * Serialize the state of the item. Must return an object that can be passed to
 * `JSON.stringify`. The state should include a field called `deserializer`,
 * which names a deserializer declared in your `package.json`. This method is
 * invoked on items when serializing the workspace so they can be restored to
 * the same location later.
 *
 * #### `getURI()`
 *
 * Returns the URI associated with the item.
 *
 * #### `onDidChangeURI(callback)`
 *
 * Notifies the workspace when the item begins representing a different URI.
 * Emit after committing the new document, and return a `Disposable`.
 * The workspace publishes {@link Workspace#onDidChangePaneItemURI} for consumers
 * whose context depends on the document rather than the item identity.
 *
 * #### `getLongTitle()`
 *
 * Returns a `String` containing a longer version of the title to display in
 * places like the window title or on tabs their short titles are ambiguous.
 *
 * #### `onDidChangeTitle(callback)`
 *
 * Called by the workspace so it can be notified when the item's title changes.
 * Must return a `Disposable`.
 *
 * #### `getIconName()`
 *
 * Return a `String` with the semantic name of an icon. The icon registry
 * resolves that name to a descriptor, so an icon provider may render it as
 * classes, an image, SVG, or a letter.
 *
 * ### `onDidChangeIcon(callback)`
 *
 * Called by the icon binding so it can be notified when the item's icon
 * changes. Must return a `Disposable`.
 *
 * #### `getDefaultLocation()`
 *
 * Tells the workspace where your item should be opened in absence of a user
 * override. Items can appear in the center or in a dock on the left, right, or
 * bottom of the workspace.
 *
 * Returns a `String` with one of the following values: `'center'`, `'left'`,
 * `'right'`, `'bottom'`. If this method is not defined, `'center'` is the
 * default.
 *
 * #### `getAllowedLocations()`
 *
 * Tells the workspace where this item can be moved. Returns an `Array` of one
 * or more of the following values: `'center'`, `'left'`, `'right'`, or
 * `'bottom'`. If this method is not defined, the item is allowed only in the
 * location returned by `getDefaultLocation()`, or in `'center'` when that
 * method is not defined either.
 *
 * #### `getDefaultVisibility()`
 *
 * Declares the initial visibility of a dock item registered with
 * {@link Workspace#addDefaultDockItem}. Returns `"visible"` to show it in a new
 * layout, or `"project-or-empty"` to show it when opening a project (including
 * a project with files) or starting without requested documents. Opening only
 * files does not show a `"project-or-empty"` item. An absent method, `undefined`, `false`
 * or `"manual"` leaves opening to the user.
 *
 * Saved dock layouts take precedence, including hidden docks and closed items.
 * Defaults never take focus or replace an existing dock item. They run once
 * during initial startup, not after later file openings or package activation.
 * Explicit {@link Workspace#open} calls do not consult this method.
 *
 * #### `isPersistentDockItem()`
 *
 * Tells the workspace that this item should survive restoring a saved
 * workspace layout into the current window. Persistent items are carried over
 * to the restored layout instead of being destroyed along with the previous
 * one. Unlike permanent dock items, the user can still close them at any time.
 *
 * #### `isPermanentDockItem()`
 *
 * Tells the workspace whether or not this item can be closed by the user by
 * clicking an `x` on its tab. Use of this feature is discouraged unless there's
 * a very good reason not to allow users to close your item. Items can be made
 * permanent *only* when they are contained in docks. Center pane items can
 * always be removed. Note that it is currently still possible to close dock
 * items via the `Close Pane` option in the context menu and via Lumine APIs, so
 * you should still be prepared to handle your dock items being destroyed by the
 * user even if you implement this method.
 *
 * #### `save()`
 *
 * Saves the item.
 *
 * #### `saveAs(path)`
 *
 * Saves the item to the specified path.
 *
 * #### `getPath()`
 *
 * Returns the local path used by file openers and the Save As dialog.
 * Emit `onDidChangePath` when it changes independently of the URI.
 *
 * #### `getFileState()`
 *
 * Returns one mutually exclusive state string: `"unmodified"` when the document
 * matches its saved base, `"modified"` when it has local changes, `"conflicted"`
 * when it has diverged from its backing file, or `"removed"` when its backing
 * file no longer exists.
 *
 * #### `onDidChangeFileState(callback)`
 *
 * Called by the workspace so it can be notified when the item's file state
 * changes. The callback receives the new state. Must return a `Disposable`.
 *
 * #### `getPreferredHeight()`
 *
 * If this item is displayed in the bottom {@link Dock}, called by the workspace when
 * initially displaying the dock to set its height. Once the dock has been
 * resized by the user, their height will override this value.
 *
 * Returns a `Number`.
 *
 * #### `getPreferredWidth()`
 *
 * If this item is displayed in the left or right {@link Dock}, called by the
 * workspace when initially displaying the dock to set its width. Once the dock
 * has been resized by the user, their width will override this value.
 *
 * Returns a `Number`.
 *
 * #### `onDidTerminatePendingState(callback)`
 *
 * If the workspace is configured to use *pending pane items*, the workspace
 * will subscribe to this method to terminate the pending state of the item.
 * Must return a `Disposable`.
 *
 * #### `shouldPromptToSave()`
 *
 * This method indicates whether Lumine should prompt the user to save this item
 * when the user closes or reloads the window. Returns a boolean.
 */
module.exports = class Workspace extends Model {
  #itemOpenRequests;
  #textFileProbe = new TextFileProbe();
  #editorBufferObservers;
  #projectStateChanges = new Set();
  #resettingItemOpens = 0;
  #layoutGeneration = 0;
  #itemIndex = new WorkspaceItemIndex(this);
  #paneItemRegistry = new ItemRegistry({ onAdd: (item) => this.#itemIndex.register(item) });
  #paneItemTargets = new WeakMap();
  #windowLifecycleChanging = false;
  #windowCleanupDepth = 0;
  #pendingWindowOpens = new Set();
  #windowOperationOpenOptions = new WeakSet();
  #windowRestoreOpenOptions = new WeakSet();
  #openerRegistry;
  #defaultDockItems;
  #dockItemLocations = new Map();
  #showingDockItems = new WeakSet();
  #search;

  constructor(params) {
    super(...arguments);

    this.disposables = new CompositeDisposable();
    this.updateDocumentEdited = this.updateDocumentEdited.bind(this);
    this.didDestroyPaneItem = this.didDestroyPaneItem.bind(this);
    this.didChangeActivePaneOnPaneContainer = this.didChangeActivePaneOnPaneContainer.bind(this);
    this.didChangeActivePaneItemOnPaneContainer =
      this.didChangeActivePaneItemOnPaneContainer.bind(this);
    this.didActivatePaneContainer = this.didActivatePaneContainer.bind(this);

    this.enablePersistence = params.enablePersistence;
    this.packageManager = params.packageManager;
    this.config = params.config;
    this.commandRegistry = params.commandRegistry;
    this.project = params.project;
    this.fileDocuments = new FileDocumentRegistry();
    this.fileMoveReadiness = Promise.resolve();
    this.fileMoveSettlements = new Set();
    this.disposables.add(this.fileDocuments);
    this.observeFileDocuments();
    this.notificationManager = params.notificationManager;
    this.#defaultDockItems = new DefaultDockItems({
      isAlive: () => this.isAlive(),
      getDock: (location) => this.paneContainers[location],
      isItemOpen: (item, uri) => this.paneForItem(item) || (uri && this.paneForURI(uri)),
      openItem: (item, options) => this.open(item, options),
      notifications: this.notificationManager,
    });
    this.viewRegistry = params.viewRegistry;
    this.modalDialogServices = {
      menuManager: params.menuManager,
      workspace: this,
      config: params.config,
      commandRegistry: params.commandRegistry,
      keymapManager: params.keymapManager,
      tooltipManager: params.tooltipManager,
      textEditorRegistry: params.textEditorRegistry,
      textEditorFactory: params.textEditorFactory,
      scrollbarManager: params.scrollbarManager,
      applicationDelegate: params.applicationDelegate,
    };
    this.modalDialogFactory = new ModalDialogFactory(this.modalDialogServices);
    this.grammarRegistry = params.grammarRegistry;
    this.applicationDelegate = params.applicationDelegate;
    this.assert = params.assert;
    this.deserializerManager = params.deserializerManager;
    this.textEditorRegistry = params.textEditorRegistry;
    this.textEditorFactory = params.textEditorFactory;
    this.styleManager = params.styleManager;
    this.draggingItem = false;
    this.itemLocationStore = new StateStore("LuminePreviousItemLocations", 1);

    this.emitter = new Emitter();
    this.#openerRegistry = new PathOpenerRegistry({
      project: this.project,
      isTextEditor: (item) => item instanceof TextEditor,
      isItemOpen: (item) => this.paneForItem(item),
      getItemURI: (item) => this.getItemURI(item),
    });
    this.#itemOpenRequests = new ItemOpenRequestManager({
      isAvailable: () =>
        this.isAlive() && this.#resettingItemOpens === 0 && !this.projectStateChanging,
    });
    this.paneItemURIs = new WeakMap();
    this.destroyedItemURIs = [];
    this.longTitles = null;
    this.stoppedChangingActivePaneItemTimeout = null;
    this.grammarUsageEntries = new Map();
    this.registeredGrammarUsageLeases = new Map();
    this.activeItemGrammarUsageLeases = new Map();
    this.paneDocumentsAwaitingGrammarObservation = new WeakSet();
    this.registeredTextEditorGrammarSubscription = null;

    this.#search = new WorkspaceSearch({ config: this.config, project: this.project });
    this.consumeServices(this.packageManager);

    this.paneContainers = {
      center: this.createCenter(),
      left: this.createDock("left"),
      right: this.createDock("right"),
      bottom: this.createDock("bottom"),
    };
    this.activePaneContainer = this.paneContainers.center;
    this.hasActiveTextEditor = false;
    this.previousActiveFileTextEditor = undefined;
    this.previousActiveEmbeddedTextEditor = undefined;

    this.panelContainers = {
      top: new PanelContainer({
        viewRegistry: this.viewRegistry,
        location: "top",
      }),
      left: new PanelContainer({
        viewRegistry: this.viewRegistry,
        location: "left",
        dock: this.paneContainers.left,
      }),
      right: new PanelContainer({
        viewRegistry: this.viewRegistry,
        location: "right",
        dock: this.paneContainers.right,
      }),
      bottom: new PanelContainer({
        viewRegistry: this.viewRegistry,
        location: "bottom",
        dock: this.paneContainers.bottom,
      }),
      header: new PanelContainer({
        viewRegistry: this.viewRegistry,
        location: "header",
      }),
      footer: new PanelContainer({
        viewRegistry: this.viewRegistry,
        location: "footer",
      }),
      modal: new PanelContainer({
        viewRegistry: this.viewRegistry,
        location: "modal",
      }),
    };

    this.incoming = new Map();
    this.editorWindows = new Set();
    this.mainEditorWindow = null;
    this.windowOperations = new Map();
  }

  /** @private Wire the physical main window at the environment composition root. */
  initializeEditorWindows(windowService, domWindow) {
    this.windowService = windowService;
    const main = new EditorWindow({
      workspace: this,
      editorContainer: this.getCenter().paneContainer,
      windowService,
      main: true,
    });
    this.mainEditorWindow = main;
    for (const location of ["left", "right", "bottom"]) {
      this.paneContainers[location].paneContainer.editorWindow = main;
    }
    if (domWindow) main.setPresentation(domWindow, this.element ?? null);
    this.registerEditorWindow(main);
    return main;
  }

  /** @private Publish a fully owned presentation to current and future UI clients. */
  registerEditorWindow(editorWindow) {
    if (editorWindow.getWorkspace() !== this || this.editorWindows.has(editorWindow)) {
      throw new TypeError("An editor window must belong to this workspace exactly once.");
    }
    this.editorWindows.add(editorWindow);
    const subscription = editorWindow.onDidDestroy(() => {
      this.editorWindows.delete(editorWindow);
      this.disposables.remove(subscription);
      subscription.dispose();
      this.emitter.emit("did-remove-window", editorWindow);
    });
    this.disposables.add(subscription);
    this.emitter.emit("did-add-window", editorWindow);
  }

  /**
   * @public
   * @status public
   *
   * Get this workspace's main presentation window.
   * @returns {EditorWindow|null} The main window, or null before window initialization.
   * @category Windows
   */
  getMainWindow() {
    return this.mainEditorWindow;
  }

  /**
   * @public
   * @status public
   *
   * Get all presentation windows belonging to this workspace.
   * @returns {Array<EditorWindow>} The current windows.
   * @category Windows
   */
  getWindows() {
    return [...this.editorWindows];
  }

  /**
   * @public
   * @status public
   *
   * Create an additional editor window sharing this workspace's documents and packages.
   * New calls are refused while the workspace windows prepare to unload.
   * @param {Object} options - Optional native bounds and visibility.
   * @returns {Promise<EditorWindow>} The ready presentation window.
   * @category Windows
   */
  openEditorWindow(options = {}) {
    const completingOperation = this.#windowOperationOpenOptions.delete(options);
    const restoring = this.#windowRestoreOpenOptions.delete(options);
    if (
      this.#windowCleanupDepth > 0 ||
      (this.#windowLifecycleChanging && !completingOperation) ||
      (this.projectStateChanging && !completingOperation && !restoring)
    )
      return Promise.reject(new Error("The workspace windows are preparing to unload."));
    if (!this.editorWindowHost || !this.isAlive())
      return Promise.reject(new Error("This workspace cannot open an editor window."));
    const opening = this.editorWindowHost.open(options);
    this.#pendingWindowOpens.add(opening);
    return opening.finally(() => this.#pendingWindowOpens.delete(opening));
  }

  /** @private Prevent close and transfer from mutating the same container concurrently. */
  runWindowOperation(windows, callback) {
    if (this.windowLifecycleChanging)
      return Promise.reject(new Error("The workspace windows are preparing to unload."));
    if (windows.some((window) => this.windowOperations.has(window)))
      return Promise.reject(new Error("An editor window operation is already in progress."));
    const operation = Promise.resolve().then(callback);
    for (const window of windows) this.windowOperations.set(window, operation);
    return operation.finally(() => {
      for (const window of windows) {
        if (this.windowOperations.get(window) === operation) this.windowOperations.delete(window);
      }
    });
  }

  /** @private Keep reset/discard barriers independent of an orderly-unload gate. */
  get windowLifecycleChanging() {
    return (
      this.#windowLifecycleChanging || this.#windowCleanupDepth > 0 || this.projectStateChanging
    );
  }

  set windowLifecycleChanging(value) {
    this.#windowLifecycleChanging = value;
  }

  /** @private Temporarily exclude new pane operations while existing work is drained. */
  beginWindowCleanup() {
    this.#windowCleanupDepth++;
    return new Disposable(() => this.#windowCleanupDepth--);
  }

  /** @private Exclude unrelated opens and window transfers while replacing the center. */
  beginProjectStateChange() {
    const token = { generation: this.#layoutGeneration };
    this.#projectStateChanges.add(token);
    const release = new Disposable(() => this.#projectStateChanges.delete(token));
    try {
      this.#itemOpenRequests.reset();
      return release;
    } catch (error) {
      release.dispose();
      throw error;
    }
  }

  /** @private A reset's replacement layout does not inherit an obsolete transition gate. */
  get projectStateChanging() {
    return [...this.#projectStateChanges].some(
      (token) => token.generation === this.#layoutGeneration,
    );
  }

  /** @private A synchronous mutation phase excludes external layout changes during transfer. */
  runWindowMutation(callback) {
    this.windowMutationDepth = (this.windowMutationDepth ?? 0) + 1;
    try {
      return callback();
    } finally {
      this.windowMutationDepth--;
    }
  }

  /** @private Finish transfers before serializing or releasing the shared runtime. */
  async whenWindowOperationsIdle({ prepareToUnload = true } = {}) {
    if (prepareToUnload) this.windowLifecycleChanging = true;
    while (this.windowOperations.size > 0 || this.#pendingWindowOpens.size > 0)
      await Promise.allSettled([
        ...new Set([...this.windowOperations.values(), ...this.#pendingWindowOpens]),
      ]);
  }

  /**
   * @public
   * @status public
   *
   * Observe current and future presentation windows of this workspace.
   * @param {Function} callback - Receives each EditorWindow once.
   * @returns {Disposable} Removes the observation.
   * @category Event Subscription
   */
  observeWindows(callback) {
    for (const editorWindow of this.getWindows()) callback(editorWindow);
    return this.emitter.on("did-add-window", callback);
  }

  /**
   * @public
   * @status public
   *
   * Get the presentation window whose document currently has focus.
   * @returns {EditorWindow|null} The focused window, or null when the workspace lacks focus.
   * @category Windows
   */
  getFocusedWindow() {
    return this.getWindows().find((editorWindow) => editorWindow.getDocument()?.hasFocus()) ?? null;
  }

  /**
   * @public
   * @status public
   *
   * Get the presentation containing a DOM element, including embedded frames.
   * @param {Element} element - An element belonging to a workspace presentation.
   * @returns {EditorWindow|null} The owning presentation.
   * @category Windows
   */
  getWindowForElement(element) {
    let ownerDocument = element?.ownerDocument;
    while (ownerDocument) {
      const presentation = this.getWindows().find(
        (candidate) => candidate.getDocument() === ownerDocument,
      );
      if (presentation) return presentation;
      try {
        ownerDocument = ownerDocument.defaultView?.frameElement?.ownerDocument;
      } catch {
        return null;
      }
    }
    return null;
  }

  /**
   * @public
   * @status public
   *
   * Associate a pane item's tab or other control with the item it represents.
   * @param {Element} element - The root of the control.
   * @param {Object} item - The pane item represented by the control.
   * @returns {Disposable} Dispose when releasing the control.
   * @category Command Context
   */
  addPaneItemTarget(element, item) {
    const registration = { item };
    this.#paneItemTargets.set(element, registration);
    return new Disposable(() => {
      if (this.#paneItemTargets.get(element) === registration) {
        this.#paneItemTargets.delete(element);
      }
    });
  }

  /**
   * @public
   * @status public
   *
   * Find the nearest registered control in the target's document that represents an open pane item.
   * @param {Node} target - The original DOM target.
   * @returns {Object|undefined} The registered item if it belongs to a workspace pane.
   * @category Command Context
   */
  getPaneItemForTarget(target) {
    let element = target?.nodeType === 1 ? target : target?.parentElement;
    for (; element; element = element.parentElement) {
      const registration = this.#paneItemTargets.get(element);
      if (registration && this.#paneItemRegistry.hasItem(registration.item)) {
        return registration.item;
      }
    }
  }

  /**
   * @public
   * @status public
   *
   * Capture a command's presentation and document targets before asynchronous work.
   * @param {Event|Element} eventOrElement - The dispatch event or original DOM target.
   * @returns {Object} window, pane, item, editor, fileEditor and embeddedEditor.
   * @category Command Context
   */
  resolveCommandContext(eventOrElement) {
    const target = eventOrElement?.target ?? eventOrElement;
    const window =
      this.getWindowForElement(target) ?? this.getFocusedWindow() ?? this.getMainWindow();
    let element = target?.nodeType === 1 ? target : target?.parentElement;
    let pane = null;
    while (element) {
      const candidate = element.closest?.("lumine-pane")?.getModel?.();
      if (this.#ownsPane(candidate)) {
        pane = candidate;
        break;
      }
      try {
        element = element.ownerDocument?.defaultView?.frameElement;
      } catch {
        break;
      }
    }
    const documentPane =
      pane?.getContainer().getLocation() === "center"
        ? pane
        : pane
          ? this.getCenter().getActivePane()
          : (window?.getEditorContainer().getActivePane() ?? this.getCenter().getActivePane());
    pane ??= documentPane;
    const documentItem = documentPane?.getActiveItem();
    const directEditor = this.getTextEditorForElement(target, { includeMini: false });
    return Object.freeze({
      window,
      pane,
      item: pane?.getActiveItem(),
      editor: directEditor ?? (documentItem instanceof TextEditor ? documentItem : undefined),
      fileEditor: this.#paneItemRegistry.hasItem(directEditor)
        ? directEditor
        : fileEditorForItem(documentItem),
      embeddedEditor: directEditor ?? embeddedEditorForItem(documentItem),
      documentPane,
      documentItem,
    });
  }

  #ownsPane(pane) {
    const container = pane?.getContainer?.();
    return !!container && this.#ownsContainer(container) && container.hasPane(pane);
  }

  #ownsContainer(container) {
    const location = container.getLocation();
    return location === "center"
      ? this.getCenter().hasPaneContainer(container)
      : this.paneContainers[location]?.paneContainer === container;
  }

  /**
   * @public
   * @status public
   *
   * Capture whether a pane can still take focus after an asynchronous action.
   * The capture expires when another pane or tab becomes active, or when the source's presentation changes.
   * @param {Pane} pane - The pane active when the action was invoked.
   * @param {Object} [options]
   * @param {Function} [options.acceptsItem] - Also allow selection of an item expected from this action.
   * @returns {Object} An activation capture with a `signal`, `isCurrent()` and `dispose()`. Dispose after the action.
   * @category Command Context
   */
  capturePaneActivation(pane, { acceptsItem } = {}) {
    const subscriptions = new CompositeDisposable();
    const controller = new AbortController();
    const { signal } = controller;
    const dispose = () => {
      subscriptions.dispose();
      controller.abort();
    };
    const container = pane?.getContainer();
    const window = container?.getWindow();
    if (
      !window ||
      window.isDestroyed() ||
      pane.isDestroyed() ||
      container.getActivePane() !== pane
    ) {
      dispose();
      return { signal, isCurrent: () => false, dispose };
    }

    const activeItem = pane.getActiveItem();
    const focusedWindow = this.getFocusedWindow();
    const document = window.getDocument();
    const focusDocument = focusedWindow?.getDocument() ?? document;
    const focusedElement = focusDocument?.activeElement;
    const matchesItem = (item) => item === activeItem || acceptsItem?.(item) === true;
    subscriptions.add(
      pane.onWillDestroy(dispose),
      pane.onDidChangeWindow(dispose),
      window.onWillDestroy(dispose),
      container.onDidChangeActivePane((activePane) => {
        if (activePane !== pane) dispose();
      }),
      pane.onDidChangeActiveItem((item) => {
        if (!matchesItem(item)) dispose();
      }),
    );
    if (focusedWindow) subscriptions.add(focusedWindow.onDidBlur(dispose));
    if (focusDocument) {
      const onFocusIn = () => {
        if (focusDocument.activeElement !== focusedElement) dispose();
      };
      focusDocument.addEventListener("focusin", onFocusIn, true);
      subscriptions.add(
        new Disposable(() => focusDocument.removeEventListener("focusin", onFocusIn, true)),
      );
    }

    const isCurrent = () =>
      !signal.aborted &&
      pane.getContainer() === container &&
      container.getWindow() === window &&
      container.getActivePane() === pane &&
      matchesItem(pane.getActiveItem()) &&
      this.getFocusedWindow() === focusedWindow &&
      window.getDocument() === document &&
      focusDocument?.activeElement === focusedElement;
    return { signal, isCurrent, dispose };
  }

  /**
   * @public
   * @status public
   *
   * Close an auxiliary presentation after its document panes accept closing. For the main window, forward the native close request; its save prompts run through the native window lifecycle.
   * @param {EditorWindow} editorWindow - A window belonging to this workspace.
   * @returns {Promise<Boolean>} Whether the auxiliary window closed or the main-window close request was sent. False means the window was unavailable, busy, or refused closing.
   * @category Windows
   */
  async closeEditorWindow(editorWindow) {
    if (!this.editorWindows.has(editorWindow)) return false;
    if (editorWindow.isMain()) {
      await this.windowService.close();
      return true;
    }
    const pending = this.windowOperations.get(editorWindow);
    if (pending) return false;
    return this.runWindowOperation([editorWindow], async () => {
      const container = editorWindow.getEditorContainer();
      const items = container.getPaneItems();
      if (
        !(await container.confirmClose({
          windowCloseRequested: false,
          projectHasPaths: this.project.getPaths().length > 0,
        }))
      )
        return false;
      const currentItems = container.getPaneItems();
      if (
        currentItems.length !== items.length ||
        currentItems.some((item, index) => item !== items[index])
      )
        return false;
      await this.releaseEditorWindow(editorWindow);
      return true;
    });
  }

  /** @private Release an accepted close or an empty transfer source, attempting every cleanup. */
  async releaseEditorWindow(editorWindow) {
    const container = editorWindow.getEditorContainer();
    const domWindow = editorWindow.getDOMWindow();
    const errors = [];
    for (const cleanup of [
      () => this.runWindowMutation(() => container.destroy()),
      () => this.getCenter().removePaneContainer(container),
      () => editorWindow.destroy(),
      () => editorWindow.windowService.close(),
    ]) {
      try {
        await cleanup();
      } catch (error) {
        errors.push(error);
      }
    }
    if (
      this.viewRegistry.animationFrameWindow === domWindow ||
      this.viewRegistry.preferredAnimationFrameWindow === domWindow
    )
      this.viewRegistry.setAnimationFrameWindow(this.getMainWindow()?.getDOMWindow());
    if (errors.length) throw new AggregateError(errors, "Unable to release the editor window.");
  }

  /** @private Reset/restore owns document teardown and must not ask for another close approval. */
  async discardEditorWindows() {
    const cleanup = this.beginWindowCleanup();
    try {
      // Recovery can remove its source window before native show/focus settles.
      // The surviving main container remains owned by that operation.
      await this.whenWindowOperationsIdle({ prepareToUnload: false });
      for (const window of this.getWindows().filter((window) => !window.isMain()))
        await this.releaseEditorWindow(window);
    } finally {
      cleanup.dispose();
    }
  }

  /**
   * @public
   * @status public
   *
   * Present an existing document pane in a new window without reopening its items.
   * @param {Pane} pane - A document pane belonging to this workspace.
   * @returns {Promise<EditorWindow>} The new presentation.
   * @category Windows
   */
  async detachPane(pane) {
    const source = pane?.getContainer();
    if (!source || source.getLocation() !== "center" || !this.#ownsPane(pane))
      throw new Error("Only document panes of this workspace can be detached.");
    return this.#detachToWindow(source.getWindow(), (destination) =>
      transferPaneLayout(this, source, destination.getEditorContainer(), [pane]),
    );
  }

  /**
   * @public
   * @status public
   *
   * Move one exact document tab into a new editor window sharing this workspace.
   * @param {Object} item - A live center pane item.
   * @returns {Promise<EditorWindow>} The additional presentation.
   * @category Windows
   */
  async detachItem(item) {
    const pane = this.paneForItem(item);
    if (!pane || pane.getContainer().getLocation() !== "center")
      throw new Error("Only document tabs of this workspace can be detached.");
    const sourceWindow = pane.getContainer().getWindow();
    return this.#detachToWindow(sourceWindow, (targetWindow) => {
      const targetPane = targetWindow.getEditorContainer().getActivePane();
      const options = { targetPane };
      const transfer = this.paneItemTransferService;
      transfer.assertLocalItem(item, pane);
      transfer.prepareDestination(item, pane, options);
      return transfer.moveBetweenPresentations(item, pane, targetPane, options, {
        sourceWindow,
        targetWindow,
      });
    });
  }

  #detachToWindow(sourceWindow, transfer) {
    return this.runWindowOperation([sourceWindow], async () => {
      // Allow the operation to open its presentation even when unload is waiting for it.
      const options = { show: false };
      this.#windowOperationOpenOptions.add(options);
      const destination = await this.openEditorWindow(options);
      this.windowOperations.set(destination, this.windowOperations.get(sourceWindow));
      try {
        try {
          await transfer(destination);
        } catch (error) {
          if (!destination.getEditorContainer().hasPaneItems())
            await this.releaseEditorWindow(destination);
          else await destination.windowService.show();
          throw error;
        }
        await destination.windowService.show();
        await destination.focus();
        return destination;
      } finally {
        this.windowOperations.delete(destination);
      }
    });
  }

  /**
   * @public
   * @status public
   *
   * Reattach an additional window's complete pane layout to the main window.
   * @param {EditorWindow} editorWindow - An additional window of this workspace.
   * @returns {Promise<EditorWindow>} The main presentation after reattachment.
   * @category Windows
   */
  async attachWindow(editorWindow) {
    if (!this.editorWindows.has(editorWindow) || editorWindow.isMain())
      throw new Error("Only an additional window of this workspace can be attached.");
    const main = this.getMainWindow();
    // A newly shown window can receive its logo click before detach finishes
    // focusing it. Keep that request, but let the current layout settle first.
    for (;;) {
      const pending = [editorWindow, main]
        .map((window) => this.windowOperations.get(window))
        .filter(Boolean);
      if (pending.length === 0) break;
      await Promise.allSettled([...new Set(pending)]);
      // Another queued click may already have attached or closed this window.
      if (!this.editorWindows.has(editorWindow)) return main;
    }
    return this.runWindowOperation([editorWindow, main], async () => {
      const source = editorWindow.getEditorContainer();
      await transferPaneLayout(this, source, main.getEditorContainer(), source.getPanes());
      await this.releaseEditorWindow(editorWindow);
      await main.focus();
      return main;
    });
  }

  /** @private Restore models from an unexpectedly lost native presentation. */
  async recoverClosedEditorWindow(window) {
    if (
      !this.isAlive() ||
      this.windowLifecycleChanging ||
      !this.editorWindows.has(window) ||
      window.isMain()
    )
      return;
    await this.whenWindowOperationsIdle({ prepareToUnload: false });
    if (!this.isAlive() || this.windowLifecycleChanging || window.isDestroyed()) return;
    const main = this.getMainWindow();
    await this.runWindowOperation([window, main], async () => {
      const source = window.getEditorContainer();
      const errors = [];
      await transferPaneLayout(this, source, main.getEditorContainer(), source.getPanes(), {
        sourceUnavailable: true,
        onRecoveryError: (error) => errors.push(error),
      });
      await this.releaseEditorWindow(window);
      await main.show();
      await main.focus();
      const restored = "Its editors have been restored in the main window.";
      this.notificationManager.addWarning("The editor window closed unexpectedly.", {
        description: errors.length
          ? `${restored} Some display state could not be restored.`
          : restored,
        ...(errors.length
          ? { detail: errors.map((error) => error.message).join("\n"), detailCollapsed: true }
          : {}),
        dismissable: true,
      });
    });
  }

  observeFileDocuments() {
    this.fileDocumentObservation?.dispose();
    this.fileDocumentObservation = this.project.observeBuffers((buffer) => {
      const registration = this.registerFileDocument({
        owner: buffer,
        getPath: () => buffer.getFileMovePath(),
        setPath: (target) => buffer.relocateFile(target),
        beginFileOperation: ({ movesParentDirectory }) =>
          buffer.beginFileOperation({
            releaseWatch: process.platform === "win32" && movesParentDirectory,
          }),
        endFileOperation: () => buffer.endFileOperation(),
      });
      buffer.onDidDestroy(() => registration.dispose());
    });
  }

  getElement() {
    if (!this.element) {
      this.element = createWorkspaceElement().initialize(this, {
        config: this.config,
        project: this.project,
        viewRegistry: this.viewRegistry,
        styleManager: this.styleManager,
      });
    }
    this.workspaceDropManager?.rebind(this.element);
    return this.element;
  }

  /**
   * @public
   * @status public
   *
   * Register a shared document for explicit filesystem moves in this workspace.
   *
   * @param {Object} descriptor - The document adapter.
   * @param {Object} descriptor.owner - The shared document identity.
   * @param {Function} descriptor.getPath - Return the current path.
   * @param {Function} descriptor.setPath - Retarget without resetting document state.
   * @param {Function} descriptor.beginFileOperation - Defer filesystem reactions.
   * @param {Function} descriptor.endFileOperation - Resume and reconcile reactions.
   * @returns {Disposable} The document registration.
   * @category File Operations
   */
  registerFileDocument(descriptor) {
    return this.fileDocuments.register(descriptor);
  }

  /**
   * @public
   * @status public
   *
   * Suspend affected documents and defer repository discovery before moving files. Complete the returned
   * transaction with confirmed moves, including partial results on failure.
   *
   * @param {Array<Object>} plannedRenames - Entries with oldPath, newPath and isDirectory.
   * @returns {Object} A transaction with a ready promise and an asynchronous complete(confirmedRenames) method.
   * @category File Operations
   */
  beginFileMove(plannedRenames) {
    const documents = this.fileDocuments.beginFileMove(plannedRenames);
    let repositories;
    try {
      repositories = this.project.repositoryRegistry.beginFileMove(plannedRenames);
    } catch (error) {
      void documents.complete().catch((releaseError) => console.error(releaseError));
      throw error;
    }
    // Preparations may finish out of order, but callers start workers in the
    // planned order. Preserve that order without waiting for earlier moves to
    // finish copying. A failed preparation must not block later transactions.
    const ready = Promise.all([this.fileMoveReadiness, documents.ready, repositories.ready]).then(
      () => {},
    );
    this.fileMoveReadiness = ready.catch(() => {});
    const settlements = this.fileMoveSettlements;
    const settlement = Promise.withResolvers();
    settlements.add(settlement.promise);
    let completion;
    const complete = (confirmedRenames = []) => {
      completion ||= (async () => {
        const failures = [];
        for (const transaction of [documents, repositories]) {
          try {
            await transaction.complete(confirmedRenames);
          } catch (error) {
            failures.push(error);
          }
        }
        if (failures.length) throw new AggregateError(failures, "Unable to complete file move");
      })().finally(() => {
        settlements.delete(settlement.promise);
        settlement.resolve();
      });
      return completion;
    };
    // A worker cannot start after failed preparation. Release both scopes even
    // if the caller returns without explicitly completing a rejected move.
    void ready.catch(() => complete().catch(() => {}));
    try {
      this.cancelPathOpensForFileMove(documents);
    } catch (error) {
      void complete().catch((releaseError) => console.error(releaseError));
      throw error;
    }
    return { ready, complete };
  }

  cancelPathOpensForFileMove(move) {
    this.#itemOpenRequests.cancelMatchingFileOpens((filePath) =>
      this.fileDocuments.getPendingFileMoves(filePath).includes(move),
    );
  }

  hasPendingFileMoves() {
    return this.fileMoveSettlements.size > 0;
  }

  async whenFileMovesSettled() {
    while (this.hasPendingFileMoves()) await Promise.all(this.fileMoveSettlements);
  }

  createCenter() {
    return new WorkspaceCenter({
      workspace: this,
      globalItemRegistry: this.#paneItemRegistry,
      config: this.config,
      applicationDelegate: this.applicationDelegate,
      notificationManager: this.notificationManager,
      deserializerManager: this.deserializerManager,
      viewRegistry: this.viewRegistry,
      didActivate: this.didActivatePaneContainer,
      didChangeActivePane: this.didChangeActivePaneOnPaneContainer,
      didChangeActivePaneItem: this.didChangeActivePaneItemOnPaneContainer,
      didDestroyPaneItem: this.didDestroyPaneItem,
    });
  }

  createDock(location) {
    return new Dock({
      workspace: this,
      globalItemRegistry: this.#paneItemRegistry,
      location,
      config: this.config,
      applicationDelegate: this.applicationDelegate,
      deserializerManager: this.deserializerManager,
      notificationManager: this.notificationManager,
      viewRegistry: this.viewRegistry,
      didActivate: this.didActivatePaneContainer,
      didChangeActivePane: this.didChangeActivePaneOnPaneContainer,
      didChangeActivePaneItem: this.didChangeActivePaneItemOnPaneContainer,
      didDestroyPaneItem: this.didDestroyPaneItem,
    });
  }

  reset(packageManager) {
    this.#layoutGeneration++;
    this.#defaultDockItems.reset();
    this.#resettingItemOpens++;
    const failures = [];
    try {
      // Retire observers before any window closes. A failed package cleanup
      // must not strand the next generation on a disposed observer registry.
      captureLifecycleError(failures, () => this.#editorBufferObservers?.dispose());
      this.#editorBufferObservers = null;
      const domWindow = this.mainEditorWindow?.getDOMWindow();
      for (const editorWindow of this.getWindows()) editorWindow.destroy();
      this.#itemOpenRequests.reset();
      this.incoming.clear();
      this.packageManager = packageManager;
      this.fileMoveReadiness = Promise.resolve();
      void this.modalDialogFactory.destroy();
      this.modalDialogFactory = new ModalDialogFactory(this.modalDialogServices);
      this.cancelStoppedChangingActivePaneItemTimeout();
      captureLifecycleError(failures, () => this.activeItemSubscriptions?.dispose());
      this.activeItemSubscriptions = null;
      this.emitter.dispose();
      this.emitter = new Emitter();

      this.registeredTextEditorGrammarSubscription?.dispose();
      this.registeredTextEditorGrammarSubscription = null;
      for (const lease of this.registeredGrammarUsageLeases.values()) lease.dispose();
      this.registeredGrammarUsageLeases.clear();

      if (this.activeItemTextEditorsSubscription) {
        this.activeItemTextEditorsSubscription.dispose();
        this.activeItemTextEditorsSubscription = null;
      }
      for (const lease of this.activeItemGrammarUsageLeases.values()) lease.dispose();
      this.activeItemGrammarUsageLeases.clear();

      this.paneContainers.center.destroy();
      this.paneContainers.left.destroy();
      this.paneContainers.right.destroy();
      this.paneContainers.bottom.destroy();

      Object.values(this.panelContainers).forEach((panelContainer) => {
        panelContainer.destroy();
      });

      this.paneContainers = {
        center: this.createCenter(),
        left: this.createDock("left"),
        right: this.createDock("right"),
        bottom: this.createDock("bottom"),
      };
      this.activePaneContainer = this.paneContainers.center;
      this.hasActiveTextEditor = false;
      this.previousActiveFileTextEditor = undefined;
      this.previousActiveEmbeddedTextEditor = undefined;

      this.panelContainers = {
        top: new PanelContainer({
          viewRegistry: this.viewRegistry,
          location: "top",
        }),
        left: new PanelContainer({
          viewRegistry: this.viewRegistry,
          location: "left",
          dock: this.paneContainers.left,
        }),
        right: new PanelContainer({
          viewRegistry: this.viewRegistry,
          location: "right",
          dock: this.paneContainers.right,
        }),
        bottom: new PanelContainer({
          viewRegistry: this.viewRegistry,
          location: "bottom",
          dock: this.paneContainers.bottom,
        }),
        header: new PanelContainer({
          viewRegistry: this.viewRegistry,
          location: "header",
        }),
        footer: new PanelContainer({
          viewRegistry: this.viewRegistry,
          location: "footer",
        }),
        modal: new PanelContainer({
          viewRegistry: this.viewRegistry,
          location: "modal",
        }),
      };

      this.#openerRegistry.reset();
      this.#dockItemLocations.clear();
      this.destroyedItemURIs = [];
      this.invalidateLongTitles();
      if (this.element) {
        this.element.destroy();
        this.element = null;
      }
      this.consumeServices(this.packageManager);
      if (this.windowService) {
        this.initializeEditorWindows(this.windowService, domWindow);
      }
    } finally {
      this.#resettingItemOpens--;
    }
    throwLifecycleErrors(failures, "Failed to release editor buffer observers during reset");
  }

  initialize({ configDirPath }) {
    this.itemLocationStore.initialize({ configDirPath });

    this.subscribeToAddedItems();
    this.subscribeToRegisteredTextEditorGrammarUsage();
    this.subscribeToMovedItems();
    this.subscribeToDockToggling();
    this.disposables.remove(this.commandAvailabilityObserver);
    this.commandAvailabilityObserver?.dispose();
    this.commandAvailabilityObserver = new CommandAvailabilityObserver(this);
    this.disposables.add(this.commandAvailabilityObserver);
  }

  closeStateStore() {
    this.itemLocationStore.close();
  }

  consumeServices({ serviceHub }) {
    this.launcherProviderRegistration?.dispose();
    this.disposables.remove(this.launcherProviderRegistration);
    const generation = { active: true };
    const registration = serviceHub.provide("launcher.provider", {
      "1.0.0": {
        id: "text-editor",
        label: "Text Editor",
        order: 0,
        create: ({ signal } = {}) => {
          signal?.throwIfAborted();
          if (!generation.active || !this.isAlive()) {
            throw new Error("The workspace launcher provider is no longer active.");
          }
          return this.buildTextEditor();
        },
      },
    });
    this.launcherProviderRegistration = new Disposable(() => {
      generation.active = false;
      registration.dispose();
    });
    this.disposables.add(this.launcherProviderRegistration);
    this.#search.connect(serviceHub);
  }

  // Called by the Serializable mixin during serialization.
  serialize() {
    return {
      deserializer: "Workspace",
      packagesWithActiveGrammars: this.getPackageNamesWithActiveGrammars(),
      destroyedItemURIs: this.destroyedItemURIs.slice(),
      dockItemLocations: [...this.#dockItemLocations],
      paneContainers: {
        center: this.paneContainers.center.serialize(),
        left: this.paneContainers.left.serialize(),
        right: this.paneContainers.right.serialize(),
        bottom: this.paneContainers.bottom.serialize(),
      },
    };
  }

  /**
   * @public
   * @status extended
   *
   * Register a dock item's initial visibility declaration without constructing
   * it during package activation. Call this from the package's synchronous
   * bootstrap and dispose the registration when the package deactivates.
   *
   * After the synchronous package bootstraps, the workspace checks `placement`
   * when provided and only calls `getItem` for an eligible dock. The actual
   * item still determines its visibility, location and size. The workspace
   * reserves the dock's space before the first workspace frame, then opens its
   * content after layout restoration. A saved dock layout takes precedence over
   * defaults.
   * Registrations made after this initial preparation do not open automatically.
   *
   * Disposing cancels an unfinished default opening. The package retains
   * ownership of the item and is responsible for destroying it on deactivation.
   *
   * @param {Function} getItem - Return the package's current dock item synchronously.
   * @param {Object} [placement] - An optional lightweight declaration of the item's synchronous `getDefaultVisibility()`, `getDefaultLocation()` and, if needed to determine its location, `getAllowedLocations()` methods.
   * @returns {Disposable} The registration to dispose when the package deactivates.
   * @category Dock Items
   */
  addDefaultDockItem(getItem, placement) {
    return this.#defaultDockItems.add(getItem, placement);
  }

  prepareDefaultDockItems(context) {
    return this.#defaultDockItems.prepare(context);
  }

  openDefaultDockItems(context) {
    return this.#defaultDockItems.open(context);
  }

  beginInitialDockRestore(state) {
    this.#dockItemLocations.clear();
    if (Array.isArray(state?.dockItemLocations)) {
      for (const entry of state.dockItemLocations) {
        if (!Array.isArray(entry)) continue;
        const [uri, location] = entry;
        if (typeof uri === "string" && this.paneContainers[location] instanceof Dock) {
          this.#dockItemLocations.set(uri, location);
        }
      }
    }
    this.#defaultDockItems.beginRestore(state);
  }

  endInitialDockRestore() {
    this.#defaultDockItems.endRestore();
  }

  // * `options` An optional `Object` that may contain the following key:
  //   * `locations` An `Array` of the pane container locations to restore.
  //     Defaults to all four. {@link Project#setState} passes `['center']`, because
  //     the docks belong to the window rather than to the project it has open.
  deserialize(state, deserializerManager, options = {}, assertCurrent = () => {}) {
    const assertLayoutCurrent = this.#layoutGuard(assertCurrent);
    assertLayoutCurrent();
    const locations = options.locations || ALL_LOCATIONS;
    const packagesWithActiveGrammars =
      state.packagesWithActiveGrammars != null ? state.packagesWithActiveGrammars : [];
    for (let packageName of packagesWithActiveGrammars) {
      const pkg = this.packageManager.getLoadedPackage(packageName);
      if (pkg != null) {
        pkg.loadGrammarsSync();
        assertLayoutCurrent();
      }
    }
    if (state.destroyedItemURIs != null) {
      this.destroyedItemURIs = state.destroyedItemURIs;
    }

    // Carry persistent items over to the restored layout instead of destroying
    // them with the current one. The detach, teardown, restore, and re-attach
    // all happen in the same tick so the swap causes no visible flicker.
    const restoringLayout = state.paneContainers;
    const persistentItems = [];
    try {
      if (restoringLayout) {
        this.detachPersistentDockItems(locations, persistentItems, assertLayoutCurrent);
        assertLayoutCurrent();
        this.destroyPanes(locations);
      }

      if (state.paneContainers) {
        for (const location of locations) {
          assertLayoutCurrent();
          this.paneContainers[location].deserialize(
            state.paneContainers[location],
            deserializerManager,
          );
        }
      }

      this.attachPersistentDockItems(persistentItems, assertLayoutCurrent);
      assertLayoutCurrent();
      this.hasActiveTextEditor = this.getActiveTextEditor() != null;
      this.didChangeCenterTextEditorResolutions(this.getCenter().getActivePaneItem());
    } catch (error) {
      this.#recoverPersistentItems(persistentItems, assertLayoutCurrent, error);
    }
  }

  hasPaneItemsToRestore(state, { locations = ALL_LOCATIONS } = {}) {
    return locations.some((location) => {
      const container = state.paneContainers?.[location];
      if (!container) return false;
      if (location === "center") {
        return (
          hasPaneItemsToDeserialize((container.main ?? container).root) ||
          Boolean(
            container.windows?.some(({ container }) => hasPaneItemsToDeserialize(container?.root)),
          )
        );
      }
      return hasPaneItemsToDeserialize(container.paneContainer?.root);
    });
  }

  /** @private Prepare hosts before deserializing documents; unavailable hosts restore in main. */
  async prepareEditorWindowRestore(state, options = {}, assertCurrent = () => {}) {
    const prepared = { state, retiring: [], windows: [] };
    if (options.locations && !options.locations.includes("center")) return prepared;
    const guard = this.#layoutGuard(assertCurrent);
    guard();
    prepared.retiring = this.getWindows().filter((window) => !window.isMain());
    const original = state.paneContainers?.center;
    const center = original?.main
      ? { ...original, main: { ...original.main }, windows: [] }
      : original;
    prepared.state = { ...state, paneContainers: { ...state.paneContainers, center } };
    try {
      for (const saved of original?.windows ?? []) {
        try {
          const existing = prepared.retiring.find((window) => window.persistentId === saved.id);
          if (existing) {
            // A logical window retains its native name and geometry while only
            // its document layout changes. Electron names cannot overlap.
            prepared.retiring = prepared.retiring.filter((window) => window !== existing);
            prepared.windows.push({ saved, window: existing, created: false });
            continue;
          }
          const openOptions = {
            show: false,
            persistentId: saved.id,
          };
          this.#windowRestoreOpenOptions.add(openOptions);
          let window;
          try {
            window = await this.openEditorWindow(openOptions);
          } finally {
            this.#windowRestoreOpenOptions.delete(openOptions);
          }
          prepared.windows.push({ saved, window, created: true });
          guard();
        } catch (error) {
          guard();
          const incoming = saved.container.root;
          const root = center.main.root;
          center.main.root =
            root?.deserializer === "Pane" && !hasPaneItemsToDeserialize(root)
              ? incoming
              : {
                  deserializer: "PaneAxis",
                  orientation: "horizontal",
                  flexScale: 1,
                  children: [root, incoming],
                };
          if (original.activeWindowId === saved.id) {
            center.activeWindowId = "main";
            center.main.activePaneId = saved.container.activePaneId;
          }
          this.notificationManager.addWarning(
            "An editor window could not be restored. Its tabs were restored in the main window.",
            { detail: error.message },
          );
        }
      }
    } catch (error) {
      for (const { window, created } of prepared.windows)
        if (created && !window.isDestroyed() && !window.getEditorContainer().hasPaneItems())
          await this.releaseEditorWindow(window);
      throw error;
    }

    return prepared;
  }

  /** @private Restore each prepared physical layout using the shared project's buffers. */
  async restoreEditorWindows(prepared, deserializers, assertCurrent = () => {}) {
    const guard = this.#layoutGuard(assertCurrent);
    for (const window of prepared.retiring) {
      guard();
      await this.releaseEditorWindow(window);
    }
    for (const { saved, window } of prepared.windows) {
      try {
        guard();
        window.getEditorContainer().deserialize(saved.container, deserializers);
        guard();
        await window.windowService.show();
      } catch (error) {
        await this.releaseEditorWindow(window);
        throw error;
      }
    }
    const center = prepared.state.paneContainers?.center;
    const active = this.getWindows().find(
      (window) => window.persistentId === center?.activeWindowId,
    );
    active?.getEditorContainer().getActivePane().activate();
  }

  /**
   * @public
   * @status extended
   *
   * Destroy every item in the given pane container locations,
   * leaving each of them with a single empty pane.
   *
   * Nothing is prompted for — the caller decides whether the items may go,
   * which is why this is not {@link Pane#destroyItems} on every pane.
   *
   * @param {Object} [options={}] - An optional `Object` that may contain the following key:
   * @param {Array<String>} [options.locations] - Locations to empty: center, left, right, or bottom; defaults to all four.
   * @returns {Promise<void>} that resolves once they are empty.
   * @param {Function} [assertCurrent] - Throws if the caller-owned layout operation was superseded.
   * @category Layout
   */
  async clear(options = {}, assertCurrent = () => {}) {
    const assertLayoutCurrent = this.#layoutGuard(assertCurrent);
    assertLayoutCurrent();
    const locations = options.locations || ALL_LOCATIONS;
    const persistentItems = [];
    try {
      this.detachPersistentDockItems(locations, persistentItems, assertLayoutCurrent);
      for (const pane of this.getPanesIn(locations)) {
        assertLayoutCurrent();
        await Promise.all(pane.getItems().map((item) => pane.destroyItem(item, true)));
        assertLayoutCurrent();
      }
      assertLayoutCurrent();
      this.destroyPanes(locations);
      this.attachPersistentDockItems(persistentItems, assertLayoutCurrent);
      assertLayoutCurrent();
      this.destroyedItemURIs = [];
      this.hasActiveTextEditor = this.getActiveTextEditor() != null;
      this.didChangeCenterTextEditorResolutions(this.getCenter().getActivePaneItem());
    } catch (error) {
      this.#recoverPersistentItems(persistentItems, assertLayoutCurrent, error);
    }
  }

  /** @private Prepare every close before a project snapshot, without changing its layout. */
  async prepareToClear(options = {}, assertCurrent = () => {}) {
    const guard = this.#layoutGuard(assertCurrent);
    guard();
    const locations = options.locations || ALL_LOCATIONS;
    const panes = this.getPanesIn(locations);
    const entries = panes.map((pane) => ({ pane, items: pane.getItems() }));
    const results = await Promise.allSettled(
      entries.flatMap(({ pane, items }) =>
        items
          .filter(
            (item) =>
              !(typeof item.isPersistentDockItem === "function" && item.isPersistentDockItem()),
          )
          .map((item) => pane.prepareToDestroyItem(item, true)),
      ),
    );
    const failures = results
      .filter((result) => result.status === "rejected")
      .map((result) => result.reason);
    if (failures.length === 1) throw failures[0];
    if (failures.length > 1)
      throw new AggregateError(failures, "Unable to prepare the workspace for closing");
    const prepared = results.map((result) => result.value);
    const validate = () => {
      guard();
      const current = this.getPanesIn(locations);
      if (
        current.length !== panes.length ||
        current.some((pane, index) => pane !== panes[index]) ||
        entries.some(({ pane, items }) => {
          const present = pane.getItems();
          return (
            present.length !== items.length || present.some((item, index) => item !== items[index])
          );
        }) ||
        prepared.some((item) => !item?.canDestroy())
      ) {
        throw new Error("The workspace changed or an item prevented the project from closing.");
      }
    };
    validate();
    const clear = () => {
      validate();
      const persistentItems = [];
      try {
        this.detachPersistentDockItems(locations, persistentItems, guard);
        for (const item of prepared) {
          guard();
          item.destroy();
        }
        guard();
        this.destroyPanes(locations);
        this.attachPersistentDockItems(persistentItems, guard);
        guard();
        this.destroyedItemURIs = [];
        this.hasActiveTextEditor = this.getActiveTextEditor() != null;
        this.didChangeCenterTextEditorResolutions(this.getCenter().getActivePaneItem());
      } catch (error) {
        this.#recoverPersistentItems(persistentItems, guard, error);
      }
    };
    return { assertReady: validate, clear };
  }

  #layoutGuard(assertCurrent) {
    const generation = this.#layoutGeneration;
    return () => {
      assertCurrent();
      if (!this.isAlive() || this.#layoutGeneration !== generation) {
        throw Object.assign(new Error("Workspace layout change was cancelled"), {
          code: "ABORT_ERR",
        });
      }
    };
  }

  #recoverPersistentItems(persistentItems, assertCurrent, error) {
    const failures = [error];
    for (const entry of persistentItems) {
      let current = true;
      try {
        assertCurrent();
      } catch {
        current = false;
      }
      try {
        if (current) {
          this.attachPersistentDockItems([entry], assertCurrent);
        } else if (!this.paneForItem(entry.item) && !entry.item.isDestroyed?.()) {
          // Reset cannot dispose an item detached from its old pane. Dispose
          // that orphan without reviving it in the replacement layout, while
          // preserving an item the new generation has already adopted.
          entry.item.destroy?.();
        }
      } catch (cleanupError) {
        failures.push(cleanupError);
      }
    }
    if (failures.length > 1) {
      throw new AggregateError(
        failures,
        "Unable to change the workspace layout and recover its items",
        {
          cause: error,
        },
      );
    }
    throw error;
  }

  /**
   * Every pane across the given pane container locations.
   *
   * @private
   */
  getPanesIn(locations) {
    return locations.flatMap((location) => this.paneContainers[location].getPanes());
  }

  /**
   * Removes every persistent dock item from its pane without
   * destroying it, recording where it came from so
   * {@link #attachPersistentDockItems} can put it back.
   *
   * @private
   */
  detachPersistentDockItems(locations, persistentItems, assertCurrent) {
    for (const pane of this.getPanesIn(locations)) {
      for (const item of pane.getItems()) {
        assertCurrent();
        if (typeof item.isPersistentDockItem !== "function" || !item.isPersistentDockItem()) {
          continue;
        }
        const container = this.paneContainerForItem(item);
        persistentItems.push({
          item,
          location: container.getLocation(),
          visible: typeof container.isVisible === "function" ? container.isVisible() : true,
        });
        pane.removeItem(item, true);
        assertCurrent();
      }
    }
    return persistentItems;
  }

  /**
   * Puts the items {@link #detachPersistentDockItems} took out back into
   * whatever layout now exists.
   *
   * @private
   */
  attachPersistentDockItems(persistentItems, assertCurrent = () => {}) {
    for (const { item, location, visible } of persistentItems) {
      assertCurrent();
      if (item.isDestroyed?.()) continue;
      let uri;
      if (typeof item.getURI === "function") uri = item.getURI();

      let container;
      if (this.paneForItem(item)) {
        container = this.paneContainerForItem(item);
      } else if (uri && this.paneForURI(uri)) {
        // The restored layout recreated its own copy of the item.
        if (typeof item.destroy === "function") item.destroy();
        assertCurrent();
        container = this.paneContainerForURI(uri);
      } else {
        container = this.paneContainers[location] || this.paneContainers.center;
        const pane = container.getActivePane();
        pane.addItem(item);
        assertCurrent();
        pane.activateItem(item);
        assertCurrent();
      }
      if (visible && container && typeof container.show === "function") {
        container.show();
      }
    }
  }

  /**
   * Destroys every pane in the given locations. A container's last
   * pane empties itself rather than disappearing, so each one is left with a
   * single empty pane.
   *
   * @private
   */
  destroyPanes(locations) {
    for (const pane of this.getPanesIn(locations)) {
      // Restoration has already captured or confirmed the outgoing documents.
      // Empty the final pane directly rather than starting another save dialog.
      for (const item of pane.getItems()) {
        pane.removeItem(item, false, { preservePane: true });
        item.destroy?.();
      }
      pane.destroy();
    }
  }

  getPackageNamesWithActiveGrammars() {
    const packageNames = new Set();
    const addGrammar = ({ packageName } = {}) => {
      if (packageName) packageNames.add(packageName);
    };

    const editors = this.getTextEditors();
    for (let editor of editors) {
      const languageMode = editor.getBuffer().getLanguageMode();
      if (languageMode.getUsedGrammars) {
        for (const grammar of languageMode.getUsedGrammars()) addGrammar(grammar);
      } else if (languageMode.rootLanguageLayer && languageMode.getAllLanguageLayers) {
        for (const layer of languageMode.getAllLanguageLayers()) addGrammar(layer.grammar);
      } else {
        addGrammar(editor.getGrammar());
      }
    }

    return [...packageNames];
  }

  didActivatePaneContainer(paneContainer) {
    if (paneContainer !== this.getActivePaneContainer()) {
      this.activePaneContainer = paneContainer;
      const pane = paneContainer.getActivePane();
      const item = pane.getActiveItem();
      this.didChangeActivePaneItem(item);
      if (this.activePaneContainer !== paneContainer) return;
      this.emitter.emit("did-change-active-pane-container", paneContainer);
      if (this.activePaneContainer !== paneContainer || paneContainer.getActivePane() !== pane)
        return;
      this.emitter.emit("did-change-active-pane", pane);
      if (this.activePaneContainer === paneContainer && paneContainer.getActivePaneItem() === item)
        this.emitter.emit("did-change-active-pane-item", item);
    }
  }

  didChangeActivePaneOnPaneContainer(paneContainer, pane) {
    if (paneContainer === this.getActivePaneContainer()) {
      this.emitter.emit("did-change-active-pane", pane);
    }
  }

  didChangeActivePaneItemOnPaneContainer(paneContainer, item) {
    if (paneContainer === this.getActivePaneContainer()) {
      this.didChangeActivePaneItem(item);
      if (
        paneContainer === this.getActivePaneContainer() &&
        paneContainer.getActivePaneItem() === item
      )
        this.emitter.emit("did-change-active-pane-item", item);
    }

    // Both the item and editor events are synchronous. If a listener
    // selected something else it already published the new center state.
    if (paneContainer === this.getCenter() && paneContainer.getActivePaneItem() === item) {
      const hadActiveTextEditor = this.hasActiveTextEditor;
      this.hasActiveTextEditor = item instanceof TextEditor;

      if (this.hasActiveTextEditor || hadActiveTextEditor) {
        const itemValue = this.hasActiveTextEditor ? item : undefined;
        this.emitter.emit("did-change-active-text-editor", itemValue);
      }

      if (paneContainer === this.getCenter() && paneContainer.getActivePaneItem() === item)
        this.didChangeCenterTextEditorResolutions(item);
    }
  }

  // The center's active item decides the derived file and embedded text
  // editors; an item that embeds its editors also reports when they change,
  // through the same protocol the getters read (see
  // {@link #getActiveFileTextEditor} and {@link #getActiveEmbeddedTextEditor}).
  didChangeCenterTextEditorResolutions(item) {
    const previous = this.activeItemTextEditorsSubscription;
    const current =
      !(item instanceof TextEditor) && typeof item?.onDidChangeActiveTextEditors === "function"
        ? new CompositeDisposable()
        : null;
    this.activeItemTextEditorsSubscription = current;
    previous?.dispose();
    if (this.activeItemTextEditorsSubscription !== current) return;
    if (current) {
      const subscription = item.onDidChangeActiveTextEditors(() => {
        if (!current.disposed) this.emitTextEditorResolutionChanges();
      });
      // Registering a notebook listener can synchronously switch views.
      if (current.disposed) {
        subscription?.dispose();
        return;
      }
      if (subscription) current.add(subscription);
    }

    this.emitTextEditorResolutionChanges();
  }

  // Emit-if-changed for both derived editors. Items fire their change signal
  // freely — a view refresh, an editor rebuild — so the dedup lives here, and
  // switching between two views of one document stays silent.
  emitTextEditorResolutionChanges() {
    const fileTextEditor = this.getActiveFileTextEditor();
    if (fileTextEditor !== this.previousActiveFileTextEditor) {
      this.previousActiveFileTextEditor = fileTextEditor;
      this.emitter.emit("did-change-active-file-text-editor", fileTextEditor);
      if (this.previousActiveFileTextEditor !== fileTextEditor) return;
    }

    const embeddedTextEditor = this.getActiveEmbeddedTextEditor();
    if (embeddedTextEditor !== this.previousActiveEmbeddedTextEditor) {
      this.previousActiveEmbeddedTextEditor = embeddedTextEditor;
      this.emitter.emit("did-change-active-embedded-text-editor", embeddedTextEditor);
      if (
        this.previousActiveFileTextEditor !== fileTextEditor ||
        this.previousActiveEmbeddedTextEditor !== embeddedTextEditor
      )
        return;
    }

    this.updateActiveItemGrammarUsage(fileTextEditor, embeddedTextEditor);
  }

  didChangeActivePaneItem(item) {
    this.cancelStoppedChangingActivePaneItemTimeout();
    const previous = this.activeItemSubscriptions;
    const current = (this.activeItemSubscriptions = new CompositeDisposable());
    previous?.dispose();
    if (current.disposed) return;
    this.updateDocumentEdited();
    if (current.disposed) return;

    if (item != null && typeof item.onDidChangeFileState === "function") {
      const subscription = item.onDidChangeFileState(this.updateDocumentEdited);
      if (current.disposed) {
        subscription?.dispose();
        return;
      }
      if (subscription) current.add(subscription);
    }

    this.stoppedChangingActivePaneItemTimeout = setTimeout(() => {
      this.stoppedChangingActivePaneItemTimeout = null;
      this.emitter.emit("did-stop-changing-active-pane-item", item);
    }, STOPPED_CHANGING_ACTIVE_PANE_ITEM_DELAY);
  }

  cancelStoppedChangingActivePaneItemTimeout() {
    if (this.stoppedChangingActivePaneItemTimeout != null) {
      clearTimeout(this.stoppedChangingActivePaneItemTimeout);
      this.stoppedChangingActivePaneItemTimeout = null;
    }
  }

  setDraggingItem(draggingItem) {
    Object.values(this.paneContainers).forEach((dock) => {
      dock.setDraggingItem(draggingItem);
    });
  }

  subscribeToAddedItems() {
    this.onDidAddPaneItem(({ item, pane, index }) => {
      this.packageManager.hooks.trigger("core:pane-item-used");

      if (
        typeof item.getFileState === "function" &&
        typeof item.onDidChangeFileState === "function"
      ) {
        let previousFileState = item.getFileState();
        const fileStateSubscriptions = new CompositeDisposable();
        fileStateSubscriptions.add(
          item.onDidChangeFileState((fileState) => {
            const shouldClose =
              previousFileState === "unmodified" &&
              fileState === "removed" &&
              this.config.get("core.closeDeletedFileTabs");
            previousFileState = fileState;
            if (shouldClose) void pane.destroyItem(item, true);
          }),
        );
        fileStateSubscriptions.add(
          pane.onDidRemoveItem(({ item: removedItem }) => {
            if (removedItem === item) fileStateSubscriptions.dispose();
          }),
        );
      }

      if (item instanceof TextEditor) {
        this.paneDocumentsAwaitingGrammarObservation.add(item);
        let textEditorRegistration;
        try {
          textEditorRegistration = this.textEditorRegistry.add(item, { role: "document" });
        } finally {
          // TextEditorRegistry emits synchronously, so its observer has now
          // skipped this pane-owned document. Workspace attaches below, after
          // its own did-add event has reached package observers.
          this.paneDocumentsAwaitingGrammarObservation.delete(item);
        }
        const subscriptions = new CompositeDisposable(
          textEditorRegistration,
          this.textEditorFactory.maintainConfig(item),
          // Both of this editor's contributions to every long title: that it
          // is open at all, and which directory it sits in.
          item.onDidChangePath(() => this.invalidateLongTitles()),
        );
        this.invalidateLongTitles();
        if (!this.project.findBufferForId(item.buffer.id)) {
          this.project.addBuffer(item.buffer);
        }
        item.onDidDestroy(() => {
          this.invalidateLongTitles();
          subscriptions.dispose();
        });
        this.emitter.emit("did-add-text-editor", {
          textEditor: item,
          pane,
          index,
        });
        // Attach activation observations after emitting the did-add event. The
        // first observation triggers core:text-editor-used, and a package
        // activated between registry insertion and this event could otherwise
        // receive the editor twice from `observeTextEditors`.
        // (Note that the item can be destroyed by an `observeTextEditors` handler.)
        if (!item.isDestroyed()) {
          subscriptions.add(this.acquireGrammarUsageObservation(item));
        }
      }
    });
  }

  subscribeToRegisteredTextEditorGrammarUsage() {
    if (this.registeredTextEditorGrammarSubscription) return;

    this.registeredTextEditorGrammarSubscription = new CompositeDisposable(
      this.textEditorRegistry.observe((editor) => {
        const role = this.textEditorRegistry.roleFor(editor);
        // Pane documents attach only after Workspace::onDidAddTextEditor has
        // fired (see subscribeToAddedItems above). That ordering prevents a
        // newly activated package from observing the same pane editor twice.
        if (role === "input" || this.paneDocumentsAwaitingGrammarObservation.has(editor)) return;
        if (role !== "document" && role !== "fragment" && role !== "viewer") return;
        if (this.registeredGrammarUsageLeases.has(editor)) return;
        this.registeredGrammarUsageLeases.set(editor, this.acquireGrammarUsageObservation(editor));
      }),
      this.textEditorRegistry.onDidRemoveEditor((editor) => {
        const lease = this.registeredGrammarUsageLeases.get(editor);
        if (!lease) return;
        this.registeredGrammarUsageLeases.delete(editor);
        lease.dispose();
      }),
    );
  }

  acquireGrammarUsageObservation(editor) {
    if (!(editor instanceof TextEditor) || editor.isDestroyed() || editor.isMini()) {
      return new Disposable();
    }

    this.packageManager.hooks.trigger("core:text-editor-used");

    let entry = this.grammarUsageEntries.get(editor);
    if (!entry) {
      entry = {
        leases: 0,
        disposed: false,
        grammarSubscription: null,
        injectionSubscription: null,
        destroySubscription: null,
      };
      this.grammarUsageEntries.set(editor, entry);

      const disposeEntry = () => {
        if (entry.disposed) return;
        entry.disposed = true;
        if (this.grammarUsageEntries.get(editor) === entry) {
          this.grammarUsageEntries.delete(editor);
        }
        entry.grammarSubscription?.dispose();
        entry.injectionSubscription?.dispose();
        entry.destroySubscription?.dispose();
      };
      entry.dispose = disposeEntry;
      entry.destroySubscription = editor.onDidDestroy(disposeEntry);
      entry.grammarSubscription = editor.observeGrammar((grammar) => {
        entry.injectionSubscription?.dispose();
        entry.injectionSubscription = null;

        const languageMode = editor.getBuffer().getLanguageMode();
        if (typeof languageMode.onDidUseInjectionGrammar === "function") {
          entry.injectionSubscription = languageMode.onDidUseInjectionGrammar((injectionGrammar) =>
            this.handleGrammarUsed(injectionGrammar, { root: false }),
          );
        }

        this.handleGrammarUsed(grammar, { root: true });

        // A surface may register after its buffer has already tokenized (for
        // example a restored viewer). Replay only the injection grammars that
        // have materialized in that mode; PackageManager deduplicates the
        // resulting window facts.
        if (typeof languageMode.getAllInjectionLayers === "function") {
          for (const layer of languageMode.getAllInjectionLayers()) {
            if (layer?.grammar) this.handleGrammarUsed(layer.grammar, { root: false });
          }
        }
      });

      if (entry.disposed) {
        entry.grammarSubscription?.dispose();
      }
    }

    entry.leases++;
    let disposed = false;
    return new Disposable(() => {
      if (disposed) return;
      disposed = true;
      if (entry.disposed) return;
      entry.leases--;
      if (entry.leases === 0) entry.dispose();
    });
  }

  updateActiveItemGrammarUsage(fileTextEditor, embeddedTextEditor) {
    const activeItem = this.getCenter().getActivePaneItem();
    const desiredEditors = new Set();

    // Ordinary pane TextEditors already own a document-role lease. Composite
    // items such as notebooks expose their backing document and active cell
    // through this protocol without necessarily registering those editors.
    if (!(activeItem instanceof TextEditor)) {
      for (const editor of [fileTextEditor, embeddedTextEditor]) {
        if (!(editor instanceof TextEditor) || editor.isDestroyed() || editor.isMini()) continue;
        if (this.textEditorRegistry.roleFor(editor) === "input") continue;
        desiredEditors.add(editor);
      }
    }

    for (const [editor, lease] of this.activeItemGrammarUsageLeases) {
      if (desiredEditors.has(editor)) continue;
      this.activeItemGrammarUsageLeases.delete(editor);
      lease.dispose();
    }
    for (const editor of desiredEditors) {
      if (this.activeItemGrammarUsageLeases.has(editor)) continue;
      this.activeItemGrammarUsageLeases.set(editor, this.acquireGrammarUsageObservation(editor));
    }
  }

  subscribeToDockToggling() {
    const docks = [this.getLeftDock(), this.getRightDock(), this.getBottomDock()];
    docks.forEach((dock) => {
      dock.onDidChangeVisible((visible) => {
        if (visible) return;
        const { activeElement } = document;
        const dockElement = dock.getElement();
        if (dockElement === activeElement || dockElement.contains(activeElement)) {
          this.getCenter().activate();
        }
      });
    });
  }

  subscribeToMovedItems() {
    for (const paneContainer of this.getPaneContainers()) {
      paneContainer.observePanes((pane) => {
        pane.observeItems((item) => {
          const uri = this.getItemURI(item);
          this.paneItemURIs.set(item, uri);
          this.#rememberItemLocation(item, uri, paneContainer.getLocation(), false);
        });
        pane.onDidAddItem(({ item }) => {
          this.#rememberItemLocation(item, item.getURI?.(), paneContainer.getLocation());
        });
      });
    }
  }

  #rememberItemLocation(item, uri, location, persist = true) {
    if (!uri) return;
    const preferred = location === defaultLocationForItem(item) ? undefined : location;
    if (preferred && this.paneContainers[preferred] instanceof Dock) {
      this.#dockItemLocations.set(uri, preferred);
    } else {
      this.#dockItemLocations.delete(uri);
    }
    // Dock commands keep placement in the window snapshot. The URI opener's
    // separate location store still supports its existing callers.
    if (!persist || !this.enablePersistence || this.#showingDockItems.has(item)) return;

    const saved = preferred
      ? this.itemLocationStore.save(uri, preferred)
      : this.itemLocationStore.delete(uri);
    saved?.catch((error) => console.error("Unable to save the pane item location", error));
  }

  // On macOS, fades the application window's proxy icon when the current item
  // has a dirty file state.
  updateDocumentEdited() {
    const activePaneItem = this.getActivePaneItem();
    const dirty =
      activePaneItem != null &&
      typeof activePaneItem.getFileState === "function" &&
      (typeof activePaneItem.save === "function" || typeof activePaneItem.saveAs === "function")
        ? activePaneItem.getFileState() !== "unmodified"
        : false;
    this.applicationDelegate.setWindowDocumentEdited(dirty);
  }

  /**
   * @category Event Subscription
   */

  onDidChangeActivePaneContainer(callback) {
    return this.emitter.on("did-change-active-pane-container", callback);
  }

  /**
   * @public
   * @status essential
   *
   * Invoke the given callback with all current and future text
   * editors in the workspace.
   *
   * @param {Function} callback - to be called with current and future text editors.
   * @param {TextEditor} callback.editor - A {@link TextEditor} that is present in {@link #getTextEditors} at the time of subscription or that is added at some later time.
   * @returns {Disposable} on which `.dispose()` can be called to unsubscribe.
   */
  observeTextEditors(callback) {
    // An initial callback can synchronously add an editor that isn't in the
    // snapshot. Deduplicate the snapshot and live events only during setup.
    let seen = new Set();
    const notify = (textEditor) => {
      if (subscription.disposed || seen?.has(textEditor)) return;
      seen?.add(textEditor);
      callback(textEditor);
    };
    const subscription = this.onDidAddTextEditor(({ textEditor }) => notify(textEditor));
    try {
      for (const textEditor of this.getTextEditors()) notify(textEditor);
    } catch (error) {
      subscription.dispose();
      throw error;
    } finally {
      seen = null;
    }
    return subscription;
  }

  /**
   * @public
   * @status extended
   *
   * Observe each buffer once across the workspace's text editors. A returned
   * disposable is released when the last editor for that buffer is destroyed
   * or the observation ends. Moving a pane keeps its observation alive.
   *
   * @param {Function} callback - Register buffer work and optionally return a disposable.
   * @param {TextBuffer} callback.buffer - Shared document.
   * @param {Function} callback.getEditor - Return its active editor, the first
   *   surviving editor, or null when the observation has ended.
   * @param {Function} callback.getEditors - Return a snapshot of its live editors.
   * @returns {Disposable} Stops observing and releases all registrations.
   */
  observeTextEditorBuffers(callback) {
    if (this.isDestroyed() || this.#resettingItemOpens) return new Disposable();
    this.#editorBufferObservers ??= new EditorBufferObservers(this);
    return this.#editorBufferObservers.observe(callback);
  }

  /**
   * @public
   * @status essential
   *
   * Invoke the given callback with all current and future panes items
   * in the workspace.
   *
   * @param {Function} callback - to be called with current and future pane items.
   * @param {*} callback.item - An item that is present in {@link #getPaneItems} at the time of subscription or that is added at some later time.
   * @returns {Disposable} on which `.dispose()` can be called to unsubscribe.
   */
  observePaneItems(callback) {
    return new CompositeDisposable(
      ...this.getPaneContainers().map((container) => container.observePaneItems(callback)),
    );
  }

  /**
   * @public
   * @status public
   *
   * Invoke the callback when an existing pane item changes its document URI.
   * The item and pane identities are unchanged. This includes preview reuse
   * and navigation performed by the item itself.
   *
   * @param {Function} callback - Receives `{item, pane, oldURI, newURI}`.
   * @returns {Disposable} Subscription to the URI changes.
   */
  onDidChangePaneItemURI(callback) {
    return this.emitter.on("did-change-pane-item-uri", callback);
  }

  getItemURI(item) {
    return item?.getURI?.() ?? item?.getUri?.();
  }

  didChangePaneItemURI(item, pane) {
    if (!pane.hasItem(item)) return;
    const oldURI = this.paneItemURIs.get(item);
    const newURI =
      item instanceof TextEditor ? this.getItemURI(item) : this.#itemIndex.refresh(item);
    if (oldURI === newURI) return;
    this.paneItemURIs.set(item, newURI);
    const reuseRequest = this.#itemOpenRequests.getForPane(pane);
    if (reuseRequest?.item === item) this.recordReusedPendingItemURI(reuseRequest);
    this.invalidateLongTitles();
    this.itemOpened(item);
    this.#rememberItemLocation(item, newURI, pane.getContainer().getLocation());
    if (this.getActivePaneItem() === item) this.didChangeActivePaneItem(item);
    if (this.getCenter().getActivePaneItem() === item)
      this.didChangeCenterTextEditorResolutions(item);
    this.emitter.emit("did-change-pane-item-uri", { item, pane, oldURI, newURI });
  }

  /**
   * @public
   * @status essential
   *
   * Invoke the given callback when the active pane item changes.
   *
   * Because observers are invoked synchronously, it's important not to perform
   * any expensive operations via this method. Consider
   * {@link #onDidStopChangingActivePaneItem} to delay operations until after changes
   * stop occurring.
   *
   * @param {Function} callback - to be called when the active pane item changes.
   * @param {*} callback.item - The active pane item.
   * @returns {Disposable} on which `.dispose()` can be called to unsubscribe.
   */
  onDidChangeActivePaneItem(callback) {
    return this.emitter.on("did-change-active-pane-item", callback);
  }

  /**
   * @public
   * @status essential
   *
   * Invoke the given callback when the active pane item stops
   * changing.
   *
   * Observers are called asynchronously 100ms after the last active pane item
   * change. Handling changes here rather than in the synchronous
   * {@link #onDidChangeActivePaneItem} prevents unneeded work if the user is quickly
   * changing or closing tabs and ensures critical UI feedback, like changing the
   * highlighted tab, gets priority over work that can be done asynchronously.
   *
   * @param {Function} callback - to be called when the active pane item stops changing.
   * @param {*} callback.item - The active pane item.
   * @returns {Disposable} on which `.dispose()` can be called to unsubscribe.
   */
  onDidStopChangingActivePaneItem(callback) {
    return this.emitter.on("did-stop-changing-active-pane-item", callback);
  }

  /**
   * @public
   * @status essential
   *
   * Invoke the given callback when a text editor becomes the active
   * text editor and when there is no longer an active text editor.
   *
   * @param {Function} callback - to be called when the active text editor changes.
   * @param {TextEditor|undefined} callback.editor - The active {@link TextEditor} or undefined if there is no longer an active text editor.
   * @returns {Disposable} on which `.dispose()` can be called to unsubscribe.
   */
  onDidChangeActiveTextEditor(callback) {
    return this.emitter.on("did-change-active-text-editor", callback);
  }

  /**
   * @public
   * @status essential
   *
   * Invoke the given callback with the current active pane item and
   * with all future active pane items in the workspace.
   *
   * @param {Function} callback - to be called when the active pane item changes.
   * @param {*} callback.item - The current active pane item.
   * @returns {Disposable} on which `.dispose()` can be called to unsubscribe.
   */
  observeActivePaneItem(callback) {
    callback(this.getActivePaneItem());
    return this.onDidChangeActivePaneItem(callback);
  }

  /**
   * @public
   * @status essential
   *
   * Invoke the given callback with the current active text editor
   * (if any), with all future active text editors, and when there is no longer
   * an active text editor.
   *
   * @param {Function} callback - to be called when the active text editor changes.
   * @param {TextEditor|undefined} callback.editor - The active {@link TextEditor} or undefined if there is not an active text editor.
   * @returns {Disposable} on which `.dispose()` can be called to unsubscribe.
   */
  observeActiveTextEditor(callback) {
    callback(this.getActiveTextEditor());

    return this.onDidChangeActiveTextEditor(callback);
  }

  /**
   * @public
   * @status extended
   *
   * Invoke the given callback when the editor holding the active item's file
   * content changes. See {@link #getActiveFileTextEditor}.
   *
   * @param {Function} callback - to be called when the resolved editor changes.
   * @param {TextEditor|undefined} callback.editor - The resolved {@link TextEditor} or `undefined`.
   * @returns {Disposable} on which `.dispose()` can be called to unsubscribe.
   */
  onDidChangeActiveFileTextEditor(callback) {
    return this.emitter.on("did-change-active-file-text-editor", callback);
  }

  /**
   * @public
   * @status extended
   *
   * Invoke the given callback with the current and all future editors holding
   * the active item's file content. See {@link #getActiveFileTextEditor}.
   *
   * @param {Function} callback - to be called when the resolved editor changes.
   * @param {TextEditor|undefined} callback.editor - The resolved {@link TextEditor} or `undefined`.
   * @returns {Disposable} on which `.dispose()` can be called to unsubscribe.
   */
  observeActiveFileTextEditor(callback) {
    callback(this.getActiveFileTextEditor());

    return this.onDidChangeActiveFileTextEditor(callback);
  }

  /**
   * @public
   * @status extended
   *
   * Invoke the given callback when the editor being edited inside the active
   * item changes. See {@link #getActiveEmbeddedTextEditor}.
   *
   * @param {Function} callback - to be called when the resolved editor changes.
   * @param {TextEditor|undefined} callback.editor - The resolved {@link TextEditor} or `undefined`.
   * @returns {Disposable} on which `.dispose()` can be called to unsubscribe.
   */
  onDidChangeActiveEmbeddedTextEditor(callback) {
    return this.emitter.on("did-change-active-embedded-text-editor", callback);
  }

  /**
   * @public
   * @status extended
   *
   * Invoke the given callback with the current and all future editors being
   * edited inside the active item. See {@link #getActiveEmbeddedTextEditor}.
   *
   * @param {Function} callback - to be called when the resolved editor changes.
   * @param {TextEditor|undefined} callback.editor - The resolved {@link TextEditor} or `undefined`.
   * @returns {Disposable} on which `.dispose()` can be called to unsubscribe.
   */
  observeActiveEmbeddedTextEditor(callback) {
    callback(this.getActiveEmbeddedTextEditor());

    return this.onDidChangeActiveEmbeddedTextEditor(callback);
  }

  /**
   * @public
   * @status essential
   *
   * Invoke the given callback whenever an item is opened. Unlike
   * {@link #onDidAddPaneItem}, observers will be notified for items that are already
   * present in the workspace when they are reopened.
   *
   * @param {Function} callback - to be called whenever an item is opened.
   * @param {Object} callback.event - with the following keys:
   * @param {String} callback.event.uri - representing the opened URI. Could be `undefined`.
   * @param {*} callback.event.item - The opened item.
   * @param {Pane} callback.event.pane - The pane in which the item was opened.
   * @param {Number} callback.event.index - The index of the opened item on its pane.
   * @returns {Disposable} on which `.dispose()` can be called to unsubscribe.
   */
  onDidOpen(callback) {
    return this.emitter.on("did-open", callback);
  }

  /**
   * @public
   * @status extended
   *
   * Invoke the given callback when a pane is added to the workspace.
   *
   * @param {Function} callback - to be called when panes are added.
   * @param {Object} callback.event - with the following keys:
   * @param {Pane} callback.event.pane - The added pane.
   * @returns {Disposable} on which `.dispose()` can be called to unsubscribe.
   */
  onDidAddPane(callback) {
    return new CompositeDisposable(
      ...this.getPaneContainers().map((container) => container.onDidAddPane(callback)),
    );
  }

  /**
   * @public
   * @status extended
   *
   * Invoke the given callback before a pane is destroyed in the
   * workspace.
   *
   * @param {Function} callback - to be called before panes are destroyed.
   * @param {Object} callback.event - with the following keys:
   * @param {Pane} callback.event.pane - The pane to be destroyed.
   * @returns {Disposable} on which `.dispose()` can be called to unsubscribe.
   */
  onWillDestroyPane(callback) {
    return new CompositeDisposable(
      ...this.getPaneContainers().map((container) => container.onWillDestroyPane(callback)),
    );
  }

  /**
   * @public
   * @status extended
   *
   * Invoke the given callback when a pane is destroyed in the
   * workspace.
   *
   * @param {Function} callback - to be called when panes are destroyed.
   * @param {Object} callback.event - with the following keys:
   * @param {Pane} callback.event.pane - The destroyed pane.
   * @returns {Disposable} on which `.dispose()` can be called to unsubscribe.
   */
  onDidDestroyPane(callback) {
    return new CompositeDisposable(
      ...this.getPaneContainers().map((container) => container.onDidDestroyPane(callback)),
    );
  }

  /**
   * @public
   * @status extended
   *
   * Invoke the given callback with all current and future panes in the
   * workspace.
   *
   * @param {Function} callback - to be called with current and future panes.
   * @param {Pane} callback.pane - A {@link Pane} that is present in {@link #getPanes} at the time of subscription or that is added at some later time.
   * @returns {Disposable} on which `.dispose()` can be called to unsubscribe.
   */
  observePanes(callback) {
    return new CompositeDisposable(
      ...this.getPaneContainers().map((container) => container.observePanes(callback)),
    );
  }

  /**
   * @public
   * @status extended
   *
   * Invoke the given callback when the active pane changes.
   *
   * @param {Function} callback - to be called when the active pane changes.
   * @param {Pane} callback.pane - A {@link Pane} that is the current return value of {@link #getActivePane}.
   * @returns {Disposable} on which `.dispose()` can be called to unsubscribe.
   */
  onDidChangeActivePane(callback) {
    return this.emitter.on("did-change-active-pane", callback);
  }

  /**
   * @public
   * @status extended
   *
   * Invoke the given callback with the current active pane and when
   * the active pane changes.
   *
   * @param {Function} callback - to be called with the current and future active panes.
   * @param {Pane} callback.pane - A {@link Pane} that is the current return value of {@link #getActivePane}.
   * @returns {Disposable} on which `.dispose()` can be called to unsubscribe.
   */
  observeActivePane(callback) {
    callback(this.getActivePane());
    return this.onDidChangeActivePane(callback);
  }

  /**
   * @public
   * @status extended
   *
   * Invoke the given callback when a pane item is added to the
   * workspace.
   *
   * @param {Function} callback - to be called when pane items are added.
   * @param {Object} callback.event - with the following keys:
   * @param {*} callback.event.item - The added pane item.
   * @param {Pane} callback.event.pane - containing the added item.
   * @param {Number} callback.event.index - indicating the index of the added item in its pane.
   * @returns {Disposable} on which `.dispose()` can be called to unsubscribe.
   */
  onDidAddPaneItem(callback) {
    return new CompositeDisposable(
      ...this.getPaneContainers().map((container) => container.onDidAddPaneItem(callback)),
    );
  }

  /**
   * @public
   * @status extended
   *
   * Invoke the given callback when a pane item is about to be
   * destroyed, before the user is prompted to save it.
   *
   * @param {Function} callback - to be called before pane items are destroyed. If this function returns a `Promise`, then the item will not be destroyed until the promise resolves.
   * @param {Object} callback.event - with the following keys:
   * @param {*} callback.event.item - The item to be destroyed.
   * @param {Pane} callback.event.pane - containing the item to be destroyed.
   * @param {Number} callback.event.index - indicating the index of the item to be destroyed in its pane.
   * @returns {Disposable} on which `.dispose` can be called to unsubscribe.
   */
  onWillDestroyPaneItem(callback) {
    return new CompositeDisposable(
      ...this.getPaneContainers().map((container) => container.onWillDestroyPaneItem(callback)),
    );
  }

  /**
   * @public
   * @status extended
   *
   * Invoke the given callback when a pane item is destroyed.
   *
   * @param {Function} callback - to be called when pane items are destroyed.
   * @param {Object} callback.event - with the following keys:
   * @param {*} callback.event.item - The destroyed item.
   * @param {Pane} callback.event.pane - containing the destroyed item.
   * @param {Number} callback.event.index - indicating the index of the destroyed item in its pane.
   * @returns {Disposable} on which `.dispose` can be called to unsubscribe.
   */
  onDidDestroyPaneItem(callback) {
    return new CompositeDisposable(
      ...this.getPaneContainers().map((container) => container.onDidDestroyPaneItem(callback)),
    );
  }

  /**
   * @public
   * @status extended
   *
   * Invoke the given callback when a text editor is added to the
   * workspace.
   *
   * @param {Function} callback - to be called when text editors are added.
   * @param {Object} callback.event - with the following keys:
   * @param {TextEditor} callback.event.textEditor - that was added.
   * @param {Pane} callback.event.pane - containing the added text editor.
   * @param {Number} callback.event.index - indicating the index of the added text editor in its pane.
   * @returns {Disposable} on which `.dispose()` can be called to unsubscribe.
   */
  onDidAddTextEditor(callback) {
    return this.emitter.on("did-add-text-editor", callback);
  }

  /**
   * @category Opening
   */

  /**
   * @public
   * @status essential
   *
   * Opens the given URI in Lumine asynchronously.
   * If the URI is already open, the existing item for that URI will be
   * activated. If no URI is given, or no registered opener can open
   * the URI, a new empty {@link TextEditor} will be created.
   * The destination pane is captured before asynchronous opening begins, so
   * later focus changes do not redirect the result into another window.
   * Replacing the project session cancels pending opens and refuses new ones
   * until restoration or rollback completes.
   * Resetting or destroying the workspace, or closing the chosen destination
   * pane, cancels an unfinished open and resolves it to `undefined`. A late
   * opener-owned item is disposed if it remains unattached; an item supplied
   * by the caller stays caller-owned.
   * Item openings return on cancellation while the provider still settles.
   * An external action already started by an opener keeps its own lifetime.
   *
   * @param {String|Object} [itemOrURI] - An item to open or a `String` containing a URI.
   * @param {Object} [options]
   * @param {String} [options.opener] - The registered path opener ID to use, 'text-editor' for files, or 'project-folder' for directories. An explicit choice bypasses automatic opener preferences and only reuses an item of that opener's type.
   * @param {Boolean} [options.fallbackToTextEditor=true] - Be willing to open an unhandled URI or path as text. Set to `false` for internal URIs that require a registered opener. An explicit `text-editor` opener is still honored.
   * @param {String} [options.destination='current'] - The requested destination; a detached opening uses 'detached-window' and supplies its pane.
   * @param {String} [options.uriFragment] - The fragment of a local file URL, forwarded to the selected path opener after its path is normalized.
   * @param {AbortSignal} [options.signal] - Cancels an unfinished opening and disposes an unpresented opener-owned result.
   * @param {Object} [options.activation] - A caller-owned {@link Workspace#capturePaneActivation} capture. Losing it before presentation cancels the open without changing the selection or pending tab.
   * @param {Number} [options.initialLine=0] - A `Number` indicating which row to move the cursor to initially. Defaults to `0`.
   * @param {Number} [options.initialColumn=0] - A `Number` indicating which column to move the cursor to initially. Defaults to `0`.
   * @param {String} [options.split] - Either 'left', 'right', 'up' or 'down'. If 'left', the item will be opened in leftmost pane of the current active pane's row. If 'right', the item will be opened in the rightmost pane of the current active pane's row. If only one pane exists in the row, a new pane will be created. If 'up', the item will be opened in topmost pane of the current active pane's column. If 'down', the item will be opened in the bottommost pane of the current active pane's column. If only one pane exists in the column, a new pane will be created.
   * @param {Boolean} [options.activatePane=true] - A `Boolean` indicating whether to call {@link Pane#activate} on containing pane. Defaults to `true`.
   * @param {Boolean} [options.activateItem=true] - A `Boolean` indicating whether to call {@link Pane#activateItem} on containing pane. Defaults to `true`.
   * @param {Boolean} [options.pending] - A `Boolean` indicating whether or not the item should be opened in a pending state. Existing pending items in a pane are replaced with new pending items when they are opened.
   * @param {Boolean} [options.preservePending=false] - Keep an existing preview when opening a permanent item. With both activation options disabled, opening also leaves the pane's pending request in progress.
   * @param {Boolean} [options.transferred=false] - A `Boolean` marking a staged cross-window item whose requested placement should be preserved by tab surfaces.
   * @param {Pane} [options.pane] - A {@link Pane} in which to open the item. File openings with searchAllPanes reuse a matching item before using this pane as their destination. When combined with `split`, the new pane is created directly beside this pane after the item is ready.
   * @param {Boolean|String} [options.searchAllPanes=false] - `true` finds an existing item on any pane. `false` searches the selected pane. `"window"` requires an explicit pane and confines opening and reuse to its editor window.
   * @param {Boolean} [options.reuseSplitSibling=false] - With an explicit pane and split direction, use an existing directional sibling when available. Window-local search first reuses a compatible item in the window. An explicit split with this option disabled creates a new pane beside the anchor.
   * @param {String} [options.location] - A `String` containing the name of the location in which this item should be opened (one of "left", "right", "bottom", or "center"). If omitted, Lumine will fall back to the last location in which a user has placed an item with the same URI or, if this is a new URI, the default location specified by the item. NOTE: This option should almost always be omitted to honor user preference.
   * @returns {Promise<Object|undefined>} that resolves to the opened item, or `undefined` when cancelled or refused.
   */
  async open(itemOrURI, options = {}) {
    const transferDestination = options.transferDestination;
    if (transferDestination) {
      options = { ...options };
      delete options.transferDestination;
    }
    const layoutGeneration = this.#layoutGeneration;
    let openingWindow;
    if (options.searchAllPanes === "window") {
      const { pane } = options;
      if (!pane) throw new TypeError("Window-local opening requires an explicit pane.");
      if (pane.isDestroyed?.()) return;
      const container = pane.getContainer?.();
      openingWindow = container?.getWindow?.();
      if (!this.editorWindows.has(openingWindow) || !container.hasPane(pane)) {
        throw new TypeError("Window-local opening requires a pane in this workspace.");
      }
    }
    const openRequest = this.#itemOpenRequests.begin({
      pane: options.pane,
      activation: options.activation,
    });
    const signal = options.signal;
    const requestSignal = openRequest.controller.signal;
    const abortOpening = () => openRequest.controller.abort();
    const isInOpeningWindow = (pane) =>
      !openingWindow ||
      (!openingWindow.isDestroyed() &&
        options.pane.getContainer()?.getWindow() === openingWindow &&
        pane?.getContainer()?.getWindow() === openingWindow &&
        !pane.isDestroyed());
    if (signal?.aborted) abortOpening();
    else signal?.addEventListener("abort", abortOpening, { once: true });
    const providedItem = typeof itemOrURI === "string" ? undefined : itemOrURI;
    let uri, item, reuseRequest, incoming, pathOpener, sideEffectOpener;
    const releaseIncoming = () => {
      if (!incoming) return;
      const { promise, resolve } = incoming;
      incoming = null;
      const pending = this.incoming.get(uri);
      if (pending?.get(sideEffectOpener) === promise) {
        pending.delete(sideEffectOpener);
        if (pending.size === 0) this.incoming.delete(uri);
      }
      resolve();
    };
    let openFailure;
    let failed = false;
    let opened = false;
    let discardedItem, itemDisposalFailure;
    const waitForOpen = async (operation, { createsItem = false } = {}) => {
      try {
        // An external action already started by a provider owns its slot
        // until it finishes. All other waits can be interrupted.
        if (createsItem && sideEffectOpener) return await operation;
        const result = await waitWithSignal(operation, requestSignal, () => OPEN_INTERRUPTED);
        if (result !== OPEN_INTERRUPTED) return result;

        if (createsItem) {
          const discard = this.#discardRetiredOpenResult.bind(this, uri, layoutGeneration);
          void Promise.resolve(operation).then(discard, () => {});
        }
        if (openRequest.synchronousFailure) throw openRequest.synchronousFailure.error;
      } catch (error) {
        const synchronousFailure = openRequest.synchronousFailure;
        if (
          !this.#itemOpenRequests.isCurrent(openRequest) &&
          !(synchronousFailure && synchronousFailure.error === error)
        ) {
          return;
        }
        throw error;
      }
    };
    const discardUnpresentedItem = () => {
      if (
        item &&
        item !== providedItem &&
        item !== discardedItem &&
        !item.isDestroyed?.() &&
        !this.paneForItem(item)
      ) {
        discardedItem = item;
        try {
          item.destroy?.();
        } catch (error) {
          itemDisposalFailure = error;
          throw error;
        }
      }
    };
    const performOpen = async () => {
      if (!this.#itemOpenRequests.isCurrent(openRequest)) return;
      const openingPanes = new Map(
        Object.values(this.paneContainers).map((container) => [
          container,
          container.getActivePane(),
        ]),
      );
      const openingPaneFor = (container) =>
        openingPanes.get(container) ?? container.getActivePane();
      if (typeof itemOrURI === "string") {
        ({ uri, options } = normalizePathOpening(this.project.resolvePath(itemOrURI), options));
        if (typeof uri === "string" && path.isAbsolute(uri)) {
          let moves = this.fileDocuments.getPendingFileMoves(uri);
          while (moves.length > 0) {
            await waitForOpen(Promise.allSettled(moves.map(({ settled }) => settled)));
            if (!this.#itemOpenRequests.isCurrent(openRequest)) return;
            // A new file at the requested spelling still belongs to that path.
            // Follow confirmed moves only when that spelling has disappeared.
            const kind = await waitForOpen(this.#textFileProbe.kind(uri, requestSignal));
            if (!this.#itemOpenRequests.isCurrent(openRequest)) return;
            if (!kind) {
              for (const move of moves) uri = move.remapPath(uri);
            }
            moves = this.fileDocuments.getPendingFileMoves(uri);
          }
          openRequest.filePath = uri;
          if (options.pathKind == null) {
            const kind = await waitForOpen(this.#textFileProbe.kind(uri, requestSignal));
            if (!this.#itemOpenRequests.isCurrent(openRequest)) return;
            options = { ...options, pathKind: kind ?? "file" };
          }
        }
      } else if (itemOrURI) {
        item = itemOrURI;
        if (typeof item.getURI === "function") uri = item.getURI();
      }
      const preservePending = options.preservePending === true && !options.pending;
      const preservePendingInBackground =
        preservePending && options.activateItem === false && options.activatePane === false;
      openRequest.uri = uri;
      if (!item && uri) pathOpener = this.resolvePathOpener(uri, options);
      openRequest.pathOpener = pathOpener;
      if (pathOpener?.presentsItem) {
        // The provider opens a different resource, e.g. an image in a folder.
        // Let that open own tab reuse, presentation and the did-open event.
        const pane = options.pane ?? openingPaneFor(this.getCenter());
        this.#itemOpenRequests.bindPane(openRequest, pane);
        if (!this.#itemOpenRequests.isCurrent(openRequest)) return;
        const opening = { ...options, pane, signal: requestSignal };
        item = await waitForOpen(this.createItemForURI(uri, opening, null, openRequest), {
          createsItem: true,
        });
        if (!item || !this.#itemOpenRequests.isCurrent(openRequest)) return;
        const destination = this.paneForItem(item);
        if (!destination) {
          discardUnpresentedItem();
          return;
        }
        opened = isInOpeningWindow(destination);
        return;
      }
      if (pathOpener?.sideEffect === true) sideEffectOpener = pathOpener;
      // Classification and disk reads may finish out of order. An explicit
      // file open still needs its tab, but must not take back the selection
      // or close the newer preview. Preview requests themselves are disposable.
      openRequest.keepWhenLate = Boolean(
        openRequest.filePath &&
        !sideEffectOpener &&
        !options.pending &&
        !options.split &&
        !options.activation &&
        !options.transferred,
      );
      const splitRelativeToPane = options.pane && DOCK_SPLIT_METHODS.has(options.split);
      const reuseSibling = splitRelativeToPane && options.reuseSplitSibling;
      const scopedDestination = openingWindow || reuseSibling;
      const findPathDestination =
        !sideEffectOpener && (scopedDestination || (pathOpener && !options.split))
          ? () =>
              this.#findPathOpenerDestination(uri, pathOpener, options, openingPaneFor, {
                openingWindow,
                reuseSibling,
                providedItem,
              })
          : null;

      // Prepare a possible destination without cancelling work there: an opener
      // can still choose a different default location. The request is registered
      // only when an opener accepts reuse or the new item's destination is known.
      let preferredLocation = options.location;
      let preparedPathItem = false;
      let waitedForDestination = false;
      if ((!options.split || reuseSibling) && !sideEffectOpener) {
        let searchPane, existingItem;
        const destination = findPathDestination?.();
        if (destination) {
          ({ pane: searchPane, item: existingItem } = destination);
          preparedPathItem = existingItem != null;
        } else {
          searchPane =
            options.pane ||
            (options.searchAllPanes
              ? item
                ? this.paneForItem(item)
                : this.paneForURI(uri)
              : openingPaneFor(this.paneContainerForURI(uri) || this.getActivePaneContainer()));
          existingItem = item
            ? searchPane?.hasItem(item)
            : uri && this.itemForPathOpener(searchPane, uri, pathOpener, options);
        }
        if (
          !existingItem &&
          !item &&
          !options.pane &&
          !preferredLocation &&
          uri &&
          this.enablePersistence
        ) {
          preferredLocation = await waitForOpen(this.itemLocationStore.load(uri));
          waitedForDestination = true;
          if (!this.#itemOpenRequests.isCurrent(openRequest)) return;
        }
        const destinationPane =
          existingItem || scopedDestination
            ? searchPane
            : options.pane ||
              openingPaneFor(this.paneContainers[preferredLocation] || this.getCenter());
        if (!destination?.pendingSplit) {
          reuseRequest = openRequest;
          this.#itemOpenRequests.prepare(
            reuseRequest,
            destinationPane,
            options.pending &&
              options.activateItem !== false &&
              this.config.get("core.allowPendingPaneItems"),
          );
          const incomingReuse = this.#itemOpenRequests.getForPane(destinationPane);
          if (existingItem || incomingReuse?.uri === uri) {
            if (preservePendingInBackground)
              this.#itemOpenRequests.bindPane(reuseRequest, destinationPane);
            else this.#itemOpenRequests.activate(reuseRequest);
          }
          if (!this.#itemOpenRequests.isCurrent(openRequest)) return;
        }
      }
      if (uri) {
        // Item openings share a URI slot to preserve pane presentation order.
        // An external action can wait independently of that slot.
        let pending = this.incoming.get(uri);
        while (pending?.has(sideEffectOpener)) {
          await waitForOpen(pending.get(sideEffectOpener));
          waitedForDestination = true;
          if (!this.#itemOpenRequests.isCurrent(openRequest)) return;
          pending = this.incoming.get(uri);
        }
        if (!pending) {
          pending = new Map();
          this.incoming.set(uri, pending);
        }
        incoming = Promise.withResolvers();
        pending.set(sideEffectOpener, incoming.promise);
        // A retired item can still settle and be disposed later. It must not
        // hold up the next opening. An external action may already have run.
        if (!sideEffectOpener)
          requestSignal.addEventListener("abort", releaseIncoming, { once: true });
      }

      if (!this.#itemOpenRequests.isCurrent(openRequest)) return;
      if (!lumine.config.get("core.allowPendingPaneItems")) {
        options.pending = false;
      }

      // Avoid adding URLs as recent documents to work-around this Spotlight crash:
      // https://github.com/atom/atom/issues/10071
      if (uri && (!protocolForURI(uri) || process.platform === "win32")) {
        this.applicationDelegate.addRecentDocument(uri);
      }

      let pane, itemExistsInWorkspace, pendingSplit;

      if (findPathDestination) {
        // Keep reuse asynchronous, with the final lookup after the yield so a
        // move or URI change in the meantime is reflected in the destination.
        if (preparedPathItem && !waitedForDestination) {
          await Promise.resolve();
          if (!this.#itemOpenRequests.isCurrent(openRequest)) return;
          waitedForDestination = true;
        }
        // Activation can also run abort handlers synchronously, so even without
        // an intervening wait the prepared destination can be stale.
        ({ pane, item, pendingSplit } = findPathDestination());
        if (item && !waitedForDestination) {
          await Promise.resolve();
          if (!this.#itemOpenRequests.isCurrent(openRequest)) return;
          ({ pane, item, pendingSplit } = findPathDestination());
        }
        itemExistsInWorkspace = item != null;
        item ??= providedItem;
      } else if (item || uri) {
        const existingFilePane =
          pathOpener && options.searchAllPanes && !options.split
            ? this.paneForPathOpener(uri, pathOpener, options)
            : null;
        if (existingFilePane) {
          pane = existingFilePane;
        } else if (options.pane) {
          pane = options.pane;
        } else if (options.searchAllPanes) {
          pane = item ? this.paneForItem(item) : this.paneForPathOpener(uri, pathOpener, options);
        } else {
          // If an item with the given URI is already in the workspace, assume
          // that item's pane container is the preferred location for that URI.
          let container;
          if (uri) container = this.paneContainerForPathOpener(uri, pathOpener, options);
          if (!container) container = this.getActivePaneContainer();

          // The `split` option affects where we search for the item.
          pane = openingPaneFor(container);
          switch (options.split) {
            case "left":
              pane = pane.findLeftmostSibling();
              break;
            case "right":
              pane = pane.findRightmostSibling();
              break;
            case "up":
              pane = pane.findTopmostSibling();
              break;
            case "down":
              pane = pane.findBottommostSibling();
              break;
          }
        }

        // An explicit pane and split describe a new destination. Do not find
        // the URI in the anchor pane: doing so would turn a drop at the pane's
        // edge into a no-op instead of opening a distinct editor in the split.
        if (pane && !splitRelativeToPane) {
          if (item) {
            itemExistsInWorkspace = pane.hasItem(item);
          } else {
            item = this.itemForPathOpener(pane, uri, pathOpener, options);
            itemExistsInWorkspace = item != null;
          }
        }
      }

      // If we already have an item at this stage, we won't need to do an async
      // lookup of the URI, so we yield the event loop to ensure this method
      // is consistently asynchronous.
      if (item && !findPathDestination) await Promise.resolve();
      if (!this.#itemOpenRequests.isCurrent(openRequest)) return;
      if (!isInOpeningWindow(pane)) {
        abortOpening();
        return;
      }

      if (!itemExistsInWorkspace) {
        const itemWasProvided = item != null;
        if (!this.#itemOpenRequests.isCurrent(openRequest)) return;
        if (!item && (!options.split || (reuseSibling && !pendingSplit))) {
          if (reuseRequest && options.pending && options.activateItem !== false) {
            const destinationPane = reuseRequest.pane;
            const candidate = destinationPane.getPendingItem();
            const location = destinationPane.getContainer().getLocation();
            const defaultLocation = defaultLocationForItem(candidate);
            if (
              candidate &&
              (!scopedDestination || pane === destinationPane) &&
              (!preferredLocation || preferredLocation === location) &&
              (options.pane || preferredLocation || defaultLocation === location) &&
              allowedLocationsForItem(candidate).includes(location) &&
              !candidate.isModified?.() &&
              (typeof candidate.getFileState !== "function" ||
                candidate.getFileState() === "unmodified")
            ) {
              reuseRequest.item = candidate;
              reuseRequest.oldURI = this.getItemURI(candidate);
            }
          }
        }
        item =
          item ||
          (await waitForOpen(this.createItemForURI(uri, options, reuseRequest, openRequest), {
            createsItem: true,
          }));
        if (!this.#itemOpenRequests.isCurrent(openRequest)) {
          if (item && item !== providedItem && requestSignal.aborted && !sideEffectOpener) {
            void this.#discardRetiredOpenResult(uri, layoutGeneration, item);
            item = undefined;
          } else discardUnpresentedItem();
          return;
        }
        if (!item) return;

        const singleton = this.#paneItemRegistry.getItemForSingletonKey(item.getSingletonKey?.());
        if (singleton && singleton !== item) {
          if (!itemWasProvided) discardUnpresentedItem();
          item = singleton;
        }

        // An opener may return an item that is already in the workspace, e.g.
        // a package reusing a singleton view for its URI. Adding such an item
        // to a second pane is illegal, so activate it where it already lives.
        const existingPane = this.paneForItem(item);
        if (existingPane) {
          pane = existingPane;
          pendingSplit = undefined;
        } else if (options.pane && !(findPathDestination && scopedDestination)) {
          pane = options.pane;
          if (splitRelativeToPane) {
            pendingSplit = { pane, direction: options.split };
          }
        } else if (!options.pane) {
          let location = preferredLocation;
          const defaultLocation = defaultLocationForItem(item);
          if (!location) location = defaultLocation;

          const allowedLocations = allowedLocationsForItem(item);
          location = allowedLocations.includes(location) ? location : allowedLocations[0];

          const container = this.paneContainers[location] || this.getCenter();
          pane = openingPaneFor(container);
          if (!pane || pane.isDestroyed() || !this.#ownsPane(pane)) {
            abortOpening();
            discardUnpresentedItem();
            return;
          }
          switch (options.split) {
            case "left":
              {
                const sibling = pane.findLeftmostSibling();
                if (sibling === pane) pendingSplit = { pane, direction: "left" };
                else pane = sibling;
              }
              break;
            case "right":
              {
                const sibling = pane.findRightmostSibling();
                if (sibling === pane) pendingSplit = { pane, direction: "right" };
                else pane = sibling;
              }
              break;
            case "up":
              {
                const sibling = pane.findTopmostSibling();
                if (sibling === pane) pendingSplit = { pane, direction: "up" };
                else pane = sibling;
              }
              break;
            case "down":
              {
                const sibling = pane.findBottommostSibling();
                if (sibling === pane) pendingSplit = { pane, direction: "down" };
                else pane = sibling;
              }
              break;
          }
        }

        // Asked once the item exists, since only then is it known to be an
        // editor rather than a view a package opened. An item already living in
        // the workspace is being activated rather than added, and is never
        // refused.
        if (!existingPane && this.textEditorLimitReached(item, pane, options)) {
          this.reportTextEditorLimit(itemOrURI, options);
          // Built a moment ago and never shown; leaving it would strand its
          // buffer in the project.
          if (!itemWasProvided) discardUnpresentedItem();
          return;
        }
      }

      const isDestinationCurrent = () => {
        if (
          !isInOpeningWindow(pane) ||
          (openingWindow && this.#paneItemRegistry.hasItem(item) && !pane.hasItem(item))
        )
          abortOpening();
        return this.#itemOpenRequests.isCurrent(openRequest);
      };
      const allowPresentation = () =>
        !options.activation || this.#itemOpenRequests.allowPresentation(openRequest);
      if (!isDestinationCurrent()) {
        discardUnpresentedItem();
        return;
      }

      if (preservePendingInBackground || (options.split && (!reuseSibling || pendingSplit)))
        this.#itemOpenRequests.bindPane(openRequest, pane);
      else this.#itemOpenRequests.activate(openRequest, pane);
      if (!isDestinationCurrent()) {
        discardUnpresentedItem();
        return;
      }
      if (reuseRequest?.reused) this.recordReusedPendingItemURI(reuseRequest);
      // Presentation can clear or replace pending state. Stop observing before
      // our own successful open changes it, so only external changes cancel us.
      this.#itemOpenRequests.stopTracking(openRequest);
      if (!isDestinationCurrent()) {
        discardUnpresentedItem();
        return;
      }

      // A split is a presentation detail, so materialize it only after the
      // opener has produced an item and every refusal path has passed. Passing
      // the item into Pane's constructor means the pane enters the DOM already
      // populated; the empty-pane logo can never occupy an intermediate frame.
      if (pendingSplit) {
        if (!allowPresentation()) return;
        const method = `split${pendingSplit.direction[0].toUpperCase()}${pendingSplit.direction.slice(1)}`;
        pane = pendingSplit.pane[method]({
          items: [item],
          activate: options.activatePane !== false,
        });
        if (!isDestinationCurrent()) {
          discardUnpresentedItem();
          return;
        }
        this.#itemOpenRequests.bindPane(openRequest, pane);
        if (!isDestinationCurrent()) {
          discardUnpresentedItem();
          return;
        }
        if (options.pending) pane.setPendingItem(item);
      }

      const keepSelection = this.#itemOpenRequests.shouldOpenInBackground(openRequest, pane);
      if (keepSelection && pane.hasItem(item)) {
        opened = true;
        return;
      }
      if (!options.pending && !preservePending && pane.getPendingItem() === item) {
        if (!allowPresentation()) return;
        pane.clearPendingItem();
      }
      if (!isDestinationCurrent()) return;

      transferDestination?.willPresent(item);
      this.itemOpened(item);
      if (!isDestinationCurrent()) return;
      if (!allowPresentation()) return;

      const activateWithItem =
        options.activation && options.activateItem !== false && options.activatePane !== false;
      const paneOptions = {
        pending: options.pending,
        transferred: options.transferred,
        ...((preservePending || keepSelection) && { preservePending: true }),
        ...(activateWithItem && { activatePane: true }),
      };
      openRequest.presented = true;
      if (keepSelection || options.activateItem === false) pane.addItem(item, paneOptions);
      else pane.activateItem(item, paneOptions);
      if (!isDestinationCurrent()) return;

      if (!keepSelection && options.activatePane !== false && !activateWithItem) {
        pane.activate();
      }
      if (!isDestinationCurrent()) return;

      const hasInitialLine =
        typeof options.initialLine === "number" &&
        !Number.isNaN(options.initialLine) &&
        options.initialLine >= 0;
      const hasInitialColumn =
        typeof options.initialColumn === "number" &&
        !Number.isNaN(options.initialColumn) &&
        options.initialColumn >= 0;
      const initialLine = hasInitialLine ? options.initialLine : 0;
      const initialColumn = hasInitialColumn ? options.initialColumn : 0;

      if (hasInitialLine || hasInitialColumn) {
        if (typeof item.setCursorBufferPosition === "function") {
          item.setCursorBufferPosition([initialLine, initialColumn], { autoscroll: false });
        }
        if (!isDestinationCurrent()) return;
        if (typeof item.unfoldBufferRow === "function") {
          item.unfoldBufferRow(initialLine);
        }
        if (!isDestinationCurrent()) return;
        if (typeof item.scrollToBufferPosition === "function") {
          item.scrollToBufferPosition([initialLine, initialColumn], {
            mode: "zone",
          });
        }
        if (!isDestinationCurrent()) return;
      }

      const index = pane.getActiveItemIndex();
      this.emitter.emit("did-open", { uri, pane, item, index });
      if (!isDestinationCurrent()) return;

      // After emitting the open event, notify package-owned lazy features.
      let hookItem;
      let hookName;

      if (item instanceof TextEditor) {
        // This is a TextEditor opening, meaning a file
        hookItem = item.getTitle();
        hookName = "file-name-opened";
      } else {
        hookName = "uri-opened";
        if (typeof item.getURI === "function") {
          hookItem = item.getURI();
        } else if (typeof item.getUri === "function") {
          hookItem = item.getUri();
        } else {
          hookItem = "";
          hookName = "";
          // Some pane items do not expose an address; there is no hook to emit.
        }
      }

      if (!isDestinationCurrent()) return;
      if (hookName?.length > 1 && hookItem?.length > 1) {
        this.packageManager.hooks.trigger(`${hookItem}:${hookName}`);
      }
      opened = isDestinationCurrent();
    };
    let cleanupFailure;
    try {
      await performOpen();
    } catch (error) {
      failed = true;
      openFailure = error;
    } finally {
      signal?.removeEventListener("abort", abortOpening);
      cleanupFailure = itemDisposalFailure;
      try {
        if (failed || !this.#itemOpenRequests.isCurrent(openRequest)) {
          discardUnpresentedItem();
        }
      } catch (error) {
        cleanupFailure = error;
      }
      try {
        this.#itemOpenRequests.finish(openRequest);
      } catch (error) {
        cleanupFailure = cleanupFailure
          ? new AggregateError([cleanupFailure, error], "Unable to dispose an open request", {
              cause: cleanupFailure,
            })
          : error;
      } finally {
        requestSignal.removeEventListener("abort", releaseIncoming);
        releaseIncoming();
      }
    }
    if (cleanupFailure) {
      if (failed && openFailure !== cleanupFailure) {
        throw new AggregateError(
          [openFailure, cleanupFailure],
          "Opening an item and its cleanup failed",
          { cause: openFailure },
        );
      }
      throw cleanupFailure;
    }
    if (failed) throw openFailure;
    if (!opened || this.#itemOpenRequests.isCancelled(openRequest)) return;
    return item;
  }

  async #discardRetiredOpenResult(uri, layoutGeneration, item) {
    if (!item) return;
    try {
      // An overlapping retry can receive the same memoized model. Wait for
      // publication before reclaiming it within the same workspace generation.
      let replacement;
      while (
        this.#layoutGeneration === layoutGeneration &&
        (replacement = this.incoming.get(uri)?.get(undefined))
      ) {
        if (item.isDestroyed?.() || this.paneForItem(item)) return;
        await replacement;
      }
      if (!item.isDestroyed?.() && !this.paneForItem(item)) await item.destroy?.();
    } catch (error) {
      console.error("Unable to dispose a cancelled workspace opener's result.", error);
    }
  }

  recordReusedPendingItemURI(request) {
    if (request.historyRecorded || request.oldURI == null) return;
    request.historyRecorded = true;
    this.destroyedItemURIs.push(request.oldURI);
  }

  /**
   * @public
   * @status essential
   *
   * Search the workspace for items matching the given URI and hide them.
   * Center items are closed asynchronously and can remain open if closing is
   * prevented or cancelled. Use {@link #toggle} to await the closing result.
   *
   * @param {String|Object} itemOrURI - The item to hide or a `String` containing the URI of the item to hide.
   * @returns {Boolean} indicating whether any visible matching items were found and hiding or closing was requested.
   */
  hide(itemOrURI) {
    const { foundItems, closingItems } = this.hideItems(itemOrURI);
    for (const closing of closingItems) {
      closing.catch((error) => {
        this.notificationManager.addError("Unable to close workspace item", {
          detail: error?.message ?? String(error),
          stack: error?.stack,
        });
      });
    }
    return foundItems;
  }

  /** @private */
  hideItems(itemOrURI) {
    let foundItems = false;
    const closingItems = [];

    // If any visible item has the given URI, hide it
    for (const container of this.getPaneContainers()) {
      const isCenter = container === this.getCenter();
      if (isCenter || container.isVisible()) {
        for (const pane of container.getPanes()) {
          const activeItem = pane.getActiveItem();
          const foundItem =
            activeItem != null &&
            (activeItem === itemOrURI ||
              (typeof activeItem.getURI === "function" && activeItem.getURI() === itemOrURI));
          if (foundItem) {
            foundItems = true;
            // We can't really hide the center so we just destroy the item.
            if (isCenter) {
              closingItems.push(pane.destroyItem(activeItem));
            } else {
              container.hide();
            }
          }
        }
      }
    }

    return { foundItems, closingItems };
  }

  #resolveDockItem(item) {
    if (!item || typeof item !== "object" || typeof item.then === "function") {
      throw new TypeError("A dock item must be constructed synchronously before it is shown.");
    }
    if (this.paneForItem(item)) return item;
    const singleton = this.#paneItemRegistry.getItemForSingletonKey(item.getSingletonKey?.());
    const uri = this.getItemURI(item);
    return singleton ?? this.getPaneItemForURI(uri) ?? item;
  }

  /**
   * @public
   * @status extended
   *
   * Synchronously select an already constructed dock item and reveal its dock.
   * Show a lightweight view immediately and let it update when its data is ready.
   * An existing item with the same singleton key or URI keeps its current pane.
   *
   * @param {Object} item - The dock item to show.
   * @param {Object} [options]
   * @param {Boolean} [options.focus=false] - Focus the destination pane.
   * @param {String} [options.location] - Requested dock for a new item, overriding its remembered location in this window.
   * @param {String} [options.split] - Place a new item at the left, right, up or down edge of the dock.
   * @returns {Object|undefined} The displayed item, or undefined if it cannot be shown in a dock.
   * @category Dock Items
   */
  showDockItem(item, { focus = false, location, split } = {}) {
    if (!this.isAlive() || this.#resettingItemOpens || this.projectStateChanging) return;
    item = this.#resolveDockItem(item);
    if (item.isDestroyed?.()) return;
    let pane = this.paneForItem(item);
    const alreadyPlaced = Boolean(pane);
    let dock = this.paneContainers[pane?.getContainer()?.getLocation()];
    if (!pane) {
      const allowed = allowedLocationsForItem(item).filter(
        (candidate) => this.paneContainers[candidate] instanceof Dock,
      );
      const preferred =
        location ??
        this.#dockItemLocations.get(this.getItemURI(item)) ??
        defaultLocationForItem(item);
      dock = this.paneContainers[allowed.includes(preferred) ? preferred : allowed[0]];
      pane = dock?.getActivePane();
    }
    if (!(dock instanceof Dock) || !pane || pane.isDestroyed()) return;

    this.#showingDockItems.add(item);
    try {
      if (split && !alreadyPlaced) {
        const edge = DOCK_SPLIT_METHODS.get(split);
        if (!edge) throw new TypeError(`Invalid dock split '${split}'.`);
        const sibling = pane[edge[0]]();
        pane = sibling === pane ? pane[edge[1]]({ items: [item], activate: false }) : sibling;
      }
      if (pane.getPendingItem() === item) pane.clearPendingItem();
      pane.activateItem(item);
    } finally {
      this.#showingDockItems.delete(item);
    }
    const stillSelected = () => !pane.isDestroyed() && pane.getActiveItem() === item;
    const stillShown = () => stillSelected() && dock.isVisibilityRequested();
    if (!stillSelected()) return;
    dock.show();
    if (!stillShown()) return;
    if (focus && dock.isContentVisible()) pane.activate();
    if (!stillShown()) return;

    this.itemOpened(item);
    const uri = this.getItemURI(item);
    this.emitter.emit("did-open", { uri, pane, item, index: pane.getActiveItemIndex() });
    if (stillShown() && uri) this.packageManager.hooks.trigger(`${uri}:uri-opened`);
    if (stillShown()) return item;
  }

  /**
   * @public
   * @status extended
   *
   * Hide the dock if it is showing this item. Otherwise reveal the item while retaining focus.
   * @param {Object} item - The dock item to toggle.
   * @returns {Object|undefined} The item when revealed, or undefined when hidden or unavailable.
   * @category Dock Items
   */
  toggleDockItem(item) {
    if (!this.isAlive() || this.#resettingItemOpens || this.projectStateChanging) return;
    item = this.#resolveDockItem(item);
    const pane = this.paneForItem(item);
    const dock = this.paneContainers[pane?.getContainer()?.getLocation()];
    if (dock instanceof Dock && dock.isVisibilityRequested() && pane.getActiveItem() === item) {
      dock.hide();
      return;
    }
    return this.showDockItem(item);
  }

  /**
   * @public
   * @status essential
   *
   * Search the workspace for items matching the given URI. If any are found, hide them.
   * Otherwise, open the URL.
   *
   * @param {String|Object} [itemOrURI] - The item to toggle or a `String` containing the URI of the item to toggle.
   * @returns {Promise} that resolves when the item is shown or hidden, or to `false` if closing a center item is prevented or cancelled. Rejects if closing fails.
   */
  toggle(itemOrURI) {
    const { foundItems, closingItems } = this.hideItems(itemOrURI);
    if (foundItems) {
      return Promise.all(closingItems).then((results) =>
        results.includes(false) ? false : undefined,
      );
    } else {
      return this.open(itemOrURI, { searchAllPanes: true });
    }
  }

  // Open Lumine's own license in the active pane.
  openLicense() {
    return this.openLegalFile("LICENSE");
  }

  openThirdPartyNotices() {
    return this.openLegalFile("THIRD_PARTY_NOTICES");
  }

  openLegalFile(name) {
    const source = path.join(resourceRoot, name);
    const resource = path.join(process.resourcesPath, name);
    return this.open(fs.existsSync(source) ? source : resource);
  }

  // Synchronously open the given URI in the active pane. **Only use this method
  // in specs. Calling this in production code will block the UI thread and
  // everyone will be mad at you.**
  //
  // * `uri` A `String` containing a URI.
  // * `options` An optional options `Object`
  //   * `initialLine` A `Number` indicating which row to move the cursor to
  //     initially. Defaults to `0`.
  //   * `initialColumn` A `Number` indicating which column to move the cursor to
  //     initially. Defaults to `0`.
  //   * `activatePane` A `Boolean` indicating whether to call {@link Pane#activate} on
  //     the containing pane. Defaults to `true`.
  //   * `activateItem` A `Boolean` indicating whether to call {@link Pane#activateItem}
  //     on containing pane. Defaults to `true`.
  openSync(uri_ = "", options = {}) {
    const { initialLine, initialColumn } = options;
    const activatePane = options.activatePane != null ? options.activatePane : true;
    const activateItem = options.activateItem != null ? options.activateItem : true;

    const normalized = normalizePathOpening(this.project.resolvePath(uri_), options);
    const uri = normalized.uri;
    options = normalized.options;
    const pathOpener = this.resolvePathOpener(uri, options);
    let item = this.itemForPathOpener(this.getActivePane(), uri, pathOpener, options);
    if (uri && item == null) {
      const openers = pathOpener
        ? this.#openerRegistry.callbacksFor(pathOpener)
        : this.getOpeners();
      for (const opener of openers) {
        item = opener(uri, options);
        if (item) break;
      }
    }
    if (!this.#openerRegistry.canOpenAsText(pathOpener) && item == null) return;
    if (item == null) {
      item = this.project.openSync(uri, { initialLine, initialColumn });
    }

    if (activateItem) {
      this.getActivePane().activateItem(item);
    }
    this.itemOpened(item);
    if (activatePane) {
      this.getActivePane().activate();
    }
    return item;
  }

  openURIInPane(uri, pane) {
    return this.open(uri, { pane });
  }

  // Whether adding `item` would take the workspace past `core.maxTextEditors`.
  //
  // Only editors are counted, and only editors are refused. They are what the
  // limit exists for — each carries a buffer, a language mode and a repository
  // subscription, and they are what arrives in floods — while the views a
  // package opens are singular and cheap. Refusing those would be its own bug:
  // it can block reaching the very setting that raises the limit.
  //
  // Never refuses in spec mode. Suites open far more files than any sane limit
  // and construct their workspaces deliberately; the limit's own specs drive
  // this method directly.
  textEditorLimitReached(item, pane, options = {}) {
    const limit = this.config.get("core.maxTextEditors");
    if (!limit || options.bypassTextEditorLimit) return false;
    if (!(item instanceof TextEditor)) return false;
    if (globalThis.lumine?.window?.isSpecMode?.()) return false;
    // A preview replaces the pending item rather than adding another.
    if (options.pending && pane?.getPendingItem()) return false;
    return this.getTextEditors().length >= limit;
  }

  // Says an open was refused, and offers to perform it anyway. One notification
  // stands at a time: a refused burst should say so once rather than stack.
  reportTextEditorLimit(itemOrURI, options) {
    const limit = this.config.get("core.maxTextEditors");
    if (this.textEditorLimitNotification) this.textEditorLimitNotification.dismiss();
    this.textEditorLimitNotification = this.notificationManager.addWarning(
      "Too many editors are open",
      {
        description:
          `Nothing was opened: ${limit} editors are already open, the limit set by ` +
          `\`core.maxTextEditors\`. Close one, raise that setting, or set it to 0 for no limit.`,
        dismissable: true,
        buttons: [
          {
            text: "Open anyway",
            onDidClick: () => {
              this.textEditorLimitNotification?.dismiss();
              return this.open(itemOrURI, { ...options, bypassTextEditorLimit: true });
            },
          },
        ],
      },
    );
    return this.textEditorLimitNotification;
  }

  /**
   * @public
   * @status public
   *
   * Creates a new item that corresponds to the provided URI.
   *
   * If no URI is given, or no registered opener can open the URI, a new empty
   * {@link TextEditor} will be created.
   *
   * @param {String} [uri] - A `String` containing a URI.
   * @returns {Promise<Object|undefined>} that resolves to the {@link TextEditor} (or other item) for the given URI.
   * @param {Object} [options] - Options supplied to URI openers.
   * @param {Object} [reuseRequest] - A pending-item reuse request owned by the workspace open lifecycle.
   * @param {Object} [openRequest=reuseRequest] - The current workspace open request used to reject obsolete results.
   */
  async createItemForURI(uri, options, reuseRequest, openRequest = reuseRequest) {
    ({ uri, options } = normalizePathOpening(uri, options));
    const pathOpener =
      openRequest && Object.hasOwn(openRequest, "pathOpener")
        ? openRequest.pathOpener
        : this.resolvePathOpener(uri, options);
    if (uri != null) {
      const openers = pathOpener
        ? this.#openerRegistry.callbacksFor(pathOpener)
        : this.getOpeners();
      // A package opener may synchronously construct editors or select a
      // grammar. The plain text path can overlap its own read with discovery
      // because Project gates its publication instead.
      if (openers.length > 0) {
        const startup = this.packageManager.getPendingInitialActivation();
        if (startup) await startup;
      }
      for (const opener of openers) {
        if (openRequest && !this.#itemOpenRequests.isCurrent(openRequest)) return;
        if (reuseRequest?.controller.signal.aborted) return;
        const reuse = this.#openerRegistry.openerReuseCapabilities.get(opener);
        const candidate = reuseRequest?.item;
        if (
          candidate &&
          reuseRequest.pane.getPendingItem() === candidate &&
          !candidate.isDestroyed?.() &&
          reuse?.canReusePendingItem?.(candidate, uri, options)
        ) {
          this.#itemOpenRequests.activate(reuseRequest);
          if (reuseRequest.controller.signal.aborted) return;
          let result;
          try {
            result = await reuse.reusePendingItem(candidate, uri, options, {
              signal: reuseRequest.controller.signal,
            });
          } catch (error) {
            // A view can also cancel its own operation when explicit
            // navigation or reload supersedes the workspace's preview.
            if (reuseRequest.controller.signal.aborted || error?.name === "AbortError") return;
            throw error;
          }
          if (reuseRequest.controller.signal.aborted) return;
          if (result !== false) {
            reuseRequest.reused = true;
            this.didChangePaneItemURI(candidate, reuseRequest.pane);
            return candidate;
          }
        }
        let item;
        try {
          item = opener(uri, options);
        } catch (error) {
          if (openRequest) openRequest.synchronousFailure = { error };
          throw error;
        }
        if (item != null) return item;
      }
    }

    // An explicit or default file handler owns this attempt. A refusal or
    // cancellation must not silently open the same file through another type.
    if (!this.#openerRegistry.canOpenAsText(pathOpener)) return;
    if (uri != null && options.fallbackToTextEditor === false && options.opener !== "text-editor")
      return;

    // The fallback is a center text editor, so its destination no longer
    // depends on an opener's default location.
    if (openRequest && !this.#itemOpenRequests.isCurrent(openRequest)) return;
    this.#itemOpenRequests.activate(
      reuseRequest,
      options?.pane || this.getCenter().getActivePane(),
    );
    if (reuseRequest?.controller.signal.aborted) return;
    try {
      const item = await this.openTextFile(uri, options, openRequest);
      return item;
    } catch (error) {
      const synchronousFailure = openRequest?.synchronousFailure;
      if (
        openRequest &&
        !this.#itemOpenRequests.isCurrent(openRequest) &&
        !(synchronousFailure && synchronousFailure.error === error)
      )
        return;
      switch (error.code) {
        case "CANCELLED":
          return Promise.resolve();
        case "EACCES":
          this.notificationManager.addWarning("Unable to open file", {
            detail: `Path: ${error.path ?? uri}\n${error.message}`,
          });
          return Promise.resolve();
        case "EPERM":
        case "EBUSY":
        case "ENXIO":
        case "EIO":
        case "ENOTCONN":
        case "UNKNOWN":
        case "ECONNRESET":
        case "EINVAL":
        case "EMFILE":
        case "ENOTDIR":
        case "EAGAIN":
          this.notificationManager.addWarning("Unable to open file", {
            detail: `Path: ${error.path ?? uri}\n${error.message}`,
          });
          return Promise.resolve();
        default:
          throw error;
      }
    }
  }

  async openTextFile(uri, options = {}, openRequest) {
    const generation = this.#layoutGeneration;
    const isCurrent = () =>
      this.isAlive() &&
      !options.signal?.aborted &&
      this.#layoutGeneration === generation &&
      (!openRequest || this.#itemOpenRequests.isCurrent(openRequest));
    if (!isCurrent()) return;
    const filePath = normalizePathOpening(this.project.resolvePath(uri)).uri;

    // A tree preview changes the visible item while leaving keyboard focus
    // in the tree. Only activateItem:false denotes a background read.
    if (openRequest?.filePath && !options.split && options.activateItem !== false)
      this.#itemOpenRequests.observeFileLoad(openRequest);
    const signal = openRequest?.controller.signal ?? options.signal;
    const fileSize =
      filePath == null ? -1 : await this.#textFileProbe.size(filePath, isCurrent, signal);
    if (!isCurrent()) return;

    if (fileSize >= this.config.get("core.warnOnLargeFileLimit") * 1048576) {
      // 40MB by default
      const response = await this.applicationDelegate.confirm({
        message: "Open this large file?",
        detail: `This file is ${(fileSize / 1048576).toFixed(1)} MB. Loading it may take time and use substantial memory.`,
        buttons: ["Proceed", "Cancel"],
      });
      if (!isCurrent()) return;
      if (response === 1) {
        const error = new Error();
        error.code = "CANCELLED";
        throw error;
      }
    }

    const opening = this.project.openBufferForEditor(filePath, signal, fileSize);
    let buffer, editor;
    try {
      buffer = await opening.result;
      if (!isCurrent() || buffer.isDestroyed()) return;
      let initialMetrics;
      if (
        options.activateItem !== false &&
        buffer.getTextSnapshot?.().maxLineSpan >= LARGE_DOCUMENT_UNITS
      ) {
        const previous = options.pane?.getActiveItem() ?? this.getActiveTextEditor();
        const row =
          Number.isSafeInteger(options.initialLine) && options.initialLine > 0
            ? Math.min(options.initialLine, buffer.getLastRow())
            : 0;
        // Another view could close while we yield. Keep the synchronous handoff
        // for retained buffers without adding a reference that counts as a view.
        if (buffer.isRetained()) {
          initialMetrics =
            this.getTextEditorsForBuffer(buffer)[0]?.displayLayer.shareUnwrappedMetrics();
        } else if (
          previous instanceof TextEditor &&
          previous.getDefaultCharWidth() > 0 &&
          buffer.lineLengthForRow(row) >= LARGE_DOCUMENT_UNITS
        ) {
          // Keep the previous item visible. The buffer may be shared by other
          // openings, so cancellation only stops this request's preparation.
          initialMetrics = await previous.displayLayer.prepareUnwrappedMetrics(
            buffer,
            row,
            isCurrent,
          );
          if (!isCurrent() || buffer.isDestroyed()) return;
        }
      }
      try {
        const params = Object.assign({ buffer, autoHeight: false }, options);
        if (initialMetrics) params.initialUnwrappedMetrics = initialMetrics;
        editor = this.textEditorFactory.build(params);
      } catch (error) {
        if (openRequest) openRequest.synchronousFailure = { error };
        throw error;
      }
    } finally {
      opening.release();
    }

    try {
      const preparation =
        options.activateItem === false
          ? null
          : buffer
              .getLanguageMode()
              .prepareInitialHighlighting?.(
                options.initialLine ?? editor.getCursorBufferPosition().row,
              );
      if (preparation) await waitWithSignal(preparation, signal, () => undefined);
    } catch (error) {
      editor.destroy();
      throw error;
    }
    if (!isCurrent()) {
      editor.destroy();
      return;
    }
    return editor;
  }

  handleGrammarUsed(grammar, { root = true } = {}) {
    if (grammar == null) {
      return;
    }

    if (grammar === NullGrammar) return;

    this.packageManager.hooks.trigger("core:grammar-used");

    if (root && typeof grammar.scopeName === "string" && grammar.scopeName.length > 0) {
      this.packageManager.hooks.trigger(`${grammar.scopeName}:root-scope-used`);
    }
    if (typeof grammar.packageName === "string" && grammar.packageName.length > 0) {
      this.packageManager.hooks.trigger(`${grammar.packageName}:grammar-used`);
    }
  }

  /**
   * @public
   * @status public
   *
   * Determine whether a value is a TextEditor instance.
   *
   * @param {*} object - An `Object` you want to perform the check against.
   * @returns {Boolean} that is `true` if `object` is a `TextEditor`.
   * @category Text Editors
   */
  isTextEditor(object) {
    return object instanceof TextEditor;
  }

  /**
   * @public
   * @status extended
   *
   * Create a new text editor.
   *
   * @returns {TextEditor}
   * @param {Object} [params] - TextEditor construction and sizing options.
   * @category Text Editors
   */
  buildTextEditor(params) {
    const editor = this.textEditorFactory.build(params);
    const subscription = this.textEditorFactory.maintainConfig(editor);
    editor.onDidDestroy(() => subscription.dispose());
    return editor;
  }

  /**
   * @public
   * @status essential
   *
   * Create a detached fuzzy-searchable {@link SelectList} model.
   *
   * Like {@link #buildTextEditor}, this returns the complete model rather than
   * a UI facade. It creates its mini TextEditor model immediately, but lazily
   * creates its private renderer and detached element on the first
   * `getElement()` call. The query editor is registered with the window only
   * while that element is connected to the DOM.
   *
   * The model owns data and behavior: items, sections, selection, query,
   * source, actions, recents, pagination and confirmation. It has no panel or
   * modal lifecycle. Pass it to {@link #addSelectList}, or let that method build
   * an owned model, when it should appear as a modal.
   *
   * The list shows one message at a time above the rows, from three props in
   * precedence order — `loadingMessage` (rendered with a spinner, and with
   * `loadingBadge` beside it), then `status`, then `infoMessage`. A `status` is
   * `{type, message, duration, sticky}`: `type` is `'info'`, `'warning'` or
   * `'error'`, `duration` clears it after that many milliseconds, and it is
   * cleared on the next query change unless `sticky`. It covers the resting
   * `infoMessage` rather than replacing it, so clearing it needs nothing put
   * back. `emptyMessage` stands in for the rows when there are none, and stands
   * down while a loading or status message is showing.
   *
   * Data may be supplied as `items`, explicit `sections`, or an asynchronous
   * `source`. `getItemId` defines stable identity, `search` defines matching and
   * query parsing, and `renderItem(item, context)` returns an `HTMLElement`, a
   * managed row view, or a standard row descriptor. `commands` and `actions`
   * declare the operations available through Enter, Shift-F10 and right click.
   *
   * @param {Object} [options] - The initial SelectList options.
   * @returns {SelectList}
   * @category Dialogs
   */
  buildSelectList(options) {
    return this.modalDialogFactory.buildSelectList(options);
  }

  /**
   * @public
   * @status essential
   *
   * Create a lazy {@link SelectListHost}. Passing model options creates a model
   * owned by the host; passing a model from {@link #buildSelectList} borrows it.
   * Destroying an owned host destroys its model, while a borrowed model remains
   * available and may be hosted again. A model can have only one live host.
   *
   * Construction creates neither a Panel nor DOM. `host.show()` creates and
   * opens the modal; `host.getPanel()` explicitly materializes it. The default
   * panel item is the model. A custom `item` must expose a view containing the
   * model element.
   *
   * Every fresh show clears the query unless one is supplied and reapplies the
   * list's `selection.initial`, defaulting to the first result unless empty
   * selection is enabled. Returning from a modal-flow step is a resume and
   * preserves both query and selection.
   *
   * @param {SelectList|Object} [modelOrOptions] - A detached model or its construction options.
   * @param {Object} [hostOptions] - Options belonging to the modal host only.
   * @param {EditorWindow} [hostOptions.window] - The presentation to host in, captured when the host is created; defaults to the focused or main window.
   * @param {*} [hostOptions.item] - Panel item; defaults to the model.
   * @param {String} [hostOptions.crumb] - Declared modal-flow label.
   * @param {Boolean} [hostOptions.visible=false] - Show when the host is first materialized.
   * @param {Boolean} [hostOptions.restoreFocus=true] - Restore focus after hiding.
   * @param {Number} [hostOptions.priority=100] - Panel ordering priority.
   * @param {String} [hostOptions.className] - Class names for the panel element.
   * @returns {SelectListHost}
   * @category Dialogs
   */
  addSelectList(modelOrOptions, hostOptions) {
    return this.modalDialogFactory.addSelectList(modelOrOptions, hostOptions);
  }

  /**
   * @public
   * @status essential
   *
   * Create a detached {@link InputDialog} for one query or an ordered form.
   *
   * This is the base of {@link #buildSelectList} without list semantics, for
   * prompts and save dialogs where the typed text is the answer. Extra DOM goes
   * above the editor through `headerElement` and below it through
   * `contentElement`. Its renderer and detached element are created lazily by
   * `getElement()`; it has no panel or modal lifecycle.
   *
   * Declare `fields` for a form. Each field has a unique string `id`, optional
   * `placeholderText`, `infoMessage` and a synchronous `validate(value, values)`
   * returning an error message or nothing. Text fields accept `maxLength`
   * in UTF-16 units. Use `type: "select"` and `items` of strings or
   * {value, label, disabled} records for a single choice. Tab and
   * Shift+Tab cycle through fields. Confirmation and actions receive a frozen
   * `values` record keyed by id. Query options and sources are exclusive to
   * single prompts. Field definitions are fixed for the lifetime of the model.
   *
   * The global message line works as in {@link #buildSelectList}, minus
   * `emptyMessage`: a validation failure is `status: {type: 'error', message}`,
   * and the dialog clears it on the next keystroke by itself.
   *
   * The model publishes query and confirmation events and supports the same
   * declared commands, actions, messages and asynchronous source contract as
   * SelectList. Confirmation is normally a primary action.
   *
   * @param {Object} [options] - The initial InputDialog options.
   * @param {Array} [options.fields] - Ordered text or choice fields. Omit for a query prompt.
   * @param {Boolean} [options.readOnly=false] - Lock all fields and prevent form submission.
   * @param {Object} [options.values] - Initial detached form values keyed by field id.
   * @returns {InputDialog}
   * @category Dialogs
   */
  buildInputDialog(options) {
    return this.modalDialogFactory.buildInputDialog(options);
  }

  /**
   * @public
   * @status essential
   *
   * Create a lazy {@link InputDialogHost}. Passing options creates an owned
   * model; passing a model from {@link #buildInputDialog} borrows it. Ownership,
   * one-host enforcement and lazy Panel/DOM materialization match
   * {@link #addSelectList}.
   *
   * Pass `fields` as described by {@link #buildInputDialog} for a form.
   * Open with `host.show({ values })` to prefill the fields. A fresh opening
   * clears omitted values. Returning from a child step resumes the draft.
   *
   * @param {InputDialog|Object} [modelOrOptions] - A detached model or its construction options.
   * @param {Object} [hostOptions] - Options belonging to the modal host only.
   * @param {EditorWindow} [hostOptions.window] - Window that owns the modal.
   * @param {*} [hostOptions.item] - Panel item; defaults to the model.
   * @param {String} [hostOptions.crumb] - Declared modal-flow label.
   * @param {Boolean} [hostOptions.visible=false] - Show when the host is first materialized.
   * @param {Boolean} [hostOptions.restoreFocus=true] - Restore focus after hiding.
   * @param {Number} [hostOptions.priority=100] - Panel ordering priority.
   * @param {String} [hostOptions.className] - Class names for the panel element.
   * @returns {InputDialogHost}
   * @category Dialogs
   */
  addInputDialog(modelOrOptions, hostOptions) {
    return this.modalDialogFactory.addInputDialog(modelOrOptions, hostOptions);
  }

  /**
   * @category Modal Flow
   */

  // The keeper of the window's modal breadcrumb trail. Internal — packages
  // reach the flow through {@link Panel#show}'s `crumb` option and the delegates
  // below.
  getModalFlow() {
    if (this.modalFlowKeeper == null) {
      this.modalFlowKeeper = new ModalFlow(this);
    }
    return this.modalFlowKeeper;
  }

  /**
   * @public
   * @status essential
   *
   * Go back one step in the modal breadcrumb trail.
   *
   * A trail exists while a modal shown with {@link Panel#show}'s `crumb` option is
   * on screen. Going back hides the current step — without cancelling it —
   * and re-shows the previous panel with its state intact. Bound to
   * Shift-Escape as `modal:go-back`; Escape still cancels the visible modal,
   * which ends the whole trail.
   *
   * @returns {Boolean} — `false` when there is no step to go back to.
   * @param {EditorWindow} [window] - The presentation whose modal trail should go back; defaults to the main window.
   */
  popModal(window) {
    if (window && !window.isMain()) return window.getModalFlow().pop();
    return this.modalFlowKeeper ? this.modalFlowKeeper.pop() : false;
  }

  /**
   * @public
   * @status essential
   *
   * Jump back to an earlier step of the modal breadcrumb trail.
   *
   * @param {Number} index - The zero-based trail position to return to, as reported by {@link #getModalTrail}. The breadcrumb strip wires its crumbs to this.
   * @returns {Boolean} — `false` when the index is not an earlier step.
   */
  popModalTo(index) {
    return this.modalFlowKeeper ? this.modalFlowKeeper.popTo(index) : false;
  }

  /**
   * @public
   * @status essential
   *
   * The current modal breadcrumb trail.
   *
   * @returns {Array} of `String` labels, root first; empty when no flow is active.
   */
  getModalTrail() {
    return this.modalFlowKeeper ? this.modalFlowKeeper.getTrail() : [];
  }

  /**
   * @public
   * @status extended
   *
   * Invoke the given callback whenever the modal breadcrumb trail
   * changes — a step is entered, the flow goes back, or the trail ends.
   *
   * @param {Function} callback - receiving the trail as {@link #getModalTrail} reports it.
   * @returns {Disposable} on which `.dispose()` can be called to unsubscribe.
   * @category Event Subscription
   */
  onDidChangeModalTrail(callback) {
    return this.getModalFlow().onDidChangeTrail(callback);
  }

  /**
   * @public
   * @status public
   *
   * Asynchronously reopens the last-closed item's URI if it hasn't already been
   * reopened.
   *
   * @returns {Promise} that is resolved when the item is opened
   * @category Opening
   */
  reopenItem() {
    const uri = this.destroyedItemURIs.pop();
    if (uri) {
      return this.open(uri);
    } else {
      return Promise.resolve();
    }
  }

  /**
   * @public
   * @status public
   *
   * Register an opener for an internal workspace URI.
   *
   * When a URI is opened via {@link Workspace#open}, Lumine loops through its registered
   * opener functions until one returns a value for the given uri.
   * Openers are expected to return an object that inherits from HTMLElement or
   * a model which has an associated view in the {@link ViewRegistry}.
   * A {@link TextEditor} will be used if no opener returns a value.
   *
   * ## Examples
   *
   * ```js
   * lumine.workspace.addOpener((uri) => {
   *   if (uri === 'lumine://my-package/panel') return new PackagePanel()
   * })
   * ```
   *
   *
   *
   * The opener is called only when its URI is not already open in the searched
   * pane. The searchAllPanes flag expands that search. File viewers use
   * {@link Workspace#addPathOpener}, which distinguishes existing item types
   * for the same path and makes alternative views available through Launcher Open.
   *
   * @param {Function} opener - A `Function` to be called when an internal URI is being opened. Register named file viewers with {@link Workspace#addPathOpener}.
   * @param {Object} [options] - Optional preview reuse capabilities.
   * @param {Function} [options.canReusePendingItem] - Synchronously checks `(item, uri, openOptions)` without changing the item. It is checked at this opener's position in the opener order, before constructing a new item.
   * @param {Function} [options.reusePendingItem] - Asynchronously replaces the document with `(item, uri, openOptions, {signal})`. Return `false` to decline and construct normally. Any other resolved value accepts the reuse. Throw `AbortError` to cancel an open superseded by item-owned navigation or reload. Keep the previous document intact on failure, honor the abort signal before committing, and emit the item's `onDidChangeURI` event after committing. Reuse applies only to unmodified pending items in the same destination, without splitting or background opening.
   * @returns {Disposable} on which `.dispose()` can be called to remove the opener.
   * @category Opening
   */
  addOpener(opener, options = {}) {
    return this.#openerRegistry.addOpener(opener, options);
  }

  getOpeners() {
    return this.#openerRegistry.openers;
  }

  /**
   * @public
   * @status extended
   *
   * Prepare path opener descriptors synchronously before resolving a local path.
   * Use cheap path checks before discovering optional installed integrations.
   * The callback may register openers; their canOpen predicates remain side-effect free.
   * A reentrant query skips callbacks already running, and errors propagate to the caller.
   * Internal and remote URIs do not invoke these callbacks.
   *
   * @param {Function} callback - Receives `{uri, options}` with the normalized local path, URI fragment and detected pathKind. It must finish synchronously without returning a Promise.
   * @returns {Disposable} Removes this callback; opener registrations remain separately owned.
   * @category Opening
   */
  onWillResolvePathOpeners(callback) {
    return this.#openerRegistry.onWillResolvePathOpeners(callback);
  }

  /**
   * @public
   * @status extended
   *
   * Register a named path opener for automatic opening and Launcher Open.
   * Availability is checked without constructing a view or opening a path.
   *
   * @param {Object} descriptor - The path opener descriptor.
   * @param {String} descriptor.id - A unique stable opener ID.
   * @param {String} descriptor.label - The name shown in Launcher Open.
   * @param {String} [descriptor.description] - Explain what this opener does in the Actions menu.
   * @param {Function} descriptor.canOpen - Synchronously return a boolean for `(uri, options)` without side effects.
   * @param {Function} descriptor.open - Create an item for `(uri, options)`, or perform an action and return an empty string. May return a Promise.
   * @param {Boolean} [descriptor.presentsItem=false] - The opener presents a different resource itself and returns its attached item. The workspace returns it without presenting it a second time.
   * @param {Boolean} [descriptor.sideEffect=false] - Declare an action that performs work without creating a pane item. It can complete independently of an item opening for the same path.
   * @param {Array<String>} [descriptor.pathKinds=['file']] - Supported local path kinds: 'file' and/or 'directory'.
   * @param {Array<String>} [descriptor.destinations=['current','new-window','detached-window']] - Supported opening destinations. Side-effect actions declare only 'current'.
   * @param {Function} [descriptor.isDefaultEligible] - Synchronously return whether this opener participates in automatic opening; defaults to true. Explicit selection bypasses this preference.
   * @param {String} [descriptor.defaultRole] - A shared role this opener takes for automatic opening when available and default-eligible.
   * @param {String} [descriptor.fallbackFor] - Participate in automatic opening only when no available, default-eligible opener declares this role. Remaining candidates keep registration order. Explicit selection bypasses the fallback rule. Declare either defaultRole or fallbackFor.
   * @param {Function} [descriptor.handlesItem] - Recognize an existing or restored item for `(item, uri, options)`, including this opener's type and any fragment-specific identity.
   * @param {Function} [descriptor.canReusePendingItem] - Check whether an unmodified pending item can be reused.
   * @param {Function} [descriptor.reusePendingItem] - Replace a pending document with `(item, uri, options, {signal})`.
   * @returns {Disposable} Removes this opener and its preview capabilities.
   * @category Opening
   */
  addPathOpener(descriptor) {
    return this.#openerRegistry.addPathOpener(descriptor);
  }

  /**
   * @public
   * @status extended
   *
   * List path openers without invoking their opening callbacks.
   * The automatic default is first, followed by the other available openers.
   * Text Editor is always included for file paths.
   * Project Root is included for directory paths.
   *
   * @param {String} uri - The local file or directory path, or file URI.
   * @param {Object} [options] - Opening context supplied to the predicates.
   * @param {String} [options.pathKind] - An already known 'file' or 'directory' kind; otherwise detected from the filesystem.
   * @returns {Array<Object>} Descriptors containing `id`, `label`, `isDefault`, `destinations` and an optional `description`. Declared side-effect openers additionally include `sideEffect: true`.
   * @category Opening
   */
  getAvailablePathOpeners(uri, options = {}) {
    return this.#openerRegistry.getAvailablePathOpeners(uri, options);
  }

  resolvePathOpener(uri, options = {}) {
    return this.#openerRegistry.resolvePathOpener(uri, options);
  }

  /**
   * @public
   * @status extended
   *
   * Open a local path in a new independent project window with the selected opener.
   * The opener is resolved and validated before requesting any window.
   * File openings retain the current project roots; directory openings use that directory.
   *
   * @param {String} uri - The local file or directory path, or file URI.
   * @param {Object} [options] - Opening context.
   * @param {String} [options.opener] - A registered path opener ID; defaults to the automatic opener.
   * @param {String} [options.pathKind] - An already known 'file' or 'directory' kind.
   * @param {Number} [options.initialLine] - Zero-based row for the target file.
   * @param {Number} [options.initialColumn] - Zero-based column for the target file.
   * @param {String} [options.uriFragment] - A fragment forwarded to the selected file opener in the new window.
   * @param {AbortSignal} [options.signal] - An aborted signal prevents the window request.
   * @returns {Promise<void>} Resolves after requesting the new window.
   * @category Opening
   */
  async openPathInNewWindow(uri, options = {}) {
    if (options.signal?.aborted) return;
    ({ uri, options } = normalizePathOpening(this.project.resolvePath(uri), options));
    if (typeof uri === "string" && path.isAbsolute(uri) && options.pathKind == null) {
      const kind = await this.#textFileProbe.kind(uri, options.signal);
      if (options.signal?.aborted) return;
      options = { ...options, pathKind: kind ?? "file" };
    }
    const opener = this.resolvePathOpener(uri, { ...options, destination: "new-window" });
    if (!opener) throw new Error("Only local paths can be opened in a new project window");
    const { devMode, safeMode } = this.applicationDelegate.getWindowLoadSettings();
    if (options.signal?.aborted) return;
    this.applicationDelegate.open({
      pathsToOpen:
        this.#openerRegistry.pathKind(uri, options) === "directory"
          ? [uri]
          : [...this.project.getPaths(), uri],
      opener: opener.id,
      openerPath: uri,
      ...(options.initialLine == null ? {} : { initialLine: options.initialLine }),
      ...(options.initialColumn == null ? {} : { initialColumn: options.initialColumn }),
      ...(options.uriFragment == null ? {} : { uriFragment: options.uriFragment }),
      newWindow: true,
      reuseEmptyWindow: false,
      devMode,
      safeMode,
    });
  }

  itemForPathOpener(pane, uri, opener, options = {}, candidates) {
    if (!pane) return;
    if (candidates === undefined && uri && this.#ownsPane(pane))
      candidates = this.#itemIndex.forURI(uri, Boolean(opener));
    return this.#openerRegistry.itemForPathOpener(pane, uri, opener, options, candidates);
  }

  // Scope the candidates to one synchronous search. The next search after
  // a persistence read or opener callback must see moves and URI changes.
  #openerCandidates(uri, opener, providedItem) {
    const items = providedItem ? [providedItem] : this.#itemIndex.forURI(uri, Boolean(opener));
    const panes = new Map();
    for (const item of items) {
      const pane = this.paneForItem(item);
      if (!pane) continue;
      const matches = panes.get(pane);
      if (matches) matches.push(item);
      else panes.set(pane, [item]);
    }
    return panes;
  }

  #findPathOpenerDestination(
    uri,
    opener,
    options,
    openingPaneFor,
    { openingWindow, reuseSibling, providedItem },
  ) {
    const { pane: requestedPane, searchAllPanes } = options;
    if (openingWindow || reuseSibling) {
      const split = DOCK_SPLIT_METHODS.get(options.split);
      const candidates = this.#openerCandidates(uri, opener, providedItem);
      const findItem = (pane) => {
        if (
          pane.isDestroyed() ||
          (openingWindow && pane.getContainer()?.getWindow() !== openingWindow)
        )
          return;
        if (providedItem) return pane.hasItem(providedItem) ? providedItem : undefined;
        return uri
          ? this.itemForPathOpener(pane, uri, opener, options, candidates.get(pane) ?? [])
          : undefined;
      };
      const searchWindow = openingWindow && (!split || reuseSibling);
      if (searchWindow) {
        const item = findItem(requestedPane);
        if (item) return { pane: requestedPane, item };
        for (const pane of candidates.keys()) {
          if (pane === requestedPane) continue;
          const item = findItem(pane);
          if (item) return { pane, item };
        }
      }

      const pane = reuseSibling ? requestedPane[split[0]]() : requestedPane;
      if (split && pane === requestedPane)
        return { pane, pendingSplit: { pane, direction: options.split } };
      return { pane, item: searchWindow ? undefined : findItem(pane) };
    }
    if (requestedPane && !searchAllPanes) {
      return {
        pane: requestedPane,
        item: this.itemForPathOpener(requestedPane, uri, opener, options),
      };
    }

    const panes = this.#openerCandidates(uri, opener);
    for (const [pane, candidates] of panes) {
      const item = this.itemForPathOpener(pane, uri, opener, options, candidates);
      if (!item) continue;
      if (searchAllPanes) return { pane, item };

      const target = openingPaneFor(pane.getContainer());
      return {
        pane: target,
        item: target === pane ? item : this.itemForPathOpener(target, uri, opener, options),
      };
    }

    const pane =
      requestedPane || (searchAllPanes ? undefined : openingPaneFor(this.getActivePaneContainer()));
    return {
      pane,
      item:
        pane && !this.#ownsPane(pane)
          ? this.itemForPathOpener(pane, uri, opener, options)
          : undefined,
    };
  }

  paneForPathOpener(uri, opener, options) {
    if (!opener) return this.paneForURI(uri);
    for (const [pane, items] of this.#openerCandidates(uri, opener)) {
      if (this.itemForPathOpener(pane, uri, opener, options, items)) return pane;
    }
  }

  paneContainerForPathOpener(uri, opener, options) {
    if (!opener) return this.paneContainerForURI(uri);
    return this.paneForPathOpener(uri, opener, options)?.getContainer();
  }

  /**
   * @category Pane Items
   */

  /**
   * @public
   * @status essential
   *
   * Get all pane items in the workspace.
   *
   * @returns {Array<Object>} of items.
   */
  getPaneItems() {
    return this.getPaneContainers().flatMap((container) => container.getPaneItems());
  }

  /**
   * @public
   * @status extended
   *
   * Check whether any pane in this workspace contains an item.
   * @returns {Boolean} True if at least one pane has an item.
   */
  hasPaneItems() {
    return this.getPaneContainers().some((container) => container.hasPaneItems());
  }

  /**
   * @public
   * @status extended
   *
   * Find all attached pane items with the given URI.
   * @param {String} uri - The exact non-empty URI returned by a pane item.
   * @returns {Array<Object>} A fresh array of matching live items in workspace order.
   * @category Pane Items
   */
  getPaneItemsForURI(uri) {
    return this.#itemIndex.forURI(uri);
  }

  /**
   * @public
   * @status extended
   *
   * Find the first attached pane item with the given URI.
   * @param {String} uri - The exact non-empty URI returned by a pane item.
   * @returns {Object|undefined} The first matching live item in workspace order.
   * @category Pane Items
   */
  getPaneItemForURI(uri) {
    return this.getPaneItemsForURI(uri)[0];
  }

  /**
   * @public
   * @status extended
   *
   * Look up a pane item by its singleton key.
   * @param {String} key - A resource key returned by an item's getSingletonKey().
   * @returns {Object|undefined} The attached item owning this key, if any.
   * @category Pane Items
   */
  getPaneItemForSingletonKey(key) {
    const item = this.#paneItemRegistry.getItemForSingletonKey(key);
    if (item && !item.isDestroyed?.() && this.paneForItem(item)) return item;
  }

  /**
   * @public
   * @status essential
   *
   * Get the active {@link Pane}'s active item.
   *
   * @returns {Object|undefined} The active item, or undefined when the active pane is empty.
   */
  getActivePaneItem() {
    return this.getActivePaneContainer().getActivePaneItem();
  }

  /**
   * @public
   * @status essential
   *
   * Get all text editors in the workspace, if they are pane items.
   *
   * @returns {Array<TextEditor>} of {@link TextEditor TextEditors}.
   * @category Text Editors
   */
  getTextEditors() {
    return this.getPaneItems().filter((item) => item instanceof TextEditor);
  }

  /**
   * @public
   * @status extended
   *
   * Find open pane editors by filesystem path, in workspace order. Resolves
   * relative segments and ignores case on Windows without accessing the disk.
   * @param {String} filePath - Path of the document.
   * @param {Object} [options] - Path comparison options.
   * @param {Boolean} [options.exact=false] - Require the exact spelling returned by the editor.
   * @returns {Array<TextEditor>} A fresh array, including every matching split.
   * @category Text Editors
   */
  getTextEditorsForPath(filePath, { exact = false } = {}) {
    return this.#itemIndex.editors.forPath(filePath, exact);
  }

  /**
   * @public
   * @status extended
   *
   * Find one open editor, preferring the active item in the requested pane,
   * then its other items, its window and finally workspace order.
   * @param {String} filePath - Path of the document.
   * @param {Object} [options] - Path and view preferences.
   * @param {Pane} [options.pane] - Preferred pane.
   * @param {EditorWindow} [options.window] - Preferred window if no pane supplies one.
   * @param {Boolean} [options.exact=false] - Only accept the original spelling.
   * @param {Boolean} [options.resolveSymlinks=false] - Allow synchronous filesystem
   *   lookups after a non-exact path lookup misses.
   * @returns {TextEditor|undefined} The matching editor, if any.
   * @category Text Editors
   */
  getTextEditorForPath(filePath, { pane, window, exact = false, resolveSymlinks = false } = {}) {
    let editors = this.getTextEditorsForPath(filePath, { exact });
    if (!editors.length && resolveSymlinks && !exact)
      editors = this.#itemIndex.editors.forAlias(filePath);
    if (editors.length < 2) return editors[0];
    if (pane) {
      const active = pane.getActiveItem();
      if (editors.includes(active)) return active;
      const local = editors.find((editor) => pane.hasItem(editor));
      if (local) return local;
      window = pane.getContainer()?.getWindow() ?? window;
    }
    if (!window) return editors[0];
    return (
      editors.find((editor) => this.paneForItem(editor)?.getContainer()?.getWindow() === window) ??
      editors[0]
    );
  }

  /**
   * @public
   * @status extended
   *
   * Find all open pane editors that share a buffer.
   * @param {TextBuffer} buffer - A document shared by one or more views.
   * @returns {Array<TextEditor>} Open pane editors for this buffer in workspace order.
   * @category Text Editors
   */
  getTextEditorsForBuffer(buffer) {
    return this.#itemIndex.editors.forBuffer(buffer);
  }

  /**
   * @public
   * @status extended
   *
   * Find an open pane editor by ID.
   * @param {Number|String} id - An editor ID or its string representation.
   * @returns {TextEditor|undefined} The open pane editor with this ID.
   * @category Text Editors
   */
  getTextEditorForId(id) {
    return this.#itemIndex.editors.forId(id);
  }

  // Long titles for every open editor, computed together and kept until
  // something they depend on changes: which editors are open, and where each
  // one's file lives. A tab bar asks for one per tab and does so again for
  // every item added, so computing them one at a time — each rescanning the
  // whole set — is what made opening a folder's worth of same-named files
  // quadratic in the number of tabs.
  getLongTitles() {
    if (this.longTitles === null) {
      this.longTitles = TextEditor.computeLongTitles(this.getTextEditors());
    }
    return this.longTitles;
  }

  invalidateLongTitles() {
    this.longTitles = null;
  }

  /**
   * @public
   * @status essential
   *
   * Get the workspace center's active item if it is a {@link TextEditor}.
   *
   * @returns {TextEditor|undefined} or `undefined` if the workspace center's current active item is not a {@link TextEditor}.
   * @category Text Editors
   */
  getActiveTextEditor() {
    const activeItem = this.getCenter().getActivePaneItem();
    if (activeItem instanceof TextEditor) {
      return activeItem;
    }
  }

  /**
   * @public
   * @status essential
   *
   * Resolve the innermost text editor containing a DOM target.
   *
   * Unlike the registry, this is a structural lookup: an editor element is
   * enough, even when its owner has not registered the model for observation.
   * It never scans or materializes any other editor views.
   *
   * @param {Element} target - An element inside a text editor.
   * @param {Object} [options]
   * @param {Boolean} [options.includeMini=true] - Whether mini editors qualify.
   * @returns {TextEditor|null} The containing editor, or `null`.
   * @category Text Editors
   */
  getTextEditorForElement(target, { includeMini = true } = {}) {
    let element = target?.nodeType === 1 ? target.closest?.("lumine-text-editor") : null;
    while (element) {
      const editor = typeof element.getModel === "function" ? element.getModel() : null;
      if (editor instanceof TextEditor && (includeMini || !editor.isMini())) return editor;
      element = element.parentElement?.closest?.("lumine-text-editor");
    }
    return null;
  }

  /**
   * @public
   * @status essential
   *
   * Get the text editor containing DOM focus, including embedded editors.
   *
   * This differs from {@link #getActiveTextEditor}, which returns the active
   * workspace-center pane item and deliberately ignores focus in package UI.
   *
   * @param {Object} [options]
   * @param {Boolean} [options.includeMini=true] - Whether mini editors qualify.
   * @returns {TextEditor|null} The focused editor, or `null`.
   * @category Text Editors
   */
  getFocusedTextEditor(options) {
    const document =
      this.getFocusedWindow()?.getDocument() ??
      this.getActivePane()?.getContainer()?.getWindow?.()?.getDocument() ??
      this.getMainWindow()?.getDocument();
    return this.getTextEditorForElement(document?.activeElement, options);
  }

  /**
   * @public
   * @status extended
   *
   * Get the {@link TextEditor} holding the active item's file content.
   *
   * The workspace center's active item itself when it is a text editor;
   * otherwise the editor the item names through its `getFileTextEditor()`
   * method — a notebook names its backing source editor. File-identity status
   * tiles (encoding, line ending) describe this editor, so they stay truthful
   * while a richer view of the file is open.
   *
   * @returns {TextEditor} or `undefined` when the active item holds no file content.
   * @category Text Editors
   */
  getActiveFileTextEditor() {
    const activeItem = this.getCenter().getActivePaneItem();
    if (activeItem instanceof TextEditor) {
      return activeItem;
    }
    const editor =
      typeof activeItem?.getFileTextEditor === "function" ? activeItem.getFileTextEditor() : null;
    if (editor instanceof TextEditor) {
      return editor;
    }
  }

  /**
   * @public
   * @status extended
   *
   * Get the {@link TextEditor} being edited inside the active item.
   *
   * The workspace center's active item itself when it is a text editor;
   * otherwise the editor the item names through its
   * `getActiveEmbeddedTextEditor()` method — a notebook names its active
   * cell's editor. Editing-state status tiles (the grammar tile) describe
   * this editor. An item reporting embedded editors emits its
   * `onDidChangeActiveTextEditors` signal whenever either resolution may have
   * changed; the workspace dedupes and re-emits through
   * {@link #onDidChangeActiveEmbeddedTextEditor}.
   *
   * @returns {TextEditor} or `undefined` when nothing editable is active.
   * @category Text Editors
   */
  getActiveEmbeddedTextEditor() {
    const activeItem = this.getCenter().getActivePaneItem();
    if (activeItem instanceof TextEditor) {
      return activeItem;
    }
    const editor =
      typeof activeItem?.getActiveEmbeddedTextEditor === "function"
        ? activeItem.getActiveEmbeddedTextEditor()
        : null;
    if (editor instanceof TextEditor) {
      return editor;
    }
  }

  // Save all pane items.
  saveAll() {
    const saves = new PaneItemSaveBatch(this.getActivePane());
    return Promise.all(this.getPaneContainers().map((container) => container.saveAll(saves)));
  }

  confirmClose(options) {
    const locations = options?.locations || ALL_LOCATIONS;
    return confirmItemsClose(
      this,
      this.getPanesIn(locations).flatMap((pane) => pane.getItems().map((item) => ({ pane, item }))),
      options,
    );
  }

  /**
   * @public
   * @status extended
   *
   * Save the workspace center's active pane item.
   *
   * If the item has a URI according to its `.getURI` method, calls `.save` on
   * it; otherwise {@link #saveActivePaneItemAs} is called instead. Does nothing when
   * the item implements no `.save` method.
   *
   * Targets the center rather than the focused pane container, for the reason
   * given on {@link #destroyActivePaneItem}.
   * @param {Object} [context] - A captured command context with documentPane and documentItem; otherwise uses the active document pane.
   * @returns {Promise<*>|undefined}
   */
  saveActivePaneItem(context) {
    if (context) return context.documentPane?.saveItem(context.documentItem);
    return this.getCenter().getActivePane().saveActiveItem();
  }

  /**
   * @public
   * @status extended
   *
   * Prompt for a path and save the workspace center's active pane
   * item to it.
   *
   * Opens a native dialog where the user selects a path on disk, then calls
   * `.saveAs` on the item with the selected path. Does nothing when the item
   * implements no `.saveAs` method.
   *
   * Targets the center rather than the focused pane container, for the reason
   * given on {@link #destroyActivePaneItem}.
   * @param {Object} [context] - A captured command context with documentPane and documentItem; otherwise uses the active document pane.
   * @returns {Promise<*>|undefined}
   */
  saveActivePaneItemAs(context) {
    if (context) return context.documentPane?.saveItemAs(context.documentItem);
    return this.getCenter().getActivePane().saveActiveItemAs();
  }

  /**
   * @public
   * @status extended
   *
   * Destroy (close) the active pane item.
   *
   * Removes the active pane item and calls its `.destroy` method if it has one.
   *
   * This one resolves through the *active pane container*, so it closes the
   * focused dock's item while a dock has focus. That pairs it with
   * {@link #getActivePaneItem} and {@link #getActivePane}, which resolve the same way, and
   * is what a package wants when it has already inspected the active item and
   * decided to close it.
   *
   * Its neighbours here deliberately differ: {@link #saveActivePaneItem},
   * {@link #saveActivePaneItemAs} and {@link #closeActivePaneItemOrEmptyPaneOrWindow} are
   * pinned to the workspace center. They back `core:save`, `core:save-as` and
   * `core:close`. These commands act on the document being edited even when
   * focus is in a dock or an input field. Closing a dock item is a separate
   * action performed through its tab or package-owned commands.
   * @returns {Promise<Boolean>} Whether the active item was closed.
   */
  destroyActivePaneItem() {
    return this.getActivePane().destroyActiveItem();
  }

  /**
   * @category Panes
   */

  /**
   * @public
   * @status extended
   *
   * Get the most recently focused pane container.
   *
   * @returns {Dock|WorkspaceCenter} or the {@link WorkspaceCenter}.
   */
  getActivePaneContainer() {
    return this.activePaneContainer;
  }

  /**
   * @public
   * @status extended
   *
   * Get all panes in the workspace.
   *
   * @returns {Array<Pane>} of {@link Pane Panes}.
   */
  getPanes() {
    return this.getPaneContainers().flatMap((container) => container.getPanes());
  }

  /**
   * @public
   * @status extended
   *
   * Get panes available to visual navigation, including visible docks.
   * A temporary pane presentation exposes only its representative pane;
   * getPanes() continues to return every pane in the original layout.
   * @returns {Array<Pane>} The panes available in the current presentation.
   * @category Panes
   */
  getVisiblePanes() {
    return this.getVisiblePaneContainers()
      .flatMap((container) => container.getPanes())
      .filter((pane) => {
        const presented = pane.getContainer().getPresentedPane();
        return !presented || presented === pane;
      });
  }

  /**
   * @public
   * @status extended
   *
   * Get the active {@link Pane}.
   *
   * @returns {Pane}
   */
  getActivePane() {
    return this.getActivePaneContainer().getActivePane();
  }

  /**
   * @public
   * @status extended
   *
   * Focus the nearest visible pane in a direction, including visible docks.
   * @param {String} direction - up, down, left or right.
   * @param {Object} [options]
   * @param {Pane} [options.sourcePane] - The pane from which to navigate.
   * @returns {Pane|undefined} The pane that received focus.
   */
  focusPaneInDirection(direction, { sourcePane = this.getActivePane() } = {}) {
    const root = sourcePane?.getContainer().getWindow()?.getElement() ?? this.getElement();
    const pane = root.nearestVisiblePaneInDirection(direction, sourcePane)?.getModel();
    pane?.activate();
    return pane;
  }

  /**
   * @public
   * @status extended
   *
   * Move an exact item to an existing pane or a new split, preserving its live view.
   * @param {Object} item - The item to move.
   * @param {Object} options - sourcePane, targetPane or splitDirection, index and activatePane.
   * @returns {Promise<Object>} The final {pane, item}.
   * @category Pane Items
   */
  async movePaneItem(item, options = {}) {
    return this.paneItemTransferService.movePaneItem(item, options);
  }

  /**
   * @public
   * @status extended
   *
   * Copy an exact item before creating its destination, if the item supports copying.
   * @param {Object} item - The item whose document and view state should be copied.
   * @param {Object} options - sourcePane, targetPane or splitDirection, index, activatePane and signal.
   * @returns {Promise<Object|null>} The final {pane, item}, or null when copy() is absent or canCopy() returns false; cancellation rejects with ABORT_ERR.
   * @category Pane Items
   */
  copyPaneItem(item, options = {}) {
    return this.paneItemTransferService.copyPaneItem(item, options);
  }

  /**
   * @public
   * @status extended
   *
   * Make the next pane active.
   */
  activateNextPane() {
    return this.getActivePaneContainer().activateNextPane();
  }

  /**
   * @public
   * @status extended
   *
   * Make the previous pane active.
   */
  activatePreviousPane() {
    return this.getActivePaneContainer().activatePreviousPane();
  }

  /**
   * @public
   * @status extended
   *
   * Get the first pane container that contains an item with the given
   * URI.
   *
   * @param {String} uri - uri
   * @returns {Dock|WorkspaceCenter|undefined}, the {@link WorkspaceCenter}, or `undefined` if no item exists with the given URI.
   * @category Pane Locations
   */
  paneContainerForURI(uri) {
    const item = this.getPaneItemForURI(uri);
    if (item) return this.paneContainerForItem(item);
  }

  /**
   * @public
   * @status extended
   *
   * Get the first pane container that contains the given item.
   *
   * @param {Object} item - the Item that the returned pane container must contain.
   * @returns {Dock|WorkspaceCenter|undefined}, the {@link WorkspaceCenter}, or `undefined` if no pane container contains the given item.
   * @category Pane Locations
   */
  paneContainerForItem(item) {
    const location = this.paneForItem(item)?.getContainer().getLocation();
    return this.paneContainers[location];
  }

  /**
   * @public
   * @status extended
   *
   * Get the first {@link Pane} that contains an item with the given URI.
   *
   * @param {String} uri - uri
   * @returns {Pane|undefined} or `undefined` if no item exists with the given URI.
   */
  paneForURI(uri) {
    const item = this.getPaneItemForURI(uri);
    if (item) return this.paneForItem(item);
  }

  /**
   * @public
   * @status extended
   *
   * Get the {@link Pane} containing the given item.
   *
   * @param {Object} item - the Item that the returned pane must contain.
   * @returns {Pane|undefined} or `undefined` if no pane exists for the given item.
   */
  paneForItem(item) {
    const pane = this.#paneItemRegistry.paneForItem(item);
    if (!pane) return;
    const container = pane.getContainer();
    return this.#ownsContainer(container) ? pane : undefined;
  }

  // Destroy (close) the active pane.
  destroyActivePane() {
    const activePane = this.getActivePane();
    if (activePane != null) {
      activePane.destroy();
    }
  }

  /**
   * @public
   * @status extended
   *
   * Close the workspace center's active pane item, or its active pane
   * if that pane is empty, or the window if only the empty root pane is left.
   *
   * Targets the center rather than the focused pane container, for the reason
   * given on {@link #destroyActivePaneItem}.
   * @param {Object} [context] - A captured documentPane/documentItem context; otherwise uses the active document pane.
   * @returns {Promise<*>|undefined} The selected close operation, or undefined when closing an empty window is disabled.
   * @category Pane Items
   */
  closeActivePaneItemOrEmptyPaneOrWindow(context) {
    const pane = context?.documentPane ?? this.getCenter().getActivePane();
    const item = context ? context.documentItem : pane.getActiveItem();
    const container = pane.getContainer();
    if (item != null) {
      return pane.destroyItem(item);
    } else if (container.getPanes().length > 1) {
      return pane.destroy();
    } else {
      const window = container.getWindow();
      const setting =
        window && !window.isMain() ? "core.closeEmptyDetachedWindows" : "core.closeEmptyWindows";
      if (this.config.get(setting)) return (window ?? this.windowService).close();
    }
  }

  // Removes the item's uri from the list of potential items to reopen.
  itemOpened(item) {
    let uri;
    if (typeof item.getURI === "function") {
      uri = item.getURI();
    } else if (typeof item.getUri === "function") {
      uri = item.getUri();
    }

    if (uri != null) {
      const index = this.destroyedItemURIs.indexOf(uri);
      if (index >= 0) this.destroyedItemURIs.splice(index, 1);
    }
  }

  // Adds the destroyed item's uri to the list of items to reopen.
  didDestroyPaneItem({ item }) {
    this.invalidateLongTitles();
    let uri;
    if (typeof item.getURI === "function") {
      uri = item.getURI();
    } else if (typeof item.getUri === "function") {
      uri = item.getUri();
    }

    if (uri != null) {
      this.destroyedItemURIs.push(uri);
    }
  }

  // Called by Model superclass when destroyed
  destroyed() {
    this.#openerRegistry.clearResolutionListeners();
    this.#defaultDockItems.clear();
    const failures = [];
    const capture = (callback) => captureLifecycleError(failures, callback);
    capture(() => this.launcherProviderRegistration?.dispose());
    this.disposables.remove(this.launcherProviderRegistration);
    this.launcherProviderRegistration = null;
    for (const editorWindow of this.getWindows()) capture(() => editorWindow.destroy());
    this.#layoutGeneration++;
    capture(() => this.#itemOpenRequests.destroy());
    this.incoming.clear();
    capture(() => this.registeredTextEditorGrammarSubscription?.dispose());
    this.registeredTextEditorGrammarSubscription = null;
    for (const lease of this.registeredGrammarUsageLeases.values()) capture(() => lease.dispose());
    this.registeredGrammarUsageLeases.clear();
    for (const lease of this.activeItemGrammarUsageLeases.values()) capture(() => lease.dispose());
    this.activeItemGrammarUsageLeases.clear();
    capture(() => this.fileDocumentObservation?.dispose());
    capture(() => this.#editorBufferObservers?.dispose());
    capture(() => this.fileDocuments.dispose());
    capture(() => this.#search.dispose());
    capture(() => this.closeStateStore());
    capture(() => this.activeItemTextEditorsSubscription?.dispose());
    this.activeItemTextEditorsSubscription = null;
    capture(() => {
      void this.modalDialogFactory.destroy();
    });
    capture(() => this.paneContainers.center.destroy());
    capture(() => this.paneContainers.left.destroy());
    capture(() => this.paneContainers.right.destroy());
    capture(() => this.paneContainers.bottom.destroy());
    capture(() => this.cancelStoppedChangingActivePaneItemTimeout());
    if (this.activeItemSubscriptions != null) {
      capture(() => this.activeItemSubscriptions.dispose());
      this.activeItemSubscriptions = null;
    }
    if (this.element) capture(() => this.element.destroy());
    for (const entry of [...this.grammarUsageEntries.values()]) capture(() => entry.dispose());
    this.grammarUsageEntries.clear();
    throwLifecycleErrors(failures, "Unable to destroy every workspace presentation cleanly.");
  }

  /**
   * @category Pane Locations
   */

  /**
   * @public
   * @status essential
   *
   * Get the {@link WorkspaceCenter} aggregating the document panes of all workspace windows.
   * @returns {WorkspaceCenter} The document-pane aggregate for this workspace.
   */
  getCenter() {
    return this.paneContainers.center;
  }

  /**
   * @public
   * @status essential
   *
   * Get the {@link Dock} to the left of the editor window.
   * @returns {Dock} The main window's dock.
   */
  getLeftDock() {
    return this.paneContainers.left;
  }

  /**
   * @public
   * @status essential
   *
   * Get the {@link Dock} to the right of the editor window.
   * @returns {Dock} The main window's dock.
   */
  getRightDock() {
    return this.paneContainers.right;
  }

  /**
   * @public
   * @status essential
   *
   * Get the {@link Dock} below the editor window.
   * @returns {Dock} The main window's dock.
   */
  getBottomDock() {
    return this.paneContainers.bottom;
  }

  getPaneContainers() {
    return [
      this.paneContainers.center,
      this.paneContainers.left,
      this.paneContainers.right,
      this.paneContainers.bottom,
    ];
  }

  getVisiblePaneContainers() {
    const center = this.getCenter();
    return lumine.workspace
      .getPaneContainers()
      .filter((container) => container === center || container.isVisible());
  }

  /**
   * @public
   * @status extended
   *
   * Declare continuous layout resizing, such as an animated pane transition.
   * Soft wrap honors editor.softWrapDebounceInterval while any resize session
   * remains active and settles synchronously at the final width when it ends.
   * Start before changing geometry, retain the session across interrupted or
   * retargeted animation frames, and dispose after restoring the final layout.
   * One-shot layout changes need no session. This API leaves pointer input enabled.
   * @returns {Disposable} Ends this resize session; repeated disposal is safe.
   * @category Layout
   */
  beginLayoutResize() {
    return layoutResize.beginLayoutResize();
  }

  /**
   * @public
   * @status extended
   *
   * Check whether any continuous layout resize is in progress across the
   * workspace. A view can use this in its own resize observer to defer
   * expensive work until {@link #onDidEndLayoutResize}.
   * @returns {Boolean} True while a layout resize animation or drag is active.
   * @category Layout
   */
  isLayoutResizeActive() {
    return layoutResize.isLayoutResizeActive();
  }

  /**
   * @public
   * @status extended
   *
   * Subscribe to the end of the last overlapping layout resize. Read the
   * final dimensions in the callback because the browser may still have a
   * pending resize notification.
   * @param {Function} callback - Called synchronously when the last session ends.
   * @returns {Disposable} Dispose to unsubscribe.
   * @category Layout
   */
  onDidEndLayoutResize(callback) {
    return layoutResize.onDidEndLayoutResize(callback);
  }

  /**
   * @public
   * @status extended
   *
   * Declare that a drag which resizes editors has begun — a pane divider, a
   * dock handle, a panel's own resize grip, a gutter's width handle.
   *
   * Start a drag before resizing panes in response to pointer movement.
   * It includes a {@link #beginLayoutResize} session so views can defer
   * work such as line wrapping and page rendering until the drag ends.
   * One-shot layout changes need no session.
   *
   * Embedded surfaces in the focused presentation temporarily stop taking mouse
   * events until the drag ends. Resize handles should also prevent the primary
   * mousedown's default focus change so the current editor or frame keeps focus.
   *
   * @returns {Disposable} on which `.dispose()` ends the drag. It is safe to
   *   call more than once, which these gestures usually need: a mouseup, a
   *   mousemove that finds no button held any more, a teardown mid-drag.
   * @category Layout
   */
  beginLayoutDrag() {
    const document = this.getFocusedWindow()?.getDocument() ?? this.getMainWindow()?.getDocument();
    return layoutDrag.beginLayoutDrag(document);
  }

  /**
   * @category Panels
   */

  /**
   * @public
   * @status essential
   *
   * Get an `Array` of all the panel items at the bottom of the editor window.
   * @returns {Array<Panel>} The panels in this main-window location.
   */
  getBottomPanels() {
    return this.getPanels("bottom");
  }

  /**
   * @public
   * @status essential
   *
   * Adds a panel item to the bottom of the editor window.
   *
   * @param {Object} options
   * @param {*} options.item - Your panel content. It can be DOM element, a jQuery element, or a model with a view registered via {@link ViewRegistry#addViewProvider}. We recommend the latter. See {@link ViewRegistry#addViewProvider} for more information.
   * @param {Boolean} [options.visible] - false if you want the panel to initially be hidden (default: true)
   * @param {Number} [options.priority] - Determines stacking order. Lower priority items are forced closer to the edges of the window. (default: 100)
   * @returns {Panel}
   */
  addBottomPanel(options) {
    return this.addPanel("bottom", options);
  }

  /**
   * @public
   * @status essential
   *
   * Get an `Array` of all the panel items to the left of the editor window.
   * @returns {Array<Panel>} The panels in this main-window location.
   */
  getLeftPanels() {
    return this.getPanels("left");
  }

  /**
   * @public
   * @status essential
   *
   * Adds a panel item to the left of the editor window.
   *
   * @param {Object} options
   * @param {*} options.item - Your panel content. It can be DOM element, a jQuery element, or a model with a view registered via {@link ViewRegistry#addViewProvider}. We recommend the latter. See {@link ViewRegistry#addViewProvider} for more information.
   * @param {Boolean} [options.visible] - false if you want the panel to initially be hidden (default: true)
   * @param {Number} [options.priority] - Determines stacking order. Lower priority items are forced closer to the edges of the window. (default: 100)
   * @returns {Panel}
   */
  addLeftPanel(options) {
    return this.addPanel("left", options);
  }

  /**
   * @public
   * @status essential
   *
   * Get an `Array` of all the panel items to the right of the editor window.
   * @returns {Array<Panel>} The panels in this main-window location.
   */
  getRightPanels() {
    return this.getPanels("right");
  }

  /**
   * @public
   * @status essential
   *
   * Adds a panel item to the right of the editor window.
   *
   * @param {Object} options
   * @param {*} options.item - Your panel content. It can be DOM element, a jQuery element, or a model with a view registered via {@link ViewRegistry#addViewProvider}. We recommend the latter. See {@link ViewRegistry#addViewProvider} for more information.
   * @param {Boolean} [options.visible] - false if you want the panel to initially be hidden (default: true)
   * @param {Number} [options.priority] - Determines stacking order. Lower priority items are forced closer to the edges of the window. (default: 100)
   * @returns {Panel}
   */
  addRightPanel(options) {
    return this.addPanel("right", options);
  }

  /**
   * @public
   * @status essential
   *
   * Get an `Array` of all the panel items at the top of the editor window.
   * @returns {Array<Panel>} The panels in this main-window location.
   */
  getTopPanels() {
    return this.getPanels("top");
  }

  /**
   * @public
   * @status essential
   *
   * Adds a panel item to the top of the editor window above the tabs.
   *
   * @param {Object} options
   * @param {*} options.item - Your panel content. It can be DOM element, a jQuery element, or a model with a view registered via {@link ViewRegistry#addViewProvider}. We recommend the latter. See {@link ViewRegistry#addViewProvider} for more information.
   * @param {Boolean} [options.visible] - false if you want the panel to initially be hidden (default: true)
   * @param {Number} [options.priority] - Determines stacking order. Lower priority items are forced closer to the edges of the window. (default: 100)
   * @returns {Panel}
   */
  addTopPanel(options) {
    return this.addPanel("top", options);
  }

  /**
   * @public
   * @status essential
   *
   * Get an `Array` of all the panel items in the header.
   * @returns {Array<Panel>} The panels in this main-window location.
   */
  getHeaderPanels() {
    return this.getPanels("header");
  }

  /**
   * @public
   * @status essential
   *
   * Adds a panel item to the header.
   *
   * @param {Object} options
   * @param {*} options.item - Your panel content. It can be DOM element, a jQuery element, or a model with a view registered via {@link ViewRegistry#addViewProvider}. We recommend the latter. See {@link ViewRegistry#addViewProvider} for more information.
   * @param {Boolean} [options.visible] - false if you want the panel to initially be hidden (default: true)
   * @param {Number} [options.priority] - Determines stacking order. Lower priority items are forced closer to the edges of the window. (default: 100)
   * @returns {Panel}
   */
  addHeaderPanel(options) {
    return this.addPanel("header", options);
  }

  /**
   * @public
   * @status essential
   *
   * Get an `Array` of all the panel items in the footer.
   * @returns {Array<Panel>} The panels in this main-window location.
   */
  getFooterPanels() {
    return this.getPanels("footer");
  }

  /**
   * @public
   * @status essential
   *
   * Adds a panel item to the footer.
   *
   * @param {Object} options
   * @param {*} options.item - Your panel content. It can be DOM element, a jQuery element, or a model with a view registered via {@link ViewRegistry#addViewProvider}. We recommend the latter. See {@link ViewRegistry#addViewProvider} for more information.
   * @param {Boolean} [options.visible] - false if you want the panel to initially be hidden (default: true)
   * @param {Number} [options.priority] - Determines stacking order. Lower priority items are forced closer to the edges of the window. (default: 100)
   * @returns {Panel}
   */
  addFooterPanel(options) {
    return this.addPanel("footer", options);
  }

  /**
   * @public
   * @status essential
   *
   * Get an `Array` of all the modal panel items
   * @returns {Array<Panel>} The panels in this main-window location.
   */
  getModalPanels() {
    return this.getPanels("modal");
  }

  /**
   * @public
   * @status essential
   *
   * Adds a panel item as a modal dialog.
   *
   * @param {Object} options
   * @param {*} options.item - Your panel content. It can be a DOM element, a jQuery element, or a model with a view registered via {@link ViewRegistry#addViewProvider}. We recommend the model option. See {@link ViewRegistry#addViewProvider} for more information.
   * @param {EditorWindow} [options.window] - The explicit presentation; defaults to the main window.
   * @param {Boolean} [options.visible] - false if you want the panel to initially be hidden (default: true)
   * @param {Number} [options.priority] - Determines stacking order. Lower priority items are forced closer to the edges of the window. (default: 100)
   * @param {Boolean|Element} [options.autoFocus] - true if you want modal focus managed for you by Lumine. Lumine will automatically focus on this element or your modal panel's first tabbable element when the modal opens and will restore the previously selected element when the modal closes. Lumine will also automatically restrict user tab focus within your modal while it is open. (default: false)
   * @param {Boolean} [options.restoreFocus] - false if you want to manage focus restoration yourself. By default, when a modal panel is hidden, focus returns to the element that was focused before the modal opened — or, for chained modals, before the first modal in the chain opened. (default: true)
   * @param {Boolean|Function} [options.dismissOnBlur=false] - Hide after an outside click or same-document focus departure. A synchronous predicate must return true to permit dismissal. Window blur and owned menus preserve the panel. Enabling this option defaults autoFocus to true unless explicitly disabled.
   * @param {String} [options.crumb] - the label this panel carries on the modal breadcrumb trail. Used when the panel is shown as a flow step without an explicit label — `panel.show({crumb: true})` — and when a step shown on top of this panel adopts it as the trail root. See {@link Panel#show}.
   * @returns {Panel}
   */
  addModalPanel(options = {}) {
    if (options.window) return options.window.addModalPanel(options);
    return this.addPanel("modal", options);
  }

  /**
   * @public
   * @status essential
   *
   * Find the panel displaying a given item.
   *
   * @param {*} item - Item the panel contains
   * @returns {Panel|null} associated with the given item. Returns `null` when the item has no panel.
   */
  panelForItem(item) {
    for (let location in this.panelContainers) {
      const container = this.panelContainers[location];
      const panel = container.panelForItem(item);
      if (panel != null) {
        return panel;
      }
    }
    return null;
  }

  getPanels(location) {
    return this.panelContainers[location].getPanels();
  }

  addPanel(location, options) {
    if (options == null) {
      options = {};
    }
    const panel = new Panel(options, this.viewRegistry);
    if (location === "modal") {
      panel.flowKeeper = this.getModalFlow();
    } else if (panel.crumb != null) {
      throw new TypeError("The crumb option is only supported on modal panels");
    }
    return this.panelContainers[location].addPanel(panel);
  }

  /**
   * @category Searching and Replacing
   */

  /**
   * @public
   * @status public
   *
   * Performs a search across all files in the workspace as they exist on disk.
   * Open text buffers are not searched.
   *
   *
   *
   * #### Caveats
   *
   * When a project has multiple roots and no literal scopes, the patterns in
   * `options.paths` may opt into or out of specific roots.
   *
   * For instance: when only one root is present, `'foo/bar.js'` is construed
   * as a glob meant to match `<root>/foo/bar.js`; when multiple roots are
   * present and at least one project root has a base directory name of `foo`,
   * then `foo/bar.js` is construed as a glob meant only for root `foo` and
   * meant to match `bar.js`.
   *
   * @param {RegExp} regex - to search with.
   * @param {Object} [options]
   * @param {Array<String>} [options.paths] - Glob patterns to search within. With `pathScopes`, these filter files within the specified folders.
   * @param {Object} [options.pathScope] - Use the built-in searcher for one literal folder, overriding `paths`. A missing folder or unavailable root yields no results.
   * @param {String} options.pathScope.kind - Must be `"literal-directory"`.
   * @param {String} options.pathScope.rootPath - The absolute path of a current project root.
   * @param {String} options.pathScope.relativePath - The literal folder path relative to `rootPath`. Use an empty string to search the root itself.
   * @param {Array<Object>} [options.pathScopes] - Literal folder descriptors with the same fields as `pathScope`. Searches their union with the built-in searcher, overriding `pathScope` when both are supplied. Missing or invalid folders contribute no results.
   * @param {Array<String>} [options.ignoredNames] - an `Array` of additional `String` globs to exclude.
   * @param {Boolean} options.useCoreIgnoredNames - whether to include `core.ignoredNames`; defaults to `true`.
   * @param {Boolean} options.excludeVcsIgnoredPaths - whether to honor VCS ignore files. Defaults to `core.excludeVcsIgnoredPaths`.
   * @param {Function} [options.onPathsSearched] - to be periodically called with number of paths searched.
   * @param {Number} options.leadingContextLineCount - default `0`; The number of lines before the matched line to include in the results object.
   * @param {Number} options.trailingContextLineCount - default `0`; The number of lines after the matched line to include in the results object.
   * @param {Boolean} [options.prepareReplacement] - Have the built-in searcher capture file revisions and matches for `replaceSearchResults`.
   * @param {Function} iterator - callback on each file found.
   * @returns {Promise} with a `cancel()` method that will cancel all of the underlying searches that were started as part of this scan.
   */
  scan(regex, options = {}, iterator) {
    return this.#search.scan(regex, options, iterator);
  }

  /**
   * @public
   * @status public
   *
   * Performs a replace across all the specified files in the project on disk.
   * Open text buffers receive the disk edits and retain nonoverlapping unsaved
   * changes. Different overlapping edits leave the buffer conflicted. Buffer-only matches
   * are not replaced, and unsaved changes are not written to disk.
   *
   * @param {RegExp} regex - A `RegExp` to search with.
   * @param {String} replacementText - to replace all matches of regex with.
   * @param {Array<String>} filePaths - An `Array` of file path strings to run the replace on.
   * @param {Function} iterator - A `Function` callback on each file with replacements:
   * @param {Object} iterator.options - with keys `filePath` and `replacements`.
   * @returns {Promise<void>}
   */
  replace(regex, replacementText, filePaths, iterator) {
    return this.#search.replace(regex, replacementText, filePaths, iterator);
  }

  /**
   * @public
   * @status public
   *
   * Replaces the exact matches from a completed `scan` with
   * `prepareReplacement: true`. Each file is verified and published atomically.
   * Open text buffers receive the disk edits and retain unsaved changes as with
   * `replace`.
   *
   * @param {String} replacementText - A replacement string with ECMAScript substitutions.
   * @param {Array<Object>} results - The original result objects from the scan callback.
   * @param {Function} iterator - Called with `{filePath, replacements}` or `(null, error)` per file.
   * @returns {Promise<void>}
   */
  replaceSearchResults(replacementText, results, iterator) {
    return this.#search.replaceSearchResults(replacementText, results, iterator);
  }

  async checkoutHeadRevision(editor) {
    if (editor.getPath()) {
      const checkoutHead = async () => {
        const repository = await this.project.repositoryForDirectory(
          new ProjectDirectory(editor.getDirectoryPath()),
        );
        if (repository) await repository.checkoutHeadForEditor(editor);
      };

      if (this.config.get("git.confirmCheckoutHeadRevision")) {
        const response = await this.applicationDelegate.confirm({
          message: "Confirm Checkout HEAD Revision",
          detail: `Are you sure you want to discard all changes to "${editor.getFileName()}" since the last Git commit?`,
          buttons: ["OK", "Cancel"],
        });
        if (response === 0) await checkoutHead();
      } else {
        await checkoutHead();
      }
    }
  }
};
