"use strict";

const { CompositeDisposable, Disposable } = require("@lumine-code/event-kit");
const completeCleanup = require("../../base/complete-cleanup");

// Workspace replaces both its emitter and its pane containers on reset.
// Retire observations together, including callbacks already copied by emit().
module.exports = class WorkspaceObservations {
  #lifetime = new CompositeDisposable();

  constructor(workspace) {
    this.workspace = workspace;
  }

  // Register each listener as we go so a failure in one dock cannot strand
  // listeners in the center or any of the preceding docks.
  acrossContainers(subscribe) {
    const group = new CompositeDisposable();
    try {
      for (const container of this.workspace.getPaneContainers()) group.add(subscribe(container));
    } catch (error) {
      completeCleanup([() => group.dispose()], "Failed to observe pane containers", [error]);
    }
    return group;
  }

  #observe(subscribe, callback, replay) {
    const lifetime = this.#lifetime;
    if (lifetime.disposed) return new Disposable();
    let subscription;
    const observation = new Disposable(() => {
      lifetime.remove(observation);
      subscription?.dispose();
    });
    lifetime.add(observation);
    const notify = (value) => {
      if (!observation.disposed && !lifetime.disposed) callback(value);
    };
    try {
      subscription = subscribe(notify);
      if (observation.disposed) subscription.dispose();
      else replay(notify);
    } catch (error) {
      completeCleanup([() => observation.dispose()], "Failed to observe the workspace", [error]);
    }
    return observation;
  }

  // Subscribe before reading the initial value. A notebook getter may change
  // selection itself, in which case the live event has already won.
  active(read, subscribe, callback) {
    let delivered = false;
    return this.#observe(
      subscribe,
      (value) => {
        delivered = true;
        callback(value);
      },
      (notify) => {
        const initial = read();
        if (!delivered) notify(initial);
      },
    );
  }

  // Additions during replay can also occur in the initial snapshot. Deduplicate
  // only until setup finishes so reopening the same item remains observable.
  collection(snapshot, subscribe, isPresent, callback) {
    let seen = new Set();
    try {
      return this.#observe(
        subscribe,
        (value) => {
          if (seen?.has(value) || !isPresent(value)) return;
          seen?.add(value);
          callback(value);
        },
        (notify) => {
          for (const value of snapshot()) {
            if (this.#lifetime.disposed) break;
            notify(value);
          }
        },
      );
    } finally {
      seen = null;
    }
  }

  dispose() {
    this.#lifetime.dispose();
  }
};
