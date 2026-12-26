const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const mockResults = require("../../../spec/helpers/mock-results");
const CommandRegistry = require("../../../src/commands/command-registry");
const KeymapManager = require("../../../src/commands/keymaps/keymap-manager");

describe("Command availability predicates", () => {
  let registry, root, child, target, keymaps;

  beforeEach(() => {
    root = document.createElement("div");
    root.className = "availability-root";
    child = document.createElement("div");
    child.className = "availability-child";
    target = document.createElement("button");
    child.append(target);
    root.append(child);
    attachToDOM(root);
    registry = new CommandRegistry();
    registry.attach(root);
  });

  afterEach(() => {
    keymaps?.destroy();
    keymaps = null;
    registry.destroy();
  });

  it("requires an optional predicate to be a function", () => {
    assert.throws(
      () =>
        registry.add(child, "availability:invalid-registration", {
          isAvailable: true,
          didDispatch() {},
        }),
      TypeError,
    );
  });

  it("does not evaluate unrelated commands or predicates outside their scope", (t) => {
    const unrelated = t.mock.fn(() => false);
    const outside = t.mock.fn(() => false);
    registry.add(".availability-root", "availability:other", {
      isAvailable: unrelated,
      didDispatch() {},
    });
    registry.add("lumine-text-editor", "availability:requested", {
      isAvailable: outside,
      didDispatch() {},
    });
    registry.add(".availability-child", "availability:requested", () => {});
    registry.resolveContext = t.mock.fn();

    assert.equal(registry.canDispatch(target, "availability:requested"), true);
    assert.equal(unrelated.mock.callCount(), 0);
    assert.equal(outside.mock.callCount(), 0);
    assert.equal(registry.resolveContext.mock.callCount(), 0);
  });

  it("uses the matching node as this and shares one lazy context between predicate matches", (t) => {
    const detail = { selection: "repository" };
    const context = { window: "invoking window" };
    const calls = [];
    registry.resolveContext = t.mock.fn(mockResults.returns(context));
    for (const [selector, element, enabled] of [
      [".availability-child", child, false],
      [".availability-root", root, true],
    ]) {
      registry.add(selector, "availability:query", {
        isAvailable(query) {
          assert.equal(this, element);
          assert.equal(query.currentTarget, element);
          assert.equal(query.target, target);
          assert.equal(query.detail, detail);
          assert.equal(query.context, context);
          assert.equal(Object.isFrozen(query), true);
          assert.equal(query.preventDefault, undefined);
          calls.push(element);
          return enabled;
        },
        didDispatch() {},
      });
    }

    assert.equal(registry.canDispatch(target, "availability:query", detail), true);
    assert.deepEqual(calls, [child, root]);
    assert.equal(registry.resolveContext.mock.callCount(), 1);
  });

  it("normalizes absent detail to null and rechecks supplied detail during dispatch", async (t) => {
    const handler = t.mock.fn();
    const detail = { permitted: true };
    const values = [];
    registry.add(".availability-child", "availability:details", {
      isAvailable(query) {
        values.push(query.detail);
        return query.detail?.permitted === true;
      },
      didDispatch: handler,
    });
    assert.equal(registry.canDispatch(target, "availability:details"), false);
    assert.equal(registry.canDispatch(target, "availability:details", detail), true);
    await registry.dispatch(target, "availability:details", detail);
    assert.deepEqual(values, [null, detail, detail]);
    assert.equal(handler.mock.callCount(), 1);
    assert.equal(handler.mock.calls.at(-1).arguments[0].detail, detail);
  });

  it("keeps disabled scoped commands discoverable without exposing runtime predicates", (t) => {
    const predicate = t.mock.fn(() => false);
    registry.add(".availability-child", "availability:discover", {
      isAvailable: predicate,
      description: "A discoverable command.",
      didDispatch() {},
    });
    const discovered = registry.findCommands({ target });
    assert.ok(discovered.map((command) => command.name).includes("availability:discover"));
    assert.equal(predicate.mock.callCount(), 0);
    assert.equal(
      discovered.find((command) => command.name === "availability:discover").isAvailable,
      undefined,
    );
    const presentation = registry.getCommandPresentation("availability:discover", { target });
    assert.equal(presentation.enabled, false);
    assert.equal(presentation.isAvailable, undefined);
    assert.equal(
      registry
        .getCommandPresentations({ target })
        .find((command) => command.name === "availability:discover").enabled,
      false,
    );
  });

  it("uses OR availability while dispatching each enabled listener exactly once in normal order", async (t) => {
    const calls = [];
    const disabled = t.mock.fn();
    const enabled = t.mock.fn(() => true);
    registry.add(".availability-child", "availability:many", {
      isAvailable: () => false,
      didDispatch: disabled,
    });
    registry.add(".availability-child", "availability:many", {
      isAvailable: enabled,
      didDispatch: () => calls.push("child"),
    });
    registry.add(".availability-root", "availability:many", () => calls.push("root"));

    await registry.dispatch(target, "availability:many");
    assert.equal(enabled.mock.callCount(), 1);
    assert.equal(disabled.mock.callCount(), 0);
    assert.deepEqual(calls, ["child", "root"]);
  });

  it("returns null without invoking handlers when every matching predicate declines", (t) => {
    const handler = t.mock.fn();
    registry.add(child, "availability:disabled", {
      isAvailable: () => false,
      didDispatch: handler,
    });
    assert.equal(registry.canDispatch(target, "availability:disabled"), false);
    assert.equal(registry.dispatch(target, "availability:disabled"), null);
    assert.equal(handler.mock.callCount(), 0);
  });

  it("fails closed and reports each invalid predicate only once", (t) => {
    const error = t.mock.method(console, "error", () => {});
    const handler = t.mock.fn();
    for (const [index, result] of [
      null,
      undefined,
      1,
      "yes",
      {},
      Promise.resolve(true),
    ].entries()) {
      const name = `availability:invalid-${index}`;
      registry.add(child, name, { isAvailable: () => result, didDispatch: handler });
      assert.equal(registry.canDispatch(target, name), false);
      assert.equal(registry.canDispatch(target, name), false);
      assert.equal(registry.dispatch(target, name), null);
    }
    registry.add(child, "availability:throws", {
      isAvailable() {
        throw new Error("Predicate failed");
      },
      didDispatch: handler,
    });
    assert.equal(registry.canDispatch(target, "availability:throws"), false);
    assert.equal(registry.dispatch(target, "availability:throws"), null);
    assert.equal(error.mock.callCount(), 7);
    assert.equal(handler.mock.callCount(), 0);
  });

  it("lets a disabled binding fall through to another matching binding without a duplicate call", (t) => {
    const predicate = t.mock.fn(() => false);
    const disabled = t.mock.fn();
    const fallback = t.mock.fn();
    registry.add(child, "availability:keyboard-disabled", {
      isAvailable: predicate,
      didDispatch: disabled,
    });
    registry.add(root, "availability:keyboard-fallback", fallback);
    keymaps = new KeymapManager();
    keymaps.add("availability-spec", {
      ".availability-child": { "ctrl-alt-y": "availability:keyboard-disabled" },
      ".availability-root": { "ctrl-alt-y": "availability:keyboard-fallback" },
    });
    const event = new KeyboardEvent("keydown", { cancelable: true });

    assert.equal(keymaps.dispatchKeystroke("ctrl-alt-y", target, event), true);
    assert.equal(predicate.mock.callCount(), 1);
    assert.equal(disabled.mock.callCount(), 0);
    assert.equal(fallback.mock.callCount(), 1);
    assert.equal(event.defaultPrevented, true);
  });

  it("does not consume a disabled keystroke when no fallback handles it", () => {
    registry.add(child, "availability:keyboard-alone", {
      isAvailable: () => false,
      didDispatch() {},
    });
    keymaps = new KeymapManager();
    keymaps.add("availability-alone-spec", {
      ".availability-child": { "ctrl-alt-y": "availability:keyboard-alone" },
    });
    const event = new KeyboardEvent("keydown", { cancelable: true });

    assert.equal(keymaps.dispatchKeystroke("ctrl-alt-y", target, event), false);
    assert.equal(event.defaultPrevented, false);
  });
});
