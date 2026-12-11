const {
  appendLifecycleError,
  awaitLifecycleCleanup,
  captureLifecycleError,
  combineLifecycleErrors,
  throwLifecycleErrors,
} = require("./package-lifecycle-errors");

class PackageActivationCancelledError extends Error {
  constructor(packageName) {
    super(`Activation of package '${packageName}' was cancelled`);
    this.name = "PackageActivationCancelledError";
    this.code = "PACKAGE_ACTIVATION_CANCELLED";
    this.packageName = packageName;
  }
}

function beginDeactivation(manager, record, failures) {
  const completion = Promise.withResolvers();
  completion.promise.catch(() => {});
  // Reentrant callers share teardown even while package code remains on the stack.
  record.deactivationPromise = completion.promise;
  record.pack.stopAcceptingConsumedServices((error) => appendLifecycleError(failures, error));
  manager.setPackageLifecycleState(record, "deactivating");
  record.generation++;
  return completion;
}

function activatePackageInstance(manager, pack, generation, cause) {
  const record = manager.packageLifecycles.get(pack.name);
  if (
    !record ||
    record.pack !== pack ||
    record.state === "unloaded" ||
    record.unloadRequested ||
    (generation != null && generation !== record.generation)
  ) {
    return Promise.reject(new PackageActivationCancelledError(pack.name));
  }
  if (manager.isPackageDisabled(pack.name)) {
    return Promise.reject(new Error(`Cannot activate disabled package '${pack.name}'`));
  }
  if (record.state === "active") return record.activationPromise || Promise.resolve(pack);
  if (record.state === "activating") return record.activationPromise;
  if (record.state === "deactivating") {
    if (generation != null) return Promise.reject(new PackageActivationCancelledError(pack.name));
    return (record.deactivationPromise || Promise.resolve()).then(() =>
      manager.activatePackageInstance(pack, null, cause),
    );
  }

  if (record.state !== "loaded") {
    return Promise.reject(new PackageActivationCancelledError(pack.name));
  }

  const activationGeneration = ++record.generation;
  const isCurrent = (state) =>
    manager.packageLifecycles.get(pack.name) === record &&
    record.state === state &&
    record.generation === activationGeneration;
  const abortController = new AbortController();
  record.abortController = abortController;
  manager.setPackageLifecycleState(record, "activating");

  // Publish the completion-shaped promise before invoking package code. A
  // view provider, deserializer, or service callback can re-enter the
  // manager while the synchronous bootstrap is still on the stack.
  const {
    promise: readiness,
    resolve: resolveActivation,
    reject: rejectActivation,
  } = Promise.withResolvers();
  readiness.catch(() => {});
  record.activationPromise = readiness;
  record.rejectCancellation = rejectActivation;

  // Package activation is intentionally synchronous. Invoke the package
  // immediately so commands, openers, deserializers and service facades are
  // visible before this method returns. The Promise returned to existing
  // lifecycle callers is only a completion-shaped wrapper; it no longer
  // gates the bootstrap on asynchronous feature work.
  try {
    pack.activateMain({
      signal: abortController.signal,
      cause,
      generation: activationGeneration,
    });
  } catch (error) {
    if (!isCurrent("activating")) {
      // Package code can cancel its own activation before throwing. Its
      // current teardown owns cleanup; a second rollback would later tear
      // down a generation reactivated by the first deactivation's observers.
      rejectActivation(error);
      return readiness;
    }
    const rollbackPromise = rollbackFailedActivation(manager, record, error);
    const failed = rollbackPromise.catch(rejectActivation);
    failed.catch(() => {});
    // Keep the published promise stable for re-entrant callers; the
    // rollback continuation rejects it with the activation and cleanup errors.
    return readiness;
  }

  if (!isCurrent("activating") || record.unloadRequested || manager.isPackageDisabled(pack.name)) {
    record.rejectCancellation = null;
    rejectActivation(new PackageActivationCancelledError(pack.name));
    return readiness;
  }

  manager.setPackageLifecycleState(record, "active");
  pack.activationError = null;
  manager.activePackages[pack.name] = pack;

  // The package hook itself is synchronous, but grammar/settings discovery
  // started by the bootstrap still forms the lifecycle completion boundary.
  // Callers that await `activatePackage()` therefore retain a fully usable
  // grammar registry, while `activate()` has already published commands,
  // openers and services synchronously.
  const resourceLoad = pack.resourceLoadPromise;
  if (resourceLoad) {
    resourceLoad.then(
      () => {
        if (isCurrent("active")) {
          record.rejectCancellation = null;
        }
        resolveActivation(pack);
      },
      (error) => {
        if (!isCurrent("active")) {
          rejectActivation(error);
          return;
        }
        const rollbackPromise = rollbackFailedActivation(manager, record, error);
        rollbackPromise.catch(rejectActivation);
      },
    );
  } else {
    record.rejectCancellation = null;
    resolveActivation(pack);
  }
  // Wire readiness before invoking observers. If one throws, later teardown
  // must still be able to await the resources instead of a pending orphan.
  manager.emitter.emit("did-activate-package", pack);
  return readiness;
}

