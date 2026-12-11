const ServiceHub = require("../src/service-hub");
const { CompositeDisposable } = require("@lumine-code/event-kit");

describe("ServiceHub", () => {
  let hub;

  beforeEach(() => {
    hub = new ServiceHub();
  });

  describe("passive provider exchange", () => {
    it("does not activate or wake a provider while consuming it", () => {
      const consume = jasmine.createSpy("consume");
      const subscription = hub.consume("lazy-service", "^1.0.0", consume);

      expect(consume).not.toHaveBeenCalled();
      hub.provide("lazy-service", "1.0.0", { source: "later" });
      expect(consume).toHaveBeenCalledOnceWith({ source: "later" });
      subscription.dispose();
    });

    it("delivers an already-published provider synchronously", () => {
      const consume = jasmine.createSpy("consume");
      hub.provide("lazy-service", "1.0.0", { source: "existing" });

      const subscription = hub.consume("lazy-service", "^1.0.0", consume);

      expect(consume).toHaveBeenCalledOnceWith({ source: "existing" });
      subscription.dispose();
    });
  });

  describe("consumption owned by a package activation", () => {
    let consumption;

    beforeEach(() => {
      consumption = {
        accepting: true,
        registrations: new CompositeDisposable(),
        reportLateDisposalError: null,
      };
    });

    afterEach(() => consumption.registrations.dispose());

    it("keeps accepted dependencies available during retirement but skips new providers", () => {
      const received = [];
      const release = jasmine.createSpy("release");
      const skipped = jasmine.createSpy("skipped");
      hub.provide("example", "1.0.0", "first");
      hub.consumeForActivation(
        "example",
        {
          "^1.0.0": (value, delivery) => {
            expect(delivery.live).toBeTrue();
            received.push({ value, delivery });
            return { dispose: release };
          },
        },
        consumption,
      );

      consumption.accepting = false;
      hub.provide("example", "1.0.0", "second");
      hub.consumeForActivation("example", { "^1.0.0": skipped }, consumption);
      expect(received.map(({ value }) => value)).toEqual(["first"]);
      expect(skipped).not.toHaveBeenCalled();
      expect(received[0].delivery.live).toBeTrue();
      expect(release).not.toHaveBeenCalled();

      consumption.registrations.dispose();
      expect(received[0].delivery.live).toBeFalse();
      expect(release).toHaveBeenCalledTimes(1);
      hub.clear();
      expect(release).toHaveBeenCalledTimes(1);
    });

    it("rejects a provisional delivery closed by its first synchronous callback", () => {
      const received = [];
      const failure = new Error("Unable to dispose a provisional delivery");
      const report = jasmine.createSpy("reportLateDisposalError");
      const release = jasmine.createSpy("release").and.throwError(failure);
      hub.provide("example", "1.0.0", "first");
      hub.provide("example", "1.0.0", "second");

      hub.consumeForActivation(
        "example",
        {
          "^1.0.0": (value, delivery) => {
            expect(delivery.live).toBeTrue();
            received.push({ value, delivery });
            consumption.reportLateDisposalError = report;
            consumption.accepting = false;
            expect(delivery.live).toBeFalse();
            hub.provide("example", "1.0.0", "nested");
            return { dispose: release };
          },
        },
        consumption,
      );

      expect(received.map(({ value }) => value)).toEqual(["first"]);
      expect(received[0].delivery.live).toBeFalse();
      expect(report).toHaveBeenCalledOnceWith(failure);
      expect(hub.hasProvider("example", "^1.0.0")).toBeTrue();
      consumption.registrations.dispose();
      expect(release).toHaveBeenCalledTimes(1);
    });

    it("takes ownership before reading a returned cleanup that disposes its activation", () => {
      const release = jasmine.createSpy("release");
      hub.provide("example", "1.0.0", "first");
      hub.consumeForActivation(
        "example",
        {
          "^1.0.0": (_value, delivery) => ({
            get dispose() {
              expect(hub.consumers.size).toBe(1);
              consumption.registrations.dispose();
              expect(hub.consumers.size).toBe(0);
              expect(delivery.live).toBeFalse();
              return release;
            },
          }),
        },
        consumption,
      );

      expect(hub.consumersByKeyPath.has("example")).toBeFalse();
      hub.clear();
      expect(release).toHaveBeenCalledTimes(1);
    });
  });

  describe("::hasProvider", () => {
    it("requires a matching non-null service version", () => {
      hub.provide("example", { "1.0.0": null, "2.0.0": { version: 2 } });

      expect(hub.hasProvider("example", "^1.0.0")).toBe(false);
      expect(hub.hasProvider("example", "^2.0.0")).toBe(true);
      expect(hub.hasProvider("other", "^2.0.0")).toBe(false);
    });
  });

  describe("delivery lifetime", () => {
    it("distinguishes deliveries of the same value and retires either endpoint independently", () => {
      const service = {};
      const deliveries = [];
      const consumer = hub.consume("example", {
        "^1.0.0": (value, delivery) => {
          expect(value).toBe(service);
          expect(delivery.live).toBeTrue();
          deliveries.push(delivery);
        },
      });
      const first = hub.provide("example", "1.0.0", service);
      const second = hub.provide("example", "1.0.0", service);

      expect(deliveries.length).toBe(2);
      expect(deliveries[0]).not.toBe(deliveries[1]);
      expect(Object.isFrozen(deliveries[0])).toBeTrue();
      first.dispose();
      expect(deliveries[0].live).toBeFalse();
      expect(deliveries[1].live).toBeTrue();
      consumer.dispose();
      expect(deliveries[1].live).toBeFalse();
      expect(hub.hasProvider("example", "^1.0.0")).toBeTrue();
      second.dispose();
    });

    it("marks an in-progress delivery stale when its activation retires", () => {
      const { CompositeDisposable, Disposable } = require("@lumine-code/event-kit");
      const publications = { registrations: new CompositeDisposable() };
      const released = jasmine.createSpy("released");
      hub.consume("example", "^1.0.0", (_value, delivery) => {
        expect(delivery.live).toBeTrue();
        publications.registrations.dispose();
        expect(delivery.live).toBeFalse();
        return new Disposable(released);
      });

      hub.provideForActivation("example", { "1.0.0": {} }, publications);
      expect(released).toHaveBeenCalledTimes(1);
    });
  });

  describe("name matching", () => {
    it("delivers a service to a consumer of the same name", () => {
      const service = { name: "the-service" };
      const consume = jasmine.createSpy("consume");

      hub.provide("status-bar", "1.0.0", service);
      hub.consume("status-bar", "^1.0.0", consume);

      expect(consume.calls.count()).toBe(1);
      expect(consume).toHaveBeenCalledWith(service);
    });

    it("does not deliver to a consumer of a different name", () => {
      const consume = jasmine.createSpy("consume");

      hub.provide("status-bar", "1.0.0", {});
      hub.consume("title-bar", "^1.0.0", consume);

      expect(consume).not.toHaveBeenCalled();
    });

    // Names are opaque strings. The `.` groups related services for humans and
    // has no lookup meaning, so a parent name must not capture its children.
    it("does not deliver a dotted service to a consumer of its first segment", () => {
      const consume = jasmine.createSpy("consume");

      hub.provide("linter.provider", "1.0.0", {});
      hub.consume("linter", "^1.0.0", consume);

      expect(consume).not.toHaveBeenCalled();
    });

    it("does not deliver a bare service to a consumer of a name beneath it", () => {
      const consume = jasmine.createSpy("consume");

      hub.provide("linter", "1.0.0", {});
      hub.consume("linter.provider", "^1.0.0", consume);

      expect(consume).not.toHaveBeenCalled();
    });

    it("keeps siblings in the same group independent", () => {
      const registry = { kind: "registry" };
      const background = { kind: "background" };
      const consumeRegistry = jasmine.createSpy("consumeRegistry");
      const consumeBackground = jasmine.createSpy("consumeBackground");

      hub.provide("busy-signal.registry", "1.0.0", registry);
      hub.provide("busy-signal.background-registry", "1.0.0", background);
      hub.consume("busy-signal.registry", "^1.0.0", consumeRegistry);
      hub.consume("busy-signal.background-registry", "^1.0.0", consumeBackground);

      expect(consumeRegistry.calls.count()).toBe(1);
      expect(consumeRegistry).toHaveBeenCalledWith(registry);
      expect(consumeBackground.calls.count()).toBe(1);
      expect(consumeBackground).toHaveBeenCalledWith(background);
    });

    it("delivers once per matching provider", () => {
      const first = { id: 1 };
      const second = { id: 2 };
      const consume = jasmine.createSpy("consume");

      hub.provide("linter.provider", "1.0.0", first);
      hub.provide("linter.provider", "1.0.0", second);
      hub.consume("linter.provider", "^1.0.0", consume);

      expect(consume.calls.count()).toBe(2);
      expect(consume).toHaveBeenCalledWith(first);
      expect(consume).toHaveBeenCalledWith(second);
    });
  });

  describe("ordering", () => {
    it("delivers when the consumer registers first", () => {
      const service = {};
      const consume = jasmine.createSpy("consume");

      hub.consume("tree-view.roots", "^1.0.0", consume);
      expect(consume).not.toHaveBeenCalled();

      hub.provide("tree-view.roots", "1.0.0", service);
      expect(consume).toHaveBeenCalledWith(service);
    });

    it("delivers when the provider registers first", () => {
      const service = {};
      const consume = jasmine.createSpy("consume");

      hub.provide("tree-view.roots", "1.0.0", service);
      hub.consume("tree-view.roots", "^1.0.0", consume);

      expect(consume).toHaveBeenCalledWith(service);
    });
  });

  describe("versions", () => {
    it("delivers the highest version satisfying the consumer's range", () => {
      const consume = jasmine.createSpy("consume");

      hub.provide("example.service", { "1.0.0": "v1", "1.2.0": "v1.2", "2.0.0": "v2" });
      hub.consume("example.service", "^1.0.0", consume);

      expect(consume.calls.count()).toBe(1);
      expect(consume).toHaveBeenCalledWith("v1.2");
    });

    it("uses the first matching callback for the highest version when ranges overlap", () => {
      const broadFirst = jasmine.createSpy("broadFirst");
      const narrowFirst = jasmine.createSpy("narrowFirst");
      const skipped = jasmine.createSpy("skipped");
      hub.consume("example.service", { ">=1.0.0": broadFirst, "^2.0.0": skipped });
      hub.consume("example.service", { "^2.0.0": narrowFirst, ">=1.0.0": skipped });

      hub.provide("example.service", { "1.0.0": "v1", "2.9.0": "v2.9", "2.10.0": "v2.10" });

      expect(broadFirst).toHaveBeenCalledOnceWith("v2.10");
      expect(narrowFirst).toHaveBeenCalledOnceWith("v2.10");
      expect(skipped).not.toHaveBeenCalled();
    });

    it("chooses among available service objects and accepts version aliases", () => {
      const older = jasmine.createSpy("older");
      const newer = jasmine.createSpy("newer");
      hub.provide("example.service", {
        "1.0.0": "v1",
        "v2.0.0+build.7": "v2",
        "2.1.0": null,
        "3.0.0": "v3",
      });

      hub.consume("example.service", { "^1.0.0": older, "^2.0.0": newer });

      expect(hub.hasProvider("example.service", "^2.0.0")).toBeTrue();
      expect(newer).toHaveBeenCalledOnceWith("v2");
      expect(older).not.toHaveBeenCalled();
    });

    it("resolves each provider independently and cleans up only the selected connection", () => {
      const disposeRemoved = jasmine.createSpy("disposeRemoved");
      const disposeSurviving = jasmine.createSpy("disposeSurviving");
      const disposeReplacement = jasmine.createSpy("disposeReplacement");
      const older = jasmine
        .createSpy("older")
        .and.returnValues({ dispose: disposeSurviving }, { dispose: disposeReplacement });
      const newer = jasmine.createSpy("newer").and.returnValue({ dispose: disposeRemoved });
      const subscription = hub.consume("example.service", { "^1.0.0": older, "^2.0.0": newer });
      const removed = hub.provide("example.service", { "1.0.0": "unused v1", "2.0.0": "v2" });
      const surviving = hub.provide("example.service", "1.0.0", "surviving v1");

      expect(newer).toHaveBeenCalledOnceWith("v2");
      expect(older).toHaveBeenCalledOnceWith("surviving v1");
      removed.dispose();
      expect(disposeRemoved).toHaveBeenCalledTimes(1);
      expect(disposeSurviving).not.toHaveBeenCalled();

      const replacement = hub.provide("example.service", "1.0.0", "replacement v1");
      expect(older.calls.allArgs()).toEqual([["surviving v1"], ["replacement v1"]]);
      expect(newer).toHaveBeenCalledTimes(1);

      subscription.dispose();
      surviving.dispose();
      replacement.dispose();
      expect(disposeRemoved).toHaveBeenCalledTimes(1);
      expect(disposeSurviving).toHaveBeenCalledTimes(1);
      expect(disposeReplacement).toHaveBeenCalledTimes(1);
    });

    it("validates a grouped consumer before connecting any provider", () => {
      const consume = jasmine.createSpy("consume");
      hub.provide("example.service", "1.0.0", "existing");

      expect(() =>
        hub.consume("example.service", { "^1.0.0": consume, invalid: consume }),
      ).toThrowError(TypeError);
      expect(() =>
        hub.consume("example.service", { "^1.0.0": consume, "^2.0.0": undefined }),
      ).toThrowError(TypeError, /requires a callback/);
      expect(() => hub.consume("example.service", {})).toThrowError(TypeError, /at least one/);
      hub.provide("example.service", "1.0.0", "later");
      hub.provide("example.service", "2.0.0", "later v2");

      expect(consume).not.toHaveBeenCalled();
      expect(hub.unmatchedConsumers()).toEqual([]);
    });

    it("does not deliver when no version satisfies the range", () => {
      const consume = jasmine.createSpy("consume");
      spyOn(console, "warn");

      hub.provide("example.service", "1.0.0", {});
      hub.consume("example.service", "^2.0.0", consume);

      expect(consume).not.toHaveBeenCalled();
    });

    // Silently delivering nothing is how a one-sided version bump hides: the
    // consumer looks registered and the feature simply is not there.
    it("warns when the name matches but the versions do not", () => {
      spyOn(console, "warn");

      hub.provide("example.service", "1.0.0", {});
      hub.consume("example.service", "^2.0.0", () => {});

      expect(console.warn.calls.count()).toBe(1);
      const message = console.warn.calls.argsFor(0)[0];
      expect(message).toContain("example.service");
      expect(message).toContain("1.0.0");
      expect(message).toContain("^2.0.0");
    });

    it("does not warn when a name simply has no provider", () => {
      spyOn(console, "warn");

      hub.consume("example.service", "^1.0.0", () => {});

      expect(console.warn).not.toHaveBeenCalled();
    });
  });

  describe("disposal", () => {
    it("stops delivering to a disposed consumer", () => {
      const consume = jasmine.createSpy("consume");

      hub.consume("terminal", "^1.0.0", consume).dispose();
      hub.provide("terminal", "1.0.0", {});

      expect(consume).not.toHaveBeenCalled();
    });

    it("disposes the disposable a consumer returned when the provider goes away", () => {
      const dispose = jasmine.createSpy("dispose");

      const providerDisposable = hub.provide("terminal", "1.0.0", {});
      hub.consume("terminal", "^1.0.0", () => ({ dispose }));
      expect(dispose).not.toHaveBeenCalled();

      providerDisposable.dispose();
      expect(dispose).toHaveBeenCalled();
    });

    it("stops delivering a disposed service to later consumers", () => {
      const consume = jasmine.createSpy("consume");

      hub.provide("terminal", "1.0.0", {}).dispose();
      hub.consume("terminal", "^1.0.0", consume);

      expect(consume).not.toHaveBeenCalled();
    });

    it("removes a provider before cleanup and keeps it removed when cleanup throws", () => {
      const lateConsume = jasmine.createSpy("lateConsume");
      const healthyDispose = jasmine.createSpy("healthyDispose");
      const cleanupError = new Error("cleanup failed");
      hub.consume("terminal", "^1.0.0", () => ({
        dispose() {
          expect(hub.hasProvider("terminal", "^1.0.0")).toBe(false);
          hub.consume("terminal", "^1.0.0", lateConsume);
          throw cleanupError;
        },
      }));
      hub.consume("terminal", "^1.0.0", () => ({ dispose: healthyDispose }));
      const provider = hub.provide("terminal", "1.0.0", {});

      expect(() => provider.dispose()).toThrow(cleanupError);

      expect(healthyDispose).toHaveBeenCalledTimes(1);
      expect(hub.hasProvider("terminal", "^1.0.0")).toBe(false);
      expect(hub.providersByKeyPath.has("terminal")).toBeFalse();
      hub.consume("terminal", "^1.0.0", lateConsume);
      expect(lateConsume).not.toHaveBeenCalled();
      provider.dispose();
      expect(healthyDispose).toHaveBeenCalledTimes(1);
    });

    it("unregisters a consumer even when its cleanup throws", () => {
      const cleanupError = new Error("cleanup failed");
      const consume = jasmine.createSpy("consume").and.returnValue({
        dispose() {
          throw cleanupError;
        },
      });
      hub.provide("terminal", "1.0.0", {});
      const consumer = hub.consume("terminal", "^1.0.0", consume);

      expect(() => consumer.dispose()).toThrow(cleanupError);

      expect(hub.consumers.size).toBe(0);
      expect(hub.consumersByKeyPath.has("terminal")).toBe(false);
      hub.provide("terminal", "1.0.0", {});
      expect(consume).toHaveBeenCalledTimes(1);
    });

    // The mirror of the case above, and the one that used to be missing: a
    // package that deactivates has to unregister itself from the services it
    // took, or the provider keeps a live registration for a package that is
    // gone.
    it("disposes the disposable a consumer returned when the consumer goes away", () => {
      const dispose = jasmine.createSpy("dispose");

      hub.provide("terminal", "1.0.0", {});
      const consumerDisposable = hub.consume("terminal", "^1.0.0", () => ({ dispose }));
      expect(dispose).not.toHaveBeenCalled();

      consumerDisposable.dispose();
      expect(dispose.calls.count()).toBe(1);
    });

    it("disposes a returned disposable once even when both sides go away", () => {
      const dispose = jasmine.createSpy("dispose");

      const providerDisposable = hub.provide("terminal", "1.0.0", {});
      const consumerDisposable = hub.consume("terminal", "^1.0.0", () => ({ dispose }));

      consumerDisposable.dispose();
      providerDisposable.dispose();
      expect(dispose.calls.count()).toBe(1);
    });

    // A package deactivating and activating again used to leave its first
    // registration behind, so the provider fired both when it went away.
    it("does not accumulate registrations across consume/dispose cycles", () => {
      const first = jasmine.createSpy("first");
      const second = jasmine.createSpy("second");

      const providerDisposable = hub.provide("terminal", "1.0.0", {});
      hub.consume("terminal", "^1.0.0", () => ({ dispose: first })).dispose();
      hub.consume("terminal", "^1.0.0", () => ({ dispose: second }));

      expect(first.calls.count()).toBe(1);

      providerDisposable.dispose();
      expect(first.calls.count()).toBe(1);
      expect(second.calls.count()).toBe(1);
    });

    it("clear() drops every provider and consumer and disposes their disposables", () => {
      const dispose = jasmine.createSpy("dispose");
      const consume = jasmine.createSpy("consume");

      hub.provide("terminal", "1.0.0", {});
      hub.consume("terminal", "^1.0.0", () => ({ dispose }));
      hub.clear();
      expect(dispose).toHaveBeenCalled();

      hub.provide("terminal", "1.0.0", {});
      hub.consume("terminal", "^1.0.0", consume);
      expect(consume.calls.count()).toBe(1);
    });

    it("clear() disposes providers in registration order across names", () => {
      const disposed = [];
      const consume = (service) => ({
        dispose() {
          disposed.push(service);
        },
      });
      hub.provide("terminal", "1.0.0", "first");
      hub.provide("outline", "1.0.0", "second");
      hub.provide("terminal", "1.0.0", "third");
      hub.consume("terminal", "^1.0.0", consume);
      hub.consume("outline", "^1.0.0", consume);

      hub.clear();

      expect(disposed).toEqual(["first", "second", "third"]);
    });

    it("clear() removes every resource and finishes cleanup before reporting failures", () => {
      const firstError = new Error("first cleanup failed");
      const secondError = new Error("second cleanup failed");
      const healthyDispose = jasmine.createSpy("healthyDispose");
      hub.provide("terminal", "1.0.0", {});
      hub.provide("outline", "1.0.0", {});
      hub.provide("status-bar", "1.0.0", {});
      hub.consume("terminal", "^1.0.0", () => ({
        dispose() {
          throw firstError;
        },
      }));
      hub.consume("outline", "^1.0.0", () => ({
        dispose() {
          throw secondError;
        },
      }));
      hub.consume("status-bar", "^1.0.0", () => ({ dispose: healthyDispose }));

      let error;
      try {
        hub.clear();
      } catch (caught) {
        error = caught;
      }

      expect(error).toEqual(jasmine.any(AggregateError));
      expect(error.errors).toEqual([firstError, secondError]);
      expect(healthyDispose).toHaveBeenCalledTimes(1);
      expect(hub.providers.size).toBe(0);
      expect(hub.providersByKeyPath.size).toBe(0);
      expect(hub.consumers.size).toBe(0);
      expect(hub.consumersByKeyPath.size).toBe(0);
      const consume = jasmine.createSpy("consume");
      hub.consume("terminal", "^1.0.0", consume);
      hub.provide("terminal", "1.0.0", {});
      expect(consume).toHaveBeenCalledTimes(1);
    });

    it("disposing a consumer cleared earlier does not remove a new consumer's index", () => {
      const oldConsumer = hub.consume("terminal", "^1.0.0", () => {});
      hub.clear();
      const consume = jasmine.createSpy("consume");
      hub.consume("terminal", "^1.0.0", consume);

      oldConsumer.dispose();
      hub.provide("terminal", "1.0.0", {});

      expect(consume).toHaveBeenCalledTimes(1);
    });
  });

  describe("synchronous reentrancy", () => {
    it("skips a provider removed during delivery and delivers a nested provider once", () => {
      const received = [];
      hub.provide("terminal", "1.0.0", "first");
      const removedProvider = hub.provide("terminal", "1.0.0", "removed");

      hub.consume("terminal", "^1.0.0", (service) => {
        received.push(service);
        if (service === "first") {
          removedProvider.dispose();
          hub.provide("terminal", "1.0.0", "nested");
        }
      });

      expect(received).toEqual(["first", "nested"]);
    });

    it("cleans up a delivery returned after its provider was removed", () => {
      const cleanup = { dispose: jasmine.createSpy("dispose") };
      const provider = hub.provide("terminal", "1.0.0", {});

      const consumer = hub.consume("terminal", "^1.0.0", () => {
        provider.dispose();
        return cleanup;
      });

      expect(cleanup.dispose).toHaveBeenCalledTimes(1);
      expect(cleanup.dispose.calls.first()?.object).toBe(cleanup);
      expect(hub.unmatchedConsumers()).toEqual([{ keyPath: "terminal", versionRange: "^1.0.0" }]);
      consumer.dispose();
      hub.clear();
      expect(cleanup.dispose).toHaveBeenCalledTimes(1);
    });

    it("cleans up when reading the returned dispose method removes the provider", () => {
      const dispose = jasmine.createSpy("dispose");
      dispose.call = undefined;
      const provider = hub.provide("terminal", "1.0.0", {});
      const cleanup = {
        get dispose() {
          provider.dispose();
          return dispose;
        },
      };

      const consumer = hub.consume("terminal", "^1.0.0", () => cleanup);

      expect(dispose).toHaveBeenCalledTimes(1);
      expect(dispose.calls.first()?.object).toBe(cleanup);
      consumer.dispose();
      expect(dispose).toHaveBeenCalledTimes(1);
    });

    it("cleans up a delivery returned after clear and keeps new subscriptions live", () => {
      const lateDispose = jasmine.createSpy("lateDispose");
      const oldConsume = jasmine.createSpy("oldConsume");
      const newConsume = jasmine.createSpy("newConsume");
      hub.provide("outline", "1.0.0", {});
      hub.consume("outline", "^1.0.0", () => ({
        dispose() {
          expect(hub.hasProvider("outline", "^1.0.0")).toBeFalse();
          expect(hub.hasProvider("terminal", "^1.0.0")).toBeFalse();
          hub.consume("terminal", "^1.0.0", newConsume);
          hub.provide("terminal", "1.0.0", "new");
        },
      }));
      const consumer = hub.consume("terminal", "^1.0.0", () => {
        hub.clear();
        return { dispose: lateDispose };
      });
      hub.consume("terminal", "^1.0.0", oldConsume);

      const provider = hub.provide("terminal", "1.0.0", "old");

      expect(lateDispose).toHaveBeenCalledTimes(1);
      expect(oldConsume).not.toHaveBeenCalled();
      expect(newConsume).toHaveBeenCalledOnceWith("new");
      provider.dispose();
      consumer.dispose();
      expect(hub.hasProvider("terminal", "^1.0.0")).toBe(true);
      const lateConsume = jasmine.createSpy("lateConsume");
      hub.consume("terminal", "^1.0.0", lateConsume);
      expect(lateConsume).toHaveBeenCalledOnceWith("new");
      hub.provide("terminal", "1.0.0", "later");
      expect(newConsume.calls.allArgs()).toEqual([["new"], ["later"]]);
      hub.clear();
      expect(lateDispose).toHaveBeenCalledTimes(1);
    });

    it("reports failed late cleanup together with failed rollback cleanup", () => {
      const lateError = new Error("late cleanup failed");
      const rollbackError = new Error("rollback cleanup failed");
      const rollbackDispose = jasmine.createSpy("rollbackDispose").and.throwError(rollbackError);
      const healthyDispose = jasmine.createSpy("healthyDispose");
      const lateDispose = jasmine.createSpy("lateDispose").and.throwError(lateError);
      hub.consume("terminal", "^1.0.0", () => ({ dispose: rollbackDispose }));
      hub.consume("terminal", "^1.0.0", () => ({ dispose: healthyDispose }));
      const consumer = hub.consume("terminal", "^1.0.0", () => {
        consumer.dispose();
        return { dispose: lateDispose };
      });

      let thrownError;
      try {
        hub.provide("terminal", "1.0.0", {});
      } catch (error) {
        thrownError = error;
      }

      expect(thrownError).toEqual(jasmine.any(AggregateError));
      expect(thrownError?.errors).toEqual([lateError, rollbackError]);
      expect(thrownError?.cause).toBe(lateError);
      expect(hub.hasProvider("terminal", "^1.0.0")).toBe(false);
      hub.clear();
      expect(lateDispose).toHaveBeenCalledTimes(1);
      expect(rollbackDispose).toHaveBeenCalledTimes(1);
      expect(healthyDispose).toHaveBeenCalledTimes(1);
    });
  });

  // A consumer callback is package activation code, so it can throw. Left
  // alone that leaves half a delivery standing: some consumers hold a service
  // nobody can take back, and the caller has no disposable to undo it with.
  describe("registration failure", () => {
    it("preserves satisfaction from a nested provider when the outer provider rolls back", () => {
      const failure = new Error("outer delivery failed");
      hub.consume("terminal", "*", (service) => {
        if (service === "outer") {
          hub.provide("terminal", "2.0.0", "nested");
        }
      });
      hub.consume("terminal", "1.0.0 || 2.0.0", (service) => {
        if (service === "outer") {
          throw failure;
        }
      });

      expect(() => hub.provide("terminal", "1.0.0", "outer")).toThrow(failure);
      expect(hub.hasProvider("terminal", "2.0.0")).toBe(true);
      expect(hub.unmatchedConsumers()).toEqual([]);
    });

    it("rolls back delivery to a consumer added inside a failed provider's callback", () => {
      const failure = new Error("outer delivery failed");
      const received = [];
      const dispose = jasmine.createSpy("dispose").and.callFake(() => {
        expect(hub.hasProvider("terminal", "^1.0.0")).toBe(false);
      });
      hub.consume("terminal", "^1.0.0", () => {
        hub.consume("terminal", "~1.0.0", (service) => {
          received.push(service);
          return { dispose };
        });
        throw failure;
      });

      expect(() => hub.provide("terminal", "1.0.0", "outer")).toThrow(failure);

      expect(received).toEqual(["outer"]);
      expect(dispose).toHaveBeenCalledTimes(1);
      expect(hub.unmatchedConsumers()).toEqual([
        { keyPath: "terminal", versionRange: "^1.0.0" },
        { keyPath: "terminal", versionRange: "~1.0.0" },
      ]);
    });

    it("rolls back a new provider without disturbing existing consumers", () => {
      spyOn(console, "warn");
      const existingDispose = jasmine.createSpy("existingDispose");
      const failedKeepDispose = jasmine.createSpy("failedKeepDispose");
      const failedPartialDispose = jasmine.createSpy("failedPartialDispose");
      const replacementKeepDispose = jasmine.createSpy("replacementKeepDispose");
      const replacementPartialDispose = jasmine.createSpy("replacementPartialDispose");
      const failure = new Error("consumer activation failed");

      const existingProvider = hub.provide("terminal", "1.0.0", {
        id: "existing",
      });
      const keepConsumer = hub.consume("terminal", "*", (service) => ({
        dispose:
          service.id === "existing"
            ? existingDispose
            : service.id === "failed"
              ? failedKeepDispose
              : replacementKeepDispose,
      }));
      const partialConsumer = hub.consume("terminal", "^2.0.0", (service) => ({
        dispose: service.id === "failed" ? failedPartialDispose : replacementPartialDispose,
      }));
      const failingConsumer = hub.consume("terminal", "^2.0.0", (service) => {
        if (service.id === "failed") {
          throw failure;
        }
      });

      let thrownError;
      try {
        hub.provide("terminal", "2.0.0", { id: "failed" });
      } catch (error) {
        thrownError = error;
      }

      expect(thrownError).toBe(failure);
      expect(failedKeepDispose).toHaveBeenCalledTimes(1);
      expect(failedPartialDispose).toHaveBeenCalledTimes(1);
      expect(existingDispose).not.toHaveBeenCalled();
      expect(hub.unmatchedConsumers()).toEqual([
        { keyPath: "terminal", versionRange: "^2.0.0" },
        { keyPath: "terminal", versionRange: "^2.0.0" },
      ]);

      const lateConsumer = jasmine.createSpy("lateConsumer");
      const lateConsumerDisposable = hub.consume("terminal", "^2.0.0", lateConsumer);
      expect(lateConsumer).not.toHaveBeenCalled();

      const replacementProvider = hub.provide("terminal", "2.0.0", {
        id: "replacement",
      });
      expect(lateConsumer).toHaveBeenCalledOnceWith({ id: "replacement" });

      replacementProvider.dispose();
      existingProvider.dispose();
      keepConsumer.dispose();
      partialConsumer.dispose();
      failingConsumer.dispose();
      lateConsumerDisposable.dispose();

      expect(replacementKeepDispose).toHaveBeenCalledTimes(1);
      expect(replacementPartialDispose).toHaveBeenCalledTimes(1);
      expect(existingDispose).toHaveBeenCalledTimes(1);
      expect(failedKeepDispose).toHaveBeenCalledTimes(1);
      expect(failedPartialDispose).toHaveBeenCalledTimes(1);
    });

    it("rolls back a new consumer without disturbing existing providers", () => {
      const firstProvider = hub.provide("outline", "1.0.0", { id: "first" });
      const secondProvider = hub.provide("outline", "1.0.0", { id: "second" });
      const partialDispose = jasmine.createSpy("partialDispose");
      const failure = new Error("consumer activation failed");
      const failingConsumer = jasmine.createSpy("failingConsumer").and.callFake((service) => {
        if (service.id === "first") {
          return { dispose: partialDispose };
        }
        throw failure;
      });

      let thrownError;
      try {
        hub.consume("outline", "^1.0.0", failingConsumer);
      } catch (error) {
        thrownError = error;
      }

      expect(thrownError).toBe(failure);
      expect(failingConsumer).toHaveBeenCalledTimes(2);
      expect(partialDispose).toHaveBeenCalledTimes(1);

      const thirdProvider = hub.provide("outline", "1.0.0", { id: "third" });
      expect(failingConsumer).toHaveBeenCalledTimes(2);

      const healthyConsumer = jasmine.createSpy("healthyConsumer");
      const healthyConsumerDisposable = hub.consume("outline", "^1.0.0", healthyConsumer);
      expect(healthyConsumer.calls.allArgs()).toEqual([
        [{ id: "first" }],
        [{ id: "second" }],
        [{ id: "third" }],
      ]);

      firstProvider.dispose();
      secondProvider.dispose();
      thirdProvider.dispose();
      healthyConsumerDisposable.dispose();
      expect(partialDispose).toHaveBeenCalledTimes(1);
    });

    it("disposes every partial registration when rollback cleanup fails", () => {
      const firstDispose = jasmine.createSpy("firstDispose").and.throwError("first cleanup failed");
      const secondDispose = jasmine.createSpy("secondDispose");
      const callbackFailure = new Error("consumer activation failed");

      hub.consume("tree-view", "^1.0.0", () => ({ dispose: firstDispose }));
      hub.consume("tree-view", "^1.0.0", () => ({ dispose: secondDispose }));
      hub.consume("tree-view", "^1.0.0", () => {
        throw callbackFailure;
      });

      let thrownError;
      try {
        hub.provide("tree-view", "1.0.0", {});
      } catch (error) {
        thrownError = error;
      }

      expect(thrownError).toEqual(jasmine.any(AggregateError));
      expect(thrownError.errors[0]).toBe(callbackFailure);
      expect(thrownError.errors[1].message).toBe("first cleanup failed");
      expect(firstDispose).toHaveBeenCalledTimes(1);
      expect(secondDispose).toHaveBeenCalledTimes(1);
    });
  });

  describe("unmatchedConsumers", () => {
    it("reports all version alternatives as a single unmet request", () => {
      const consume = jasmine.createSpy("consume");
      spyOn(console, "warn");
      hub.consume("outline", { "^1.0.0": consume, "^2.0.0": consume });
      hub.provide("outline", "3.0.0", {});

      expect(consume).not.toHaveBeenCalled();
      expect(console.warn).toHaveBeenCalledTimes(1);
      expect(console.warn.calls.argsFor(0)[0]).toContain("^1.0.0 || ^2.0.0");
      expect(hub.unmatchedConsumers()).toEqual([
        { keyPath: "outline", versionRange: "^1.0.0 || ^2.0.0" },
      ]);
    });

    it("reports a consumer no provider has satisfied", () => {
      hub.consume("outline", "^1.0.0", () => {});

      expect(hub.unmatchedConsumers()).toEqual([{ keyPath: "outline", versionRange: "^1.0.0" }]);
    });

    it("drops a consumer once it has been satisfied, even if the provider leaves", () => {
      hub.consume("outline", "^1.0.0", () => {});
      const providerDisposable = hub.provide("outline", "1.0.0", {});
      expect(hub.unmatchedConsumers()).toEqual([]);

      providerDisposable.dispose();
      expect(hub.unmatchedConsumers()).toEqual([]);
    });

    it("drops a disposed consumer", () => {
      hub.consume("outline", "^1.0.0", () => {}).dispose();

      expect(hub.unmatchedConsumers()).toEqual([]);
    });
  });
});
