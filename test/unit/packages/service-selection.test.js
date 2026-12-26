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
