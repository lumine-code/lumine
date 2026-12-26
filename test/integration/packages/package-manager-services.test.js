const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const { Disposable } = require("lumine");

describe("PackageManager", () => {
  describe("::activatePackage(id)", () => {
    describe("service registration", () => {
      it("keeps accepted dependencies and stops new delivery while preparing state", async (t) => {
        const manager = lumine.packages;
        const hub = manager.serviceHub;
        const dependency = hub.provide("service-1", "0.4.1", "dependency");
        const pack = manager.loadPackage("package-with-service-dependency");
        pack.requireMainModule();
        const releaseConsumed = t.mock.fn();
        const consumeDependency = t.mock.method(
          pack.mainModule,
          "consumeDependency",
          () => new Disposable(releaseConsumed),
        );
        t.mock.method(pack.mainModule, "provideDependentService", () => "facade");
        const preparing = Promise.withResolvers();
        const preparation = Promise.withResolvers();
        pack.mainModule.prepareToSerialize = () => {
          preparing.resolve();
          return preparation.promise;
        };

        const disposalError = new Error("Published service cleanup failed");
        const preparationError = new Error("Preparing package state failed");
        const releasePublished = t.mock.fn(() => {
          throw disposalError;
        });
        const subscriber = hub.consume(
          "dependent-service",
          "^1.0.0",
          () => new Disposable(releasePublished),
        );
        await manager.activatePackage(pack.name);
        assert.equal(await manager.requestService("dependent-service", "^1.0.0"), true);

        const stopping = manager.deactivatePackage(pack.name).catch((error) => error);
        await preparing.promise;
        assert.equal(manager.getPackageLifecycleState(pack.name), "deactivating");
        assert.equal(releasePublished.mock.callCount(), 1);
        assert.equal(releaseConsumed.mock.callCount(), 0);
        assert.equal(await manager.requestService("dependent-service", "^1.0.0"), false);
        const lateDelivery = t.mock.fn();
        const lateSubscriber = hub.consume("dependent-service", "^1.0.0", lateDelivery);
        assert.equal(lateDelivery.mock.callCount(), 0);
        const laterDependency = hub.provide("service-1", "0.4.1", "later dependency");
        assert.deepEqual(globalThis.callArgs(consumeDependency), [["dependency"]]);
        assert.equal(releaseConsumed.mock.callCount(), 0);

        preparation.reject(preparationError);
        const failure = await stopping;
        assert.deepEqual(failure.errors, [disposalError, preparationError]);
        assert.equal(releaseConsumed.mock.callCount(), 1);
        assert.equal(manager.getPackageLifecycleState(pack.name), "loaded");

        releasePublished.mock.mockImplementation(() => {});
        await manager.activatePackage(pack.name);
        assert.deepEqual(globalThis.callArgs(lateDelivery), [["facade"]]);
        assert.deepEqual(globalThis.callArgs(consumeDependency), [
          ["dependency"],
          ["dependency"],
          ["later dependency"],
        ]);
        await manager.unloadPackage(pack.name, { serialize: false });
        assert.equal(releasePublished.mock.callCount(), 2);
        assert.equal(releaseConsumed.mock.callCount(), 3);
        subscriber.dispose();
        lateSubscriber.dispose();
        laterDependency.dispose();
        dependency.dispose();
      });

      it("ends consumed delivery when the first callback reentrantly stops activation", async (t) => {
        const manager = lumine.packages;
        const hub = manager.serviceHub;
        const pack = manager.loadPackage("package-with-consumed-services");
        pack.requireMainModule();
        const firstProvider = hub.provide("service-1", "0.4.1", "first");
        const laterProvider = hub.provide("service-1", "0.4.1", "later");
        const otherProvider = hub.provide("service-2", "0.2.1", "other");
        const releaseError = new Error("Failed late consumer cleanup");
        const release = t.mock.fn(() => {
          throw releaseError;
        });
        let stopping;
        const consume = t.mock.method(pack.mainModule, "consumeFirstServiceV4", (service) => {
          if (service !== "first") return;
          stopping = manager
            .deactivatePackage(pack.name, { serialize: false })
            .catch((error) => error);
          return new Disposable(release);
        });
        const consumeOther = t.mock.method(pack.mainModule, "consumeSecondService", () => {});

        await assert.rejects(manager.activatePackage(pack.name), {
          code: "PACKAGE_ACTIVATION_CANCELLED",
        });
        assert.equal(await stopping, releaseError);
        assert.deepEqual(globalThis.callArgs(consume), [["first"]]);
        assert.equal(consumeOther.mock.callCount(), 0);
        assert.equal(release.mock.callCount(), 1);
        assert.equal(manager.getPackageLifecycleState(pack.name), "loaded");

        consume.mock.mockImplementation(() => {});
        consume.mock.resetCalls();
        await manager.activatePackage(pack.name);
        assert.deepEqual(globalThis.callArgs(consume), [["first"], ["later"]]);
        assert.deepEqual(globalThis.callArgs(consumeOther), [["other"]]);
        await manager.unloadPackage(pack.name, { serialize: false });
        firstProvider.dispose();
        laterProvider.dispose();
        otherProvider.dispose();
      });

      it("stops publishing on reentrant cancellation and reports late cleanup failures during deactivation", async (t) => {
        const manager = lumine.packages;
        const hub = manager.serviceHub;
        const pack = manager.loadPackage("package-with-provided-services");
        pack.requireMainModule();
        const provideSecond = t.mock.method(pack.mainModule, "provideSecondService");
        const releaseError = new Error("Failed reentrant release");
        const release = t.mock.fn(() => {
          throw releaseError;
        });
        const lateDelivery = t.mock.fn();
        let stopping, lateSubscriber, stillPublished;
        const first = hub.consume("service-1", "^0.4.1", () => {
          stopping = manager
            .deactivatePackage(pack.name, { serialize: false })
            .catch((error) => error);
          stillPublished = hub.hasProvider("service-1", "^0.4.1");
          lateSubscriber = hub.consume("service-1", "^0.4.1", lateDelivery);
          return new Disposable(release);
        });
        const subsequentDelivery = t.mock.fn();
        const subsequent = hub.consume("service-1", "^0.4.1", subsequentDelivery);

        await assert.rejects(manager.activatePackage(pack.name), {
          code: "PACKAGE_ACTIVATION_CANCELLED",
        });
        assert.equal(await stopping, releaseError);

        assert.equal(stillPublished, false);
        assert.equal(lateDelivery.mock.callCount(), 0);
        assert.equal(subsequentDelivery.mock.callCount(), 0);
        assert.equal(provideSecond.mock.callCount(), 0);
        assert.equal(release.mock.callCount(), 1);
        assert.equal(manager.getPackageLifecycleState(pack.name), "loaded");
        first.dispose();
        subsequent.dispose();
        lateSubscriber.dispose();
      });

      it("unpublishes its own services and finishes unload when a consumed service disposer throws", async (t) => {
        const dependency = lumine.packages.serviceHub.provide("service-1", "0.4.1", "dependency");
        const pack = lumine.packages.loadPackage("package-with-service-dependency");
        pack.requireMainModule();
        const primary = new Error("Consumed service cleanup failed");
        const consumerCleanup = t.mock.fn(() => {
          assert.equal(pack.activationDisposables, null);
          throw primary;
        });
        t.mock.method(pack.mainModule, "consumeDependency", () => {
          return new Disposable(consumerCleanup);
        });
        // This fixture only needs consumption for its usual tests. Register
        // the dependent facade from the same delivered dependency here.
        t.mock.method(pack.mainModule, "provideDependentService", () => "dependent-service");
        pack.mainModule.deactivate = t.mock.fn();
        await lumine.packages.activatePackage(pack.name);
        assert.equal(lumine.packages.serviceHub.hasProvider("dependent-service", "^1.0.0"), true);

        await assert.rejects(
          lumine.packages.unloadPackage(pack.name),
          (thrown) => thrown === primary,
        );

        assert.equal(consumerCleanup.mock.callCount(), 1);
        assert.equal(pack.mainModule.deactivate.mock.callCount(), 1);
        assert.equal(lumine.packages.serviceHub.hasProvider("dependent-service", "^1.0.0"), false);
        assert.equal(lumine.packages.isPackageLoaded(pack.name), false);
        const currentPackage = await lumine.packages.activatePackage(pack.name);
        assert.notEqual(currentPackage, pack);
        assert.notEqual(currentPackage.mainModule, pack.mainModule);
        assert.equal(lumine.packages.serviceHub.hasProvider("dependent-service", "^1.0.0"), true);
        await lumine.packages.unloadPackage(currentPackage.name);
        dependency.dispose();
      });

      it("consumes a package's dependencies before publishing its services", async (t) => {
        const consumeDependentService = t.mock.fn();
        const subscription = lumine.packages.serviceHub.consume(
          "dependent-service",
          "^1.0.0",
          consumeDependentService,
        );

        await lumine.packages.activatePackage("package-with-provided-services");
        await lumine.packages.activatePackage("package-with-service-dependency");

        globalThis.assertCalledWith(consumeDependentService, "first-service-v4");
        subscription.dispose();
      });

      for (const first of ["provider", "consumer"]) {
        it(`registers the highest compatible service version with the ${first} activated first`, async (t) => {
          const providerName = "package-with-provided-services";
          const consumerName = "package-with-consumed-services";
          const consumer = lumine.packages.loadPackage(consumerName);
          consumer.requireMainModule();
          const disposeFirst = t.mock.fn();
          const disposeSecond = t.mock.fn();
          const consumeV3 = t.mock.method(consumer.mainModule, "consumeFirstServiceV3", () => {});
          const firstSubscription = {
            dispose: disposeFirst,
          };
          const consumeV4 = t.mock.method(
            consumer.mainModule,
            "consumeFirstServiceV4",
            () => firstSubscription,
          );
          const secondSubscription = {
            dispose: disposeSecond,
          };
          const consumeSecond = t.mock.method(
            consumer.mainModule,
            "consumeSecondService",
            () => secondSubscription,
          );

          const activationOrder =
            first === "provider" ? [providerName, consumerName] : [consumerName, providerName];
          await lumine.packages.activatePackage(activationOrder[0]);
          assert.equal(consumeV3.mock.callCount(), 0);
          assert.equal(consumeV4.mock.callCount(), 0);
          assert.equal(consumeSecond.mock.callCount(), 0);
          if (first === "consumer") {
            assert.equal(lumine.packages.isPackageActive(providerName), false);
          }
          await lumine.packages.activatePackage(activationOrder[1]);
          assert.equal(consumeV3.mock.callCount(), 0);
          assert.deepEqual(globalThis.callArgs(consumeV4), [["first-service-v4"]]);
          assert.deepEqual(globalThis.callArgs(consumeSecond), [["second-service"]]);

          await lumine.packages.deactivatePackage(providerName);
          assert.equal(disposeFirst.mock.callCount(), 1);
          assert.equal(disposeSecond.mock.callCount(), 1);

          await lumine.packages.deactivatePackage(consumerName);
          await lumine.packages.activatePackage(providerName);
          assert.equal(consumeV3.mock.callCount(), 0);
          assert.equal(consumeV4.mock.callCount(), 1);
          assert.equal(consumeSecond.mock.callCount(), 1);
          assert.equal(disposeFirst.mock.callCount(), 1);
          assert.equal(disposeSecond.mock.callCount(), 1);
        });
      }

      it("tears services down again after a deactivate/reactivate cycle", async (t) => {
        const consumerModule = require("../../../spec/fixtures/packages/package-with-consumed-services");

        // A fresh disposable per consume: the same object would dispose once
        // and silently absorb the second cycle this spec exists to pin.
        let disposalCount = 0;
        t.mock.method(
          consumerModule,
          "consumeFirstServiceV4",
          () => new Disposable(() => disposalCount++),
        );
        t.mock.method(consumerModule, "consumeSecondService", () => {});

        await lumine.packages.activatePackage("package-with-consumed-services");
        await lumine.packages.activatePackage("package-with-provided-services");
        await lumine.packages.deactivatePackage("package-with-provided-services");
        assert.equal(disposalCount, 1);

        // Re-activation must register the new service disposables somewhere a
        // second deactivation still reaches. A disposed CompositeDisposable
        // ignores adds, so keeping the old composite left the re-provided
        // service on the hub forever — a disabled icon package's provider
        // stayed in the chain after one off/on cycle.
        await lumine.packages.activatePackage("package-with-provided-services");
        await lumine.packages.deactivatePackage("package-with-provided-services");
        assert.equal(disposalCount, 2);
      });

      it("ignores provided and consumed services that do not exist", async (t) => {
        const addErrorHandler = t.mock.fn();
        const listener = lumine.notifications.onDidAddNotification(addErrorHandler);
        t.after(() => listener.dispose());

        await lumine.packages.activatePackage("package-with-missing-consumed-services");
        await lumine.packages.activatePackage("package-with-missing-provided-services");
        assert.equal(
          lumine.packages.isPackageActive("package-with-missing-consumed-services"),
          true,
        );
        assert.equal(
          lumine.packages.isPackageActive("package-with-missing-provided-services"),
          true,
        );
        assert.equal(addErrorHandler.mock.callCount(), 0);
      });
    });
  });
});
