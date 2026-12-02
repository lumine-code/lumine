const { CompositeDisposable } = require("@lumine-code/event-kit");
const MenuHelpers = require("./menu-helpers");
const { keyBindingsForTarget, resolveKeyBindingTarget } = require("./key-binding-helpers");
const changeAffectsTarget = require("./command-availability-change");

const MENU_FOCUS_SELECTOR = "lumine-context-view, [role='menubar']";

function focusTarget(document, target = document?.activeElement) {
  return MenuHelpers.normalizeCommandTarget(target, document);
}

// Renderer-side preparation and command targeting for the macOS application menu.
module.exports = class NativeApplicationMenu {
  #keymapManager;
  #commandRegistry;
  #isSupported;
  #getTemplate;
  #publish;
  #initialized = false;
  #pendingUpdate = null;
  #disposables = new CompositeDisposable();
  #documents = new Map();
  #focusedDocument = null;
  #session = null;
  #workspace;

  constructor({ keymapManager, commandRegistry, isSupported, getTemplate, publish }) {
    this.#keymapManager = keymapManager;
    this.#commandRegistry = commandRegistry;
    this.#isSupported = isSupported;
    this.#getTemplate = getTemplate;
    this.#publish = publish;
  }

  initialize() {
    if (this.#commandRegistry) {
      this.#disposables.add(
        this.#commandRegistry.onDidChange((change) => {
          const target = this.#menuTarget(this.#focusedDocument);
          if (changeAffectsTarget(change, target)) this.scheduleUpdate();
        }),
      );
    }
    this.#initialized = true;
  }

  attachWorkspace(workspace) {
    this.#workspace = workspace;
    if (!this.#isSupported()) return;
    this.#disposables.add(
      workspace.observeWindows((presentation) => this.#observeDocument(presentation.getDocument())),
    );
    this.scheduleUpdate();
  }

  destroy() {
    this.#initialized = false;
    clearTimeout(this.#pendingUpdate);
    this.#pendingUpdate = null;
    this.#disposables.dispose();
    for (const document of this.#documents.keys()) this.releaseDocument(document);
    this.#session = null;
    this.#workspace = null;
  }

  #observeDocument(document) {
    if (!document || this.#documents.has(document)) return;
    const record = { target: focusTarget(document) };
    const didFocus = (event) => {
      if (event.target.closest?.(MENU_FOCUS_SELECTOR)) return;
      record.target = focusTarget(document, event.target);
      if (
        this.#session &&
        !this.#session.open &&
        (this.#session.document !== document || this.#session.target !== record.target)
      )
        this.#session = null;
      this.#focusedDocument = document;
      this.scheduleUpdate();
    };
    const didFocusWindow = () => {
      if (this.#session && !this.#session.open && this.#session.document !== document)
        this.#session = null;
      this.#focusedDocument = document;
      this.scheduleUpdate();
    };
    const didBlurWindow = () => {
      if (!this.#session?.open) this.#session = null;
    };
    const didBlurTarget = () => {
      queueMicrotask(() => {
        if (this.#documents.get(document) !== record || !document.hasFocus() || this.#session?.open)
          return;
        const target = focusTarget(document);
        if (target?.closest?.(MENU_FOCUS_SELECTOR) || target === record.target) return;
        record.target = target;
        this.#session = null;
        this.scheduleUpdate();
      });
    };
    document.addEventListener("focusin", didFocus, true);
    document.addEventListener("focusout", didBlurTarget, true);
    const window = document.defaultView;
    window.addEventListener("focus", didFocusWindow);
    window.addEventListener("blur", didBlurWindow);
    const observer = new window.MutationObserver((mutations) => {
      if (!record.target?.isConnected) {
        record.target = focusTarget(document);
        this.scheduleUpdate();
      } else if (
        mutations.some(
          (mutation) => mutation.type === "attributes" && mutation.target.contains(record.target),
        )
      ) {
        this.scheduleUpdate();
      }
    });
    observer.observe(document.body, { attributes: true, childList: true, subtree: true });
    record.dispose = () => {
      document.removeEventListener("focusin", didFocus, true);
      document.removeEventListener("focusout", didBlurTarget, true);
      window.removeEventListener("focus", didFocusWindow);
      window.removeEventListener("blur", didBlurWindow);
      observer.disconnect();
    };
    this.#documents.set(document, record);
  }

  releaseDocument(document) {
    this.#documents.get(document)?.dispose();
    this.#documents.delete(document);
    if (this.#focusedDocument === document) this.#focusedDocument = null;
    if (this.#session?.document === document) this.#session = null;
  }

  #documentTarget(document) {
    return this.#documents.get(document)?.target ?? focusTarget(document);
  }

  #menuTarget(document) {
    if (!document) return null;
    return this.#session?.document === document
      ? this.#session.target
      : this.#documentTarget(document);
  }

  begin(document) {
    if (!document || this.#session?.open) return;
    this.#session = { document, target: this.#documentTarget(document), open: true };
  }

  end() {
    // Cocoa can deliver a selection after closing the menu.
    if (this.#session) this.#session.open = false;
  }

  dispatch(command, detail, { scope } = {}, document) {
    const target = this.#menuTarget(this.#session?.document ?? document);
    this.#session = null;
    if (!target?.isConnected || !MenuHelpers.matchesScope(target, scope)) return null;
    const commands = this.#commandRegistry ?? globalThis.lumine?.commands;
    if (!commands?.canDispatch(target, command, detail)) return null;
    return commands.dispatch(target, command, detail);
  }

  scheduleUpdate() {
    if (!this.#initialized || !this.#isSupported()) return;
    clearTimeout(this.#pendingUpdate);
    this.#pendingUpdate = setTimeout(() => {
      this.#pendingUpdate = null;
      const target = this.#session?.open
        ? this.#session.target
        : this.#documentTarget(
            this.#workspace?.getFocusedWindow()?.getDocument() ??
              this.#focusedDocument ??
              globalThis.document,
          );
      this.#publish(this.prepareTemplate(target));
    }, 1);
  }

  prepareTemplate(target) {
    const commands = this.#commandRegistry ?? globalThis.lumine?.commands;
    const bindingsByTarget = new Map();
    const keystrokesForTarget = (bindingTarget) => {
      if (bindingsByTarget.has(bindingTarget)) return bindingsByTarget.get(bindingTarget);
      const byCommand = new Map();
      for (const binding of keyBindingsForTarget(this.#keymapManager, bindingTarget)) {
        if (/^alt-(shift-)?.$/.test(binding.keystrokes)) continue;
        const keystrokes = byCommand.get(binding.command) ?? [];
        keystrokes.push(binding.keystrokes);
        byCommand.set(binding.command, keystrokes);
      }
      bindingsByTarget.set(bindingTarget, byCommand);
      return byCommand;
    };

    const prepare = (items) =>
      items.map((item) => {
        if (item.submenu) item.submenu = prepare(item.submenu);
        // The main process handles Electron roles and application commands.
        const native = item.role || /^application:/.test(item.command ?? "");
        const state = MenuHelpers.menuItemState(item, target, commands);
        if (state) {
          item.type = state.type;
          item.checked = state.checked === true;
          if (state.checked === "mixed") item.label = `${item.label} (Mixed)`;
        } else {
          delete item.checked;
          if (Array.isArray(item.submenu) && ["checkbox", "radio"].includes(item.type))
            delete item.type;
        }
        item.enabled = MenuHelpers.isMenuItemEnabled(
          native ? { ...item, command: undefined } : item,
          target,
          commands,
        );
        // Cocoa populates role-owned menus such as Services after this snapshot.
        if (Array.isArray(item.submenu) && !item.role) {
          item.enabled &&= item.submenu.some(
            (child) => child.type !== "separator" && child.visible !== false && child.enabled,
          );
        }
        const bindingCommand = MenuHelpers.keyBindingCommandForMenuItem(item);
        const bindingTarget = resolveKeyBindingTarget(item.keyBindingTarget, target, target);
        item.keystrokes =
          bindingCommand && bindingTarget && item.enabled
            ? [...(keystrokesForTarget(bindingTarget).get(bindingCommand) ?? [])]
            : [];
        // Resolve DOM elements and functions before crossing the IPC boundary.
        delete item.keyBindingTarget;
        delete item.keyBindingCommand;
        return item;
      });
    return prepare(this.#getTemplate());
  }
};
