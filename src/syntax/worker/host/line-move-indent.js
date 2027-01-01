"use strict";

const { wholeLineMoves } = require("../../tree-sitter/input/pending-move");
const { canInlineIndentation, SNAPSHOT_PACKET_UNITS } = require("../protocol");

// A held key can move the same rows back through a temporarily broken
// statement. Reuse an answer only for the entire requested block. Earlier
// rows can change the indentation of later ones in the same scan.
// Retain at most one short sequence per worker, with no parser handles.
const MAX_DRAFTS = 8;
const MAX_UNITS = 2 * 1024 * 1024;
const MAX_ANNOTATIONS = 32;
const RETENTION_MS = 1500;

function identify(host, session, candidate, data) {
  const { mode } = session;
  const { ranges, options } = data;
  const batches = candidate.initialSyntaxChanges;
  if (
    session.parent ||
    !data.inline ||
    !mode ||
    session.rootRanges ||
    mode.rootLanguageLayer?.rootRangesRestricted ||
    mode.hasExternalInjectionContent ||
    mode.lastTransactionParseError ||
    data.changes?.length !== 2 ||
    batches?.length !== 1 ||
    batches[0].changes.length !== 2 ||
    !wholeLineMoves(batches[0].changes) ||
    ranges?.length !== 1 ||
    !canInlineIndentation(ranges) ||
    options?.isPastedText !== false ||
    !Number.isSafeInteger(data.tabLength) ||
    data.tabLength < 1 ||
    (options.softTabs !== undefined && typeof options.softTabs !== "boolean") ||
    Object.keys(options).some(
      (k) => k !== "isPastedText" && k !== "softTabs" && options[k] !== undefined,
    ) ||
    candidate.forkBase?.mode !== mode ||
    candidate.forkBase.epoch !== mode.getSyntaxRequestEpoch() ||
    session.revision !== data.revision ||
    host.sessions.get(data.target) !== candidate
  )
    return;
  const text = candidate.buffer.getTextSnapshot();
  if (text.length > MAX_UNITS) return;
  // Ordinary small drafts can supply a prepared tree for the live edit.
  // For a block in a combined language, repeating both parses can instead
  // stall the next move while the parent is still updating the child.
  if (
    !mode.isLargeBuffer() &&
    (text.length < SNAPSHOT_PACKET_UNITS || ranges[0][0] === ranges[0][1] || !combinedOwner(mode))
  )
    return;
  return {
    text,
    row: ranges[0][0],
    count: ranges[0][1] - ranges[0][0] + 1,
    tabLength: data.tabLength,
    softTabs: options.softTabs,
    version: host.environmentVersion,
    epoch: mode.getSyntaxRequestEpoch(),
    generation: mode.grammar.queryLoadGeneration,
  };
}

// An embedded block can have one owner assembled from several static
// ranges. Keep callbacks and changing nested languages on the discovery
// path. The live document may also contain non-indenting annotations.
function combinedOwner(mode) {
  const root = mode.rootLanguageLayer;
  if (
    !root ||
    root.childLayerMarkers.size !== 1 ||
    Object.keys(root.grammar.injectionPointsByType).length
  )
    return;
  const layer = root.childLayerMarkers.values().next().value.languageLayer;
  if (
    !layer?.marker?.combinedInjectionGroup ||
    layer.destroyed ||
    typeof layer.injectionPoint?.content === "function" ||
    layer.grammarGeneration !== layer.grammar.queryLoadGeneration ||
    Object.keys(layer.grammar.injectionPointsByType).length ||
    layer.childLayerMarkers.size > MAX_ANNOTATIONS
  )
    return;
  for (const { languageLayer } of layer.childLayerMarkers) {
    if (
      !languageLayer ||
      languageLayer.destroyed ||
      mode.grammarCanAffectIndentation(languageLayer.grammar)
    )
      return;
  }
  return layer.grammar;
}

function sameOwner(session, entry) {
  if (!entry.owner) return true;
  return (
    entry.owner.queryLoadGeneration === entry.ownerGeneration &&
    combinedOwner(session.mode) === entry.owner &&
    entry.source.equals(session.buffer.getTextSnapshot())
  );
}

function recall(host, session, key) {
  const history = host.lineMoveIndent;
  if (history?.session !== session) return;
  return history.entries.find(
    (entry) =>
      entry.row === key.row &&
      entry.count === key.count &&
      entry.tabLength === key.tabLength &&
      entry.softTabs === key.softTabs &&
      entry.version === key.version &&
      entry.epoch === key.epoch &&
      entry.generation === key.generation &&
      entry.text.equals(key.text) &&
      sameOwner(session, entry),
  );
}

function forget(host, session) {
  if (host.lineMoveIndent?.session !== session) return;
  clearTimeout(host.lineMoveIndent.timeout);
  host.lineMoveIndent = null;
}

function remember(host, session, key, draft, result) {
  const levels = result.value?.levels;
  // A null level explicitly preserves this row's whitespace. Embedded
  // languages can have their own changing owners and query generations.
  if (
    !result.syntaxReady ||
    levels?.length !== key.count ||
    result.value.count !== key.count ||
    draft.buffer.getTextSnapshot() !== key.text ||
    !draft.indentationOnly ||
    draft.hasExternalInjectionContent ||
    draft.publicationPending ||
    draft.lastTransactionParseError ||
    !draft.rootLanguageLayer ||
    draft.rootLanguageLayer.rootRangesRestricted ||
    draft.grammar !== session.mode.grammar ||
    key.generation !== draft.grammar.queryLoadGeneration ||
    key.version !== host.environmentVersion ||
    key.epoch !== session.mode.getSyntaxRequestEpoch()
  )
    return;
  // For a combined language check both complete snapshots so different
  // source documents reaching the same draft cannot borrow ownership.
  let embedded;
  if (draft.rootLanguageLayer.childLayerMarkers.size) {
    if (key.count < 2) return;
    const owner = combinedOwner(draft);
    if (!owner || owner !== combinedOwner(session.mode)) return;
    const source = session.buffer.getTextSnapshot();
    if (source.length > MAX_UNITS) return;
    embedded = { owner, ownerGeneration: owner.queryLoadGeneration, source };
  } else if (!session.mode.isLargeBuffer()) return;
  // The transport can mutate its result. Retain only the validated values
  // within the existing inline row budget, never the caller's row arrays.
  const answers = [];
  for (const entry of levels) {
    if (
      entry?.[0] !== key.row + answers.length ||
      (entry[1] !== null && !Number.isFinite(entry[1]))
    )
      return;
    answers.push(entry[1]);
  }
  const previous = host.lineMoveIndent;
  const entries = previous?.session === session ? previous.entries : [];
  entries.unshift({ ...key, ...embedded, answers });
  if (entries.length > MAX_DRAFTS) entries.pop();
  clearTimeout(previous?.timeout);
  const timeout = setTimeout(forget, RETENTION_MS, host, session);
  timeout.unref?.();
  host.lineMoveIndent = { session, entries, timeout };
}

module.exports = { identify, recall, remember, forget };
