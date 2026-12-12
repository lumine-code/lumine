const TextBuffer = require("../src/text-buffer");

describe("TextBuffer blank-row searches", () => {
  let buffer;

  afterEach(() => buffer?.destroy());

  function observeReads(maxReads) {
    const snapshot = buffer.getTextSnapshot();
    const prototype = Object.getPrototypeOf(snapshot);
    const originalReader = prototype.reader;
    const counts = { readers: 0, reads: 0, largest: 0 };
    spyOn(prototype, "reader").and.callFake(function (maxUnits) {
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
    spyOn(buffer, "lineForRow").and.callThrough();
    return counts;
  }

  it("keeps Unicode whitespace, CRLF and document boundaries when looking for rows", () => {
    buffer = new TextBuffer({ text: "\t\r\n\u00a0\u2028\n😀\r\n\r \ntext\n" });

    expect(buffer.isRowBlank(-1)).toBe(false);
    expect(buffer.isRowBlank(0)).toBe(true);
    expect(buffer.isRowBlank(1)).toBe(true);
    expect(buffer.isRowBlank(2)).toBe(false);
    expect(buffer.isRowBlank(3)).toBe(true);
    expect(buffer.isRowBlank(5)).toBe(true);
    expect(buffer.isRowBlank(6)).toBe(false);
    expect(buffer.nextNonBlankRow(-1)).toBe(2);
    expect(buffer.nextNonBlankRow(-2)).toBe(2);
    expect(buffer.nextNonBlankRow(0.5)).toBeNull();
    expect(buffer.previousNonBlankRow(2.5)).toBeNull();
    expect(buffer.nextNonBlankRow(1)).toBe(2);
    expect(buffer.nextNonBlankRow(2)).toBe(4);
    expect(buffer.nextNonBlankRow(4)).toBe(null);
    expect(buffer.nextNonBlankRow(5)).toBe(null);
    expect(buffer.previousNonBlankRow(0)).toBe(null);
    expect(buffer.previousNonBlankRow(2)).toBe(null);
    expect(buffer.previousNonBlankRow(4)).toBe(2);
    expect(buffer.previousNonBlankRow(99)).toBe(4);
    expect(buffer.previousNonBlankRow(Infinity)).toBe(4);
  });

  it("reuses one bounded reader across thousands of consecutive blank rows", () => {
    const blankRows = 22000;
    buffer = new TextBuffer({ text: `origin\r\n${" \t\u00a0\r\n".repeat(blankRows)}😀` });
    const counts = observeReads(80);

    expect(buffer.nextNonBlankRow(0)).toBe(blankRows + 1);
    expect(counts.readers).toBe(1);
    expect(counts.largest).toBeLessThanOrEqual(4096);
    expect(buffer.lineForRow).not.toHaveBeenCalled();
  });

  it("skips a whitespace-only row beyond the string limit in both directions", () => {
    let blank = TextBuffer.createTextSnapshot(" \t".repeat(16384));
    while (blank.canMaterialize()) blank = blank.replace(blank.length, blank.length, blank);
    let document = TextBuffer.createTextSnapshot("origin\r\n");
    document = document.replace(document.length, document.length, blank);
    document = document.replace(document.length, document.length, "\r\n\u00a0\r\nnext");
    buffer = new TextBuffer({ text: document });
    const counts = observeReads(6);

    expect(buffer.isRowBlank(1)).toBe(true);
    expect(counts.readers).toBe(0);
    expect(buffer.previousNonBlankRow(3)).toBe(0);
    expect(counts.reads).toBe(2);
    expect(buffer.nextNonBlankRow(0)).toBe(3);
    expect(counts.largest).toBeLessThanOrEqual(4096);
    expect(buffer.lineForRow).not.toHaveBeenCalled();
  });

  it("continues through long rows when the space and tab summary cannot classify them", () => {
    const whitespace = " \t\u00a0".repeat(4600);
    buffer = new TextBuffer({ text: `origin\n${whitespace}\n${whitespace}😀\nnext` });
    const counts = observeReads(18);

    expect(buffer.isRowBlank(1)).toBe(true);
    expect(buffer.isRowBlank(2)).toBe(false);
    expect(buffer.nextNonBlankRow(0)).toBe(2);
    expect(counts.largest).toBeLessThanOrEqual(4096);
    expect(buffer.lineForRow).not.toHaveBeenCalled();
  });
});
