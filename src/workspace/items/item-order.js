// Registration order does not survive reordering tabs or moving a split to
// another window. Only ambiguous hits need to consult the current layout.
module.exports = function orderedPaneItems(workspace, candidates) {
  if (!candidates?.size) return [];
  if (candidates.size === 1) {
    const item = candidates.values().next().value;
    return !item.isDestroyed?.() && workspace.paneForItem(item) ? [item] : [];
  }
  const byPane = new Map();
  for (const item of candidates) {
    if (item.isDestroyed?.()) continue;
    const pane = workspace.paneForItem(item);
    if (!pane) continue;
    let items = byPane.get(pane);
    if (!items) byPane.set(pane, (items = new Set()));
    items.add(item);
  }
  const ordered = [];
  const panes = byPane.size > 1 ? workspace.getPanes() : byPane.keys();
  for (const pane of panes) {
    const wanted = byPane.get(pane);
    if (!wanted) continue;
    if (wanted.size === 1) ordered.push(wanted.values().next().value);
    else {
      for (let index = 0; wanted.size; index++) {
        const item = pane.itemAtIndex(index);
        if (item === undefined) break;
        if (wanted.delete(item)) ordered.push(item);
      }
    }
  }
  return ordered;
};
