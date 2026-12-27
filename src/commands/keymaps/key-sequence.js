"use strict";

const { characterForKeyboardEvent, isBareModifier, isKeyup } = require("./keymap-helpers");
const PartialKeyupMatcher = require("./partial-keyup-matcher");
const { dispatchExact } = require("./binding-resolver");

module.exports = class KeySequence {
  #manager;
  #document;
  #disabled = [];
  #dispatched = false;
  #handling = 0;
  events = [];
  strokes = [];
  partials = null;
  timeout = null;
  releases = new PartialKeyupMatcher();

  constructor(manager) {
    this.#manager = manager;
  }

  reset() {
    this.cancel();
    this.clearQueue();
    this.releases.clear();
    this.#document = null;
  }

  cancel() {
    if (this.timeout != null) clearTimeout(this.timeout);
    this.timeout = null;
    this.partials = null;
  }

  clearQueue() {
    this.events = [];
    this.strokes = [];
    this.#disabled = [];
    this.#dispatched = false;
  }

  removeBindings(removed) {
    this.releases.removeBindings(removed);
    if (!this.partials) return;
    this.partials = this.partials.filter((binding) => !removed.has(binding));
    if (this.partials.length || this.#handling) return;

    // A dispatched press (Ctrl+Tab) must not be replayed as a new shortcut.
    // An ambiguous prefix can still represent native text or a shorter binding.
    if (!this.#dispatched) return this.terminate(true);
    this.cancel();
    this.clearQueue();
  }

  handle(event, options) {
    const manager = this.#manager;
    const document = manager.documentContext ?? event.target?.ownerDocument ?? globalThis.document;
    if (this.#document && this.#document !== document) this.reset();
    this.#document = document;
    // Chromium marks IME composition with 229, including some dead keys.
    if (event.keyCode === 229 && event.key !== "Dead") return;
    const stroke = manager.keystrokeForKeyboardEvent(event);
    if (event.type === "keydown" && this.strokes.length && isBareModifier(stroke)) {
      event.preventDefault();
      return;
    }
    const target =
      event.target === document.body
        ? (manager.defaultTargetForDocument(document) ?? event.target)
        : event.target;
    this.strokes.push(stroke);
    this.events.push(event);
    this.#handling++;
    try {
      return this.#match(event, stroke, target, options);
    } finally {
      this.#handling--;
    }
  }

  #match(event, stroke, target, { replay, disabledBindings }) {
    const manager = this.#manager;
    const registrations = manager.keyBindings;
    const queue = this.events;
    const candidates = manager.findMatchCandidates(this.strokes, disabledBindings);
    let partials = manager.findPartialMatches(candidates.partialMatchCandidates, target);
    let exact = candidates.exactMatchCandidates;
    if (this.#dispatched && this.partials) {
      // Only a release that belonged to the original press may finish it.
      // A replacement registration cannot inherit an already held key.
      const previous = new Set(this.partials);
      partials = partials.filter((binding) => previous.has(binding));
      exact = exact.filter((binding) => previous.has(binding));
    }
    if (this.partials) {
      // Ignore failed longer bindings if the prefix has to be replayed.
      const live = new Set([...partials, ...exact]);
      for (const binding of this.partials) {
        if (!live.has(binding)) this.#disabled.push(binding);
      }
    }
    if (isKeyup(stroke)) {
      const completed = this.releases.getMatches(stroke);
      if (completed.length) exact = [...new Set([...exact, ...completed])];
    }

    // An exact press can fire immediately if only releases are outstanding.
    const keyups = candidates.pendingKeyupMatchCandidates;
    const waitForKeydown = partials.some((binding) => !keyups.includes(binding));
    const result = dispatchExact(manager, exact, target, event, waitForKeydown);
    if (queue !== this.events) return;
    const active = (binding) => manager.keyBindings.includes(binding);
    if (registrations !== manager.keyBindings) partials = partials.filter(active);
    if (result.binding) {
      this.#dispatched = true;
      this.#disabled.push(result.binding);
      for (const binding of partials) {
        if (keyups.includes(binding)) this.releases.addPendingMatch(binding, target);
      }
    }
    const notifiedPartial = !result.binding && !result.native && partials.length > 0;
    this.#notify(event, target, result, partials);
    if (queue !== this.events) return;
    // Both command dispatch and match observers can synchronously unregister
    // bindings. Never resurrect a removed partial after notifying listeners.
    if (registrations !== manager.keyBindings) partials = partials.filter(active);
    if (partials.length && !result.native) {
      const timed =
        !replay &&
        (this.timeout != null || result.matched || characterForKeyboardEvent(queue[0]) != null);
      return this.#waitForSuffix(partials, timed);
    }
    if (notifiedPartial && !partials.length) {
      this.partials = [];
      return this.terminate(true);
    }
    if (!result.binding && !partials.length && this.partials) return this.terminate();
    this.cancel();
    this.clearQueue();
  }

  #notify(event, target, result, partials) {
    const manager = this.#manager;
    const details = {
      keystrokes: this.strokes.join(" "),
      eventType: event.type,
      keyboardEventTarget: target,
    };
    if (result.binding) {
      manager.emitter.emit("did-match-binding", { ...details, binding: result.binding });
    } else if (partials.length && !result.native) {
      event.preventDefault();
      manager.emitter.emit("did-partially-match-binding", {
        ...details,
        partiallyMatchedBindings: partials,
      });
    } else if (!partials.length) {
      manager.emitter.emit("did-fail-to-match-binding", details);
      if (event.defaultPrevented && event.type === "keydown") manager.simulateTextInput(event);
    }
  }

  #waitForSuffix(partials, timed) {
    this.cancel();
    this.partials = partials;
    if (timed) {
      this.timeout = setTimeout(() => this.terminate(true), this.#manager.partialMatchTimeout);
      return this.timeout;
    }
  }

  // Replay can expose another shorter prefix. A timeout drains that prefix
  // immediately, but a fresh key may start a new sequence of its own.
  terminate(fromTimeout = false) {
    while (this.partials) {
      let disabledBindings = this.partials.concat(this.#disabled);
      const events = this.events;
      this.cancel();
      this.clearQueue();
      for (const event of events) {
        this.#manager.handleKeyboardEvent(event, { replay: true, disabledBindings });
        if (!this.partials) disabledBindings = null;
      }
      if (!fromTimeout) break;
    }
  }
};
