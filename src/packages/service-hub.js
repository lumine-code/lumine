const { Disposable } = require("@lumine-code/event-kit");
const { Range, SemVer } = require("semver");

// The provider owns the cleanup for this delivery. The consumer also indexes
// it so either side can release it. Unlink both before invoking package code.
class Registration {
  constructor(provider, consumer, disposable, dispose) {
    this.provider = provider;
    this.consumer = consumer;
    this.disposable = disposable;
    this.disposeCallback = dispose;
  }

  dispose() {
    if (!this.provider.registrations.delete(this)) {
      return;
    }
    this.consumer.registrations.delete(this);
    Reflect.apply(this.disposeCallback, this.disposable, []);
  }
}

// Dispose every registration even when one of them throws.
//
// A teardown loop that lets the first failure escape leaves the registrations
// behind it connected to a package that is already gone. The failures are
// collected instead and reported together once every registration has had its
// turn.
function disposeRegistrations(registrations) {
  const errors = [];
  for (const registration of [...registrations]) {
    try {
      registration.dispose();
    } catch (error) {
      errors.push(error);
    }
  }

  if (errors.length === 1) {
    throw errors[0];
  }
  if (errors.length > 1) {
    throw new AggregateError(errors, "Multiple service registrations failed to dispose");
  }
}

// Report a failed registration whose rollback also failed.
//
// The original error is what the caller asked about, so it stays first and
// becomes the `cause`; the rollback failure rides along rather than replacing
// it.
function rollbackRegistration(subscription, error) {
  const errors = [error];
  try {
    subscription.dispose();
  } catch (rollbackError) {
    errors.push(rollbackError);
  }
  if (errors.length === 1) throw error;
  throw new AggregateError(errors, "Service registration failed and its rollback also failed", {
    cause: error,
  });
}

class Consumer {
  constructor(keyPath, versionRange, callback, consumption) {
    this.keyPath = keyPath;
    this.consumption = consumption;
    const entries =
      typeof versionRange === "string" ? [[versionRange, callback]] : Object.entries(versionRange);
    if (entries.length === 0) {
      throw new TypeError(`Service "${keyPath}" requires at least one consumer range`);
    }
    this.handlers = entries.map(([range, handler]) => {
      if (typeof handler !== "function") {
        throw new TypeError(`Service "${keyPath}" requires a callback for range "${range}"`);
      }
      return { range: new Range(range), handler, withDelivery: handler.length >= 2 };
    });
    this.versionRange = entries.map(([range]) => range).join(" || ");
    this.registrations = new Set();
    // Whether any provider ever satisfied this consumer. A consumer that never
    // was is a feature that silently does not exist -- see `unmatchedConsumers`.
    this.isSatisfied = false;
  }

  isLive(hub) {
    return !this.consumption?.registrations.disposed && hub.consumers.has(this);
  }

  acceptsDeliveries(hub) {
    return this.consumption?.accepting !== false && this.isLive(hub);
  }
}

class Provider {
  constructor(keyPath, servicesByVersion, publications) {
    this.keyPath = keyPath;
    this.publications = publications;
    this.registrations = new Set();
    // Keep diagnostic changes provisional until this provider finishes publishing.
    this.pendingConsumers = new Set();
    this.services = Object.entries(servicesByVersion ?? {})
      .map(([version, service]) => ({ version: new SemVer(version), service }))
      .sort((a, b) => b.version.compare(a.version));
  }

  isLive(hub) {
    return !this.publications?.registrations.disposed && hub.providers.has(this);
  }

