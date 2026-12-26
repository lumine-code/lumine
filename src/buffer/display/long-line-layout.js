const Point = require("../../text/point");
const { SCREEN_LINE_STARTS_IN_LEADING_WHITESPACE } = require("./screen-line-constants");
const { isWrapBoundary: defaultIsWrapBoundary } = require("../../text/unicode");

const SIMPLE_LINE_FAST_PATH_MIN_LENGTH = 4096;
const ASCII_WRAP_BOUNDARY_NONE = 0;
const ASCII_WRAP_BOUNDARY_WHITESPACE = 1;
const ASCII_WRAP_BOUNDARY_STANDARD = 2;
const ASCII_WRAP_WITHOUT_DELIMITERS = 1 << 2;
const ASCII_EVENT_DENSITY_SAMPLE_SIZE = 4096;
const ASCII_EVENT_DENSITY_LIMIT = 0.25;
const WHITESPACE_WRAP_BOUNDARY_CHARACTERS = [" "];
const STANDARD_WRAP_BOUNDARY_CHARACTERS = [" ", "-", "/"];
const WHITESPACE_EVENT_BOUNDARY_CHARACTERS = [" ", "\t"];
const STANDARD_EVENT_BOUNDARY_CHARACTERS = [" ", "\t", "-", "/"];
// eslint-disable-next-line no-control-regex
const ASCII_ONLY_REGEXP = /^[\x00-\x7f]*$/;
const ASCII_WITHOUT_WHITESPACE_REGEXP = /^[^\t \u0080-\uffff]*$/;
const ASCII_WITHOUT_STANDARD_WRAP_BOUNDARIES_REGEXP = /^[^\t \x2d\x2f\u0080-\uffff]*$/;
const WRAP_READ_UNITS = 4096;

function isWordStart(previousCharacter, character) {
  return (
    (previousCharacter === " " || previousCharacter === "\t") &&
    character !== " " &&
    character !== "\t"
  );
}

function unitRatio() {
  return 1;
}

