const { isEqual } = require("@lumine-code/underscore-plus");
const assert = require("node:assert/strict");
const Point = require("../../src/text/point");

const EOL_INVISIBLE = "¬";
const CR_INVISIBLE = "¤";
const LINE_ENDING_INVISIBLES_REGEXP = new RegExp(`${CR_INVISIBLE}?${EOL_INVISIBLE}?$`);
function verifyChangeEvent(displayLayer, fn) {
  let displayLayerCopy = displayLayer.copy();
  const previousTokenLines = getTokens(displayLayerCopy);
  displayLayerCopy.destroy();

  const allChanges = [];
  const disposable = displayLayer.onDidChange((changes) => {
    allChanges.push(...changes);
  });
  fn();
  disposable.dispose();

  displayLayerCopy = displayLayer.copy();
  const expectedTokenLines = getTokens(displayLayerCopy);
  updateTokenLines(previousTokenLines, displayLayerCopy, allChanges);
  displayLayerCopy.destroy();
  assert.ok(isEqual(previousTokenLines, expectedTokenLines));
}

function verifyLineLengths(displayLayer) {
  const rowCount = getComputedScreenLineCount(displayLayer);
  const screenLines = displayLayer.getScreenLines(0, rowCount);
  for (let row = 0; row < rowCount; row++) {
    let text = screenLines[row].lineText.replace(LINE_ENDING_INVISIBLES_REGEXP, "");
    assert.equal(displayLayer.lineLengthForScreenRow(row), text.length);
  }
}

function expectPositionTranslations(displayLayer, translations) {
  for (const [screenPosition, bufferPositions] of translations) {
    if (Array.isArray(bufferPositions)) {
      const [backwardBufferPosition, forwardBufferPosition] = bufferPositions;

      assert.ok(
        isEqual(
          displayLayer.translateScreenPosition(screenPosition, {
            clipDirection: "backward",
          }),
          backwardBufferPosition,
        ),
        `translateScreenPosition(Point${screenPosition}, {clipDirection: 'backward'})`,
      );

      assert.ok(
        isEqual(
          displayLayer.translateScreenPosition(screenPosition, {
            clipDirection: "forward",
          }),
          forwardBufferPosition,
        ),
        `translateScreenPosition(Point${screenPosition}, {clipDirection: 'forward'})`,
      );

      assert.ok(
        isEqual(
          displayLayer.clipScreenPosition(screenPosition, {
            clipDirection: "backward",
          }),
          displayLayer.translateBufferPosition(backwardBufferPosition, {
            clipDirection: "backward",
          }),
        ),
        `clipScreenPosition(Point${screenPosition}, {clipDirection: 'backward'})`,
      );

      assert.ok(
        isEqual(
          displayLayer.clipScreenPosition(screenPosition, {
            clipDirection: "forward",
          }),
          displayLayer.translateBufferPosition(forwardBufferPosition, {
            clipDirection: "forward",
          }),
        ),
        `clipScreenPosition(Point${screenPosition}, {clipDirection: 'forward'})`,
      );
    } else {
      const bufferPosition = bufferPositions;
      assert.ok(
        isEqual(displayLayer.translateScreenPosition(screenPosition), bufferPosition),
        `translateScreenPosition(Point${screenPosition})`,
      );
      assert.ok(
        isEqual(
          displayLayer.translateScreenPosition(screenPosition, { clipDirection: "forward" }),
          bufferPosition,
        ),
        `translateScreenPosition(Point${screenPosition}, {clipDirection: 'forward'})`,
      );
      assert.ok(
        isEqual(
          displayLayer.translateScreenPosition(screenPosition, { clipDirection: "backward" }),
          bufferPosition,
        ),
        `translateScreenPosition(Point${screenPosition}, {clipDirection: 'backward'})`,
      );
      assert.ok(
        isEqual(displayLayer.translateBufferPosition(bufferPosition), screenPosition),
        `translateScreenPosition(Point${bufferPosition})`,
      );
      assert.ok(
        isEqual(
          displayLayer.translateBufferPosition(bufferPosition, { clipDirection: "forward" }),
          screenPosition,
        ),
        `translateScreenPosition(Point${bufferPosition}, {clipDirection: 'forward'})`,
      );
      assert.ok(
        isEqual(
          displayLayer.translateBufferPosition(bufferPosition, { clipDirection: "backward" }),
          screenPosition,
        ),
        `translateScreenPosition(Point${bufferPosition}, {clipDirection: 'backward'})`,
      );
    }
  }
}

