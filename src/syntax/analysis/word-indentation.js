"use strict";

// Inspect the immutable source in the worker, once per tree. A delimiter
// in a comment, a missing closer or an ambiguous parse cannot certify a
// range. Do not locate delimiters by pairing characters heuristically.
const checks = new WeakMap();

function excludedRows(mode, policy) {
  const { excludeCharacter, excludeNodeType } = policy;
  const source = mode.buffer.getTextSnapshot();
  if (source.length > 4 * 1024 * 1024) return null;
  const tree = mode.rootLanguageLayer.tree;
  const key = tree ?? source;
  const cached = checks.get(key);
  if (cached?.excludeCharacter === excludeCharacter && cached.excludeNodeType === excludeNodeType)
    return cached.rows;
  const result = { excludeCharacter, excludeNodeType, rows: null };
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
      if (!excludeNodeType || rows.length === 64 || tree?.rootNode.hasError !== false) return null;
      const offset = start + index;
      const open = tree.rootNode.descendantForIndex(offset, offset + 1);
      const node = open?.parent;
      const close = node?.lastChild;
      if (
        open?.type !== excludeCharacter ||
        node?.type !== excludeNodeType ||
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

function permits(context, registry, before, oldText, newText, nextLine) {
  const { triggers, excludeCharacter, disabledBy, allowAfterWord } = context.words;
  if (nextLine.includes(excludeCharacter)) return false;
  if (oldText) {
    // Replacing a name after a complete leading word cannot change that
    // word or introduce a delimiter. Keep first-word and structural edits
    // on the normal indentation path.
    if (
      allowAfterWord !== true ||
      !/^[\t ]+\w+[\t ]/.test(before) ||
      !/^\w+$/.test(oldText) ||
      !/^\w+$/.test(newText)
    )
      return false;
  } else if (!/^\w+$/.test(newText) && !(allowAfterWord === true && /^[\t ]+\w/.test(before)))
    return false;
  const word = /^[\t ]+(\w+)/.exec(nextLine)?.[1];
  return Boolean(
    word &&
    !triggers.includes(word) &&
    registry.config.get(disabledBy, { scope: [context.rootOwner] }) === false,
  );
}

module.exports = { capture, covers, permits };
