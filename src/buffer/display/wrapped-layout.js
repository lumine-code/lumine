const Point = require("../../text/point");
const { traversal } = require("../../text/point-arithmetic");
const isCharacterPair = require("./is-character-pair");
const { SCREEN_LINE_STARTS_IN_LEADING_WHITESPACE } = require("./screen-line-constants");
const {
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
  queueSpatialSplice,
  isWordStart,
} = require("./long-line-layout");
const { sortedFoldEvents } = require("./fold-ranges");

function recordScreenLine(output, screenRow, width, flags, tabCount) {
  output.insertedScreenLineLengths.push(width);
  output.insertedScreenLineStartFlags.push(flags);
  output.insertedTabCounts.push(tabCount);
  const rightmost = output.rightmostInsertedScreenPosition;
  if (width > rightmost.column) {
    rightmost.row = screenRow;
    rightmost.column = width;
  }
}

function layoutTabLine(layer, output, bufferLine, screenRow) {
  const bufferLineLength = bufferLine.length;
  const currentScreenLineStartFlags = SCREEN_LINE_STARTS_IN_LEADING_WHITESPACE;
  let tabCount = 0;
  let expandedLineLength = bufferLineLength;
  let tabColumn = bufferLine.indexOf("\t");
  if (tabColumn >= 0) {
    expandedLineLength = 0;
    let sourceColumn = 0;
    do {
      expandedLineLength += tabColumn - sourceColumn;
      expandedLineLength += layer.tabLength - (expandedLineLength % layer.tabLength);
      sourceColumn = tabColumn + 1;
      tabCount++;
      tabColumn = bufferLine.indexOf("\t", sourceColumn);
    } while (tabColumn >= 0);
    expandedLineLength += bufferLineLength - sourceColumn;
  }
  recordScreenLine(output, screenRow, expandedLineLength, currentScreenLineStartFlags, tabCount);
}

// Append an ordinary ASCII row without falling into the character loop.
// A null result keeps the general path responsible for this row.
function layoutAsciiRow(
  layer,
  output,
  bufferLine,
  bufferRow,
  screenRow,
  plainAscii,
  asciiWrapBoundaryMode,
) {
  const {
    pendingSpatialSplices,
    insertedScreenLineLengths,
    insertedTabCounts,
    insertedScreenLineStartFlags,
    rightmostInsertedScreenPosition,
    reflowableRows,
  } = output;
  const bufferLineLength = bufferLine.length;
  let currentScreenLineStartFlags = SCREEN_LINE_STARTS_IN_LEADING_WHITESPACE;
  // The editor's maximum-screen-line guard commonly splits huge ASCII
  // tokens at a fixed column even when user-facing soft wrap is disabled.
  // If every source character is one column wide and neither supported
  // boundary predicate can find a preferred word boundary, those splits
  // are regular. Emit them a screen row at a time instead of interpreting
  // every character. Unknown callbacks, tabs, folds, indentation and
  // non-ASCII text retain the fully general path below.
  if (
    asciiWrapBoundaryMode !== ASCII_WRAP_BOUNDARY_NONE &&
    canUseSimpleLineFastPath(layer, bufferLine, asciiWrapBoundaryMode)
  ) {
    reflowableRows.push([bufferRow, asciiWrapBoundaryMode | ASCII_WRAP_WITHOUT_DELIMITERS]);
    let remainingLength = bufferLineLength;
    while (remainingLength > layer.softWrapColumn) {
      queueSpatialSplice(pendingSpatialSplices, screenRow, layer.softWrapColumn, 0, 0, 1, 0);
      recordScreenLine(output, screenRow, layer.softWrapColumn, currentScreenLineStartFlags, 0);
      screenRow++;
      remainingLength -= layer.softWrapColumn;
      currentScreenLineStartFlags = 0;
    }
    recordScreenLine(output, screenRow, remainingLength, currentScreenLineStartFlags, 0);

    return screenRow + 1;
  }

  if (canUseAsciiBoundaryFastPath(layer, bufferLine, asciiWrapBoundaryMode)) {
    reflowableRows.push([bufferRow, asciiWrapBoundaryMode]);
    screenRow = populateSpatialIndexForAsciiBoundaryLine(
      layer,
      bufferLine,
      screenRow,
      asciiWrapBoundaryMode,
      pendingSpatialSplices,
      insertedScreenLineLengths,
      insertedTabCounts,
      insertedScreenLineStartFlags,
      rightmostInsertedScreenPosition,
    );
    return screenRow + 1;
  }

  const eventMode =
    plainAscii && asciiWrapBoundaryMode === ASCII_WRAP_BOUNDARY_NONE
      ? layer.isWrapBoundary === isWordStart
        ? ASCII_WRAP_BOUNDARY_WHITESPACE
        : ASCII_WRAP_BOUNDARY_STANDARD
      : asciiWrapBoundaryMode;
  if (canUseAsciiEventFastPath(layer, bufferLine, eventMode)) {
    screenRow = populateSpatialIndexForAsciiEventLine(
      layer,
      bufferLine,
      screenRow,
      eventMode,
      pendingSpatialSplices,
      insertedScreenLineLengths,
      insertedTabCounts,
      insertedScreenLineStartFlags,
      rightmostInsertedScreenPosition,
    );
    return screenRow + 1;
  }

  return null;
}