function rollbackFailedActivation(manager, record, error) {
  const { pack } = record;
  const cleanupFailures = [];
  const { resolve: resolveDeactivation, reject: rejectDeactivation } = beginDeactivation(
    manager,
    record,
    cleanupFailures,
  );
  const rollback = (async () => {
    captureLifecycleError(cleanupFailures, () => pack.disposeProvidedServices());
    captureLifecycleError(cleanupFailures, () => pack.disposeActivationEntryPoints());
    captureLifecycleError(cleanupFailures, () => record.abortController?.abort());
    await awaitLifecycleCleanup(cleanupFailures, () => pack.deactivate());
    captureLifecycleError(cleanupFailures, () => finishPackageDeactivation(manager, record));
    if (cleanupFailures.length > 0) {
      rejectDeactivation(
        combineLifecycleErrors(
          cleanupFailures,
          `Package '${pack.name}' activation rollback failed`,
        ),
      );
    } else {
      resolveDeactivation();
    }
    const failures = [];
    if (cleanupFailures.length === 0) failures.push(error);
    else appendLifecycleError(failures, error);
    for (const failure of cleanupFailures) appendLifecycleError(failures, failure);
    const failure = combineLifecycleErrors(
      failures,
      `Package '${pack.name}' activation and rollback failed`,
    );
    if (!pack.mainActivated) pack.activationError = failure;
    const reportingFailures = [];
    captureLifecycleError(reportingFailures, () =>
      manager.reportPackageActivationError(pack, failure),
    );
    if (reportingFailures.length === 0) throw failure;
    const reportedFailures = [];
    appendLifecycleError(reportedFailures, failure);
    for (const reportingFailure of reportingFailures)
      appendLifecycleError(reportedFailures, reportingFailure);
    throw combineLifecycleErrors(
      reportedFailures,
      `Package '${pack.name}' activation reporting failed`,
    );
  })();
  rollback.catch(() => {});
  return rollback;
}

function finishPackageDeactivation(manager, record) {
  const { pack } = record;
  const failures = [];
  captureLifecycleError(failures, () => pack.finishDeactivation());
  if (manager.packageLifecycles.get(pack.name) === record && !record.unloadRequested) {
    manager.setPackageLifecycleState(record, "loaded");
  }
  if (manager.activePackages[pack.name] === pack) delete manager.activePackages[pack.name];
  record.abortController = null;
  record.activationPromise = null;
  record.rejectCancellation = null;
  record.deactivationPromise = null;
  // Finalize before notifying observers: a listener may reactivate this
  // package or replace its lifecycle record, even if it then throws.
  captureLifecycleError(failures, () => manager.emitter.emit("did-deactivate-package", pack));
  throwLifecycleErrors(failures, `Package '${pack.name}' deactivation completion failed`);
}

async function deactivatePackage(manager, name, { serialize = true } = {}) {
  const pack = manager.getLoadedPackage(name);
  if (pack == null) return;
  const record = manager.packageLifecycles.get(pack.name);
  if (
    !record ||
    record.pack !== pack ||
    (record.state === "loaded" && !pack.mainInitialized) ||
    record.state === "unloaded"
  ) {
    return;
  }
  if (record.state === "deactivating") return record.deactivationPromise;

  const failures = [];
  const wasActive = record.state === "active";
  const wasActivating = record.state === "activating";
  const {
    promise: deactivationPromise,
    resolve: resolveDeactivation,
    reject: rejectDeactivation,
  } = beginDeactivation(manager, record, failures);
  const prepareState =
    serialize && wasActive && typeof pack.mainModule?.prepareToSerialize === "function";
  // Withdraw the package from service lookup before running its serializer.
  // Its consumed services are still available until resource teardown.
  captureLifecycleError(failures, () =>
    pack.disposeProvidedServices((error) => appendLifecycleError(failures, error)),
  );
  if (serialize && wasActive && !prepareState) {
    captureLifecycleError(failures, () => manager.serializePackageSessionState(pack));
  }
  // Remove URI registrations immediately; arbitrary package code is then
  // allowed to finish/abort before teardown.
  captureLifecycleError(failures, () => pack.disposeActivationEntryPoints());
  captureLifecycleError(failures, () => record.abortController?.abort());
  if (wasActivating) {
    record.rejectCancellation?.(new PackageActivationCancelledError(pack.name));
  }
  if (manager.activePackages[pack.name] === pack) delete manager.activePackages[pack.name];

  const deactivation = (async () => {
    if (record.activationPromise) {
      try {
        await record.activationPromise;
      } catch {
        // Activation/resource failures are reported on their own path;
        // teardown still has to reach a stable loaded state.
      }
    }
    if (prepareState) {
      await awaitLifecycleCleanup(failures, () =>
        pack.mainModule.prepareToSerialize({ isUnloading: true }),
      );
      captureLifecycleError(failures, () => manager.serializePackageSessionState(pack));
    }
    captureLifecycleError(failures, () => manager.unregisterThemePacksForPackage(pack.name));
    await awaitLifecycleCleanup(failures, () => pack.deactivate());
    captureLifecycleError(failures, () => finishPackageDeactivation(manager, record));
    throwLifecycleErrors(failures, `Package '${pack.name}' failed to deactivate cleanly`);
  })();
  deactivation.then(resolveDeactivation, rejectDeactivation);
  await deactivationPromise;
}

module.exports = { activatePackageInstance, deactivatePackage };
