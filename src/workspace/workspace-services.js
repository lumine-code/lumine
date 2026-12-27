"use strict";

const { CompositeDisposable, Disposable } = require("@lumine-code/event-kit");
const completeCleanup = require("../base/complete-cleanup");

const LAUNCHER = "launcher.provider";

function editorProvider(workspace, hub, owner) {
  // A package can retain a factory past reset. Drop the workspace reference
  // before notifying any consumer that its registration is being removed.
  owner.registrations.add(
    new Disposable(() => {
      workspace = null;
      hub = null;
    }),
  );
  return {
    id: "text-editor",
    label: "Text Editor",
    order: 0,
    create({ signal } = {}) {
      signal?.throwIfAborted();
      if (!workspace?.isAlive() || !hub.isPublishedBy(LAUNCHER, owner))
        throw new Error("The workspace launcher provider is no longer active.");
      return workspace.buildTextEditor();
    },
  };
}

// Workspace has an independent lifetime from the package manager. Both sides
// of a connection must retire together, including during synchronous replay.
module.exports = class WorkspaceServices {
  #current = null;

  connect(hub, workspace, search) {
    if (!workspace.isAlive()) return;
    const previous = this.#current;
    const registrations = new CompositeDisposable();
    this.#current = registrations;
    const owner = { registrations, accepting: true };
    try {
      previous?.dispose();
      if (registrations.disposed) return;
      hub.provideForActivation(
        LAUNCHER,
        {
          "1.0.0": editorProvider(workspace, hub, owner),
        },
        owner,
      );
      if (!hub.isPublishedBy(LAUNCHER, owner)) {
        if (this.#current === registrations) this.#current = null;
        registrations.dispose();
        return;
      }
      hub.consumeForActivation(
        "workspace.search-provider",
        {
          "^1.0.0": (provider, delivery) => search.addProvider(provider, delivery),
        },
        owner,
      );
    } catch (error) {
      if (this.#current === registrations) this.#current = null;
      completeCleanup([() => registrations.dispose()], "Unable to connect workspace services", [
        error,
      ]);
    }
  }

  dispose() {
    const current = this.#current;
    this.#current = null;
    current?.dispose();
  }
};
