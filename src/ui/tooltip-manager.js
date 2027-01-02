const {
  keyBindingLabelForCommand,
  resolveKeyBindingTarget,
} = require("../commands/presentation/key-bindings");
const { formatKeystroke } = require("../commands/presentation/labels");
const { Disposable, CompositeDisposable } = require("@lumine-code/event-kit");
let Tooltip = null;

// Most hover targets in a window are never visited. Wait until the first
// enter or an explicit lookup to construct their observers and rendering UI.
class TooltipRegistration {
  constructor(manager, target, options) {
    this.manager = manager;
    this.target = target;
    this.options = options;
    if (
      options.trigger === "hover" &&
      target.nodeType === 1 &&
      !target.hasAttribute("title") &&
      !options.viewport
    ) {
      this.enter = (event) => this.getTooltip().enter(event);
      target.addEventListener("mouseenter", this.enter);
    } else {
      // Manual tooltips show immediately. Preserve native title suppression
      // and the setup callbacks of custom viewports at registration time.
      this.getTooltip();
    }
  }

  getTooltip() {
    if (!this.tooltip) {
      const { manager, target, options } = this;
      Tooltip ??= require("./tooltip");
      this.tooltip = new Tooltip(
        target,
        { ...options, isSuppressed: () => manager.suspensions.has(target.ownerDocument) },
        manager.viewRegistry,
      );
      if (this.enter) target.removeEventListener("mouseenter", this.enter);
      this.enter = null;
    }
    return this.tooltip;
  }

  cancel() {
    this.tooltip?.cancel();
  }

  destroy() {
    if (this.enter) this.target.removeEventListener("mouseenter", this.enter);
    this.tooltip?.destroy();
  }
}

/**
 * @public
 * @status essential
 *
 * Associates tooltips with HTML elements.
 *
 * You can get the `TooltipManager` via `lumine.tooltips`.
 *
 * ## Examples
 *
 * The essence of displaying a tooltip
 *
 * ```js
 * // display it
 * const disposable = lumine.tooltips.add(div, {title: 'This is a tooltip'})
 *
 * // remove it
 * disposable.dispose()
 * ```
 *
 * In practice there are usually multiple tooltips. So we add them to a
 * CompositeDisposable
 *
 * ```js
 * const {CompositeDisposable} = require('lumine')
 * const subscriptions = new CompositeDisposable()
 *
 * const div1 = document.createElement('div')
 * const div2 = document.createElement('div')
 * subscriptions.add(lumine.tooltips.add(div1, {title: 'This is a tooltip'}))
 * subscriptions.add(lumine.tooltips.add(div2, {title: 'Another tooltip'}))
 *
 * // remove them all
 * subscriptions.dispose()
 * ```
 *
 * You can display a key binding in the tooltip as well with the
 * `keyBindingCommand` option.
 *
 * ```js
 * disposable = lumine.tooltips.add(this.caseOptionButton, {
 *   title: 'Match Case',
 *   keyBindingCommand: 'search-panel:toggle-case-option',
 *   keyBindingTarget: this.findEditor.element
 * })
 * ```
 *
 * To display several tooltip entries together, use `addComposite`.
 *
 * ```js
 * disposable = lumine.tooltips.addComposite(this.modeIndicator, [
 *   {title: 'Column selection'},
 *   {
 *     title: 'Toggle sticky mode',
 *     keyBindingExtra: 'LMB',
 *     keyBindingCommand: 'column-selection:sticky'
 *   },
 *   {
 *     title: 'Toggle picker mode',
 *     keyBindingExtra: 'RMB',
 *     keyBindingCommand: 'column-selection:picker'
 *   }
 * ])
 * ```
 */
