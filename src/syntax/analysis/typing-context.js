const filters = require("../indentation/typing-rules");
const wordIndentation = require("./word-indentation");
const MAX_INDEXED_MARKERS = 8192;
const compare = (a, b) => a.row - b.row || a.column - b.column;
const contains = (range, point) =>
  compare(range.start, point) <= 0 && compare(point, range.end) < 0;

// The worker supplies ownership; a grammar-owned synchronous policy proves
// that an edit preserves it. Never infer a stable language from stale colors.
function capture(mode, rows) {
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
  const rootWords = words && !rootPolicies.size ? wordIndentation.capture(mode, words, rows) : null;
  if (rootWords && !rootWords.excludedRows) return rootWords;
  // Recovery can choose a different owner even when delimiter characters are
  // unchanged. Range-based policies need a complete parent tree.
  if (!root.grammar.contentEditPolicies?.size || root.tree?.rootNode.hasError !== false)
    return rootWords;
  const rootRules = filters.forGrammar(root.grammar);
  const contexts = [];
  let count = 0;
  let layerCount = 0;
  // Keep the existing transport bound for large forests. A combined
  // parser can span hundreds of cells with only a few inside the view.
  // Use the marker indexes only when owners bound all of their content.
  const local =
    rows &&
    !mode.hasExternalInjectionContent &&
    !root.rootRangesRestricted &&
    !mode.grammarRegistry?.rootLanguageRangesByBuffer?.has(mode.buffer);
  let contextRows;
  let markers = root.childLayerMarkers;
  if (markers.size > 128) {
    if (!local || mode.injectionsMarkerLayer.getMarkerCount() > MAX_INDEXED_MARKERS)
      return rootWords;
    contextRows = rows;
    markers = mode.injectionsMarkerLayer
      .findMarkers({ intersectsRowRange: rows })
      .filter((marker) => marker.parentLanguageLayer === root);
  }
  for (const marker of markers) {
    if (++layerCount > 128) return rootWords;
    const layer = marker.languageLayer;
    if (!layer || layer.destroyed) return null;
    if (!canIndent(layer.grammar) && !layer.injectionPoint.contentEditPolicy) continue;
    const size = layer.currentRangesLayer.getMarkerCount();
    let ranges;
    if (count + size <= 128) ranges = layer.getCurrentRanges();
    else {
      if (!local || size > MAX_INDEXED_MARKERS) return rootWords;
      contextRows = rows;
      const nearby = layer.currentRangesLayer.findMarkers({ intersectsRowRange: rows });
      if (count + nearby.length > 128) return rootWords;
      if (!nearby.length) continue;
      ranges = nearby.map(require("../tree-sitter/parse-ranges").parserMarkerRange);
    }
    if (!ranges || (count += ranges.length) > 128) return rootWords;
    contexts.push({
      owner: root.grammar.scopeName,
      scopeName: layer.grammar.scopeName,
      // A target-owned content filter can change eligibility independently of
      // the parent's lexical policy. Keep that decision with the parser.
      policy: layer.grammar.injectionContentRegex
        ? null
        : (layer.injectionPoint.contentEditPolicy ?? null),
      rules: filters.forMode(mode, layer.grammar),
      controlsIndentation: filters.hasOwnIndentation(layer.grammar),
      ranges: ranges.map(({ start, end }) => ({
        start: { row: start.row, column: start.column },
        end: { row: end.row, column: end.column },
      })),
    });
  }
  return contexts.length
    ? {
        ...rootWords,
        rootRules,
        rootOwner: root.grammar.scopeName,
        rootPolicies: [...rootPolicies],
        contextRows,
        contexts,
      }
    : rootWords;
}

function coversContext(snapshot, row, followingRows = 0) {
  const rows = snapshot.contextRows;
  return !rows || (row >= rows[0] && row + followingRows <= rows[1]);
}

// Grammar paths can point through packages-dev junctions. Keep only the
// resolved name, so reloading a module still obtains its current exports.
// Every call checks registration and runs the policy on the actual edit.
const policyResolutions = new WeakMap();

