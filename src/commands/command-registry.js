"use strict";

const { Emitter, Disposable, CompositeDisposable } = require("@lumine-code/event-kit");
const { calculateSpecificity, validateSelector } = require("./css-selectors");
const { commandEditorElement, inactiveEditorTarget } = require("./inactive-editor-target");
const { keyBindingsForTarget } = require("./presentation/key-bindings");
const { formatCommandName } = require("./presentation/labels");

let SequenceCount = 0;

/**
 * @public
 * @status public
 *
 * Associates listener functions with commands in a
 * context-sensitive way using CSS selectors. You can access a global instance of
 * this class via `lumine.commands`, and commands registered there will be
 * presented in the command palette.
 *
 * The global command registry facilitates a style of event handling known as
 * *event delegation* that was popularized by jQuery. Lumine commands are expressed
 * as custom DOM events that can be invoked on the currently focused element via
 * a key binding or manually via the command palette. Rather than binding
 * listeners for command events directly to DOM nodes, you instead register
 * command event listeners globally on `lumine.commands` and constrain them to
 * specific kinds of elements with CSS selectors.
 *
 * Command names must follow the `namespace:action` pattern, where `namespace`
 * will typically be the name of your package, and `action` describes the
 * behavior of your command. If either part consists of multiple words, these
 * must be separated by hyphens. E.g. `awesome-package:turn-it-up-to-eleven`.
 * All words should be lowercased.
 *
 * As the event bubbles upward through the DOM, all registered event listeners
 * with matching selectors are invoked in order of specificity. In the event of a
 * specificity tie, the most recently registered listener is invoked first. This
 * mirrors the "cascade" semantics of CSS. Event listeners are invoked in the
 * context of the current DOM node, meaning `this` always points at
 * `event.currentTarget`. As is normally the case with DOM events,
 * `stopPropagation` and `stopImmediatePropagation` can be used to terminate the
 * bubbling process and prevent invocation of additional listeners.
 *
 * ## Example
 *
 * Here is a command that inserts the current date in an editor:
 *
 * ```js
 * lumine.commands.add('lumine-text-editor', {
 *   'user:insert-date'(event) {
 *     const editor = this.getModel()
 *     editor.insertText(new Date().toLocaleString())
 *   }
 * })
 * ```
 */
