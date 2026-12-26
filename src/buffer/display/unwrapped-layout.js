const { UnwrappedTextMetrics, UnwrappedPixelMetrics } = require("./unwrapped-text-metrics");
const Point = require("../../text/point");
const { traverse, traversal, compare } = require("../../text/point-arithmetic");
const { SCREEN_LINE_STARTS_IN_LEADING_WHITESPACE } = require("./screen-line-constants");
const {
  isKoreanCharacter,
  isHalfWidthCharacter,
  isDoubleWidthCharacter,
} = require("../../text/unicode");

const SCREEN_LINE_WINDOW_THRESHOLD = 10000;
function configureUnwrappedMetrics(state, buffer, tabLength) {
  state.buffer = buffer;
  state.tabLength = tabLength;
  if (state.unwrappedMetrics?.tabLength !== tabLength)
    state.unwrappedMetrics = new UnwrappedTextMetrics(tabLength);
  state.screenLineLengths.resolve = (row) => measureUnwrappedRow(state, row).length;
  state.tabCounts.resolve = (row) => measureUnwrappedRow(state, row).tabs;
  state.screenLineStartFlags.resolve = () => SCREEN_LINE_STARTS_IN_LEADING_WHITESPACE;
}

// Exact queries need widths and tab counts, not a projection tree per row.
// Stream consecutive unfolded rows in bounded batches. Only LF ends a row,
// and its preceding CR may belong to a different piece.
function measureUnfoldedRows(layer, start, end) {
  // Isolated edits need only the changed rows. Keep their navigation
  // checkpoints, and preserve the scalar path's fractional tab arithmetic.
  if (end - start < 16 || !Number.isInteger(layer.tabLength)) {
    for (let row = start; row < end; row++) layer.screenLineLengths.get(row);
    return;
  }
  const source = layer.buffer.getTextSnapshot();
  const first = layer.translateScreenPositionWithSpatialIndex(
    Point(start, 0),
    "backward",
    false,
  ).row;
  const stop = first + end - start;
  const finish = stop === source.lineCount ? source.length : source.lineStart(stop);
  const widths = [],
    counts = [];
  let column = 0,
    tabs = 0,
    previousCR = false;
  function flush() {
    layer.screenLineLengths.spliceRows(start, widths.length, widths);
    layer.tabCounts.spliceRows(start, counts.length, counts);
    start += widths.length;
    widths.length = counts.length = 0;
  }
  const events = /[\t\n]/g;
  for (const chunk of source.subtext(source.lineStart(first), finish).chunks()) {
    let offset = 0;
    for (let event; (event = events.exec(chunk));) {
      const index = event.index;
      column += index - offset;
      if (event[0] === "\t") {
        column += layer.tabLength - (column % layer.tabLength);
        tabs++;
      } else {
        if (index === 0 ? previousCR : chunk.charCodeAt(index - 1) === 13) column--;
        widths.push(column);
        counts.push(tabs);
        column = tabs = 0;
        if (widths.length === 4096) flush();
      }
      offset = index + 1;
    }
    column += chunk.length - offset;
    previousCR = chunk.endsWith("\r");
  }
  if (stop === source.lineCount) {
    widths.push(column);
    counts.push(tabs);
  }
  if (widths.length) flush();
}

function measureUnwrappedRow(state, screenRow) {
  const start = Point(screenRow, 0);
  const prior = state.spatialIndex.changeForNewPosition(start);
  let position = prior ? traverse(prior.oldEnd, traversal(start, prior.newEnd)) : start;
  // A fold beginning at column zero still displays its fold character.
  if (prior && compare(start, prior.newEnd) < 0) position = prior.oldStart;
  const startBufferRow = position.row;
  const folds = state.spatialIndex.getChangesInNewRange(start, Point(screenRow + 1, 0));
  const source = state.buffer.getTextSnapshot();
  const metrics = state.unwrappedMetrics;
  let length = 0;
  let tabs = 0;
  let rawLength = 0;
  let firstNonWhitespaceRawColumn = Infinity;
  const runs = [];
  let longSourceLine = false;
  const append = (from, to) => {
    if (state.buffer.lineLengthForRow(from.row) > SCREEN_LINE_WINDOW_THRESHOLD)
      longSourceLine = true;
    const offset = source.lineStart(from.row) + from.column;
    const end = source.lineStart(to.row) + to.column;
    if (offset === end) return;
    const node = metrics.measure(source.subtext(offset, end));
    if (firstNonWhitespaceRawColumn === Infinity)
      firstNonWhitespaceRawColumn = rawLength + node.firstNonWhitespace;
    const run = {
      node,
      rowDelta: from.row - startBufferRow,
      column: from.column,
      rawColumn: rawLength,
      screenColumn: length,
      textLength: node.length,
    };
    length = metrics.advance(node, length);
    run.screenEndColumn = length;
    runs.push(run);
    tabs += node.tabs;
    rawLength += node.length;
  };
  for (const fold of folds) {
    if (fold.newStart.row !== screenRow) continue;
    append(position, fold.oldStart);
    runs.push({
      rawColumn: rawLength,
      screenColumn: length,
      screenEndColumn: length + 1,
      fold: true,
      rowDelta: fold.oldStart.row - startBufferRow,
      column: fold.oldStart.column,
      textLength: 1,
      endRowDelta: fold.oldEnd.row - startBufferRow,
      endColumn: fold.oldEnd.column,
    });
    rawLength++;
    length++;
    position = fold.oldEnd;
  }
  append(position, Point(position.row, state.buffer.lineLengthForRow(position.row)));
  state.screenLineLengths.set(screenRow, length);
  state.tabCounts.set(screenRow, tabs);
  const result = {
    length,
    tabs,
    rawLength,
    runs,
    firstNonWhitespaceRawColumn,
    longSourceLine,
    *runsInRange(start, end) {
      for (const run of runs) {
        if (run.screenEndColumn <= start) continue;
        if (run.screenColumn >= end) break;
        if (run.fold) {
          yield run;
          continue;
        }
        for (const leaf of metrics.runs(run.node, run.screenColumn, start, end))
          yield {
            ...run,
            column: run.column + leaf.offset,
            rawColumn: run.rawColumn + leaf.offset,
            screenColumn: leaf.column,
            screenEndColumn: leaf.endColumn,
            textLength: leaf.node.length,
            text: leaf.node.text,
          };
      }
    },
  };
  // Ordinary rows need only their two numeric summaries. Large rows retain
  // bounded-chunk checkpoints so navigation and windows start near the target.
  if (rawLength > 8192 || longSourceLine) state.unwrappedRows.set(screenRow, result);
  return result;
}

