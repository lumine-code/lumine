"use strict";

const { CompositeDisposable, Disposable } = require("@lumine-code/event-kit");
const { captureLifecycleError, throwLifecycleErrors } = require("../base/lifecycle-errors");
const ProviderRegistrations = require("../base/provider-registrations");

// A project can be reset independently of its package manager. Both consumers
// and their current deliveries belong to the same project lifetime.
module.exports = class ProjectServices {
  #subscriptions;
  #project;
  #directories = new ProviderRegistrations();

  constructor(project) {
    this.#project = project;
  }

  get directoryProviders() {
    return this.#directories.snapshot();
  }

  directoryForPath(projectPath) {
    return this.#directories.first((provider) => {
      if (typeof provider.directoryForURISync === "function")
        return provider.directoryForURISync(projectPath);
    });
  }

  connect({ serviceHub }) {
    const previous = this.#subscriptions;
    const project = this.#project;
    const subscriptions = new CompositeDisposable();
    this.#subscriptions = subscriptions;
    const owner = { registrations: subscriptions, accepting: true };
    const consume = (name, callback) => {
      // The first synchronous rescan can reset or destroy the project. Own
      // the consumer before replay so the hub stops delivering immediately.
      serviceHub.consumeForActivation(name, { "^1.0.0": callback }, owner);
    };
    try {
      previous?.dispose();
      consume(
        "project.directory-provider",
        (provider, delivery) => new Disposable(this.#directories.add(provider, delivery)),
      );
      consume("project.repository-provider", (provider, delivery) => {
        const registration = project.repositoryDiscovery.addProvider(provider, delivery);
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