module.exports = class CommandRegistry {
  constructor({ keymapManager = null } = {}) {
    this.handleCommandEvent = this.handleCommandEvent.bind(this);
    this.keymapManager = keymapManager;
    this.rootNode = null;
    this.rootNodes = new Set();
    this.changeEmitter = new Emitter();
    this.clear();
  }

  clear() {
    for (const root of this.rootNodes) {
      for (const name in this.registeredCommands) {
        root.removeEventListener(name, this.handleCommandEvent, true);
      }
    }
    this.emitter?.dispose();
    this.registeredCommands = {};
    this.selectorBasedListenersByCommandName = {};
    this.inlineListenersByCommandName = {};
    this.emitter = new Emitter();
    this.changeEmitter.emit("did-change");
  }

  attach(rootNode) {
    if (this.rootNodes.has(rootNode)) return new Disposable();
    this.rootNodes.add(rootNode);
    this.rootNode ??= rootNode;
    const commands = new Set([
      ...Object.keys(this.selectorBasedListenersByCommandName),
      ...Object.keys(this.inlineListenersByCommandName),
    ]);
    for (const command of commands) {
      rootNode.addEventListener(command, this.handleCommandEvent, { capture: true });
      this.registeredCommands[command] = true;
    }
    return new Disposable(() => this.detach(rootNode));
  }

  detach(rootNode) {
    if (!this.rootNodes.delete(rootNode)) return;
    for (const name in this.registeredCommands) {
      rootNode.removeEventListener(name, this.handleCommandEvent, true);
    }
    if (this.rootNode === rootNode) this.rootNode = this.rootNodes.values().next().value ?? null;
  }

  destroy() {
    for (const root of [...this.rootNodes]) this.detach(root);
    this.changeEmitter.dispose();
  }

  /**
   * @category Registering Commands
   */

  /**
   * @public
   * @status public
   *
   * Add one or more command listeners associated with a selector.
   *
   * ## Registering one command
   *
   *   The function (`listener` itself if it is a function, or the `didDispatch`
   *   method if `listener` is an object) will be called with `this` referencing
   *   the matching DOM node and the following argument:
   *
   *   Additionally, `listener` may have additional properties which are returned
   *   to those who query using `lumine.commands.findCommands`, as well as several
   *   meaningful metadata properties:
   *
   * ## Registering multiple commands
   *
   * Pass an object mapping command names such as `user:insert-date` to listener
   * functions as `commandName`.
   *
   * @param {String|Element} target - A CSS selector or DOM element. Selectors
   *   associate the command with all matching elements; the `,` combinator is
   *   not supported.
   * @param {String|Object} commandName - A command name such as
   *   `user:insert-date`, or a map of command names to listeners.
   * @param {Function|Object} [listener] - A function, or an object whose
   *   `didDispatch` property handles the command.
   * @param {Event} listener.event - The dispatched DOM event. Call
   *   `stopPropagation()` or `stopImmediatePropagation()` to stop bubbling.
   * @param {String} [listener.displayName] - Overrides the generated display name.
   * @param {String} [listener.description] - Detailed command information.
   * @param {Boolean} [listener.hiddenInCommandPalette] - Hide the command from
   *   the bundled command palette by default.
   * @param {Boolean|String} [listener.modal] - Declares that the command opens a
   *   modal, optionally naming its breadcrumb label.
   * @param {Function} [listener.isAvailable] - A synchronous, side-effect-free predicate returning a Boolean. It receives `{target, currentTarget, detail, context}` with `this` set to the matching node. It runs only after the registration scope matches, for availability queries and immediately before invoking this handler. Omit it when the scope alone is sufficient.
   * @param {Function|Boolean|String} [listener.checked] - Persistent choice state, or a synchronous, side-effect-free function receiving the same context as `isAvailable`. Return a Boolean, or `mixed` for a checkbox. Menus and command presentations share this state.
   * @param {String} [listener.type=checkbox] - Use `radio` for an exclusive choice or `checkbox` for an independent choice when `checked` is supplied.
   * @param {Boolean} [throwOnInvalidSelector=true] - Throw when `target` is an
   *   invalid selector.
   * @returns {Disposable} on which `.dispose()` can be called to remove the added command handler(s).
   */
  add(target, commandName, listener, throwOnInvalidSelector = true) {
    if (typeof commandName === "object") {
      const commands = commandName;
      throwOnInvalidSelector = listener;
      const disposable = new CompositeDisposable();
      for (commandName in commands) {
        listener = commands[commandName];
        disposable.add(this.add(target, commandName, listener, throwOnInvalidSelector));
      }
      return disposable;
    }

    if (listener == null) {
      throw new Error("Cannot register a command with a null listener.");
    }

    // type Listener = ((e: CustomEvent) => void) | {
    //   displayName?: string,
    //   description?: string,
    //   didDispatch(e: CustomEvent): void,
    // }
    if (typeof listener !== "function" && typeof listener.didDispatch !== "function") {
      throw new Error(
        "Listener must be a callback function or an object with a didDispatch method.",
      );
    }
    if (listener.isAvailable != null && typeof listener.isAvailable !== "function") {
      throw new TypeError("Command isAvailable must be a synchronous predicate function.");
    }
    if (
      listener.checked != null &&
      !["function", "boolean"].includes(typeof listener.checked) &&
      listener.checked !== "mixed"
    ) {
      throw new TypeError(
        "Command checked must be a Boolean, 'mixed', or a synchronous state function.",
      );
    }
    if (
      listener.checked != null &&
      listener.type != null &&
      !["checkbox", "radio"].includes(listener.type)
    ) {
      throw new TypeError("Command choice type must be 'checkbox' or 'radio'.");
    }

    if (typeof target === "string") {
      if (throwOnInvalidSelector) {
        validateSelector(target);
      }
      return this.addSelectorBasedListener(target, commandName, listener);
    } else {
      return this.addInlineListener(target, commandName, listener);
    }
  }

  addSelectorBasedListener(selector, commandName, listener) {
    if (this.selectorBasedListenersByCommandName[commandName] == null) {
      this.selectorBasedListenersByCommandName[commandName] = [];
    }
    const listenersForCommand = this.selectorBasedListenersByCommandName[commandName];
    const selectorListener = new SelectorBasedListener(selector, commandName, listener);
    listenersForCommand.push(selectorListener);

    this.commandRegistered(commandName);
    this.changeEmitter.emit("did-change");

    return new Disposable(() => {
      listenersForCommand.splice(listenersForCommand.indexOf(selectorListener), 1);
      if (this.selectorBasedListenersByCommandName[commandName] !== listenersForCommand) return;
      if (listenersForCommand.length === 0) {
        delete this.selectorBasedListenersByCommandName[commandName];
      }
      this.changeEmitter.emit("did-change");
    });
  }

  addInlineListener(element, commandName, listener) {
    if (this.inlineListenersByCommandName[commandName] == null) {
      this.inlineListenersByCommandName[commandName] = new WeakMap();
    }

    const listenersForCommand = this.inlineListenersByCommandName[commandName];
    let listenersForElement = listenersForCommand.get(element);
    if (!listenersForElement) {
      listenersForElement = [];
      listenersForCommand.set(element, listenersForElement);
    }
    const inlineListener = new InlineListener(commandName, listener);
    listenersForElement.push(inlineListener);

    this.commandRegistered(commandName);
    this.changeEmitter.emit("did-change");

    return new Disposable(() => {
      listenersForElement.splice(listenersForElement.indexOf(inlineListener), 1);
      if (listenersForElement.length === 0) {
        listenersForCommand.delete(element);
      }
      if (this.inlineListenersByCommandName[commandName] === listenersForCommand)
        this.changeEmitter.emit("did-change");
    });
  }

  /**
   * @category Accessing Commands
   */

  /**
   * @public
   * @status public
   *
   * Determine whether an enabled handler matches a target or its ancestors.
   * Registration scope is checked before its optional `isAvailable` predicate.
   * Handlers are never invoked. This follows the same route as command dispatch,
   * including detached targets and the target's own window.
   *
   * @param {Node|Window} target - The target from which the command would be dispatched.
   * @param {String} commandName - The command to look up.
   * @param {*} [detail] - The arguments that would be supplied to dispatch.
   * @returns {Boolean} Whether dispatch can reach an enabled handler.
   */
  canDispatch(target, commandName, detail) {
    const result = this.#readCommand(commandName, { target, detail, includeState: false });
    return result?.enabled === true;
  }

  /**
   * @public
   * @status public
   *
   * Find all registered commands matching a query.
   *
   *  * `name` The name of the command. For example, `user:insert-date`.
   *  * `displayName` The display name of the command. For example,
   *    `User: Insert Date`.
   * Additional metadata may also be present in the returned descriptor:
   *  * `description` a `String` describing the function of the command in more
   *    detail than the title
   *  * `tags` an `Array` of `Strings` that describe keywords related to the
   *    command
   *  Any additional nonstandard metadata provided when the command was `add`ed
   *  may also be present in the returned descriptor.
   *
   * @param {Object} params - Query parameters.
   * @param {Element} params.target - The hypothetical command target.
   * @returns {Array<Object>} Command descriptors containing the documented keys.
   */
  findCommands({ target }) {
    const commands = [];
    this.#visitScopedCommands(target, (descriptor, inline) => {
      if (inline) {
        for (const listener of inline) commands.push(listener.descriptor);
      } else {
        commands.push(descriptor);
      }
    });
    return commands;
  }

  // Visit names in catalogue order. Hand the winning registration to the reader
  // so it can continue from this scope instead of starting again at the target.
  #visitScopedCommands(target, visit, matches = createSelectorMatcher()) {
    const commandNames = new Set();
    for (const currentTarget of commandTargetPath(target)) {
      for (const name in this.inlineListenersByCommandName) {
        if (commandNames.has(name)) continue;
        const listeners = this.inlineListenersByCommandName[name].get(currentTarget);
        if (listeners) {
          commandNames.add(name);
          visit(listeners[0].descriptor, listeners, currentTarget, null);
        }
      }

      for (const name in this.selectorBasedListenersByCommandName) {
        if (commandNames.has(name)) continue;
        const listeners = this.selectorBasedListenersByCommandName[name];
        const index = listeners.findIndex((listener) => matches(listener, currentTarget));
        if (index !== -1) {
          commandNames.add(name);
          visit(listeners[index].descriptor, null, currentTarget, index);
        }
      }
    }
  }

  #readCommand(
    commandName,
    { target, detail, includeState = true, includeAvailability = true },
    matches = matchesSelector,
    start = target,
    firstSelector = null,
  ) {
    if (!target || typeof commandName !== "string" || !commandName) return null;
    const inline = Object.hasOwn(this.inlineListenersByCommandName, commandName)
      ? this.inlineListenersByCommandName[commandName]
      : null;
    const selectors = Object.hasOwn(this.selectorBasedListenersByCommandName, commandName)
      ? this.selectorBasedListenersByCommandName[commandName]
      : [];
    if (!inline && !selectors.length) return null;
    const hasSelectorChoice =
      includeState && selectors.some(({ descriptor }) => descriptor.checked != null);
    if (!includeAvailability && !inline && !hasSelectorChoice) return null;

    // Keep the command's presentation, but never run a predicate against
    // an editor input that has no live owner.
    const inactive = inactiveEditorTarget(target);
    if (inactive) includeAvailability = false;
    let descriptor;
    let state = null;
    let enabled = false;
    let query;
    const getQuery = () => (query ??= createAvailabilityQuery(this, target, commandName, detail));
    const available = (listener, currentTarget) =>
      !listener.isAvailable || isListenerAvailable(listener, currentTarget, getQuery());

    // The first registration supplies the label. Choice state follows dispatch
    // priority on that same node. Only availability can fall back to ancestors.
    for (const currentTarget of commandTargetPath(start)) {
      const local = inline?.get(currentTarget);
      const chooseSelector = !descriptor && !local && hasSelectorChoice;
      let choice = !descriptor && includeState ? local?.at(-1) : null;
      if (local) {
        descriptor ??= local[0].descriptor;
        enabled =
          includeAvailability && local.some((listener) => available(listener, currentTarget));
      }

      const first = currentTarget === start ? firstSelector : null;
      for (let i = first ?? 0; i < selectors.length; i++) {
        if (!chooseSelector && descriptor && (enabled || !includeAvailability)) break;
        const listener = selectors[i];
        if (i !== first && !matches(listener, currentTarget)) continue;
        descriptor ??= listener.descriptor;
        if (chooseSelector && (!choice || listener.compare(choice) > 0)) choice = listener;
        if (includeAvailability && !enabled) enabled = available(listener, currentTarget);
      }
      if (choice?.descriptor.checked != null)
        state = readChoice(choice, currentTarget, getQuery(), inactive);
      if (enabled || (descriptor && !includeAvailability)) break;
    }
    return descriptor ? { descriptor, state, enabled } : null;
  }

  // One short-lived reader per menu preparation. Rows may share a selector,
  // but their targets, arguments, state and availability are independent.
  createCommandStateReader() {
    const matches = createSelectorMatcher();
    return (commandName, options) => {
      const result = this.#readCommand(commandName, options, matches);
      return result && { state: result.state, enabled: result.enabled };
    };
  }

  /**
   * @public
   * @status experimental
   *
   * Read persistent choice state from the nearest scoped command registration.
   * This never dispatches the command or loads its implementation. A matching
   * handler without state shadows an ancestor's state as it does its label.
   *
   * @param {String} commandName - Command whose state should be read.
   * @param {Object} options
   * @param {Node|Window} options.target - Dispatch target.
   * @param {*} [options.detail] - Arguments that would be passed to the command.
   * @returns {Object|null} Frozen `{type, checked}` or null for an ordinary command.
   */
  getCommandState(commandName, { target, detail } = {}) {
    const result = this.#readCommand(commandName, { target, detail, includeAvailability: false });
    return result?.state ?? null;
  }

  /**
   * @public
   * @status experimental
   *
   * Return the display metadata and primary keybindings for one command at a
   * target. This is the shared presentation used by command pickers and modal
   * action lists. Keybindings follow static keymap precedence, as in menus and
   * tooltips; a handler may still decline a binding at runtime and fall through.
   *
   * @param {String} commandName - Command to describe.
   * @param {Object} options
   * @param {Element} [options.target] - Element from which the command would be dispatched.
   * @param {Element} [options.bindingTarget=options.target] - Element where displayed keybindings resolve.
   * @param {*} [options.detail] - Arguments used to evaluate the command's availability.
   * @returns {Object|null} The scoped command descriptor with `keystrokes` and Boolean `enabled`, or null when no registration matches the scope.
   */
  getCommandPresentation(commandName, options) {
    return this.#getCommandPresentation(commandName, options);
  }

  // Keep the keymap snapshot local to one presentation pass. Command state
  // and availability still use the current target and detail on every read.
  createCommandPresentationReader() {
    const keystrokesByTarget = new Map();
    const matches = createSelectorMatcher();
    return (commandName, options) =>
      this.#getCommandPresentation(commandName, options, keystrokesByTarget, matches);
  }

  #getCommandPresentation(
    commandName,
    { target, bindingTarget = target, detail },
    keystrokesByTarget,
    matches = createSelectorMatcher(),
  ) {
    const result = this.#readCommand(commandName, { target, detail }, matches);
    if (!result) return null;

    let keystrokes;
    if (keystrokesByTarget) {
      let byCommand = keystrokesByTarget.get(bindingTarget);
      if (!byCommand) {
        byCommand = commandKeystrokesForTarget(this.keymapManager, bindingTarget);
        keystrokesByTarget.set(bindingTarget, byCommand);
      }
      keystrokes = byCommand.get(commandName) ?? [];
    } else {
      keystrokes = keyBindingsForTarget(this.keymapManager, bindingTarget)
        .filter((binding) => binding.command === commandName)
        .map((binding) => binding.keystrokes);
    }
    return commandPresentation(result, keystrokes);
  }

  /**
   * @public
   * @status experimental
   *
   * Return presentation metadata for every effective command at a target.
   * Scope, choice state and availability share one matching pass. Keybindings
   * follow static keymap precedence. Disabled commands remain visible.
   *
   * @param {Object} options
   * @param {Element} [options.target] - Element from which commands would be dispatched.
   * @param {Element} [options.bindingTarget=options.target] - Element where displayed keybindings resolve.
   * @param {Function} [options.filter] - Synchronous, side-effect-free predicate on the first scoped descriptor of each name, before evaluating choice state and availability.
   * @returns {Array<Object>} One frozen descriptor per scoped command, each with Boolean `enabled` and frozen `keystrokes`.
   */
  getCommandPresentations({ target, bindingTarget = target, filter }) {
    const matches = createSelectorMatcher();
    let keystrokesByCommand;
    const presentations = [];
    this.#visitScopedCommands(
      target,
      (descriptor, inline, currentTarget, index) => {
        if (filter && !filter(descriptor)) return;
        const result = this.#readCommand(
          descriptor.name,
          { target },
          matches,
          currentTarget,
          index,
        );
        if (!result) return;
        keystrokesByCommand ??= commandKeystrokesForTarget(this.keymapManager, bindingTarget);
        presentations.push(
          commandPresentation(result, keystrokesByCommand.get(descriptor.name) ?? []),
        );
      },
      matches,
    );
    return Object.freeze(presentations);
  }

  /**
   * @category Dispatching Commands
   */

  /**
   * @public
   * @status public
   *
   * Simulate the dispatch of a command on a DOM node.
   *
   * This is useful for passing arguments to a command, as keymaps currently do not
   * support arguments; for example, add a new command with no arguments that
   * dispatches another command with arguments, and map the new command to a key binding.
   *
   * This can be useful for testing when you want to simulate the invocation of a
   * command on a detached DOM node. Otherwise, the DOM node in question needs to
   * be attached to the document so the event bubbles up to the root node to be
   * processed.
   *
   * @param {Node} target - The DOM node at which to start bubbling the command event.
   * @param {String} commandName - indicating the name of the command to dispatch.
   * @param {*} [detail] - Any value that will be assigned to the event's `.detail` property. Pass an object with multiple properties if you need multiple command arguments.
   * @returns {Promise<Array<*>>|null} Resolves to the listener results after all enabled matching handlers finish, or `null` when none is available. Rejected handler promises reject the returned promise; synchronous handler errors are thrown.
   */
  dispatch(target, commandName, detail) {
    const event = new CustomEvent(commandName, { bubbles: true, detail });
    Object.defineProperty(event, "target", { value: target });
    return this.handleCommandEvent(event);
  }

  /**
   * @category Event Subscription
   */

  /**
   * @public
   * @status public
   *
   * Invoke the given callback before dispatching a command event.
   *
   * @param {Function} callback - to be called before dispatching each command
   * @param {CustomEvent} callback.event - The Event that will be dispatched
   * @returns {Disposable} Removes the event subscription.
   */
  onWillDispatch(callback) {
    return this.emitter.on("will-dispatch", callback);
  }

  /**
   * @public
   * @status public
   *
   * Invoke the given callback after dispatching a command event.
   *
   * @param {Function} callback - to be called after dispatching each command
   * @param {CustomEvent} callback.event - The Event that was dispatched
   * @returns {Disposable} Removes the event subscription.
   */
  onDidDispatch(callback) {
    return this.emitter.on("did-dispatch", callback);
  }

  /**
   * @public
   * @status public
   *
   * Invoke the callback when command registrations are added, removed, cleared
   * or restored, or their availability is invalidated. Unlike dispatch subscriptions, this subscription survives
   * `clear()` and is disposed when the registry is destroyed.
   *
   * @param {Function} callback - Called after registrations change.
   * @param {Object} [callback.change] - A local availability change; absent for a global change.
   * @param {Node} [callback.change.target] - Only command targets within this subtree are affected.
   * @returns {Disposable} Removes the event subscription.
   */
  onDidChange(callback) {
    return this.changeEmitter.on("did-change", callback);
  }

  /**
   * @public
   * @status public
   *
   * Notify command surfaces that state used by `isAvailable` or `checked` changed.
   * Predicates are evaluated afresh on every query; this asks live presentations
   * such as the native application menu to refresh without a focus change.
   * @param {Object} [options] - Optional scope of a local state change.
   * @param {Node} [options.target] - The changed command subtree. Omit for domain-wide changes.
   * @returns {void}
   */
  invalidateAvailability({ target } = {}) {
    this.changeEmitter.emit("did-change", target ? Object.freeze({ target }) : undefined);
  }

  getSnapshot() {
    const snapshot = {};
    for (const commandName in this.selectorBasedListenersByCommandName) {
      const listeners = this.selectorBasedListenersByCommandName[commandName];
      snapshot[commandName] = listeners.slice();
    }
    return snapshot;
  }

  restoreSnapshot(snapshot) {
    this.selectorBasedListenersByCommandName = {};
    for (const commandName in snapshot) {
      const listeners = snapshot[commandName];
      this.selectorBasedListenersByCommandName[commandName] = listeners.slice();
    }
    this.changeEmitter.emit("did-change");
  }

  handleCommandEvent(event) {
    const element = commandEditorElement(event.target);
    const model = element?.getModelIfCreated();
    if (element && (!model || model.isDestroyed())) {
      event.abortKeyBinding?.();
      return null;
    }
    const targetWindow = commandTargetWindow(event.target);
    let propagationStopped = false;
    let immediatePropagationStopped = false;
    let matched = [];
    let hasChoiceState = false;
    let currentTarget = event.target;
    const scheduleChoiceRefresh = () => {
      if (hasChoiceState) {
        Promise.allSettled(matched).then(() =>
          this.invalidateAvailability({ target: event.target }),
        );
      }
    };

    const dispatchedEvent = new CustomEvent(event.type, {
      bubbles: true,
      detail: event.detail,
    });
    Object.defineProperty(dispatchedEvent, "eventPhase", {
      value: Event.BUBBLING_PHASE,
    });
    Object.defineProperty(dispatchedEvent, "currentTarget", {
      get() {
        return currentTarget;
      },
    });
    Object.defineProperty(dispatchedEvent, "target", { value: currentTarget });
    if (this.resolveContext)
      Object.defineProperty(dispatchedEvent, "context", {
        value: this.resolveContext(event),
      });
    Object.defineProperty(dispatchedEvent, "preventDefault", {
      value() {
        return event.preventDefault();
      },
    });
    Object.defineProperty(dispatchedEvent, "stopPropagation", {
      value() {
        event.stopPropagation();
        propagationStopped = true;
      },
    });
    Object.defineProperty(dispatchedEvent, "stopImmediatePropagation", {
      value() {
        event.stopImmediatePropagation();
        propagationStopped = true;
        immediatePropagationStopped = true;
      },
    });
    Object.defineProperty(dispatchedEvent, "abortKeyBinding", {
      value() {
        propagationStopped = true;
        immediatePropagationStopped = true;
        if (typeof event.abortKeyBinding === "function") {
          event.abortKeyBinding();
        }
      },
    });

    for (const key of Object.keys(event)) {
      if (!(key in dispatchedEvent)) {
        dispatchedEvent[key] = event[key];
      }
    }

    const dispatchToListeners = () => {
      this.emitter.emit("will-dispatch", dispatchedEvent);
      let availability;
      let disabledMatch = false;

      for (currentTarget of commandTargetPath(event.target, targetWindow)) {
        const commandInlineListeners = this.inlineListenersByCommandName[event.type]
          ? this.inlineListenersByCommandName[event.type].get(currentTarget)
          : null;
        let listeners = commandInlineListeners || [];
        if (currentTarget.webkitMatchesSelector != null) {
          const selectorBasedListeners = (
            this.selectorBasedListenersByCommandName[event.type] || []
          )
            .filter((listener) => listener.matchesTarget(currentTarget))
            .sort((a, b) => a.compare(b));
          listeners = selectorBasedListeners.concat(listeners);
        }

        // Call inline listeners first in reverse registration order,
        // and selector-based listeners by specificity and reverse
        // registration order.
        for (let i = listeners.length - 1; i >= 0; i--) {
          const listener = listeners[i];
          if (immediatePropagationStopped) {
            break;
          }
          // A will-dispatch subscriber or a previous handler can replace the
          // editor. Never deliver the rest of the command to its successor.
          if (element && (model.isDestroyed() || element.getModelIfCreated() !== model)) {
            disabledMatch = true;
            propagationStopped = true;
            break;
          }
          if (
            listener.isAvailable &&
            !isListenerAvailable(
              listener,
              currentTarget,
              (availability ??= createAvailabilityQuery(
                this,
                event.target,
                event.type,
                event.detail,
                () => dispatchedEvent.context,
              )),
            )
          ) {
            disabledMatch = true;
            continue;
          }
          hasChoiceState ||= listener.descriptor.checked != null;
          try {
            matched.push(listener.didDispatch.call(currentTarget, dispatchedEvent));
          } catch (error) {
            scheduleChoiceRefresh();
            throw error;
          }
        }

        if (propagationStopped) {
          break;
        }
      }

      this.emitter.emit("did-dispatch", dispatchedEvent);
      if (matched.length === 0) {
        if (disabledMatch) event.abortKeyBinding?.();
        return null;
      }
      const result = Promise.all(matched);
      // Ordinary editing commands do not rebuild command surfaces. A choice
      // command refreshes after all matched handlers settle, including failures.
      scheduleChoiceRefresh();
      // Native DOM dispatch ignores a listener's return value. Observe the
      // rejection here while returning the original Promise to programmatic
      // callers, which can still await and handle the same failure.
      result.catch(() => {});
      return result;
    };

    return dispatchToListeners();
  }

  commandRegistered(commandName) {
    if (this.rootNodes.size && !this.registeredCommands[commandName]) {
      for (const root of this.rootNodes) {
        root.addEventListener(commandName, this.handleCommandEvent, { capture: true });
      }
      return (this.registeredCommands[commandName] = true);
    }
  }
};

