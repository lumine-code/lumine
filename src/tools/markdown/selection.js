"use strict";

const formula = '.lumine-math[role="math"][data-tex]:has(> svg)';

function source(element) {
  const delimiter = element.classList.contains("lumine-math-display") ? "$$" : "$";
  return delimiter + element.dataset.tex + delimiter;
}

// Keep native selection semantics for prose. When the range includes math,
// walk only intersecting nodes, skipping entire SVG subtrees. Cloning the
// selection can copy thousands of paths and recreate embedded editors.
module.exports = function selectionText(selection) {
  const range = selection.getRangeAt(0);
  const root = range.commonAncestorContainer;
  const enclosing = (root.nodeType === 1 ? root : root.parentElement)?.closest(formula);
  if (enclosing) return source(enclosing);
  if (!root.querySelector?.(formula)) return selection.toString();
  let text = "";
  let found = false;
  let breakBefore = false;
  function append(value) {
    if (!value) return;
    if (breakBefore && text && !text.endsWith("\n") && !value.startsWith("\n")) text += "\n";
    text += value;
    breakBefore = false;
  }
  function visit(node) {
    if (!range.intersectsNode(node)) return;
    if (node.nodeType === Node.TEXT_NODE) {
      const start = node === range.startContainer ? range.startOffset : 0;
      const end = node === range.endContainer ? range.endOffset : node.length;
      append(node.data.slice(start, end));
      return;
    }
    if (
      node.nodeType !== Node.ELEMENT_NODE ||
      node.hidden ||
      node.matches("script,style,noscript,template")
    )
      return;
    if (node.style?.display === "none" || node.style?.visibility === "hidden") return;
    if (node.localName === "br") return append("\n");
    const block = node.matches("div,p,li,pre,blockquote,h1,h2,h3,h4,h5,h6,tr");
    if (block) breakBefore = true;
    if (node.matches(formula)) {
      found = true;
      append(source(node));
    } else {
      for (const child of node.childNodes) visit(child);
    }
    if (block) breakBefore = true;
  }
  for (const child of root.childNodes) visit(child);
  return found ? text : selection.toString();
};