// Plan new wrap boundaries without changing screen rows or cached presentation.
function planWrappedRowReflow(displayLayer, prepared) {
  if (
    prepared.layoutState !== displayLayer.layoutState ||
    prepared.ratioForCharacter !== displayLayer.ratioForCharacter ||
    prepared.isWrapBoundary !== displayLayer.isWrapBoundary
  ) {
    return;
  }
  const { oldRange, newRange } = prepared.change;
  const { row, column: editColumn } = oldRange.start;
  const oldEnd = oldRange.end.column;
  const newEnd = newRange.end.column;
  const delta = newEnd - oldEnd;
  const source = displayLayer.buffer.getTextSnapshot();
  const lineStart = source.lineStart(row);
  const length = displayLayer.buffer.lineLengthForRow(row);
  const width = displayLayer.softWrapColumn;
  if (
    length < SIMPLE_LINE_FAST_PATH_MIN_LENGTH ||
    length !== prepared.length + delta ||
    newEnd > length ||
    source.charCodeAt(lineStart) === 32 ||
    displayLayer.foldsMarkerLayer.findMarkers({ intersectsRow: row }).length > 0
  ) {
    return;
  }
  const mode = asciiWrapModeAfterEdit(
    source,
    lineStart + editColumn,
    lineStart + newEnd,
    prepared.mode,
  );
  if (mode === ASCII_WRAP_BOUNDARY_NONE) return;

  // A wrap before the edit can look ahead a full screen row to find its
  // break. Including that complete lookahead preserves the prefix.
  let restart = Math.max(0, editColumn - width - 1);
  if (restart > 0) {
    const oldLineStart = prepared.source.lineStart(row);
    const oldLastNonSpace =
      prepared.length -
      prepared.source.trailingHorizontalWhitespace(oldLineStart, oldLineStart + prepared.length) -
      1;
    if (oldLastNonSpace < oldEnd) {
      // Whitespace presentation can change farther left than the wraps.
      const newLastNonSpace =
        length - source.trailingHorizontalWhitespace(lineStart, lineStart + length) - 1;
      restart = Math.min(restart, oldLastNonSpace, newLastNonSpace);
    }
  }

  const startScreenRow = displayLayer.translateBufferPositionWithSpatialIndex(
    Point(row, restart),
    "forward",
  ).row;
  const start = displayLayer.translateScreenPositionWithSpatialIndex(
    Point(startScreenRow, 0),
    "forward",
    true,
  ).column;
  const reader = boundedWrapReader(source, lineStart, length);
  const lengths = [];
  let column = start;
  let oldStop = prepared.length;
  let newStop = length;
  let oldEndScreenRow =
    displayLayer.translateBufferPositionWithSpatialIndex(Point(row, prepared.length), "forward")
      .row + 1;
  const fixedWraps = (mode & ASCII_WRAP_WITHOUT_DELIMITERS) !== 0;
  const canConverge = !fixedWraps || delta % width === 0;
  let oldBoundary;
  let oldBoundaryRow;
  while (length - column > width) {
    const wrap =
      fixedWraps || (prepared.mode & ASCII_WRAP_WITHOUT_DELIMITERS && column >= newEnd)
        ? column + width
        : asciiWrapColumn(reader, column, width, mode);
    lengths.push(wrap - column);
    const oldWrap = wrap - delta;
    if (canConverge && wrap >= newEnd && oldWrap > start && oldWrap < prepared.length) {
      if (oldBoundary === undefined) {
        const hunk = displayLayer.spatialIndex.changeForOldPosition(Point(row, oldWrap));
        oldBoundary = hunk?.oldStart.row === row ? hunk.oldStart.column : start;
        oldBoundaryRow = hunk?.oldStart.row === row ? hunk.newEnd.row : startScreenRow;
      }
      while (oldBoundary < oldWrap) {
        oldBoundary += displayLayer.screenLineLengths.get(oldBoundaryRow++);
      }
      if (oldBoundary === oldWrap) {
        // This boundary starts the same unchanged suffix in both revisions.
        // Keep its existing hunk, row metadata, and cached presentation.
        oldStop = oldWrap;
        newStop = wrap;
        oldEndScreenRow = oldBoundaryRow;
        break;
      }
    }
    column = wrap;
  }
  if (newStop === length) lengths.push(length - column);
  return { row, start, oldStop, newStop, startScreenRow, oldEndScreenRow, lengths, mode };
}

function asciiWrapBoundaryModeForLine(displayLayer, line, lineLength) {
  if (lineLength < SIMPLE_LINE_FAST_PATH_MIN_LENGTH) return ASCII_WRAP_BOUNDARY_NONE;
  if (!ASCII_ONLY_REGEXP.test(line)) return ASCII_WRAP_BOUNDARY_NONE;
  if (
    displayLayer.ratioForCharacter !== unitRatio &&
    !asciiCharactersHaveUnitWidth(displayLayer.ratioForCharacter)
  ) {
    return ASCII_WRAP_BOUNDARY_NONE;
  }

  if (displayLayer.isWrapBoundary === isWordStart) return ASCII_WRAP_BOUNDARY_WHITESPACE;
  if (displayLayer.isWrapBoundary === defaultIsWrapBoundary) return ASCII_WRAP_BOUNDARY_STANDARD;
  return ASCII_WRAP_BOUNDARY_NONE;
}

function asciiWrapModeAfterEdit(source, start, end, mode) {
  const delimiters =
    mode & ASCII_WRAP_BOUNDARY_STANDARD
      ? ASCII_WITHOUT_STANDARD_WRAP_BOUNDARIES_REGEXP
      : ASCII_WITHOUT_WHITESPACE_REGEXP;
  for (let position = start; position < end; position += WRAP_READ_UNITS) {
    const text = source.slice(position, Math.min(position + WRAP_READ_UNITS, end));
    if (!ASCII_ONLY_REGEXP.test(text) || text.includes("\t")) return ASCII_WRAP_BOUNDARY_NONE;
    if (mode & ASCII_WRAP_WITHOUT_DELIMITERS && !delimiters.test(text))
      mode &= ~ASCII_WRAP_WITHOUT_DELIMITERS;
  }
  return mode;
}

