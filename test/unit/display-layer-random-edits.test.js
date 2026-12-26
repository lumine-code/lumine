const { isEqual } = require("@lumine-code/underscore-plus");
const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const createRandom = require("../../spec/helpers/seeded-random");
const TextBuffer = require("../../src/buffer/text-buffer");
const Point = require("../../src/text/point");
const Range = require("../../src/text/range");
const { buildRandomLines, getRandomBufferRange } = require("../../spec/text-buffer-helpers/random");
const TestLanguageMode = require("../../spec/text-buffer-helpers/test-language-mode");
const {
  EOL_INVISIBLE,
  CR_INVISIBLE,
  verifyChangeEvent,
  verifyLineLengths,
  getTokenBoundaries,
  getComputedScreenLineCount,
} = require("../helpers/display-layer");

describe("DisplayLayer", () => {
  it("updates the displayed text correctly when the underlying buffer changes", () => {
    const initialSeed = createRandom.seed() >>> 0;

    for (let i = -1; i < 200; i++) {
      const seed = i === -1 ? 1798249125610 : initialSeed + i;
      const random = createRandom(seed);
      const buffer = new TextBuffer({ text: buildRandomLines(random, 20) });

      try {
        const invisibles = {};

        if (random(2) > 0) {
          invisibles.space = "•";
        }

        if (random(2) > 0) {
          invisibles.eol = EOL_INVISIBLE;
        }

        if (random(2) > 0) {
          invisibles.cr = CR_INVISIBLE;
        }

        const foldIds = [];
        const softWrapColumn = random(2) ? random.intBetween(5, 80) : null;
        const foldsMarkerLayer = random(2) ? createFoldsMarkerLayer(random, buffer, foldIds) : null;

        const displayLayer = buffer.addDisplayLayer({
          tabLength: 4,
          invisibles: invisibles,
          softWrapColumn: softWrapColumn,
          foldsMarkerLayer: foldsMarkerLayer,
        });

        const languageMode = new TestLanguageMode([], buffer, random);
        buffer.setLanguageMode(languageMode);
        displayLayer.getText(0, 3);
        let undoableChanges = 0;
        let redoableChanges = 0;
        const screenLinesById = new Map();

        for (let j = 0; j < 10; j++) {
          const k = random(11);

          if (k < 2) {
            createRandomFold(random, displayLayer, foldIds);
          } else if (k < 4 && foldIds.length > 0) {
            destroyRandomFold(random, displayLayer, foldIds);
          } else if (k < 5 && foldIds.length > 0) {
            displayLayer.destroyAllFolds();
            foldIds.length = 0;
          } else if (k < 6 && undoableChanges > 0) {
            undoableChanges--;
            redoableChanges++;
            performUndo(random, displayLayer);
          } else if (k < 7 && redoableChanges > 0) {
            undoableChanges++;
            redoableChanges--;
            performRedo(random, displayLayer);
          } else if (k < 8) {
            languageMode.emitHighlightingChangeEvent(getRandomBufferRange(random, buffer));
          } else if (k < 10) {
            undoableChanges++;
            performRandomChange(random, displayLayer);
          } else {
            const softWrapColumn = random(2) ? random.intBetween(5, 80) : null;
            displayLayer.reset({ softWrapColumn });
          }

          if (!hasComputedAllScreenRows(displayLayer)) {
            performReadOutsideOfIndexedRegion(random, displayLayer);
          }

          const freshDisplayLayer = displayLayer.copy();
          freshDisplayLayer.getScreenLines();
          if (!Number.isFinite(displayLayer.softWrapColumn)) {
            verifyLineLengths(displayLayer);
          }
          verifyTokenConsistency(displayLayer);
          verifyText(random, displayLayer, freshDisplayLayer);
          verifyRightmostScreenPosition(freshDisplayLayer);
          verifyScreenLineIds(displayLayer, screenLinesById);
          verifyPositionTranslations(random, displayLayer);
          verifyScreenColumnBlockTranslations(random, displayLayer);
        }
      } catch (error) {
        console.log(`Reproduce with LUMINE_TEST_SEED=${seed}`);
        throw error;
      } finally {
        buffer.destroy();
      }
    }
  });
});
function performRandomChange(random, displayLayer) {
  const text = buildRandomLines(random, 4);
  const range = getRandomBufferRange(random, displayLayer.buffer);

  verifyChangeEvent(displayLayer, () => {
    displayLayer.buffer.setTextInRange(range, text);
  });
}

function performUndo(random, displayLayer) {
  verifyChangeEvent(displayLayer, () => {
    displayLayer.buffer.undo();
  });
}

function performRedo(random, displayLayer) {
  verifyChangeEvent(displayLayer, () => {
    displayLayer.buffer.redo();
  });
}

function createFoldsMarkerLayer(random, buffer, foldIds) {
  const markerLayer = buffer.addMarkerLayer({
    maintainHistory: false,
    persistent: true,
    destroyInvalidatedMarkers: true,
  });
  for (let i = 0, n = random(5); i < n; i++) {
    foldIds.push(markerLayer.markRange(getRandomBufferRange(random, buffer)).id);
  }
  return markerLayer;
}

function createRandomFold(random, displayLayer, foldIds) {
  const bufferRange = getRandomBufferRange(random, displayLayer.buffer);

  verifyChangeEvent(displayLayer, () => {
    foldIds.push(displayLayer.foldBufferRange(bufferRange));
  });
}

function destroyRandomFold(random, displayLayer, foldIds) {
  const foldIndex = random(foldIds.length - 1);

  verifyChangeEvent(displayLayer, () => {
    displayLayer.destroyFold(foldIds.splice(foldIndex, 1)[0]);
  });
}

