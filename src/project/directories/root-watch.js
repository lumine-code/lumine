"use strict";

const { watchDirectory } = require("../../platform/file-watch/file-watch");

module.exports = function watchRoot(project, directory) {
  const root = directory.getPath();
  if (project.watchersByPath.has(root)) return false;
  // A provider can reuse its directory object after a root is removed.
  // The registration, not the directory or path, owns these callbacks.
  const registration = { directory, handle: null };
  project.watchersByPath.set(root, registration);
  project.rootDirectories.push(directory);
  project.directoryLookup = null;
  const current = () => project.watchersByPath.get(root) === registration;
  const changed = (events) => {
    if (current()) project.emitter.emit("did-change-files", events);
  };

  let handle;
  try {
    if (directory.onDidChangeFiles) {
      const subscription = Promise.resolve(directory.onDidChangeFiles(changed));
      let disposed = false;
      handle = {
        ready: subscription.then(() => {}),
        dispose() {
          if (disposed) return;
          disposed = true;
          subscription
            .then(
              (value) => value.dispose(),
              () => {},
            )
            .catch((error) => console.error("Unable to release a project directory watch", error));
        },
      };
    } else {
      handle = project.fileWatchClient
        ? project.fileWatchClient.watchDirectory(root, { recursive: true })
        : watchDirectory(root, { recursive: true });
      handle.onDidChange(changed);
      handle.onDidInvalidate(({ reason, generation }) => {
        if (current()) {
          project.emitter.emit("did-invalidate-files", { rootPaths: [root], reason, generation });
        }
      });
      handle.onDidError((error) => {
        if (current() && error.code !== "ABORT_ERR") {
          project.notificationManager.addWarning("Unable to observe project files", {
            detail: root + ": " + error.message,
            dismissable: true,
          });
        }
      });
    }
  } catch (error) {
    if (current()) {
      project.watchersByPath.delete(root);
      project.rootDirectories.splice(project.rootDirectories.indexOf(directory), 1);
      project.directoryLookup = null;
    }
    handle?.dispose();
    throw error;
  }
  handle.ready.then(
    () => {
      // An index may already have scanned while this source was arming.
      if (current()) project.fileIndex?.refresh({ rootPaths: [root] });
    },
    () => {},
  );
  // A synchronous provider callback can remove or replace this registration.
  if (!current()) {
    handle.dispose();
    return false;
  }
  registration.handle = handle;

  return true;
};