function wrapBoundary(layer, mode, previous, character, foldEnd) {
  if (!previous || !character) return false;
  // A fold can introduce a non-ASCII marker even on an otherwise ASCII line.
  if (foldEnd || mode === ASCII_WRAP_BOUNDARY_NONE)
    return layer.isWrapBoundary(previous, character);
  if (mode === ASCII_WRAP_BOUNDARY_WHITESPACE) return isWordStart(previous, character);
  if (mode === ASCII_WRAP_BOUNDARY_STANDARD)
    return (
      (previous === " " || previous === "\t" || previous === "-" || previous === "/") &&
      character !== " " &&
      character !== "\t"
    );
  return layer.isWrapBoundary(previous, character);
}

function wrapCharacterWidth(layer, mode, character, column, foldEnd) {
  if (character === "\t") {
    const spaces = layer.tabLength - (column % layer.tabLength);
    return (mode === ASCII_WRAP_BOUNDARY_NONE ? layer.ratioForCharacter(" ") : 1) * spaces;
  }
  if (!character) return 0;
  return mode === ASCII_WRAP_BOUNDARY_NONE || foldEnd ? layer.ratioForCharacter(character) : 1;
}

function continuationIndent(layer, firstNonWhitespaceScreenColumn) {
  let indentLength =
    firstNonWhitespaceScreenColumn < layer.softWrapColumn
      ? Math.max(0, firstNonWhitespaceScreenColumn)
      : 0;
  if (indentLength + layer.softWrapHangingIndent < layer.softWrapColumn) {
    indentLength += layer.softWrapHangingIndent;
  }
  return indentLength;
}

// Tabs after a word break move onto the continuation. Recompute their
// expansion in place, keeping unexpanded offsets for the spatial index.
function rebaseTabs(layer, tabs, unexpandedWrapColumn, indentLength, unexpandedScreenColumn) {
  if (tabs.length === 0) return unexpandedScreenColumn;
  let unexpandedScreenColumnAfterLastTab = indentLength;
  let expandedScreenColumnAfterLastTab = indentLength;
  let tabCountPrecedingWrap = 0;
  for (let i = 0; i < tabs.length; i++) {
    const tabColumn = tabs[i];
    if (tabColumn < unexpandedWrapColumn) {
      tabCountPrecedingWrap++;
    } else {
      const tabColumnAfterWrap = indentLength + tabColumn - unexpandedWrapColumn;
      expandedScreenColumnAfterLastTab += tabColumnAfterWrap - unexpandedScreenColumnAfterLastTab;
      expandedScreenColumnAfterLastTab +=
        layer.tabLength - (expandedScreenColumnAfterLastTab % layer.tabLength);
      unexpandedScreenColumnAfterLastTab = tabColumnAfterWrap + 1;
      tabs[i - tabCountPrecedingWrap] = tabColumnAfterWrap;
    }
  }
  tabs.length -= tabCountPrecedingWrap;
  return (
    expandedScreenColumnAfterLastTab + unexpandedScreenColumn - unexpandedScreenColumnAfterLastTab
  );
}

