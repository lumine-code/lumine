"use strict";

const ListGeometry = require("./list-geometry");
const DOMWheelScroll = require("../scroll/dom-wheel-scroll");

// A view owns its data, commands and row content. This controller owns only
// the children of a dedicated list body. mount() returns an element or a
// {element, destroy} handle. The body can sit below a toolbar or a table head.
module.exports = class ListViewport {
  constructor(
    port,
    body,
    {
      mount,
      key = (item) => item,
      estimate = 26,
      margin = 8,
      threshold = 200,
      afterRender,
      spacer,
      pinned,
      onAnchorChange,
    },
  ) {
    this.port = port;
    this.body = body;
    this.mount = mount;
    this.key = key;
    this.estimate = estimate;
    this.margin = margin;
    this.threshold = threshold;
    this.afterRender = afterRender;
    this.spacer = spacer;
    this.pinned = pinned;
    this.onAnchorChange = onAnchorChange;
    this.mounted = new Map();
    this.byElement = new WeakMap();
    this.gaps = [];
    this.items = [];
    this.positions = new Map();
    this.geometry = new ListGeometry(0, estimate);
    this.previousAnchor = port.style.overflowAnchor;
    port.style.overflowAnchor = "none";
    this.listeners = new AbortController();
    const { signal } = this.listeners;
    this.refresh = () => this.update();
    port.addEventListener("scroll", this.refresh, { passive: true, signal });
    port.addEventListener(
      "dragstart",
      (e) => {
        this.dragged = this.rowFor(e.target);
      },
      { capture: true, signal },
    );
    port.addEventListener(
      "dragend",
      () => {
        this.dragged = null;
      },
      { capture: true, signal },
    );
    this.observe();
  }

  observe() {
    const owner = this.port.ownerDocument.defaultView;
    if (!owner || this.owner === owner) return;
    this.owner = owner;
    this.observer?.disconnect();
    this.observer = new owner.ResizeObserver((entries) => {
      if (this.disposed || this.owner !== owner) return;
      const top = this.port.scrollTop;
      const anchor = top > 0 ? this.geometry.anchor(top - this.origin) : null;
      let changed = false;
      for (const entry of entries) {
        const index = this.byElement.get(entry.target);
        if (index != null && this.mounted.get(index)?.element === entry.target)
          changed = this.geometry.measure(index, entry.borderBoxSize[0].blockSize) || changed;
      }
      this.#applyMeasurements(changed, top, anchor);
    });
    this.observer.observe(this.port);
    for (const { element } of this.mounted.values())
      this.observer.observe(element, { box: "border-box" });
  }

  rowFor(element) {
    while (element && element !== this.body) {
      if (this.byElement.has(element)) return element;
      element = element.parentElement;
    }
  }

  get origin() {
    if (this.port === this.body) return 0;
    return (
      this.body.getBoundingClientRect().top -
      this.port.getBoundingClientRect().top -
      this.port.clientTop +
      this.port.scrollTop
    );
  }

  indexOf(item) {
    return this.positions.get(this.key(item)) ?? -1;
  }

  // Adopt freshly measured heights for the current row order. A font or
  // theme change can invalidate off-screen heights too, even with stable keys.
  setGeometry(geometry) {
    if (this.disposed) return;
    if (!(geometry instanceof ListGeometry)) throw new TypeError("Expected ListGeometry");
    if (geometry.count !== this.items.length)
      throw new RangeError("Geometry must match the current row count");
    const top = this.port.scrollTop;
    const anchor = top > 0 ? this.geometry.anchor(top - this.origin) : null;
    this.estimate = geometry.estimate;
    this.geometry = geometry;
    this.#applyMeasurements(true, top, anchor);
  }

  #applyMeasurements(changed, top, anchor) {
    const target = changed && anchor ? this.origin + this.geometry.restore(anchor) : top;
    this.update(changed, target);
    if (target !== top) {
      DOMWheelScroll.restoreAnchor(this.port, top, target);
      this.onAnchorChange?.(this.port.scrollTop - top);
    }
  }

  // Keys are stored in publication order. Compare them as we read the new
  // items, allocating a fresh index only at the first difference. Rows with
  // new data still rebind even when all measurements can be retained.
  layoutFor(items) {
    const old = this.geometry;
    const sameShape = items.length === old.count && this.estimate === old.estimate;
    const oldKeys = sameShape && this.positions.keys();
    let positions = sameShape ? this.positions : new Map();
    let geometry = sameShape ? old : new ListGeometry(items.length, this.estimate);
    for (let i = 0; i < items.length; i++) {
      const key = this.key(items[i]);
      if (positions === this.positions) {
        if (Object.is(key, oldKeys.next().value)) continue;
        positions = new Map();
        geometry = new ListGeometry(items.length, this.estimate);
        for (const [prior, index] of this.positions) {
          if (index === i) break;
          positions.set(prior, index);
          if (old.sizes) geometry.measure(index, old.sizes[index]);
        }
      }
      if (positions.has(key)) throw new Error("Duplicate list row key");
      positions.set(key, i);
      if (old.sizes) {
        const previous = this.positions.get(key);
        if (previous != null) geometry.measure(i, old.sizes[previous]);
      }
    }
    return { positions, geometry };
  }

  // An immediate jump (e.g. when switching documents) can mount the new
  // window at its destination instead of rendering the old location first.
  setItems(items, { preserve = true, scrollTop } = {}) {
    if (this.disposed) return;
    const old = this.geometry;
    const origin = this.origin;
    const jump = Number.isFinite(scrollTop);
    const anchor =
      !jump && preserve && this.port.scrollTop > 0
        ? old.anchor(this.port.scrollTop - origin)
        : null;
    const { positions, geometry } = this.layoutFor(items);
    const sameOrder = positions === this.positions;
    const next =
      anchor && (sameOrder ? anchor.index : positions.get(this.key(this.items[anchor.index])));
    const top = jump
      ? scrollTop
      : !preserve
        ? 0
        : next != null
          ? origin + geometry.restore(anchor, next)
          : this.port.scrollTop;
    const kept = new Map();
    for (const [index, entry] of this.mounted) {
      const replacement = sameOrder ? index : positions.get(this.key(this.items[index]));
      if (replacement != null && entry.rebind) {
        entry.rebind(items[replacement], replacement);
        this.byElement.set(entry.element, replacement);
        kept.set(replacement, entry);
      } else this.release(index, entry);
    }
    this.mounted = kept;
    this.items = items;
    this.geometry = geometry;
    this.positions = positions;
    this.update(true, top);
    if (jump || !preserve || top > 0) this.port.scrollTop = top;
  }

  update(force = false, target = this.port.scrollTop) {
    if (this.disposed || this.updating) return;
    this.observe();
    const count = this.items.length;
    const size = this.port.clientHeight || 480;
    const origin = this.origin;
    const top = Math.max(0, Math.min(target - origin, Math.max(0, this.geometry.height - size)));
    const geometry = this.geometry;
    if (
      !force &&
      (this.start === 0 || geometry.offset(this.start) <= top) &&
      (this.end === count || geometry.offset(this.end) >= top + size)
    )
      return;
    this.updating = true;
    try {
      const { start, end } =
        count <= this.threshold ? { start: 0, end: count } : geometry.range(top, size, this.margin);
      this.start = start;
      this.end = end;
      const wanted = new Set();
      for (let i = start; i < end; i++) wanted.add(i);
      if (this.pin != null) wanted.add(this.pin);
      if (this.pinned)
        for (const key of this.pinned()) {
          const index = this.positions.get(key);
          if (index != null) wanted.add(index);
        }
      const active = this.port.ownerDocument.activeElement;
      for (const [index, entry] of this.mounted) {
        if (wanted.has(index)) continue;
        const el = entry.element;
        if (
          el === this.dragged ||
          el.contains(active) ||
          el.matches("[data-scroll-hover],[data-context-menu-hover]")
        )
          wanted.add(index);
        else this.release(index, entry);
      }
      const ordered = [...wanted].sort((a, b) => a - b);
      let before = this.body.firstElementChild;
      let gapCount = 0,
        cursor = 0;
      const place = (el) => {
        if (el === before) before = before.nextElementSibling;
        else if (el.parentElement === this.body && el.isConnected && this.body.moveBefore)
          this.body.moveBefore(el, before);
        else this.body.insertBefore(el, before);
      };
      const gap = (to) => {
        if (to <= cursor) return;
        let el = this.gaps[gapCount];
        if (!el) {
          el = this.spacer?.() ?? this.body.ownerDocument.createElement("div");
          el.setAttribute("aria-hidden", "true");
          el.style.pointerEvents = "none";
          this.gaps.push(el);
        }
        gapCount++;
        const height = geometry.offset(to) - geometry.offset(cursor) + "px";
        if (el.style.height !== height) el.style.height = height;
        place(el);
      };
      for (const index of ordered) {
        gap(index);
        let entry = this.mounted.get(index);
        if (!entry) {
          const row = this.mount(this.items[index], index);
          entry = row.nodeType === 1 ? { element: row } : row;
          this.mounted.set(index, entry);
          this.byElement.set(entry.element, index);
          this.observer?.observe(entry.element, { box: "border-box" });
        }
        place(entry.element);
        cursor = index + 1;
      }
      gap(count);
      while (this.gaps.length > gapCount) this.gaps.pop().remove();
      this.afterRender?.(ordered);
    } finally {
      this.updating = false;
    }
  }

  elementAt(index) {
    return this.mounted.get(index)?.element;
  }

  ensure(index) {
    if (!Number.isInteger(index) || index < 0 || index >= this.items.length || this.disposed)
      return;
    if (!this.mounted.has(index)) {
      this.pin = index;
      try {
        this.update(true);
      } finally {
        this.pin = null;
      }
    }
    return this.elementAt(index);
  }

  reveal(index) {
    if (!Number.isInteger(index) || index < 0 || index >= this.items.length || this.disposed)
      return;
    const { port, geometry } = this;
    const top = this.origin + geometry.offset(index);
    const height = port.clientHeight || 480;
    const target = Math.max(
      0,
      Math.min(top, Math.max(port.scrollTop, top + geometry.size(index) - height)),
    );
    this.pin = index;
    try {
      this.update(true, target);
    } finally {
      this.pin = null;
    }
    const element = this.elementAt(index);
    if (!element) return;
    if (port.clientHeight) {
      const rect = element.getBoundingClientRect();
      const bounds = port.getBoundingClientRect();
      const delta = rect.top - bounds.top - port.clientTop;
      if (delta < 0) port.scrollTop += delta;
      else if (delta + rect.height > height)
        port.scrollTop += Math.min(delta, delta + rect.height - height);
    }
    return element;
  }

  release(index, entry) {
    this.observer?.unobserve(entry.element);
    this.mounted.delete(index);
    this.byElement.delete(entry.element);
    entry.destroy?.();
    entry.element.remove();
  }

  clear() {
    for (const [index, entry] of this.mounted) this.release(index, entry);
    for (const gap of this.gaps) gap.remove();
    this.gaps = [];
    this.dragged = null;
  }

  dispose() {
    if (this.disposed) return;
    this.disposed = true;
    this.listeners.abort();
    this.observer?.disconnect();
    this.clear();
    this.port.style.overflowAnchor = this.previousAnchor;
    this.owner = null;
    this.items = [];
    this.geometry = new ListGeometry(0, this.estimate);
    this.positions.clear();
  }
};
