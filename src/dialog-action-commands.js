"use strict";

const { CompositeDisposable } = require("@lumine-code/event-kit");
const DialogActions = require("./dialog-actions");

// Bridges the action catalogue and the commands registered on a dialog's
// element. Scoped presentation and execution use the same command target.
module.exports = class DialogActionCommands {
  #dialog;
  #registration = null;
  #registeredCommands = new Set();
  #presentations = null;
  #dispatching = null;
  #evaluating = null;

  constructor(dialog) {
    this.#dialog = dialog;
  }

  hasRegistration(command) {
    return this.#registeredCommands.has(command);
  }

  register(commands) {
    const entries = Object.entries(this.prepareListeners(commands));
    const previousNames = this.#registeredCommands;
    this.#registeredCommands = new Set(entries.map(([command]) => command));
    const next = entries.length ? new CompositeDisposable() : null;
    const { services, disposables } = this.#dialog;
    try {
      if (next) {
        const element = this.#dialog.getElement();
        for (const [command, descriptor] of entries) {
          next.add(services.commandRegistry.add(element, command, descriptor));
        }
      }
    } catch (error) {
      // Registry validation can reject a later descriptor after earlier ones
      // were installed. Keep the prior bindings and restore default commands.
      this.#registeredCommands = previousNames;
      next?.dispose();
      throw error;
    }

    const previous = this.#registration;
    this.#registration = next;
    if (next) disposables.add(next);
    if (previous) {
      disposables.remove(previous);
      previous.dispose();
    }
  }

  prepareListeners(commands) {
    const dialog = this.#dialog;
    const binding = this;
    commands = dialog.commandsForRegistration(commands);
    if (commands == null) return {};
    if (typeof commands !== "object" || Array.isArray(commands)) {
      throw new TypeError("Dialog commands must be a command-keyed object.");
    }
    const listeners = {};
    for (const [command, listener] of Object.entries(commands)) {
      const { didDispatch, isAvailable, ...metadata } =
        typeof listener === "function" ? { didDispatch: listener } : { ...listener };
      if (typeof didDispatch !== "function") {
        throw new TypeError(`Dialog command '${command}' must have a didDispatch callback.`);
      }
      if (isAvailable != null && typeof isAvailable !== "function") {
        throw new TypeError(`Dialog command '${command}' isAvailable must be a function.`);
      }
      listeners[command] = {
        ...metadata,
        didDispatch: (event) => {
          event.stopPropagation();
          if (this.#dispatching === command || !dialog.dialogActions.has(command)) {
            return didDispatch(event);
          }
          return dialog.consumeUiAction(dialog.runAction(command, { source: "command" }));
        },
        isAvailable(query) {
          return binding.#isCommandAvailable(command, query, isAvailable, this);
        },
      };
    }
    return listeners;
  }

  #isCommandAvailable(command, query, predicate, receiver) {
    const dialog = this.#dialog;
    if (!dialog.dialogActions.has(command))
      return predicate ? predicate.call(receiver, query) : true;

    const detail = dialog.currentActionContext(
      query.detail?.dialog === dialog
        ? query.detail
        : Object.freeze(dialog.getActionContext("command")),
    );
    if (
      this.#evaluating !== command &&
      !dialog.dialogActions.isLocallyAvailable(command, detail, {
        allowPending: this.#dispatching === command,
      })
    )
      return false;
    if (!predicate) return true;
    return predicate.call(
      receiver,
      Object.freeze({
        target: query.target,
        currentTarget: query.currentTarget,
        detail,
        get context() {
          return query.context;
        },
      }),
    );
  }

  presentActions(context) {
    // Availability and presentation share one lookup per action.
    // Nested queries restore their caller's cache when they finish.
    const previous = this.#presentations;
    const presentations = {
      actions: new Map(),
      readCommand: this.#dialog.services.commandRegistry.createCommandPresentationReader(),
    };
    this.#presentations = presentations;
    try {
      return this.#dialog.dialogActions.getAvailable(context, (action, snapshot) =>
        this.#describeAction(action, snapshot, presentations),
      );
    } finally {
      this.#presentations = previous;
    }
  }

  cachedAvailability(command) {
    const actions = this.#presentations?.actions;
    if (!actions?.has(command)) return;
    return actions.get(command)?.enabled === true;
  }

  #commandTarget(action, context) {
    const dialog = this.#dialog;
    let target = dialog.getElement();
    if (action.dispatch === "workspace")
      target = dialog.host?.window.getElement() ?? dialog.services.workspace.getElement();
    if (action.dispatch === "opener") target = context.opener ?? target;
    return target;
  }

  isAvailable(action, context) {
    if (!this.#dialog.isInputAvailable()) return false;
    const target = this.#commandTarget(action, context);
    const previous = this.#evaluating;
    this.#evaluating = action.command;
    try {
      if (this.#presentations) {
        const { actions, readCommand } = this.#presentations;
        const presentation = readCommand(action.command, {
          target,
          bindingTarget: this.#dialog.inputs.active.editor.getElement(),
          detail: context,
        });
        actions.set(action.command, presentation);
        return presentation?.enabled === true;
      }
      return this.#dialog.services.commandRegistry.canDispatch(target, action.command, context);
    } finally {
      this.#evaluating = previous;
    }
  }

  #describeAction(action, context, { actions, readCommand }) {
    const target = this.#commandTarget(action, context);
    const bindingTarget = this.#dialog.inputs.active.editor.getElement();
    const descriptor = actions.has(action.command)
      ? actions.get(action.command)
      : readCommand(action.command, {
          target,
          bindingTarget,
          detail: context,
        });
    const commandKeystrokes = Object.freeze([...(descriptor?.keystrokes ?? [])]);
    const keystrokes = [];
    const seenKeystrokes = new Set();
    const bindingCommands = action.primary ? ["core:confirm", action.command] : [action.command];
    for (const command of bindingCommands) {
      const presentation =
        command === action.command
          ? descriptor
          : readCommand(command, {
              target: bindingTarget,
              bindingTarget,
              detail: context,
            });
      for (const keystroke of presentation?.keystrokes ?? []) {
        if (seenKeystrokes.has(keystroke)) continue;
        seenKeystrokes.add(keystroke);
        keystrokes.push(keystroke);
      }
    }
    const presentation = action.presentation && actionPresentation(action, context);
    return Object.freeze({
      ...action,
      enabled: action.enabled && descriptor?.enabled === true,
      name:
        presentation?.label ??
        (descriptor?.displayName ?? action.command).replace(/^[^:]+:\s*/, ""),
      displayName: presentation?.label ?? descriptor?.displayName,
      description: presentation?.description ?? descriptor?.description,
      commandKeystrokes,
      keystrokes,
    });
  }

  async dispatch({ action, context, signal }) {
    if (context.sessionId != null && context.sessionId !== this.#dialog.sessionId) {
      return DialogActions.DECLINED;
    }
    const target = this.#commandTarget(action, context);

    const previousDispatchedActionCommand = this.#dispatching;
    this.#dispatching = action.command;
    let result;
    try {
      result = this.#dialog.services.commandRegistry.dispatch(target, action.command, {
        ...context,
        signal,
      });
    } finally {
      this.#dispatching = previousDispatchedActionCommand;
    }
    if (!result) return DialogActions.DECLINED;
    return await result;
  }
};

function actionPresentation(action, context) {
  const result = action.presentation(context);
  const source = `Dialog action '${action.command}' presentation`;
  if (typeof result?.then === "function") {
    // A rejected async callback must not also surface as an unhandled rejection.
    Promise.resolve(result).catch(() => {});
    throw new TypeError(`${source} must be synchronous.`);
  }
  if (!result || typeof result !== "object" || Array.isArray(result)) {
    throw new TypeError(`${source} must return an object.`);
  }
  const { label, description } = result;
  if (typeof label !== "string" || !label.trim()) {
    throw new TypeError(`${source}.label must be a non-empty string.`);
  }
  if (description !== undefined && (typeof description !== "string" || !description.trim())) {
    throw new TypeError(`${source}.description must be a non-empty string.`);
  }
  return { label, description };
}
