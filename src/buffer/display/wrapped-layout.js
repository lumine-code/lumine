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
function layoutTabLine(layer, output, bufferLine, screenRow) {
  const {
    insertedTabCounts,
    insertedScreenLineLengths,
    insertedScreenLineStartFlags,
    rightmostInsertedScreenPosition,
  } = output;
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

  insertedScreenLineLengths.push(expandedLineLength);
  insertedTabCounts.push(tabCount);
  insertedScreenLineStartFlags.push(currentScreenLineStartFlags);
  if (expandedLineLength > rightmostInsertedScreenPosition.column) {
    rightmostInsertedScreenPosition.row = screenRow;
    rightmostInsertedScreenPosition.column = expandedLineLength;
  }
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
      insertedScreenLineLengths.push(layer.softWrapColumn);
      insertedTabCounts.push(0);
      insertedScreenLineStartFlags.push(currentScreenLineStartFlags);
      if (layer.softWrapColumn > rightmostInsertedScreenPosition.column) {
        rightmostInsertedScreenPosition.row = screenRow;
        rightmostInsertedScreenPosition.column = layer.softWrapColumn;
      }
      screenRow++;
      remainingLength -= layer.softWrapColumn;
      currentScreenLineStartFlags = 0;
    }

    insertedScreenLineLengths.push(remainingLength);
    insertedTabCounts.push(0);
    insertedScreenLineStartFlags.push(currentScreenLineStartFlags);
    if (remainingLength > rightmostInsertedScreenPosition.column) {
      rightmostInsertedScreenPosition.row = screenRow;
      rightmostInsertedScreenPosition.column = remainingLength;
    }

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
  const pendingSpatialSplices = [];

  const folds = layer.computeFoldsInBufferRowRange(startBufferRow, newEndBufferRow);
  const foldEvents = sortedFoldEvents(folds);
  let foldEventIndex = 0;
  while (foldEvents[foldEventIndex]?.bufferRow < startBufferRow) foldEventIndex++;
  let nextFoldEvent = foldEvents[foldEventIndex];

  const insertedScreenLineLengths = [];
  const insertedTabCounts = [];
  const insertedScreenLineStartFlags = [];
  const reflowableRows = [];
  const currentScreenLineTabColumns = [];
  const rightmostInsertedScreenPosition = Point(0, -1);
  const output = {
    pendingSpatialSplices,
    insertedScreenLineLengths,
    insertedTabCounts,
    insertedScreenLineStartFlags,
    rightmostInsertedScreenPosition,
    reflowableRows,
  };
  let bufferRow = startBufferRow;
  let screenRow = startScreenRow;
  let bufferColumn = 0;
  let unexpandedScreenColumn = 0;
  let expandedScreenColumn = 0;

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

  while (true) {
    if (bufferRow >= newEndBufferRow) break;
    if (screenRow >= endScreenRow && bufferColumn === 0) break;
    if (deadline.timeRemaining() < 2) break;
    let bufferLine = readLine(bufferRow);
    if (bufferLine == null) break;
    let bufferLineLength = bufferLine.length;
    let screenLineBuilderInLeadingWhitespace = true;
    let currentScreenLineStartFlags = SCREEN_LINE_STARTS_IN_LEADING_WHITESPACE;

    const foldEndsByColumn = folds[bufferRow];

    // Standard ASCII rows without tabs or folds have unit width. If
    // they overflow, the existing delimiter scanner can place the wraps.
    const plainAscii =
      !foldEndsByColumn &&
      layer.hasStandardCharacterWidth() &&
      layer.hasStandardWrapBoundary() &&
      !/[^ -~]/.test(bufferLine);
    if (plainAscii && bufferLineLength <= layer.softWrapColumn) {
      insertedScreenLineLengths.push(bufferLineLength);
      insertedTabCounts.push(0);
      insertedScreenLineStartFlags.push(currentScreenLineStartFlags);
      if (bufferLineLength > rightmostInsertedScreenPosition.column) {
        rightmostInsertedScreenPosition.row = screenRow;
        rightmostInsertedScreenPosition.column = bufferLineLength;
      }
      bufferRow++;
      screenRow++;
      continue;
    }

    // With wrapping disabled and no fold beginning on this row, display and
    // buffer columns differ only at hard tabs. The general character loop
    // still asks the width and wrap-boundary callbacks about every code unit,
    // even though neither answer can affect the result. Long generated lines
    // turn that constant overhead into a visible input stall, so derive the
    // row metrics directly and let String#indexOf scan tab-free runs in
    // native code.
    if (
      !foldEndsByColumn &&
      layer.softWrapColumn === Infinity &&
      canUseUnwrappedLineFastPath(layer, bufferLine, bufferLineLength)
    ) {
      layoutTabLine(layer, output, bufferLine, screenRow);
      bufferRow++;
      screenRow++;
      continue;
    }

    let asciiWrapBoundaryMode = asciiWrapBoundaryModeForLine(layer, bufferLine, bufferLineLength);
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
        screenRow = nextRow;
        bufferRow++;
        continue;
      }
    }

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
      } else {
        let atWrapBoundary = false;
        if (previousCharacter && character) {
          if (foldEnd) {
            // The fold marker need not be ASCII. Preserve custom widths,
            // combining-character protection and the standard predicate's
            // special handling of CJK while retaining the cheap known mode
            // for ordinary characters on either side of it.
            atWrapBoundary = layer.isWrapBoundary(previousCharacter, character);
          } else {
            atWrapBoundary =
              asciiWrapBoundaryMode === ASCII_WRAP_BOUNDARY_WHITESPACE
                ? (previousCharacter === " " || previousCharacter === "\t") &&
                  character !== " " &&
                  character !== "\t"
                : asciiWrapBoundaryMode === ASCII_WRAP_BOUNDARY_STANDARD
                  ? (previousCharacter === " " ||
                      previousCharacter === "\t" ||
                      previousCharacter === "-" ||
                      previousCharacter === "/") &&
                    character !== " " &&
                    character !== "\t"
                  : layer.isWrapBoundary(previousCharacter, character);
          }
        }
        if (atWrapBoundary) {
          lastWrapBoundaryUnexpandedScreenColumn = unexpandedScreenColumn;
          lastWrapBoundaryExpandedScreenColumn = expandedScreenColumn;
          lastWrapBoundaryScreenLineWidth = screenLineWidth;
        }
      }

      // Determine the on-screen width of the character for soft-wrap calculations
      let characterWidth;
      if (character === "\t") {
        const distanceToNextTabStop = layer.tabLength - (expandedScreenColumn % layer.tabLength);
        characterWidth =
          (asciiWrapBoundaryMode === ASCII_WRAP_BOUNDARY_NONE ? layer.ratioForCharacter(" ") : 1) *
          distanceToNextTabStop;
      } else if (character) {
        characterWidth =
          asciiWrapBoundaryMode === ASCII_WRAP_BOUNDARY_NONE || foldEnd
            ? layer.ratioForCharacter(character)
            : 1;
      } else {
        characterWidth = 0;
      }

      const insertSoftLineBreak =
        screenLineWidth > 0 &&
        characterWidth > 0 &&
        screenLineWidth + characterWidth > layer.softWrapColumn &&
        previousCharacter &&
        character &&
        ((asciiWrapBoundaryMode !== ASCII_WRAP_BOUNDARY_NONE && !foldEnd) ||
          !isCharacterPair(previousCharacter, character));

      if (insertSoftLineBreak) {
        let indentLength =
          firstNonWhitespaceScreenColumn < layer.softWrapColumn
            ? Math.max(0, firstNonWhitespaceScreenColumn)
            : 0;
        if (indentLength + layer.softWrapHangingIndent < layer.softWrapColumn) {
          indentLength += layer.softWrapHangingIndent;
        }

        const unexpandedWrapColumn =
          lastWrapBoundaryUnexpandedScreenColumn || unexpandedScreenColumn;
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

        // To determine the expanded screen column following the wrap, we need
        // to re-expand each tab following the wrap boundary, because tabs may
        // take on different lengths due to starting at different screen columns.
        let unexpandedScreenColumnAfterLastTab = indentLength;
        let expandedScreenColumnAfterLastTab = indentLength;
        let tabCountPrecedingWrap = 0;
        for (let i = 0; i < currentScreenLineTabColumns.length; i++) {
          const tabColumn = currentScreenLineTabColumns[i];
          if (tabColumn < unexpandedWrapColumn) {
            tabCountPrecedingWrap++;
          } else {
            const tabColumnAfterWrap = indentLength + tabColumn - unexpandedWrapColumn;
            expandedScreenColumnAfterLastTab +=
              tabColumnAfterWrap - unexpandedScreenColumnAfterLastTab;
            expandedScreenColumnAfterLastTab +=
              layer.tabLength - (expandedScreenColumnAfterLastTab % layer.tabLength);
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
        screenLineWidth =
          indentLength *
            (asciiWrapBoundaryMode === ASCII_WRAP_BOUNDARY_NONE
              ? layer.ratioForCharacter(" ")
              : 1) +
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

    expandedScreenColumn--;
    insertedScreenLineLengths.push(expandedScreenColumn);
    insertedTabCounts.push(currentScreenLineTabColumns.length);
    insertedScreenLineStartFlags.push(currentScreenLineStartFlags);
    if (expandedScreenColumn > rightmostInsertedScreenPosition.column) {
      rightmostInsertedScreenPosition.row = screenRow;
      rightmostInsertedScreenPosition.column = expandedScreenColumn;
    }

    bufferRow++;
    bufferColumn = 0;

    screenRow++;
    unexpandedScreenColumn = 0;
    expandedScreenColumn = 0;
  }

  output.bufferRow = bufferRow;
  return output;
}

module.exports = { layoutWrappedRows };