function matchesSelector(listener, element) {
  return listener.matchesTarget(element);
}

function createSelectorMatcher() {
  const byElement = new Map();
  return (listener, element) => {
    if (!element.webkitMatchesSelector) return false;
    let selectors = byElement.get(element);
    if (!selectors) {
      selectors = new Map();
      byElement.set(element, selectors);
    }
    if (!selectors.has(listener.selector)) {
      selectors.set(listener.selector, listener.matchesTarget(element));
    }
    return selectors.get(listener.selector);
  };
}

function commandKeystrokesForTarget(keymapManager, bindingTarget) {
  const byCommand = new Map();
  for (const { command, keystrokes } of keyBindingsForTarget(keymapManager, bindingTarget)) {
    const bindings = byCommand.get(command);
    if (bindings) bindings.push(keystrokes);
    else byCommand.set(command, [keystrokes]);
  }
  return byCommand;
}

// Commands bubble through the target's document, then its own window. Detached
// targets follow the same route without crossing into the registry's window.
function* commandTargetPath(target, targetWindow = commandTargetWindow(target)) {
  if (!target) return;
  let currentTarget = target;
  while (true) {
    yield currentTarget;
    if (currentTarget === targetWindow) return;
    currentTarget = currentTarget.parentNode || targetWindow;
  }
}

