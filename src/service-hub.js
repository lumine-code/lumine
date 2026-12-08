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
  constructor(keyPath, versionRange, callback) {
    this.keyPath = keyPath;
    this.callback = callback;
    this.versionRange = new Range(versionRange);
    this.registrations = new Set();
    // Whether any provider ever satisfied this consumer. A consumer that never
    // was is a feature that silently does not exist -- see `unmatchedConsumers`.
    this.isSatisfied = false;
  }
}

class Provider {
  constructor(keyPath, servicesByVersion) {
    this.keyPath = keyPath;
    this.registrations = new Set();
    // Keep diagnostic changes provisional until this provider finishes publishing.
    this.pendingConsumers = new Set();
    this.servicesByVersion = {};
    this.versions = [];
    for (const version in servicesByVersion) {
      this.servicesByVersion[version] = servicesByVersion[version];
      this.versions.push(new SemVer(version));
    }
    this.versions.sort((a, b) => b.compare(a));
  }

  provide(consumer, hub) {
    if (
      consumer.keyPath !== this.keyPath ||
      !hub.providers.has(this) ||
      !hub.consumers.has(consumer)
    ) {
      return;
    }
    let versionMatched = false;
    for (const version of this.versions) {
      if (!consumer.versionRange.test(version)) {
        continue;
      }
      versionMatched = true;
      const service = this.servicesByVersion[version.toString()];
      if (service == null) {
        continue;
      }
      const disposable = consumer.callback.call(null, service);
      const dispose = disposable?.dispose;
      // The callback (or the dispose getter) can remove either endpoint. At
      // that point nobody can take ownership of its returned cleanup.
      if (!hub.providers.has(this) || !hub.consumers.has(consumer)) {
        if (typeof dispose === "function") Reflect.apply(dispose, disposable, []);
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
        `Service "${this.keyPath}" matched ${consumer.versionRange.raw} but its provider ` +
          `supplied no service object; nothing was delivered`,
      );
    } else {
      console.warn(
        `Service "${this.keyPath}" is provided at ${this.versions.join(", ")} ` +
          `but consumed at ${consumer.versionRange.raw}; nothing was delivered`,
      );
    }
  }
}

module.exports = class ServiceHub {
  constructor() {
    // Membership determines whether an endpoint can give or receive a service.
    this.consumers = new Set();
    // Index consumers by exact key path so publishers only visit relevant callbacks.
    this.consumersByKeyPath = new Map();
    this.providers = new Set();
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
    let servicesByVersion;
    if (service != null) {
      servicesByVersion = {};
      servicesByVersion[version] = service;
    } else {
      servicesByVersion = version;
    }
    const provider = new Provider(keyPath, servicesByVersion);
    const subscription = new Disposable(() => {
      if (this.providers.delete(provider)) {
        disposeRegistrations(provider.registrations);
      }
    });
    this.providers.add(provider);
    try {
      // A consumer added during a callback sees this provider in consume().
      // Visit only consumers already present to deliver once per pair.
      const matchingConsumers = this.consumersByKeyPath.get(keyPath) ?? [];
      for (const consumer of [...matchingConsumers]) {
        provider.provide(consumer, this);
      }
      if (this.providers.has(provider)) {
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
   * Consume a service by invoking the given callback for all current
   * and future provided services matching the given service name and version
   * range.
   *
   * @param {String} keyPath - A `String` naming the service. Names are matched exactly; see {@link #provide}.
   * @param {String} versionRange - A `String` containing a [semantic version range](https://www.npmjs.org/doc/misc/semver.html) that any provided services for the given service name must satisfy.
   * @param {Function} callback - A `Function` to be called with current and future matching services.
   * @returns {Disposable} on which `.dispose()` can be called to remove the consumer. Disposing it also disposes whatever the callback returned, so a package that deactivates unregisters itself from the services it took.
   */
  consume(keyPath, versionRange, callback) {
    const consumer = new Consumer(keyPath, versionRange, callback);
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
    try {
      for (const provider of [...this.providers]) {
        provider.provide(consumer, this);
      }
    } catch (error) {
      rollbackRegistration(subscription, error);
    }
    return subscription;
  }

  hasProvider(keyPath, versionRange) {
    const range = new Range(versionRange);
    for (const provider of this.providers) {
      if (
        provider.keyPath === keyPath &&
        provider.versions.some(
          (version) =>
            range.test(version) && provider.servicesByVersion[version.toString()] != null,
        )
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
   * @returns {Array<Object>} of `{keyPath, versionRange}`.
   */
  unmatchedConsumers() {
    return [...this.consumers]
      .filter((consumer) => !consumer.isSatisfied)
      .map((consumer) => ({
        keyPath: consumer.keyPath,
        versionRange: consumer.versionRange.raw,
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
