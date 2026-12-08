const MEBIBYTE = 1024 * 1024;
const BYTES_PER_CODE_UNIT = 2;

module.exports = class DocumentSyntaxPolicy {
  constructor() {
    this.override = false;
  }

  exceedsLimit(snapshot, limit) {
    return limit > 0 && snapshot.length * BYTES_PER_CODE_UNIT >= limit * MEBIBYTE;
  }

  allows(snapshot, limit) {
    return this.override || !this.exceedsLimit(snapshot, limit);
  }

  update(snapshot, limit) {
    const oversized = this.exceedsLimit(snapshot, limit);
    if (!oversized) this.override = false;
    return !oversized || this.override;
  }
};