function commandTargetWindow(target) {
  return (
    target?.ownerDocument?.defaultView ??
    target?.defaultView ??
    (target?.window === target ? target : window)
  );
}

// type Listener = {
//   descriptor: CommandDescriptor,
//   extractDidDispatch: (e: CustomEvent) => void,
// };
class SelectorBasedListener {
  constructor(selector, commandName, listener) {
    this.selector = selector;
    this.didDispatch = extractDidDispatch(listener);
    this.isAvailable = listener.isAvailable;
    this.metadata = extractMetadata(listener);
    this.descriptor = descriptorFromMetadata(commandName, this.metadata);
    this.specificity = calculateSpecificity(this.selector);
    this.sequenceNumber = SequenceCount++;
  }

  compare(other) {
    return this.specificity - other.specificity || this.sequenceNumber - other.sequenceNumber;
  }

  matchesTarget(target) {
    return target.webkitMatchesSelector && target.webkitMatchesSelector(this.selector);
  }
}

class InlineListener {
  constructor(commandName, listener) {
    this.didDispatch = extractDidDispatch(listener);
    this.isAvailable = listener.isAvailable;
    this.descriptor = extractDescriptor(commandName, listener);
  }
}

// type CommandDescriptor = {
//   name: string,
//   displayName: string,
// };
function extractDescriptor(name, listener) {
  return descriptorFromMetadata(name, extractMetadata(listener));
}

