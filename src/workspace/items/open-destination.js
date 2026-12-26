const { defaultLocationForItem, allowedLocationsForItem } = require("../panes/pane-item-locations");

const SPLIT_METHODS = new Map([
  ["left", ["findLeftmostSibling", "splitLeft"]],
  ["right", ["findRightmostSibling", "splitRight"]],
  ["up", ["findTopmostSibling", "splitUp"]],
  ["down", ["findBottommostSibling", "splitDown"]],
]);

// Resolve against the panes that were active at the start of this request.
// A later lookup can see a moved item without following an unrelated focus change.
class OpenDestination {
  constructor(opening, pathOpener, openingPaneFor) {
    const { options, openingWindow, sideEffectOpener } = opening;
    this.opening = opening;
    this.pathOpener = pathOpener;
    this.openingPaneFor = openingPaneFor;
    this.splitRelativeToPane = options.pane && SPLIT_METHODS.has(options.split);
    this.reuseSibling = this.splitRelativeToPane && options.reuseSplitSibling;
    this.scoped = openingWindow || this.reuseSibling;
    this.usePathLookup = !sideEffectOpener && (this.scoped || (pathOpener && !options.split));
    this.preferredLocation = options.location;
  }

  findPathDestination() {
    const { opening, openingPaneFor, pathOpener: opener, reuseSibling } = this;
    const { options, workspace, openingWindow, providedItem, uri } = opening;
    const { pane: requestedPane, searchAllPanes } = options;
    if (openingWindow || reuseSibling) {
      const split = SPLIT_METHODS.get(options.split);
      const candidates = opening.openerCandidates(uri, opener, providedItem);
      const findItem = (pane) => {
        if (
          pane.isDestroyed() ||
          (openingWindow && pane.getContainer()?.getWindow() !== openingWindow)
        )
          return;
        if (providedItem) return pane.hasItem(providedItem) ? providedItem : undefined;
        return uri
          ? workspace.itemForPathOpener(pane, uri, opener, options, candidates.get(pane) ?? [])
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
        item: workspace.itemForPathOpener(requestedPane, uri, opener, options),
      };
    }

    const panes = opening.openerCandidates(uri, opener);
    for (const [pane, candidates] of panes) {
      const item = workspace.itemForPathOpener(pane, uri, opener, options, candidates);
      if (!item) continue;
      if (searchAllPanes) return { pane, item };

      const target = openingPaneFor(pane.getContainer());
      return {
        pane: target,
        item: target === pane ? item : workspace.itemForPathOpener(target, uri, opener, options),
      };
    }

    const pane =
      requestedPane ||
      (searchAllPanes ? undefined : openingPaneFor(workspace.getActivePaneContainer()));
    return {
      pane,
      item:
        pane && !opening.ownsPane(pane)
          ? workspace.itemForPathOpener(pane, uri, opener, options)
          : undefined,
    };
  }

  // A candidate pane is provisional until the opener has chosen a location.
  findCandidate() {
    const { opening, openingPaneFor, pathOpener } = this;
    const { workspace, uri, item, options } = opening;
    let searchPane, existingItem;
    const destination = this.usePathLookup ? this.findPathDestination() : null;
    if (destination) {
      ({ pane: searchPane, item: existingItem } = destination);
      this.preparedPathItem = existingItem != null;
    } else {
      searchPane =
        options.pane ||
        (options.searchAllPanes
          ? item
            ? workspace.paneForItem(item)
            : workspace.paneForURI(uri)
          : openingPaneFor(
              workspace.paneContainerForURI(uri) || workspace.getActivePaneContainer(),
            ));
      existingItem = item
        ? searchPane?.hasItem(item)
        : uri && workspace.itemForPathOpener(searchPane, uri, pathOpener, options);
    }

    return { searchPane, existingItem, pendingSplit: destination?.pendingSplit };
  }

  prepareReuse({ searchPane, existingItem, pendingSplit }) {
    const { opening, openingPaneFor, preferredLocation, scoped } = this;
    const { workspace, openRequest, uri, options, preservePendingInBackground } = opening;
    const destinationPane =
      existingItem || scoped
        ? searchPane
        : options.pane ||
          openingPaneFor(workspace.paneContainers[preferredLocation] || workspace.getCenter());
    if (pendingSplit) return;
    this.reuseRequest = openRequest;
    opening.requests.prepare(
      openRequest,
      destinationPane,
      options.pending &&
        options.activateItem !== false &&
        workspace.config.get("core.allowPendingPaneItems"),
    );
    const incomingReuse = opening.requests.getForPane(destinationPane);
    if (existingItem || incomingReuse?.uri === uri) {
      if (preservePendingInBackground) opening.requests.bindPane(openRequest, destinationPane);
      else opening.requests.activate(openRequest);
    }
  }