// The previous tab can close or change fonts between turns. Capture only
// its four standard ratios and never keep its editor alive in the new cache.
function initialPixelMetrics(metrics, [space, double, korean, half]) {
  const font = {
    tabLength: metrics.tabLength,
    ratioForCharacter(character) {
      if (isKoreanCharacter(character)) return korean;
      if (isHalfWidthCharacter(character)) return half;
      if (isDoubleWidthCharacter(character)) return double;
      return space;
    },
  };
  return new UnwrappedPixelMetrics(metrics, (text) => measureWholeLeaf(font, text), space, true);
}

// Stable prefix estimates are computed once per chunk, independent of the
// viewport window. DOM measurements refine visible glyph positions; changing
// the window must never redefine the coordinate of an already-known prefix.
//
// A whole leaf starts at the origin. Its tree corrects for shifted tab stops
// and split surrogate pairs. Keep the same addition order as hit testing,
// without interpolating individual glyphs or measuring each space again.
function measureWholeLeaf(layer, text) {
  const events = /[\t\u0080-\uffff]/g;
  let column = 0,
    pixel = 0,
    start = 0;
  for (let index = 0; index < text.length; index++) {
    // Scan short ASCII runs inline. Switch to a bulk search when Unicode
    // characters and tabs are sparse.
    if (index - start === 16) {
      events.lastIndex = index;
      if (!events.test(text)) break;
      index = events.lastIndex - 1;
    }
    const code = text.charCodeAt(index);
    if (code < 128 && code !== 9) continue;

    const run = index - start;
    column += run;
    pixel += run;
    start = index + 1;
    if (code === 9) {
      const spaces = layer.tabLength - (column % layer.tabLength);
      column += spaces;
      pixel += spaces;
    } else {
      const width = unwrappedGlyphWidth(layer, text, index, code, text.charCodeAt(index - 1), 1);
      column++;
      pixel += Number.isFinite(width) && width >= 0 ? width : 1;
    }
  }
  return { pixel: pixel + (text.length - start) };
}

function unwrappedGlyphWidth(layer, text, index, code, previousCode, spaceRatio) {
  if (
    (code >= 0xdc00 && code <= 0xdfff && previousCode >= 0xd800 && previousCode <= 0xdbff) ||
    code === 0x200d ||
    (code >= 0x0300 && code <= 0x036f) ||
    (code >= 0x1ab0 && code <= 0x1aff) ||
    (code >= 0x1dc0 && code <= 0x1dff) ||
    (code >= 0x20d0 && code <= 0x20ff) ||
    (code >= 0xfe00 && code <= 0xfe0f) ||
    (code >= 0xfe20 && code <= 0xfe2f)
  )
    return 0;
  if (code >= 0xd800 && code <= 0xdbff) return 2 * (spaceRatio ?? layer.ratioForCharacter(" "));
  return layer.ratioForCharacter(text[index]);
}

function measureUnwrappedPixelColumns(
  layer,
  text,
  column,
  pixel,
  previousCode,
  targetColumn,
  targetPixel,
) {
  const whole = targetColumn === Infinity && targetPixel === Infinity;
  const asciiEvents = /[\t\u0080-\uffff]/g;
  const standard = layer.hasStandardCharacterWidth();
  for (let index = 0; index < text.length;) {
    if (column >= targetColumn || pixel >= targetPixel) break;
    const code = text.charCodeAt(index);
    let columns = 1;
    let width;
    if (standard && code < 128 && code !== 9) {
      asciiEvents.lastIndex = index;
      const end = asciiEvents.test(text) ? asciiEvents.lastIndex - 1 : text.length;
      columns = end - index;
      width = columns;
    } else if (code === 9) {
      columns = layer.tabLength - (column % layer.tabLength);
      width = columns * layer.ratioForCharacter(" ");
    } else width = unwrappedGlyphWidth(layer, text, index, code, previousCode);
    if (!Number.isFinite(width) || width < 0) width = columns;
    const fraction = whole
      ? 1
      : Math.max(
          0,
          Math.min(
            1,
            (targetColumn - column) / columns,
            width > 0 ? (targetPixel - pixel) / width : 1,
          ),
        );
    column += columns * fraction;
    pixel += width * fraction;
    if (fraction < 1) break;
    const consumed = standard && code < 128 && code !== 9 ? columns : 1;
    previousCode = text.charCodeAt(index + consumed - 1);
    index += consumed;
  }
  return { column, pixel };
}

module.exports = {
  SCREEN_LINE_WINDOW_THRESHOLD,
  configureUnwrappedMetrics,
  measureUnfoldedRows,
  measureUnwrappedRow,
  initialPixelMetrics,
  measureWholeLeaf,
  measureUnwrappedPixelColumns,
};
