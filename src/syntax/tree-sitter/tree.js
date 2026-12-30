const { Tree } = require("web-tree-sitter");
const { idleDisposals } = require("../../base/idle-disposal-queue");

// A native finalizer drains every unreachable tree in one renderer task.
// Retain the raw Tree until its public owner (including nodes and cursors)
// is collected, then release trees in small batches through the public API.
const dispose = (tree) => {
  if (!require("./runtime").failure) Tree.prototype.delete.call(tree);
};
const finalizer = new FinalizationRegistry((tree) => {
  idleDisposals.add(tree, dispose);
});

module.exports = function ownTree(tree) {
  // Each view has its own source and revision. Nodes and cursors retain
  // their receiving proxy, whose metadata holds this one lifetime owner.
  // Never register several finalizers for the same native handle.
  const owner = { view: () => new Proxy(tree, {}) };
  finalizer.register(owner, tree);
  return owner;
};
