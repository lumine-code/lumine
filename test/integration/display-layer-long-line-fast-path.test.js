const { describe, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const TextBuffer = require("../../src/text-buffer");
const Point = require("../../src/point");
const { isWrapBoundary } = require("../../src/text-utils");

describe("DisplayLayer long-line fast paths", () => {
  const buffers = [];

  afterEach(() => {
    while (buffers.length > 0) buffers.pop().destroy();
  });

  function buildDisplayLayer(text, params) {
    const buffer = new TextBuffer({ text });
    buffers.push(buffer);
    return { buffer, displayLayer: buffer.addDisplayLayer(params) };
  }

  it("matches the general path for unwrapped lines containing hard tabs", () => {
    const text = `${"a".repeat(5003)}\tb\nshort\tline`;
    const fast = buildDisplayLayer(text, {
      softWrapColumn: Infinity,
      tabLength: 4,
    });
    const reference = buildDisplayLayer(text, {
      softWrapColumn: Number.MAX_SAFE_INTEGER,
      tabLength: 4,
      ratioForCharacter: () => 1,
      isWrapBoundary: () => false,
    });

    expectEquivalentLayouts(fast.displayLayer, reference.displayLayer, [
      Point(0, 0),
      Point(0, 5003),
      Point(0, 5004),
      Point(0, 5005),
      Point(1, 5),
    ]);

    fast.buffer.insert(Point(0, 2500), "z");
    reference.buffer.insert(Point(0, 2500), "z");
    expectEquivalentLayouts(fast.displayLayer, reference.displayLayer, [
      Point(0, 2499),
      Point(0, 2500),
      Point(0, 5004),
      Point(1, 5),
    ]);
  });

  it("does not measure irrelevant character widths when wrapping is disabled", () => {
    const line = `${"我".repeat(4096)}🐲\tb`;
    let ratioCallCount = 0;
    const { displayLayer } = buildDisplayLayer(line, {
      softWrapColumn: Infinity,
      tabLength: 4,
      ratioForCharacter(character) {
        ratioCallCount++;
        return character === "我" ? 2 : 1;
      },
    });

    assert.equal(displayLayer.getScreenLineCount(), 1);
    assert.equal(displayLayer.lineLengthForScreenRow(0), 4101);
    assert.deepEqual(toArray(displayLayer.getRightmostScreenPosition()), [0, 4101]);
    assert.deepEqual(toArray(displayLayer.translateBufferPosition(Point(0, 4098))), [0, 4098]);
    assert.deepEqual(toArray(displayLayer.translateBufferPosition(Point(0, 4099))), [0, 4100]);
    assert.ok(ratioCallCount < 16);
  });

  it("emits regular hard-wrap hunks without visiting every character", () => {
    const line = "x".repeat(1_000_003);
    let ratioCallCount = 0;
    const { buffer, displayLayer } = buildDisplayLayer(line, {
      softWrapColumn: 500,
    });
    displayLayer.ratioForCharacter = () => {
      ratioCallCount++;
      return 1;
    };

    assert.equal(displayLayer.getScreenLineCount(), 2001);
    assert.deepEqual(displayLayer.screenLineLengths.slice(0, 3), [500, 500, 500]);
    assert.equal(displayLayer.screenLineLengths.at(-1), 3);
    assert.equal(ratioCallCount, 128);

    ratioCallCount = 0;
    buffer.insert(Point(0, 500_000), "x");
    assert.equal(displayLayer.getScreenLineCount(), 2001);
    assert.equal(displayLayer.screenLineLengths.at(-1), 4);
    assert.equal(ratioCallCount, 128);
  });

  it("matches the general wrapping algorithm before and after edits", () => {
    const text = "x".repeat(20_003);
    const fast = buildDisplayLayer(text, { softWrapColumn: 500 });
    const reference = buildDisplayLayer(text, {
      softWrapColumn: 500,
      ratioForCharacter: () => 1,
      isWrapBoundary(previousCharacter, character) {
        return (
          (previousCharacter === " " || previousCharacter === "\t") &&
          character !== " " &&
          character !== "\t"
        );
      },
    });

    const positions = [
      Point(0, 0),
      Point(0, 499),
      Point(0, 500),
      Point(0, 501),
      Point(0, 10_000),
      Point(0, 20_003),
    ];
    expectEquivalentLayouts(fast.displayLayer, reference.displayLayer, positions);

    fast.buffer.insert(Point(0, 7777), "xxx");
    reference.buffer.insert(Point(0, 7777), "xxx");
    expectEquivalentLayouts(fast.displayLayer, reference.displayLayer, positions);

    fast.buffer.delete([
      [0, 100],
      [0, 2300],
    ]);
    reference.buffer.delete([
      [0, 100],
      [0, 2300],
    ]);
    expectEquivalentLayouts(fast.displayLayer, reference.displayLayer, [
      Point(0, 0),
      Point(0, 499),
      Point(0, 500),
      Point(0, 17_806),
    ]);
  });

  it("inlines standard ASCII widths and wrap boundaries on long prose-like rows", () => {
    const text = "alpha beta-gamma/delta ".repeat(1000);
    let ratioCallCount = 0;
    const fast = buildDisplayLayer(text, {
      softWrapColumn: 73,
      softWrapHangingIndent: 2,
      ratioForCharacter() {
        ratioCallCount++;
        return 1;
      },
      isWrapBoundary,
    });
    const reference = buildDisplayLayer(text, {
      softWrapColumn: 73,
      softWrapHangingIndent: 2,
      ratioForCharacter: () => 1,
      isWrapBoundary(previousCharacter, character) {
        return (
          (previousCharacter === " " ||
            previousCharacter === "\t" ||
            previousCharacter === "-" ||
            previousCharacter === "/") &&
          character !== " " &&
          character !== "\t"
        );
      },
    });

    expectEquivalentLayouts(fast.displayLayer, reference.displayLayer, [
      Point(0, 0),
      Point(0, 72),
      Point(0, 10_000),
      Point(0, text.length),
    ]);
    assert.ok(ratioCallCount < 200);

    ratioCallCount = 0;
    fast.buffer.insert(Point(0, 12_345), "z");
    reference.buffer.insert(Point(0, 12_345), "z");
    expectEquivalentLayouts(fast.displayLayer, reference.displayLayer, [
      Point(0, 12_344),
      Point(0, 12_345),
      Point(0, text.length + 1),
    ]);
    assert.ok(ratioCallCount < 200);
  });

  it("finds trailing whitespace through bounded source reads", (testContext) => {
    const { buffer, displayLayer } = buildDisplayLayer(
      `prefix${" ".repeat(100_000)}\n\t \t\nplain`,
      {},
    );
    const characterReads = testContext.mock.method(buffer, "getCharacterAtPosition");
    testContext.mock.method(
      buffer,
      "lineForRow",
      ((value) => () => {
        throw typeof value === "string" ? new Error(value) : value;
      })("Whole-line read"),
    );

    assert.equal(displayLayer.findTrailingWhitespaceStartColumn(0), 6);
    assert.equal(displayLayer.findTrailingWhitespaceStartColumn(1), 0);
    assert.equal(displayLayer.findTrailingWhitespaceStartColumn(2), 5);
    assert.ok(!(characterReads.mock.callCount() > 0));
  });
});

function expectEquivalentLayouts(actual, expected, bufferPositions) {
  actual.populateSpatialIndexIfNeeded(Infinity, Infinity);
  expected.populateSpatialIndexIfNeeded(Infinity, Infinity);

  assert.deepEqual(actual.screenLineLengths.slice(), expected.screenLineLengths.slice());
  assert.deepEqual(actual.tabCounts.slice(), expected.tabCounts.slice());
  assert.deepEqual(
    toArray(actual.getRightmostScreenPosition()),
    toArray(expected.getRightmostScreenPosition()),
  );
  assert.deepEqual(
    serializeChanges(actual.spatialIndex.getChanges()),
    serializeChanges(expected.spatialIndex.getChanges()),
  );
  assert.equal(actual.getText(), expected.getText());

  for (const position of bufferPositions) {
    const actualScreenPosition = actual.translateBufferPosition(position);
    const expectedScreenPosition = expected.translateBufferPosition(position);
    assert.deepEqual(toArray(actualScreenPosition), toArray(expectedScreenPosition));
    assert.deepEqual(
      toArray(actual.translateScreenPosition(actualScreenPosition)),
      toArray(expected.translateScreenPosition(expectedScreenPosition)),
    );
  }
}

function serializeChanges(changes) {
  return changes.map(({ oldStart, oldEnd, newStart, newEnd }) => ({
    oldStart: toArray(oldStart),
    oldEnd: toArray(oldEnd),
    newStart: toArray(newStart),
    newEnd: toArray(newEnd),
  }));
}

function toArray(point) {
  return [point.row, point.column];
}