// A single pass may encounter several folds, and a fold can cross buffer
// rows. Carry its position across lines without allocating per character.
function layoutComplexRow(layer, output, cursor, bufferLine, asciiWrapBoundaryMode) {
  const { pendingSpatialSplices } = output;
  let { bufferRow, screenRow, foldEventIndex } = cursor;
  const { readLine, foldEvents, currentScreenLineTabColumns } = cursor;
  let nextFoldEvent = foldEvents[foldEventIndex];
  let bufferColumn = 0,
    unexpandedScreenColumn = 0,
    expandedScreenColumn = 0;
  let bufferLineLength = bufferLine.length;
  let screenLineBuilderInLeadingWhitespace = true;
  let currentScreenLineStartFlags = SCREEN_LINE_STARTS_IN_LEADING_WHITESPACE;
  currentScreenLineTabColumns.length = 0;
  let asciiRunEvents = asciiRunEventsForLine(layer, bufferLine, asciiWrapBoundaryMode);
  let nextAsciiRunEventColumn = -1;
  let screenLineWidth = 0;
  let lastWrapBoundaryUnexpandedScreenColumn = 0;
  let lastWrapBoundaryExpandedScreenColumn = 0;
  let lastWrapBoundaryScreenLineWidth = 0;
  let firstNonWhitespaceScreenColumn = -1;

  while (bufferColumn <= bufferLineLength) {
    let foldEnd = null;
    if (
      nextFoldEvent &&
      nextFoldEvent.bufferRow === bufferRow &&
      nextFoldEvent.bufferColumn === bufferColumn
    ) {
      foldEnd = nextFoldEvent.end;
      nextFoldEvent = foldEvents[++foldEventIndex];
    }
    const previousCharacter = bufferLine[bufferColumn - 1];
    const character = foldEnd ? layer.foldCharacter : bufferLine[bufferColumn];

    // Are we in leading whitespace? If yes, record the *end* of the leading
    // whitespace if we've reached a non whitespace character. If no, record
    // the current column if it is a viable soft wrap boundary.
    if (firstNonWhitespaceScreenColumn < 0) {
      if (character !== " " && character !== "\t") {
        firstNonWhitespaceScreenColumn = expandedScreenColumn;
      }
    } else if (wrapBoundary(layer, asciiWrapBoundaryMode, previousCharacter, character, foldEnd)) {
      lastWrapBoundaryUnexpandedScreenColumn = unexpandedScreenColumn;
      lastWrapBoundaryExpandedScreenColumn = expandedScreenColumn;
      lastWrapBoundaryScreenLineWidth = screenLineWidth;
    }
    const characterWidth = wrapCharacterWidth(
      layer,
      asciiWrapBoundaryMode,
      character,
      expandedScreenColumn,
      foldEnd,
    );
    const insertSoftLineBreak =
      screenLineWidth > 0 &&
      characterWidth > 0 &&
      screenLineWidth + characterWidth > layer.softWrapColumn &&
      previousCharacter &&
      character &&
      ((asciiWrapBoundaryMode !== ASCII_WRAP_BOUNDARY_NONE && !foldEnd) ||
        !isCharacterPair(previousCharacter, character));

    if (insertSoftLineBreak) {
      const indentLength = continuationIndent(layer, firstNonWhitespaceScreenColumn);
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
      const tabCount = currentScreenLineTabColumns.length;
      unexpandedScreenColumn = unexpandedScreenColumn - unexpandedWrapColumn + indentLength;
      expandedScreenColumn = rebaseTabs(
        layer,
        currentScreenLineTabColumns,
        unexpandedWrapColumn,
        indentLength,
        unexpandedScreenColumn,
      );
      recordScreenLine(
        output,
        screenRow,
        expandedWrapColumn,
        currentScreenLineStartFlags,
        tabCount - currentScreenLineTabColumns.length,
      );
      screenRow++;
      currentScreenLineStartFlags = screenLineBuilderInLeadingWhitespace
        ? SCREEN_LINE_STARTS_IN_LEADING_WHITESPACE
        : 0;
      screenLineWidth =
        indentLength *
          (asciiWrapBoundaryMode === ASCII_WRAP_BOUNDARY_NONE ? layer.ratioForCharacter(" ") : 1) +
        (screenLineWidth - wrapWidth);

      lastWrapBoundaryUnexpandedScreenColumn = 0;
      lastWrapBoundaryExpandedScreenColumn = 0;
      lastWrapBoundaryScreenLineWidth = 0;
    }

    if (!foldEnd && character && character !== " " && character !== "\t") {
      screenLineBuilderInLeadingWhitespace = false;
    }

    // If there is a fold at this position, splice it into the spatial index
    // and jump to the end of the fold.
    if (foldEnd) {
      const foldCrossesRows = foldEnd.row !== bufferRow;
      const foldExtent = traversal(foldEnd, { row: bufferRow, column: bufferColumn });
      queueSpatialSplice(
        pendingSpatialSplices,
        screenRow,
        unexpandedScreenColumn,
        foldExtent.row,
        foldExtent.column,
        0,
        1,
      );
      unexpandedScreenColumn++;
      expandedScreenColumn++;
      screenLineWidth += characterWidth;
      bufferRow = foldEnd.row;
      bufferColumn = foldEnd.column;
      bufferLine = readLine(bufferRow);
      bufferLineLength = bufferLine.length;
      if (foldCrossesRows) {
        // A cross-row fold can land in a line with a different alphabet.
        // Reclassify it before interpreting the visible suffix.
        asciiWrapBoundaryMode = asciiWrapBoundaryModeForLine(layer, bufferLine, bufferLineLength);
        asciiRunEvents = asciiRunEventsForLine(layer, bufferLine, asciiWrapBoundaryMode);
        nextAsciiRunEventColumn = -1;
      }
    } else {
      // If there is no fold at this position, handle a hard tab here and
      // advance by a single buffer column.
      if (character === "\t") {
        currentScreenLineTabColumns.push(unexpandedScreenColumn);
        const distanceToNextTabStop = layer.tabLength - (expandedScreenColumn % layer.tabLength);
        expandedScreenColumn += distanceToNextTabStop;
        screenLineWidth +=
          distanceToNextTabStop *
          (asciiWrapBoundaryMode === ASCII_WRAP_BOUNDARY_NONE ? layer.ratioForCharacter(" ") : 1);
      } else {
        expandedScreenColumn++;
        screenLineWidth += characterWidth;
      }
      unexpandedScreenColumn++;
      bufferColumn++;

      // A Unicode event needs the full width, boundary and paired-character
      // logic, but it does not make the ordinary ASCII around it special.
      // Consume the event's first successor normally, then jump over the
      // rest of its run. Keep the next event cached across wrap points so
      // a distant Unicode character is searched for only once.
      if (
        asciiRunEvents &&
        character &&
        character.charCodeAt(0) < 128 &&
        character !== " " &&
        character !== "\t" &&
        character !== "-" &&
        character !== "/" &&
        Number.isInteger(screenLineWidth) &&
        Number.isInteger(unexpandedScreenColumn) &&
        Number.isInteger(expandedScreenColumn)
      ) {
        if (bufferColumn >= nextAsciiRunEventColumn) {
          asciiRunEvents.lastIndex = bufferColumn;
          nextAsciiRunEventColumn = asciiRunEvents.exec(bufferLine)?.index ?? Infinity;
        }
        let runEndColumn = Math.min(
          bufferLineLength,
          nextAsciiRunEventColumn,
          bufferColumn + Math.max(0, Math.floor(layer.softWrapColumn - screenLineWidth)),
        );
        if (nextFoldEvent?.bufferRow === bufferRow) {
          runEndColumn = Math.min(runEndColumn, nextFoldEvent.bufferColumn);
        }
        const runLength = runEndColumn - bufferColumn;
        if (runLength > 0) {
          bufferColumn = runEndColumn;
          unexpandedScreenColumn += runLength;
          expandedScreenColumn += runLength;
          screenLineWidth += runLength;
        }
      }
    }
  }

  // The character scan includes the end-of-line position.
  recordScreenLine(
    output,
    screenRow,
    expandedScreenColumn - 1,
    currentScreenLineStartFlags,
    currentScreenLineTabColumns.length,
  );
  cursor.foldEventIndex = foldEventIndex;
  cursor.bufferRow = bufferRow + 1;
  cursor.screenRow = screenRow + 1;
}