function commandPresentation({ descriptor, state, enabled }, keystrokes) {
  const { checked: _checked, ...metadata } = descriptor;
  if (metadata.type === "checkbox" || metadata.type === "radio") delete metadata.type;
  return Object.freeze({
    ...metadata,
    ...state,
    enabled,
    keystrokes: Object.freeze(keystrokes),
  });
}

function descriptorFromMetadata(name, metadata) {
  return { ...metadata, name, displayName: metadata.displayName || formatCommandName(name) };
}

function extractMetadata(listener) {
  // A listener can inherit presentation metadata from its registration prototype.
  const metadata = {};
  for (const key in listener) {
    if (key !== "didDispatch" && key !== "isAvailable" && key !== "name" && key !== "__proto__")
      metadata[key] = listener[key];
  }
  return metadata;
}

function createAvailabilityQuery(registry, target, commandName, detail, resolveContext) {
  const event = Object.freeze({ target, type: commandName, detail: detail ?? null });
  let resolved = false;
  let context;
  let error;
  return {
    target,
    detail: event.detail,
    get context() {
      if (!resolved) {
        resolved = true;
        try {
          context = resolveContext ? resolveContext() : registry.resolveContext?.(event);
        } catch (failure) {
          error = failure;
        }
      }
      if (error) throw error;
      return context;
    },
  };
}

