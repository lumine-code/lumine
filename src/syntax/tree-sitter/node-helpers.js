const Range = require("../../text/range");

// Compares “informal” points like the ones in a Tree-sitter tree; saves us
// from having to convert them to actual `Point`s.
function comparePoints(a, b) {
  const rows = a.row - b.row;
  if (rows === 0) {
    return a.column - b.column;
  } else {
    return rows;
  }
}

function rangeForNode(node) {
  return new Range(node.startPosition, node.endPosition);
}

function resolveNodeDescriptor(node, descriptor) {
  let result = node;
  for (const part of descriptor.split(".")) {
    result = result?.[part];
    if (!result) return null;
  }
  return result;
}

function resolveNodePosition(node, descriptor) {
  const dot = descriptor.lastIndexOf(".");
  const target = dot < 0 ? node : resolveNodeDescriptor(node, descriptor.slice(0, dot));
  // The final property can be zero, unlike a missing intermediate node.
  return target ? target[descriptor.slice(dot + 1)] : null;
}

function nodeBreadth(node) {
  return node.endIndex - node.startIndex;
}

function isBetweenPoints(point, a, b) {
  let comp = comparePoints(a, b);
  let lesser = comp > 0 ? b : a;
  let greater = comp > 0 ? a : b;
  return comparePoints(point, lesser) >= 0 && comparePoints(point, greater) <= 0;
}

const matchesAnyNode = () => true;

module.exports = {
  comparePoints,
  rangeForNode,
  resolveNodeDescriptor,
  resolveNodePosition,
  nodeBreadth,
  isBetweenPoints,
  matchesAnyNode,
};
