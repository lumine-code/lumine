const { Disposable, Emitter } = require("@lumine-code/event-kit");

// A continuous geometry change can come from a pointer gesture or an
// animation. Width-derived editor work follows the same settling policy for
// both; pointer shielding belongs only to the gesture owner in layout-drag.
const emitter = new Emitter();
let activeResizes = 0;
let movingSubtree = null;

// An atomic layout move delivers connectedMoveCallback before the old
// container has been removed. Its caller measures the completed layout.
function moveWithDeferredResize(parent, element, reference) {
  const previous = movingSubtree;
  movingSubtree = element;
  try {
    parent.moveBefore(element, reference);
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
  isMoveResizeDeferred,
};