function boundedWrapReader(source, lineStart, length) {
  let start = 0;
  let window = "";
  return (column) => {
    if (column < start || column >= start + window.length) {
      start = Math.floor(column / WRAP_READ_UNITS) * WRAP_READ_UNITS;
      window = source.slice(
        lineStart + start,
        lineStart + Math.min(length, start + WRAP_READ_UNITS),
      );
    }
    return window.charCodeAt(column - start);
  };
}

function asciiWrapColumn(read, start, width, mode) {
  const target = start + width;
  for (let column = target; column > start; column--) {
    const preceding = read(column - 1);
    if (
      (preceding === 32 ||
        (mode === ASCII_WRAP_BOUNDARY_STANDARD && (preceding === 45 || preceding === 47))) &&
      read(column) !== 32
    ) {
      return column;
    }
  }
  return target;
}

function canUseSimpleLineFastPath(displayLayer, line, asciiWrapBoundaryMode) {
  if (!Number.isInteger(displayLayer.softWrapColumn)) return false;
  if (displayLayer.softWrapColumn < 1 || displayLayer.softWrapHangingIndent !== 0) return false;

  if (asciiWrapBoundaryMode === ASCII_WRAP_BOUNDARY_WHITESPACE) {
    if (!ASCII_WITHOUT_WHITESPACE_REGEXP.test(line)) return false;
  } else if (asciiWrapBoundaryMode === ASCII_WRAP_BOUNDARY_STANDARD) {
    if (!ASCII_WITHOUT_STANDARD_WRAP_BOUNDARIES_REGEXP.test(line)) return false;
  } else {
    return false;
  }
  return true;
}

function canUseAsciiBoundaryFastPath(displayLayer, line, asciiWrapBoundaryMode) {
  if (!Number.isInteger(displayLayer.softWrapColumn)) return false;
  if (displayLayer.softWrapColumn < 1 || displayLayer.softWrapHangingIndent !== 0) return false;
  if (line[0] === " " || line.indexOf("\t") >= 0) return false;
  return (
    asciiWrapBoundaryMode === ASCII_WRAP_BOUNDARY_WHITESPACE ||
    asciiWrapBoundaryMode === ASCII_WRAP_BOUNDARY_STANDARD
  );
}

function asciiRunEventsForLine(displayLayer, line, asciiWrapBoundaryMode) {
  if (
    line.length < SIMPLE_LINE_FAST_PATH_MIN_LENGTH ||
    asciiWrapBoundaryMode !== ASCII_WRAP_BOUNDARY_NONE ||
    !displayLayer.hasStandardCharacterWidth() ||
    !displayLayer.hasStandardWrapBoundary()
  ) {
    return null;
  }
  const mode =
    displayLayer.isWrapBoundary === defaultIsWrapBoundary
      ? ASCII_WRAP_BOUNDARY_STANDARD
      : ASCII_WRAP_BOUNDARY_WHITESPACE;
  return canUseAsciiEventFastPath(displayLayer, line, mode, true)
    ? /[\t \x2d\x2f\u0080-\uffff]/g
    : null;
}

