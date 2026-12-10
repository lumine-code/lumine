const { ServiceSelection } = require("lumine");
const ServiceHub = require("../src/service-hub");

describe("ServiceSelection", () => {
  let hub, selection;
  beforeEach(() => {
    hub = new ServiceHub();
    selection = new ServiceSelection();
    hub.consume("spec.value", "^1.0.0", (service) => selection.add(service));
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

    expect(selection.current).toBe(latest);
    second.dispose();
    expect(selection.current).toBe(latest);
    third.dispose();
    expect(selection.current).toBe(earlier);
    first.dispose();
    expect(selection.current).toBeUndefined();
  });

  it("withdraws deliveries of the same value independently", () => {
    const earlier = {};
    const shared = {};
    const first = selection.add(earlier);
    const second = selection.add(shared);
    const third = selection.add(shared);

    second.dispose();
    second.dispose();
    expect(selection.current).toBe(shared);
    third.dispose();
    expect(selection.current).toBe(earlier);
    first.dispose();
    expect(selection.current).toBeUndefined();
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

    expect(selection.current).toBeUndefined();
    expect(next.current).toBe(service);
    expect(captured.run()).toBe("captured result");
    next.dispose();
  });
});
