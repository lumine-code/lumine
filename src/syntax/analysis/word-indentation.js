"use strict";

// Inspect the immutable source in the worker, once per tree. A delimiter
// in a comment, a missing closer or an ambiguous parse cannot certify a
// range. Do not locate delimiters by pairing characters heuristically.
const checks = new WeakMap();

function excludedRows(mode, policy) {
  const { excludeCharacter, excludeNodeType } = policy;
  const types = Array.isArray(excludeNodeType)
    ? excludeNodeType
    : excludeNodeType == null
      ? []
      : [excludeNodeType];
  if (types.some((type) => typeof type !== "string" || !type)) return null;
  const source = mode.buffer.getTextSnapshot();
  if (source.length > 4 * 1024 * 1024) return null;
  const tree = mode.rootLanguageLayer.tree;
  const key = tree ?? source;
  const cached = checks.get(key);
  if (
    cached?.excludeCharacter === excludeCharacter &&
    cached.types.length === types.length &&
    cached.types.every((type, i) => type === types[i])
  )
    return cached.rows;
  const result = { excludeCharacter, types: types.slice(), rows: null };
  checks.set(key, result);
  const rows = [];
  let count = 0,
    start = 0,
    skip = 0;
  for (const chunk of source.chunks()) {
    if (++count > 2048) return null;
    for (let at = Math.max(0, skip - start); at < chunk.length;) {
      const index = chunk.indexOf(excludeCharacter, at);
      if (index < 0) break;
      if (!types.length || rows.length === 64 || tree?.rootNode.hasError !== false) return null;
      const offset = start + index;
      const open = tree.rootNode.descendantForIndex(offset, offset + 1);
      const node = open?.parent;
      const close = node?.lastChild;
      if (
        open?.type !== excludeCharacter ||
        !node ||
        !types.includes(node.type) ||
        node.startIndex !== offset ||
        close?.type !== excludeCharacter ||
        close.isMissing ||
        close.startIndex <= offset ||
        close.endIndex !== node.endIndex
      )
        return null;
      rows.push([node.startPosition.row, node.endPosition.row]);
      skip = node.endIndex;
      at = skip - start;
    }
    start += chunk.length;
  }
  result.rows = rows;
  return rows;
}

function capture(mode, words) {
  const { excludeCharacter, triggers, disabledBy } = words;
  if (
    typeof excludeCharacter !== "string" ||
    excludeCharacter.length !== 1 ||
    !Array.isArray(triggers) ||
    !triggers.every((word) => typeof word === "string" && /^\w+$/.test(word)) ||
    typeof disabledBy !== "string" ||
    !disabledBy ||
    mode.grammarRegistry?.rootLanguageRangesByBuffer?.has(mode.buffer)
  )
    return null;
  const rows = excludedRows(mode, words);
  if (!rows) return null;
  const context = { rootOwner: mode.rootLanguageLayer.grammar.scopeName, words };
  if (rows.length) context.excludedRows = rows;
  return context;
}

function covers(context, row) {
  if (!context.words) return false;
  if (context.wordRow != null) return row === context.wordRow;
  return !context.excludedRows?.some(([first, last]) => row >= first && row <= last);
}

// Keep a group of edits within one delimiter-free interval. A change before
// a template can alter how its delimiters are read by a later cursor.
function coversBatch(context, ranges, text) {
  if (text.includes(context.words.excludeCharacter)) return false;
  if (context.wordRow != null) return ranges.every(({ start }) => start.row === context.wordRow);
  if (!context.excludedRows) return true;
  let first = Infinity,
    last = -1;
  for (const { start } of ranges) {
    first = Math.min(first, start.row);
    last = Math.max(last, start.row);
  }
  return !context.excludedRows.some(([from, to]) => first <= to && last >= from);
}

// A name after a complete leading word can be erased and retyped without
// changing the leading word or introducing a delimiter.
function editsLaterWord(words, before, oldText, newText) {
  return (
    words.allowAfterWord === true &&
    /^[\t ]+\w+[\t ]/.test(before) &&
    /^\w+$/.test(oldText) &&
    /^\w*$/.test(newText)
  );
}

function keepsWordRow(words, change, buffer) {
  const { oldRange, newRange } = change;
  const { row, column } = oldRange.start;
  const old = change.oldTextSource ?? Object.getOwnPropertyDescriptor(change, "oldText")?.value;
  if (
    words.allowAfterWord !== true ||
    oldRange.end.row !== row ||
    !oldRange.start.isEqual(newRange.start) ||
    newRange.end.row !== row ||
    old?.length !== oldRange.end.column - column ||
    old.length > 4096
  )
    return false;
  const length = buffer.lineLengthForRow(row);
  if (length > 4096 || newRange.end.column > length) return false;
  const line = buffer.lineForRow(row);
  return (
    !line.includes(words.excludeCharacter) &&
    editsLaterWord(
      words,
      line.slice(0, column),
      old.slice(0, old.length),
      line.slice(column, newRange.end.column),
    )
  );
}

function permits(context, registry, before, oldText, newText, nextLine) {
  const { triggers, excludeCharacter, disabledBy, allowAfterWord } = context.words;
  if (nextLine.includes(excludeCharacter)) return false;
  if (oldText) {
    if (!newText || !editsLaterWord(context.words, before, oldText, newText)) return false;
  } else if (!/^\w+$/.test(newText) && !(allowAfterWord === true && /^[\t ]+\w/.test(before)))
    return false;
  const word = /^[\t ]+(\w+)/.exec(nextLine)?.[1];
  return Boolean(
    word &&
    !triggers.includes(word) &&
    registry.config.get(disabledBy, { scope: [context.rootOwner] }) === false,
  );
}

module.exports = { capture, covers, coversBatch, permits, keepsWordRow };
