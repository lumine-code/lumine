const { describe, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const TextBuffer = require("../../../src/buffer/text-buffer");

describe("TextBuffer first-match scans", () => {
  let buffer;

  afterEach(() => {
    return buffer?.destroy();
  });

  it("does not collect every match for a forward scan without the global flag", (t) => {
    buffer = new TextBuffer("alpha beta\nalpha beta\nalpha beta");
    const createSearch = buffer.buffer.createSearch.bind(buffer.buffer);
    let visited = 0;
    t.mock.method(buffer.buffer, "createSearch", (...args) => {
      const search = createSearch(...args);
      const scan = search.scan.bind(search);
      search.scan = function* (...options) {
        for (const match of scan(...options)) {
          if (match && ++visited > 1) throw new Error("First-match scan continued enumerating");
          yield match;
        }
      };
      return search;
    });
    const all = t.mock.method(buffer, "findAllInRangeSync");
    const callback = t.mock.fn();
    buffer.scan(/beta/, callback);

    assert.equal(visited, 1);
    assert.equal(all.mock.callCount(), 0);
    assert.equal(callback.mock.callCount(), 1);
  });

  it("returns captures and context for the first match in a clipped range", () => {
    buffer = new TextBuffer("before\nalpha Beta\nalpha beta\nafter");
    const matches = [];
    buffer.scanInRange(
      /(be)(ta)/i,
      [
        [1, 0],
        [Infinity, Infinity],
      ],
      { leadingContextLineCount: 1, trailingContextLineCount: 1 },
      (argument) => matches.push(argument),
    );

    assert.equal(matches.length, 1);
    assert.deepEqual(matches[0].range.start.toArray(), [1, 6]);
    assert.deepEqual(matches[0].range.end.toArray(), [1, 10]);
    assert.deepEqual(Array.from(matches[0].match), ["Beta", "Be", "ta"]);
    assert.deepEqual(matches[0].leadingContextLines, ["before"]);
    assert.deepEqual(matches[0].trailingContextLines, ["alpha beta"]);
  });

  it("keeps zero-width matches at the end of a row-start range", () => {
    buffer = new TextBuffer("first\nsecond");
    const matches = [];
    buffer.scanInRange(
      /^/m,
      [
        [0, 5],
        [1, 0],
      ],
      ({ range }) => matches.push(range.start.toArray()),
    );

    assert.deepEqual(matches, [[1, 0]]);
  });

  it("excludes a zero-width match at a range ending inside a line", () => {
    buffer = new TextBuffer("first\nsecond");
    const matches = [];
    buffer.scanInRange(
      /(?=ond)/,
      [
        [1, 0],
        [1, 3],
      ],
      ({ range }) => matches.push(range),
    );

    assert.deepEqual(matches, []);
  });

  it("replaces only the first forward match and preserves undo", () => {
    buffer = new TextBuffer("alpha beta\nalpha beta");
    buffer.scan(/beta/, ({ replace }) => replace("BETA"));

    assert.equal(buffer.getText(), "alpha BETA\nalpha beta");
    assert.equal(buffer.undo(), true);
    assert.equal(buffer.getText(), "alpha beta\nalpha beta");
  });

  it("still visits every global match and the last non-global backwards match", () => {
    buffer = new TextBuffer("alpha beta\nalpha beta\nalpha beta");
    const forwards = [];
    const backwards = [];
    buffer.scan(/beta/g, ({ row }) => forwards.push(row));
    buffer.backwardsScan(/beta/, ({ row }) => backwards.push(row));

    assert.deepEqual(forwards, [0, 1, 2]);
    assert.deepEqual(backwards, [2]);
  });

  it("does not invoke the callback if the regex has no match", (t) => {
    buffer = new TextBuffer("alpha beta\nalpha beta");
    const callback = t.mock.fn();
    buffer.scan(/absent/, callback);

    assert.equal(callback.mock.callCount(), 0);
  });
});