  lookupExisting() {
    const { opening, openingPaneFor, pathOpener, splitRelativeToPane } = this;
    const { workspace, options, uri } = opening;
    let item = opening.item;
    let pane, itemExistsInWorkspace;
    const existingFilePane =
      pathOpener && options.searchAllPanes && !options.split
        ? workspace.paneForPathOpener(uri, pathOpener, options)
        : null;
    if (existingFilePane) {
      pane = existingFilePane;
    } else if (options.pane) {
      pane = options.pane;
    } else if (options.searchAllPanes) {
      pane = item
        ? workspace.paneForItem(item)
        : workspace.paneForPathOpener(uri, pathOpener, options);
    } else {
      // If an item with the given URI is already in the workspace, assume
      // that item's pane container is the preferred location for that URI.
      let container;
      if (uri) container = workspace.paneContainerForPathOpener(uri, pathOpener, options);
      if (!container) container = workspace.getActivePaneContainer();

      // The `split` option affects where we search for the item.
      pane = openingPaneFor(container);
      const split = SPLIT_METHODS.get(options.split);
      if (split) pane = pane[split[0]]();
    }
    // An explicit pane and split describe a new destination. Do not find
    // the URI in the anchor pane: doing so would turn a drop at the pane's
    // edge into a no-op instead of opening a distinct editor in the split.
    if (pane && !splitRelativeToPane) {
      if (item) {
        itemExistsInWorkspace = pane.hasItem(item);
      } else {
        item = workspace.itemForPathOpener(pane, uri, pathOpener, options);
        itemExistsInWorkspace = item != null;
      }
    }

    this.pane = pane;
    opening.item = item;
    this.itemExists = itemExistsInWorkspace;
  }

  lookupPath() {
    const { pane, item, pendingSplit } = this.findPathDestination();
    this.pane = pane;
    this.opening.item = item;
    this.pendingSplit = pendingSplit;
  }

  offerPendingItem() {
    const { opening, pane, reuseRequest, scoped: scopedDestination, preferredLocation } = this;
    const { workspace, options } = opening;
    if (opening.item || (options.split && !(this.reuseSibling && !this.pendingSplit))) return;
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
        (typeof candidate.getFileState !== "function" || candidate.getFileState() === "unmodified")
      ) {
        reuseRequest.item = candidate;
        reuseRequest.oldURI = workspace.getItemURI(candidate);
      }
    }
  }

  // Resolve singletons before choosing the final pane. Defer creation of split
  // panes until presentation has been approved.
  acceptItem(itemOrURI, itemWasProvided) {
    const { opening, openingPaneFor, preferredLocation, splitRelativeToPane } = this;
    const { workspace, options } = opening;
    let { pane, pendingSplit } = this;
    let item = opening.item;
    const singleton = opening.registry.getItemForSingletonKey(item.getSingletonKey?.());
    if (singleton && singleton !== item) {
      if (!itemWasProvided) opening.discardUnpresentedItem();
      opening.item = item = singleton;
    }

    // An opener may return an item that is already in the workspace, e.g.
    // a package reusing a singleton view for its URI. Adding such an item
    // to a second pane is illegal, so activate it where it already lives.
    const existingPane = workspace.paneForItem(item);
    if (existingPane) {
      pane = existingPane;
      pendingSplit = undefined;
    } else if (options.pane && !(this.usePathLookup && this.scoped)) {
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

      const container = workspace.paneContainers[location] || workspace.getCenter();
      pane = openingPaneFor(container);
      if (!pane || pane.isDestroyed() || !opening.ownsPane(pane)) {
        opening.abortOpening();
        opening.discardUnpresentedItem();
        return;
      }

      const split = SPLIT_METHODS.get(options.split);
      if (split) {
        const sibling = pane[split[0]]();
        if (sibling === pane) pendingSplit = { pane, direction: options.split };
        else pane = sibling;
      }
    }

    // Asked once the item exists, since only then is it known to be an
    // editor rather than a view a package opened. An item already living in
    // the workspace is being activated rather than added, and is never
    // refused.
    if (!existingPane && workspace.textEditorLimitReached(item, pane, options)) {
      workspace.reportTextEditorLimit(itemOrURI, options);
      // Built a moment ago and never shown; leaving it would strand its
      // buffer in the project.
      if (!itemWasProvided) opening.discardUnpresentedItem();
      return;
    }

    this.pane = pane;
    this.pendingSplit = pendingSplit;
    return true;
  }
}
module.exports = { SPLIT_METHODS, OpenDestination };
