function resizeEditor(editor) {
  if (editor.component?.attached) editor.component.didResize();
}

// Atomic moves retain editor observers. Publish the final size synchronously
// for the visible item and pane controls without walking inactive tab trees.
function refreshPaneLayout(element) {
  if (!element.isConnected) return;
  for (const pane of element.model.getPanes()) {
    const view = pane.element;
    if (!view || !element.contains(view)) continue;
    for (const child of view.children) {
      const root = child === view.itemViews ? view.visibleItemView : child;
      if (!root || !view.contains(root)) continue;
      if (root.localName === "lumine-text-editor") resizeEditor(root);
      for (const editor of root.querySelectorAll("lumine-text-editor")) resizeEditor(editor);
    }
  }
}

module.exports = { refreshPaneLayout };
