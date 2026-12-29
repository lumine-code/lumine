const { Disposable, CompositeDisposable } = require("@lumine-code/event-kit");
const AnimationFrame = require("../../ui/animation-frame");
const { nativeSummary } = require("./drop-protocol");
const { SPLITS, splitForPoint, boundsForSplit } = require("./drop-geometry");

function paneForElement(element) {
  return element?.closest?.("lumine-pane")?.getModel?.() ?? null;
}

// The divider and its toggle are outside the pane container. Project a hit
// onto the adjacent pane, leaving the reveal button on a hidden dock alone.
function paneAtDockDivider(event) {
  const divider = event.target?.closest?.(
    ".lumine-dock-resize-handle-resizable, .lumine-dock-toggle-button-visible",
  );
  const container = divider
    ?.closest("lumine-dock")
    ?.querySelector(".lumine-dock-resize-handle-resizable + lumine-pane-container");
  if (!container) return;
  const bounds = container.getBoundingClientRect();
  const x = Math.max(bounds.left, Math.min(event.clientX, bounds.right));
  const y = Math.max(bounds.top, Math.min(event.clientY, bounds.bottom));
  return [...container.querySelectorAll("lumine-pane")].find((pane) => {
    const rect = pane.getBoundingClientRect();
    return x >= rect.left && x <= rect.right && y >= rect.top && y <= rect.bottom;
  });
}