module.exports = class TooltipManager {
  constructor({ keymapManager, viewRegistry }) {
    this.defaults = {
      trigger: "hover",
      container: "body",
      html: true,
      placement: "auto top",
      viewportPadding: 2,
    };

    this.hoverDefaults = {
      delay: { show: 1000, hide: 100 },
    };

    this.keymapManager = keymapManager;
    this.viewRegistry = viewRegistry;
    this.tooltips = new Map();
    this.temporary = new Map();
    this.suspensions = new Map();
    this.tooltipCancellationEvents = ["click", "contextmenu", "auxclick"];
    this.boundPointerAction = (event) => this.cancelTooltipsForPointerAction(event);
    this.windows = new Map();
    this.attachWindow(window);
  }

  /** @private A document owns cancellation and resize events for its tooltips. */
  attachWindow(window) {
    if (this.windows.has(window)) return new Disposable();
    const hide = () => {
      this.temporary.get(window.document)?.dispose();
      for (const [target, tooltips] of this.tooltips)
        if (target.ownerDocument === window.document)
          for (const tooltip of tooltips) tooltip.cancel();
    };
    for (const event of this.tooltipCancellationEvents)
      window.addEventListener(event, this.boundPointerAction, true);
    window.addEventListener("resize", hide);
    window.addEventListener("blur", hide);
    const disposable = new Disposable(() => {
      hide();
      for (const event of this.tooltipCancellationEvents)
        window.removeEventListener(event, this.boundPointerAction, true);
      window.removeEventListener("resize", hide);
      window.removeEventListener("blur", hide);
      this.suspensions.delete(window.document);
      this.windows.delete(window);
    });
    this.windows.set(window, disposable);
    return disposable;
  }

  /** @private Suppress tooltips in a document until the menu closes. */
  suspend(document = globalThis.document) {
    this.temporary.get(document)?.dispose();
    let suspensions = this.suspensions.get(document);
    if (!suspensions) {
      suspensions = new Set();
      this.suspensions.set(document, suspensions);
    }
    const token = {};
    suspensions.add(token);
    for (const [target, tooltips] of this.tooltips) {
      if (target.ownerDocument !== document) continue;
      for (const tooltip of tooltips) tooltip.cancel();
    }
    return new Disposable(() => {
      suspensions.delete(token);
      if (suspensions.size === 0 && this.suspensions.get(document) === suspensions) {
        this.suspensions.delete(document);
      }
    });
  }

  /**
   * @public
   * @status essential
   *
   * Add a tooltip to the given element.
   *
   * @param {HTMLElement} target - An `HTMLElement`
   * @param {Object} [options] - An object with one or more of the following options:
   * @param {String|Function} [options.title] - A `String` or `Function` to use for the text in the tip. If a function is passed, `this` will be set to the `target` element. This option is mutually exclusive with the `item` option.
   * @param {Boolean} [options.html] - A `Boolean` affecting the interpretation of the `title` option. If `true` (the default), the `title` string will be interpreted as HTML. Otherwise it will be interpreted as plain text.
   * @param {Object|Element} [options.item] - A view (object with an `.element` property) or a DOM element containing custom content for the tooltip. This option is mutually exclusive with the `title` option.
   * @param {String} [options.class] - A `String` with a class to apply to the tooltip element to enable custom styling.
   * @param {String|Function} [options.placement] - A `String` or `Function` returning a string to indicate the position of the tooltip relative to `element`. Can be `'top'`, `'bottom'`, `'left'`, `'right'`, or `'auto'`. When `'auto'` is specified, it will dynamically reorient the tooltip. For example, if placement is `'auto left'`, the tooltip will display to the left when possible, otherwise it will display right. When a function is used to determine the placement, it is called with the tooltip DOM node as its first argument and the triggering element DOM node as its second. The `this` context is set to the tooltip instance.
   * @param {String} [options.trigger] - A `String` indicating how the tooltip should be displayed. Use `hover` (default), `click`, `focus`, or `manual`. A manual tooltip appears immediately; a click hides it and disposal removes it.
   * @param {Object|Number} [options.delay] - An object specifying the show and hide delay in milliseconds. Defaults to `{show: 1000, hide: 100}` if the `trigger` is `hover` and otherwise defaults to `0` for both values.
   * @param {String} [options.keyBindingCommand] - A `String` containing a command name. If you specify this option and a key binding exists that matches the command, it will be appended to the title or rendered alone if no title is specified.
   * @param {HTMLElement|Function} [options.keyBindingTarget] - An `HTMLElement` on which to look up the key binding, or a function evaluated when the tooltip opens with the triggering element as `this` and its first argument. An explicit `null` or a function returning `null` suppresses a scoped binding. If this option is not supplied, the first of all matching key bindings for the given command will be rendered.
   * @param {String} [options.keyBindingExtra] - A `String` rendered as an additional key binding before the command's resolved binding. Use this for interactions that are not represented in the keymap, such as `LMB` or `RMB`. The value accepts `+` separators and `cmdorctrl`, which is resolved for the current platform (for example, `cmdorctrl+RMB`).
   * @returns {Disposable} on which `.dispose()` can be called to remove the tooltip.
   */
  add(target, options) {
    if (target.jquery) {
      const disposable = new CompositeDisposable();
      for (let i = 0; i < target.length; i++) {
        disposable.add(this.add(target[i], options));
      }
      return disposable;
    }

    return this.addTooltip(target, this.getTooltipOptions(options));
  }

  /**
   * @public
   * @status extended
   *
   * Show brief plain-text feedback next to a control after an action.
   * A new message replaces the previous one in the same window.
   *
   * @param {HTMLElement} target - Control that triggered the action.
   * @param {String} message - Feedback such as "Copied".
   * @param {Object} [options] - Presentation options.
   * @param {String} [options.class] - Extra classes for the tooltip.
   * @param {Number} [options.duration=1500] - Time in milliseconds before dismissal.
   * @returns {Disposable} Dismiss the message early when the view is removed.
   */
  showTemporary(target, message, { class: className, duration = 1500 } = {}) {
    const document = target.ownerDocument;
    const owner = document.defaultView;
    this.temporary.get(document)?.dispose();
    if (!owner || this.suspensions.has(document)) return new Disposable();
    for (const registration of this.tooltips.get(target) ?? []) registration.cancel();
    // A native title has priority over a title option. A text node in an
    // item gives feedback its own content and preserves the original title.
    const item = document.createElement("span");
    item.textContent = message;
    const tip = this.add(target, { item, trigger: "manual", class: className });
    const events = new owner.AbortController();
    const dismiss = () => feedback.dispose();
    const feedback = new Disposable(() => {
      owner.clearTimeout(timer);
      events.abort();
      this.temporary.delete(document);
      tip.dispose();
    });
    this.temporary.set(document, feedback);
    const timer = owner.setTimeout(dismiss, duration);
    document.addEventListener("focusin", dismiss, { signal: events.signal });
    document.addEventListener("input", dismiss, { signal: events.signal });
    return feedback;
  }

  /**
   * @public
   * @status essential
   *
   * Add several tooltip entries that are displayed together.
   *
   * @param {HTMLElement} target - An `HTMLElement`
   * @param {Array<Object>} entries - An `Array` of option objects accepted by {@link #add}. Entries are rendered on separate lines. Display options, such as `placement` and `delay`, are taken from the first entry.
   * @returns {Disposable} on which `.dispose()` can be called to remove the composite tooltip.
   */
  addComposite(target, entries) {
    if (target.jquery) {
      const disposable = new CompositeDisposable();
      for (let i = 0; i < target.length; i++) {
        disposable.add(this.addComposite(target[i], entries));
      }
      return disposable;
    }

    if (!Array.isArray(entries) || entries.length === 0) {
      throw new Error("`entries` must be a non-empty array of tooltip options.");
    }
    if (entries.some((entry) => entry.item != null)) {
      throw new Error("Composite tooltips do not support the `item` option.");
    }

    const options = entries.map((entry) => this.getTooltipOptions(entry));
    const titles = options.map((option) => ({
      title: option.title,
      hasKeyBinding: option.keyBindingCommand != null || option.keyBindingExtra != null,
    }));
    const compositeOptions = options[0];
    compositeOptions.title = function () {
      const items = titles
        .map(({ title, hasKeyBinding }) => {
          const content = typeof title === "function" ? title.call(this) : title;
          const className = hasKeyBinding
            ? "tooltip-composite-item has-key-binding"
            : "tooltip-composite-item";
          return content && `<div class="${className}">${content}</div>`;
        })
        .filter(Boolean)
        .join("");
      return items && `<div class="tooltip-composite">${items}</div>`;
    };

    return this.addTooltip(target, compositeOptions);
  }

  getTooltipOptions(options) {
    options = { ...options };
    const { keyBindingCommand, keyBindingExtra, keyBindingTarget } = options;

    if (keyBindingCommand != null || keyBindingExtra != null) {
      const keymapManager = this.keymapManager;
      const baseTitle = options.title;
      const plainTitle = options.html === false;
      options.title = function () {
        const base = typeof baseTitle === "function" ? baseTitle.call(this) : baseTitle;
        const target = resolveKeyBindingTarget(keyBindingTarget, this);
        const keyBindings = [
          keyBindingExtra != null && getKeyBindingExtraLabel(keyBindingExtra),
          keyBindingCommand != null &&
            (keyBindingTarget === undefined || target != null) &&
            getKeyBinding(keymapManager, keyBindingCommand, target),
        ].filter(Boolean);
        const keyBindingGroup = keyBindings.length
          ? `<span class="key-bindings">${keyBindings.join(" ")}</span>`
          : null;
        return [plainTitle ? escapeText(base ?? "") : base, keyBindingGroup]
          .filter(Boolean)
          .join(" ");
      };
      if (plainTitle) options.html = true;
    }

    delete options.selector;
    for (const key of Object.keys(this.defaults)) {
      if (options[key] === undefined) options[key] = this.defaults[key];
    }
    if (options.trigger === "hover" && options.delay === undefined)
      options.delay = this.hoverDefaults.delay;

    return options;
  }

  addTooltip(target, options) {
    const registration = new TooltipRegistration(this, target, options);

    if (!this.tooltips.has(target)) {
      this.tooltips.set(target, []);
    }
    this.tooltips.get(target).push(registration);

    const disposable = new Disposable(() => {
      registration.tooltip?.leave({ currentTarget: target });
      registration.tooltip?.hide();
      registration.destroy();

      if (this.tooltips.has(target)) {
        const tooltipsForTarget = this.tooltips.get(target);
        const index = tooltipsForTarget.indexOf(registration);
        if (index !== -1) {
          tooltipsForTarget.splice(index, 1);
        }
        if (tooltipsForTarget.length === 0) {
          this.tooltips.delete(target);
        }
      }
    });

    return disposable;
  }

  /**
   * @public
   * @status extended
   *
   * Find the tooltips that have been applied to the given element.
   *
   * @param {HTMLElement} target - The `HTMLElement` to find tooltips on.
   * @returns {Array<Object>} of `Tooltip` objects that match the `target`.
   */
  findTooltips(target) {
    if (this.tooltips.has(target)) {
      return this.tooltips.get(target).map((registration) => registration.getTooltip());
    } else {
      return [];
    }
  }

  cancelTooltipsForPointerAction(event) {
    this.temporary.get(event.target?.ownerDocument)?.dispose();
    for (const [target, tooltips] of this.tooltips) {
      if (target.ownerDocument !== event.target?.ownerDocument) continue;
      for (const { tooltip } of tooltips) {
        if (!tooltip) continue;
        const clickTriggered = tooltip.options.trigger.split(/\s+/).includes("click");
        const clickedTrigger =
          event.target === target ||
          Boolean(event.target?.nodeType && target.contains(event.target));
        // A click-triggered tooltip owns the ordinary click on its trigger: the
        // target's toggle handler either opens it for the first time or closes
        // it. RMB/contextmenu and auxclick are still cancellation actions.
        if (event.type === "click" && clickTriggered && clickedTrigger) continue;
        tooltip.cancel();
      }
    }
  }

  destroy() {
    for (const feedback of this.temporary.values()) feedback.dispose();
    for (const disposable of this.windows.values()) disposable.dispose();
    for (const tooltips of this.tooltips.values()) {
      for (const tooltip of tooltips) {
        tooltip.cancel();
        tooltip.destroy();
      }
    }
    this.tooltips.clear();
    this.suspensions.clear();
  }
};

function getKeyBinding(keymapManager, command, target) {
  const label = keyBindingLabelForCommand(keymapManager, command, target);
  if (label) return getKeyBindingLabel(label);
}

function escapeText(text) {
  return String(text).replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

function getKeyBindingLabel(label) {
  return `<span class="keystroke">${escapeText(label)}</span>`;
}

function getKeyBindingExtraLabel(label) {
  const keystroke = label
    .replace(/\+/g, "-")
    .replace(/\b(cmdorctrl|cmd|ctrl|alt|option|shift)\b/gi, (modifier) => modifier.toLowerCase());
  return getKeyBindingLabel(formatKeystroke(keystroke));
}