  provide(consumer, hub) {
    if (
      consumer.keyPath !== this.keyPath ||
      !this.isLive(hub) ||
      !consumer.acceptsDeliveries(hub)
    ) {
      return;
    }
    let versionMatched = false;
    for (const { version, service } of this.services) {
      const match = consumer.handlers.find(({ range }) => range.test(version));
      if (!match) {
        continue;
      }
      versionMatched = true;
      if (service == null) {
        continue;
      }
      const delivery = match.withDelivery ? { accepted: null } : null;
      const disposable = delivery
        ? match.handler.call(null, service, this.createDelivery(consumer, hub, delivery))
        : match.handler.call(null, service);
      const dispose = disposable?.dispose;
      // The callback or its dispose getter can retire either endpoint while
      // the delivery is still provisional.
      const providerLive = this.isLive(hub);
      const consumerAccepts = consumer.acceptsDeliveries(hub);
      const accepted = providerLive && consumerAccepts;
      if (delivery) delivery.accepted = accepted;
      if (!accepted) {
        try {
          if (typeof dispose === "function") Reflect.apply(dispose, disposable, []);
        } catch (error) {
          // A package can begin deactivating inside the delivery callback.
          // Its transaction owns errors from releasing this late cleanup.
          const report =
            (!consumerAccepts && consumer.consumption?.reportLateDisposalError) ||
            (!providerLive && this.publications?.reportLateDisposalError);
          if (!report) throw error;
          report(error);
        }
        return;
      }
      if (typeof dispose === "function") {
        const registration = new Registration(this, consumer, disposable, dispose);
        this.registrations.add(registration);
        consumer.registrations.add(registration);
      }
      if (this.pendingConsumers) {
        this.pendingConsumers.add(consumer);
      } else {
        consumer.isSatisfied = true;
      }
      return;
    }
    // The name matched and the delivery still did not happen, which is never
    // intentional: one side of a service was bumped without the other, or a
    // provider method returned nothing. Left alone the only symptom is a
    // feature quietly not being there. A given pair meets exactly once --
    // `provide` and `consume` each walk the other side one time -- so this
    // cannot repeat itself into noise.
    if (versionMatched) {
      console.warn(
        `Service "${this.keyPath}" matched ${consumer.versionRange} but its provider ` +
          `supplied no service object; nothing was delivered`,
      );
    } else {
      console.warn(
        `Service "${this.keyPath}" is provided at ${this.services.map(({ version }) => version).join(", ")} ` +
          `but consumed at ${consumer.versionRange}; nothing was delivered`,
      );
    }
  }

  createDelivery(consumer, hub, delivery) {
    const provider = this;
    return Object.freeze({
      get live() {
        return (
          provider.isLive(hub) &&
          (delivery.accepted == null
            ? consumer.acceptsDeliveries(hub)
            : delivery.accepted && consumer.isLive(hub))
        );
      },
    });
  }
}

