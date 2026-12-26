"use strict";

const { CompositeDisposable } = require("@lumine-code/event-kit");
const ModalPanelFocusPolicy = require("../../ui/dialogs/modal-panel-focus-policy");

class PanelContainerElement extends HTMLElement {
  constructor() {
    super();
    this.subscriptions = new CompositeDisposable();
  }

  connectedCallback() {
    if (this.model.dock) {
      this.model.dock.elementAttached();
    }
  }

  initialize(model, viewRegistry) {
    this.model = model;
    this.viewRegistry = viewRegistry;

    this.subscriptions.add(this.model.onDidAddPanel(this.panelAdded.bind(this)));
    this.subscriptions.add(this.model.onDidDestroy(this.destroyed.bind(this)));
    this.classList.add(this.model.getLocation());

    // Add the dock.
    if (this.model.dock != null) {
      this.appendChild(this.model.dock.getElement());
    }

    // Providers may register panels before this presentation builds its DOM.
    // Replay that existing model state once, then observe future additions.
    for (const [index, panel] of this.model.getPanels().entries())
      this.panelAdded({ panel, index });
    return this;
  }

  getModel() {
    return this.model;
  }

  panelAdded({ panel, index }) {
    const panelElement = panel.getElement();
    panelElement.classList.add(this.model.getLocation());
    if (this.model.isModal()) {
      panelElement.classList.add("overlay", "from-top");
    } else {
      panelElement.classList.add("tool-panel", `panel-${this.model.getLocation()}`);
    }

    if (index >= this.childNodes.length) {
      this.appendChild(panelElement);
    } else {
      const referenceItem = this.childNodes[index];
      this.insertBefore(panelElement, referenceItem);
    }

    if (this.model.isModal() && !panel.destroyed) {
      // Visibility listeners belong to the panel's emitter, which is disposed
      // on destruction. Only the focus policy also owns external listeners.
      let focusPolicy;
      if (panel.autoFocus || panel.dismissOnBlur !== false) {
        focusPolicy = new ModalPanelFocusPolicy({
          panel,
          initialFocus: panel.autoFocus !== true ? panel.autoFocus : undefined,
          trapFocus: Boolean(panel.autoFocus),
          canDismiss: () => panel.shouldDismissOnBlur(),
          dismiss: () => panel.hide(),
        });
        panel.onDidDestroy(() => focusPolicy.dispose());
      }
      const updateVisibility = (visible) => {
        if (visible) {
          this.hideAllPanelsExcept(panel);
          // A dismissal callback can synchronously close the incoming modal.
          if (!panel.isVisible() || panel.destroyed) return;
          if (panel.restoreFocus) this.capturePriorFocus();
          focusPolicy?.activate();
        } else {
          if (panel.restoreFocus) this.restorePriorFocus(panelElement);
          focusPolicy?.deactivate();
        }
      };
      panel.onDidChangeVisible(updateVisibility);
      // Creating a hidden modal must not dismiss whatever is on screen.
      if (panel.isVisible()) updateVisibility(true);
    }
  }

  destroyed() {
    this.subscriptions.dispose();
    if (this.parentNode != null) {
      this.parentNode.removeChild(this);
    }
  }

  // Remembers where focus was before a modal opened. When modals open on top
  // of each other, only the element focused before the first modal is kept.
  capturePriorFocus() {
    const document = this.ownerDocument;
    const active = document.activeElement;
    if (active && active !== document.body && !this.contains(active)) {
      this.priorFocus = active;
    }
  }

  restorePriorFocus(panelElement) {
    if (!this.priorFocus) return;

    // another modal took over — keep the prior focus for when it closes
    if (this.model.getPanels().some((panel) => panel.isVisible())) return;

    // the user moved focus elsewhere themselves — don't steal it back
    const document = this.ownerDocument;
    const active = document.activeElement;
    if (active && active !== document.body && !panelElement.contains(active)) return;

    if (this.priorFocus.isConnected && this.priorFocus.ownerDocument === document) {
      this.priorFocus.focus();
    } else if (typeof lumine !== "undefined") {
      const pane = lumine.workspace.getWindowForElement(this)?.getEditorContainer().getActivePane();
      if (pane && !pane.isDestroyed()) pane.activate();
    }
    this.priorFocus = null;
  }

  hideAllPanelsExcept(excludedPanel) {
    for (let panel of this.model.getPanels()) {
      if (panel !== excludedPanel) {
        panel.hide();
      }
    }
  }
}

window.customElements.define("lumine-panel-container", PanelContainerElement);

function createPanelContainerElement() {
  return document.createElement("lumine-panel-container");
}

module.exports = {
  createPanelContainerElement,
};