function loadPolicy(policies, name, file) {
  let known = policyResolutions.get(policies);
  const match = known?.get(name);
  if (match?.file === file) {
    const cached = require.cache[match.resolved];
    if (cached?.loaded) return cached.exports;
  }
  const resolved = require.resolve(file);
  const exported = require(resolved);
  if (!known) {
    known = new Map();
    policyResolutions.set(policies, known);
  }
  known.set(name, { file, resolved });
  return exported;
}

function policyAccepts(registry, owner, name, edit, method) {
  const policies = registry.grammarForScopeName(owner)?.contentEditPolicies;
  const file = policies?.get(name);
  if (!file) return false;
  try {
    const exported = loadPolicy(policies, name, file);
    const policy = method ? exported[method] : exported;
    if (typeof policy !== "function") return false;
    const accepted = policy(edit);
    if (accepted?.then) Promise.resolve(accepted).catch(() => {});
    return accepted === true;
  } catch {
    return false;
  }
}

function permits(
  snapshot,
  registry,
  range,
  newText,
  oldLine,
  { indentation = true, multiple = false } = {},
) {
  if (!snapshot || range.start.row !== range.end.row || /[\r\n]/.test(newText)) return false;
  if (oldLine.length > 4096 || oldLine.length + newText.length > 4096) return false;
  const before = oldLine.slice(0, range.start.column);
  const oldText = oldLine.slice(range.start.column, range.end.column);
  const after = oldLine.slice(range.end.column);
  const nextLine = before + newText + after;
  if (snapshot.joinedWord) {
    const word = snapshot.joinedWord;
    return (
      !multiple &&
      newText.length > 0 &&
      continuesJoin(word, range) &&
      acceptsJoin(word, registry, nextLine, word.start, word.end + newText.length)
    );
  }
  const edit = Object.freeze({ before, oldText, newText, after });
  if (snapshot.wordLine) {
    const { row, rules, owner, policy } = snapshot.wordLine;
    return (
      range.start.row === row &&
      !oldText &&
      !after &&
      !filters.mayMatch(rules, nextLine) &&
      ((/^\w+$/.test(newText) && /^[\t ]*\w+$/.test(nextLine)) ||
        (/^[\t ]*\p{XID_Continue}/u.test(before) && policyAccepts(registry, owner, policy, edit)) ||
        acceptsSuffix(snapshot.wordLine, registry, before, newText))
    );
  }
  if (wordIndentation.covers(snapshot, range.start.row))
    return wordIndentation.permits(snapshot, registry, before, oldText, newText, nextLine);
  if (!snapshot.contexts || !coversContext(snapshot, range.start.row)) return false;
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
    if (!policyAccepts(registry, context.owner, context.policy, edit))
      return Boolean(
        indentation &&
        !multiple &&
        !oldText &&
        !after &&
        wordAfterSuffix(snapshot, registry, range.start.row, before, newText),
      );
    matched = true;
    controlled ||= context.controlsIndentation;
  }
  return matched && (!indentation || controlled || !filters.mayMatch(snapshot.rootRules, nextLine));
}