// Collect one contiguous span. The display layer commits the resulting row
// sequences and splice journal together, including when a deadline interrupts it.
function layoutWrappedRows(
  layer,
  startBufferRow,
  newEndBufferRow,
  startScreenRow,
  endScreenRow,
  deadline,
) {
  const folds = layer.computeFoldsInBufferRowRange(startBufferRow, newEndBufferRow);
  const foldEvents = sortedFoldEvents(folds);
  let foldEventIndex = 0;
  while (foldEvents[foldEventIndex]?.bufferRow < startBufferRow) foldEventIndex++;
  const output = {
    pendingSpatialSplices: [],
    insertedScreenLineLengths: [],
    insertedTabCounts: [],
    insertedScreenLineStartFlags: [],
    rightmostInsertedScreenPosition: Point(0, -1),
    reflowableRows: [],
  };
  let source = layer.buffer.getTextSnapshot();
  let reader = source.lineReader();
  const readLine = (row) => {
    const current = layer.buffer.getTextSnapshot();
    if (current !== source) {
      source = current;
      reader = source.lineReader();
    }
    return reader(row);
  };
  const cursor = {
    bufferRow: startBufferRow,
    screenRow: startScreenRow,
    foldEvents,
    foldEventIndex,
    readLine,
    currentScreenLineTabColumns: [],
  };
  while (true) {
    if (
      cursor.bufferRow >= newEndBufferRow ||
      cursor.screenRow >= endScreenRow ||
      deadline.timeRemaining() < 2
    )
      break;
    const { bufferRow, screenRow } = cursor;
    const bufferLine = readLine(bufferRow);
    if (bufferLine == null) break;
    const bufferLineLength = bufferLine.length;
    const foldEndsByColumn = folds[bufferRow];

    // Standard ASCII rows without tabs or folds have unit width. If
    // they overflow, the existing delimiter scanner can place the wraps.
    const plainAscii =
      !foldEndsByColumn &&
      layer.hasStandardCharacterWidth() &&
      layer.hasStandardWrapBoundary() &&
      !/[^ -~]/.test(bufferLine);
    if (plainAscii && bufferLineLength <= layer.softWrapColumn) {
      recordScreenLine(
        output,
        screenRow,
        bufferLineLength,
        SCREEN_LINE_STARTS_IN_LEADING_WHITESPACE,
        0,
      );
      cursor.bufferRow++;
      cursor.screenRow++;
      continue;
    }

    // Without folds or wrapping, scan runs between hard tabs in native code.
    if (
      !foldEndsByColumn &&
      layer.softWrapColumn === Infinity &&
      canUseUnwrappedLineFastPath(layer, bufferLine, bufferLineLength)
    ) {
      layoutTabLine(layer, output, bufferLine, screenRow);
      cursor.bufferRow++;
      cursor.screenRow++;
      continue;
    }

    const asciiWrapBoundaryMode = asciiWrapBoundaryModeForLine(layer, bufferLine, bufferLineLength);
    if (!foldEndsByColumn) {
      const nextRow = layoutAsciiRow(
        layer,
        output,
        bufferLine,
        bufferRow,
        screenRow,
        plainAscii,
        asciiWrapBoundaryMode,
      );
      if (nextRow !== null) {
        cursor.screenRow = nextRow;
        cursor.bufferRow++;
        continue;
      }
    }
    layoutComplexRow(layer, output, cursor, bufferLine, asciiWrapBoundaryMode);
  }
  output.bufferRow = cursor.bufferRow;
  return output;
}

module.exports = { layoutWrappedRows };
