const { Disposable, Emitter } = require("@lumine-code/event-kit");

// A continuous geometry change can come from a pointer gesture or an
// animation. Width-derived editor work follows the same settling policy for
// both; pointer shielding belongs only to the gesture owner in layout-drag.
const emitter = new Emitter();
let activeResizes = 0;
let movingSubtree = null;

let movingFocus = null;

function moveWithSelection(parent, element, reference) {
  return withPaneSelection(element, () => parent.moveBefore(element, reference));
}

// A split can move the axis, the pane and then the item. Inspect and restore
// the range once around the whole operation, including a failed transfer.
function withPaneSelection(element, move) {
  const document = element?.ownerDocument;
  const active = document?.activeElement;
  // Inputs own their selection separately. Even asking for an empty
  // DOM range can force layout between two steps of a split.
  if (
    !active ||
    active === movingFocus ||
    !element.contains(active) ||
    active.localName === "input" ||
    active.localName === "textarea"
  )
    return move();
  const previous = movingFocus;
  movingFocus = active;
  try {
    return preserveRange(document, element, active, move);
  } finally {
    movingFocus = previous;
  }
}

// Chromium preserves focus during an atomic move but can collapse a native
// text selection at the old insertion point. Preserve the two endpoints,
// including direction, without reading the selected text.
function preserveRange(document, element, active, move) {
  const selection = document.getSelection();
  if (
    !selection ||
    !element.contains(selection.anchorNode) ||
    !element.contains(selection.focusNode)
  )
    return move();

  // Selection.isCollapsed flushes Chromium layout even for cached ranges.
  const range = selection.getRangeAt(0);
  if (range.collapsed) return move();
  const { anchorNode, anchorOffset, focusNode, focusOffset } = selection;
  // connectedMoveCallback can synchronously edit a selected text node,
  // replace a row or choose another range. Watch only these two endpoints.
  const changes = new document.defaultView.MutationObserver(() => {});
  const options = { characterData: true, childList: true };
  changes.observe(anchorNode, options);
  if (focusNode !== anchorNode) changes.observe(focusNode, options);
  // Pane activation can give focus back after a move observer took it.
  let lostFocus = false;
  const retire = () => {
    lostFocus = true;
  };
  active.addEventListener("blur", retire);
  try {
    return move();
  } finally {
    active.removeEventListener("blur", retire);
    const edited = changes.takeRecords().length > 0;
    changes.disconnect();
    if (
      !edited &&
      !lostFocus &&
      range.collapsed &&
      !element.contains(range.startContainer) &&
      selection.rangeCount === 1 &&
      selection.getRangeAt(0) === range &&
      document.activeElement === active &&
      element.ownerDocument === document &&
      element.isConnected &&
      element.contains(anchorNode) &&
      element.contains(focusNode)
    )
      selection.setBaseAndExtent(anchorNode, anchorOffset, focusNode, focusOffset);
  }
}

// An atomic layout move delivers connectedMoveCallback before the old
// container has been removed. Its caller measures the completed layout.
function moveWithDeferredResize(parent, element, reference) {
  const previous = movingSubtree;
  movingSubtree = element;
  try {
    moveWithSelection(parent, element, reference);
  } finally {
    movingSubtree = previous;
  }
}

function isMoveResizeDeferred(element) {
  return movingSubtree?.contains(element) ?? false;
}

function beginLayoutResize() {
  activeResizes++;
  return new Disposable(() => {
    activeResizes--;
    if (activeResizes === 0) emitter.emit("did-end");
  });
}

function isLayoutResizeActive() {
  return activeResizes > 0;
}

function onDidEndLayoutResize(callback) {
  return emitter.on("did-end", callback);
}

module.exports = {
  beginLayoutResize,
  isLayoutResizeActive,
  onDidEndLayoutResize,
  moveWithDeferredResize,
  moveWithSelection,
  withPaneSelection,
  isMoveResizeDeferred,
};
