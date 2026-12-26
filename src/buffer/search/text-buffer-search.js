const Range = require("../../text/range");
const getSubstitution = require("../../text/text-substitution");

function scanInRange(buffer, regex, range, options, callback, reverse) {
  range = buffer.clipRange(range);
  const singleForwardMatch = !regex.global && !reverse;
  const search = buffer.buffer.createSearch(regex, range);
  const matches = reverse ? search.reverseRanges() : search.scan();
  let previousRow = -1;
  let replacementColumnDelta = 0;

  for (const match of matches) {
    if (!match) continue;
    const matchRange = search.range(match);
    if (range.end.isEqual(matchRange.start) && range.end.column > 0) {
      // The first match can be an excluded zero-width match at the range end.
      if (singleForwardMatch) break;
      continue;
    }
    if (matchRange.start.row !== previousRow) {
      replacementColumnDelta = 0;
    }
    previousRow = matchRange.start.row;
    matchRange.start.column += replacementColumnDelta;
    matchRange.end.column += replacementColumnDelta;

    const argument = new SearchCallbackArgument(
      buffer,
      Range.fromObject(matchRange),
      regex,
      options,
      () => (match.match ? match : search.matchAtOffset(match.start, match.end)),
    );
    callback(argument);
    if (argument.stopped || singleForwardMatch || !regex.global) break;

    if (!reverse && argument.replacementText != null) {
      replacementColumnDelta +=
        matchRange.start.column + argument.replacementText.length - matchRange.end.column;
    }
  }
}

function collectReplacements(buffer, regex, replacementText) {
  if (!buffer.canMaterializeText(8 * 1024 * 1024))
    throw Object.assign(
      new RangeError(
        "Synchronous replacement exceeds its 8 Mi UTF-16 budget. Use await buffer.replaceAllMatches(regex, replacement) for this document.",
      ),
      { code: "ERR_SYNCHRONOUS_TEXT_LIMIT" },
    );
  replacementText = String(replacementText);

  const flags = regex.global ? regex.flags : `${regex.flags}g`;
  const globalRegex = new RegExp(regex.source, flags);
  const sourceText = buffer.getText();
  const source = buffer.getTextSnapshot();
  const replacements = [];
  const unicode = globalRegex.unicode || globalRegex.unicodeSets;
  let match;

  while ((match = globalRegex.exec(sourceText)) != null) {
    const startIndex = match.index;
    const endIndex = startIndex + match[0].length;
    const start = source.positionAt(startIndex),
      end = source.positionAt(endIndex);
    const range = new Range(buffer.clipPosition(start), buffer.clipPosition(end));
    replacements.push({
      range,
      oldText: match[0],
      physicalRange:
        start.column !== range.start.column || end.column !== range.end.column
          ? { start, end }
          : null,
      text: getSubstitution(
        match[0],
        sourceText,
        startIndex,
        match.slice(1),
        match.groups,
        replacementText,
      ),
    });

    if (match[0].length === 0) {
      globalRegex.lastIndex = advanceStringIndex(sourceText, globalRegex.lastIndex, unicode);
    }
  }
  return replacements;
}

function advanceStringIndex(text, index, unicode) {
  if (!unicode || index + 1 >= text.length) return index + 1;

  const firstCodeUnit = text.charCodeAt(index);
  if (firstCodeUnit < 0xd800 || firstCodeUnit > 0xdbff) return index + 1;

  const secondCodeUnit = text.charCodeAt(index + 1);
  if (secondCodeUnit < 0xdc00 || secondCodeUnit > 0xdfff) return index + 1;

  return index + 2;
}

function lastOccupiedRowForRange(range) {
  if (range.end.row > range.start.row && range.end.column === 0) {
    return range.end.row - 1;
  }

  return range.end.row;
}

class SearchCallbackArgument {
  get row() {
    return this.range.start.row;
  }

  get lineText() {
    const lastOccupiedRow = lastOccupiedRowForRange(this.range);
    const range = new Range([this.range.start.row, 0], [lastOccupiedRow, Infinity]);
    const source = this.buffer.getTextSnapshotInRange(range);
    SearchCallbackArgument.checkContextSize(source.length, 0);
    return source.toString().replace(/\r\n/g, "\n");
  }

  get lineTextOffset() {
    return 0;
  }

  get matchText() {
    return this.buffer.getTextInRange(this.range);
  }

  resolveMatch() {
    if (!this.nativeMatch && this.matchResolver) this.nativeMatch = this.matchResolver();
    return this.nativeMatch;
  }

  get match() {
    const found = this.resolveMatch();
    if (found) return found.match;
    this.regex.lastIndex = 0;
    return this.regex.exec(this.matchText);
  }

  get inputOffset() {
    return this.resolveMatch()?.inputOffset ?? 0;
  }

  static addContextLines(argument, options) {
    const counts = [options.leadingContextLineCount ?? 0, options.trailingContextLineCount ?? 0];
    if (counts.some((count) => !Number.isSafeInteger(count) || count < 0))
      throw new RangeError("Search context line counts must be nonnegative safe integers");
    argument.leadingContextLines = [];
    argument.trailingContextLines = [];
    if (!counts[0] && !counts[1]) return;
    const lastOccupiedRow = lastOccupiedRowForRange(argument.range);
    const leadingStart = Math.max(0, argument.range.start.row - counts[0]);
    const trailingEnd = Math.min(argument.buffer.getLastRow(), lastOccupiedRow + counts[1]);
    const source = argument.buffer.getTextSnapshot();
    const leadingUnits =
      source.lineStart(argument.range.start.row) - source.lineStart(leadingStart);
    const trailingUnits =
      trailingEnd > lastOccupiedRow
        ? argument.buffer.characterIndexForPosition([trailingEnd, Infinity]) -
          source.lineStart(lastOccupiedRow + 1)
        : 0;
    SearchCallbackArgument.checkContextSize(
      leadingUnits + trailingUnits,
      argument.range.start.row - leadingStart + trailingEnd - lastOccupiedRow,
    );
    let row = leadingStart;
    while (row < argument.range.start.row) {
      argument.leadingContextLines.push(argument.buffer.lineForRow(row));
      row += 1;
    }

    for (let i = 0, end = counts[1]; i < end; i++) {
      row = lastOccupiedRow + i + 1;
      if (row >= argument.buffer.getLineCount()) break;
      argument.trailingContextLines.push(argument.buffer.lineForRow(row));
    }
  }

  static checkContextSize(units, rows) {
    if (units > 8 * 1024 * 1024 || rows > 100000)
      throw Object.assign(
        new RangeError(
          "Synchronous search context is limited to 8 Mi UTF-16 units and 100,000 lines. Read bounded snapshot ranges instead.",
        ),
        { code: "ERR_SYNCHRONOUS_TEXT_LIMIT" },
      );
  }

  constructor(buffer, range, regex, options, matchResolver) {
    Object.defineProperties(this, {
      matchResolver: { value: matchResolver },
      nativeMatch: { value: null, writable: true },
    });
    this.replace = this.replace.bind(this);
    this.stop = this.stop.bind(this);
    this.buffer = buffer;
    this.range = range;
    this.regex = regex;
    this.stopped = false;
    this.replacementText = null;
    SearchCallbackArgument.addContextLines(this, options);
  }

  replace(text) {
    this.replacementText = text;
    return this.buffer.setTextInRange(this.range, text);
  }

  stop() {
    this.stopped = true;
  }
}

module.exports = { scanInRange, collectReplacements };
