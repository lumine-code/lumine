"use strict";

const NativeScroll = require("./native-scroll");
const windows = new WeakMap();
const settings = ["smoothScrolling", "wheelScrollDuration", "wheelScrollMultiplier"];

// A document may host many hidden tabs or embedded editors. Observe each
// window once and re-evaluate native scrolling only on visible surfaces.
function observeWindow(owner) {
  const views = new Set();
  const motion = owner.matchMedia("(prefers-reduced-motion: reduce)");
  const refresh = (setting) => {
    // A scroll-end listener can detach the view or replace its editor.
    for (const view of [...views]) {
      const { model } = view.props;
      if (!views.has(view) || !view.visible || model.isDestroyed()) continue;
      // Managed editors already receive scoped updates from TextEditorFactory.
      // Only unset fields read the global Editor setting at use time.
      if (setting && model[setting] != null) continue;
      if (
        (!setting && motion.matches) ||
        (setting === "smoothScrolling" && !model.getSmoothScrolling())
      ) {
        view.stopSmoothScrolling();
        if (!views.has(view) || !view.visible || view.props.model !== model || model.isDestroyed())
          continue;
      }
      if (view.nativeScroll || NativeScroll.eligible(view)) view.scheduleUpdate();
    }
  };
  const changed = () => refresh();
  motion.addEventListener?.("change", changed);
  const subscriptions = settings.map((name) =>
    lumine.config.onDidChange("editor." + name, () => refresh(name)),
  );
  return {
    motion,
    views,
    remove(view) {
      views.delete(view);
      if (views.size) return;
      windows.delete(owner);
      motion.removeEventListener?.("change", changed);
      for (const subscription of subscriptions) subscription.dispose();
    },
  };
}

module.exports = function observeScrollPreferences(view) {
  const owner = view.window;
  let observer = windows.get(owner);
  if (!observer) windows.set(owner, (observer = observeWindow(owner)));
  observer.views.add(view);
  return observer;
};
