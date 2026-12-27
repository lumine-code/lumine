"use strict";

const { CompositeDisposable, Disposable } = require("@lumine-code/event-kit");
const { captureLifecycleError, throwLifecycleErrors } = require("../base/lifecycle-errors");

// A project can be reset independently of its package manager. Both consumers
// and their current deliveries belong to the same project lifetime.
module.exports = class ProjectServices {
  #subscriptions;
  #project;

  constructor(project) {
    this.#project = project;
  }

  connect({ serviceHub }) {
    this.dispose();
    const project = this.#project;
    const subscriptions = new CompositeDisposable();
    this.#subscriptions = subscriptions;
    const consume = (name, callback) => {
      if (subscriptions.disposed) return;
      const registration = serviceHub.consume(name, "^1.0.0", callback);
      // A provider can synchronously close the project during replay.
      if (subscriptions.disposed) registration.dispose();
      else subscriptions.add(registration);
    };
    try {
      consume("project.directory-provider", (provider) => {
        project.directoryProviders.unshift(provider);
        return new Disposable(() => {
          const index = project.directoryProviders.indexOf(provider);
          if (index >= 0) project.directoryProviders.splice(index, 1);
        });
      });
      consume("project.repository-provider", (provider) => {
        const registration = project.repositoryDiscovery.addProvider(provider);
        try {
          const scan = project.repositoryRegistry.rescan();
          scan?.catch((error) => {
            if (!subscriptions.disposed)
              console.error("Unable to scan project repositories", error);
          });
          return registration;
        } catch (error) {
          const failures = [error];
          captureLifecycleError(failures, () => registration.dispose());
          throwLifecycleErrors(failures, "Unable to register the project repository provider");
        }
      });
    } catch (error) {
      const failures = [error];
      if (this.#subscriptions === subscriptions) this.#subscriptions = null;
      captureLifecycleError(failures, () => subscriptions.dispose());
      throwLifecycleErrors(failures, "Unable to connect project services");
    }
  }

  dispose() {
    const subscriptions = this.#subscriptions;
    this.#subscriptions = null;
    subscriptions?.dispose();
  }
};
