"use strict";

const { isDeepStrictEqual } = require("node:util");
const { CompositeDisposable } = require("@lumine-code/event-kit");
const { formatKeystroke } = require("../../commands/presentation/labels");
const changeAffectsTarget = require("../../commands/presentation/availability-change");
const { copyContext } = require("./dialog-actions");

/**
 * Owns the single action picker used by every modal model in one workspace.
 *
 * SelectList host construction is injected so this service never imports the
 * public model or host classes and cannot create a module cycle.
 * @private
 */
module.exports = class ModalActionService {
  constructor({ createSelectListHost, commandRegistry, keymapManager, workspace }) {
    if (typeof createSelectListHost !== "function") {
      throw new TypeError("ModalActionService requires a createSelectListHost callback.");
    }
    if (!keymapManager || typeof keymapManager.add !== "function") {
      throw new TypeError("ModalActionService requires a keymap manager.");
    }
    this.createSelectListHost = createSelectListHost;
    this.commandRegistry = commandRegistry;
    this.keymapManager = keymapManager;
    this.workspace = workspace;
    this.pickerDisposables = null;
    this.forwardersDisposable = null;
    this.owner = null;
    this.context = null;
    this.pendingOwner = null;
    this.showGeneration = 0;
    this.requestedActions = null;
    this.refreshError = null;
    this.refreshPending = null;
    this.actionCommands = null;
    this.destroyed = false;
  }

  async show({ owner, actions, context, infoMessage = null }) {
    if (this.destroyed) throw new Error("ModalActionService has been destroyed.");
    if (!owner || owner === this.pickerHost || !Array.isArray(actions) || actions.length === 0)
      return false;

    const picker = this.getPicker();
    const generation = ++this.showGeneration;
    this.disposeForwarders({ clearPicker: false });
    this.pendingOwner = owner;
    const capturedContext = Object.freeze(copyContext(context));

    const sections = this.sectionsForActions(actions);

    try {
      await picker.update({ sections, query: "", infoMessage, status: null });
    } catch (error) {
      if (this.showGeneration === generation) this.pendingOwner = null;
      throw error;
    }
    if (this.destroyed || this.showGeneration !== generation || this.pendingOwner !== owner) {
      return false;
    }
    this.pendingOwner = null;
    this.owner = owner;
    this.context = capturedContext;
    this.requestedActions = actions;
    this.actionCommands = actions.map(({ command }) => command);
    this.actionsByCommand = new Map(actions.map((action) => [action.command, action]));

    this.registerForwarders(actions);
    const registrations = [];
    if (this.commandRegistry.onDidChange) {
      registrations.push(
        this.commandRegistry.onDidChange((change) => {
          const source = owner.getModel?.()?.getElement();
          if (!changeAffectsTarget(change, source)) return;
          if (change?.target && changeAffectsTarget(change, picker.getElement())) return;
          this.scheduleActionStateRefresh(owner, generation);
        }),
      );
    }
    if (typeof owner.onDidStartAction === "function") {
      registrations.push(
        owner.onDidStartAction(() => {
          this.scheduleActionStateRefresh(owner, generation);
        }),
      );
    }
    if (typeof owner.onDidFinishAction === "function") {
      registrations.push(
        owner.onDidFinishAction(() => {
          this.scheduleActionStateRefresh(owner, generation);
        }),
      );
    }
    this.forwardersDisposable = new CompositeDisposable(...registrations);
    try {
      this.pickerHost.show({ crumb: "Actions" });
    } catch (error) {
      this.disposeForwarders();
      throw error;
    }
    return true;
  }

  registerForwarders(actions) {
    const forwarders = {};
    const keyBindings = {};
    for (const action of actions) {
      for (const keystrokes of action.commandKeystrokes ?? []) {
        if (!Object.hasOwn(keyBindings, keystrokes)) keyBindings[keystrokes] = action.command;
      }
      forwarders[action.command] = {
        ...(action.displayName ? { displayName: action.displayName } : {}),
        ...(action.description ? { description: action.description } : {}),
        isAvailable: () => this.isActionAvailable(action.command),
        didDispatch: (event) => {
          event.stopPropagation();
          return this.confirmAction(action).catch(() => false);
        },
      };
    }
    const next = new CompositeDisposable(
      this.commandRegistry.add(this.picker.getElement(), forwarders),
    );
    try {
      if (Object.keys(keyBindings).length > 0) {
        next.add(
          this.keymapManager.add("core:modal-action-service", {
            ".select-list-actions lumine-text-editor[mini]": keyBindings,
          }),
        );
      }
    } catch (error) {
      next.dispose();
      throw error;
    }
    this.commandForwarders?.dispose();
    this.commandForwarders = next;
  }

  sectionsForActions(actions) {
    const sections = [];
    actions.forEach((action) => {
      const group = action.group ?? action.context ?? "dialog";
      let section = sections.at(-1);
      if (!section || section.label !== group) {
        section = { id: `action-group-${sections.length}`, label: group, items: [] };
        sections.push(section);
      }
      section.items.push(action);
    });
    return sections;
  }

  isActionAvailable(command) {
    const action = this.actionsByCommand?.get(command);
    if (!this.owner || !action) return false;
    return this.owner.isActionAvailable
      ? this.owner.isActionAvailable(command, this.context)
      : action.enabled !== false && !action.pending;
  }

  scheduleActionStateRefresh(owner, generation) {
    if (
      this.owner !== owner ||
      generation !== this.showGeneration ||
      this.refreshPending === generation
    )
      return;
    this.refreshPending = generation;
    queueMicrotask(() => {
      if (this.refreshPending !== generation) return;
      this.refreshPending = null;
      void this.refreshActionStates(owner, generation).catch(() => {});
    });
  }

  async refreshActionStates(owner, showGeneration) {
    if (this.owner !== owner || this.showGeneration !== showGeneration || !this.actionCommands) {
      return;
    }
    let request = this.requestedActions;
    const isCurrent = () =>
      this.owner === owner &&
      this.showGeneration === showGeneration &&
      this.requestedActions === request;
    try {
      const current = new Map(
        owner.getAvailableActions(this.context).map((action) => [action.command, action]),
      );
      if (!isCurrent()) return;
      const actions = this.actionCommands.map((command) => current.get(command)).filter(Boolean);
      // Coalesce identical notifications even during filtering. Only publish
      // new forwarders after the latest request has successfully rendered.
      if (isDeepStrictEqual(actions, request)) return;
      request = actions;
      this.requestedActions = actions;
      await this.picker.update({
        sections: this.sectionsForActions(actions),
        itemUpdateOptions: { selection: { mode: "preserve-position" }, preserveViewport: true },
        ...(this.refreshError && this.picker.getStatus() === this.refreshError && { status: null }),
      });
      if (!isCurrent()) return;
      this.refreshError = null;
      // Hidden rows must release their shortcuts. Enabled state alone is
      // checked live and does not require replacing registrations.
      const changed =
        actions.length !== this.actionsByCommand.size ||
        actions.some((action) => {
          const previous = this.actionsByCommand.get(action.command);
          return (
            !previous ||
            previous.displayName !== action.displayName ||
            previous.description !== action.description ||
            !isDeepStrictEqual(previous.commandKeystrokes, action.commandKeystrokes)
          );
        });
      if (changed) this.registerForwarders(actions);
      this.actionsByCommand = new Map(actions.map((action) => [action.command, action]));
    } catch (error) {
      if (!isCurrent()) return;
      this.requestedActions = null;
      this.refreshError = { type: "error", message: error?.message ?? String(error) };
      await this.picker.setStatus(this.refreshError);
    }
  }

  getPicker() {
    if (this.picker && !this.picker.isDestroyed?.() && !this.pickerHost?.isDestroyed?.()) {
      return this.picker;
    }
    this.pickerDisposables?.dispose();
    this.pickerDisposables = null;
    this.pickerHost = null;
    this.picker = null;

    this.pickerHost = this.createSelectListHost(
      {
        internalActionPalette: true,
        items: [],
        commands: {
          "select-list:confirm-action-picker": {
            description: "Run the selected dialog action.",
            hiddenInCommandPalette: true,
            isAvailable: ({ detail }) => this.isActionAvailable(detail.item?.command),
            didDispatch: (event) => this.confirmAction(event.detail.item),
          },
        },
        actions: [
          {
            command: "select-list:confirm-action-picker",
            context: "item",
            disposition: "stay",
            primary: true,
            // Confirm the owner's action without advertising a nested Actions menu.
            when: ({ source }) => source === "primary",
          },
        ],
        getItemId: (action) => action.command,
        search: {
          scoringProfile: "command",
          getPrimaryText: (action) => action.name,
          getFilterText: (action) => `${action.name} ${action.description ?? ""}`,
        },
        renderItem: (action, { highlight }) => ({
          className: [
            action.enabled === false && "disabled",
            action.pending && "pending",
            action.tone === "danger" && "text-error",
          ].filter(Boolean),
          primary: highlight(action.name),
          secondary: action.pending
            ? "In progress…"
            : action.enabled === false
              ? action.disabledReason || action.description
              : action.description,
          trailing: (action.keystrokes ?? []).map((keystrokes) => ({
            text: formatKeystroke(keystrokes),
            className: "key-binding",
          })),
          didRender: (element) => {
            if (action.enabled === false) element.setAttribute("aria-disabled", "true");
            if (action.pending) element.setAttribute("aria-busy", "true");
          },
        }),
      },
      { className: "select-list-actions" },
    );
    this.picker = this.pickerHost.getModel();
    const pickerHost = this.pickerHost;
    this.pickerDisposables = new CompositeDisposable(
      pickerHost.onDidCancel(() => this.cancelOwner()),
      pickerHost.onDidChangeVisible(({ visible }) => {
        if (!visible && pickerHost.suspendedByFlow) {
          this.cancelPendingShow();
          this.disposeForwarders();
        }
      }),
      pickerHost.onDidDestroy(() => this.didDestroyPicker(pickerHost)),
    );
    return this.picker;
  }

  didDestroyPicker(pickerHost) {
    if (this.pickerHost !== pickerHost) return;
    this.cancelPendingShow();
    this.disposeForwarders({ clearPicker: false });
    this.pickerDisposables?.dispose();
    this.pickerDisposables = null;
    this.pickerHost = null;
    this.picker = null;
  }

  async confirmAction(action) {
    if (!action || !this.owner) return false;
    const owner = this.owner;
    const context = this.context;
    const availability = owner.getActionAvailability
      ? await owner.getActionAvailability(action.command, context)
      : {
          status: action.enabled === false ? "disabled" : "available",
          reason: action.disabledReason,
        };
    if (this.owner !== owner || this.context !== context) return false;
    if (availability.status !== "available") {
      if (availability.status === "disabled" && availability.reason) {
        await this.picker.setStatus({ type: "warning", message: String(availability.reason) });
      }
      return false;
    }

    if (!this.workspace.popModal()) {
      this.pickerHost.hide();
      owner.getPanel().show();
    }
    this.disposeForwarders();
    return owner.runAction(action.command, { source: "actions", context });
  }

  cancelOwner() {
    const owner = this.owner;
    this.cancelPendingShow();
    this.disposeForwarders();
    if (owner && !owner.isDestroyed?.()) owner.cancel("action-picker");
  }

  hide() {
    const wasActive = Boolean(this.pendingOwner || this.pickerHost?.isVisible());
    this.cancelPendingShow();
    if (this.pickerHost?.isVisible()) this.pickerHost.hide();
    this.disposeForwarders();
    return wasActive;
  }

  isVisible() {
    return Boolean(this.pickerHost?.isVisible());
  }

  release(owner) {
    if (this.owner !== owner && this.pendingOwner !== owner) return false;
    this.cancelPendingShow(owner);
    if (this.pickerHost?.isVisible()) this.pickerHost.hide();
    this.disposeForwarders();
    return true;
  }

  cancelPendingShow(owner = null) {
    if (!this.pendingOwner || (owner && this.pendingOwner !== owner)) return false;
    this.showGeneration++;
    this.pendingOwner = null;
    return true;
  }

  disposeForwarders({ clearPicker = true } = {}) {
    if (this.forwardersDisposable) {
      this.forwardersDisposable.dispose();
      this.forwardersDisposable = null;
    }
    this.commandForwarders?.dispose();
    this.commandForwarders = null;
    this.owner?.setActionsExpanded?.(false);
    this.owner = null;
    this.context = null;
    this.actionCommands = null;
    this.actionsByCommand = null;
    this.requestedActions = null;
    this.refreshError = null;
    this.refreshPending = null;
    if (clearPicker && this.picker && !this.picker.isDestroyed?.()) {
      void this.picker
        .update({ sections: [], query: "", infoMessage: null, status: null })
        .catch(() => {});
    }
  }

  async destroy() {
    if (this.destroyed) return;
    this.destroyed = true;
    this.showGeneration++;
    this.pendingOwner = null;
    this.disposeForwarders({ clearPicker: false });
    this.pickerDisposables?.dispose();
    this.pickerDisposables = null;
    const pickerHost = this.pickerHost;
    this.pickerHost = null;
    this.picker = null;
    if (pickerHost) await pickerHost.destroy();
  }
};
