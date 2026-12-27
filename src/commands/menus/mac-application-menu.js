const { Menu } = require("electron");
const { isDeepStrictEqual } = require("node:util");
const { formatKeystroke } = require("../presentation/labels");
const MenuHelpers = require("./menu-helpers");

/**
 * Presents Lumine's application menu in the macOS system menu bar.
 *
 * Windows and Linux render the same logical template in the editor window. The
 * main-process presenter exists only for macOS integration such as Services,
 * Window, Help, Hide, and Quit.
 *
 * @private
 */
module.exports = class MacApplicationMenu {
  constructor(version) {
    this.version = version;
    this.windows = new Set();
    this.windowTemplates = new WeakMap();
    this.menuOpen = false;
    this.menuSource = null;
    this.menuWindow = null;
    this.menuPresentationId = null;
    this.pendingTemplate = null;
    this.setActiveTemplate(this.getDefaultTemplate());
  }

  /**
   * Replace the system menu template associated with a BrowserWindow.
   */
  update(window, template) {
    // Keep the renderer data separate from the window-bound click handlers.
    // Translating first would give every repeated publication new callbacks.
    if (isDeepStrictEqual(template, this.windowTemplates.get(window))) return;
    const snapshot = MenuHelpers.copyMenuData(template);
    this.windowTemplates.set(window, snapshot);
    if (window === this.lastFocusedWindow) this.setActiveTemplate(snapshot, window);
  }

  setActiveTemplate(template, window) {
    // Cocoa keeps the installed menu until its tracking session ends. Keep
    // observing that same menu and apply the newest template once it closes.
    if (this.menuOpen) {
      this.pendingTemplate = { template, window };
      return;
    }
    // A queued update can return to the installed template before tracking
    // ends. Identical menus from different windows still need their own owner.
    if (window === this.activeWindow && isDeepStrictEqual(template, this.activeSource)) return;
    this.activeWindow = window;
    this.activeSource = template;
    if (window) {
      template = this.translateTemplate(MenuHelpers.copyMenuData(template), window);
      this.substituteVersion(template);
    }

    // Electron installs the replacement in the default Cocoa run loop mode.
    // Until then the previous menu can reopen while moving across the menu
    // bar, so leave its visibility hooks alive with its native lifetime.
    this.activeTemplate = template;
    const menu = Menu.buildFromTemplate(MenuHelpers.copyMenuData(template));
    this.menu = menu;
    menu.on("menu-will-show", () => this.setMenuOpen(true, menu));
    menu.on("menu-will-close", () => this.setMenuOpen(false, menu));
    Menu.setApplicationMenu(menu);
  }

  setMenuOpen(open, source) {
    // The root Cocoa controller also reports submenu openings, while closing
    // a nested submenu leaves the application menu's tracking session alive.
    if (open) this.menuSource = source;
    else if (source && source !== this.menuSource) return;
    if (open === this.menuOpen) return;
    this.menuOpen = open;
    if (!open) this.menuSource = null;
    const window = open ? this.lastFocusedWindow : this.menuWindow;
    if (open) {
      const owner = global.lumineApplication?.lumineWindowForBrowserWindow?.(window);
      this.menuPresentationId = owner?.auxiliaryWindowBroker?.getFocusedRecord()?.id ?? owner?.id;
    }
    const windowId = this.menuPresentationId;
    this.menuWindow = open ? window : null;
    const contents = window?.webContents;
    if (contents && !window.isDestroyed?.() && !contents.isDestroyed?.()) {
      contents.send("message", "did-change-application-menu-visibility", {
        visible: open,
        windowId,
      });
    }
    if (!open) this.menuPresentationId = null;
    if (!open && this.pendingTemplate) {
      const { template, window } = this.pendingTemplate;
      this.pendingTemplate = null;
      this.setActiveTemplate(template, window);
    }
  }

  addWindow(window) {
    this.windows.add(window);
    if (this.lastFocusedWindow == null) this.lastFocusedWindow = window;

    const focusHandler = () => {
      this.focusWindow(window);
    };

    window.on("focus", focusHandler);
    window.once("closed", () => {
      if (window === this.menuWindow) this.setMenuOpen(false);
      this.windows.delete(window);
      this.windowTemplates.delete(window);
      window.removeListener("focus", focusHandler);

      if (window === this.lastFocusedWindow) {
        this.lastFocusedWindow =
          [...this.windows].find((candidate) => candidate.isFocused?.()) ||
          this.windows.values().next().value ||
          null;
        const template = this.windowTemplates.get(this.lastFocusedWindow);
        if (template) this.setActiveTemplate(template, this.lastFocusedWindow);
      }

      if (this.windows.size === 0) this.enableWindowSpecificItems(false);
    });

    this.enableWindowSpecificItems(true);
  }

  focusWindow(window) {
    this.lastFocusedWindow = window;
    const template = this.windowTemplates.get(window);
    if (template) this.setActiveTemplate(template, window);
  }

  flattenMenuTemplate(template) {
    const items = [];
    for (const item of template) {
      items.push(item);
      if (item.submenu) items.push(...this.flattenMenuTemplate(item.submenu));
    }
    return items;
  }

  enableWindowSpecificItems(enable) {
    const visit = (menu, template) => {
      for (let index = 0; index < template.length; index++) {
        const menuItem = menu.items[index];
        const templateItem = template[index];
        if (!menuItem) continue;

        if (templateItem.metadata?.windowSpecific) {
          menuItem.enabled = enable && templateItem.enabled !== false;
        }
        if (menuItem.submenu && Array.isArray(templateItem.submenu)) {
          visit(menuItem.submenu, templateItem.submenu);
        }
      }
    };

    if (this.menu && this.activeTemplate) {
      visit(this.menu, this.activeTemplate);
    }
  }

  substituteVersion(template) {
    const item = this.flattenMenuTemplate(template).find(({ label }) => label === "VERSION");
    if (item) item.label = `Version ${this.version}`;
  }

  // This menu is installed before the first renderer has supplied the complete
  // template, and remains usable after the final window closes.
  getDefaultTemplate() {
    return [
      {
        label: "App",
        submenu: [
          {
            label: "New Window",
            click: () => global.lumineApplication?.sendCommand("application:new-window"),
          },
          { type: "separator" },
          { label: "Services", role: "services", submenu: [] },
          { type: "separator" },
          { label: "Hide Lumine", role: "hide" },
          { label: "Hide Others", role: "hideOthers" },
          { label: "Show All", role: "unhide" },
          { type: "separator" },
          { label: "Quit Lumine", role: "quit" },
        ],
      },
    ];
  }

  /**
   * Add native accelerators and main-process command handlers to a renderer
   * template.
   */
  translateTemplate(template, window) {
    template.forEach((item) => {
      if (item.metadata == null) item.metadata = {};
      if (item.command) {
        // The renderer has already resolved availability and shortcut scope
        // against the original DOM target. Main receives only serializable data.
        const keystrokes = item.keystrokes;
        if (keystrokes && keystrokes.length > 0) {
          const keystroke = keystrokes[0];
          if (
            keystroke.includes(" ") ||
            item.command === "core:paste" ||
            item.command === "editor:paste-without-reformatting"
          ) {
            // Paste must reach Chromium as a keyboard event so ClipboardEvent
            // can expose custom formats.
            item.label += ` [${formatKeystroke(keystroke)}]`;
          } else {
            item.accelerator = MenuHelpers.acceleratorForKeystroke(keystroke);
          }
        }
        const options = { applicationMenu: true, scope: item.scope };
        item.click = () => {
          if (item.enabled === false) return;
          const application = global.lumineApplication;
          const owner = application.lumineWindowForBrowserWindow?.(window);
          if (window && item.metadata.windowSpecific && !owner) return;
          if (owner)
            return application.sendCommandToWindow(
              item.command,
              owner,
              item.commandDetail,
              options,
            );
          return application.sendCommand(item.command, item.commandDetail, options);
        };
        if (!/^application:/.test(item.command)) item.metadata.windowSpecific = true;
      }
      delete item.keystrokes;
      delete item.scope;
      delete item.commandTarget;
      if (item.submenu) this.translateTemplate(item.submenu, window);
    });
    return template;
  }
};