// Global rules can rule out a dedent independently of the language at the
// cursor. Otherwise every splice must preserve ownership for the other rows,
// even on row zero or at the left margin where that splice cannot dedent.
function permitsBatch(snapshot, registry, ranges, text, buffer, rules, distinctRows) {
  if (text.length > 4096 || /[\r\n]/.test(text)) return false;
  if (rules?.length === 0) return true;
  // Point columns already have one insertion per row. Only sort a possible
  // shared row, since selection creation order need not match buffer order.
  if (!distinctRows) ranges = ranges.toSorted((a, b) => compare(a.start, b.start));
  const words = snapshot?.words;
  let preservesOwnership = words
    ? wordIndentation.coversBatch(snapshot, ranges, text)
    : Boolean(snapshot?.contexts);
  let dependsOnOwnership = false;
  for (let i = 0; i < ranges.length; i++) {
    let range = ranges[i];
    const { row, column } = range.start;
    if (range.end.row !== row) return false;
    const length = buffer.lineLengthForRow(row);
    if (length > 4096) return false;
    const line = buffer.lineForRow(row);
    let replacement = text;
    // Two edits may together complete a keyword such as "else". Inspect
    // their combined replacement, including unchanged text between them.
    while (!distinctRows && ranges[i + 1]?.start.row === row) {
      const next = ranges[++i];
      if (next.end.row !== row || next.start.column <= range.end.column) return false;
      replacement += line.slice(range.end.column, next.start.column) + text;
      if (replacement.length > 4096) return false;
      range = { start: range.start, end: next.end };
    }
    if (length + replacement.length - (range.end.column - column) > 4096) return false;
    const needsOwner =
      row !== 0 &&
      /^[\t ]/.test(column ? line : replacement) &&
      (!rules ||
        filters.mayMatch(
          rules,
          line.slice(0, column) + replacement + line.slice(range.end.column),
        ));
    if (needsOwner) dependsOnOwnership = true;
    if (preservesOwnership && (!words || needsOwner))
      preservesOwnership = permits(snapshot, registry, range, replacement, line, {
        indentation: needsOwner,
        multiple: true,
      });
    if (dependsOnOwnership && !preservesOwnership) return false;
  }
  return true;
}

function insertionSource(change) {
  // Independent edits carry a string value. Other journal entries may
  // expose an unbounded getter, so use their immutable source instead.
  return (
    change.newTextSource ??
    change.inserted ??
    Object.getOwnPropertyDescriptor(change, "newText")?.value
  );
}

function keepsDelimiterAbsent(source, character) {
  return (
    source != null && source.length <= 4096 && !source.slice(0, source.length).includes(character)
  );
}

function appendsBlankRow(change, buffer, edits) {
  const { oldRange, newRange } = change;
  const { row, column } = oldRange.start;
  if (
    !oldRange.isEmpty() ||
    !oldRange.start.isEqual(newRange.start) ||
    newRange.end.row !== row + 1 ||
    column > 4096 ||
    newRange.end.column > 4096 ||
    buffer.lineLengthForRow(row) !== column ||
    buffer.lineLengthForRow(row + 1) !== newRange.end.column
  )
    return false;
  let point = oldRange.start;
  for (const edit of edits) {
    if (!edit.oldRange.isEmpty() || !edit.oldRange.start.isEqual(point)) return false;
    point = edit.newRange.end;
  }
  return point.isEqual(newRange.end) && /^[\t ]*$/.test(buffer.lineForRow(row + 1));
}

function interiorOwner(snapshot, row, followingRows = 0) {
  if (!snapshot.contexts || snapshot.rootPolicies?.length) return null;
  if (!coversContext(snapshot, row, followingRows)) return null;
  let owner;
  for (const context of snapshot.contexts) {
    for (const part of context.ranges) {
      if (part.end.row < row || part.start.row > row + followingRows) continue;
      if (owner || part.start.row >= row || part.end.row <= row + followingRows) return null;
      owner = context;
    }
  }
  if (!owner?.controlsIndentation || !owner.rules || !owner.policy) return null;
  return owner;
}

// A single replacement can remove a large block. Ask about the indentation
// of the resulting row without copying the deleted source or projecting old
// injection ranges past the edit. advance() drops them on a multiline change.
function permitsLineJoin(snapshot, registry, range, before, newText, nextLine) {
  const rows = range.end.row - range.start.row;
  if (!snapshot || rows <= 0 || !newText || nextLine.length > 4096 || /[\r\n]/.test(newText))
    return false;
  if (snapshot.words)
    return wordIndentation.permitsLineJoin(snapshot, registry, before, newText, nextLine);
  const owner = interiorOwner(snapshot, range.start.row, rows);
  return (
    !!owner && acceptsJoin(owner, registry, nextLine, before.length, before.length + newText.length)
  );
}

function acceptsJoin(context, registry, line, start, end) {
  if (filters.mayMatch(context.rules, line)) return false;
  const edit = Object.freeze({
    scopeName: context.scopeName,
    before: line.slice(0, start),
    newText: line.slice(start, end),
    after: line.slice(end),
  });
  return policyAccepts(registry, context.owner, context.policy, edit, "canJoinWordLine");
}

