const filters = require("../indentation/typing-rules");
const compare = (a, b) => a.row - b.row || a.column - b.column;
const contains = (range, point) =>
  compare(range.start, point) <= 0 && compare(point, range.end) < 0;

// A grammar can give an exhaustive list of word triggers outside documents
// containing a particular delimiter. Check the immutable source in the worker
// once per revision. Large or heavily fragmented sources use normal planning.
const wordChecks = new WeakMap();
function permitsWords(mode, policy) {
  const { excludeCharacter, triggers, disabledBy } = policy;
  if (
    typeof excludeCharacter !== "string" ||
    excludeCharacter.length !== 1 ||
    !Array.isArray(triggers) ||
    !triggers.every((word) => typeof word === "string" && /^\w+$/.test(word)) ||
    typeof disabledBy !== "string" ||
    !disabledBy ||
    mode.grammarRegistry?.rootLanguageRangesByBuffer?.has(mode.buffer)
  )
    return false;
  const source = mode.buffer.getTextSnapshot();
  if (source.length > 4 * 1024 * 1024) return false;
  const previous = wordChecks.get(source);
  if (previous?.excludeCharacter === excludeCharacter) return previous.safe;
  const result = { excludeCharacter, safe: false };
  wordChecks.set(source, result);
  let count = 0;
  for (const chunk of source.chunks())
    if (++count > 2048 || chunk.includes(excludeCharacter)) return false;
  result.safe = true;
  return true;
}

// The worker supplies ownership; a grammar-owned synchronous policy proves
// that an edit preserves it. Never infer a stable language from stale colors.
function capture(mode) {
  if (mode.publicationPending) return null;
  const root = mode.rootLanguageLayer;
  const words = root?.grammar.queryPaths?.wordIndentation;
  if (!root || (!words && !root.grammar.contentEditPolicies?.size)) return null;
  const canIndent = (grammar) =>
    grammar &&
    filters.usesSyntaxIndentation({
      grammar,
      grammarForLanguageString: mode.grammarForLanguageString.bind(mode),
    });
  const rootPolicies = new Set();
  let callbackCount = 0;
  for (const points of Object.values(root.grammar.injectionPointsByType ?? {})) {
    for (const point of points) {
      if (++callbackCount > 128) return null;
      if (
        typeof point.language === "string" &&
        !canIndent(mode.grammarForLanguageString(point.language))
      )
        continue;
      if (!root.grammar.contentEditPolicies?.has(point.contentEditPolicy)) return null;
      rootPolicies.add(point.contentEditPolicy);
    }
  }
  if (words && !rootPolicies.size && permitsWords(mode, words))
    return { rootOwner: root.grammar.scopeName, words };
  // Recovery can choose a different owner even when delimiter characters are
  // unchanged. Range-based policies need a complete parent tree.
  if (!root.grammar.contentEditPolicies?.size || root.tree?.rootNode.hasError !== false)
    return null;
  const rootRules = filters.forGrammar(root.grammar);
  const contexts = [];
  let count = 0;
  let layerCount = 0;
  for (const marker of root.childLayerMarkers) {
    if (++layerCount > 128) return null;
    const layer = marker.languageLayer;
    if (!layer || layer.destroyed) return null;
    if (!canIndent(layer.grammar) && !layer.injectionPoint.contentEditPolicy) continue;
    count += layer.currentRangesLayer.getMarkerCount();
    if (count > 128) return null;
    contexts.push({
      owner: root.grammar.scopeName,
      // A target-owned content filter can change eligibility independently of
      // the parent's lexical policy. Keep that decision with the parser.
      policy: layer.grammar.injectionContentRegex
        ? null
        : (layer.injectionPoint.contentEditPolicy ?? null),
      rules: filters.forMode(mode, layer.grammar),
      controlsIndentation: filters.hasOwnIndentation(layer.grammar),
      ranges: layer.getCurrentRanges().map(({ start, end }) => ({
        start: { row: start.row, column: start.column },
        end: { row: end.row, column: end.column },
      })),
    });
  }
  return contexts.length
    ? { rootRules, rootOwner: root.grammar.scopeName, rootPolicies: [...rootPolicies], contexts }
    : null;
}

function policyAccepts(registry, owner, name, edit) {
  const file = registry.grammarForScopeName(owner)?.contentEditPolicies?.get(name);
  if (!file) return false;
  try {
    const policy = require(file);
    if (typeof policy !== "function") return false;
    const accepted = policy(edit);
    if (accepted?.then) Promise.resolve(accepted).catch(() => {});
    return accepted === true;
  } catch {
    return false;
  }
}

