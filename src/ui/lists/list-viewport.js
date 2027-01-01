"use strict";

const ListGeometry = require("./list-geometry");
const DOMWheelScroll = require("../scroll/dom-wheel-scroll");
const { moveWithSelection } = require("../layout-resize");

// An atomic move keeps focus, but Chromium can also scroll the focused
// field back into view. Capture offsets only for the one row that owns it.
// Rotating the intervening siblings would turn a single move into many.
function moveRow(parent, row, before) {
  const active = row.getRootNode().activeElement;
  if (!row.contains(active)) return parent.moveBefore(row, before);
  const offsets = [];
  for (let box = active; box; box = box.parentElement ?? box.getRootNode().host)
    offsets.push([box, box.scrollLeft, box.scrollTop]);
  moveWithSelection(parent, row, before);
  if (!active.isConnected || row.getRootNode().activeElement !== active || !row.contains(active))
    return;
  for (const [box, left, top] of offsets) {
    if (box.scrollLeft !== left) box.scrollLeft = left;
    if (box.scrollTop !== top) box.scrollTop = top;
  }
}

// A view owns its data, commands and row content. This controller owns only
// the children of a dedicated list body. mount() returns an element or a
// {element, destroy} handle. The body can sit below a toolbar or a table head.
module.exports = class ListViewport {
  // Keep the first native step inside mounted rows, then replenish in
  // batches with room for a reversal. Bound the number of extra DOM nodes
  // even in a tall panel or a list with an unusually small row estimate.
  static scrollMargins(port, height, rowHeight, minimum) {
    const wheel = DOMWheelScroll.forPort(port);
    const screen = wheel && rowHeight > 0 ? Math.min(24, Math.ceil(height / rowHeight)) : 0;
    if (!wheel?.active || !screen) return { margin: minimum, reserve: 0 };
    // At a viewport per 32 ms the compositor can exhaust the ordinary
    // reserve between measuring a window and presenting its replacement.
    // Allow one nominal 16 ms interval for the first sample, and require
    // sustained travel so a single coalesced pulse doesn't expand the list.
    if (
      wheel.native &&
      wheel.elapsed > 0 &&
      wheel.distance >= height &&
      wheel.distance * 32 > height * (wheel.elapsed + 16)
    )
      return { margin: Math.max(minimum, 4 * screen), reserve: 3 * screen };
    const large = wheel.largestDelta > height / 4;
    if (!wheel.native || large)
      return {
        margin: Math.max(minimum, (large ? 3 : 2) * screen),
        reserve: Math.floor((4 * screen) / 3),
      };
    // Let a short gesture spend the existing margin. A single wheel
    // detent should not mount two more screens before the first paint.
    if (wheel.distance < Math.min(height / 3, (minimum * rowHeight) / 2))
      return { margin: minimum, reserve: Math.floor(minimum / 3) };
    // Cover a short train of pulses in either direction. A coalesced
    // event can be much larger than the port, so cap the extra work.
    const demand = Math.ceil((8 * wheel.largestDelta) / rowHeight);
    const margin = Math.max(minimum, screen, Math.min(2 * screen, demand));
    return { margin, reserve: Math.floor(margin / 2) };
  }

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
    this.refresh = () => {
      if (!this.paused) this.update();
    };
    port.addEventListener("scroll", this.refresh, { passive: true, signal });
    port.addEventListener(
      "dragstart",
      (e) => {
        if (!this.paused) this.dragged = this.rowFor(e.target);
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

  // A covered dock item can still have a real layout. Ignore late scroll
  // and resize deliveries without losing its row window. The next explicit
  // update or setItems call observes the retained elements again.
  pauseObservation() {
    this.observer?.disconnect();
    this.observer = null;
    this.owner = null;
    this.dragged = null;
    this.paused = true;
  }

  observe() {
    if (this.disposed) return;
    this.paused = false;
    const owner = this.port.ownerDocument.defaultView;
    if (!owner || this.owner === owner) return;
    this.owner = owner;
    this.observer?.disconnect();
    const observer = new owner.ResizeObserver((entries) => {
      if (this.disposed || this.observer !== observer) return;
      const box = this.#readPort();
      if (!box.height) return;
      const anchor = box.top > 0 ? this.geometry.anchor(box.top - box.origin) : null;
      let changed = false;
      let growth = 0;
      for (const entry of entries) {
        const index = this.byElement.get(entry.target);
        if (index == null || this.mounted.get(index)?.element !== entry.target) continue;
        const height = entry.borderBoxSize[0].blockSize;
        growth += Math.max(0, height - this.geometry.size(index));
        changed = this.geometry.measure(index, height) || changed;
      }
      // Shorter rows and small local increases can use part of the margin.
      // Mounting extra rows during this delivery can resize the body again
      // before its own observer runs. Refill a depleted margin immediately.
      this.#applyMeasurements(changed, box, anchor, growth <= this.estimate);
    });
    this.observer = observer;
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

  // Chromium reports zero offsets while an ancestor has display:none.
  // Keep the last measured window for publications in a hidden dock. A
  // hidden write to scrollTop is ignored, so apply it on the first layout.
  #readPort() {
    const height = this.port.clientHeight;
    // An attached zero-height flex child can still have a real scroll
    // range. Only a missing layout box makes its offset unobservable.
    if (!height && !this.port.getClientRects().length)
      return { height, top: this.lastTop ?? 0, origin: this.lastOrigin ?? 0 };
    let top = this.port.scrollTop;
    if (this.pendingTop != null) {
      // The owner may navigate between attachment and the first resize.
      // Override only a restored or clamped old position.
      const previous = this.lastVisibleTop ?? 0;
      if (
        !top ||
        top === previous ||
        (top < previous && top >= this.port.scrollHeight - height - 1)
      ) {
        this.port.scrollTop = this.pendingTop;
        top = this.port.scrollTop;
      }
      this.pendingTop = null;
    }
    return { height: height || this.lastHeight || 480, top, origin: this.origin };
  }

  #deferScroll(top) {
    // Hide and show can happen before the observer sees a zero-sized
    // viewport. Re-observe to get a pre-paint notification even then.
    if (this.pendingTop == null && this.observer) {
      this.observer.unobserve(this.port);
      this.observer.observe(this.port);
    }
    this.pendingTop = this.lastTop = top;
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
    const box = this.#readPort();
    const anchor = box.top > 0 ? this.geometry.anchor(box.top - box.origin) : null;
    this.estimate = geometry.estimate;
    this.geometry = geometry;
    this.#applyMeasurements(true, box, anchor);
  }

  #applyMeasurements(changed, box, anchor, retainRange = false) {
    const { top, origin } = box;
    let target = changed && anchor ? origin + this.geometry.restore(anchor) : top;
    // At the last page, newly mounted short rows can shrink the native
    // range before the observer runs. Chromium has already clamped the
    // offset. Applying that contraction twice would hide the last item.
    if (
      target < top &&
      box.height &&
      this.end === this.items.length &&
      top + box.height >= this.port.scrollHeight - 1
    )
      target = top;
    if (changed && retainRange) {
      // Protect at least half the normal margin for the first wheel pulse.
      // update() checks the larger reserve of a gesture already in flight.
      const { start, end } = this.geometry.range(
        target - origin,
        box.height,
        Math.ceil(this.margin / 2),
      );
      retainRange = this.start <= start && end <= this.end;
    }
    this.update(changed, target, box, retainRange);
    if (target !== top) {
      if (!box.height) return this.#deferScroll(target);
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
    const box = this.#readPort();
    const { origin } = box;
    const jump = Number.isFinite(scrollTop);
    const anchor = !jump && preserve && box.top > 0 ? old.anchor(box.top - origin) : null;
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
          : box.top;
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
    this.update(true, top, box, sameOrder && preserve && !jump);
    if (jump || !preserve || top !== box.top || top > 0) {
      if (box.height) this.port.scrollTop = top;
      else this.#deferScroll(top);
    }
  }

  update(force = false, target, box, retainRange = false) {
    if (this.disposed || this.updating) return;
    this.observe();
    const count = this.items.length;
    if (!force && count <= this.threshold && this.start === 0 && this.end === count) return;
    box ??= this.#readPort();
    if (!box.height && !force) return;
    // Refreshing pins or groups at the same offset must preserve a measured
    // window too. An explicit target, new data or changed geometry still
    // uses the caller's refill policy.
    const retained = force && target === undefined && this.retainedWindow;
    if (target === undefined) target = box.top;
    const size = box.height || this.lastHeight || 480;
    const { origin } = box;
    // A popup can acquire its height constraint only after mounting. A
    // range that covered the whole document can now be far too large.
    if (this.lastHeight > size * 2 && count > this.threshold) {
      force = true;
      retainRange = false;
    }
    if (box.height) this.lastVisibleTop = target;
    this.lastTop = target;
    this.lastHeight = size;
    this.lastOrigin = origin;
    const top = Math.max(0, Math.min(target - origin, Math.max(0, this.geometry.height - size)));
    const geometry = this.geometry;
    const minimum = DOMWheelScroll.forPort(this.port)
      ? Math.max(this.margin, Math.min(24, Math.ceil(size / geometry.estimate)))
      : this.margin;
    const { margin, reserve } = ListViewport.scrollMargins(
      this.port,
      size,
      geometry.estimate,
      minimum,
    );
    const covered =
      (!force ||
        retainRange ||
        (retained &&
          retained.top === top &&
          retained.size === size &&
          retained.margin === margin)) &&
      (this.start === 0 || geometry.offset(this.start + reserve) <= top) &&
      (this.end === count || geometry.offset(this.end - reserve) >= top + size);
    if (!force && covered) return;
    this.retainedWindow = covered ? { top, size, margin } : null;
    this.updating = true;
    try {
      // Rebind data and reconcile pinned rows without introducing new,
      // unmeasured rows above a stable window. Their height error would
      // shift the first visible row until the next observer delivery.
      let { start, end } = covered
        ? this
        : count <= this.threshold
          ? { start: 0, end: count }
          : geometry.range(top, size, margin);
      // When scanning back and forth, centering each refill on the new
      // leading edge repeatedly evicts the other end of the scan. Split
      // the movement on a short reversal only when a whole viewport
      // fits behind the reserve. Smaller margins would refill again
      // almost immediately.
      const slack = margin - reserve;
      if (!force && reserve && slack * geometry.estimate >= size && start > 0 && end < count) {
        const step = (start + end - this.start - this.end) / 2;
        const reversal = step * this.refillTravel < 0;
        const keep = Math.trunc(step / 2);
        if (
          reversal &&
          Math.abs(this.refillTravel) < margin &&
          Math.abs(keep) < slack &&
          start - keep >= 0 &&
          end - keep <= count
        ) {
          start -= keep;
          end -= keep;
        }
        this.refillTravel = reversal ? step : this.refillTravel + step;
      } else this.refillTravel = 0;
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
      let batch;
      let gapCount = 0,
        cursor = 0;
      // Refill each contiguous run in a single mutation. Never detach
      // a retained row: it can own focus, a menu, or an active drag.
      const flush = () => {
        this.body.insertBefore(batch, before);
        batch = null;
      };
      const place = (el) => {
        if (!el.parentNode) {
          batch ??= this.body.ownerDocument.createDocumentFragment();
          batch.appendChild(el);
          return;
        }
        if (batch) flush();
        if (el === before) before = before.nextElementSibling;
        else if (el.parentElement === this.body && el.isConnected && this.body.moveBefore)
          moveRow(this.body, el, before);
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
      if (batch) flush();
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
    const box = this.#readPort();
    const top = box.origin + geometry.offset(index);
    const inset =
      box.height && port.scrollWidth > port.clientWidth
        ? (globalThis.lumine?.scrollbars?.getGeometry(port).scrollEndInset ?? 0)
        : 0;
    const height = Math.max(0, (box.height || this.lastHeight || 480) - inset);
    const target = Math.max(
      0,
      Math.min(top, Math.max(box.top, top + geometry.size(index) - height)),
    );
    this.pin = index;
    try {
      this.update(!this.mounted.has(index), target, box);
    } finally {
      this.pin = null;
    }
    const element = this.elementAt(index);
    if (!element) return;
    if (box.height) {
      const rect = element.getBoundingClientRect();
      const bounds = port.getBoundingClientRect();
      const delta = rect.top - bounds.top - port.clientTop;
      // A distant reveal can mount wrapped rows whose real height differs
      // substantially from the estimate. The next scroll event can arrive
      // before ResizeObserver and evict the requested item. Reconcile only
      // the mounted window while its layout is already available.
      if (
        (this.start > 0 || this.end < this.items.length) &&
        (Math.abs(rect.height - geometry.size(index)) > 1 ||
          Math.abs(port.scrollTop + delta - top) > 1)
      ) {
        for (const [row, entry] of this.mounted) {
          const measured = row === index ? rect : entry.element.getBoundingClientRect();
          geometry.measure(row, measured.height);
        }
      }
      if (delta < 0) port.scrollTop += delta;
      else if (delta + rect.height > height)
        port.scrollTop += Math.min(delta, delta + rect.height - height);
      this.lastTop = this.lastVisibleTop = port.scrollTop;
    } else this.#deferScroll(target);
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
