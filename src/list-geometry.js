"use strict";

// Half-open row intervals in logical CSS pixels. Uniform lists don't allocate
// per-row storage. The first distinct measurement promotes the list to a
// Fenwick tree of differences from its estimate.
module.exports = class ListGeometry {
  // Immutable projections (search and project tree) already own the prefix
  // sums. Share their boundary convention without duplicating that storage.
  static indexAtOffset(offsets, y) {
    let low = 0,
      high = offsets.length - 1;
    while (low < high) {
      const mid = (low + high) >>> 1;
      if (offsets[mid + 1] <= y) low = mid + 1;
      else high = mid;
    }
    return low;
  }

  constructor(count, estimate) {
    if (!Number.isSafeInteger(count) || count < 0 || count > 0x3fffffff)
      throw new RangeError("Invalid row count");
    if (!(estimate > 0 && Number.isFinite(estimate))) throw new RangeError("Invalid row estimate");
    this.count = count;
    this.estimate = estimate;
    this.step = count ? 2 ** Math.floor(Math.log2(count)) : 0;
  }

  offset(index) {
    index = Math.max(0, Math.min(index, this.count));
    let value = index * this.estimate;
    if (this.tree) for (let i = index; i > 0; i -= i & -i) value += this.tree[i];
    return value;
  }

  get height() {
    return this.offset(this.count);
  }

  size(index) {
    return this.sizes?.[index] ?? this.estimate;
  }

  measure(index, height) {
    if (!Number.isInteger(index) || index < 0 || index >= this.count)
      throw new RangeError("Invalid row index");
    if (!(height > 0 && Number.isFinite(height))) return false;
    const change = height - this.size(index);
    if (!change) return false;
    if (!this.tree) {
      this.tree = new Float64Array(this.count + 1);
      this.sizes = new Float64Array(this.count).fill(this.estimate);
    }
    this.sizes[index] = height;
    for (let i = index + 1; i <= this.count; i += i & -i) this.tree[i] += change;
    return true;
  }

  indexAt(y) {
    if (y <= 0) return 0;
    if (!this.tree) return Math.min(this.count, Math.floor(y / this.estimate));
    let index = 0,
      sum = 0;
    for (let step = this.step; step >= 1; step >>= 1) {
      const next = index + step;
      if (next <= this.count && sum + this.tree[next] + next * this.estimate <= y) {
        sum += this.tree[next];
        index = next;
      }
    }
    return index;
  }

  range(top, height, margin = 0) {
    if (!this.count) return { start: 0, end: 0 };
    const first = Math.min(this.count - 1, this.indexAt(top));
    const bottom = top + height;
    const last = this.indexAt(bottom);
    const end = last + (this.offset(last) < bottom ? 1 : 0);
    return {
      start: Math.max(0, first - margin),
      end: Math.min(this.count, Math.max(first + 1, end) + margin),
    };
  }

  anchor(top) {
    if (!this.count || top < 0) return null;
    const index = Math.min(this.count - 1, this.indexAt(top));
    return { index, inset: top - this.offset(index) };
  }

  restore(anchor, index = anchor.index) {
    return this.offset(index) + Math.min(anchor.inset, this.size(index));
  }
};
