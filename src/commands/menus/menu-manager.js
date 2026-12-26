const path = require("path");
const { ipcRenderer } = require("electron");
const CSON = require("@lumine-code/season");
const fs = require("@lumine-code/fs-plus");
const { CompositeDisposable, Disposable, Emitter } = require("@lumine-code/event-kit");
const MenuHelpers = require("./menu-helpers");
const ContextViewManager = require("./context-view-manager");
const NativeApplicationMenu = require("./native-application-menu");
const menuLayout = require("./menu-layout");

const platformMenu = require("../../../package.json").lumineMetadata?.menu?.menu;

/**
 * @public
 * @status extended
 *
 * Provides a registry for menu items that you'd like to appear in the
 * application menu.
 *
 * An instance of this class is always available as the `lumine.menu` global.
 *
 * ## Menu Object Format
 *
 * Here is an example from Lumine's bundled
 * [tree-view](https://github.com/lumine-code/tree-view/blob/master/menus/main.json):
 *
 * ```json
 * [
 *   {
 *     "label": "View",
 *     "submenu": [
 *       {
 *         "label": "Toggle View",
 *         "submenu": [{ "label": "Tree View", "command": "tree-view:toggle" }]
 *       }
 *     ]
 *   },
 *   {
 *     "label": "Packages",
 *     "submenu": [
 *       {
 *         "label": "Tree View",
 *         "submenu": [
 *           { "label": "Focus", "command": "tree-view:toggle-focus" },
 *           { "label": "Toggle", "command": "tree-view:toggle" },
 *           { "label": "Reveal Active File", "command": "tree-view:reveal-active-file" },
 *           { "label": "Toggle Tree Side", "command": "tree-view:toggle-side" }
 *         ]
 *       }
 *     ]
 *   }
 * ]
 * ```
 *
 * A package declares its menu in a file under `menus/`, with the structure
 * above under a `menu` key:
 *
 * ```json
 * {
 *   "menu": [
 *     {
 *       "label": "View",
 *       "submenu": [
 *         {
 *           "label": "Toggle View",
 *           "submenu": [{ "label": "Tree View", "command": "tree-view:toggle" }]
 *         }
 *       ]
 *     }
 *   ]
 * }
 * ```
 *
 * See {@link #add} for more information about adding menus directly.
 */
