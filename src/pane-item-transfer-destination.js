const transferText = require("./pane-item-transfer-text");

function captureStagedViewState(item) {
  const viewState = item.serializeViewState?.();
  return viewState && { viewState, scrollIntentVersion: item.getScrollIntent?.()?.version };
}

function assertNoCollision(uri, items) {
  if (
    uri &&
    items.some(
      (item) =>
        item.getURI?.() === uri &&
        item.getFileState?.() !== "unmodified" &&
        item.getFileState?.() != null,
    )
  ) {
    throw new Error("The target window already has unsaved changes for this file");
  }
}

function viewStateForRollback(item, captured) {
  const current = item.serializeViewState();
  if (!captured) return current;
  if (!captured.staged) return captured.state;

  const state = { ...current };
  const { viewState: staged, scrollIntentVersion } = captured.staged;
  if (JSON.stringify(current.selections) === JSON.stringify(staged.selections)) {
    state.selections = captured.state.selections;
  }
  // Applying the staged anchor can change the visible row after capture.
  // Only a new scroll request should supersede the destination's saved view.
  const currentIntent = item.getScrollIntent?.();
  const unchangedVerticalScroll =
    scrollIntentVersion === undefined
      ? current.scrollTopRow === staged.scrollTopRow
      : currentIntent?.version === scrollIntentVersion;
  if (unchangedVerticalScroll) {
    state.scrollTopRow = captured.state.scrollTopRow;
    if (captured.state.scrollAnchor) state.scrollAnchor = captured.state.scrollAnchor;
    else delete state.scrollAnchor;
  } else if (currentIntent?.pendingReveal) {
    // Let the pending reveal render after restoring the text.
    delete state.scrollTopRow;
    delete state.scrollAnchor;
  }
  if (current.scrollLeftColumn === staged.scrollLeftColumn) {
    state.scrollLeftColumn = captured.state.scrollLeftColumn;
  }
  return state;
}

// Owns the destination state until a remote pane item has been accepted.
// The transfer scope owns transport, pane placement, and source acknowledgement.
module.exports = class PaneItemTransferDestination {
  #workspace;
  #beforeOpen;
  #item;
  #original;
  #stagedText;

  constructor(workspace, uri) {
    this.#workspace = workspace;
    const items = [...new Set(workspace.getPaneItems())];
    assertNoCollision(uri, items);
    // Reopening an existing item can emit opener hooks before its Promise
    // resolves. Save its view state before those hooks change it.
    const viewStates = new Map(
      items
        .filter((item) => typeof item.serializeViewState === "function")
        .map((item) => [item, item.serializeViewState()]),
    );
    this.#beforeOpen = { items, viewStates };
  }

  captureOpenedItem(item, pane) {
    const { items, viewStates } = this.#beforeOpen;
    const existedBeforeOpen = items.includes(item);
    const sharedBufferItem =
      !existedBeforeOpen &&
      typeof item.getBuffer === "function" &&
      items.some((candidate) => candidate.getBuffer?.() === item.getBuffer());
    this.#item = item;
    this.#original = {
      existedBeforeOpen,
      pane,
      index: pane.getItems().indexOf(item),
      activeItem: pane.getActiveItem(),
      text: existedBeforeOpen || sharedBufferItem ? transferText.capture(item) : undefined,
      viewState: existedBeforeOpen ? viewStates.get(item) : undefined,
      sharedViewStates:
        typeof item.getBuffer === "function"
          ? items
              .filter(
                (candidate) =>
                  candidate !== item &&
                  candidate.getBuffer?.() === item.getBuffer() &&
                  typeof candidate.serializeViewState === "function",
              )
              .map((candidate) => ({ item: candidate, state: viewStates.get(candidate) }))
          : [],
    };
    this.#stagedText = transferText.capture(item);
    this.#beforeOpen = null;
  }

  assertCanStage(transferItem) {
    const item = this.#item;
    assertNoCollision(transferItem.uri, this.#workspace.getPaneItems());
    if (Object.hasOwn(transferItem, "modifiedText") && typeof item.setText !== "function") {
      throw new Error("The target item cannot restore the transferred content");
    }
    if (transferItem.textTransfer && !item.getBuffer?.()?.getTextSnapshot)
      throw new Error("The target item cannot restore chunked text");
    if (transferItem.textEditorState && typeof item.restoreViewState !== "function") {
      throw new Error("The target item cannot restore the transferred view state");
    }
  }

  checkpointText() {
    if (this.#original.text === undefined) return;
    const buffer = this.#item.getBuffer?.();
    this.#original.buffer = buffer;
    this.#original.checkpoint = buffer?.createCheckpoint();
  }

  stageText(text) {
    if (!transferText.matches(this.#item, this.#stagedText))
      throw new Error("The target item changed while its text was being transferred");
    transferText.restore(this.#item, text);
  }

  stageViewState(state) {
    if (state) this.#item.restoreViewState(state);
    this.#stagedText = transferText.capture(this.#item);
    this.#original.stagedViewState = captureStagedViewState(this.#item);
    for (const entry of this.#original.sharedViewStates)
      entry.staged = captureStagedViewState(entry.item);
  }

  async rollback() {
    const item = this.#item;
    const original = this.#original;
    const currentPane = this.#workspace.paneForItem(item);
    if (!original.existedBeforeOpen) {
      // Edits made after staging belong to the target user, even on failure.
      if (transferText.matches(item, this.#stagedText)) {
        if (original.text !== undefined) this.#restoreText();
        await currentPane?.destroyItem(item, true);
      }
      return;
    }
    if (currentPane && currentPane !== original.pane && !original.pane.isDestroyed()) {
      currentPane.moveItemToPane(item, original.pane, original.index);
    } else if (currentPane === original.pane) {
      original.pane.moveItem(item, original.index);
    }
    if (original.text !== undefined && transferText.matches(item, this.#stagedText)) {
      this.#restoreText();
    }
    if (original.activeItem && original.pane.getItems().includes(original.activeItem)) {
      original.pane.activateItem(original.activeItem);
    }
  }

  #restoreText() {
    const item = this.#item;
    const original = this.#original;
    // Compare views before restoring text, which moves shared buffer markers.
    const snapshots = new Map(original.sharedViewStates.map((entry) => [entry.item, entry]));
    if (original.viewState) {
      snapshots.set(item, { state: original.viewState, staged: original.stagedViewState });
    }
    const sharedItems = original.buffer
      ? this.#workspace.getPaneItems().filter((item) => item.getBuffer?.() === original.buffer)
      : [item];
    const viewStates = sharedItems.flatMap((item) =>
      item.isDestroyed?.() || typeof item.serializeViewState !== "function"
        ? []
        : [{ item, state: viewStateForRollback(item, snapshots.get(item)) }],
    );
    if (original.checkpoint == null || !original.buffer.revertToCheckpoint(original.checkpoint)) {
      transferText.restore(item, original.text);
    }
    for (const entry of viewStates) entry.item.restoreViewState(entry.state);
  }
};