function listenerQuery(currentTarget, query) {
  return Object.freeze({
    target: query.target,
    currentTarget,
    detail: query.detail,
    get context() {
      return query.context;
    },
  });
}

function readChoice(listener, currentTarget, query, inactive) {
  const { descriptor } = listener;
  const type = descriptor.type === "radio" ? "radio" : "checkbox";
  if (inactive) return Object.freeze({ type, checked: false });
  try {
    const checked =
      typeof descriptor.checked === "function"
        ? descriptor.checked.call(currentTarget, listenerQuery(currentTarget, query))
        : descriptor.checked;
    if (typeof checked !== "boolean" && !(type === "checkbox" && checked === "mixed")) {
      if (typeof checked?.then === "function") Promise.resolve(checked).catch(() => {});
      throw new TypeError(
        "Command checked must return a Boolean, or 'mixed' for a checkbox, synchronously.",
      );
    }
    return Object.freeze({ type, checked });
  } catch (error) {
    if (!listener.reportedStateError) {
      listener.reportedStateError = true;
      console.error(`Unable to evaluate command '${descriptor.name}' choice state`, error);
    }
    return Object.freeze({ type, checked: false });
  }
}

function isListenerAvailable(listener, currentTarget, query) {
  if (!listener.isAvailable) return true;
  try {
    const result = listener.isAvailable.call(currentTarget, listenerQuery(currentTarget, query));
    if (typeof result !== "boolean") {
      if (typeof result?.then === "function") Promise.resolve(result).catch(() => {});
      throw new TypeError("Command isAvailable must return a Boolean synchronously.");
    }
    return result;
  } catch (error) {
    if (!listener.reportedAvailabilityError) {
      listener.reportedAvailabilityError = true;
      console.error(`Unable to evaluate command '${listener.descriptor.name}' availability`, error);
    }
    return false;
  }
}

function extractDidDispatch(listener) {
  return typeof listener === "function" ? listener : listener.didDispatch;
}
