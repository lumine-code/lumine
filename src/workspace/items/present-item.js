const TextEditor = require("../../editor/text-editor");
const { SPLIT_METHODS } = require("./open-destination");

function revealInitialPosition(item, options, isDestinationCurrent) {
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
    if (!isDestinationCurrent()) return false;
    if (typeof item.unfoldBufferRow === "function") {
      item.unfoldBufferRow(initialLine);
    }
    if (!isDestinationCurrent()) return false;
    if (typeof item.scrollToBufferPosition === "function") {
      item.scrollToBufferPosition([initialLine, initialColumn], {
        mode: "zone",
      });
    }
    if (!isDestinationCurrent()) return false;
  }
  return true;
}

function triggerOpenHook(workspace, item, isDestinationCurrent) {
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
    workspace.packageManager.hooks.trigger(`${hookItem}:${hookName}`);
  }
  return isDestinationCurrent();
}

// Every presentation hook can synchronously close, transfer or replace the
// item. Revalidate after each observable step, including cursor placement.
function presentItem(opening, target) {
  const {
    workspace,
    openingWindow,
    item,
    uri,
    options,
    openRequest,
    transferDestination,
    preservePending,
    preservePendingInBackground,
  } = opening;
  const { reuseSibling, reuseRequest, pendingSplit } = target;
  let pane = target.pane;
  const isDestinationCurrent = () => {
    if (
      !opening.isInOpeningWindow(pane) ||
      (openingWindow && opening.registry.hasItem(item) && !pane.hasItem(item))
    )
      opening.abortOpening();
    return opening.isCurrent();
  };
  const allowPresentation = () =>
    !options.activation || opening.requests.allowPresentation(openRequest);
  if (!isDestinationCurrent()) {
    opening.discardUnpresentedItem();
    return;
  }

  if (preservePendingInBackground || (options.split && (!reuseSibling || pendingSplit)))
    opening.requests.bindPane(openRequest, pane);
  else opening.requests.activate(openRequest, pane);
  if (!isDestinationCurrent()) {
    opening.discardUnpresentedItem();
    return;
  }
  if (reuseRequest?.reused) workspace.recordReusedPendingItemURI(reuseRequest);
  // Presentation can clear or replace pending state. Stop observing before
  // our own successful open changes it, so only external changes cancel us.
  opening.requests.stopTracking(openRequest);
  if (!isDestinationCurrent()) {
    opening.discardUnpresentedItem();
    return;
  }

  // A split is a presentation detail, so materialize it only after the
  // opener has produced an item and every refusal path has passed. Passing
  // the item into Pane's constructor means the pane enters the DOM already
  // populated; the empty-pane logo can never occupy an intermediate frame.
  if (pendingSplit) {
    if (!allowPresentation()) return;
    const method = SPLIT_METHODS.get(pendingSplit.direction)[1];
    pane = pendingSplit.pane[method]({
      items: [item],
      activate: options.activatePane !== false,
    });
    if (!isDestinationCurrent()) {
      opening.discardUnpresentedItem();
      return;
    }
    opening.requests.bindPane(openRequest, pane);
    if (!isDestinationCurrent()) {
      opening.discardUnpresentedItem();
      return;
    }
    if (options.pending) pane.setPendingItem(item);
  }

  const keepSelection = opening.requests.shouldOpenInBackground(openRequest, pane);
  if (keepSelection && pane.hasItem(item)) {
    return true;
  }
  if (!options.pending && !preservePending && pane.getPendingItem() === item) {
    if (!allowPresentation()) return;
    pane.clearPendingItem();
  }
  if (!isDestinationCurrent()) return;

  transferDestination?.willPresent(item);
  workspace.itemOpened(item);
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
  if (!revealInitialPosition(item, options, isDestinationCurrent)) return;
  const index = pane.getActiveItemIndex();
  workspace.emitter.emit("did-open", { uri, pane, item, index });
  if (!isDestinationCurrent()) return;
  return triggerOpenHook(workspace, item, isDestinationCurrent);
}

module.exports = presentItem;
