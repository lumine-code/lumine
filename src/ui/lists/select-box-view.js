const { Emitter } = require("@lumine-code/event-kit");
const ListViewport = require("./list-viewport");

// Keep short menus cheap to navigate. Building several hundred radio
// indicators up front can already cost more than a frame.
const VIRTUALIZE_ABOVE = 200;
let nextSelectBoxId = 0;

function normalizeItem(item) {
  if (item && typeof item === "object" && Object.hasOwn(item, "value")) {
    return {
      ...item,
      label: String(item.label ?? item.value ?? ""),
      disabled: Boolean(item.disabled),
    };
  }
  return { value: item, label: String(item ?? ""), disabled: false };
}

// A provider may recreate the same options on each status update. Compare
// all normalized fields, including metadata handed back on confirmation.
function sameItem(item, previous) {
  const keys = Reflect.ownKeys(item);
  return (
    keys.length === Reflect.ownKeys(previous).length &&
    keys.every((key) => Object.hasOwn(previous, key) && Object.is(item[key], previous[key]))
  );
}

module.exports = class SelectBoxView {
  constructor(menuManager, options = {}) {
    this.menuManager = menuManager;
    this.options = options;
    const document = options.document ?? options.popupAnchor?.ownerDocument ?? globalThis.document;
    this.items = (options.items ?? []).map(normalizeItem);
    this.selectedValue = options.value;
    this.enabled = options.disabled !== true;
    this.popup = null;
    this.activeIndex = -1;
    this.destroyed = false;
    this.typeahead = "";
    this.typeaheadTimer = null;
    this.emitter = new Emitter();
    this.id = `lumine-select-box-${++nextSelectBoxId}`;

    this.element = document.createElement("button");
    this.element.type = "button";
    this.element.classList.add("select-box");
    if (options.className) {
      this.element.classList.add(...String(options.className).split(/\s+/).filter(Boolean));
    }
    this.element.id = options.id || this.id;
    this.element.setAttribute("role", "combobox");
    this.element.setAttribute("aria-haspopup", "listbox");
    this.element.setAttribute("aria-expanded", "false");
    this.element.setAttribute("aria-controls", `${this.id}-listbox`);
    if (options.ariaLabel) this.element.setAttribute("aria-label", options.ariaLabel);

    this.labelElement = document.createElement("span");
    this.labelElement.classList.add("select-box-label");
    this.arrowElement = document.createElement("span");
    this.arrowElement.classList.add("select-box-arrow");
    this.arrowElement.setAttribute("aria-hidden", "true");
    this.element.append(this.labelElement, this.arrowElement);
    this.element.addEventListener("click", (event) => {
      event.preventDefault();
      if (this.popup || this.opening) this.close();
      else this.requestOpen();
    });
    this.element.addEventListener("keydown", (event) => this.onKeyDown(event));
    this.setEnabled(this.enabled);
    if (!this.items.some((item) => Object.is(item.value, this.selectedValue))) {
      this.selectedValue = this.items.find((item) => !item.disabled)?.value;
    }
    this.renderValue();
  }

  get value() {
    return this.selectedValue;
  }

  set value(value) {
    this.setValue(value);
  }

  onDidChange(callback) {
    return this.emitter.on("did-change", callback);
  }

  onDidOpen(callback) {
    return this.emitter.on("did-open", callback);
  }

  onDidClose(callback) {
    return this.emitter.on("did-close", callback);
  }

  setItems(items, { value = this.selectedValue } = {}) {
    const next = (items ?? []).map(normalizeItem);
    if (
      this.popup &&
      Object.is(value, this.selectedValue) &&
      next.length === this.items.length &&
      next.every((item, index) => sameItem(item, this.items[index]))
    )
      return;
    this.items = next;
    if (this.items.some((item) => Object.is(item.value, value))) {
      this.selectedValue = value;
    } else {
      this.selectedValue = this.items.find((item) => !item.disabled)?.value;
    }
    this.renderValue();
    if (this.popup) this.renderList();
  }

  setValue(value, { emit = false } = {}) {
    const index = this.items.findIndex((item) => Object.is(item.value, value));
    if (index < 0 || this.items[index].disabled) return false;
    const changed = !Object.is(this.selectedValue, value);
    this.selectedValue = value;
    this.renderValue();
    if (this.popup && changed) {
      // Only a committed change updates radio indicators. Several options
      // can represent the same value, so update every matching occurrence.
      this.optionElements.forEach((option, i) => {
        const selected = String(Object.is(this.items[i].value, value));
        if (option.getAttribute("aria-selected") === selected) return;
        option.setAttribute("aria-selected", selected);
        option.firstElementChild.dataset.checked = selected;
      });
      this.updateActiveDescendant(index);
    }
    if (changed && emit) {
      this.emitter.emit("did-change", { value, index, item: this.items[index] });
    }
    return changed;
  }

  setEnabled(enabled) {
    this.enabled = Boolean(enabled);
    this.element.disabled = !this.enabled;
    this.element.classList.toggle("disabled", !this.enabled);
    this.element.setAttribute("aria-disabled", this.enabled ? "false" : "true");
    if (!this.enabled) this.close();
  }

  setAriaLabel(label) {
    this.element.setAttribute("aria-label", String(label));
  }

  renderValue() {
    const item = this.items.find((candidate) => Object.is(candidate.value, this.selectedValue));
    const label = item?.label ?? this.options.placeholder ?? "";
    const title = item?.title ?? item?.label ?? "";
    if (this.labelElement.textContent !== label) this.labelElement.textContent = label;
    if (this.element.title !== title) this.element.title = title;
  }

  open() {
    if (!this.enabled || this.destroyed || this.popup) return Promise.resolve(this.popup);
    if (this.opening) return this.opening.promise;
    this.resetTypeahead();
    // Reserve ownership before calling the provider, which can itself
    // disable, close or reopen the control.
    const request = (this.opening = Promise.withResolvers());
    this.preparePopup(request).then(request.resolve, request.reject);
    return request.promise;
  }

  async preparePopup(request) {
    const document = this.element.ownerDocument;
    this.element.setAttribute("aria-busy", "true");
    try {
      const ready = this.options.onWillOpen?.(this);
      if (ready?.then && this.opening === request) {
        const owner = document.defaultView;
        const listeners = (request.listeners = new owner.AbortController());
        const { signal } = listeners;
        const cancel = () => {
          if (this.opening === request) this.close();
        };
        const outside = (event) => {
          if (!event.composedPath().includes(this.element)) cancel();
        };
        document.addEventListener("mousedown", outside, { capture: true, signal });
        document.addEventListener("focusin", outside, { capture: true, signal });
        owner.addEventListener("blur", cancel, { signal });
        // A dismissed list can finish immediately even if the package is
        // still fetching its data. Stop observing focus before showing it.
        await Promise.race([ready, request.promise]);
        listeners.abort();
      } else await ready;
      if (
        this.opening !== request ||
        !this.element.isConnected ||
        this.element.ownerDocument !== document ||
        this.element.closest("[data-pane-layout-inactive]") ||
        (request.listeners &&
          !this.options.popupAnchor &&
          !this.element.checkVisibility({ visibilityProperty: true }))
      )
        return null;
      const contextViews =
        this.menuManager.ensureContextViewManager?.(document) ??
        this.menuManager.contextViewManager;
      const popup = contextViews.show({
        ownerElement: this.element,
        anchor: this.options.popupAnchor ?? this.element,
        minAnchorWidth: true,
        fixedPlacement: true,
        placement: "below",
        alignment: "start",
        className: "select-box-context-view",
        dismissBoundary: this.element,
        render: (surface) => {
          if (this.options.matchTriggerFontSize) {
            surface.style.fontSize = this.element.ownerDocument.defaultView.getComputedStyle(
              this.element,
            ).fontSize;
          }
          this.listElement = surface;
          // The context view constrains its height after render. Revealing
          // a deep value here would mount the whole unconstrained list.
          // The focus callback below runs against the final viewport.
          this.renderList({ deferReveal: true });
          surface.addEventListener("keydown", this.boundListKeyDown);
          return () => {
            surface.removeEventListener("keydown", this.boundListKeyDown);
            this.disposeViewport();
            this.optionElements = null;
            this.listElement = null;
          };
        },
        focus: () => {
          if (this.opening !== request) return;
          this.activeIndex = this.indexForValue(this.selectedValue);
          if (this.activeIndex < 0 || this.items[this.activeIndex]?.disabled) {
            this.activeIndex = this.nextEnabledIndex(this.activeIndex, 1);
          }
          this.updateActiveDescendant(this.activeIndex);
          // An empty or entirely disabled list still owns Escape and Tab.
          this.listElement?.focus({ preventScroll: true });
        },
        onHide: ({ cancelled }) => {
          this.resetTypeahead();
          this.popup = null;
          this.element.setAttribute("aria-expanded", "false");
          this.element.removeAttribute("aria-activedescendant");
          this.listElement?.removeAttribute("aria-activedescendant");
          this.emitter.emit("did-close", { cancelled });
        },
      });
      if (popup.closed) return null;
      if (this.opening !== request) {
        popup.close({ cancelled: true, restoreFocus: false });
        return null;
      }
      this.popup = popup;
    } finally {
      if (this.opening === request) this.releaseOpening();
    }
    this.element.setAttribute("aria-expanded", "true");
    this.emitter.emit("did-open");
    return this.popup;
  }

  releaseOpening() {
    this.opening.listeners?.abort();
    this.opening = null;
    this.element.removeAttribute("aria-busy");
  }

  disposeViewport() {
    this.wheel?.dispose();
    this.viewport?.dispose();
    this.wheel = this.viewport = null;
  }

  renderList({ deferReveal = false } = {}) {
    if (!this.listElement) return;
    this.disposeViewport();
    const document = this.listElement.ownerDocument;
    this.listElement.classList.add("select-box-list");
    const virtual = this.items.length > VIRTUALIZE_ABOVE;
    this.listElement.toggleAttribute("data-scroll-wheel", !virtual);
    this.listElement.id = `${this.id}-listbox`;
    this.listElement.setAttribute("role", "listbox");
    this.listElement.tabIndex = -1;
    const createOption = (item, index) => {
      const option = document.createElement("div");
      option.classList.add("select-box-option");
      option.id = `${this.id}-option-${index}`;
      option.setAttribute("role", "option");
      option.setAttribute(
        "aria-selected",
        Object.is(item.value, this.selectedValue) ? "true" : "false",
      );
      const indicator = document.createElement("span");
      indicator.classList.add(
        "select-box-option-indicator",
        "choice-control",
        "choice-control-radio",
      );
      indicator.setAttribute("aria-hidden", "true");
      indicator.dataset.checked = option.getAttribute("aria-selected");
      indicator.dataset.disabled = String(item.disabled);
      const label = document.createElement("span");
      label.classList.add("select-box-option-label");
      label.textContent = item.label;
      option.append(indicator, label);
      if (item.title) option.title = item.title;
      if (item.disabled) {
        option.classList.add("disabled");
        option.setAttribute("aria-disabled", "true");
      } else {
        // Scrolling can move a different option under a stationary pointer.
        // Leave the active descendant alone until the pointer itself moves.
        option.addEventListener("pointermove", (event) => {
          if (
            event.pointerType === "touch" ||
            this.activeIndex === index ||
            this.optionElements?.[index] !== option ||
            this.listElement.hasAttribute("data-scroll-hover-muted")
          )
            return;
          this.updateActiveDescendant(index, { reveal: false });
        });
        option.addEventListener("mousedown", (event) => event.preventDefault());
        option.addEventListener("click", (event) => {
          event.preventDefault();
          event.stopPropagation();
          if (this.optionElements?.[index] === option) this.commitIndex(index);
        });
      }
      return option;
    };
    if (virtual) {
      this.optionElements = [];
      // Include every label in intrinsic width without building every option.
      const widths = document.createElement("div");
      widths.setAttribute("aria-hidden", "true");
      widths.style.cssText =
        "height:0;overflow:hidden;white-space:pre;visibility:hidden;padding-inline:calc(10px + var(--ui-icon-size,16px)/2 + var(--ui-icon-spacing,4px)/2)";
      widths.textContent = this.items
        .map((item) => item.label.replace(/[\t\n\r ]+/g, " "))
        .join("\n");
      const body = document.createElement("div");
      this.listElement.replaceChildren(widths, body);
      this.viewport = new ListViewport(this.listElement, body, {
        estimate: 28,
        threshold: VIRTUALIZE_ABOVE,
        pinned: () => [this.items[this.activeIndex]],
        mount: (item, index) => {
          const element = createOption(item, index);
          element.setAttribute("aria-posinset", String(index + 1));
          element.setAttribute("aria-setsize", String(this.items.length));
          this.optionElements[index] = element;
          return {
            element,
            destroy: () => {
              delete this.optionElements[index];
            },
          };
        },
      });
      this.viewport.setItems(this.items);
      this.wheel = lumine.scrollbars.createPageScroller(this.listElement, {
        wheel: true,
        onScroll: this.viewport.refresh,
      });
    } else {
      this.optionElements = this.items.map(createOption);
      this.listElement.replaceChildren(...this.optionElements);
    }
    this.activeIndex = this.indexForValue(this.selectedValue);
    if (this.activeIndex < 0 || this.items[this.activeIndex]?.disabled) {
      this.activeIndex = this.nextEnabledIndex(this.activeIndex, 1);
    }
    if (this.activeIndex >= 0)
      this.updateActiveDescendant(this.activeIndex, { reveal: !deferReveal });
    else {
      this.element.removeAttribute("aria-activedescendant");
      this.listElement.removeAttribute("aria-activedescendant");
    }
  }

  indexForValue(value) {
    return this.items.findIndex((item) => Object.is(item.value, value));
  }

  nextEnabledIndex(start, direction) {
    if (!this.items.length) return -1;
    let index = start;
    for (let attempts = 0; attempts < this.items.length; attempts++) {
      index = (index + direction + this.items.length) % this.items.length;
      if (!this.items[index].disabled) return index;
    }
    return -1;
  }

  updateActiveDescendant(index, { reveal = true } = {}) {
    if (!this.items[index] || this.items[index].disabled) return;
    if (index !== this.activeIndex)
      this.optionElements?.[this.activeIndex]?.classList.remove("active");
    this.activeIndex = index;
    if (reveal && this.viewport) {
      this.wheel.interrupt();
      this.viewport.reveal(index);
    }
    const option = this.optionElements?.[index];
    if (option) {
      option.classList.add("active");
      this.element.setAttribute("aria-activedescendant", option.id);
      this.listElement?.setAttribute("aria-activedescendant", option.id);
      if (reveal && !this.viewport) option.scrollIntoView?.({ block: "nearest" });
    }
  }

  commitIndex(index) {
    const item = this.items[index];
    if (!item || item.disabled) return false;
    const changed = this.setValue(item.value);
    this.closeFromList(false);
    if (changed) this.emitter.emit("did-change", { value: item.value, index, item });
    return changed;
  }

  selectRelative(direction, { emit = true } = {}) {
    const current = this.indexForValue(this.selectedValue);
    const index = this.nextEnabledIndex(
      current < 0 ? (direction > 0 ? -1 : 0) : current,
      direction,
    );
    if (index < 0) return false;
    return this.setValue(this.items[index].value, { emit });
  }

  selectNext(options) {
    return this.selectRelative(1, options);
  }

  selectPrevious(options) {
    return this.selectRelative(-1, options);
  }

  close({ cancelled = true } = {}) {
    if (this.opening) {
      const request = this.opening;
      this.releaseOpening();
      request.resolve(null);
      return true;
    }
    return this.popup?.close({ cancelled }) ?? false;
  }

  closeFromList(cancelled) {
    const document = this.element.ownerDocument;
    this.popup?.close({ cancelled, restoreFocus: false });
    // A close listener may have opened a dialog, moved the control to
    // another window or explicitly focused a different field.
    if (
      !this.destroyed &&
      !this.opening &&
      this.element.ownerDocument === document &&
      document.activeElement === document.body
    )
      this.element.focus({ preventScroll: true });
  }

  focus() {
    this.element.focus();
  }

  onKeyDown(event) {
    if (!this.enabled) return;
    if (this.opening && (event.key === "Escape" || event.key === "Tab")) {
      this.close();
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
      }
      return;
    }
    if (event.ctrlKey || event.metaKey || (event.altKey && !/^Arrow(?:Down|Up)$/.test(event.key))) {
      return;
    }
    let handled = true;
    if (this.popup) {
      handled = this.handleOpenKey(event);
    } else {
      switch (event.key) {
        case "ArrowDown":
          if (event.altKey) this.requestOpen();
          else this.selectNext();
          break;
        case "ArrowUp":
          if (event.altKey) this.requestOpen();
          else this.selectPrevious();
          break;
        case "Home":
          this.selectBoundary(1);
          break;
        case "End":
          this.selectBoundary(-1);
          break;
        case "Enter":
        case " ":
          this.requestOpen();
          break;
        default:
          handled = this.handleTypeahead(event.key, { commit: true });
      }
    }
    if (handled) {
      event.preventDefault();
      event.stopPropagation();
    }
  }

  boundListKeyDown = (event) => {
    if (event.ctrlKey || event.metaKey || event.altKey) return;
    if (this.handleOpenKey(event)) {
      event.preventDefault();
      event.stopPropagation();
    }
  };

  handleOpenKey(event) {
    switch (event.key) {
      case "ArrowDown":
        this.updateActiveDescendant(this.nextEnabledIndex(this.activeIndex, 1));
        return true;
      case "ArrowUp":
        this.updateActiveDescendant(this.nextEnabledIndex(this.activeIndex, -1));
        return true;
      case "Home":
      case "PageUp":
        this.updateActiveDescendant(this.firstEnabledIndex());
        return true;
      case "End":
      case "PageDown":
        this.updateActiveDescendant(this.lastEnabledIndex());
        return true;
      case "Enter":
      case " ":
        this.commitIndex(this.activeIndex);
        return true;
      case "Escape":
        this.closeFromList(true);
        return true;
      case "Tab":
        this.closeFromList(true);
        if (this.element.ownerDocument.activeElement !== this.element) return true;
        if (!this.element.contains(event.target)) {
          const KeyboardEvent = this.element.ownerDocument.defaultView.KeyboardEvent;
          const forwarded = new KeyboardEvent("keydown", {
            key: "Tab",
            code: "Tab",
            shiftKey: event.shiftKey,
            bubbles: true,
            cancelable: true,
          });
          this.element.dispatchEvent(forwarded);
          if (forwarded.defaultPrevented) event.preventDefault();
        }
        return false;
      default:
        return this.handleTypeahead(event.key, { commit: false });
    }
  }

  firstEnabledIndex() {
    return this.items.findIndex((item) => !item.disabled);
  }

  lastEnabledIndex() {
    return this.items.findLastIndex((item) => !item.disabled);
  }

  selectBoundary(direction) {
    const index = direction > 0 ? this.firstEnabledIndex() : this.lastEnabledIndex();
    if (index >= 0) this.setValue(this.items[index].value, { emit: true });
  }

  resetTypeahead() {
    clearTimeout(this.typeaheadTimer);
    this.typeahead = "";
    this.typeaheadTimer = null;
  }

  handleTypeahead(key, { commit }) {
    if (typeof key !== "string" || key.length !== 1 || /\s/.test(key)) return false;
    clearTimeout(this.typeaheadTimer);
    this.typeahead += key.toLocaleLowerCase();
    this.typeaheadTimer = setTimeout(() => this.resetTypeahead(), 700);
    const index = this.items.findIndex(
      (item) => !item.disabled && item.label.toLocaleLowerCase().startsWith(this.typeahead),
    );
    if (index < 0) return true;
    if (commit) this.setValue(this.items[index].value, { emit: true });
    else this.updateActiveDescendant(index);
    return true;
  }

  requestOpen() {
    void this.open().catch((error) => console.error("Unable to open select box", error));
  }

  destroy() {
    if (this.destroyed) return;
    this.destroyed = true;
    this.resetTypeahead();
    this.close({ cancelled: true });
    this.element.remove();
    this.emitter.dispose();
  }
};

module.exports.normalizeItem = normalizeItem;
