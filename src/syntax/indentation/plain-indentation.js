const { inspectRows } = require("../../text/indentation");
const pause = () => new Promise((resolve) => setImmediate(resolve));

// Plain text inherits the preceding nonblank row *after* its planned edit.
// Remember only that row's virtual indentation, rather than an entry per line.
async function* scanPlainIndentation(buffer, ranges, tabLength, options = {}) {
  const source = buffer.getTextSnapshot();
  const revision = buffer.getTextRevision();
  const { batchSize = 256, signal, noIndentQuery = false } = options;
  if (!Number.isFinite(tabLength) || tabLength <= 0)
    throw new RangeError("Indentation tabLength must be positive and finite");
  if (!Number.isInteger(batchSize) || batchSize < 1 || batchSize > 4096)
    throw new RangeError("Indentation batchSize must be between 1 and 4096");
  const check = () => {
    if (
      signal?.aborted ||
      buffer.isDestroyed() ||
      buffer.getTextRevision() !== revision ||
      options.isCurrent?.() === false
    )
      throw Object.assign(new Error("Indentation scan cancelled"), { name: "AbortError" });
  };
  const inspect = inspectRows(source, tabLength, check);
  let previousEnd = -1,
    previousLevel = 0,
    deadline = performance.now() + 4,
    batch = [];
  for (const [start, end] of ranges) {
    if (
      !Number.isSafeInteger(start) ||
      !Number.isSafeInteger(end) ||
      start <= previousEnd ||
      end < start ||
      end >= source.lineCount
    )
      throw new RangeError("Indentation ranges must be ordered, disjoint buffer rows");
    // A gap can contain a more recent, unmodified nonblank predecessor.
    for (let row = start - 1; row > previousEnd; row--) {
      check();
      let info = inspect(row);
      if (info?.then) info = await info;
      // The syntax resolver stops at row zero even when it contains only
      // whitespace. Plain text normally skips all blank predecessors.
      if (!info.blank || (noIndentQuery && row === 0)) {
        previousLevel = info.indentLevel;
        break;
      }
      if (performance.now() >= deadline) {
        await pause();
        deadline = performance.now() + 4;
      }
    }
    for (let row = start; row <= end; row++) {
      check();
      // With no query every moved row in this range gets the same logical
      // level. Only plain text updates it from the eventual physical prefix.
      let info = noIndentQuery ? null : inspect(row);
      if (info?.then) info = await info;
      const level = previousLevel;
      batch.push([row, level]);
      if (info && !info.blank) {
        const columns =
          options.softTabs === false
            ? Math.floor(level) * tabLength + Math.round((level % 1) * tabLength)
            : Math.floor(level * tabLength);
        if (options.preserveLeadingWhitespace) {
          const removed = options.insertedIndentLengths?.get(row) ?? 0;
          if (
            !Number.isSafeInteger(removed) ||
            removed < 0 ||
            removed > info.contentStart - info.start
          )
            throw new RangeError("Inserted indentation must stay within the whitespace prefix");
          let retainedInfo = info;
          if (removed) {
            retainedInfo = inspectRows(
              source.subtext(info.start + removed, info.end),
              tabLength,
              check,
            )(0);
            if (retainedInfo?.then) retainedInfo = await retainedInfo;
          }
          // Tabs in the retained prefix align to the new column, not to zero.
          const retained =
            retainedInfo.firstTab == null
              ? retainedInfo.indentColumns
              : retainedInfo.indentColumns +
                (retainedInfo.firstTab % tabLength) -
                ((columns + retainedInfo.firstTab) % tabLength);
          previousLevel = (columns + retained) / tabLength;
        } else previousLevel = columns / tabLength;
      }
      if (batch.length === batchSize) {
        yield batch;
        batch = [];
      }
      if (performance.now() >= deadline) {
        await pause();
        deadline = performance.now() + 4;
      }
    }
    previousEnd = end;
  }
  check();
  if (batch.length) yield batch;
}

module.exports = scanPlainIndentation;
