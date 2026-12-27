"use strict";

const { CompositeDisposable, Disposable } = require("@lumine-code/event-kit");
const completeCleanup = require("../base/complete-cleanup");

function editorProvider(workspace, registrations) {
  // A package can retain a factory past reset. Drop the workspace reference
  // before notifying any consumer that its registration is being removed.
  registrations.add(
    new Disposable(() => {
      workspace = null;
    }),
  );
  return {
    id: "text-editor",
    label: "Text Editor",
    order: 0,
    create({ signal } = {}) {
      signal?.throwIfAborted();
      if (!workspace?.isAlive())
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
        "launcher.provider",
        {
          "1.0.0": editorProvider(workspace, registrations),
        },
        owner,
      );
      if (registrations.disposed) return;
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