function permits(snapshot, registry, range, newText, oldLine, { indentation = true } = {}) {
  if (!snapshot || range.start.row !== range.end.row || /[\r\n]/.test(newText)) return false;
  if (oldLine.length > 4096 || oldLine.length + newText.length > 4096) return false;
  const before = oldLine.slice(0, range.start.column);
  const oldText = oldLine.slice(range.start.column, range.end.column);
  const after = oldLine.slice(range.end.column);
  const nextLine = before + newText + after;
  if (snapshot.words) {
    const { triggers, excludeCharacter, disabledBy } = snapshot.words;
    if (oldText || !/^\w+$/.test(newText) || nextLine.includes(excludeCharacter)) return false;
    const word = /^[\t ]+(\w+)/.exec(nextLine)?.[1];
    return Boolean(
      word &&
      !triggers.includes(word) &&
      registry.config.get(disabledBy, { scope: [snapshot.rootOwner] }) === false,
    );
  }
  const edit = Object.freeze({ before, oldText, newText, after });
  for (const name of snapshot.rootPolicies ?? [])
    if (!policyAccepts(registry, snapshot.rootOwner, name, edit)) return false;
  const first = oldLine.search(/\S/);
  if (first < 0) return false;
  const firstPoint = { row: range.start.row, column: first };
  let matched = false;
  let controlled = false;
  for (const context of snapshot.contexts) {
    if (
      context.ranges.some((part) =>
        [part.start, part.end].some(
          (point) => compare(range.start, point) <= 0 && compare(point, range.end) <= 0,
        ),
      )
    )
      return false;
    if (!context.ranges.some((part) => contains(part, firstPoint) || contains(part, range.start)))
      continue;
    // Keep boundary edits and edits spanning an excluded source hole on the
    // exact prepared path, even if a provider would accept their characters.
    if (
      !context.ranges.some(
        (part) =>
          contains(part, firstPoint) &&
          compare(part.start, range.start) < 0 &&
          compare(range.end, part.end) < 0,
      )
    )
      return false;
    if (indentation && filters.mayMatch(context.rules, nextLine)) return false;
    if (!policyAccepts(registry, context.owner, context.policy, edit)) return false;
    matched = true;
    controlled ||= context.controlsIndentation;
  }
  return matched && (!indentation || controlled || !filters.mayMatch(snapshot.rootRules, nextLine));
}

function keepsDelimiterAbsent(change, character) {
  const source = change.newTextSource ?? change.inserted;
  return (
    source != null && source.length <= 4096 && !source.slice(0, source.length).includes(character)
  );
}

function advance(snapshot, registry, change, buffer, previousRevision) {
  if (!snapshot) return null;
  const revision = previousRevision == null ? null : buffer.getTextRevision();
  if (revision != null && previousRevision !== revision - 1) {
    // Enter and its indentation can publish as one display change over
    // several revisions. Only a complete, bounded journal proves the
    // delimiter is still absent. Range-based ownership cannot skip edits.
    if (!snapshot.words || previousRevision >= revision || revision - previousRevision > 128)
      return null;
    const journal = buffer.getPendingAppliedChanges();
    if (
      journal?.beforeRevision !== previousRevision ||
      journal.afterRevision !== revision ||
      journal.changes.length !== revision - previousRevision
    )
      return null;
    return journal.changes.every((edit) =>
      keepsDelimiterAbsent(edit, snapshot.words.excludeCharacter),
    )
      ? snapshot
      : null;
  }
  if (snapshot.words) {
    // Deletion cannot introduce a single-character delimiter. Check inserted
    // text, including newlines, without flattening a paste or a large row.
    return keepsDelimiterAbsent(change, snapshot.words.excludeCharacter) ? snapshot : null;
  }
  const { oldRange, newRange } = change;
  if (oldRange.start.row !== oldRange.end.row || newRange.start.row !== newRange.end.row)
    return null;
  const row = oldRange.start.row;
  if (buffer.lineLengthForRow(row) > 4096 || oldRange.end.column - oldRange.start.column > 4096)
    return null;
  const line = buffer.lineForRow(row);
  const text = line.slice(newRange.start.column, newRange.end.column);
  const oldLine =
    line.slice(0, oldRange.start.column) + change.oldText + line.slice(newRange.end.column);
  if (!permits(snapshot, registry, oldRange, text, oldLine, { indentation: false })) return null;
  const delta = newRange.end.column - oldRange.end.column;
  for (const context of snapshot.contexts)
    for (const part of context.ranges)
      for (const point of [part.start, part.end])
        if (point.row === row && point.column >= oldRange.end.column) point.column += delta;
  return snapshot;
}

module.exports = { capture, permits, advance };