module.exports = class ServiceHub {
  constructor() {
    // The global sets track live endpoints and preserve teardown order.
    this.consumers = new Set();
    this.providers = new Set();
    this.consumersByKeyPath = new Map();
    this.providersByKeyPath = new Map();
  }

  /**
   * @public
   * @status public
   *
   * Provide a service by invoking the callback of all current and future
   * consumers matching the given service name and version range.
   *
   * @param {String} keyPath - A `String` naming the service. Names are matched exactly. A `.` is a grouping convention for related services (`linter.provider`, `linter.registry`) and carries no lookup meaning: consuming `linter` does not match a provider of `linter.provider`.
   * @param {String|Object} version - A semantic version, or an object mapping version strings to services when `service` is omitted.
   * @param {*} [service] - The service API supplied at `version`; omit it when passing a version-to-service map.
   * @returns {Disposable} on which `.dispose()` can be called to remove the provided service.
   */
  provide(keyPath, version, service) {
    const servicesByVersion = typeof version === "string" ? { [version]: service } : version;
    return this.#provide(keyPath, servicesByVersion);
  }

  // Take ownership before delivery, which can synchronously stop the package
  // that publishes the service. Disposing the scope hides all its providers
  // together before any of their consumer callbacks are cleaned up.
  provideForActivation(keyPath, servicesByVersion, publications) {
    if (!publications.registrations.disposed)
      this.#provide(keyPath, servicesByVersion, publications);
  }

  // A factory captured by a consumer can outlive clear(). A new activation
  // publishing the same service name must not make the old factory live again.
  isPublishedBy(keyPath, publications) {
    for (const provider of this.providersByKeyPath.get(keyPath) ?? []) {
      if (provider.publications === publications && provider.isLive(this)) return true;
    }
    return false;
  }

  #provide(keyPath, servicesByVersion, publications) {
    const provider = new Provider(keyPath, servicesByVersion, publications);
    const subscription = new Disposable(() => {
      if (this.providers.delete(provider)) {
        const matchingProviders = this.providersByKeyPath.get(keyPath);
        matchingProviders.delete(provider);
        if (matchingProviders.size === 0) this.providersByKeyPath.delete(keyPath);
        disposeRegistrations(provider.registrations);
      }
    });
    publications?.registrations.add(subscription);
    this.providers.add(provider);
    let providersForKey = this.providersByKeyPath.get(keyPath);
    if (!providersForKey) {
      providersForKey = new Set();
      this.providersByKeyPath.set(keyPath, providersForKey);
    }
    providersForKey.add(provider);
    try {
      // A consumer added during a callback sees this provider in consume().
      // Visit only consumers already present to deliver once per pair.
      const matchingConsumers = this.consumersByKeyPath.get(keyPath) ?? [];
      for (const consumer of [...matchingConsumers]) {
        provider.provide(consumer, this);
      }
      if (provider.isLive(this)) {
        for (const consumer of provider.pendingConsumers) {
          consumer.isSatisfied = true;
        }
      }
    } catch (error) {
      rollbackRegistration(subscription, error);
    } finally {
      provider.pendingConsumers = null;
    }
    return subscription;
  }

  /**
   * @public
   * @status public
   *
   * Consume the highest available version that satisfies any requested range,
   * once per current or future provider of the given service name. If several
   * ranges match that version, the first matching key in object order wins.
   *
   * Handlers declaring a second parameter before any default or rest
   * parameter receive a frozen delivery object. Its `live` getter becomes
   * false when either endpoint retires, before consumer cleanup runs.
   *
   * @param {String} keyPath - A `String` naming the service. Names are matched exactly; see {@link #provide}.
   * @param {String|Object} versionRange - A [semantic version range](https://www.npmjs.org/doc/misc/semver.html) or a non-empty object mapping ranges to callbacks.
   * @param {Function} [callback] - Called with the selected service when passing a single range.
   * @returns {Disposable} on which `.dispose()` can be called to remove the consumer. Disposing it also disposes whatever the callback returned, so a package that deactivates unregisters itself from the services it took.
   */
  consume(keyPath, versionRange, callback) {
    return this.#consume(keyPath, versionRange, callback);
  }

  // Own the subscription before delivery. A retiring activation can stop
  // receiving new services while its existing registrations finish teardown.
  consumeForActivation(keyPath, callbacksByRange, consumption) {
    if (consumption.accepting && !consumption.registrations.disposed)
      this.#consume(keyPath, callbacksByRange, undefined, consumption);
  }

  #consume(keyPath, versionRange, callback, consumption) {
    const consumer = new Consumer(keyPath, versionRange, callback, consumption);
    // Service exchange is passive: consuming a service never activates or
    // wakes another package. Providers publish their lightweight facade during
    // their own ordinary package activation; expensive implementation work is
    // lazy inside the service methods.
    this.consumers.add(consumer);
    let consumersForKey = this.consumersByKeyPath.get(keyPath);
    if (!consumersForKey) {
      consumersForKey = new Set();
      this.consumersByKeyPath.set(keyPath, consumersForKey);
    }
    consumersForKey.add(consumer);
    const subscription = new Disposable(() => {
      if (this.consumers.delete(consumer)) {
        const matchingConsumers = this.consumersByKeyPath.get(keyPath);
        matchingConsumers.delete(consumer);
        if (matchingConsumers.size === 0) this.consumersByKeyPath.delete(keyPath);
        disposeRegistrations(consumer.registrations);
      }
    });
    consumption?.registrations.add(subscription);
    try {
      // Providers added during delivery reach this consumer through provide().
      const matchingProviders = this.providersByKeyPath.get(keyPath) ?? [];
      for (const provider of [...matchingProviders]) {
        provider.provide(consumer, this);
      }
    } catch (error) {
      rollbackRegistration(subscription, error);
    }
    return subscription;
  }

  hasProvider(keyPath, versionRange) {
    const range = new Range(versionRange);
    const matchingProviders = this.providersByKeyPath.get(keyPath) ?? [];
    for (const provider of matchingProviders) {
      if (
        provider.keyPath === keyPath &&
        provider.isLive(this) &&
        provider.services.some(({ version, service }) => service != null && range.test(version))
      ) {
        return true;
      }
    }
    return false;
  }

  /**
   * @public
   * @status public
   *
   * Names consumed by someone and provided by no one.
   *
   * Deliberately not reported on its own: a consumer with no provider is
   * ordinary when an optional package is disabled. It is a question to ask at
   * a moment the caller chooses -- a diagnostic command, `timecop` -- rather
   * than a warning this class can time correctly.
   *
   * @returns {Array<Object>} of `{keyPath, versionRange}` with alternatives joined by ` || `.
   */
  unmatchedConsumers() {
    return [...this.consumers]
      .filter((consumer) => !consumer.isSatisfied)
      .map((consumer) => ({
        keyPath: consumer.keyPath,
        versionRange: consumer.versionRange,
      }));
  }

  /**
   * @public
   * @status public
   *
   * Clear out all service consumers and providers, disposing of any
   * disposables returned by previous consumers.
   */
  clear() {
    const resources = [...this.providers, ...this.consumers];
    // Clear lookup first, then let every old resource finish its cleanup even
    // when a package throws. New registrations made during cleanup stay live.
    this.providers.clear();
    this.consumers.clear();
    this.providersByKeyPath.clear();
    this.consumersByKeyPath.clear();
    const errors = [];
    for (const resource of resources) {
      try {
        disposeRegistrations(resource.registrations);
      } catch (error) {
        errors.push(error);
      }
    }
    if (errors.length === 1) throw errors[0];
    if (errors.length > 1) {
      throw new AggregateError(errors, "Multiple service resources failed to dispose");
    }
  }
};