function canUseAsciiEventFastPath(
  displayLayer,
  line,
  asciiWrapBoundaryMode,
  includeUnicode = false,
) {
  if (
    asciiWrapBoundaryMode !== ASCII_WRAP_BOUNDARY_WHITESPACE &&
    asciiWrapBoundaryMode !== ASCII_WRAP_BOUNDARY_STANDARD
  ) {
    return false;
  }
  if (!Number.isInteger(displayLayer.softWrapColumn) || displayLayer.softWrapColumn < 1) {
    return false;
  }
  if (!Number.isInteger(displayLayer.tabLength) || displayLayer.tabLength < 1) return false;
  if (
    !Number.isInteger(displayLayer.softWrapHangingIndent) ||
    displayLayer.softWrapHangingIndent < 0
  ) {
    return false;
  }

  // The event scanner wins by jumping over ordinary runs. When delimiters,
  // tabs and wrap points themselves occupy much of the line, its bookkeeping
  // costs more than the compact character loop. Probe bounded windows at the
  // start, middle, and end, and leave dense lines on the general path.
  const sampleLength = Math.min(line.length, ASCII_EVENT_DENSITY_SAMPLE_SIZE);
  const windowLength = line.length <= sampleLength ? sampleLength : Math.floor(sampleLength / 3);
  const windowStarts =
    line.length <= sampleLength
      ? [0]
      : [0, Math.floor((line.length - windowLength) / 2), line.length - windowLength];
  const sampledCharacterCount = windowLength * windowStarts.length;
  let eventCount = Math.ceil(sampledCharacterCount / displayLayer.softWrapColumn);
  const eventLimit = sampledCharacterCount * ASCII_EVENT_DENSITY_LIMIT;
  for (const windowStart of windowStarts) {
    const windowEnd = windowStart + windowLength;
    for (let i = windowStart; i < windowEnd; i++) {
      const character = line[i];
      if (character === "\t") {
        // A tab is both a width-changing event and a possible wrap delimiter.
        eventCount += 2;
      } else if (
        (includeUnicode && character.charCodeAt(0) > 127) ||
        character === " " ||
        ((includeUnicode || asciiWrapBoundaryMode === ASCII_WRAP_BOUNDARY_STANDARD) &&
          (character === "-" || character === "/"))
      ) {
        eventCount++;
      }
      if (eventCount > eventLimit) return false;
    }
  }
  return true;
}

function queueSpatialSplice(
  splices,
  startRow,
  startColumn,
  deletedRows,
  deletedColumns,
  insertedRows,
  insertedColumns,
) {
  splices.push(startRow, startColumn, deletedRows, deletedColumns, insertedRows, insertedColumns);
}

function applyGeometrySplices(patch, splices) {
  if (splices.length === 0) return;

  const packed = new Uint32Array(splices.length);
  for (let i = 0; i < splices.length; i++) {
    packed[i] = Number.isFinite(splices[i]) ? splices[i] : 0xffffffff;
  }
  patch.spliceMany(packed);
}

function populateSpatialIndexForAsciiBoundaryLine(
  displayLayer,
  line,
  screenRow,
  asciiWrapBoundaryMode,
  pendingSpatialSplices,
  insertedScreenLineLengths,
  insertedTabCounts,
  insertedScreenLineStartFlags,
  rightmostInsertedScreenPosition,
) {
  const boundaryCharacters =
    asciiWrapBoundaryMode === ASCII_WRAP_BOUNDARY_WHITESPACE
      ? WHITESPACE_WRAP_BOUNDARY_CHARACTERS
      : STANDARD_WRAP_BOUNDARY_CHARACTERS;
  const nextBoundaryColumns = boundaryCharacters.map((character) => line.indexOf(character));
  const softWrapColumn = displayLayer.softWrapColumn;
  let bufferLineStartColumn = 0;
  let lastBoundaryColumn = 0;
  let currentScreenLineStartFlags = SCREEN_LINE_STARTS_IN_LEADING_WHITESPACE;

  while (line.length - bufferLineStartColumn > softWrapColumn) {
    const targetColumn = bufferLineStartColumn + softWrapColumn;

    while (true) {
      let boundaryCharacterIndex = -1;
      let delimiterColumn = Infinity;
      for (let i = 0; i < nextBoundaryColumns.length; i++) {
        const candidateColumn = nextBoundaryColumns[i];
        if (candidateColumn >= 0 && candidateColumn < delimiterColumn) {
          boundaryCharacterIndex = i;
          delimiterColumn = candidateColumn;
        }
      }

      if (boundaryCharacterIndex < 0 || delimiterColumn + 1 > targetColumn) break;

      const boundaryColumn = delimiterColumn + 1;
      if (boundaryColumn > bufferLineStartColumn && line[boundaryColumn] !== " ") {
        lastBoundaryColumn = boundaryColumn;
      }
      nextBoundaryColumns[boundaryCharacterIndex] = line.indexOf(
        boundaryCharacters[boundaryCharacterIndex],
        boundaryColumn,
      );
    }

    const wrapColumn =
      lastBoundaryColumn > bufferLineStartColumn ? lastBoundaryColumn : targetColumn;
    const screenLineLength = wrapColumn - bufferLineStartColumn;
    queueSpatialSplice(pendingSpatialSplices, screenRow, screenLineLength, 0, 0, 1, 0);
    insertedScreenLineLengths.push(screenLineLength);
    insertedTabCounts.push(0);
    insertedScreenLineStartFlags.push(currentScreenLineStartFlags);
    if (screenLineLength > rightmostInsertedScreenPosition.column) {
      rightmostInsertedScreenPosition.row = screenRow;
      rightmostInsertedScreenPosition.column = screenLineLength;
    }

    screenRow++;
    bufferLineStartColumn = wrapColumn;
    lastBoundaryColumn = 0;
    currentScreenLineStartFlags = 0;
  }

  const finalScreenLineLength = line.length - bufferLineStartColumn;
  insertedScreenLineLengths.push(finalScreenLineLength);
  insertedTabCounts.push(0);
  insertedScreenLineStartFlags.push(currentScreenLineStartFlags);
  if (finalScreenLineLength > rightmostInsertedScreenPosition.column) {
    rightmostInsertedScreenPosition.row = screenRow;
    rightmostInsertedScreenPosition.column = finalScreenLineLength;
  }

  return screenRow;
}

