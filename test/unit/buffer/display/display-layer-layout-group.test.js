const { describe, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const TextBuffer = require("../../../../src/buffer/text-buffer");

describe("DisplayLayer layout groups", () => {
  const buffers = [];

  afterEach(() => {
    while (buffers.length > 0) buffers.pop().destroy();
  });

  function buildBuffer(text) {
    const buffer = new TextBuffer({ text });
    buffers.push(buffer);
    return buffer;
  }

  it("updates one copied layout and lets its siblings adopt the result", (t) => {
    const buffer = buildBuffer(`${"x".repeat(100_000)}\ntail`);
    const source = buffer.addDisplayLayer({ softWrapColumn: 500 });
    source.getScreenLines();
    const copy = source.copy();
    assert.equal(copy.layoutState, source.layoutState);
    copy.getScreenLines();
    const sourceTailId = source.cachedScreenLines.at(-1).id;
    const copyTailId = copy.cachedScreenLines.at(-1).id;
    const sourceUpdates = t.mock.method(source, "updateSpatialIndex");
    const copyUpdates = t.mock.method(copy, "updateSpatialIndex");
    const sourceEvents = t.mock.fn();
    const copyEvents = t.mock.fn();
    source.onDidChange(sourceEvents);
    copy.onDidChange(copyEvents);

    buffer.insert([0, 50_000], "y");

    assert.equal(sourceUpdates.mock.callCount() + copyUpdates.mock.callCount(), 1);
    assert.equal(copy.layoutState, source.layoutState);
    expectEquivalentSpatialState(source, copy);
    assert.equal(sourceEvents.mock.callCount(), 1);
    assert.equal(copyEvents.mock.callCount(), 1);
    assert.equal(source.cachedScreenLines.at(-1).id, sourceTailId);
    assert.equal(copy.cachedScreenLines.at(-1).id, copyTailId);
  });

  it("shares background indexing while keeping each member's screen-line cache local", (t) => {
    const buffer = buildBuffer(`${"x".repeat(20_000)}\n${"y".repeat(20_000)}`);
    const source = buffer.addDisplayLayer({ softWrapColumn: 500 });
    source.getScreenLines(0, 2);
    const copy = source.copy();
    const sourceProgress = t.mock.method(source, "updateSpatialIndex");
    const copyProgress = t.mock.method(copy, "updateSpatialIndex");
    copy.populateSpatialIndexIfNeeded(Infinity, Infinity);
    assert.equal(sourceProgress.mock.callCount(), 0);
    assert.notEqual(copyProgress.mock.callCount(), 0);
    assert.equal(copy.indexedBufferRowCount, source.indexedBufferRowCount);
    assert.notEqual(copy.cachedScreenLines, source.cachedScreenLines);
    sourceProgress.mock.resetCalls();
    copyProgress.mock.resetCalls();

    buffer.insert([0, 10_000], "z");

    assert.equal(sourceProgress.mock.callCount() + copyProgress.mock.callCount(), 1);
    expectEquivalentSpatialState(source, copy);

    buffer.insert([1, 10_000], "q");
    expectEquivalentSpatialState(source, copy);
    const targetScreenRow = source.translateBufferPosition([1, 10_000]).row;
    assert.deepEqual(
      source.getScreenLines(targetScreenRow, targetScreenRow + 2).map(lineText),
      copy.getScreenLines(targetScreenRow, targetScreenRow + 2).map(lineText),
    );
  });

  it("separates copies when their layout settings or folds diverge", (t) => {
    const buffer = buildBuffer(`${"x".repeat(10_000)}\nsecond\nthird`);
    const source = buffer.addDisplayLayer({ softWrapColumn: 500 });
    const settingsCopy = source.copy();
    const foldsCopy = source.copy();

    settingsCopy.reset({ softWrapColumn: 250 });
    foldsCopy.foldBufferRange([
      [1, 0],
      [2, 3],
    ]);
    assert.notEqual(settingsCopy.layoutGroupId, source.layoutGroupId);
    assert.notEqual(foldsCopy.layoutGroupId, source.layoutGroupId);
    assert.notEqual(settingsCopy.layoutState, source.layoutState);
    assert.notEqual(foldsCopy.layoutState, source.layoutState);
    for (const displayLayer of [source, settingsCopy, foldsCopy]) {
      displayLayer.populateSpatialIndexIfNeeded(Infinity, Infinity);
    }

    const sourceUpdates = t.mock.method(source, "updateSpatialIndex");
    const settingsUpdates = t.mock.method(settingsCopy, "updateSpatialIndex");
    const foldsUpdates = t.mock.method(foldsCopy, "updateSpatialIndex");
    buffer.insert([0, 5000], "z");

    assert.equal(sourceUpdates.mock.callCount(), 1);
    assert.equal(settingsUpdates.mock.callCount(), 1);
    assert.equal(foldsUpdates.mock.callCount(), 1);
    assert.notEqual(source.getScreenLineCount(), settingsCopy.getScreenLineCount());
  });
});

function expectEquivalentSpatialState(left, right) {
  assert.equal(right.indexedBufferRowCount, left.indexedBufferRowCount);
  assert.deepEqual(right.screenLineLengths.slice(), left.screenLineLengths.slice());
  assert.deepEqual(right.tabCounts.slice(), left.tabCounts.slice());
  assert.deepEqual(
    [right.rightmostScreenPosition.row, right.rightmostScreenPosition.column],
    [left.rightmostScreenPosition.row, left.rightmostScreenPosition.column],
  );
  assert.deepEqual(
    serializeChanges(right.spatialIndex.getChanges()),
    serializeChanges(left.spatialIndex.getChanges()),
  );
}

function serializeChanges(changes) {
  return changes.map(({ oldStart, oldEnd, newStart, newEnd }) => ({
    oldStart: [oldStart.row, oldStart.column],
    oldEnd: [oldEnd.row, oldEnd.column],
    newStart: [newStart.row, newStart.column],
    newEnd: [newEnd.row, newEnd.column],
  }));
}

function lineText(screenLine) {
  return screenLine.lineText;
}
