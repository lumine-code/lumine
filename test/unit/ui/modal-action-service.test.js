const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const { isDeepStrictEqual } = require("node:util");
const { Disposable, Emitter } = require("@lumine-code/event-kit");
const ModalActionService = require("../../../src/ui/dialogs/modal-action-service");

describe("ModalActionService", () => {
  let service, picker, pickerHost, commandRegistry, keymapManager, workspace, createSelectListHost;

  class FakePicker {
    constructor(options) {
      this.options = options;
      this.element = {};
      this.updates = [];
      this.statuses = [];
    }

    update(options) {
      this.updates.push(options);
      if ("status" in options) this.status = options.status;
      return Promise.resolve();
    }

    reset() {}

    getElement() {
      return this.element;
    }

    isDestroyed() {
      return Boolean(this.destroyed);
    }

    setStatus(status) {
      this.status = status;
      this.statuses.push(status);
      return Promise.resolve();
    }

    getStatus() {
      return this.status;
    }

    destroy() {
      this.destroyed = true;
      return Promise.resolve();
    }
  }

  class FakePickerHost {
    constructor(options) {
      this.model = new FakePicker(options);
      this.emitter = new Emitter();
      this.visible = false;
      this.suspendedByFlow = false;
    }

    getModel() {
      return this.model;
    }

    show(options) {
      this.visible = true;
      this.showOptions = options;
    }

    hide() {
      if (!this.visible) return false;
      this.visible = false;
      this.emitter.emit("did-change-visible", { visible: false });
      return true;
    }

    isVisible() {
      return this.visible;
    }

    onDidCancel(callback) {
      return this.emitter.on("did-cancel", callback);
    }

    onDidChangeVisible(callback) {
      return this.emitter.on("did-change-visible", callback);
    }

    onDidDestroy(callback) {
      return this.emitter.on("did-destroy", callback);
    }

    destroy() {
      if (this.destroyed) return Promise.resolve();
      this.destroyed = true;
      this.visible = false;
      this.emitter.emit("did-destroy");
      this.emitter.dispose();
      return this.model.destroy();
    }
  }

  beforeEach((t) => {
    createSelectListHost = t.mock.fn((options, hostOptions) => {
      pickerHost = new FakePickerHost(options);
      pickerHost.hostOptions = hostOptions;
      picker = pickerHost.getModel();
      return pickerHost;
    });
    commandRegistry = {
      add: t.mock.fn((element, listeners) => {
        commandRegistry.element = element;
        commandRegistry.listeners = listeners;
        return new Disposable(() => {
          if (commandRegistry.listeners === listeners) commandRegistry.listeners = null;
        });
      }),
    };
    keymapManager = {
      add: t.mock.fn((source, bindings) => {
        keymapManager.source = source;
        keymapManager.bindings = bindings;
        return new Disposable(() => {
          if (keymapManager.bindings === bindings) keymapManager.bindings = null;
        });
      }),
    };
    workspace = { popModal: t.mock.fn(() => true) };
    service = new ModalActionService({
      createSelectListHost,
      commandRegistry,
      keymapManager,
      workspace,
    });
  });

  afterEach(async () => {
    await service.destroy();
  });

  function action(command, options = {}) {
    return {
      command,
      name: command,
      context: "item",
      disposition: "stay",
      enabled: true,
      keystrokes: [],
      commandKeystrokes: [],
      ...options,
    };
  }

  it("reuses one neutral picker and derives separators from groups", async (t) => {
    const owner = { runAction: t.mock.fn() };
    const actions = [
      action("spec:open", { group: "Open" }),
      action("spec:split", { group: "Open" }),
      action("spec:copy", { group: "Copy" }),
    ];

    await service.show({ owner, actions, context: { itemId: "one" } });
    await service.show({ owner, actions: actions.slice(0, 1), context: { itemId: "two" } });

    assert.equal(createSelectListHost.mock.callCount(), 1);
    assert.equal(picker.options.className, undefined);
    assert.deepEqual(pickerHost.hostOptions, { className: "select-list-actions" });
    assert.deepEqual(
      picker.updates[0].sections.map(({ label }) => label),
      ["Open", "Copy"],
    );
    assert.deepEqual(
      picker.updates[0].sections.map(({ items }) => items.map(({ command }) => command)),
      [["spec:open", "spec:split"], ["spec:copy"]],
    );
    assert.deepEqual(pickerHost.showOptions, { crumb: "Actions" });
  });

  it("refuses to make the shared picker its own owner", async () => {
    const owner = { runAction() {} };
    const actions = [action("spec:open")];
    await service.show({ owner, actions, context: {} });
    assert.equal(await service.show({ owner: pickerHost, actions, context: {} }), false);
    assert.equal(service.owner, owner);
    assert.equal(picker.updates.length, 1);
    assert.equal(service.release(owner), true);
    assert.equal(pickerHost.isVisible(), false);
  });

  it("uses the model for data and the host for modal lifecycle", async () => {
    await service.show({
      owner: { runAction() {} },
      actions: [action("spec:open")],
      context: {},
    });

    assert.equal(commandRegistry.element, picker.getElement());
    assert.equal(pickerHost.isVisible(), true);
    assert.equal(picker.isVisible, undefined);
    assert.equal(picker.show, undefined);
  });

  it("recreates the shared picker after its host is destroyed externally", async () => {
    const owner = { runAction() {} };
    const actions = [action("spec:open")];
    await service.show({ owner, actions, context: {} });
    const firstHost = pickerHost;

    await firstHost.destroy();
    await service.show({ owner, actions, context: {} });

    assert.equal(createSelectListHost.mock.callCount(), 2);
    assert.notEqual(pickerHost, firstHost);
    assert.equal(pickerHost.isVisible(), true);
  });

  it("returns to the owner and runs an enabled action with its captured context", async (t) => {
    const result = Promise.resolve({ status: "success" });
    const owner = {
      runAction: t.mock.fn(() => result),
      getPanel: () => ({ show: t.mock.fn() }),
    };
    const context = { itemId: "one", query: "kept" };
    await service.show({ owner, actions: [action("spec:open")], context });

    const returned = service.confirmAction(picker.updates[0].sections[0].items[0]);

    assert.notEqual(workspace.popModal.mock.callCount(), 0);
    assert.notEqual(owner.runAction.mock.callCount(), 0);
    const [command, options] = owner.runAction.mock.calls.at(-1).arguments;
    assert.equal(command, "spec:open");
    assert.equal(options.source, "actions");
    assert.deepEqual(options.context, context);
    await Promise.resolve(returned).then((result) =>
      assert.deepEqual(result, { status: "success" }),
    );
    assert.equal(commandRegistry.listeners, null);
  });

  it("falls back to the owner host when the modal trail cannot be popped", async (t) => {
    workspace.popModal.mock.mockImplementation(() => false);
    const panel = { show: t.mock.fn() };
    const owner = {
      runAction: t.mock.fn(async () => ({ status: "success" })),
      getPanel: () => panel,
    };
    await service.show({ owner, actions: [action("spec:open")], context: {} });

    await service.confirmAction(picker.updates[0].sections[0].items[0]);

    assert.equal(pickerHost.isVisible(), false);
    assert.notEqual(panel.show.mock.callCount(), 0);
  });

  it("keeps a disabled action open and reports its reason", async (t) => {
    const owner = { runAction: t.mock.fn() };
    const disabled = action("spec:remove", {
      enabled: false,
      disabledReason: "The item disappeared.",
    });
    await service.show({ owner, actions: [disabled], context: { itemId: "gone" } });

    assert.equal(await service.confirmAction(disabled), false);
    assert.deepEqual(picker.statuses, [{ type: "warning", message: "The item disappeared." }]);
    assert.equal(owner.runAction.mock.callCount(), 0);
    assert.equal(workspace.popModal.mock.callCount(), 0);
  });

  it("revalidates both directions of enabled state before leaving the picker", async (t) => {
    const owner = {
      getActionAvailability: t.mock.fn(async () => ({ status: "available" })),
      runAction: t.mock.fn(async () => ({ status: "success" })),
      getPanel: () => ({ show() {} }),
    };
    const formerlyDisabled = action("spec:open", {
      enabled: false,
      disabledReason: "Old reason",
    });
    await service.show({ owner, actions: [formerlyDisabled], context: {} });

    await service.confirmAction(formerlyDisabled);

    assert.equal(owner.runAction.mock.calls.at(-1).arguments[0], "spec:open");
    assert.equal(owner.runAction.mock.calls.at(-1).arguments[1].source, "actions");
    assert.notEqual(workspace.popModal.mock.callCount(), 0);

    workspace.popModal.mock.resetCalls();
    owner.runAction.mock.resetCalls();
    owner.getActionAvailability.mock.mockImplementation(async () => ({
      status: "disabled",
      reason: "Current reason",
    }));
    const formerlyEnabled = action("spec:open");
    await service.show({ owner, actions: [formerlyEnabled], context: {} });

    assert.equal(await service.confirmAction(formerlyEnabled), false);
    assert.deepEqual(picker.statuses.at(-1), { type: "warning", message: "Current reason" });
    assert.equal(owner.runAction.mock.callCount(), 0);
    assert.equal(workspace.popModal.mock.callCount(), 0);
  });

  it("forwards action commands only while the picker is open", async (t) => {
    const owner = {
      runAction: t.mock.fn(async () => ({ status: "success" })),
      getPanel: () => ({ show() {} }),
    };
    const open = action("spec:open");
    await service.show({ owner, actions: [open], context: { itemId: "one" } });
    const listener = commandRegistry.listeners[open.command];
    const event = { stopPropagation: t.mock.fn() };

    assert.equal(listener.isAvailable(), true);
    await listener.didDispatch(event);
    assert.notEqual(event.stopPropagation.mock.callCount(), 0);
    assert.equal(owner.runAction.mock.callCount(), 1);
    assert.equal(commandRegistry.listeners, null);
  });

  it("bridges owner command keystrokes into the neutral picker", async (t) => {
    const owner = { runAction: t.mock.fn() };
    await service.show({
      owner,
      actions: [
        action("spec:open", {
          keystrokes: ["enter", "ctrl-o"],
          commandKeystrokes: ["ctrl-o"],
        }),
      ],
      context: {},
    });

    assert.deepEqual(keymapManager.bindings, {
      ".select-list-actions lumine-text-editor[mini]": { "ctrl-o": "spec:open" },
    });
  });

  it("cleans up a flow return and cancels the owner on picker cancellation", async (t) => {
    const owner = {
      cancel: t.mock.fn(),
      isDestroyed: () => false,
      runAction() {},
      setActionsExpanded: t.mock.fn(),
    };
    await service.show({ owner, actions: [action("spec:open")], context: {} });

    pickerHost.suspendedByFlow = true;
    pickerHost.emitter.emit("did-change-visible", { visible: false });
    assert.equal(commandRegistry.listeners, null);
    assert.ok(
      owner.setActionsExpanded.mock.calls.some((call) =>
        isDeepStrictEqual(call.arguments, [false]),
      ),
    );
    assert.deepEqual(picker.updates.at(-1).sections, []);

    pickerHost.suspendedByFlow = false;
    await service.show({ owner, actions: [action("spec:open")], context: {} });
    pickerHost.emitter.emit("did-cancel");
    assert.ok(
      owner.cancel.mock.calls.some((call) => isDeepStrictEqual(call.arguments, ["action-picker"])),
    );
  });

  describe("refreshing the open menu", () => {
    const command = "spec:open";
    let owner, current, generation;

    beforeEach(async () => {
      current = action(command, { description: "Open the original item." });
      owner = { getAvailableActions: () => [{ ...current }] };
      await service.show({ owner, actions: [current], context: { itemId: "first" } });
      generation = service.showGeneration;
      current = action(command, { description: "Open the updated item." });
    });

    const refresh = () => service.refreshActionStates(owner, generation);

    it("updates shortcut ownership as actions disappear and return", async () => {
      const selector = ".select-list-actions lumine-text-editor[mini]";
      current = action(command, { commandKeystrokes: ["ctrl-o"] });
      await refresh();
      assert.deepEqual(keymapManager.bindings[selector], { "ctrl-o": command });
      owner.getAvailableActions = () => [];
      await refresh();
      assert.equal(keymapManager.bindings, null);
      assert.equal(commandRegistry.listeners[command], undefined);
      owner.getAvailableActions = () => [current];
      await refresh();
      assert.deepEqual(keymapManager.bindings[selector], { "ctrl-o": command });
      current = action(command, { commandKeystrokes: ["alt-o"] });
      await refresh();
      assert.deepEqual(keymapManager.bindings[selector], { "alt-o": command });
    });

    it("retries a failed update on the next invalidation and stops after success", async (t) => {
      const render = Promise.withResolvers();
      const update = t.mock.method(picker, "update");
      update.mock.mockImplementationOnce(() => render.promise);
      const pending = refresh();
      // Registering the changed commands can invalidate the same menu again
      // before rendering finishes. That notification must not mask the failure.
      const duplicate = refresh();
      render.reject(new Error("Update failed"));
      await Promise.all([pending, duplicate]);
      assert.equal(update.mock.callCount(), 1);
      assert.deepEqual(picker.statuses, [{ type: "error", message: "Update failed" }]);

      await refresh();
      assert.equal(update.mock.callCount(), 2);
      assert.deepEqual(picker.updates.at(-1).sections[0].items, [current]);
      assert.equal(picker.getStatus(), null);
      assert.equal(commandRegistry.listeners[command].description, current.description);
      await refresh();
      assert.equal(update.mock.callCount(), 2);
    });

    it("keeps a newer refresh when an earlier update in the same menu fails late", async (t) => {
      const earlier = Promise.withResolvers();
      const update = t.mock.method(picker, "update");
      update.mock.mockImplementationOnce(() => earlier.promise);
      const pending = refresh();
      assert.equal(update.mock.callCount(), 1);
      current = action(command, { enabled: false, description: "Open the latest item." });
      await refresh();

      earlier.reject(new Error("Late failure"));
      await pending;
      assert.deepEqual(picker.statuses, []);
      assert.deepEqual(picker.updates.at(-1).sections[0].items, [current]);
      assert.equal(commandRegistry.listeners[command].description, current.description);
      assert.equal(commandRegistry.listeners[command].isAvailable(), false);
      await refresh();
      assert.equal(update.mock.callCount(), 2);
    });

    it("keeps a newer warning when a failed refresh recovers", async (t) => {
      t.mock.method(picker, "update").mock.mockImplementationOnce(async () => {
        throw new Error("Update failed");
      });
      await refresh();
      const warning = { type: "warning", message: "This command is unavailable." };
      await picker.setStatus(warning);
      await refresh();
      assert.equal(picker.getStatus(), warning);
      assert.deepEqual(picker.updates.at(-1).sections[0].items, [current]);
    });

    it("ignores a late failure and delayed invalidations from a replaced owner", async (t) => {
      const earlier = Promise.withResolvers();
      const update = t.mock.method(picker, "update");
      update.mock.mockImplementationOnce(() => earlier.promise);
      const pending = refresh();
      assert.equal(update.mock.callCount(), 1);
      const other = action(command, { description: "Open the second item." });
      const replacement = { getAvailableActions: () => [{ ...other }] };
      await service.show({ owner: replacement, actions: [other], context: { itemId: "second" } });

      earlier.reject(new Error("Previous owner failed"));
      await pending;
      await refresh();
      await service.refreshActionStates(replacement, service.showGeneration);
      assert.equal(service.owner, replacement);
      assert.deepEqual(picker.statuses, []);
      assert.equal(commandRegistry.listeners[command].description, other.description);
      assert.equal(update.mock.callCount(), 2);
    });
  });

  it("ignores a stale show after a newer owner wins the shared picker", async (t) => {
    picker = service.getPicker();
    let resolveFirstUpdate;
    const firstUpdate = new Promise((resolve) => (resolveFirstUpdate = resolve));
    let updateCount = 0;
    picker.update = t.mock.fn(() => {
      updateCount++;
      return updateCount === 1 ? firstUpdate : Promise.resolve();
    });
    const firstOwner = { runAction() {} };
    const secondOwner = { runAction() {} };

    const firstShow = service.show({
      owner: firstOwner,
      actions: [action("spec:first")],
      context: { owner: "first" },
    });
    const secondShow = service.show({
      owner: secondOwner,
      actions: [action("spec:second")],
      context: { owner: "second" },
    });

    await Promise.resolve(secondShow).then((result) => assert.deepEqual(result, true));
    resolveFirstUpdate();
    await Promise.resolve(firstShow).then((result) => assert.deepEqual(result, false));
    assert.equal(service.owner, secondOwner);
    assert.equal(typeof commandRegistry.listeners["spec:second"].isAvailable, "function");
    assert.equal(typeof commandRegistry.listeners["spec:second"].didDispatch, "function");
    assert.equal(commandRegistry.listeners["spec:first"], undefined);
  });

  it("does not open after the pending owner is released", async () => {
    picker = service.getPicker();
    const finishUpdates = [];
    picker.update = () => new Promise((resolve) => finishUpdates.push(resolve));
    const owner = { runAction() {} };
    const showing = service.show({
      owner,
      actions: [action("spec:open")],
      context: {},
    });

    assert.equal(service.release(owner), true);
    finishUpdates.forEach((finish) => finish());

    await Promise.resolve(showing).then((result) => assert.deepEqual(result, false));
    assert.equal(pickerHost.isVisible(), false);
    assert.equal(commandRegistry.listeners, undefined);
  });

  it("destroys the shared picker and rejects later shows", async () => {
    await service.show({
      owner: { runAction() {} },
      actions: [action("spec:open")],
      context: {},
    });

    await service.destroy();
    await service.destroy();

    assert.equal(pickerHost.destroyed, true);
    assert.equal(picker.destroyed, true);
    await assert.rejects(service.show({ owner: {}, actions: [action("spec:late")], context: {} }), {
      message: /destroyed/,
    });
  });
});