module.exports = class MenuManager {
  #nativeMenu;
  #packageMenusNeedSort = false;

  constructor({
    resourcePath,
    keymapManager,
    packageManager,
    commandRegistry,
    platform = process.platform,
  }) {
    this.resourcePath = resourcePath;
    this.keymapManager = keymapManager;
    this.packageManager = packageManager;
    this.commandRegistry = commandRegistry;
    this.platform = platform;
    this.updateTransactionDepth = 0;
    this.updateRequested = false;
    this.disposables = new CompositeDisposable();
    this.emitter = new Emitter();
    this.contextViewManager = null;
    this.contextViewManagers = new Map();
    this.#nativeMenu = new NativeApplicationMenu({
      keymapManager,
      commandRegistry,
      isSupported: () => this.platform === "darwin",
      getTemplate: () => this.getTemplate(),
      publish: (template) => this.sendToBrowserProcess(template),
    });
    this.template = [];
    // Paths of the submenus declared by core. Keep their positions when the
    // last contributing package deactivates. See {@link MenuHelpers.unmerge}.
    this.structuralIds = new Set();
    this.coreLayouts = new Map();
    this.disposables.add(
      this.keymapManager.onDidLoadBundledKeymaps(() => this.loadPlatformItems()),
      this.packageManager.onDidActivateInitialPackages(() => this.sortPackageMenus()),
    );
    // A package activated after startup — for example after being installed or
    // re-enabled — has already contributed its menus by the time this fires,
    // so the shared package contribution lists can be put back in order.
    this.disposables.add(this.packageManager.onDidActivatePackage(() => this.sortPackageMenus()));
  }

  initialize({ resourcePath }) {
    this.resourcePath = resourcePath;
    this.ensureContextViewManager();
    this.disposables.add(this.keymapManager.onDidReloadKeymap(() => this.update()));
    this.disposables.add(this.keymapManager.onDidUnloadKeymap(() => this.update()));
    this.update();
    this.#nativeMenu.initialize();
  }

  destroy() {
    this.#nativeMenu.destroy();
    this.disposables.dispose();
    for (const manager of this.contextViewManagers.values()) manager.destroy();
    this.contextViewManagers.clear();
    this.contextViewManager = null;
    this.emitter.dispose();
  }

  /**
   * @category Event Subscription
   */

  /**
   * @public
   * @status public
   *
   * Invoke `callback` whenever the canonical application-menu template or the
   * key bindings displayed beside its commands change.
   *
   * @param {Function} callback
   * @returns {Disposable}
   */
  onDidChange(callback) {
    return this.emitter.on("did-change", callback);
  }

  getTemplate() {
    // menuLayout creates fresh rows and submenu arrays. Keep that copy and
    // detach only the nested data it shares with the registration.
    const items = restoreCoreLayout(this.template, this.coreLayouts);
    const template = menuLayout(items, { platform: this.platform });
    detachItemData(template);
    return template;
  }

  ensureContextViewManager(document = globalThis.document) {
    let manager = this.contextViewManagers.get(document);
    if (!manager) {
      manager = new ContextViewManager({ document });
      this.contextViewManagers.set(document, manager);
    }
    if (document === globalThis.document) this.contextViewManager = manager;
    return manager;
  }

  releaseDocument(document) {
    this.contextViewManagers.get(document)?.destroy();
    this.contextViewManagers.delete(document);
    this.#nativeMenu.releaseDocument(document);
  }

  attachWorkspace(workspace) {
    this.#nativeMenu.attachWorkspace(workspace);
  }

  beginNativeMenu(document) {
    this.#nativeMenu.begin(document);
  }

  endNativeMenu() {
    this.#nativeMenu.end();
  }

  dispatchNativeMenuCommand(command, detail, options, document) {
    return this.#nativeMenu.dispatch(command, detail, options, document);
  }

  /**
   * @category Creating Menu Controls
   */

  /**
   * @public
   * @status public
   *
   * Create an HTML application-menu bar bound to this manager's live template.
   *
   * @param {Object} [options]
   * @param {Boolean} [options.autoHide=false] - Show the menu bar only while it has focus.
   * @param {Boolean} [options.altGivesFocus=true] - Give the menu bar focus when Alt is pressed alone.
   * @param {Document} [options.document] - The document that owns the menu bar; defaults to the workspace document.
   * @returns {Object} a disposable menu-bar controller and its `element`.
   */
  createMenuBar(options = {}) {
    const MenuBarView = require("./menu-bar-view");
    this.ensureContextViewManager(options.document);
    return new MenuBarView(this, options);
  }

  /**
   * @public
   * @status public
   *
   * Show a theme-aware HTML command menu at an element, pointer event, or rect.
   *
   * @param {Object} [options]
   * @param {Array<Object>} options.template - The menu items to display.
   * @param {Element} [options.target] - The element that receives selected commands.
   * @param {Element|MouseEvent|Object} [options.anchor] - The element, pointer event, or rectangle used for popup positioning.
   * @param {String} [options.placement] - Popup placement relative to the anchor.
   * @param {String} [options.alignment] - Popup alignment along the anchor.
   * @param {Boolean} [options.autoSelectFirstItem=false] - Select the first enabled menu item when the popup opens.
   * @returns {Object} a disposable popup controller.
   */
  showPopup(options = {}) {
    const { showMenuPopup } = require("./menu-view");
    const document =
      options.target?.ownerDocument ??
      options.anchor?.ownerDocument ??
      options.anchor?.target?.ownerDocument ??
      globalThis.document;
    return showMenuPopup(this.ensureContextViewManager(document), options);
  }

  /**
   * @public
   * @status public
   *
   * Create a theme-aware single-choice control with an HTML listbox popup.
   *
   * @param {Object} [options]
   * @param {Array<*>} [options.items=[]] - Values or objects with `value`, `label`, and optional `disabled` fields.
   * @param {*} [options.value] - The selected value; defaults to the first enabled item when unmatched.
   * @param {Boolean} [options.disabled=false] - Disable the control.
   * @param {String} [options.className] - Additional CSS classes for the control.
   * @param {String} [options.id] - The control element ID; generated when omitted.
   * @param {String} [options.ariaLabel] - An accessible label for the control.
   * @returns {Object} a disposable select-box controller and its `element`.
   */
  createSelectBox(options = {}) {
    const SelectBoxView = require("../../ui/lists/select-box-view");
    this.ensureContextViewManager();
    return new SelectBoxView(this, options);
  }

  /**
   * @category Managing Application Menu
   */

  /**
   * @public
   * @status public
   *
   * Adds the given items to the application menu.
   *
   * ## Examples
   * ```javascript
   *   lumine.menu.add([
   *     {
   *       label: 'Hello',
   *       submenu : [{label: 'World!', id: 'World!', command: 'hello:world'}]
   *     }
   *   ]);
   * ```
   *
   * @param {Array<Object>} items - An `Array` of menu item `Objects` containing the keys:
   * @param {String} items.label - The `String` menu label.
   * @param {String} items.mnemonic - Optional ASCII letter in the base label. Windows and Linux mark its first occurrence, ignoring case. The base label still identifies the item.
   * @param {String} items.type - Use `checkbox` for an independent option, `radio` for an exclusive option, or `separator` for a divider. Ordinary actions need no choice type.
   * @param {Boolean|String|Function} items.checked - Explicit persistent state, or a synchronous `({target, detail})` callback. A checkbox may use `mixed`; otherwise return a Boolean. Omit to inherit the command's scoped state.
   * @param {Array} items.submenu - An optional `Array` of sub menu items.
   * @param {String} items.command - An optional `String` command to trigger when the item is clicked.
   * @param {String} items.scope - An optional CSS selector that must match the command target or an ancestor.
   * @param {String} items.commandTarget - `focus` or `context`; application-menu rows use the focus captured before opening.
   * @param {String} items.group - An optional group declared by the containing core menu; defaults to its extensions group.
   * @param {Number} items.order - An optional position within the group; items without a position follow ordered items.
   * @param {Array<String>} items.groupOrder - The ordered group names for a submenu the caller owns.
   * @param {String} items.sortBy - Set to `label` for an alphabetical list of surfaces; omit for an authored action sequence.
   * @param {String} items.id - (internal) A `String` containing the menu item's id.
   * @returns {Disposable} on which `.dispose()` can be called to remove the added menu items.
   */
  add(items) {
    const registered = [];
    for (const item of items) {
      if (item.label == null) continue;
      registered.push(this.merge(this.template, item));
    }
    this.update();
    return new Disposable(() => this.remove(registered));
  }

  remove(items) {
    for (let i = 0; i < items.length; i++) {
      const item = items[i];
      this.unmerge(this.template, item);
    }
    return this.update();
  }

  clear() {
    this.template = [];
    this.#packageMenusNeedSort = false;
    return this.update();
  }

  prepareNativeTemplate(target) {
    return this.#nativeMenu.prepareTemplate(target);
  }

  /**
   * @public
   * @status public
   *
   * Refreshes the currently visible menu.
   */
  update() {
    if (this.updateTransactionDepth > 0) {
      this.updateRequested = true;
      return;
    }
    if (this.emitter.listenerCountForEventName("did-change") > 0) {
      this.emitter.emit("did-change", this.getTemplate());
    }
    this.scheduleNativeUpdate();
  }

  /** @private Coalesce bulk lifecycle notifications while keeping template reads current. */
  async transactAsync(callback) {
    this.updateTransactionDepth++;
    try {
      return await callback();
    } finally {
      this.updateTransactionDepth--;
      if (this.updateTransactionDepth === 0 && this.updateRequested) {
        this.updateRequested = false;
        this.update();
      }
    }
  }

  scheduleNativeUpdate() {
    this.#nativeMenu.scheduleUpdate();
  }

  loadPlatformItems() {
    let menu;
    if (platformMenu != null) {
      menu = platformMenu;
    } else {
      const menusDirPath = path.join(this.resourcePath, "menus");
      const platformMenuPath = fs.resolve(menusDirPath, process.platform, ["json", "jsonc"]);
      ({ menu } = CSON.readFileSync(platformMenuPath));
    }
    const rememberSubmenus = (items, layouts, parentPath = []) => {
      for (const item of items) {
        if (item.type === "separator") continue;
        const id = item.id ?? MenuHelpers.normalizeLabel(item.label);
        const itemPath = [...parentPath, id];
        const layout = {};
        for (const key of MenuHelpers.LAYOUT_KEYS) {
          if (Object.hasOwn(item, key)) layout[key] = item[key];
        }
        layouts.set(id, layout);
        if (item.submenu) {
          this.structuralIds.add(itemPath.join("/"));
          layout.children = new Map();
          rememberSubmenus(item.submenu, layout.children, itemPath);
        }
      }
    };
    rememberSubmenus(menu, this.coreLayouts);
    return this.add(menu);
  }

  // Merges an item in a submenu aware way such that new items are always
  // appended to the bottom of existing menus where possible.
  merge(menu, item) {
    this.#packageMenusNeedSort = true;
    return MenuHelpers.addApplicationItem(menu, item);
  }

  unmerge(menu, item) {
    this.#packageMenusNeedSort = true;
    MenuHelpers.unmerge(menu, item, this.structuralIds);
  }

  sendToBrowserProcess(template) {
    if (this.platform !== "darwin") return;
    if (global.lumine?.isDestroying || global.lumine?.unloading) return;
    void ipcRenderer.invoke("lumine:window", "updateApplicationMenu", template).catch((error) => {
      // The main process can unregister the window between this asynchronous
      // invocation leaving the renderer and its handler running. That race
      // is expected only during teardown; active-window failures still need
      // to remain visible.
      if (global.lumine?.isDestroying || global.lumine?.unloading) return;
      console.error(error);
    });
  }

  sortPackagesMenu() {
    if (this.#sortPackagesMenu()) return this.update();
  }

  #sortPackagesMenu() {
    const packagesMenu = this.template.find(
      ({ id }) => MenuHelpers.normalizeLabel(id) === "Packages",
    );
    if (!(packagesMenu && packagesMenu.submenu != null)) {
      return false;
    }
    // The platform file declares its own items and ends them with a separator;
    // everything past that separator is a package's contribution and is the
    // only part that sorts. Sorting the whole array would move the core items,
    // and a comparator that answers 0 for a separator is not a total order, so
    // the outcome would depend on the sort algorithm rather than on the menu.
    // Packages never add a separator to a core menu, so the last separator here
    // is always the platform file's.
    const start = packagesMenu.submenu.findLastIndex(({ type }) => type === "separator") + 1;
    const sorted = packagesMenu.submenu
      .slice(start)
      .sort((item1, item2) =>
        (MenuHelpers.normalizeLabel(item1.label) || "").localeCompare(
          MenuHelpers.normalizeLabel(item2.label) || "",
        ),
      );
    packagesMenu.submenu.splice(start, sorted.length, ...sorted);
    return true;
  }

  sortPackageMenus() {
    // Grammars and command-only packages activate too. Only changes to the
    // menu registry can leave these shared lists out of order.
    if (!this.#packageMenusNeedSort) return;
    this.#packageMenusNeedSort = false;
    this.#sortPackagesMenu();
    const viewMenu = this.template.find(({ id }) => id === "View");
    for (const id of ["Toggle View", "Open or Focus View", "Editor"]) {
      const section = viewMenu?.submenu?.find((item) => item.id === id);
      section?.submenu?.sort((left, right) =>
        (MenuHelpers.normalizeLabel(left.label) || "").localeCompare(
          MenuHelpers.normalizeLabel(right.label) || "",
        ),
      );
    }
    return this.update();
  }
};

// Descend only through core-owned paths. A package can share a label at
// another depth without inheriting a layout or paying for a serialized path.
function restoreCoreLayout(items, layouts) {
  if (!layouts?.size) return items;
  return items.map((item) => {
    if (item.type === "separator") return item;
    const layout = layouts.get(item.id ?? MenuHelpers.normalizeLabel(item.label));
    if (!layout) return item;
    const copy = { ...item };
    for (const key of MenuHelpers.LAYOUT_KEYS) {
      if (Object.hasOwn(layout, key)) copy[key] = layout[key];
      else delete copy[key];
    }
    if (item.submenu) copy.submenu = restoreCoreLayout(item.submenu, layout.children);
    return copy;
  });
}

function detachItemData(items) {
  for (const item of items) {
    for (const key of Object.keys(item)) {
      const value = item[key];
      if (!value || typeof value !== "object") continue;
      if (key === "submenu" && Array.isArray(value)) detachItemData(value);
      else item[key] = MenuHelpers.copyMenuData(value);
    }
  }
}
