const { CompositeDisposable, Emitter } = require("@lumine-code/event-kit");
const AnimationFrame = require("../../ui/animation-frame");
const { parseMnemonic, renderMnemonic } = require("./menu-view");

module.exports = class MenuBarView {
  constructor(
    menuManager,
    { autoHide = false, altGivesFocus = true, document: domDocument = globalThis.document } = {},
  ) {
    this.menuManager = menuManager;
    this.document = domDocument;
    this.window = domDocument.defaultView;
    this.autoHide = Boolean(autoHide);
    this.altGivesFocus = altGivesFocus !== false;
    this.maxWidth = Infinity;
    this.buttons = [];
    this.overflowTemplates = [];
    this.pendingUpdate = false;
    this.popup = null;
    this.activeButton = null;
    this.previousFocus = null;
    this.focusOutFrame = new AnimationFrame();
    this.temporarilyVisible = false;
    this.altKeyDown = false;
    this.altPressedAlone = false;
    this.destroyed = false;
    this.emitter = new Emitter();
    this.subscriptions = new CompositeDisposable();
    this.element = this.document.createElement("div");
    this.element.classList.add("app-menu");
    this.element.setAttribute("role", "menubar");
    this.element.tabIndex = -1;
    this.overflowButton = this.createButton({ label: "…", submenu: [] }, { overflow: true });
    this.overflowButton.element.classList.add("overflow-menu-label", "overflowed");
    this.overflowButton.element.setAttribute("aria-label", "More application menus");
    this.element.appendChild(this.overflowButton.element);
    this.boundKeyDown = (event) => this.onKeyDown(event);
    this.boundKeyUp = (event) => this.onKeyUp(event);
    this.boundWheel = (event) => this.onWheel(event);
    this.boundMouseDown = () => this.onMouseDown();
    this.boundFocusOut = (event) => this.onFocusOut(event);
    this.boundWindowBlur = () => this.onWindowBlur();
    this.boundWindowClick = (event) => this.onWindowClick(event);
    this.boundCaptionMouseDown = () => this.blur();
    // Observe Alt usage before an embedded surface consumes its keyboard or
    // pointer events. Only a standalone Alt press should focus the menu.
    this.document.body.addEventListener("keydown", this.boundKeyDown, true);
    this.document.body.addEventListener("keyup", this.boundKeyUp, true);
    this.window.addEventListener("wheel", this.boundWheel, { capture: true, passive: true });
    this.window.addEventListener("mousedown", this.boundMouseDown, {
      capture: true,
      passive: true,
    });
    this.window.addEventListener("blur", this.boundWindowBlur);
    this.window.addEventListener("click", this.boundWindowClick);
    this.window.addEventListener("lumine:native-caption-mousedown", this.boundCaptionMouseDown);
    this.element.addEventListener("focusout", this.boundFocusOut);
    this.subscriptions.add(menuManager.onDidChange(() => this.scheduleUpdate()));
    this.renderTemplate();
    this.syncAutoHide();
  }

  onDidChangeLayout(callback) {
    return this.emitter.on("did-change-layout", callback);
  }

  currentTemplate() {
    return this.menuManager.getTemplate();
  }

  scheduleUpdate() {
    if (this.popup || this.element.contains(this.document.activeElement)) {
      this.pendingUpdate = true;
      return;
    }
    this.renderTemplate();
  }

  applyPendingUpdate() {
    if (!this.pendingUpdate || this.popup || this.element.contains(this.document.activeElement))
      return;
    this.pendingUpdate = false;
    this.renderTemplate();
  }

  renderTemplate() {
    if (this.destroyed) return;
    for (const button of this.buttons) button.element.remove();
    this.buttons = [];
    const template = this.currentTemplate();
    for (const item of template) {
      if (!item || typeof item.label !== "string" || !Array.isArray(item.submenu)) continue;
      const button = this.createButton(item);
      this.buttons.push(button);
      this.element.insertBefore(button.element, this.overflowButton.element);
    }
    this.layout(this.maxWidth);
    this.emitter.emit("did-change-layout");
  }

  createButton(template, { overflow = false } = {}) {
    const element = this.document.createElement("div");
    element.classList.add("menu-label");
    element.setAttribute("role", "menuitem");
    element.setAttribute("aria-haspopup", "menu");
    element.setAttribute("aria-expanded", "false");
    element.tabIndex = -1;
    const parsed = renderMnemonic(element, template.label, true);
    const button = { element, template, mnemonic: parsed.mnemonic, overflow };
    element.addEventListener("mousedown", (event) => {
      if (event.button !== 0) return;
      event.preventDefault();
    });
    element.addEventListener("click", (event) => {
      event.preventDefault();
      event.stopPropagation();
      this.toggleButton(button, { selectFirst: false });
    });
    element.addEventListener("mouseenter", () => {
      if (this.popup && button !== this.activeButton)
        this.openButton(button, { selectFirst: false });
    });
    element.addEventListener("keydown", (event) => this.onButtonKeyDown(button, event));
    return button;
  }

  templateForButton(button) {
    if (!button.overflow) return button.template.submenu;
    return this.overflowTemplates.map((item) => ({
      label: parseMnemonic(item.label).text,
      submenu: item.submenu,
    }));
  }

  toggleButton(button, options) {
    if (this.popup && button === this.activeButton) {
      this.blur();
      return;
    }
    this.openButton(button, options);
  }

  openButton(button, { selectFirst = false } = {}) {
    const template = this.templateForButton(button);
    if (!template?.length) return;
    this.beginSession();
    const generation = (this.popupGeneration ?? 0) + 1;
    this.popupGeneration = generation;
    this.popup?.close({ cancelled: true, restoreFocus: false });
    for (const candidate of [...this.buttons, this.overflowButton]) {
      candidate.element.classList.remove("focused");
    }
    this.activeButton?.element.classList.remove("open");
    this.activeButton?.element.setAttribute("aria-expanded", "false");
    this.activeButton = button;
    button.element.classList.add("open");
    button.element.setAttribute("aria-expanded", "true");
    button.element.focus({ preventScroll: true });
    this.setTemporarilyVisible(true);
    const popup = this.menuManager.showPopup({
      target: this.previousFocus ?? this.document.body,
      focusTarget: this.previousFocus ?? this.document.body,
      restoreFocusTarget: this.previousFocus ?? this.document.body,
      template,
      anchor: button.element,
      dismissBoundary: button.element,
      placement: "below",
      fixedPlacement: true,
      alignment: "start",
      autoSelectFirstItem: selectFirst,
      enableMnemonics: true,
      className: "application-menu-popup",
      onNavigateLeft: () => this.openAdjacentButton(-1),
      onNavigateRight: () => this.openAdjacentButton(1),
      onNavigateUpFromFirstItem: () => this.focusActiveButton(),
    });
    this.popup = popup;
    popup.onDidClose(({ restoreFocus }) => {
      if (this.popupGeneration !== generation) return;
      this.popup = null;
      this.activeButton?.element.classList.remove("open");
      this.activeButton?.element.setAttribute("aria-expanded", "false");
      this.activeButton = null;
      for (const candidate of [...this.buttons, this.overflowButton]) {
        candidate.element.classList.remove("focused");
      }
      this.element.classList.remove("focused", "alt-down");
      this.setTemporarilyVisible(false);
      this.applyPendingUpdate();
      this.endSession({
        restoreFocus: restoreFocus !== false && this.element.contains(this.document.activeElement),
      });
    });
  }

  openAdjacentButton(offset) {
    const buttons = this.visibleButtons();
    const index = buttons.indexOf(this.activeButton);
    if (index < 0 || buttons.length < 2) return;
    this.openButton(buttons[(index + offset + buttons.length) % buttons.length], {
      selectFirst: false,
    });
  }

  visibleButtons() {
    return [
      ...this.buttons.filter((button) => !button.element.classList.contains("overflowed")),
      ...(this.overflowTemplates.length ? [this.overflowButton] : []),
    ];
  }

  focus() {
    const button = this.visibleButtons()[0];
    if (!button) return false;
    this.beginSession();
    this.setTemporarilyVisible(true);
    this.element.classList.add("focused");
    button.element.classList.add("focused");
    button.element.focus({ preventScroll: true });
    return true;
  }

  blur({ restoreFocus = true } = {}) {
    const focusWasOwned =
      this.element.contains(this.document.activeElement) ||
      Boolean(this.popup?.element.contains(this.document.activeElement));
    this.popupGeneration = (this.popupGeneration ?? 0) + 1;
    this.popup?.close({ cancelled: true, restoreFocus: false });
    this.popup = null;
    // The title bar also blurs an idle menu on tab switches. A no-op
    // classList.remove or setAttribute still wakes document observers.
    if (
      this.activeButton ||
      this.temporarilyVisible ||
      this.element.classList.contains("focused")
    ) {
      for (const { element } of [...this.buttons, this.overflowButton]) {
        element.classList.toggle("open", false);
        element.classList.toggle("focused", false);
        if (element.getAttribute("aria-expanded") !== "false")
          element.setAttribute("aria-expanded", "false");
      }
    }
    this.activeButton = null;
    this.altPressedAlone = false;
    this.element.classList.toggle("focused", false);
    this.element.classList.toggle("alt-down", false);
    this.setTemporarilyVisible(false);
    this.applyPendingUpdate();
    this.endSession({ restoreFocus: restoreFocus && focusWasOwned });
  }

  beginSession() {
    // A user can leave for another editor and reopen the menu before the
    // deferred focusout check. That editor owns the new command target.
    const departed = this.focusOutFrame.pending;
    this.focusOutFrame.cancel();
    if (!this.previousFocus?.isConnected || this.previousFocus.ownerDocument !== this.document)
      this.previousFocus = null;
    if (this.previousFocus && !departed) return;
    const activeElement = this.document.activeElement;
    if (
      activeElement &&
      !this.element.contains(activeElement) &&
      !this.popup?.element.contains(activeElement)
    ) {
      this.previousFocus = activeElement;
    }
  }

  endSession({ restoreFocus = true } = {}) {
    this.focusOutFrame.cancel();
    const previousFocus = this.previousFocus;
    this.previousFocus = null;
    if (
      !restoreFocus ||
      !previousFocus?.isConnected ||
      previousFocus.ownerDocument !== this.document ||
      typeof previousFocus.focus !== "function"
    ) {
      return;
    }
    try {
      previousFocus.focus({ preventScroll: true });
    } catch {
      previousFocus.focus();
    }
  }

  onButtonKeyDown(button, event) {
    const buttons = this.visibleButtons();
    const index = buttons.indexOf(button);
    let handled = true;
    switch (event.key) {
      case "ArrowLeft":
        this.focusButton(buttons[(index - 1 + buttons.length) % buttons.length]);
        break;
      case "ArrowRight":
        this.focusButton(buttons[(index + 1) % buttons.length]);
        break;
      case "ArrowDown":
      case "Enter":
      case " ":
        this.openButton(button, { selectFirst: true });
        break;
      case "Escape":
        this.blur();
        break;
      default: {
        const mnemonicButton =
          !event.repeat && !event.ctrlKey && !event.metaKey && !event.altKey
            ? this.buttonForMnemonic(event.key)
            : null;
        if (!mnemonicButton) {
          handled = false;
          break;
        }
        this.altPressedAlone = false;
        this.openButton(mnemonicButton, { selectFirst: true });
        break;
      }
    }
    if (handled) {
      event.preventDefault();
      event.stopPropagation();
    }
  }

  focusButton(button) {
    if (!button) return;
    for (const candidate of this.visibleButtons())
      candidate.element.classList.toggle("focused", candidate === button);
    button.element.focus({ preventScroll: true });
    if (this.popup) this.openButton(button, { selectFirst: false });
  }

  focusActiveButton() {
    if (!this.activeButton) return false;
    for (const candidate of this.visibleButtons()) {
      candidate.element.classList.toggle("focused", candidate === this.activeButton);
    }
    this.element.classList.add("focused");
    this.activeButton.element.focus({ preventScroll: true });
    return true;
  }

  buttonForMnemonic(key) {
    if (typeof key !== "string" || key.length !== 1) return null;
    const mnemonic = key.toLocaleLowerCase();
    return this.visibleButtons().find((candidate) => candidate.mnemonic === mnemonic) ?? null;
  }

  onKeyDown(event) {
    if (event.key === "Alt") {
      const isPlainAlt = !event.ctrlKey && !event.metaKey && !event.shiftKey;
      // A held Alt can repeat. Only its first keydown starts a tap, so wheel
      // input keeps the whole physical press consumed until keyup.
      if (!this.altKeyDown) {
        this.altKeyDown = true;
        this.altPressedAlone = isPlainAlt && !event.repeat;
      }
      if (isPlainAlt) {
        this.element.classList.add("alt-down");
        if (this.altGivesFocus || this.autoHide) event.preventDefault();
      } else {
        this.altPressedAlone = false;
        this.element.classList.remove("alt-down");
      }
      return;
    }
    this.altPressedAlone = false;
  }

  onKeyUp(event) {
    if (event.key !== "Alt") return;
    const shouldFocus = this.altKeyDown && this.altPressedAlone && this.altGivesFocus;
    this.altKeyDown = false;
    this.altPressedAlone = false;
    this.element.classList.remove("alt-down");
    if (shouldFocus) this.focus();
  }

  onWheel() {
    this.altPressedAlone = false;
  }

  onMouseDown() {
    this.altPressedAlone = false;
  }

  onFocusOut(event) {
    if (!this.temporarilyVisible || this.popup || this.element.contains(event.relatedTarget))
      return;
    this.focusOutFrame.schedule(this.window, () => {
      if (!this.popup && !this.element.contains(this.document.activeElement)) this.blur();
    });
  }

  onWindowBlur() {
    this.altKeyDown = false;
    if (this.temporarilyVisible || this.previousFocus || this.popup) {
      this.blur({ restoreFocus: false });
      return;
    }
    this.altPressedAlone = false;
    this.element.classList.remove("alt-down");
  }

  onWindowClick(event) {
    if (this.element.contains(event.target) || this.popup?.element.contains(event.target)) return;
    this.blur();
  }

  setTemporarilyVisible(visible) {
    this.temporarilyVisible = Boolean(visible);
    this.syncAutoHide();
  }

  reveal() {
    this.setTemporarilyVisible(true);
  }

  syncAutoHide() {
    this.element.classList.toggle("no-menu-bar", this.autoHide && !this.temporarilyVisible);
  }

  setAutoHide(autoHide) {
    this.autoHide = Boolean(autoHide);
    if (this.autoHide) this.temporarilyVisible = false;
    this.syncAutoHide();
  }

  setAltGivesFocus(altGivesFocus) {
    this.altGivesFocus = altGivesFocus !== false;
  }

  layout(availableWidth = Infinity) {
    this.maxWidth = Number.isFinite(availableWidth) ? Math.max(0, availableWidth) : Infinity;
    // Measure the labels in their current state. Reopening the entire bar
    // before each read forces layout and can blur a focused overflow button.
    let visibleCount = this.buttons.length;
    if (Number.isFinite(this.maxWidth)) {
      const widths = this.buttons.map((button) => button.element.getBoundingClientRect().width);
      if (widths.reduce((sum, width) => sum + width, 0) > this.maxWidth) {
        let used = this.overflowButton.element.getBoundingClientRect().width;
        visibleCount = 0;
        for (const width of widths) {
          if (used + width > this.maxWidth) break;
          used += width;
          visibleCount++;
        }
      }
    }
    this.overflowButton.element.classList.toggle(
      "overflowed",
      visibleCount === this.buttons.length,
    );
    this.buttons.forEach((button, index) =>
      button.element.classList.toggle("overflowed", index >= visibleCount),
    );
    this.overflowTemplates = this.buttons.slice(visibleCount).map((button) => button.template);
    return visibleCount;
  }

  destroy() {
    if (this.destroyed) return;
    this.destroyed = true;
    this.focusOutFrame.dispose();
    this.blur();
    this.subscriptions.dispose();
    this.document.body.removeEventListener("keydown", this.boundKeyDown, true);
    this.document.body.removeEventListener("keyup", this.boundKeyUp, true);
    this.window.removeEventListener("wheel", this.boundWheel, { capture: true });
    this.window.removeEventListener("mousedown", this.boundMouseDown, { capture: true });
    this.window.removeEventListener("blur", this.boundWindowBlur);
    this.window.removeEventListener("click", this.boundWindowClick);
    this.window.removeEventListener("lumine:native-caption-mousedown", this.boundCaptionMouseDown);
    this.element.removeEventListener("focusout", this.boundFocusOut);
    this.element.remove();
    this.emitter.dispose();
  }
};