// A physical document owns its drag preview and capture listeners. Source
// sessions, provider contracts and commit acknowledgements stay in the workspace.
module.exports = class WorkspaceDropSurface {
  constructor(manager, element) {
    this.manager = manager;
    this.leaveFrame = new AnimationFrame();
    this.domSubscriptions = new CompositeDisposable(this.leaveFrame);
    this.activeClaim = null;
    this.preview = null;

    this.element = element;
    const document = this.element.ownerDocument;
    const window = document.defaultView;
    this.window = window;
    this.overlay = document.createElement("div");
    this.overlay.className = "workspace-drop-overlay";
    this.overlay.setAttribute("popover", "manual");
    this.overlay.setAttribute("aria-hidden", "true");
    this.element.appendChild(this.overlay);

    const dragEnter = (event) => this.handleDragEnter(event);
    const dragOver = (event) => this.handleDragOver(event);
    const dragLeave = (event) => this.handleDragLeave(event);
    const drop = (event) => void this.handleDrop(event).catch((error) => console.error(error));
    const dragEnd = () => this.clearActiveClaim();
    const blur = (event) => {
      if (event.target === window) this.clearActiveClaim();
    };
    this.element.addEventListener("dragenter", dragEnter, true);
    this.element.addEventListener("dragover", dragOver, true);
    this.element.addEventListener("dragleave", dragLeave, true);
    this.element.addEventListener("drop", drop, true);
    window.addEventListener("dragend", dragEnd, true);
    window.addEventListener("blur", blur);
    const boundElement = this.element;
    this.domSubscriptions.add(
      new Disposable(() => {
        boundElement.removeEventListener("dragenter", dragEnter, true);
        boundElement.removeEventListener("dragover", dragOver, true);
        boundElement.removeEventListener("dragleave", dragLeave, true);
        boundElement.removeEventListener("drop", drop, true);
        window.removeEventListener("dragend", dragEnd, true);
        window.removeEventListener("blur", blur);
      }),
    );
  }
  destroy() {
    this.disposed = true;
    this.clearActiveClaim();
    this.domSubscriptions.dispose();
    this.overlay?.remove();
  }
  handleDragEnter(event) {
    this.claimDrag(event, "enter");
  }

  handleDragOver(event) {
    this.claimDrag(event, "over");
  }

  handleDragLeave(event) {
    const claim = this.activeClaim;
    if (!claim) return;
    this.setDropEffect(event.dataTransfer, claim.proposal.effect);
    // A dragenter can already have claimed the next node. Dock grips and
    // toggles belong to the adjacent pane for drops but live outside its DOM.
    const next = event.relatedTarget;
    if (next && (next === claim.context.event?.target || claim.target.element?.contains?.(next))) {
      return this.leaveFrame.cancel();
    }
    if (next == null) {
      this.leaveFrame.schedule(this.window, () => {
        if (this.element.ownerDocument.defaultView === this.window) this.clearActiveClaim(claim);
      });
    } else {
      this.clearActiveClaim(claim);
    }
  }

  claimDrag(event, phase) {
    this.leaveFrame.cancel();
    const offer = this.manager.inspect(event.dataTransfer);
    if (!offer) return false;
    const native = nativeSummary(event.dataTransfer);
    const claim = this.findClaim(event, { offer, native });
    if (!claim) {
      this.clearActiveClaim();
      return false;
    }

    event.preventDefault();
    event.stopImmediatePropagation();
    this.setDropEffect(event.dataTransfer, claim.proposal.effect || offer.effect);
    this.transitionToClaim(claim);
    this.updateOverlay(claim.context, claim.proposal);
    const hook = phase === "enter" ? "onDragEnter" : "onDragOver";
    claim.target.adapter?.[hook]?.(claim.context);
    return true;
  }

  async handleDrop(event) {
    this.leaveFrame.cancel();
    const offer = this.manager.inspect(event.dataTransfer);
    if (!offer) return;
    // Descriptor data and native File objects must be snapshotted synchronously.
    const descriptor = this.manager.read(event.dataTransfer);
    const native = nativeSummary(event.dataTransfer);
    const claim = this.findClaim(event, { offer, descriptor, native });
    if (!claim) return;

    event.preventDefault();
    event.stopImmediatePropagation();
    this.setDropEffect(event.dataTransfer, claim.proposal.effect || offer.effect);
    this.transitionToClaim(claim);
    this.hideOverlay();

    const context = claim.context;
    context.descriptor = descriptor;
    context.dataTransfer = event.dataTransfer;
    try {
      let prepared;
      if (typeof claim.provider.prepareDrop === "function") {
        prepared = await claim.provider.prepareDrop(context);
      } else {
        prepared = descriptor;
      }
      if (prepared == null) throw new Error("The drop provider rejected the payload");
      if (this.disposed || context.pane.isDestroyed())
        throw Object.assign(new Error("The destination editor window has closed."), {
          code: "ABORT_ERR",
        });
      if (prepared.allowSplit === false) context.candidateSplit = context.dockSplit = null;

      let result;
      if (typeof claim.provider.perform === "function") {
        result = await claim.provider.perform(context, prepared);
      } else {
        result = await claim.provider.drop({ ...context, prepared });
      }
      if (context.createdPane?.isAlive?.()) {
        if (context.createdPane.getItems().length === 0) context.createdPane.destroy();
        else if (context.dockSplit) context.dockSplit.dock.applyPlannedSize(context.dockSplit);
      }
      claim.target.adapter?.onDropFinished?.({ ...context, result });
      this.clearActiveClaim(claim);
      return result;
    } catch (error) {
      this.rollbackCreatedPane(context);
      if (descriptor?.token) {
        try {
          await this.manager.rollback(descriptor.token, error.message);
        } catch (rollbackError) {
          console.error(rollbackError);
        }
      }
      try {
        claim.target.adapter?.onDropFinished?.({ ...context, error });
      } catch (cleanupError) {
        console.error(cleanupError);
      } finally {
        this.clearActiveClaim(claim);
      }
      if (error.message !== "The drop provider rejected the payload") console.error(error);
    }
  }

  findClaim(event, payload) {
    for (const target of this.targetCandidates(event, payload.offer)) {
      const context = this.contextForTarget(event, target, payload);
      if (!context) continue;
      for (const { provider } of this.manager.providers) {
        let proposal;
        if (typeof provider.propose === "function") proposal = provider.propose(context);
        else proposal = provider.canHandle(context.descriptor || context.offer, context);
        if (!proposal || typeof proposal.then === "function") continue;
        if (proposal === true) proposal = {};
        const locations =
          proposal.allowedLocations ||
          context.descriptor?.allowedLocations ||
          context.offer.allowedLocations;
        if (locations?.length && !locations.includes(context.location)) continue;
        if (target.adapter?.canDrop?.({ ...context, proposal, provider }) === false) continue;
        if (proposal.allowSplit === false) context.candidateSplit = context.dockSplit = null;
        return { target, provider, proposal, context };
      }
    }
    return null;
  }

  targetCandidates(event, offer) {
    const path = event.composedPath?.() || this.eventPath(event.target);
    const candidates = this.manager.targets
      .filter(
        (target) =>
          this.element.contains(target.element) &&
          (path.includes(target.element) || target.element.contains?.(event.target)),
      )
      .sort((a, b) => {
        const depth = path.indexOf(a.element) - path.indexOf(b.element);
        return depth || b.priority - a.priority || a.order - b.order;
      });
    const paneElement =
      path.find((element) => element?.matches?.("lumine-pane")) ??
      (offer.kind === "pane-item" && paneAtDockDivider(event));
    const paneFallbackAllowed =
      candidates.length === 0 || candidates.some((target) => target.adapter?.allowPaneFallback);
    if (paneElement && paneFallbackAllowed) {
      candidates.push({
        element: paneElement,
        adapter: { surface: "pane", showOverlay: true },
        priority: -Infinity,
        builtin: true,
      });
    }
    return candidates;
  }

  eventPath(element) {
    const path = [];
    for (let current = element; current; current = current.parentElement) path.push(current);
    return path;
  }

  contextForTarget(event, target, { offer, descriptor, native }) {
    let pane = target.adapter?.getPane?.(event) || paneForElement(target.element);
    if (!pane || pane.isDestroyed?.()) return null;
    const location = pane.getContainer?.()?.getLocation?.() || "center";
    const itemViews = pane.getElement().querySelector(":scope > .item-views");
    const dropElement = target.adapter?.dropElement || itemViews || target.element;
    const rect = dropElement.getBoundingClientRect();
    let candidateSplit = null;
    let dockSplit = null;
    const closingPaneId =
      offer.source?.onlyItem && offer.source.windowId === this.manager.windowService.getId()
        ? offer.source.paneId
        : null;
    if (target.builtin && pane.getItems().length > 0 && closingPaneId !== pane.id) {
      if (location !== "center" && offer.kind === "pane-item") {
        const dock = this.manager.workspace.paneContainers[location];
        dockSplit = dock.planEdgeSplit(pane, rect, event, closingPaneId);
      }
      candidateSplit = dockSplit?.direction ?? splitForPoint(rect, event.clientX, event.clientY);
    }
    let context = {
      manager: this.manager,
      event,
      dataTransfer: event.dataTransfer,
      offer,
      descriptor,
      native,
      target,
      element: target.element,
      dropElement,
      dropRect: rect,
      pane,
      location,
      surface: target.adapter?.surface || "custom",
      index: pane.getActiveItemIndex() + 1,
      candidateSplit,
      dockSplit,
    };
    const additions =
      typeof target.adapter === "function"
        ? target.adapter(context)
        : target.adapter?.getContext?.(context);
    if (additions === false || additions === null) return null;
    if (additions) context = { ...context, ...additions };
    if (typeof target.adapter?.getIndex === "function") {
      context.index = target.adapter.getIndex(event, context);
    }
    context.resolvePane = ({ allowSplit = true, split = context.candidateSplit } = {}) => {
      if (context.resolvedPane) return context.resolvedPane;
      if (!allowSplit || !SPLITS.has(split)) return (context.resolvedPane = context.pane);
      if (context.dockSplit?.direction === split) {
        context.createdPane = context.pane.splitAtContainerEdge(split, {
          activate: false,
          flexScale: context.dockSplit.flexScale,
        });
      } else {
        context.dockSplit = null;
        const method = `split${split[0].toUpperCase()}${split.slice(1)}`;
        context.createdPane = context.pane[method]({ activate: false });
      }
      return (context.resolvedPane = context.createdPane);
    };
    return context;
  }

  transitionToClaim(claim) {
    if (this.activeClaim?.target !== claim.target) {
      this.activeClaim?.target.adapter?.onDragLeave?.(this.activeClaim.context);
    }
    this.activeClaim = claim;
  }

  clearActiveClaim(claim = this.activeClaim) {
    // A delayed leave or completed drop belongs to one preview. A newer
    // drag may already be using the same target and have its own frame.
    if (claim !== this.activeClaim) return;
    this.leaveFrame.cancel();
    this.activeClaim = null;
    try {
      claim?.target.adapter?.onDragLeave?.(claim.context);
    } catch (error) {
      console.error(error);
    } finally {
      if (!this.activeClaim) this.hideOverlay();
    }
  }

  updateOverlay(context, proposal) {
    if (
      proposal.showOverlay === false ||
      (!context.target.adapter?.showOverlay && !context.target.builtin)
    ) {
      return this.hideOverlay();
    }
    const split = proposal.allowSplit === false ? null : context.candidateSplit;
    // Use the same pane measurement as hit testing. An adapter may have
    // replaced the drop element when it supplied its own context.
    const element = context.target.builtin ? context.dropElement : null;
    const rect = element ? context.dropRect : context.dropElement.getBoundingClientRect();
    const bounds = context.dockSplit?.bounds ?? boundsForSplit(rect, split);
    // Move a fixed-size, text-free rectangle instead of laying out and painting
    // a new box for every preview. Keep fractional pane bounds intact.
    const transform = `translate(${bounds.left}px, ${bounds.top}px) scale(${bounds.width}, ${bounds.height})`;
    // The dock edge and the adjacent half of the pane share a split direction
    // but preview different destinations on opposite sides of the divider.
    const zone = context.dockSplit ? "dock-edge" : split;
    const previous = this.preview;
    const samePane =
      previous?.element === element &&
      previous.rect.left === rect.left &&
      previous.rect.top === rect.top &&
      previous.rect.width === rect.width &&
      previous.rect.height === rect.height;
    if (!samePane || previous.zone !== zone || previous.transform !== transform) {
      this.overlay.classList.toggle(
        "changing-zone",
        !!element && samePane && previous.zone !== zone,
      );
      if (previous?.transform !== transform) this.overlay.style.transform = transform;
      this.preview = { element, rect, zone, transform };
    }
    // The top layer keeps the preview above every pane item's own stacking
    // contexts and makes these viewport bounds independent of containment.
    if (this.overlay.isConnected && !this.overlay.matches(":popover-open")) {
      this.overlay.showPopover();
    }
    this.overlay.classList.add("visible");
  }

  hideOverlay() {
    this.preview = null;
    this.overlay?.classList.remove("visible", "changing-zone");
    if (this.overlay?.matches(":popover-open")) this.overlay.hidePopover();
  }

  setDropEffect(dataTransfer, effect) {
    if (!dataTransfer) return;
    dataTransfer.dropEffect = effect === "move" ? "move" : effect === "link" ? "link" : "copy";
  }

  rollbackCreatedPane(context) {
    const pane = context?.createdPane;
    if (pane?.isAlive?.() && pane.getItems().length === 0) pane.destroy();
  }
};
