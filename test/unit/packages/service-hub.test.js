const { describe, beforeEach, it, afterEach } = require("node:test");
const assert = require("node:assert/strict");
const ServiceHub = require("../../../src/packages/service-hub");
const { CompositeDisposable } = require("@lumine-code/event-kit");

function returningInOrder(values) {
  return () => values.shift();
}

describe("ServiceHub", () => {
  let hub;

  beforeEach(() => {
    hub = new ServiceHub();
  });

  describe("passive provider exchange", () => {
    it("does not activate or wake a provider while consuming it", (t) => {
      const consume = t.mock.fn();
      const subscription = hub.consume("lazy-service", "^1.0.0", consume);

      assert.equal(consume.mock.callCount(), 0);
      hub.provide("lazy-service", "1.0.0", { source: "later" });
      assert.deepEqual(
        consume.mock.calls.map((call) => call.arguments),
        [[{ source: "later" }]],
      );
      subscription.dispose();
    });

    it("delivers an already-published provider synchronously", (t) => {
      const consume = t.mock.fn();
      hub.provide("lazy-service", "1.0.0", { source: "existing" });

      const subscription = hub.consume("lazy-service", "^1.0.0", consume);

      assert.deepEqual(
        consume.mock.calls.map((call) => call.arguments),
        [[{ source: "existing" }]],
      );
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

    afterEach(() => {
      return consumption.registrations.dispose();
    });

    it("keeps accepted dependencies available during retirement but skips new providers", (t) => {
      const received = [];
      const release = t.mock.fn();
      const skipped = t.mock.fn();
      hub.provide("example", "1.0.0", "first");
      hub.consumeForActivation(
        "example",
        {
          "^1.0.0": (value, delivery) => {
            assert.equal(delivery.live, true);
            received.push({ value, delivery });
            return { dispose: release };
          },
        },
        consumption,
      );

      consumption.accepting = false;
      hub.provide("example", "1.0.0", "second");
      hub.consumeForActivation("example", { "^1.0.0": skipped }, consumption);
      assert.deepEqual(
        received.map(({ value }) => value),
        ["first"],
      );
      assert.equal(skipped.mock.callCount(), 0);
      assert.equal(received[0].delivery.live, true);
      assert.equal(release.mock.callCount(), 0);

      consumption.registrations.dispose();
      assert.equal(received[0].delivery.live, false);
      assert.equal(release.mock.callCount(), 1);
      hub.clear();
      assert.equal(release.mock.callCount(), 1);
    });

    it("rejects a provisional delivery closed by its first synchronous callback", (t) => {
      const received = [];
      const failure = new Error("Unable to dispose a provisional delivery");
      const report = t.mock.fn();
      const release = t.mock.fn(() => {
        throw failure;
      });
      hub.provide("example", "1.0.0", "first");
      hub.provide("example", "1.0.0", "second");

      hub.consumeForActivation(
        "example",
        {
          "^1.0.0": (value, delivery) => {
            assert.equal(delivery.live, true);
            received.push({ value, delivery });
            consumption.reportLateDisposalError = report;
            consumption.accepting = false;
            assert.equal(delivery.live, false);
            hub.provide("example", "1.0.0", "nested");
            return { dispose: release };
          },
        },
        consumption,
      );

      assert.deepEqual(
        received.map(({ value }) => value),
        ["first"],
      );
      assert.equal(received[0].delivery.live, false);
      assert.deepEqual(
        report.mock.calls.map((call) => call.arguments),
        [[failure]],
      );
      assert.equal(hub.hasProvider("example", "^1.0.0"), true);
      consumption.registrations.dispose();
      assert.equal(release.mock.callCount(), 1);
    });

    it("takes ownership before reading a returned cleanup that disposes its activation", (t) => {
      const release = t.mock.fn();
      hub.provide("example", "1.0.0", "first");
      hub.consumeForActivation(
        "example",
        {
          "^1.0.0": (_value, delivery) => ({
            get dispose() {
              assert.equal(hub.consumers.size, 1);
              consumption.registrations.dispose();
              assert.equal(hub.consumers.size, 0);
              assert.equal(delivery.live, false);
              return release;
            },
          }),
        },
        consumption,
      );

      assert.equal(hub.consumersByKeyPath.has("example"), false);
      hub.clear();
      assert.equal(release.mock.callCount(), 1);
    });
  });

  describe("::hasProvider", () => {
    it("requires a matching non-null service version", () => {
      hub.provide("example", { "1.0.0": null, "2.0.0": { version: 2 } });

      assert.equal(hub.hasProvider("example", "^1.0.0"), false);
      assert.equal(hub.hasProvider("example", "^2.0.0"), true);
      assert.equal(hub.hasProvider("other", "^2.0.0"), false);
    });
  });

  describe("delivery lifetime", () => {
    it("distinguishes deliveries of the same value and retires either endpoint independently", () => {
      const service = {};
      const deliveries = [];
      const consumer = hub.consume("example", {
        "^1.0.0": (value, delivery) => {
          assert.equal(value, service);
          assert.equal(delivery.live, true);
          deliveries.push(delivery);
        },
      });
      const first = hub.provide("example", "1.0.0", service);
      const second = hub.provide("example", "1.0.0", service);

      assert.equal(deliveries.length, 2);
      assert.notEqual(deliveries[0], deliveries[1]);
      assert.equal(Object.isFrozen(deliveries[0]), true);
      first.dispose();
      assert.equal(deliveries[0].live, false);
      assert.equal(deliveries[1].live, true);
      consumer.dispose();
      assert.equal(deliveries[1].live, false);
      assert.equal(hub.hasProvider("example", "^1.0.0"), true);
      second.dispose();
    });

    it("marks an in-progress delivery stale when its activation retires", (t) => {
      const { CompositeDisposable, Disposable } = require("@lumine-code/event-kit");
      const publications = { registrations: new CompositeDisposable() };
      const released = t.mock.fn();
      hub.consume("example", "^1.0.0", (_value, delivery) => {
        assert.equal(delivery.live, true);
        publications.registrations.dispose();
        assert.equal(delivery.live, false);
        return new Disposable(released);
      });

      hub.provideForActivation("example", { "1.0.0": {} }, publications);
      assert.equal(released.mock.callCount(), 1);
    });
  });

  describe("name matching", () => {
    it("delivers a service to a consumer of the same name", (t) => {
      const service = { name: "the-service" };
      const consume = t.mock.fn();

      hub.provide("status-bar", "1.0.0", service);
      hub.consume("status-bar", "^1.0.0", consume);

      assert.equal(consume.mock.callCount(), 1);
      assert.ok(
        consume.mock.calls.some((call) =>
          require("node:util").isDeepStrictEqual(call.arguments, [service]),
        ),
      );
    });

    it("does not deliver to a consumer of a different name", (t) => {
      const consume = t.mock.fn();

      hub.provide("status-bar", "1.0.0", {});
      hub.consume("title-bar", "^1.0.0", consume);

      assert.equal(consume.mock.callCount(), 0);
    });

    // Names are opaque strings. The `.` groups related services for humans and
    // has no lookup meaning, so a parent name must not capture its children.
    it("does not deliver a dotted service to a consumer of its first segment", (t) => {
      const consume = t.mock.fn();

      hub.provide("linter.provider", "1.0.0", {});
      hub.consume("linter", "^1.0.0", consume);

      assert.equal(consume.mock.callCount(), 0);
    });

    it("does not deliver a bare service to a consumer of a name beneath it", (t) => {
      const consume = t.mock.fn();

      hub.provide("linter", "1.0.0", {});
      hub.consume("linter.provider", "^1.0.0", consume);

      assert.equal(consume.mock.callCount(), 0);
    });

    it("keeps siblings in the same group independent", (t) => {
      const registry = { kind: "registry" };
      const background = { kind: "background" };
      const consumeRegistry = t.mock.fn();
      const consumeBackground = t.mock.fn();

      hub.provide("busy-signal.registry", "1.0.0", registry);
      hub.provide("busy-signal.background-registry", "1.0.0", background);
      hub.consume("busy-signal.registry", "^1.0.0", consumeRegistry);
      hub.consume("busy-signal.background-registry", "^1.0.0", consumeBackground);

      assert.equal(consumeRegistry.mock.callCount(), 1);
      assert.ok(
        consumeRegistry.mock.calls.some((call) =>
          require("node:util").isDeepStrictEqual(call.arguments, [registry]),
        ),
      );
      assert.equal(consumeBackground.mock.callCount(), 1);
      assert.ok(
        consumeBackground.mock.calls.some((call) =>
          require("node:util").isDeepStrictEqual(call.arguments, [background]),
        ),
      );
    });

    it("delivers once per matching provider", (t) => {
      const first = { id: 1 };
      const second = { id: 2 };
      const consume = t.mock.fn();

      hub.provide("linter.provider", "1.0.0", first);
      hub.provide("linter.provider", "1.0.0", second);
      hub.consume("linter.provider", "^1.0.0", consume);

      assert.equal(consume.mock.callCount(), 2);
      assert.ok(
        consume.mock.calls.some((call) =>
          require("node:util").isDeepStrictEqual(call.arguments, [first]),
        ),
      );
      assert.ok(
        consume.mock.calls.some((call) =>
          require("node:util").isDeepStrictEqual(call.arguments, [second]),
        ),
      );
    });
  });

  describe("ordering", () => {
    it("delivers when the consumer registers first", (t) => {
      const service = {};
      const consume = t.mock.fn();

      hub.consume("tree-view.roots", "^1.0.0", consume);
      assert.equal(consume.mock.callCount(), 0);

      hub.provide("tree-view.roots", "1.0.0", service);
      assert.ok(
        consume.mock.calls.some((call) =>
          require("node:util").isDeepStrictEqual(call.arguments, [service]),
        ),
      );
    });

    it("delivers when the provider registers first", (t) => {
      const service = {};
      const consume = t.mock.fn();

      hub.provide("tree-view.roots", "1.0.0", service);
      hub.consume("tree-view.roots", "^1.0.0", consume);

      assert.ok(
        consume.mock.calls.some((call) =>
          require("node:util").isDeepStrictEqual(call.arguments, [service]),
        ),
      );
    });
  });

  describe("versions", () => {
    it("delivers the highest version satisfying the consumer's range", (t) => {
      const consume = t.mock.fn();

      hub.provide("example.service", { "1.0.0": "v1", "1.2.0": "v1.2", "2.0.0": "v2" });
      hub.consume("example.service", "^1.0.0", consume);

      assert.equal(consume.mock.callCount(), 1);
      assert.ok(
        consume.mock.calls.some((call) =>
          require("node:util").isDeepStrictEqual(call.arguments, ["v1.2"]),
        ),
      );
    });

    it("uses the first matching callback for the highest version when ranges overlap", (t) => {
      const broadFirst = t.mock.fn();
      const narrowFirst = t.mock.fn();
      const skipped = t.mock.fn();
      hub.consume("example.service", { ">=1.0.0": broadFirst, "^2.0.0": skipped });
      hub.consume("example.service", { "^2.0.0": narrowFirst, ">=1.0.0": skipped });

      hub.provide("example.service", { "1.0.0": "v1", "2.9.0": "v2.9", "2.10.0": "v2.10" });

      assert.deepEqual(
        broadFirst.mock.calls.map((call) => call.arguments),
        [["v2.10"]],
      );
      assert.deepEqual(
        narrowFirst.mock.calls.map((call) => call.arguments),
        [["v2.10"]],
      );
      assert.equal(skipped.mock.callCount(), 0);
    });

    it("chooses among available service objects and accepts version aliases", (t) => {
      const older = t.mock.fn();
      const newer = t.mock.fn();
      hub.provide("example.service", {
        "1.0.0": "v1",
        "v2.0.0+build.7": "v2",
        "2.1.0": null,
        "3.0.0": "v3",
      });

      hub.consume("example.service", { "^1.0.0": older, "^2.0.0": newer });

      assert.equal(hub.hasProvider("example.service", "^2.0.0"), true);
      assert.deepEqual(
        newer.mock.calls.map((call) => call.arguments),
        [["v2"]],
      );
      assert.equal(older.mock.callCount(), 0);
    });

    it("resolves each provider independently and cleans up only the selected connection", (t) => {
      const disposeRemoved = t.mock.fn();
      const disposeSurviving = t.mock.fn();
      const disposeReplacement = t.mock.fn();
      const older = t.mock.fn(
        returningInOrder([{ dispose: disposeSurviving }, { dispose: disposeReplacement }]),
      );
      const newer = t.mock.fn(
        (
          (result) => () =>
            result
        )({ dispose: disposeRemoved }),
      );
      const subscription = hub.consume("example.service", { "^1.0.0": older, "^2.0.0": newer });
      const removed = hub.provide("example.service", { "1.0.0": "unused v1", "2.0.0": "v2" });
      const surviving = hub.provide("example.service", "1.0.0", "surviving v1");

      assert.deepEqual(
        newer.mock.calls.map((call) => call.arguments),
        [["v2"]],
      );
      assert.deepEqual(
        older.mock.calls.map((call) => call.arguments),
        [["surviving v1"]],
      );
      removed.dispose();
      assert.equal(disposeRemoved.mock.callCount(), 1);
      assert.equal(disposeSurviving.mock.callCount(), 0);

      const replacement = hub.provide("example.service", "1.0.0", "replacement v1");
      assert.deepEqual(
        older.mock.calls.map((call) => call.arguments),
        [["surviving v1"], ["replacement v1"]],
      );
      assert.equal(newer.mock.callCount(), 1);

      subscription.dispose();
      surviving.dispose();
      replacement.dispose();
      assert.equal(disposeRemoved.mock.callCount(), 1);
      assert.equal(disposeSurviving.mock.callCount(), 1);
      assert.equal(disposeReplacement.mock.callCount(), 1);
    });

    it("validates a grouped consumer before connecting any provider", (t) => {
      const consume = t.mock.fn();
      hub.provide("example.service", "1.0.0", "existing");

      assert.throws(
        () => hub.consume("example.service", { "^1.0.0": consume, invalid: consume }),
        TypeError,
      );
      assert.throws(
        () => hub.consume("example.service", { "^1.0.0": consume, "^2.0.0": undefined }),
        (error) => error instanceof TypeError && /requires a callback/.test(error.message),
      );
      assert.throws(
        () => hub.consume("example.service", {}),
        (error) => error instanceof TypeError && /at least one/.test(error.message),
      );
      hub.provide("example.service", "1.0.0", "later");
      hub.provide("example.service", "2.0.0", "later v2");

      assert.equal(consume.mock.callCount(), 0);
      assert.deepEqual(hub.unmatchedConsumers(), []);
    });

    it("does not deliver when no version satisfies the range", (t) => {
      const consume = t.mock.fn();
      t.mock.method(console, "warn", () => {});

      hub.provide("example.service", "1.0.0", {});
      hub.consume("example.service", "^2.0.0", consume);

      assert.equal(consume.mock.callCount(), 0);
    });

    // Silently delivering nothing is how a one-sided version bump hides: the
    // consumer looks registered and the feature simply is not there.
    it("warns when the name matches but the versions do not", (t) => {
      t.mock.method(console, "warn", () => {});

      hub.provide("example.service", "1.0.0", {});
      hub.consume("example.service", "^2.0.0", () => {});

      assert.equal(console.warn.mock.callCount(), 1);
      const message = console.warn.mock.calls[0].arguments[0];
      assert.ok(message.includes("example.service"));
      assert.ok(message.includes("1.0.0"));
      assert.ok(message.includes("^2.0.0"));
    });

    it("does not warn when a name simply has no provider", (t) => {
      t.mock.method(console, "warn", () => {});

      hub.consume("example.service", "^1.0.0", () => {});

      assert.equal(console.warn.mock.callCount(), 0);
    });
  });

  describe("disposal", () => {
    it("stops delivering to a disposed consumer", (t) => {
      const consume = t.mock.fn();

      hub.consume("terminal", "^1.0.0", consume).dispose();
      hub.provide("terminal", "1.0.0", {});

      assert.equal(consume.mock.callCount(), 0);
    });

    it("disposes the disposable a consumer returned when the provider goes away", (t) => {
      const dispose = t.mock.fn();

      const providerDisposable = hub.provide("terminal", "1.0.0", {});
      hub.consume("terminal", "^1.0.0", () => ({ dispose }));
      assert.equal(dispose.mock.callCount(), 0);

      providerDisposable.dispose();
      assert.notEqual(dispose.mock.callCount(), 0);
    });

    it("stops delivering a disposed service to later consumers", (t) => {
      const consume = t.mock.fn();

      hub.provide("terminal", "1.0.0", {}).dispose();
      hub.consume("terminal", "^1.0.0", consume);

      assert.equal(consume.mock.callCount(), 0);
    });

    it("removes a provider before cleanup and keeps it removed when cleanup throws", (t) => {
      const lateConsume = t.mock.fn();
      const healthyDispose = t.mock.fn();
      const cleanupError = new Error("cleanup failed");
      hub.consume("terminal", "^1.0.0", () => ({
        dispose() {
          assert.equal(hub.hasProvider("terminal", "^1.0.0"), false);
          hub.consume("terminal", "^1.0.0", lateConsume);
          throw cleanupError;
        },
      }));
      hub.consume("terminal", "^1.0.0", () => ({ dispose: healthyDispose }));
      const provider = hub.provide("terminal", "1.0.0", {});

      assert.throws(
        () => provider.dispose(),
        (thrown) => thrown === cleanupError,
      );

      assert.equal(healthyDispose.mock.callCount(), 1);
      assert.equal(hub.hasProvider("terminal", "^1.0.0"), false);
      assert.equal(hub.providersByKeyPath.has("terminal"), false);
      hub.consume("terminal", "^1.0.0", lateConsume);
      assert.equal(lateConsume.mock.callCount(), 0);
      provider.dispose();
      assert.equal(healthyDispose.mock.callCount(), 1);
    });

    it("unregisters a consumer even when its cleanup throws", (t) => {
      const cleanupError = new Error("cleanup failed");
      const consume = t.mock.fn(
        (
          (result) => () =>
            result
        )({
          dispose() {
            throw cleanupError;
          },
        }),
      );
      hub.provide("terminal", "1.0.0", {});
      const consumer = hub.consume("terminal", "^1.0.0", consume);

      assert.throws(
        () => consumer.dispose(),
        (thrown) => thrown === cleanupError,
      );

      assert.equal(hub.consumers.size, 0);
      assert.equal(hub.consumersByKeyPath.has("terminal"), false);
      hub.provide("terminal", "1.0.0", {});
      assert.equal(consume.mock.callCount(), 1);
    });

    // The mirror of the case above, and the one that used to be missing: a
    // package that deactivates has to unregister itself from the services it
    // took, or the provider keeps a live registration for a package that is
    // gone.
    it("disposes the disposable a consumer returned when the consumer goes away", (t) => {
      const dispose = t.mock.fn();

      hub.provide("terminal", "1.0.0", {});
      const consumerDisposable = hub.consume("terminal", "^1.0.0", () => ({ dispose }));
      assert.equal(dispose.mock.callCount(), 0);

      consumerDisposable.dispose();
      assert.equal(dispose.mock.callCount(), 1);
    });

    it("disposes a returned disposable once even when both sides go away", (t) => {
      const dispose = t.mock.fn();

      const providerDisposable = hub.provide("terminal", "1.0.0", {});
      const consumerDisposable = hub.consume("terminal", "^1.0.0", () => ({ dispose }));

      consumerDisposable.dispose();
      providerDisposable.dispose();
      assert.equal(dispose.mock.callCount(), 1);
    });

    // A package deactivating and activating again used to leave its first
    // registration behind, so the provider fired both when it went away.
    it("does not accumulate registrations across consume/dispose cycles", (t) => {
      const first = t.mock.fn();
      const second = t.mock.fn();

      const providerDisposable = hub.provide("terminal", "1.0.0", {});
      hub.consume("terminal", "^1.0.0", () => ({ dispose: first })).dispose();
      hub.consume("terminal", "^1.0.0", () => ({ dispose: second }));

      assert.equal(first.mock.callCount(), 1);

      providerDisposable.dispose();
      assert.equal(first.mock.callCount(), 1);
      assert.equal(second.mock.callCount(), 1);
    });

    it("clear() drops every provider and consumer and disposes their disposables", (t) => {
      const dispose = t.mock.fn();
      const consume = t.mock.fn();

      hub.provide("terminal", "1.0.0", {});
      hub.consume("terminal", "^1.0.0", () => ({ dispose }));
      hub.clear();
      assert.notEqual(dispose.mock.callCount(), 0);

      hub.provide("terminal", "1.0.0", {});
      hub.consume("terminal", "^1.0.0", consume);
      assert.equal(consume.mock.callCount(), 1);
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

      assert.deepEqual(disposed, ["first", "second", "third"]);
    });

    it("clear() removes every resource and finishes cleanup before reporting failures", (t) => {
      const firstError = new Error("first cleanup failed");
      const secondError = new Error("second cleanup failed");
      const healthyDispose = t.mock.fn();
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

      assert.ok(error instanceof AggregateError);
      assert.deepEqual(error.errors, [firstError, secondError]);
      assert.equal(healthyDispose.mock.callCount(), 1);
      assert.equal(hub.providers.size, 0);
      assert.equal(hub.providersByKeyPath.size, 0);
      assert.equal(hub.consumers.size, 0);
      assert.equal(hub.consumersByKeyPath.size, 0);
      const consume = t.mock.fn();
      hub.consume("terminal", "^1.0.0", consume);
      hub.provide("terminal", "1.0.0", {});
      assert.equal(consume.mock.callCount(), 1);
    });

    it("disposing a consumer cleared earlier does not remove a new consumer's index", (t) => {
      const oldConsumer = hub.consume("terminal", "^1.0.0", () => {});
      hub.clear();
      const consume = t.mock.fn();
      hub.consume("terminal", "^1.0.0", consume);

      oldConsumer.dispose();
      hub.provide("terminal", "1.0.0", {});

      assert.equal(consume.mock.callCount(), 1);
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

      assert.deepEqual(received, ["first", "nested"]);
    });

    it("cleans up a delivery returned after its provider was removed", (t) => {
      const cleanup = { dispose: t.mock.fn() };
      const provider = hub.provide("terminal", "1.0.0", {});

      const consumer = hub.consume("terminal", "^1.0.0", () => {
        provider.dispose();
        return cleanup;
      });

      assert.equal(cleanup.dispose.mock.callCount(), 1);
      assert.equal(cleanup.dispose.mock.calls[0]?.this, cleanup);
      assert.deepEqual(hub.unmatchedConsumers(), [{ keyPath: "terminal", versionRange: "^1.0.0" }]);
      consumer.dispose();
      hub.clear();
      assert.equal(cleanup.dispose.mock.callCount(), 1);
    });

    it("cleans up when reading the returned dispose method removes the provider", (t) => {
      const dispose = t.mock.fn();
      dispose.call = undefined;
      const provider = hub.provide("terminal", "1.0.0", {});
      const cleanup = {
        get dispose() {
          provider.dispose();
          return dispose;
        },
      };

      const consumer = hub.consume("terminal", "^1.0.0", () => cleanup);

      assert.equal(dispose.mock.callCount(), 1);
      assert.equal(dispose.mock.calls[0]?.this, cleanup);
      consumer.dispose();
      assert.equal(dispose.mock.callCount(), 1);
    });

    it("cleans up a delivery returned after clear and keeps new subscriptions live", (t) => {
      const lateDispose = t.mock.fn();
      const oldConsume = t.mock.fn();
      const newConsume = t.mock.fn();
      hub.provide("outline", "1.0.0", {});
      hub.consume("outline", "^1.0.0", () => ({
        dispose() {
          assert.equal(hub.hasProvider("outline", "^1.0.0"), false);
          assert.equal(hub.hasProvider("terminal", "^1.0.0"), false);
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

      assert.equal(lateDispose.mock.callCount(), 1);
      assert.equal(oldConsume.mock.callCount(), 0);
      assert.deepEqual(
        newConsume.mock.calls.map((call) => call.arguments),
        [["new"]],
      );
      provider.dispose();
      consumer.dispose();
      assert.equal(hub.hasProvider("terminal", "^1.0.0"), true);
      const lateConsume = t.mock.fn();
      hub.consume("terminal", "^1.0.0", lateConsume);
      assert.deepEqual(
        lateConsume.mock.calls.map((call) => call.arguments),
        [["new"]],
      );
      hub.provide("terminal", "1.0.0", "later");
      assert.deepEqual(
        newConsume.mock.calls.map((call) => call.arguments),
        [["new"], ["later"]],
      );
      hub.clear();
      assert.equal(lateDispose.mock.callCount(), 1);
    });

    it("reports failed late cleanup together with failed rollback cleanup", (t) => {
      const lateError = new Error("late cleanup failed");
      const rollbackError = new Error("rollback cleanup failed");
      const rollbackDispose = t.mock.fn(() => {
        throw rollbackError;
      });
      const healthyDispose = t.mock.fn();
      const lateDispose = t.mock.fn(() => {
        throw lateError;
      });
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

      assert.ok(thrownError instanceof AggregateError);
      assert.deepEqual(thrownError?.errors, [lateError, rollbackError]);
      assert.equal(thrownError?.cause, lateError);
      assert.equal(hub.hasProvider("terminal", "^1.0.0"), false);
      hub.clear();
      assert.equal(lateDispose.mock.callCount(), 1);
      assert.equal(rollbackDispose.mock.callCount(), 1);
      assert.equal(healthyDispose.mock.callCount(), 1);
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

      assert.throws(
        () => hub.provide("terminal", "1.0.0", "outer"),
        (thrown) => thrown === failure,
      );
      assert.equal(hub.hasProvider("terminal", "2.0.0"), true);
      assert.deepEqual(hub.unmatchedConsumers(), []);
    });

    it("rolls back delivery to a consumer added inside a failed provider's callback", (t) => {
      const failure = new Error("outer delivery failed");
      const received = [];
      const dispose = t.mock.fn(() => {
        assert.equal(hub.hasProvider("terminal", "^1.0.0"), false);
      });
      hub.consume("terminal", "^1.0.0", () => {
        hub.consume("terminal", "~1.0.0", (service) => {
          received.push(service);
          return { dispose };
        });
        throw failure;
      });

      assert.throws(
        () => hub.provide("terminal", "1.0.0", "outer"),
        (thrown) => thrown === failure,
      );

      assert.deepEqual(received, ["outer"]);
      assert.equal(dispose.mock.callCount(), 1);
      assert.deepEqual(hub.unmatchedConsumers(), [
        { keyPath: "terminal", versionRange: "^1.0.0" },
        { keyPath: "terminal", versionRange: "~1.0.0" },
      ]);
    });

    it("rolls back a new provider without disturbing existing consumers", (t) => {
      t.mock.method(console, "warn", () => {});
      const existingDispose = t.mock.fn();
      const failedKeepDispose = t.mock.fn();
      const failedPartialDispose = t.mock.fn();
      const replacementKeepDispose = t.mock.fn();
      const replacementPartialDispose = t.mock.fn();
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

      assert.equal(thrownError, failure);
      assert.equal(failedKeepDispose.mock.callCount(), 1);
      assert.equal(failedPartialDispose.mock.callCount(), 1);
      assert.equal(existingDispose.mock.callCount(), 0);
      assert.deepEqual(hub.unmatchedConsumers(), [
        { keyPath: "terminal", versionRange: "^2.0.0" },
        { keyPath: "terminal", versionRange: "^2.0.0" },
      ]);

      const lateConsumer = t.mock.fn();
      const lateConsumerDisposable = hub.consume("terminal", "^2.0.0", lateConsumer);
      assert.equal(lateConsumer.mock.callCount(), 0);

      const replacementProvider = hub.provide("terminal", "2.0.0", {
        id: "replacement",
      });
      assert.deepEqual(
        lateConsumer.mock.calls.map((call) => call.arguments),
        [[{ id: "replacement" }]],
      );

      replacementProvider.dispose();
      existingProvider.dispose();
      keepConsumer.dispose();
      partialConsumer.dispose();
      failingConsumer.dispose();
      lateConsumerDisposable.dispose();

      assert.equal(replacementKeepDispose.mock.callCount(), 1);
      assert.equal(replacementPartialDispose.mock.callCount(), 1);
      assert.equal(existingDispose.mock.callCount(), 1);
      assert.equal(failedKeepDispose.mock.callCount(), 1);
      assert.equal(failedPartialDispose.mock.callCount(), 1);
    });

    it("rolls back a new consumer without disturbing existing providers", (t) => {
      const firstProvider = hub.provide("outline", "1.0.0", { id: "first" });
      const secondProvider = hub.provide("outline", "1.0.0", { id: "second" });
      const partialDispose = t.mock.fn();
      const failure = new Error("consumer activation failed");
      const failingConsumer = t.mock.fn((service) => {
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

      assert.equal(thrownError, failure);
      assert.equal(failingConsumer.mock.callCount(), 2);
      assert.equal(partialDispose.mock.callCount(), 1);

      const thirdProvider = hub.provide("outline", "1.0.0", { id: "third" });
      assert.equal(failingConsumer.mock.callCount(), 2);

      const healthyConsumer = t.mock.fn();
      const healthyConsumerDisposable = hub.consume("outline", "^1.0.0", healthyConsumer);
      assert.deepEqual(
        healthyConsumer.mock.calls.map((call) => call.arguments),
        [[{ id: "first" }], [{ id: "second" }], [{ id: "third" }]],
      );

      firstProvider.dispose();
      secondProvider.dispose();
      thirdProvider.dispose();
      healthyConsumerDisposable.dispose();
      assert.equal(partialDispose.mock.callCount(), 1);
    });

    it("disposes every partial registration when rollback cleanup fails", (t) => {
      const firstDispose = t.mock.fn(() => {
        throw new Error("first cleanup failed");
      });
      const secondDispose = t.mock.fn();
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

      assert.ok(thrownError instanceof AggregateError);
      assert.equal(thrownError.errors[0], callbackFailure);
      assert.equal(thrownError.errors[1].message, "first cleanup failed");
      assert.equal(firstDispose.mock.callCount(), 1);
      assert.equal(secondDispose.mock.callCount(), 1);
    });
  });

  describe("unmatchedConsumers", () => {
    it("reports all version alternatives as a single unmet request", (t) => {
      const consume = t.mock.fn();
      t.mock.method(console, "warn", () => {});
      hub.consume("outline", { "^1.0.0": consume, "^2.0.0": consume });
      hub.provide("outline", "3.0.0", {});

      assert.equal(consume.mock.callCount(), 0);
      assert.equal(console.warn.mock.callCount(), 1);
      assert.ok(console.warn.mock.calls[0].arguments[0].includes("^1.0.0 || ^2.0.0"));
      assert.deepEqual(hub.unmatchedConsumers(), [
        { keyPath: "outline", versionRange: "^1.0.0 || ^2.0.0" },
      ]);
    });

    it("reports a consumer no provider has satisfied", () => {
      hub.consume("outline", "^1.0.0", () => {});

      assert.deepEqual(hub.unmatchedConsumers(), [{ keyPath: "outline", versionRange: "^1.0.0" }]);
    });

    it("drops a consumer once it has been satisfied, even if the provider leaves", () => {
      hub.consume("outline", "^1.0.0", () => {});
      const providerDisposable = hub.provide("outline", "1.0.0", {});
      assert.deepEqual(hub.unmatchedConsumers(), []);

      providerDisposable.dispose();
      assert.deepEqual(hub.unmatchedConsumers(), []);
    });

    it("drops a disposed consumer", () => {
      hub.consume("outline", "^1.0.0", () => {}).dispose();

      assert.deepEqual(hub.unmatchedConsumers(), []);
    });
  });
});