function performReadOutsideOfIndexedRegion(random, displayLayer) {
  const computedRowCount = getComputedScreenLineCount(displayLayer);
  const row = random.intBetween(computedRowCount, computedRowCount + 10);
  displayLayer.getScreenLines(0, row);
}

function verifyText(random, displayLayer, freshDisplayLayer) {
  const startRow = random(getComputedScreenLineCount(displayLayer));
  const endRow = random.intBetween(startRow, getComputedScreenLineCount(displayLayer));
  const text = displayLayer.getText(startRow, endRow);
  const expectedText = freshDisplayLayer.getText().split("\n").slice(startRow, endRow).join("\n");
  assert.equal(
    JSON.stringify(text),
    JSON.stringify(expectedText),
    `Text for rows ${startRow} - ${endRow}`,
  );
}

function verifyTokenConsistency(displayLayer) {
  const containingTags = [];

  for (const tokens of getTokenBoundaries(
    displayLayer,
    0,
    getComputedScreenLineCount(displayLayer),
  )) {
    for (const { closeTags, openTags } of tokens) {
      for (const tag of closeTags) {
        const mostRecentOpenTag = containingTags.pop();
        assert.equal(mostRecentOpenTag, tag);
      }

      containingTags.push(...openTags);
    }

    assert.ok(isEqual(containingTags, []));
  }

  assert.ok(isEqual(containingTags, []));
}

function verifyRightmostScreenPosition(displayLayer) {
  let maxLineLength = -1;
  const longestScreenRows = new Set();

  for (let row = 0, rowCount = displayLayer.getScreenLineCount(); row < rowCount; row++) {
    const length = displayLayer.lineLengthForScreenRow(row);

    if (length > maxLineLength) {
      longestScreenRows.clear();
      maxLineLength = length;
    }

    if (length >= maxLineLength) {
      longestScreenRows.add(row);
    }
  }

  const rightmostScreenPosition = displayLayer.getRightmostScreenPosition();
  assert.equal(rightmostScreenPosition.column, maxLineLength);
  assert.equal(longestScreenRows.has(rightmostScreenPosition.row), true);
}

function verifyScreenLineIds(displayLayer, screenLinesById) {
  for (const screenLine of displayLayer.getScreenLines(
    0,
    getComputedScreenLineCount(displayLayer),
  )) {
    if (screenLinesById.has(screenLine.id)) {
      assert.ok(isEqual(screenLinesById.get(screenLine.id), screenLine));
    } else {
      screenLinesById.set(screenLine.id, screenLine);
    }
  }
}

function verifyPositionTranslations(random, displayLayer) {
  for (let i = 0; i < 20; i++) {
    const screenRow = random(getComputedScreenLineCount(displayLayer));
    if (displayLayer.lineLengthForScreenRow(screenRow) === 0) continue;
    const screenColumn = random(displayLayer.lineLengthForScreenRow(screenRow));
    const screenCharacter = displayLayer.getScreenLines(screenRow, screenRow + 1)[0].lineText[
      screenColumn
    ];

    if (!/[a-z]/.test(screenCharacter)) continue;

    const screenPosition = Point(screenRow, screenColumn);
    const bufferPosition = displayLayer.translateScreenPosition(screenPosition);
    const bufferCharacter = displayLayer.buffer.lineForRow(bufferPosition.row)[
      bufferPosition.column
    ];

    assert.equal(
      bufferCharacter,
      screenCharacter,
      `Screen position: ${screenPosition}, Buffer position: ${bufferPosition}`,
    );
    assert.ok(
      isEqual(displayLayer.translateBufferPosition(bufferPosition), screenPosition),
      `translateBufferPosition(${bufferPosition})`,
    );

    const nextBufferPosition = bufferPosition.traverse(Point(0, 1));
    const nextScreenPosition = displayLayer.translateBufferPosition(nextBufferPosition);
    assert.equal(
      nextScreenPosition.isGreaterThan(screenPosition),
      true,
      `translateBufferPosition(${nextBufferPosition}) > translateBufferPosition(${bufferPosition})`,
    );
  }
}

function verifyScreenColumnBlockTranslations(random, displayLayer) {
  const screenLineCount = getComputedScreenLineCount(displayLayer);
  for (let i = 0; i < 5; i++) {
    const startRow = random(screenLineCount);
    const endRow = startRow + random(screenLineCount - startRow);
    const startColumn = random(20);
    const endColumn = random(20);
    const entries = displayLayer.translateScreenColumnBlock(
      startRow,
      endRow,
      startColumn,
      endColumn,
    );

    assert.equal(entries.length, endRow - startRow + 1);
    for (let row = startRow; row <= endRow; row++) {
      const entry = entries[row - startRow];
      const expectedRange = Range(
        displayLayer.translateScreenPosition(Point(row, startColumn)),
        displayLayer.translateScreenPosition(Point(row, endColumn)),
      );
      const where = `row ${row} of block [${startRow}..${endRow}] x [${startColumn}, ${endColumn}]`;
      assert.ok(isEqual(entry.bufferRange, expectedRange), where);
      if (expectedRange.isEmpty()) {
        assert.equal(
          entry.screenColumn,
          displayLayer.translateBufferPosition(expectedRange.start).column,
          where,
        );
      } else {
        assert.equal(entry.screenColumn, null, where);
      }
    }
  }
}

function hasComputedAllScreenRows(displayLayer) {
  assert.ok(!(displayLayer.indexedBufferRowCount > displayLayer.buffer.getLineCount()));
  return displayLayer.indexedBufferRowCount === displayLayer.buffer.getLineCount();
}
