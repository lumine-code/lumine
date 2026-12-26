const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const { Disposable } = require("@lumine-code/event-kit");
const CommandRegistry = require("../../src/command-registry");
const MenuManager = require("../../src/menu-manager");
const { createMenuItemReader } = require("../../src/menu-helpers");

describe("Command choice state", () => {
  let registry, root, child, target, menu;

  beforeEach(() => {
    root = document.createElement("div");
    root.className = "choice-state-root";
    child = document.createElement("div");
    child.className = "choice-state-child";
    target = document.createElement("button");
    target.className = "choice-state-target";
    child.append(target);
    root.append(child);
    attachToDOM(root);
    registry = new CommandRegistry();
    registry.attach(root);
  });

  afterEach(() => {
    menu?.destroy();
    menu = null;
    registry.destroy();
  });

  function createMenu(template) {
    menu = new MenuManager({
      commandRegistry: registry,
      keymapManager: {
        onDidLoadBundledKeymaps: () => new Disposable(),
        findKeyBindings: () => [],
      },
      packageManager: {
        onDidActivateInitialPackages: () => new Disposable(),
        onDidActivatePackage: () => new Disposable(),
      },
    });
    menu.template = template;
    return menu;
  }

  it("reads dynamic state without dispatch and passes a frozen, lazily resolved context", (t) => {
    const context = { source: "original surface" };
    const detail = { mode: "project" };
    const handler = t.mock.fn();
    const available = t.mock.fn(() => false);
    registry.resolveContext = t.mock.fn(() => context);
    let checked = false;
    registry.add(".choice-state-child", "choice-state:dynamic", {
      type: "radio",
      isAvailable: available,
      checked(query) {
        assert.equal(this, child);
        assert.equal(query.target, target);
        assert.equal(query.currentTarget, child);
        assert.equal(query.detail, detail);
        assert.equal(Object.isFrozen(query), true);
        assert.ok(!(registry.resolveContext.mock.callCount() > 0));
        assert.equal(query.context, context);
        assert.equal(query.context, context);
        return checked;
      },
      didDispatch: handler,
    });

    const state = registry.getCommandState("choice-state:dynamic", { target, detail });
    assert.deepEqual(state, { type: "radio", checked: false });
    assert.equal(Object.isFrozen(state), true);
    assert.equal(registry.resolveContext.mock.callCount(), 1);
    assert.ok(!(handler.mock.callCount() > 0));
    assert.ok(!(available.mock.callCount() > 0));

    checked = true;
    registry.resolveContext.mock.resetCalls();
    assert.deepEqual(registry.getCommandState("choice-state:dynamic", { target, detail }), {
      type: "radio",
      checked: true,
    });
  });

  it("uses selector specificity and newest registration before ancestor state", () => {
    registry.add(".choice-state-root", "choice-state:precedence", {
      checked: true,
      didDispatch() {},
    });
    registry.add("button", "choice-state:precedence", {
      checked: true,
      didDispatch() {},
    });
    registry.add("button.choice-state-target", "choice-state:precedence", {
      checked: true,
      didDispatch() {},
    });
    registry.add("button.choice-state-target", "choice-state:precedence", {
      checked: false,
      isAvailable: () => false,
      didDispatch() {},
    });

    // Choice state remains visible even when its owning registration is unavailable.
    assert.deepEqual(registry.getCommandState("choice-state:precedence", { target }), {
      type: "checkbox",
      checked: false,
    });
    assert.equal(registry.canDispatch(target, "choice-state:precedence"), true);
  });

  it("lets an inline ordinary handler shadow an inherited choice", () => {
    registry.add(".choice-state-root", "choice-state:shadowed", {
      checked: true,
      didDispatch() {},
    });
    registry.add(".choice-state-target", "choice-state:shadowed", {
      checked: true,
      didDispatch() {},
    });
    registry.add(target, "choice-state:shadowed", () => {});

    assert.equal(registry.getCommandState("choice-state:shadowed", { target }), null);
    assert.equal(registry.getCommandState("choice-state:unregistered", { target }), null);
    assert.equal(registry.getCommandState("toString", { target }), null);
  });

  it("skips scope matching only while no selector registration can supply choice state", (t) => {
    const name = "choice-state:optional";
    registry.add(".choice-state-child", name, () => {});
    const matches = t.mock.method(target, "webkitMatchesSelector");

    assert.equal(registry.getCommandState(name, { target }), null);
    assert.ok(!(matches.mock.callCount() > 0));

    const choice = registry.add(".choice-state-target", name, {
      type: "radio",
      checked: true,
      didDispatch() {},
    });
    assert.deepEqual(registry.getCommandState(name, { target }), { type: "radio", checked: true });
    assert.ok(matches.mock.callCount() > 0);

    choice.dispose();
    matches.mock.resetCalls();
    assert.equal(registry.getCommandState(name, { target }), null);
    assert.ok(!(matches.mock.callCount() > 0));
  });

  it("evaluates state in shared command presentations without leaking its callback", (t) => {
    registry.add(".choice-state-child", "choice-state:mixed", {
      checked: () => "mixed",
      didDispatch() {},
    });
    registry.resolveContext = t.mock.fn();

    const single = registry.getCommandPresentation("choice-state:mixed", { target });
    const batch = registry.getCommandPresentations({ target });
    assert.equal(single.checked, "mixed");
    assert.equal(single.type, "checkbox");
    assert.equal(single.enabled, true);
    assert.equal(batch.find((entry) => entry.name === "choice-state:mixed").checked, "mixed");
    assert.ok(!(registry.resolveContext.mock.callCount() > 0));
  });

  it("drops older choice metadata when a newer ordinary registration shadows it", () => {
    registry.add(target, "choice-state:ordinary-override", {
      type: "radio",
      checked: () => true,
      didDispatch() {},
    });
    registry.add(target, "choice-state:ordinary-override", () => {});

    assert.equal(registry.getCommandState("choice-state:ordinary-override", { target }), null);
    const single = registry.getCommandPresentation("choice-state:ordinary-override", { target });
    const batch = registry
      .getCommandPresentations({ target })
      .find((entry) => entry.name === "choice-state:ordinary-override");
    assert.equal(single.checked, undefined);
    assert.equal(single.type, undefined);
    assert.equal(batch.checked, undefined);
    assert.equal(batch.type, undefined);
  });

  it("reports an invalid asynchronous state once and keeps a safe unchecked fallback", async (t) => {
    t.mock.method(console, "error", () => {});
    registry.add(".choice-state-child", "choice-state:invalid", {
      checked: () => Promise.reject(new Error("State must be synchronous")),
      didDispatch() {},
    });

    assert.deepEqual(registry.getCommandState("choice-state:invalid", { target }), {
      type: "checkbox",
      checked: false,
    });
    assert.deepEqual(registry.getCommandState("choice-state:invalid", { target }), {
      type: "checkbox",
      checked: false,
    });
    await Promise.resolve();
    assert.equal(console.error.mock.callCount(), 1);
  });

  it("does not invalidate command surfaces after an ordinary cursor command", async (t) => {
    registry.add(target, "choice-state:move-cursor", () => {});
    const changes = t.mock.fn();
    registry.onDidChange(changes);

    await registry.dispatch(target, "choice-state:move-cursor");
    await Promise.resolve();
    assert.ok(!(changes.mock.callCount() > 0));
  });

  it("waits for every matching handler before invalidating partially failed choice work", async (t) => {
    let resolveSlow, rejectFast;
    const slow = new Promise((resolve) => {
      resolveSlow = resolve;
    });
    const fast = new Promise((resolve, reject) => {
      rejectFast = reject;
    });
    registry.add(target, "choice-state:multiple-handlers", {
      checked: false,
      didDispatch: () => slow,
    });
    registry.add(target, "choice-state:multiple-handlers", () => fast);
    const changes = t.mock.fn();
    registry.onDidChange(changes);

    const operation = registry.dispatch(target, "choice-state:multiple-handlers");
    const caught = operation.catch((error) => error);
    const failure = new Error("One handler failed");
    rejectFast(failure);
    assert.equal(await caught, failure);
    assert.ok(!(changes.mock.callCount() > 0));

    resolveSlow();
    await Promise.allSettled([fast, slow]);
    await Promise.resolve();
    assert.equal(changes.mock.callCount(), 1);
    assert.equal(changes.mock.calls.at(-1).arguments[0].target, target);
  });

  it("refreshes partially changed choice state while preserving a synchronous handler error", async (t) => {
    let checked = false;
    const failure = new Error("Choice changed before failure");
    registry.add(target, "choice-state:sync-failure", {
      checked: () => checked,
      didDispatch() {
        checked = true;
        throw failure;
      },
    });
    const changes = t.mock.fn();
    registry.onDidChange(changes);
    const event = new CustomEvent("choice-state:sync-failure", { bubbles: true });
    Object.defineProperty(event, "target", { value: target });

    assert.throws(
      () => registry.handleCommandEvent(event),
      (thrown) => require("node:util").isDeepStrictEqual(thrown, failure),
    );
    assert.ok(!(changes.mock.callCount() > 0));
    await Promise.resolve();
    assert.equal(changes.mock.callCount(), 1);
    assert.equal(changes.mock.calls.at(-1).arguments[0].target, target);
    assert.equal(registry.getCommandState("choice-state:sync-failure", { target }).checked, true);
  });

  it("derives menu state from the command and lets an explicit row state override it", () => {
    registry.add(".choice-state-child", "choice-state:menu", {
      type: "radio",
      checked: true,
      didDispatch() {},
    });

    const readItem = createMenuItemReader(registry);
    assert.deepEqual(readItem({ command: "choice-state:menu" }, target).state, {
      type: "radio",
      checked: true,
    });
    assert.deepEqual(readItem({ command: "choice-state:menu", checked: false }, target).state, {
      type: "checkbox",
      checked: false,
    });
    assert.deepEqual(readItem({ type: "radio" }, target).state, {
      type: "radio",
      checked: false,
    });
    assert.equal(readItem({ type: "separator" }, target).state, null);
    assert.equal(readItem({ submenu: [], checked: true }, target).state, null);
  });

  it("validates row callback state and gives it the original target and detail", (t) => {
    const detail = { selected: 3 };
    const checked = t.mock.fn((query) => {
      assert.equal(query.target, target);
      assert.equal(query.detail, detail);
      assert.equal(Object.isFrozen(query), true);
      return "mixed";
    });
    const readItem = createMenuItemReader(registry);
    assert.deepEqual(readItem({ checked, commandDetail: detail }, target).state, {
      type: "checkbox",
      checked: "mixed",
    });
    t.mock.method(console, "error", () => {});
    assert.deepEqual(readItem({ type: "radio", checked: "mixed" }, target).state, {
      type: "radio",
      checked: false,
    });
    const invalidState = () => 1;
    assert.deepEqual(readItem({ checked: invalidState }, target).state, {
      type: "checkbox",
      checked: false,
    });
    assert.deepEqual(readItem({ checked: invalidState }, target).state, {
      type: "checkbox",
      checked: false,
    });
    assert.equal(console.error.mock.callCount(), 2);
  });

  it("keeps a failing row callback isolated from other menu choices", (t) => {
    t.mock.method(console, "error", () => {});
    const invalidState = () => {
      throw new Error("No choice state available");
    };
    const rows = [
      { checked: invalidState },
      { type: "radio", checked: true },
      { type: "checkbox", checked: false },
    ];
    const readItem = createMenuItemReader(registry);
    assert.deepEqual(
      rows.map((row) => readItem(row, target).state),
      [
        { type: "checkbox", checked: false },
        { type: "radio", checked: true },
        { type: "checkbox", checked: false },
      ],
    );
    assert.equal(console.error.mock.callCount(), 1);
  });

  it("shares native selector matches while honoring each alias's detail and overrides", (t) => {
    const matches = t.mock.method(target, "webkitMatchesSelector");
    const available = t.mock.fn(({ detail }) => detail !== 2);
    const checked = t.mock.fn(({ detail }) => detail === 2);
    const command = "choice-state:variant";
    registry.add(".choice-state-target", command, {
      isAvailable: available,
      checked,
      didDispatch() {},
    });
    createMenu([
      {
        label: "Variants",
        submenu: [
          { label: "First", command, commandDetail: 1 },
          { label: "Second", command, commandDetail: 2 },
          { label: "Own State", command, commandDetail: 3, checked: true },
          { label: "Outside Scope", command, commandDetail: 4, scope: ".other" },
        ],
      },
    ]);

    const rows = menu.prepareNativeTemplate(target)[0].submenu;
    assert.deepEqual(
      rows.map(({ enabled, checked }) => [enabled, checked]),
      [
        [true, false],
        [false, true],
        [true, true],
        [false, false],
      ],
    );
    assert.deepEqual(
      matches.mock.calls.map((call) => call.arguments),
      [[".choice-state-target"]],
    );
    assert.deepEqual(
      available.mock.calls.map((call) => call.arguments).map(([query]) => query.detail),
      [1, 2, 3],
    );
    assert.deepEqual(
      checked.mock.calls.map((call) => call.arguments).map(([query]) => query.detail),
      [1, 2, 4],
    );

    target.classList.remove("choice-state-target");
    assert.equal(menu.prepareNativeTemplate(target)[0].submenu[0].enabled, false);
  });

  it("prepares a serializable native snapshot and reevaluates without mutating menu definitions", () => {
    let current = true;
    registry.add(".choice-state-child", "choice-state:native", {
      type: "radio",
      checked: () => current,
      didDispatch() {},
    });
    const rowState = ({ target: commandTarget }) => commandTarget === target;
    createMenu([
      {
        label: "Choices",
        checked: () => true,
        submenu: [
          { label: "Command State", command: "choice-state:native" },
          {
            label: "Row State",
            type: "checkbox",
            checked: rowState,
            keyBindingTarget: () => target,
          },
          { label: "Mixed", type: "checkbox", checked: "mixed" },
          { type: "separator", checked: () => true },
          { label: "Plain Action" },
        ],
      },
    ]);

    const snapshot = menu.prepareNativeTemplate(target);
    assert.deepEqual(
      snapshot[0].submenu.map((item) => item.checked),
      [true, true, false, undefined, undefined],
    );
    assert.deepEqual(
      snapshot[0].submenu.map((item) => item.type),
      ["radio", "checkbox", "checkbox", "separator", undefined],
    );
    assert.equal(snapshot[0].checked, undefined);
    assert.equal(snapshot[0].submenu[2].label, "Mixed (Mixed)");
    assert.equal(snapshot[0].submenu[1].keyBindingTarget, undefined);
    assert.doesNotThrow(() => structuredClone(snapshot));
    assert.equal(menu.template[0].submenu[0].checked, undefined);
    assert.equal(menu.template[0].submenu[1].checked, rowState);
    assert.equal(menu.template[0].submenu[2].checked, "mixed");

    current = false;
    assert.equal(menu.prepareNativeTemplate(target)[0].submenu[0].checked, false);
    assert.equal(snapshot[0].submenu[0].checked, true);
  });
});