function continuesJoin(word, range) {
  return (
    range.start.row === word.row &&
    range.start.column === word.end &&
    compare(range.start, range.end) === 0
  );
}

// Until the worker publishes new ranges, an insertion at the join can
// be checked as one longer replacement in the original selection. Keep
// only the current word's bounds and policy. Never reuse the old ranges.
function wordAfterJoin(snapshot, registry, { oldRange, newRange }, buffer) {
  const { row, column } = oldRange.start;
  if (
    snapshot.words ||
    compare(oldRange.start, newRange.start) !== 0 ||
    newRange.end.row !== row ||
    newRange.end.column <= column
  )
    return null;
  const word = snapshot.joinedWord;
  if (word && !continuesJoin(word, oldRange)) return null;
  const context = word ?? interiorOwner(snapshot, row, oldRange.end.row - row);
  if (!context) return null;
  const start = word?.start ?? column;
  const end = newRange.end.column;
  const length = buffer.lineLengthForRow(row);
  if (
    length > 4096 ||
    end > length ||
    !acceptsJoin(context, registry, buffer.lineForRow(row), start, end)
  )
    return null;
  const { scopeName, rules, owner, policy } = context;
  return { joinedWord: { row, start, end, scopeName, rules, owner, policy } };
}

function oneRow({ scopeName, rules, owner, policy }, row) {
  return { wordLine: { row, scopeName, rules, owner, policy } };
}

function acceptsSuffix(context, registry, before, newText) {
  const edit = Object.freeze({ scopeName: context.scopeName, before, newText });
  return policyAccepts(registry, context.owner, context.policy, edit, "canAppendToWordLine");
}

// An incomplete delimiter can change every later cell. A parent may still
// certify the leading identifier of this one row, strictly inside a single
// controlling child. Never carry the rest of the forest through that edit.
function wordAfterSuffix(snapshot, registry, row, before, newText) {
  if (!newText || !/^[\t ]*\p{XID_Continue}/u.test(before)) return null;
  const owner = interiorOwner(snapshot, row);
  if (!owner || filters.mayMatch(owner.rules, before + newText)) return null;
  return acceptsSuffix(owner, registry, before, newText) ? oneRow(owner, row) : null;
}

// Do not project the injection forest through Enter. The parent's word
// policy can instead certify only the newly inserted blank row.
function wordAfterNewline(snapshot, registry, change, buffer, edits) {
  if (!snapshot.contexts || !appendsBlankRow(change, buffer, edits)) return null;
  const { row } = change.oldRange.start;
  const owner = interiorOwner(snapshot, row, 1);
  if (!owner) return null;
  const edit = Object.freeze({ scopeName: owner.scopeName, before: buffer.lineForRow(row) });
  if (!policyAccepts(registry, owner.owner, owner.policy, edit, "canStartWordOnNewLine"))
    return null;
  return oneRow(owner, row + 1);
}

