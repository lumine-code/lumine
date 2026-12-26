const transferText = require("./pane-item-transfer-text");
const { normalizePathOpening } = require("../items/path-opener-registry");

function captureStagedViewState(item) {
  const viewState = item.serializeViewState?.();
  return viewState && { viewState, scrollIntentVersion: item.getScrollIntent?.()?.version };
}

function assertClean(item) {
  const state = item.getFileState?.();
  if (state != null && state !== "unmodified") {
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
  #uris = new Set();
  #beforeOpen = new Map();
  #wrappers = [];
  #item;
  #original;
  #stagedText;

  constructor(workspace, uri) {
    this.#workspace = workspace;
    if (uri) {
      this.#uris.add(uri);
      const normalized = normalizePathOpening(workspace.project.resolvePath(uri)).uri;
      if (normalized) this.#uris.add(normalized);
      this.#assertNoCollision();
    }
    // An opener can return a singleton under a different URI or change its
    // cursor before returning. Preserve these states before invoking it.
    for (const item of workspace.getPaneItems()) {
      this.#beforeOpen.set(item, item.serializeViewState?.());
      if (typeof item.getBuffer === "function" && !workspace.isTextEditor(item))
        this.#wrappers.push(item);
    }
  }

  #assertNoCollision() {
    for (const uri of this.#uris) {
      for (const candidate of this.#workspace.getPaneItemsForURI(uri)) {
        if (candidate !== this.#item) assertClean(candidate);
      }
    }
    if (this.#item) assertClean(this.#item);
  }

  // Capture the resolved item before presentation hooks can edit it. A
  // concurrent opener may already have mounted it since the first snapshot.
  willPresent(item) {
    const pane = this.#workspace.paneForItem(item);
    const buffer = item.getBuffer?.();
    const viewStates = new Map();
    const existedBeforeOpen = !!pane || this.#beforeOpen.has(item);
    const capture = (view) => {
      const state = this.#beforeOpen.get(view) ?? view.serializeViewState?.();
      if (state) viewStates.set(view, { state });
    };
    let shared = false;
    if (buffer) {
      // Another split can have been opened while the provider was loading.
      for (const candidate of this.#workspace.getTextEditorsForBuffer(buffer)) {
        if (candidate === item) continue;
        shared = true;
        capture(candidate);
      }
      for (const candidate of this.#wrappers) {
        if (candidate === item || candidate.isDestroyed?.() || candidate.getBuffer() !== buffer)
          continue;
        shared = true;
        capture(candidate);
      }
    }
    if (existedBeforeOpen) capture(item);
    const uri = this.#workspace.getItemURI(item);
    if (uri) this.#uris.add(uri);
    const text = transferText.capture(item);
    this.#item = item;
    this.#original = {
      existedBeforeOpen,
      uri,
      buffer,
      pathRevision: buffer?.getPathRevision?.(),
      pane,
      index: pane?.getItems().indexOf(item),
      activeItem: pane?.getActiveItem(),
      text: existedBeforeOpen || shared ? text : undefined,
      viewStates,
    };
    this.#stagedText = text;
    this.#beforeOpen = null;
    this.#wrappers = null;
  }

  #sameDocument() {
    const { buffer, pathRevision, uri } = this.#original;
    return (
      !buffer?.isDestroyed?.() &&
      this.#workspace.getItemURI(this.#item) === uri &&
      this.#item.getBuffer?.() === buffer &&
      buffer?.getPathRevision?.() === pathRevision
    );
  }

  #assertCurrent(message) {
    if (
      this.#item.isDestroyed?.() ||
      !this.#sameDocument() ||
      !transferText.matches(this.#item, this.#stagedText)
    )
      throw new Error(message);
  }

  assertCanStage(item, transferItem) {
    if (item !== this.#item) throw new Error("The opened pane item changed during transfer");
    this.#assertNoCollision();
    this.#assertCurrent("The target item changed while it was being opened");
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
    this.#original.checkpoint = this.#original.buffer?.createCheckpoint();
  }

  stageText(text) {
    this.#assertCurrent("The target item changed while its text was being transferred");
    this.#assertNoCollision();
    transferText.restore(this.#item, text);
    this.#stagedText = transferText.capture(this.#item);
  }

  stageViewState(state) {
    if (state) this.#item.restoreViewState(state);
    for (const [item, entry] of this.#original.viewStates)
      if (!item.isDestroyed?.()) entry.staged = captureStagedViewState(item);
    this.#assertCurrent("The target item changed while its view was being restored");
  }

  async rollback() {
    const item = this.#item;
    const original = this.#original;
    // Closing a staged TextEditor releases one view, but a surviving split
    // can still own the staged text and the checkpoint that precedes it.
    if (
      !item ||
      (item.isDestroyed?.() && !this.#workspace.isTextEditor(item)) ||
      !this.#sameDocument()
    )
      return;
    const currentPane = this.#workspace.paneForItem(item);
    if (!original.existedBeforeOpen) {
      // Edits made after staging belong to the target user, even on failure.
      if (transferText.matches(item, this.#stagedText)) {
        if (original.text !== undefined) this.#restoreText();
        await currentPane?.destroyItem(item, true);
      }
      return;
    }
    if (currentPane && currentPane !== original.pane && original.pane?.isAlive()) {
      currentPane.moveItemToPane(item, original.pane, original.index);
    } else if (currentPane && currentPane === original.pane) {
      original.pane.moveItem(item, original.index);
    }
    if (original.text !== undefined && transferText.matches(item, this.#stagedText)) {
      this.#restoreText();
    }
    if (original.activeItem && original.pane.hasItem(original.activeItem)) {
      original.pane.activateItem(original.activeItem);
    }
  }

  #restoreText() {
    const item = this.#item;
    const original = this.#original;
    // Compare views before restoring text, which moves shared buffer markers.
    const viewStates = [];
    // Views opened after staging own independent selections, including
    // package items that expose a buffer but are not TextEditors.
    for (const candidate of original.buffer ? this.#workspace.getPaneItems() : [item]) {
      if (candidate.isDestroyed?.() || typeof candidate.serializeViewState !== "function") continue;
      if (original.buffer && candidate.getBuffer?.() !== original.buffer) continue;
      viewStates.push({
        item: candidate,
        state: viewStateForRollback(candidate, original.viewStates.get(candidate)),
      });
    }
    const restored =
      original.checkpoint == null
        ? transferText.matches(item, original.text)
        : original.buffer.revertToCheckpoint(original.checkpoint);
    if (!restored) transferText.restore(item, original.text);
    for (const entry of viewStates) entry.item.restoreViewState(entry.state);
  }
};
