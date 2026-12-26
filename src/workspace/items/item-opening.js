const path = require("node:path");
const waitWithSignal = require("../../base/wait-with-signal");
const { normalizePathOpening } = require("./path-opener-registry");
const { OpenDestination } = require("./open-destination");
const presentItem = require("./present-item");
const OPEN_INTERRUPTED = Symbol("open interrupted");

function protocolForURI(uri) {
  try {
    return new URL(uri).protocol;
  } catch {
    return null;
  }
}

// One operation owns its cancellation signal and URI slot until presentation
// or cleanup. Only the request object is shared with the pane reuse tracker.
module.exports = class ItemOpening {
  constructor(
    workspace,
    {
      requests,
      registry,
      probe,
      openRequest,
      openingWindow,
      transferDestination,
      ownsPane,
      openerCandidates,
      discardRetired,
    },
  ) {
    this.workspace = workspace;
    this.requests = requests;
    this.registry = registry;
    this.probe = probe;
    this.openRequest = openRequest;
    this.openingWindow = openingWindow;
    this.transferDestination = transferDestination;
    this.ownsPane = ownsPane;
    this.openerCandidates = openerCandidates;
    this.discardRetired = discardRetired;
    this.requestSignal = openRequest.controller.signal;
    this.abortOpening = () => openRequest.controller.abort();
    this.releaseIncoming = this.releaseIncoming.bind(this);
  }

  isCurrent() {
    return this.requests.isCurrent(this.openRequest);
  }

  isInOpeningWindow(pane) {
    const { openingWindow, options } = this;
    return (
      !openingWindow ||
      (!openingWindow.isDestroyed() &&
        options.pane.getContainer()?.getWindow() === openingWindow &&
        pane?.getContainer()?.getWindow() === openingWindow &&
        !pane.isDestroyed())
    );
  }

  releaseIncoming() {
    const { workspace, incoming, uri, sideEffectOpener } = this;
    if (!incoming) return;
    const { promise, resolve } = incoming;
    this.incoming = null;
    const pending = workspace.incoming.get(uri);
    if (pending?.get(sideEffectOpener) === promise) {
      pending.delete(sideEffectOpener);
      if (pending.size === 0) workspace.incoming.delete(uri);
    }
    resolve();
  }

  async waitForOpen(operation, { createsItem = false } = {}) {
    const { openRequest, requestSignal, sideEffectOpener } = this;
    try {
      // An external action already started by a provider owns its slot
      // until it finishes. All other waits can be interrupted.
      if (createsItem && sideEffectOpener) return await operation;
      const result = await waitWithSignal(operation, requestSignal, () => OPEN_INTERRUPTED);
      if (result !== OPEN_INTERRUPTED) return result;

      if (createsItem) {
        const discard = this.discardRetired.bind(null, this.uri);
        void Promise.resolve(operation).then(discard, () => {});
      }
      if (openRequest.synchronousFailure) throw openRequest.synchronousFailure.error;
    } catch (error) {
      const synchronousFailure = openRequest.synchronousFailure;
      if (!this.isCurrent() && !(synchronousFailure && synchronousFailure.error === error)) {
        return;
      }
      throw error;
    }
  }

  discardUnpresentedItem() {
    const { item, providedItem, workspace } = this;
    if (
      item &&
      item !== providedItem &&
      item !== this.discardedItem &&
      !item.isDestroyed?.() &&
      !workspace.paneForItem(item)
    ) {
      this.discardedItem = item;
      try {
        item.destroy?.();
      } catch (error) {
        this.itemDisposalFailure = error;
        throw error;
      }
    }
  }

  finish(failure) {
    const { openRequest, requestSignal, releaseIncoming } = this;
    const failed = !!failure,
      openFailure = failure?.error;
    let cleanupFailure = this.itemDisposalFailure;
    try {
      if (failed || !this.isCurrent()) {
        this.discardUnpresentedItem();
      }
    } catch (error) {
      cleanupFailure = error;
    }
    try {
      this.requests.finish(openRequest);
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
    if (!this.opened || this.requests.isCancelled(openRequest)) return;
    return this.item;
  }

  reserveIncoming(pending) {
    const { workspace, uri, sideEffectOpener, requestSignal, releaseIncoming } = this;
    if (!pending) {
      pending = new Map();
      workspace.incoming.set(uri, pending);
    }
    const incoming = Promise.withResolvers();
    this.incoming = incoming;
    pending.set(sideEffectOpener, incoming.promise);
    // A retired item can still settle and be disposed later. It must not
    // hold up the next opening. An external action may already have run.
    if (!sideEffectOpener) requestSignal.addEventListener("abort", releaseIncoming, { once: true });
  }

  // Keep the asynchronous boundaries in one place. A lookup that can finish
  // synchronously must claim its pane before a later request can supersede it.
  async perform(itemOrURI, options) {
    const { workspace, openRequest, requestSignal } = this;
    this.providedItem = typeof itemOrURI === "string" ? undefined : itemOrURI;
    let uri, pathOpener;
    if (!this.isCurrent()) return;
    const openingPanes = new Map(
      Object.values(workspace.paneContainers).map((container) => [
        container,
        container.getActivePane(),
      ]),
    );
    const openingPaneFor = (container) => openingPanes.get(container) ?? container.getActivePane();
    if (typeof itemOrURI === "string") {
      ({ uri, options } = normalizePathOpening(workspace.project.resolvePath(itemOrURI), options));
      if (typeof uri === "string" && path.isAbsolute(uri)) {
        let moves = workspace.fileDocuments.getPendingFileMoves(uri);
        while (moves.length > 0) {
          await this.waitForOpen(Promise.allSettled(moves.map(({ settled }) => settled)));
          if (!this.isCurrent()) return;
          // A new file at the requested spelling still belongs to that path.
          // Follow confirmed moves only when that spelling has disappeared.
          const kind = await this.waitForOpen(this.probe.kind(uri, requestSignal));
          if (!this.isCurrent()) return;
          if (!kind) {
            for (const move of moves) uri = move.remapPath(uri);
          }
          moves = workspace.fileDocuments.getPendingFileMoves(uri);
        }
        openRequest.filePath = uri;
        if (options.pathKind == null) {
          const kind = await this.waitForOpen(this.probe.kind(uri, requestSignal));
          if (!this.isCurrent()) return;
          options = { ...options, pathKind: kind ?? "file" };
        }
      }
    } else if (itemOrURI) {
      this.item = itemOrURI;
      if (typeof itemOrURI.getURI === "function") uri = itemOrURI.getURI();
    }

    this.uri = uri;
    this.options = options;
    this.preservePending = options.preservePending === true && !options.pending;
    this.preservePendingInBackground =
      this.preservePending && options.activateItem === false && options.activatePane === false;
    openRequest.uri = uri;
    if (!this.item && uri) pathOpener = workspace.resolvePathOpener(uri, options);
    openRequest.pathOpener = pathOpener;
    if (pathOpener?.presentsItem) {
      // The provider opens a different resource, e.g. an image in a folder.
      // Let that open own tab reuse, presentation and the did-open event.
      const pane = options.pane ?? openingPaneFor(workspace.getCenter());
      this.requests.bindPane(openRequest, pane);
      if (!this.isCurrent()) return;
      const opening = { ...options, pane, signal: requestSignal };
      this.item = await this.waitForOpen(
        workspace.createItemForURI(uri, opening, null, openRequest),
        {
          createsItem: true,
        },
      );
      if (!this.item || !this.isCurrent()) return;
      const destination = workspace.paneForItem(this.item);
      if (!destination) {
        this.discardUnpresentedItem();
        return;
      }
      this.opened = this.isInOpeningWindow(destination);
      return;
    }

    const sideEffectOpener = pathOpener?.sideEffect === true ? pathOpener : undefined;
    this.sideEffectOpener = sideEffectOpener;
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
    const target = new OpenDestination(this, pathOpener, openingPaneFor);
    let waitedForDestination = false;
    if ((!options.split || target.reuseSibling) && !sideEffectOpener) {
      const candidate = target.findCandidate();
      if (
        !candidate.existingItem &&
        !this.item &&
        !options.pane &&
        !target.preferredLocation &&
        uri &&
        workspace.enablePersistence
      ) {
        target.preferredLocation = await this.waitForOpen(workspace.itemLocationStore.load(uri));
        waitedForDestination = true;
        if (!this.isCurrent()) return;
      }
      target.prepareReuse(candidate);
      if (target.reuseRequest && !this.isCurrent()) return;
    }

    if (uri) {
      // Item openings share a URI slot to preserve pane presentation order.
      // An external action can wait independently of that slot.
      let pending = workspace.incoming.get(uri);
      while (pending?.has(sideEffectOpener)) {
        await this.waitForOpen(pending.get(sideEffectOpener));
        waitedForDestination = true;
        if (!this.isCurrent()) return;
        pending = workspace.incoming.get(uri);
      }

      this.reserveIncoming(pending);
    }

    if (!this.isCurrent()) return;
    if (!lumine.config.get("core.allowPendingPaneItems")) {
      options.pending = false;
    }

    // Avoid adding URLs as recent documents to work-around this Spotlight crash:
    // https://github.com/atom/atom/issues/10071
    if (uri && (!protocolForURI(uri) || process.platform === "win32")) {
      workspace.applicationDelegate.addRecentDocument(uri);
    }

    if (target.usePathLookup) {
      // Recheck the destination after yielding. Activation itself can also
      // move or invalidate an item synchronously through an abort listener.
      if (target.preparedPathItem && !waitedForDestination) {
        await Promise.resolve();
        if (!this.isCurrent()) return;
        waitedForDestination = true;
      }
      target.lookupPath();
      if (this.item && !waitedForDestination) {
        await Promise.resolve();
        if (!this.isCurrent()) return;
        target.lookupPath();
      }
      target.itemExists = this.item != null;
      this.item ??= this.providedItem;
    } else if (this.item || uri) {
      target.lookupExisting();
    }
    if (this.item && !target.usePathLookup) await Promise.resolve();
    if (!this.isCurrent()) return;
    if (!this.isInOpeningWindow(target.pane)) {
      this.abortOpening();
      return;
    }
    if (!target.itemExists) {
      const provided = this.item != null;
      if (!this.isCurrent()) return;
      target.offerPendingItem();
      if (!this.item)
        this.item = await this.waitForOpen(
          workspace.createItemForURI(uri, options, target.reuseRequest, openRequest),
          { createsItem: true },
        );
      if (!this.isCurrent()) {
        if (
          this.item &&
          this.item !== this.providedItem &&
          requestSignal.aborted &&
          !sideEffectOpener
        ) {
          void this.discardRetired(uri, this.item);
          this.item = undefined;
        } else this.discardUnpresentedItem();
        return;
      }
      if (!this.item || !target.acceptItem(itemOrURI, provided)) return;
    }
    this.opened = presentItem(this, target);
  }
};
