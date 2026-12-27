const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const { CompositeDisposable, Disposable, ServiceSelection } = require("../../../exports/lumine");
const ServiceHub = require("../../../src/packages/service-hub");

describe("ServiceSelection", () => {
  let hub, selection;
  beforeEach(() => {
    hub = new ServiceHub();
    selection = new ServiceSelection();
    hub.consume("spec.value", "^1.0.0", (service, delivery) => selection.add(service, delivery));
  });

  afterEach(() => {
    selection.dispose();
    hub.clear();
  });

  it("restores the latest surviving provider in registration order", () => {
    const earlier = {};
    const middle = {};
    const latest = {};
    const first = hub.provide("spec.value", "1.0.0", earlier);
    const second = hub.provide("spec.value", "1.0.0", middle);
    const third = hub.provide("spec.value", "1.0.0", latest);

    assert.equal(selection.current, latest);
    second.dispose();
    assert.equal(selection.current, latest);
    third.dispose();
    assert.equal(selection.current, earlier);
    first.dispose();
    assert.equal(selection.current, undefined);
  });

  it("withdraws deliveries of the same value independently", () => {
    const earlier = {};
    const shared = {};
    const first = selection.add(earlier);
    const second = selection.add(shared);
    const third = selection.add(shared);

    second.dispose();
    second.dispose();
    assert.equal(selection.current, shared);
    third.dispose();
    assert.equal(selection.current, earlier);
    first.dispose();
    assert.equal(selection.current, undefined);
  });

  it("announces changes of the selected value, not duplicate or inactive registrations", () => {
    const seen = [];
    const current = new ServiceSelection({ onDidChange: (value) => seen.push(value) });
    const first = current.add("first");
    const middle = current.add("middle");
    const latest = current.add("first");
    const duplicate = current.add("first");
    latest.dispose();
    middle.dispose();
    duplicate.dispose();
    first.dispose();
    assert.deepEqual(seen, ["first", "middle", "first", undefined]);
  });

  it("rolls back a failed selection without retaining the rejected provider", () => {
    const failure = new Error("Cannot refresh commands");
    const current = new ServiceSelection({
      onDidChange(value) {
        assert.equal(current.current, value);
        if (value === "rejected") throw failure;
      },
    });
    const earlier = current.add("earlier");
    assert.throws(
      () => current.add("rejected"),
      (error) => error === failure,
    );
    assert.equal(current.current, "earlier");
    earlier.dispose();
    assert.equal(current.current, undefined);
  });

  it("keeps a nested replacement when the outer notification fails", () => {
    let nested;
    const current = new ServiceSelection({
      onDidChange(value) {
        if (value !== "outer") return;
        nested = current.add("nested");
        throw new Error("outer failed");
      },
    });
    current.add("original");
    assert.throws(() => current.add("outer"), /outer failed/);
    assert.equal(current.current, "nested");
    nested.dispose();
    assert.equal(current.current, "original");
  });

  it("announces the surviving selection when a delivery is already inactive at cleanup", () => {
    const seen = [];
    const current = new ServiceSelection({ onDidChange: (value) => seen.push(value) });
    const consumer = hub.consume("spec.changes", "^1", (service, delivery) =>
      current.add(service, delivery),
    );
    hub.provide("spec.changes", "1.0.0", "previous");
    const latest = hub.provide("spec.changes", "1.0.0", "current");
    latest.dispose();
    assert.deepEqual(seen, ["previous", "current", "previous"]);
    current.dispose();
    consumer.dispose();
    current.add("late").dispose();
    assert.equal(current.current, undefined);
    assert.equal(seen.length, 3);
  });

  it("finishes withdrawal even if the notification throws", () => {
    const current = new ServiceSelection({
      onDidChange(value) {
        if (value === undefined) throw new Error("withdrawal failed");
      },
    });
    const edge = current.add("live");
    assert.throws(() => edge.dispose(), /withdrawal failed/);
    assert.equal(current.current, undefined);
    assert.doesNotThrow(() => edge.dispose());
  });

  it("falls back inside cleanup of an earlier publication from the retiring activation", () => {
    const older = {};
    const current = {};
    const captured = [];
    const olderProvider = hub.provide("spec.value", "1.0.0", older);
    hub.consume(
      "spec.earlier",
      "^1.0.0",
      () => new Disposable(() => captured.push(selection.current)),
    );
    const publications = { registrations: new CompositeDisposable() };
    hub.provideForActivation("spec.earlier", { "1.0.0": {} }, publications);
    hub.provideForActivation("spec.value", { "1.0.0": current }, publications);

    assert.equal(selection.current, current);
    publications.registrations.dispose();
    assert.deepEqual(captured, [older]);
    assert.equal(selection.current, older);
    olderProvider.dispose();
    assert.equal(selection.current, undefined);
  });

  it("retires an owner without affecting a new activation or handed-off work", () => {
    const service = { run: () => "captured result" };
    const registration = selection.add(service);
    const captured = selection.current;
    selection.dispose();
    const late = selection.add({});

    const next = new ServiceSelection();
    next.add(service);
    registration.dispose();
    late.dispose();
    selection.dispose();

    assert.equal(selection.current, undefined);
    assert.equal(next.current, service);
    assert.equal(captured.run(), "captured result");
    next.dispose();
  });
});
