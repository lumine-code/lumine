const { Disposable, Emitter } = require("@lumine-code/event-kit");
const ModalActionService = require("../src/modal-action-service");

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

  beforeEach(() => {
    createSelectListHost = jasmine
      .createSpy("createSelectListHost")
      .and.callFake((options, hostOptions) => {
        pickerHost = new FakePickerHost(options);
        pickerHost.hostOptions = hostOptions;
        picker = pickerHost.getModel();
        return pickerHost;
      });
    commandRegistry = {
      add: jasmine.createSpy("add").and.callFake((element, listeners) => {
        commandRegistry.element = element;
        commandRegistry.listeners = listeners;
        return new Disposable(() => {
          if (commandRegistry.listeners === listeners) commandRegistry.listeners = null;
        });
      }),
    };
    keymapManager = {
      add: jasmine.createSpy("add").and.callFake((source, bindings) => {
        keymapManager.source = source;
        keymapManager.bindings = bindings;
        return new Disposable(() => {
          if (keymapManager.bindings === bindings) keymapManager.bindings = null;
        });
      }),
    };
    workspace = { popModal: jasmine.createSpy("popModal").and.returnValue(true) };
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

  it("reuses one neutral picker and derives separators from groups", async () => {
    const owner = { runAction: jasmine.createSpy("runAction") };
    const actions = [
      action("spec:open", { group: "Open" }),
      action("spec:split", { group: "Open" }),
      action("spec:copy", { group: "Copy" }),
    ];

    await service.show({ owner, actions, context: { itemId: "one" } });
    await service.show({ owner, actions: actions.slice(0, 1), context: { itemId: "two" } });

    expect(createSelectListHost).toHaveBeenCalledTimes(1);
    expect(picker.options.className).toBeUndefined();
    expect(pickerHost.hostOptions).toEqual({ className: "select-list-actions" });
    expect(picker.updates[0].sections.map(({ label }) => label)).toEqual(["Open", "Copy"]);
    expect(
      picker.updates[0].sections.map(({ items }) => items.map(({ command }) => command)),
    ).toEqual([["spec:open", "spec:split"], ["spec:copy"]]);
    expect(pickerHost.showOptions).toEqual({ crumb: "Actions" });
  });

  it("refuses to make the shared picker its own owner", async () => {
    const owner = { runAction() {} };
    const actions = [action("spec:open")];
    await service.show({ owner, actions, context: {} });
    expect(await service.show({ owner: pickerHost, actions, context: {} })).toBe(false);
    expect(service.owner).toBe(owner);
    expect(picker.updates.length).toBe(1);
    expect(service.release(owner)).toBe(true);
    expect(pickerHost.isVisible()).toBe(false);
  });

  it("uses the model for data and the host for modal lifecycle", async () => {
    await service.show({
      owner: { runAction() {} },
      actions: [action("spec:open")],
      context: {},
    });

    expect(commandRegistry.element).toBe(picker.getElement());
    expect(pickerHost.isVisible()).toBe(true);
    expect(picker.isVisible).toBeUndefined();
    expect(picker.show).toBeUndefined();
  });

  it("recreates the shared picker after its host is destroyed externally", async () => {
    const owner = { runAction() {} };
    const actions = [action("spec:open")];
    await service.show({ owner, actions, context: {} });
    const firstHost = pickerHost;

    await firstHost.destroy();
    await service.show({ owner, actions, context: {} });

    expect(createSelectListHost).toHaveBeenCalledTimes(2);
    expect(pickerHost).not.toBe(firstHost);
    expect(pickerHost.isVisible()).toBe(true);
  });

  it("returns to the owner and runs an enabled action with its captured context", async () => {
    const result = Promise.resolve({ status: "success" });
    const owner = {
      runAction: jasmine.createSpy("runAction").and.returnValue(result),
      getPanel: () => ({ show: jasmine.createSpy("show") }),
    };
    const context = { itemId: "one", query: "kept" };
    await service.show({ owner, actions: [action("spec:open")], context });

    const returned = service.confirmAction(picker.updates[0].sections[0].items[0]);

    expect(workspace.popModal).toHaveBeenCalled();
    expect(owner.runAction).toHaveBeenCalled();
    const [command, options] = owner.runAction.calls.mostRecent().args;
    expect(command).toBe("spec:open");
    expect(options.source).toBe("actions");
    expect(options.context).toEqual(context);
    await expectAsync(returned).toBeResolvedTo({ status: "success" });
    expect(commandRegistry.listeners).toBeNull();
  });

  it("falls back to the owner host when the modal trail cannot be popped", async () => {
    workspace.popModal.and.returnValue(false);
    const panel = { show: jasmine.createSpy("show") };
    const owner = {
      runAction: jasmine.createSpy("runAction").and.resolveTo({ status: "success" }),
      getPanel: () => panel,
    };
    await service.show({ owner, actions: [action("spec:open")], context: {} });

    await service.confirmAction(picker.updates[0].sections[0].items[0]);

    expect(pickerHost.isVisible()).toBe(false);
    expect(panel.show).toHaveBeenCalled();
  });

  it("keeps a disabled action open and reports its reason", async () => {
    const owner = { runAction: jasmine.createSpy("runAction") };
    const disabled = action("spec:remove", {
      enabled: false,
      disabledReason: "The item disappeared.",
    });
    await service.show({ owner, actions: [disabled], context: { itemId: "gone" } });

    expect(await service.confirmAction(disabled)).toBe(false);
    expect(picker.statuses).toEqual([{ type: "warning", message: "The item disappeared." }]);
    expect(owner.runAction).not.toHaveBeenCalled();
    expect(workspace.popModal).not.toHaveBeenCalled();
  });

  it("revalidates both directions of enabled state before leaving the picker", async () => {
    const owner = {
      getActionAvailability: jasmine
        .createSpy("getActionAvailability")
        .and.resolveTo({ status: "available" }),
      runAction: jasmine.createSpy("runAction").and.resolveTo({ status: "success" }),
      getPanel: () => ({ show() {} }),
    };
    const formerlyDisabled = action("spec:open", {
      enabled: false,
      disabledReason: "Old reason",
    });
    await service.show({ owner, actions: [formerlyDisabled], context: {} });

    await service.confirmAction(formerlyDisabled);

    expect(owner.runAction.calls.mostRecent().args[0]).toBe("spec:open");
    expect(owner.runAction.calls.mostRecent().args[1].source).toBe("actions");
    expect(workspace.popModal).toHaveBeenCalled();

    workspace.popModal.calls.reset();
    owner.runAction.calls.reset();
    owner.getActionAvailability.and.resolveTo({
      status: "disabled",
      reason: "Current reason",
    });
    const formerlyEnabled = action("spec:open");
    await service.show({ owner, actions: [formerlyEnabled], context: {} });

    expect(await service.confirmAction(formerlyEnabled)).toBe(false);
    expect(picker.statuses.at(-1)).toEqual({ type: "warning", message: "Current reason" });
    expect(owner.runAction).not.toHaveBeenCalled();
    expect(workspace.popModal).not.toHaveBeenCalled();
  });

  it("forwards action commands only while the picker is open", async () => {
    const owner = {
      runAction: jasmine.createSpy("runAction").and.resolveTo({ status: "success" }),
      getPanel: () => ({ show() {} }),
    };
    const open = action("spec:open");
    await service.show({ owner, actions: [open], context: { itemId: "one" } });
    const listener = commandRegistry.listeners[open.command];
    const event = { stopPropagation: jasmine.createSpy("stopPropagation") };

    expect(listener.isAvailable()).toBe(true);
    await listener.didDispatch(event);
    expect(event.stopPropagation).toHaveBeenCalled();
    expect(owner.runAction).toHaveBeenCalledTimes(1);
    expect(commandRegistry.listeners).toBeNull();
  });

  it("bridges owner command keystrokes into the neutral picker", async () => {
    const owner = { runAction: jasmine.createSpy("runAction") };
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

    expect(keymapManager.bindings).toEqual({
      ".select-list-actions lumine-text-editor[mini]": { "ctrl-o": "spec:open" },
    });
  });

  it("cleans up a flow return and cancels the owner on picker cancellation", async () => {
    const owner = {
      cancel: jasmine.createSpy("cancel"),
      isDestroyed: () => false,
      runAction() {},
      setActionsExpanded: jasmine.createSpy("setActionsExpanded"),
    };
    await service.show({ owner, actions: [action("spec:open")], context: {} });

    pickerHost.suspendedByFlow = true;
    pickerHost.emitter.emit("did-change-visible", { visible: false });
    expect(commandRegistry.listeners).toBeNull();
    expect(owner.setActionsExpanded).toHaveBeenCalledWith(false);
    expect(picker.updates.at(-1).sections).toEqual([]);

    pickerHost.suspendedByFlow = false;
    await service.show({ owner, actions: [action("spec:open")], context: {} });
    pickerHost.emitter.emit("did-cancel");
    expect(owner.cancel).toHaveBeenCalledWith("action-picker");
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
      expect(keymapManager.bindings[selector]).toEqual({ "ctrl-o": command });
      owner.getAvailableActions = () => [];
      await refresh();
      expect(keymapManager.bindings).toBeNull();
      expect(commandRegistry.listeners[command]).toBeUndefined();
      owner.getAvailableActions = () => [current];
      await refresh();
      expect(keymapManager.bindings[selector]).toEqual({ "ctrl-o": command });
      current = action(command, { commandKeystrokes: ["alt-o"] });
      await refresh();
      expect(keymapManager.bindings[selector]).toEqual({ "alt-o": command });
    });

    it("retries a failed update on the next invalidation and stops after success", async () => {
      const render = Promise.withResolvers();
      const update = spyOn(picker, "update").and.returnValue(render.promise);
      const pending = refresh();
      // Registering the changed commands can invalidate the same menu again
      // before rendering finishes. That notification must not mask the failure.
      const duplicate = refresh();
      render.reject(new Error("Update failed"));
      await Promise.all([pending, duplicate]);
      expect(update).toHaveBeenCalledTimes(1);
      expect(picker.statuses).toEqual([{ type: "error", message: "Update failed" }]);

      update.and.callThrough();
      await refresh();
      expect(update).toHaveBeenCalledTimes(2);
      expect(picker.updates.at(-1).sections[0].items).toEqual([current]);
      expect(picker.getStatus()).toBeNull();
      expect(commandRegistry.listeners[command].description).toBe(current.description);
      await refresh();
      expect(update).toHaveBeenCalledTimes(2);
    });

    it("keeps a newer refresh when an earlier update in the same menu fails late", async () => {
      const earlier = Promise.withResolvers();
      const update = spyOn(picker, "update").and.returnValue(earlier.promise);
      const pending = refresh();
      expect(update).toHaveBeenCalledTimes(1);
      update.and.callThrough();
      current = action(command, { enabled: false, description: "Open the latest item." });
      await refresh();

      earlier.reject(new Error("Late failure"));
      await pending;
      expect(picker.statuses).toEqual([]);
      expect(picker.updates.at(-1).sections[0].items).toEqual([current]);
      expect(commandRegistry.listeners[command].description).toBe(current.description);
      expect(commandRegistry.listeners[command].isAvailable()).toBe(false);
      await refresh();
      expect(update).toHaveBeenCalledTimes(2);
    });

    it("keeps a newer warning when a failed refresh recovers", async () => {
      const update = spyOn(picker, "update").and.rejectWith(new Error("Update failed"));
      await refresh();
      const warning = { type: "warning", message: "This command is unavailable." };
      await picker.setStatus(warning);
      update.and.callThrough();
      await refresh();
      expect(picker.getStatus()).toBe(warning);
      expect(picker.updates.at(-1).sections[0].items).toEqual([current]);
    });

    it("ignores a late failure and delayed invalidations from a replaced owner", async () => {
      const earlier = Promise.withResolvers();
      const update = spyOn(picker, "update").and.returnValue(earlier.promise);
      const pending = refresh();
      expect(update).toHaveBeenCalledTimes(1);
      update.and.callThrough();
      const other = action(command, { description: "Open the second item." });
      const replacement = { getAvailableActions: () => [{ ...other }] };
      await service.show({ owner: replacement, actions: [other], context: { itemId: "second" } });

      earlier.reject(new Error("Previous owner failed"));
      await pending;
      await refresh();
      await service.refreshActionStates(replacement, service.showGeneration);
      expect(service.owner).toBe(replacement);
      expect(picker.statuses).toEqual([]);
      expect(commandRegistry.listeners[command].description).toBe(other.description);
      expect(update).toHaveBeenCalledTimes(2);
    });
  });

  it("ignores a stale show after a newer owner wins the shared picker", async () => {
    picker = service.getPicker();
    let resolveFirstUpdate;
    const firstUpdate = new Promise((resolve) => (resolveFirstUpdate = resolve));
    let updateCount = 0;
    picker.update = jasmine.createSpy("update").and.callFake(() => {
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

    await expectAsync(secondShow).toBeResolvedTo(true);
    resolveFirstUpdate();
    await expectAsync(firstShow).toBeResolvedTo(false);
    expect(service.owner).toBe(secondOwner);
    expect(commandRegistry.listeners["spec:second"]).toEqual(
      jasmine.objectContaining({
        isAvailable: jasmine.any(Function),
        didDispatch: jasmine.any(Function),
      }),
    );
    expect(commandRegistry.listeners["spec:first"]).toBeUndefined();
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

    expect(service.release(owner)).toBe(true);
    finishUpdates.forEach((finish) => finish());

    await expectAsync(showing).toBeResolvedTo(false);
    expect(pickerHost.isVisible()).toBe(false);
    expect(commandRegistry.listeners).toBeUndefined();
  });

  it("destroys the shared picker and rejects later shows", async () => {
    await service.show({
      owner: { runAction() {} },
      actions: [action("spec:open")],
      context: {},
    });

    await service.destroy();
    await service.destroy();

    expect(pickerHost.destroyed).toBe(true);
    expect(picker.destroyed).toBe(true);
    await expectAsync(
      service.show({ owner: {}, actions: [action("spec:late")], context: {} }),
    ).toBeRejectedWithError(/destroyed/);
  });
});
