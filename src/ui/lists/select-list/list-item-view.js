"use strict";

const { createTwoLineItem } = require("./select-list-helpers");

const EVENTS = ["mousedown", "mouseup", "click", "contextmenu"];

// Keep the owner's lifetime on the mounted row. Writing it onto a reusable
// DOM element would overwrite the outgoing owner before update can release it.
module.exports = class ListItemView {
  #props;

  static render(result) {
    if (result?.nodeType === 1 && result.ownerDocument) return { element: result };
    if (result?.element?.nodeType === 1 && result.element.ownerDocument) {
      if (result.destroy != null && typeof result.destroy !== "function")
        throw new TypeError("A custom row view destroy property must be a function.");
      return { element: result.element, view: result };
    }
    const element = createTwoLineItem(result);
    const decoration = result.didRender?.(element);
    if (decoration != null && typeof decoration.dispose !== "function")
      throw new TypeError("renderItem.didRender must return a Disposable or nothing.");
    return { element, decoration };
  }

  constructor(props) {
    this.#attach(props);
  }

  #attach(props) {
    this.#props = props;
    this.element = props.element;
    this.element.classList.toggle("selected", props.selected);
    for (const event of EVENTS) this.element.addEventListener(event, this);
  }

  #release(next) {
    const current = this.#props;
    if (!current) return;
    this.#props = null;
    for (const event of EVENTS) this.element.removeEventListener(event, this);
    if (current.view !== next?.view) current.view?.destroy?.();
    if (current.decoration !== next?.decoration) current.decoration?.dispose();
  }

  handleEvent(event) {
    const props = this.#props;
    if (!props) return;
    if (event.type === "contextmenu") {
      if (!props.oncontextmenu()) return;
      event.stopPropagation();
    }
    event.preventDefault();
    if (event.type === "mousedown" && event.button === 1) props.onmiddleclick();
    if (event.type === "click") props.onclick(event);
  }

  update(props) {
    const previous = this.element;
    const parent = previous.parentNode;
    const next = previous.nextSibling;
    try {
      this.#release(props);
    } finally {
      // A custom view's destroy method may have removed the element itself.
      if (parent) {
        if (previous.parentNode !== parent)
          parent.insertBefore(props.element, next?.parentNode === parent ? next : null);
        else if (previous !== props.element) parent.replaceChild(props.element, previous);
      }
      this.#attach(props);
    }
  }

  destroy() {
    if (!this.#props) return;
    try {
      this.#release();
    } finally {
      this.element.remove();
    }
  }

  scrollIntoViewIfNeeded() {
    if (this.#props?.selected) this.element.scrollIntoViewIfNeeded(false);
  }
};
