"use strict";

// Inspect the immutable source in the worker, once per tree. A delimiter
// in a comment, a missing closer or an ambiguous parse cannot certify a
// range. Do not locate delimiters by pairing characters heuristically.
const checks = new WeakMap();
const ascii = {
  word: /^\w+$/,
  leading: /^[\t ]+(\w+)/,
  followedBySpace: /^[\t ]+\w+[\t ]/,
};
const unicode = {
  word: /^\p{ID_Continue}+$/u,
  leading: /^[\t ]+([\w\p{ID_Start}]\p{ID_Continue}*)/u,
  followedBySpace: /^[\t ]+[\w\p{ID_Start}]\p{ID_Continue}*[\t ]/u,
};
const patterns = (words) => (words.unicodeIdentifiers === true ? unicode : ascii);

function regionAt(root, offset, { excludeCharacter, types }) {
  const open = root.descendantForIndex(offset, offset + 1);
  const node = open?.parent;
  const close = node?.lastChild;
  return open?.type === excludeCharacter &&
    types.includes(node?.type) &&
    node.startIndex === offset &&
    close?.type === excludeCharacter &&
    !close.isMissing &&
    close.startIndex > offset &&
    close.endIndex === node.endIndex
    ? node
    : null;
}

function documentProof(mode, policy) {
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
    cached.source === source &&
    cached.types.length === types.length &&
    cached.types.every((type, i) => type === types[i])
  )
    return cached;
  const result = { source, excludeCharacter, types: types.slice(), rows: null };
  checks.set(key, result);
  const rows = [];
  let root,
    count = 0,
    start = 0,
    skip = 0;
  for (const chunk of source.chunks()) {
    if (++count > 2048) return null;
    for (let at = Math.max(0, skip - start); at < chunk.length;) {
      const index = chunk.indexOf(excludeCharacter, at);
      if (index < 0) break;
      if (!types.length || !tree) return null;
      const offset = start + index;
      root ??= tree.rootNode;
      if (!rows.length && root.hasError !== false) {
        // Even a broken tree cannot put a row before the source's first
        // delimiter inside a template. Never extend this past that row.
        result.prefixEnd = source.positionAt(offset).row;
        return result;
      }
      const node = rows.length < 64 ? regionAt(root, offset, result) : null;
      if (!node) {
        // A delimiter in an unrelated comment cannot certify the whole
        // document. A clean top-level statement elsewhere can still qualify.
        result.localOnly = true;
        return result;
      }
      rows.push([node.startPosition.row, node.endPosition.row]);
      skip = node.endIndex;
      at = skip - start;
    }
    start += chunk.length;
  }
  result.rows = rows;
  return result;
}

// For a local check validate the visible rows only. Start at the enclosing
// top-level node so a multiline literal already in progress, including a
// nested interpolation, cannot masquerade as ordinary source at the edge.
function localExclusions(mode, proof, [first, last]) {
  const { source } = proof;
  if (first < 0 || first > last || first >= source.lineCount || last - first >= 128) return null;
  if (proof.prefixEnd > first) return [[proof.prefixEnd, source.lineCount]];
  if (!proof.localOnly) return null;
  // A settle request can follow paint for this same revision. Keep a
  // single window per tree, including a bounded failed lookup.
  if (proof.window?.first === first && proof.window.last === last) return proof.window.rows;
  const view = (proof.window = { first, last, rows: null });
  const root = mode.rootLanguageLayer.tree.rootNode;
  let start = source.lineStart(first);
  const end = last + 1 < source.lineCount ? source.lineStart(last + 1) : source.length;
  if (start >= end) return null;
  let node = root.descendantForIndex(start, start + 1);
  if (!node) return null;
  let depth = 0;
  while (node) {
    const parent = node.parent;
    if (!parent) break;
    if (++depth > 64) return null;
    start = Math.min(start, node.startIndex);
    node = parent;
  }
  if (end - start > 65536) return null;
  const text = source.slice(start, end);
  const rows = first ? [[0, first - 1]] : [];
  for (let at = 0; at < text.length;) {
    const index = text.indexOf(proof.excludeCharacter, at);
    if (index < 0) break;
    if (rows.length >= 64) return null;
    const region = regionAt(root, start + index, proof);
    if (!region) return null;
    rows.push([region.startPosition.row, region.endPosition.row]);
    at = region.endIndex - start;
  }
  if (last + 1 < source.lineCount) rows.push([last + 1, source.lineCount]);
  view.rows = rows;
  return rows;
}

