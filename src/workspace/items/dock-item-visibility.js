"use strict";

const { CompositeDisposable, Disposable } = require("@lumine-code/event-kit");

// Focus can remain in the editor while several split panes are visible.
// Observe selection in the dock panes only. No layout reads or subscriptions
// to the document editors are needed.
module.exports = function observeDockItemVisibility(workspace, item, callback) {
  const lifetime = new CompositeDisposable();
  const host = workspace.getMainWindow();
  const document = host?.getDocument() ?? globalThis.document;
  const panes = new WeakSet();
  let visible;

  function update() {
    if (lifetime.disposed) return;
    const pane = workspace.paneForItem(item);
    const next = Boolean(
      pane &&
      !pane.isDestroyed() &&
      pane.getActiveItem() === item &&
      workspace.paneContainerForItem(item)?.isContentVisible?.() &&
      document?.visibilityState !== "hidden",
    );
    if (visible === next) return;
    visible = next;
    callback(next);
  }

  function observe(pane) {
    if (panes.has(pane)) return;
    panes.add(pane);
    const subscriptions = new CompositeDisposable(
      pane.onDidChangeActiveItem((active) => {
        if (active === item || visible) update();
      }),
      pane.onDidDestroy(() => {
        lifetime.remove(subscriptions);
        subscriptions.dispose();
        update();
      }),
    );
    lifetime.add(subscriptions);
    // A restored split can arrive with an existing selection.
    if (visible !== undefined && pane.hasItem(item)) update();
  }

  try {
    if (document) {
      document.addEventListener("visibilitychange", update);
      lifetime.add(new Disposable(() => document.removeEventListener("visibilitychange", update)));
    }
    if (host) lifetime.add(host.onWillDestroy(() => lifetime.dispose()));
    for (const dock of [
      workspace.getLeftDock(),
      workspace.getRightDock(),
      workspace.getBottomDock(),
    ]) {
      lifetime.add(dock.observePanes(observe), dock.onDidChangeContentVisibility(update));
    }
    update();
    return lifetime;
  } catch (error) {
    lifetime.dispose();
    throw error;
  }
};
