const Point = require("../../text/point");

// Owns a buffer position while the layout needed to restore an anchor is
// unavailable. Ownership can move from a model to its view without replacing
// the tracker, so buffer savepoints can still roll back the position.
module.exports = class PendingScrollAnchor {
  constructor(anchor, buffer) {
    this.anchor = anchor;
    this.tracker =
      anchor.type === "row" && buffer
        ? buffer.trackTransactionPosition(Point.fromObject(anchor.bufferPosition))
        : null;
  }

  snapshot() {
    const position = this.tracker?.position;
    return position && position !== this.anchor.bufferPosition
      ? { ...this.anchor, bufferPosition: position }
      : this.anchor;
  }

  dispose() {
    this.tracker?.dispose();
    this.tracker = null;
  }
};