function capture(mode, words, windowRows) {
  const { excludeCharacter, triggers, disabledBy } = words;
  if (
    typeof excludeCharacter !== "string" ||
    excludeCharacter.length !== 1 ||
    !Array.isArray(triggers) ||
    !triggers.every((word) => typeof word === "string" && /^\w+$/.test(word)) ||
    (words.lineCommentPrefix != null &&
      (typeof words.lineCommentPrefix !== "string" ||
        !/^[\p{Punctuation}\p{Symbol}]{1,8}$/u.test(words.lineCommentPrefix))) ||
    typeof disabledBy !== "string" ||
    !disabledBy ||
    mode.grammarRegistry?.rootLanguageRangesByBuffer?.has(mode.buffer)
  )
    return null;
  const proof = documentProof(mode, words);
  const rows = proof?.rows ?? (windowRows && proof && localExclusions(mode, proof, windowRows));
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

function afterComment(words, before) {
  const prefix = words.lineCommentPrefix;
  if (!prefix) return false;
  const at = before.indexOf(prefix);
  return at > 0 && /^[\t ]+$/.test(before.slice(0, at));
}

// Keep the leading word or the comment marker unchanged across a rename.
function editsLaterWord(words, before, oldText, newText) {
  const { word, followedBySpace } = patterns(words);
  return (
    ((words.allowAfterWord === true && followedBySpace.test(before)) ||
      afterComment(words, before)) &&
    word.test(oldText) &&
    (!newText || word.test(newText))
  );
}

function keepsWordRow(words, change, buffer) {
  const { oldRange, newRange } = change;
  const { row, column } = oldRange.start;
  const old = change.oldTextSource ?? Object.getOwnPropertyDescriptor(change, "oldText")?.value;
  if (
    (words.allowAfterWord !== true && !words.lineCommentPrefix) ||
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
  const { word, leading } = patterns(context.words);
  if (nextLine.includes(excludeCharacter)) return false;
  const first = leading.exec(nextLine)?.[1];
  if (!first) {
    if (
      !afterComment(context.words, before) ||
      !word.test(newText) ||
      (oldText && !word.test(oldText))
    )
      return false;
  } else if (oldText) {
    if (!newText || !editsLaterWord(context.words, before, oldText, newText)) return false;
  } else if (!word.test(newText) && !(allowAfterWord === true && leading.test(before)))
    return false;
  return Boolean(
    !triggers.includes(first) &&
    registry.config.get(disabledBy, { scope: [context.rootOwner] }) === false,
  );
}

// Joining lines after an intact first word is safe only when the worker
// proved the entire document free of the grammar's excluded delimiter.
// Deletion preserves that proof. A local context or a template on another
// row cannot establish it. Check the surviving prefix and the inserted word
// without materializing the removed lines.
function permitsLineJoin(context, registry, before, text, nextLine) {
  const { words, wordRow, excludedRows } = context;
  if (words?.allowAfterWord !== true || wordRow != null || excludedRows) return false;
  const { word, followedBySpace } = patterns(words);
  return (
    followedBySpace.test(before) &&
    word.test(text) &&
    permits(context, registry, before, "", text, nextLine)
  );
}

module.exports = { capture, covers, coversBatch, permits, permitsLineJoin, keepsWordRow };