function expectTokenBoundaries(displayLayer, expectedTokens) {
  const tokenLines = getTokenBoundaries(displayLayer);

  for (const [screenRow, tokens] of tokenLines.entries()) {
    let screenColumn = 0;

    for (const token of tokens) {
      if (expectedTokens.length === 0) {
        throw new Error("There are more tokens than expected.");
      }

      const { text, open, close } = expectedTokens.shift();

      assert.ok(
        isEqual(token.text, text),
        "Text of token with start position " + Point(screenRow, screenColumn),
      );

      assert.ok(
        isEqual(token.closeTags, close),
        "Close tags of token with start position " + Point(screenRow, screenColumn),
      );

      assert.ok(
        isEqual(token.openTags, open),
        "Open tags of token with start position: " + Point(screenRow, screenColumn),
      );

      screenColumn += token.text.length;
    }
  }
}

const getTokens = function (
  displayLayer,
  startRow = 0,
  endRow = displayLayer.getScreenLineCount(),
) {
  const containingTags = [];
  const tokenLines = [];

  for (const line of getTokenBoundaries(displayLayer, startRow, endRow)) {
    const tokenLine = [];
    for (const { closeTags, openTags, text } of line) {
      for (let i = 0; i < closeTags.length; i++) {
        containingTags.pop();
      }

      for (const openTag of openTags) {
        containingTags.push(openTag);
      }

      tokenLine.push({
        tags: containingTags.slice().sort(),
        text: text,
      });
    }
    tokenLines.push(tokenLine);
  }
  return tokenLines;
};

function getTokenBoundaries(
  displayLayer,
  startRow = 0,
  endRow = displayLayer.getScreenLineCount(),
) {
  const tokenLines = [];

  for (const { lineText, tags } of displayLayer.getScreenLines(startRow, endRow)) {
    const tokens = [];
    let startIndex = 0;
    let closeTags = [];
    let openTags = [];

    for (const tag of tags) {
      if (displayLayer.isCloseTag(tag)) {
        closeTags.push(displayLayer.classNameForTag(tag));
      } else if (displayLayer.isOpenTag(tag)) {
        openTags.push(displayLayer.classNameForTag(tag));
      } else {
        tokens.push({
          closeTags: closeTags,
          openTags: openTags,
          text: lineText.substr(startIndex, tag),
        });

        startIndex += tag;
        closeTags = [];
        openTags = [];
      }
    }

    if (closeTags.length > 0 || openTags.length > 0) {
      tokens.push({
        closeTags: closeTags,
        openTags: openTags,
        text: "",
      });
    }

    tokenLines.push(tokens);
  }

  return tokenLines;
}

function updateTokenLines(tokenLines, displayLayer, changes) {
  for (const { oldRange, newRange } of changes || []) {
    const newTokenLines = getTokens(displayLayer, newRange.start.row, newRange.end.row);
    tokenLines.splice(newRange.start.row, oldRange.end.row - oldRange.start.row, ...newTokenLines);
  }
}

function getComputedScreenLineCount(displayLayer) {
  return displayLayer.screenLineLengths.length;
}

module.exports = {
  EOL_INVISIBLE,
  CR_INVISIBLE,
  LINE_ENDING_INVISIBLES_REGEXP,
  verifyChangeEvent,
  verifyLineLengths,
  expectPositionTranslations,
  expectTokenBoundaries,
  getTokenBoundaries,
  getComputedScreenLineCount,
};
