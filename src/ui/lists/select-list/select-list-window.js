"use strict";

const etch = require("@lumine-code/etch");
const $ = etch.dom;
const ListGeometry = require("../list-geometry");
const DOMWheelScroll = require("../../scroll/dom-wheel-scroll");

// The normal 99-result page needs no window. Repeated Show More actions and
// selection by ID can expose thousands of results. Keep contiguous blocks in
// normal flow so custom renderers, separators and two-line items keep their
// intrinsic sizes. Measure blocks as they leave, never every row on a scroll.
const BLOCK = 24;
const ESTIMATED_HEIGHT = 32;

module.exports = class SelectListWindow {
  static needed(count) {
    return count > 512;
  }

  // Crossing the threshold replaces the plain <ol>. Capture its real block
  // boundaries while it is still attached, including section separators.
  static capture(port) {
    if (!port?.scrollTop) return;
    const rows = port.querySelectorAll(':scope > [role="option"]');
    const offsets = [0];
    for (let i = BLOCK - 1; i < rows.length - 1; i += BLOCK)
      offsets.push(rows[i].offsetTop + rows[i].offsetHeight);
    return { top: port.scrollTop, height: port.clientHeight, offsets };
  }

  constructor({ list, className, initial }) {
    this.list = list;
    this.className = className;
    this.reset(initial?.offsets);
    if (initial) {
      this.setRange(initial.top, initial.height);
      this.pendingTop = initial.top;
    }
    etch.initialize(this);
    const port = this.element;
    port.style.overflowAnchor = "none";
    this.onScroll = () => this.updateViewport();
    port.addEventListener("scroll", this.onScroll, { passive: true });
    this.navigation = list.services.scrollbarManager?.createPageScroller(port, {
      wheel: true,
      onScroll: this.onScroll,
    });
    this.observer = new port.ownerDocument.defaultView.ResizeObserver(this.onScroll);
    this.observer.observe(port);
  }

  restorePosition() {
    if (this.pendingTop == null) return;
    this.element.scrollTop = this.pendingTop;
    this.pendingTop = null;
    this.updateViewport();
  }

  reset(measured) {
    this.projection = this.list.captureRows();
    this.source = this.projection.items;
    this.blocks = Math.ceil(this.source.length / BLOCK);
    this.geometry = new ListGeometry(this.blocks, BLOCK * ESTIMATED_HEIGHT);
    this.geometry.measure(
      this.blocks - 1,
      (((this.source.length - 1) % BLOCK) + 1) * ESTIMATED_HEIGHT,
    );
    if (measured)
      for (let i = 1; i < measured.length; i++)
        this.geometry.measure(i - 1, measured[i] - measured[i - 1]);
    this.visible = new Map();
    this.setRange(0, 0);
  }

  setRange(top, height) {
    const range = this.geometry.range(top, height, 1);
    this.start = range.start;
    this.end = range.end;
  }

  measureBlocks() {
    // A block starts immediately after the previous row or spacer. Include
    // any section separator before its first item in the measured extent.
    for (const [block, { rows }] of this.visible) {
      const first = rows[0].component.element,
        last = rows.at(-1).component.element;
      const separator = first.previousElementSibling;
      const previous =
        separator?.getAttribute("role") === "separator"
          ? separator.previousElementSibling
          : separator;
      const top = previous ? previous.offsetTop + previous.offsetHeight : 0;
      const height = last.offsetTop + last.offsetHeight - top;
      if (height <= 0) continue;
      this.geometry.measure(block, height);
    }
  }

  updateViewport() {
    const port = this.element;
    if (this.destroyed || this.list.destroyed || !port.clientHeight) return;
    const top = port.scrollTop;
    let bottom = top + port.clientHeight;
    const reserve = Math.min(port.clientHeight / 2, (BLOCK * ESTIMATED_HEIGHT) / 3);
    // Unmeasured blocks use an estimate. Only actual row edges can tell
    // whether the current window still covers a variable-height viewport.
    const first = this.visible.get(this.start).rows[0].component.element;
    const last = this.visible.get(this.end - 1).rows.at(-1).component.element;
    const refillAbove = this.start > 0 && first.offsetTop > top - reserve;
    if (
      !refillAbove &&
      (this.end === this.blocks || last.offsetTop + last.offsetHeight >= bottom + reserve)
    )
      return;
    // The reserve can trigger a refill while the first row is still above
    // the viewport. Anchor it as soon as real rows replace the estimated
    // gap, except on a distant jump with no shared content.
    const anchorTop = refillAbove && first.offsetTop < bottom ? first.offsetTop : null;
    this.measureBlocks();
    this.setRange(top, port.clientHeight);
    this.patch();
    if (anchorTop != null && first.parentElement === port) {
      const shift = first.offsetTop - anchorTop;
      if (shift) {
        DOMWheelScroll.restoreAnchor(port, top, top + shift);
        bottom = port.scrollTop + port.clientHeight;
      }
    }
    // A jump may land in much shorter rows than the estimated blocks.
    // Extend until the bottom of the viewport is covered.
    while (this.end < this.blocks) {
      const row = this.visible.get(this.end - 1).rows.at(-1).component.element;
      if (row.offsetHeight === 0 || row.offsetTop + row.offsetHeight >= bottom) break;
      this.end++;
      this.patch();
    }
  }

  patch() {
    this.scrolling = true;
    try {
      etch.updateSync(this);
    } finally {
      this.scrolling = false;
    }
  }

  reveal(index) {
    if (this.destroyed || this.source !== this.list.items) return;
    this.navigation?.interrupt();
    this.projection.selectionIndex = index;
    const block = Math.floor(index / BLOCK);
    if (block < this.start || block >= this.end) {
      this.measureBlocks();
      this.setRange(this.geometry.offset(block), this.element.clientHeight);
      this.patch();
    }
  }

  update({ className }) {
    this.className = className;
    if (this.source !== this.list.items) {
      this.navigation?.interrupt();
      let measured;
      if (this.list.preserveViewport) {
        this.measureBlocks();
        // Keep the measurements of complete, unchanged blocks. A page
        // extension replaces the last Show More row with a real result.
        let common = 0;
        while (
          common < this.source.length - 1 &&
          common < this.list.items.length &&
          this.source[common] === this.list.items[common]
        )
          common++;
        measured = Array.from({ length: Math.floor(common / BLOCK) + 1 }, (_, i) =>
          this.geometry.offset(i),
        );
      }
      this.reset(measured);
      if (this.list.preserveViewport)
        this.setRange(this.element.scrollTop, this.element.clientHeight);
    }
    etch.updateSync(this);
  }

  render() {
    const { list, projection } = this;
    if (list.items === this.source && !list.isFiltering())
      projection.selectionIndex = list.selectionIndex;
    const blocks = new Set();
    for (let i = this.start; i < this.end; i++) blocks.add(i);
    // Keep aria-activedescendant and live menu targets connected even when
    // the user scrolls away from the selected option.
    if (projection.selectionIndex != null)
      blocks.add(Math.floor(projection.selectionIndex / BLOCK));
    for (const [block, value] of this.visible) {
      if (
        value.rows.some((row) =>
          row.component?.element.matches(
            "[data-scroll-hover],[data-context-menu-hover],:focus-within",
          ),
        )
      )
        blocks.add(block);
    }
    const children = [];
    const previous = this.scrolling ? this.nodes : null;
    this.nodes = Object.create(null);
    if (this.source === list.items) list.listItems = this.nodes;
    this.visible = new Map();
    let cursor = 0;
    const gap = (to) => {
      if (to > cursor)
        children.push(
          $.div({
            key: "gap-" + cursor,
            attributes: { "aria-hidden": "true" },
            style: {
              height: this.geometry.offset(to) - this.geometry.offset(cursor) + "px",
              pointerEvents: "none",
            },
          }),
        );
    };
    for (const block of [...blocks].sort((a, b) => a - b)) {
      gap(block);
      const start = block * BLOCK,
        end = Math.min(start + BLOCK, this.source.length);
      const rows = [];
      for (let index = start; index < end; index++) {
        const node = previous?.[index] ?? list.itemNode(index, projection);
        this.nodes[index] = node;
        rows.push(node);
        list.appendItem(children, index, node, projection);
      }
      this.visible.set(block, { rows });
      cursor = block + 1;
    }
    gap(this.blocks);
    return $.ol({ id: list.listBoxId, role: "listbox", className: this.className }, ...children);
  }

  destroy() {
    this.destroyed = true;
    this.navigation?.dispose();
    this.observer.disconnect();
    this.element.removeEventListener("scroll", this.onScroll);
    return etch.destroy(this);
  }
};
