const SPLITS = new Set(["left", "right", "up", "down"]);
const DOCK_EDGE_SIZE = 20;

// Only the edge facing the editor can grow. A bottom dock's tab strip has
// its own insertion target, so measure its band from the top of the content.
function dockSplitForPoint(location, container, pane, content, x, y) {
  switch (location) {
    case "left":
      return pane.right === container.right && x >= container.right - DOCK_EDGE_SIZE
        ? "right"
        : null;
    case "right":
      return pane.left === container.left && x <= container.left + DOCK_EDGE_SIZE ? "left" : null;
    case "bottom":
      return pane.top === container.top && y <= content.top + DOCK_EDGE_SIZE ? "up" : null;
  }
  return null;
}

function boundsForDockSplit(rect, split, size) {
  const { left, top, width, height } = rect;
  if (split === "up") return { left, top: top - size, width, height: size };
  return { left: split === "right" ? rect.right : left - size, top, width: size, height };
}

function splitForPoint(rect, x, y) {
  if (!rect || rect.width <= 0 || rect.height <= 0) return null;
  const relativeX = (x - rect.left) / rect.width;
  const relativeY = (y - rect.top) / rect.height;
  if (relativeX < 1 / 3) return "left";
  if (relativeX > 2 / 3) return "right";
  if (relativeY < 1 / 3) return "up";
  if (relativeY > 2 / 3) return "down";
  return null;
}

function boundsForSplit(rect, split) {
  const bounds = { left: rect.left, top: rect.top, width: rect.width, height: rect.height };
  switch (split) {
    case "left":
      bounds.width /= 2;
      break;
    case "right":
      bounds.left += bounds.width / 2;
      bounds.width /= 2;
      break;
    case "up":
      bounds.height /= 2;
      break;
    case "down":
      bounds.top += bounds.height / 2;
      bounds.height /= 2;
      break;
  }
  return bounds;
}

module.exports = { SPLITS, splitForPoint, boundsForSplit, dockSplitForPoint, boundsForDockSplit };