function populateSpatialIndexForAsciiEventLine(
  displayLayer,
  line,
  screenRow,
  asciiWrapBoundaryMode,
  pendingSpatialSplices,
  insertedScreenLineLengths,
  insertedTabCounts,
  insertedScreenLineStartFlags,
  rightmostInsertedScreenPosition,
) {
  const boundaryCharacters =
    asciiWrapBoundaryMode === ASCII_WRAP_BOUNDARY_WHITESPACE
      ? WHITESPACE_EVENT_BOUNDARY_CHARACTERS
      : STANDARD_EVENT_BOUNDARY_CHARACTERS;
  const nextDelimiterColumns = boundaryCharacters.map((character) => line.indexOf(character));
  const softWrapColumn = displayLayer.softWrapColumn;
  const tabLength = displayLayer.tabLength;
  const hangingIndent = displayLayer.softWrapHangingIndent;
  const firstNonWhitespaceBufferColumn = line.search(/[^ \t]/);

  const nextBoundaryColumnAtOrAfter = (minimumColumn) => {
    while (true) {
      let boundaryCharacterIndex = -1;
      let delimiterColumn = Infinity;
      for (let i = 0; i < nextDelimiterColumns.length; i++) {
        const candidateColumn = nextDelimiterColumns[i];
        if (candidateColumn >= 0 && candidateColumn < delimiterColumn) {
          boundaryCharacterIndex = i;
          delimiterColumn = candidateColumn;
        }
      }
      if (boundaryCharacterIndex < 0) return Infinity;

      const boundaryColumn = delimiterColumn + 1;
      nextDelimiterColumns[boundaryCharacterIndex] = line.indexOf(
        boundaryCharacters[boundaryCharacterIndex],
        boundaryColumn,
      );
      if (
        boundaryColumn >= minimumColumn &&
        boundaryColumn < line.length &&
        line[boundaryColumn] !== " " &&
        line[boundaryColumn] !== "\t"
      ) {
        return boundaryColumn;
      }
    }
  };

  let nextBoundaryColumn = nextBoundaryColumnAtOrAfter(0);
  let nextTabColumn = line.indexOf("\t");
  let bufferColumn = 0;
  let unexpandedScreenColumn = 0;
  let expandedScreenColumn = 0;
  let screenLineWidth = 0;
  let firstNonWhitespaceScreenColumn = -1;
  let lastWrapBoundaryUnexpandedScreenColumn = 0;
  let lastWrapBoundaryExpandedScreenColumn = 0;
  let lastWrapBoundaryScreenLineWidth = 0;
  let screenLineBuilderInLeadingWhitespace = true;
  let currentScreenLineStartFlags = SCREEN_LINE_STARTS_IN_LEADING_WHITESPACE;
  const currentScreenLineTabColumns = [];

  const insertSoftLineBreak = () => {
    let indentLength =
      firstNonWhitespaceScreenColumn < softWrapColumn
        ? Math.max(0, firstNonWhitespaceScreenColumn)
        : 0;
    if (indentLength + hangingIndent < softWrapColumn) indentLength += hangingIndent;

    const unexpandedWrapColumn = lastWrapBoundaryUnexpandedScreenColumn || unexpandedScreenColumn;
    const expandedWrapColumn = lastWrapBoundaryExpandedScreenColumn || expandedScreenColumn;
    const wrapWidth = lastWrapBoundaryScreenLineWidth || screenLineWidth;
    queueSpatialSplice(
      pendingSpatialSplices,
      screenRow,
      unexpandedWrapColumn,
      0,
      0,
      1,
      indentLength,
    );
    insertedScreenLineLengths.push(expandedWrapColumn);
    insertedScreenLineStartFlags.push(currentScreenLineStartFlags);
    if (expandedWrapColumn > rightmostInsertedScreenPosition.column) {
      rightmostInsertedScreenPosition.row = screenRow;
      rightmostInsertedScreenPosition.column = expandedWrapColumn;
    }
    screenRow++;
    currentScreenLineStartFlags = screenLineBuilderInLeadingWhitespace
      ? SCREEN_LINE_STARTS_IN_LEADING_WHITESPACE
      : 0;

    // A word-boundary wrap can move already-scanned tabs onto the next screen
    // row. Re-expand those tabs from the new indentation, exactly as the
    // general loop does.
    let unexpandedScreenColumnAfterLastTab = indentLength;
    let expandedScreenColumnAfterLastTab = indentLength;
    let tabCountPrecedingWrap = 0;
    for (let i = 0; i < currentScreenLineTabColumns.length; i++) {
      const tabColumn = currentScreenLineTabColumns[i];
      if (tabColumn < unexpandedWrapColumn) {
        tabCountPrecedingWrap++;
      } else {
        const tabColumnAfterWrap = indentLength + tabColumn - unexpandedWrapColumn;
        expandedScreenColumnAfterLastTab += tabColumnAfterWrap - unexpandedScreenColumnAfterLastTab;
        expandedScreenColumnAfterLastTab +=
          tabLength - (expandedScreenColumnAfterLastTab % tabLength);
        unexpandedScreenColumnAfterLastTab = tabColumnAfterWrap + 1;
        currentScreenLineTabColumns[i - tabCountPrecedingWrap] = tabColumnAfterWrap;
      }
    }
    insertedTabCounts.push(tabCountPrecedingWrap);
    currentScreenLineTabColumns.length -= tabCountPrecedingWrap;

    unexpandedScreenColumn = unexpandedScreenColumn - unexpandedWrapColumn + indentLength;
    expandedScreenColumn =
      expandedScreenColumnAfterLastTab +
      unexpandedScreenColumn -
      unexpandedScreenColumnAfterLastTab;
    screenLineWidth = indentLength + (screenLineWidth - wrapWidth);
    lastWrapBoundaryUnexpandedScreenColumn = 0;
    lastWrapBoundaryExpandedScreenColumn = 0;
    lastWrapBoundaryScreenLineWidth = 0;
  };

  while (bufferColumn < line.length) {
    const nextFirstNonWhitespaceColumn =
      firstNonWhitespaceScreenColumn < 0 && firstNonWhitespaceBufferColumn >= bufferColumn
        ? firstNonWhitespaceBufferColumn
        : Infinity;
    const nextSpecialColumn = Math.min(
      nextBoundaryColumn,
      nextTabColumn >= 0 ? nextTabColumn : Infinity,
      nextFirstNonWhitespaceColumn,
      line.length,
    );
    const fittingCharacterCount = Math.max(0, Math.floor(softWrapColumn - screenLineWidth));
    const overflowColumn = screenLineWidth > 0 ? bufferColumn + fittingCharacterCount : Infinity;
    const runEndColumn = Math.min(nextSpecialColumn, overflowColumn, line.length);

    if (runEndColumn > bufferColumn) {
      const runLength = runEndColumn - bufferColumn;
      bufferColumn = runEndColumn;
      unexpandedScreenColumn += runLength;
      expandedScreenColumn += runLength;
      screenLineWidth += runLength;
      continue;
    }

    const character = line[bufferColumn];
    const previousCharacter = line[bufferColumn - 1];
    if (firstNonWhitespaceScreenColumn < 0) {
      if (character !== " " && character !== "\t") {
        firstNonWhitespaceScreenColumn = expandedScreenColumn;
      }
    } else if (bufferColumn === nextBoundaryColumn) {
      lastWrapBoundaryUnexpandedScreenColumn = unexpandedScreenColumn;
      lastWrapBoundaryExpandedScreenColumn = expandedScreenColumn;
      lastWrapBoundaryScreenLineWidth = screenLineWidth;
    }
    if (bufferColumn === nextBoundaryColumn) {
      nextBoundaryColumn = nextBoundaryColumnAtOrAfter(bufferColumn + 1);
    }

    const characterWidth = character === "\t" ? tabLength - (expandedScreenColumn % tabLength) : 1;
    if (
      screenLineWidth > 0 &&
      screenLineWidth + characterWidth > softWrapColumn &&
      previousCharacter &&
      character
    ) {
      insertSoftLineBreak();
    }

    if (character !== " " && character !== "\t") {
      screenLineBuilderInLeadingWhitespace = false;
    }
    if (character === "\t") {
      currentScreenLineTabColumns.push(unexpandedScreenColumn);
      const distanceToNextTabStop = tabLength - (expandedScreenColumn % tabLength);
      expandedScreenColumn += distanceToNextTabStop;
      screenLineWidth += distanceToNextTabStop;
      nextTabColumn = line.indexOf("\t", bufferColumn + 1);
    } else {
      expandedScreenColumn++;
      screenLineWidth++;
    }
    unexpandedScreenColumn++;
    bufferColumn++;
  }

  insertedScreenLineLengths.push(expandedScreenColumn);
  insertedTabCounts.push(currentScreenLineTabColumns.length);
  insertedScreenLineStartFlags.push(currentScreenLineStartFlags);
  if (expandedScreenColumn > rightmostInsertedScreenPosition.column) {
    rightmostInsertedScreenPosition.row = screenRow;
    rightmostInsertedScreenPosition.column = expandedScreenColumn;
  }
  return screenRow;
}

