const { describe, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const { beforeEach } = require("node:test");
const TextBuffer = require("../../../src/buffer/text-buffer");

describe("TextBuffer blank-row searches", () => {
  let testMocks;
  beforeEach((t) => {
    testMocks = t.mock;
  });
  let buffer;

  afterEach(() => {
    return buffer?.destroy();
  });

  function observeReads(maxReads) {
    const snapshot = buffer.getTextSnapshot();
    const prototype = Object.getPrototypeOf(snapshot);
    const originalReader = prototype.reader;
    const counts = { readers: 0, reads: 0, largest: 0 };
    testMocks.method(prototype, "reader", function (maxUnits) {
      const read = originalReader.call(this, maxUnits);
      if (this !== snapshot) return read;
      counts.readers++;
      return (offset) => {
        if (++counts.reads > maxReads) throw new Error("Blank-row search exceeded its read budget");
        const chunk = read(offset);
        counts.largest = Math.max(counts.largest, chunk.length);
        return chunk;
      };
    });
    testMocks.method(buffer, "lineForRow");
    return counts;
  }

  it("keeps Unicode whitespace, CRLF and document boundaries when looking for rows", () => {
    buffer = new TextBuffer({ text: "\t\r\n\u00a0\u2028\n😀\r\n\r \ntext\n" });

    assert.equal(buffer.isRowBlank(-1), false);
    assert.equal(buffer.isRowBlank(0), true);
    assert.equal(buffer.isRowBlank(1), true);
    assert.equal(buffer.isRowBlank(2), false);
    assert.equal(buffer.isRowBlank(3), true);
    assert.equal(buffer.isRowBlank(5), true);
    assert.equal(buffer.isRowBlank(6), false);
    assert.equal(buffer.nextNonBlankRow(-1), 2);
    assert.equal(buffer.nextNonBlankRow(-2), 2);
    assert.equal(buffer.nextNonBlankRow(0.5), null);
    assert.equal(buffer.previousNonBlankRow(2.5), null);
    assert.equal(buffer.nextNonBlankRow(1), 2);
    assert.equal(buffer.nextNonBlankRow(2), 4);
    assert.equal(buffer.nextNonBlankRow(4), null);
    assert.equal(buffer.nextNonBlankRow(5), null);
    assert.equal(buffer.previousNonBlankRow(0), null);
    assert.equal(buffer.previousNonBlankRow(2), null);
    assert.equal(buffer.previousNonBlankRow(4), 2);
    assert.equal(buffer.previousNonBlankRow(99), 4);
    assert.equal(buffer.previousNonBlankRow(Infinity), 4);
  });

  it("reuses one bounded reader across thousands of consecutive blank rows", () => {
    const blankRows = 22000;
    buffer = new TextBuffer({ text: `origin\r\n${" \t\u00a0\r\n".repeat(blankRows)}😀` });
    const counts = observeReads(80);

    assert.equal(buffer.nextNonBlankRow(0), blankRows + 1);
    assert.equal(counts.readers, 1);
    assert.ok(counts.largest <= 4096);
    assert.equal(buffer.lineForRow.mock.callCount(), 0);
  });

  it("skips a whitespace-only row beyond the string limit in both directions", () => {
    let blank = TextBuffer.createTextSnapshot(" \t".repeat(16384));
    while (blank.canMaterialize()) blank = blank.replace(blank.length, blank.length, blank);
    let document = TextBuffer.createTextSnapshot("origin\r\n");
    document = document.replace(document.length, document.length, blank);
    document = document.replace(document.length, document.length, "\r\n\u00a0\r\nnext");
    buffer = new TextBuffer({ text: document });
    const counts = observeReads(6);

    assert.equal(buffer.isRowBlank(1), true);
    assert.equal(counts.readers, 0);
    assert.equal(buffer.previousNonBlankRow(3), 0);
    assert.equal(counts.reads, 2);
    assert.equal(buffer.nextNonBlankRow(0), 3);
    assert.ok(counts.largest <= 4096);
    assert.equal(buffer.lineForRow.mock.callCount(), 0);
  });

  it("continues through long rows when the space and tab summary cannot classify them", () => {
    const whitespace = " \t\u00a0".repeat(4600);
    buffer = new TextBuffer({ text: `origin\n${whitespace}\n${whitespace}😀\nnext` });
    const counts = observeReads(18);

    assert.equal(buffer.isRowBlank(1), true);
    assert.equal(buffer.isRowBlank(2), false);
    assert.equal(buffer.nextNonBlankRow(0), 2);
    assert.ok(counts.largest <= 4096);
    assert.equal(buffer.lineForRow.mock.callCount(), 0);
  });
});
