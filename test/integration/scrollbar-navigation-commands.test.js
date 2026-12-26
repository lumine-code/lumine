const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const CommandRegistry = require("../../src/command-registry");
const ScrollbarManager = require("../../src/scrollbar-manager");

describe("Scrollbar navigation commands", () => {
  let testMocks;
  beforeEach((t) => {
    testMocks = t.mock;
  });
  let manager, registry, fixture, scope, target, port;

  beforeEach((t) => {
    manager = new ScrollbarManager({});
    t.mock.method(manager, "reveal", () => true);
    fixture = document.createElement("section");
    scope = document.createElement("div");
    scope.className = "scrollbar-navigation-scope";
    target = document.createElement("span");
    target.className = "scrollbar-navigation-target";
    port = document.createElement("div");
    scope.append(target, port);
    fixture.append(scope);
    globalThis.attachToDOM(fixture);
    registry = new CommandRegistry();
    registry.attach(fixture);
  });

  afterEach(() => {
    return registry.destroy();
  });

  for (const result of [undefined, false]) {
    it(`reveals a handled boundary operation returning ${result} without moving the viewport`, (t) => {
      const handler = t.mock.fn(() => result);
      const commands = manager.navigationCommands(port, { "test:move": handler });
      assert.equal(commands["test:move"].call(scope), result);
      assert.equal(handler.mock.callCount(), 1);
      assert.deepEqual(
        manager.reveal.mock.calls.map((call) => call.arguments),
        [[port]],
      );
      assert.equal(port.scrollTop, 0);
      assert.equal(port.scrollLeft, 0);
    });
  }

  it("preserves metadata attached to a function without mutating the source command map", (t) => {
    const handler = t.mock.fn();
    const metadata = { group: "navigation" };
    Object.assign(handler, {
      description: "Move the selection.",
      hiddenInCommandPalette: true,
      metadata,
    });
    const original = { "test:move": handler };
    const commands = manager.navigationCommands(port, original);
    assert.notEqual(commands, original);
    assert.equal(typeof commands["test:move"], "function");
    assert.notEqual(commands["test:move"], handler);
    assert.equal(commands["test:move"].description, handler.description);
    assert.equal(commands["test:move"].hiddenInCommandPalette, true);
    assert.equal(commands["test:move"].metadata, metadata);
    assert.equal(original["test:move"], handler);
    assert.equal(manager.reveal.mock.callCount(), 0);
  });

  it("preserves descriptor metadata and availability through ordinary command registration", (t) => {
    const handler = t.mock.fn();
    const available = t.mock.fn(() => true);
    const checked = t.mock.fn(() => false);
    const metadata = { group: "navigation" };
    const original = {
      description: "Move the selection.",
      displayName: "Move Selection",
      hiddenInCommandPalette: true,
      isAvailable: available,
      checked,
      type: "radio",
      metadata,
      didDispatch: handler,
    };
    const commands = manager.navigationCommands(port, { "test:move": original });
    const wrapped = commands["test:move"];
    assert.notEqual(wrapped, original);
    assert.equal(wrapped.isAvailable, available);
    assert.equal(wrapped.checked, checked);
    assert.equal(wrapped.metadata, metadata);
    assert.equal(original.didDispatch, handler);
    registry.add(scope, commands);
    const descriptor = registry.findCommands({ target }).find(({ name }) => name === "test:move");
    assert.equal(descriptor.description, original.description);
    assert.equal(descriptor.displayName, original.displayName);
    assert.equal(descriptor.hiddenInCommandPalette, true);
    assert.equal(descriptor.metadata, metadata);
  });

  it("resolves the current exact port after the handler with its receiver and original arguments", () => {
    const replacement = document.createElement("div");
    const unrelatedInput = document.createElement("input");
    fixture.append(unrelatedInput);
    const event = { type: "test:move", currentTarget: scope };
    const detail = { direction: 1 };
    let currentPort = port;
    const sequence = [];
    const handler = function (...args) {
      assert.equal(this, scope);
      assert.deepEqual(args, [event, detail]);
      sequence.push("handler");
      port.replaceWith(replacement);
      currentPort = replacement;
      unrelatedInput.focus();
      return detail;
    };
    const resolver = function (...args) {
      assert.equal(this, scope);
      assert.deepEqual(args, [event, detail]);
      assert.equal(document.activeElement, unrelatedInput);
      sequence.push("resolver");
      return currentPort;
    };
    const commands = manager.navigationCommands(resolver, { "test:move": handler });
    assert.equal(commands["test:move"].call(scope, event, detail), detail);
    assert.deepEqual(sequence, ["handler", "resolver"]);
    assert.deepEqual(
      manager.reveal.mock.calls.map((call) => call.arguments),
      [[replacement]],
    );
  });

  it("reveals immediately and returns the identical pending Promise without awaiting completion", (t) => {
    let complete;
    const result = new Promise((resolve) => (complete = resolve));
    const then = t.mock.method(result, "then");
    const commands = manager.navigationCommands(port, { "test:move": () => result });
    assert.equal(commands["test:move"](), result);
    assert.deepEqual(
      manager.reveal.mock.calls.map((call) => call.arguments),
      [[port]],
    );
    assert.equal(then.mock.callCount(), 0);
    complete();
  });

  it("preserves a thrown handler error without resolving a port or revealing chrome", (t) => {
    const failure = new Error("navigation failed");
    const resolver = t.mock.fn(() => port);
    const commands = manager.navigationCommands(resolver, {
      "test:move": () => {
        throw failure;
      },
    });
    assert.throws(
      () => commands["test:move"](),
      (thrown) => thrown === failure,
    );
    assert.equal(resolver.mock.callCount(), 0);
    assert.equal(manager.reveal.mock.callCount(), 0);
  });

  it("allows a late resolver to return null while preserving the handler result", (t) => {
    const result = {};
    const resolver = t.mock.fn(() => null);
    const commands = manager.navigationCommands(resolver, { "test:move": () => result });
    assert.equal(resolver.mock.callCount(), 0);
    assert.equal(commands["test:move"](), result);
    assert.equal(resolver.mock.callCount(), 1);
    assert.equal(manager.reveal.mock.callCount(), 0);
  });

  it("rejects missing or invalid handlers before any command is invoked", (t) => {
    const resolver = t.mock.fn(() => port);
    for (const listener of [null, {}, { didDispatch: "not a function" }]) {
      assert.throws(
        () => manager.navigationCommands(resolver, { "test:move": listener }),
        TypeError,
      );
    }
    assert.equal(resolver.mock.callCount(), 0);
    assert.equal(manager.reveal.mock.callCount(), 0);
  });

  it("uses the registry's matching scope, availability and disposable without false activity", async (t) => {
    const handler = t.mock.fn();
    const resolver = t.mock.fn(() => port);
    let available = false;
    const commands = manager.navigationCommands(resolver, {
      "test:move": { isAvailable: () => available, didDispatch: handler },
    });
    const registration = registry.add(".scrollbar-navigation-scope", commands);
    assert.equal(registry.dispatch(fixture, "test:move"), null);
    assert.equal(registry.dispatch(target, "test:move"), null);
    assert.equal(handler.mock.callCount(), 0);
    assert.equal(resolver.mock.callCount(), 0);
    assert.equal(manager.reveal.mock.callCount(), 0);
    available = true;
    await registry.dispatch(target, "test:move");
    assert.equal(handler.mock.calls.at(-1).this, scope);
    assert.equal(resolver.mock.calls.at(-1).this, scope);
    assert.deepEqual(
      manager.reveal.mock.calls.map((call) => call.arguments),
      [[port]],
    );
    registration.dispose();
    assert.equal(registry.dispatch(target, "test:move"), null);
    assert.equal(handler.mock.callCount(), 1);
    assert.equal(manager.reveal.mock.callCount(), 1);
  });

  it("does not reveal for typing commands outside the explicit navigation map", async (t) => {
    const typing = t.mock.fn();
    registry.add(scope, {
      ...manager.navigationCommands(port, { "test:move": () => {} }),
      "test:type": typing,
    });
    await registry.dispatch(target, "test:type");
    assert.equal(typing.mock.callCount(), 1);
    assert.equal(manager.reveal.mock.callCount(), 0);
  });

  it("does not reveal an ancestor port when an inner handler consumes the command", async (t) => {
    const handler = t.mock.fn();
    registry.add(scope, manager.navigationCommands(port, { "test:move": handler }));
    registry.add(target, "test:move", (event) => event.stopPropagation());
    await registry.dispatch(target, "test:move");
    assert.equal(handler.mock.callCount(), 0);
    assert.equal(manager.reveal.mock.callCount(), 0);
  });

  it("only reveals chrome without attaching, measuring or refreshing geometry", (t) => {
    const geometry = ["getGeometry", "observe", "refresh", "attach", "forDocument"].map((method) =>
      t.mock.method(manager, method, () => {}),
    );
    const measurements = [
      ...["clientWidth", "clientHeight", "scrollWidth", "scrollHeight"].map((property) =>
        testMocks.getter(port, property),
      ),
      t.mock.method(port, "getBoundingClientRect"),
    ];
    manager.reveal.mock.restore();
    const reveal = t.mock.fn((element) => {
      element.classList.add("is-revealed");
      return true;
    });
    manager.documents.set(document, { reveal });
    const commands = manager.navigationCommands(port, { "test:move": () => {} });
    commands["test:move"]();
    assert.equal(port.classList.contains("is-revealed"), true);
    assert.deepEqual(
      reveal.mock.calls.map((call) => call.arguments),
      [[port]],
    );
    for (const measurement of [...geometry, ...measurements])
      assert.equal(measurement.mock.callCount(), 0);
  });
});