function canUseUnwrappedLineFastPath(displayLayer, line, lineLength) {
  if (displayLayer.hasStandardCharacterWidth()) return true;
  if (lineLength < SIMPLE_LINE_FAST_PATH_MIN_LENGTH || !ASCII_ONLY_REGEXP.test(line)) return false;
  return asciiCharactersHaveUnitWidth(displayLayer.ratioForCharacter);
}

function asciiCharactersHaveUnitWidth(ratioForCharacter) {
  // A fixed 128 callbacks is cheaper and more predictable than searching a
  // multi-megabyte line once per possible character. This also makes the fast
  // path independent of the line's alphabet.
  for (let code = 0; code < 128; code++) {
    const character = String.fromCharCode(code);
    if (ratioForCharacter(character) !== 1) return false;
  }
  return true;
}

module.exports = {
  ASCII_WRAP_BOUNDARY_NONE,
  ASCII_WRAP_BOUNDARY_WHITESPACE,
  ASCII_WRAP_BOUNDARY_STANDARD,
  ASCII_WRAP_WITHOUT_DELIMITERS,
  asciiWrapBoundaryModeForLine,
  asciiRunEventsForLine,
  canUseSimpleLineFastPath,
  canUseAsciiBoundaryFastPath,
  canUseAsciiEventFastPath,
  canUseUnwrappedLineFastPath,
  populateSpatialIndexForAsciiBoundaryLine,
  populateSpatialIndexForAsciiEventLine,
  planWrappedRowReflow,
  queueSpatialSplice,
  applyGeometrySplices,
  isWordStart,
  unitRatio,
};