function advance(snapshot, registry, change, buffer, previousRevision) {
  if (!snapshot) return null;
  const revision = previousRevision == null ? null : buffer.getTextRevision();
  let edits = [change];
  if (revision != null && previousRevision !== revision - 1) {
    // Enter and its indentation can publish as one display change over
    // several revisions. Only a complete, bounded journal proves the
    // delimiter is still absent. Range-based ownership cannot skip edits.
    if (previousRevision >= revision || revision - previousRevision > 128) return null;
    const journal = buffer.getPendingAppliedChanges();
    if (
      journal?.beforeRevision !== previousRevision ||
      journal.afterRevision !== revision ||
      journal.changes.length !== revision - previousRevision
    )
      return null;
    edits = journal.changes;
  }
  const { oldRange, newRange } = change;
  if (wordIndentation.covers(snapshot, oldRange?.start.row)) {
    // Deletion cannot introduce a single-character delimiter. Check inserted
    // text, including newlines, without flattening a paste or a large row.
    const { words, rootOwner } = snapshot;
    if (!edits.every((edit) => keepsDelimiterAbsent(insertionSource(edit), words.excludeCharacter)))
      return null;
    if (!snapshot.excludedRows && snapshot.wordRow == null) return snapshot;
    // Outside a verified template keep only the current row. A new string
    // or comment can affect the interpretation of later delimiters.
    if (
      !oldRange.isEmpty() &&
      (edits.length !== 1 || !wordIndentation.keepsWordRow(words, change, buffer))
    )
      return null;
    if (
      (edits.length !== 1 || newRange.end.row !== oldRange.start.row) &&
      !appendsBlankRow(change, buffer, edits)
    )
      return null;
    return { words, rootOwner, wordRow: newRange.end.row };
  }
  if (snapshot.joinedWord || oldRange.start.row !== oldRange.end.row)
    return edits.length === 1 ? wordAfterJoin(snapshot, registry, change, buffer) : null;
  if (edits.length !== 1 || newRange.start.row !== newRange.end.row)
    return wordAfterNewline(snapshot, registry, change, buffer, edits);
  const row = oldRange.start.row;
  if (buffer.lineLengthForRow(row) > 4096 || oldRange.end.column - oldRange.start.column > 4096)
    return null;
  const line = buffer.lineForRow(row);
  const text = line.slice(newRange.start.column, newRange.end.column);
  const oldLine =
    line.slice(0, oldRange.start.column) + change.oldText + line.slice(newRange.end.column);
  if (!permits(snapshot, registry, oldRange, text, oldLine, { indentation: false })) {
    if (!oldRange.isEmpty() || oldRange.start.column !== oldLine.length) return null;
    return wordAfterSuffix(snapshot, registry, row, oldLine, text);
  }
  if (snapshot.wordLine) return snapshot;
  const delta = newRange.end.column - oldRange.end.column;
  for (const context of snapshot.contexts)
    for (const part of context.ranges)
      for (const point of [part.start, part.end])
        if (point.row === row && point.column >= oldRange.end.column) point.column += delta;
  return snapshot;
}

// A batch callback receives the full physical journal against the final
// buffer. Advancing once per edit with that same revision loses ownership
// on the second cursor. Never bridge missing revisions or scan a large paste.
function advanceBatch(snapshot, registry, changes, buffer, previousRevision) {
  if (
    !snapshot ||
    previousRevision == null ||
    !changes.length ||
    changes.length > 2048 ||
    buffer.getTextRevision() - previousRevision !== changes.length
  )
    return null;
  let remaining = 64 * 1024;
  if (snapshot.words) {
    if (snapshot.excludedRows || snapshot.wordRow != null) return null;
    for (const edit of changes) {
      const source = insertionSource(edit);
      if (
        !keepsDelimiterAbsent(source, snapshot.words.excludeCharacter) ||
        (remaining -= source.length) < 0
      )
        return null;
    }
    return snapshot;
  }
  // Distinct rows let us reconstruct each original line from the final
  // document and the deleted string without replaying intermediate buffers.
  if (!snapshot.contexts || changes.length > 128) return null;
  let previousRow = -1;
  for (const edit of changes) {
    const { oldRange, newRange } = edit;
    const row = oldRange.start.row;
    const oldText = Object.getOwnPropertyDescriptor(edit, "oldText")?.value;
    if (
      row <= previousRow ||
      oldRange.end.row !== row ||
      typeof oldText !== "string" ||
      oldText.length !== oldRange.end.column - oldRange.start.column ||
      oldText.length > 4096 ||
      !oldRange.start.isEqual(newRange.start) ||
      newRange.end.row !== row ||
      // Undoing a column insertion publishes a batch of deletions. Require
      // the empty replacement in the journal before testing the old word.
      (newRange.isEmpty() && (!oldText.length || insertionSource(edit)?.length !== 0))
    )
      return null;
    const length = buffer.lineLengthForRow(row);
    if (
      newRange.end.column > length ||
      (remaining -= length + oldText.length) < 0 ||
      advance(snapshot, registry, edit, buffer) !== snapshot
    )
      return null;
    previousRow = row;
  }
  return snapshot;
}

module.exports = { capture, permits, permitsBatch, permitsLineJoin, advance, advanceBatch };
