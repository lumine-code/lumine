"use strict";

const { wholeLineMoves } = require("../../tree-sitter/input/pending-move");
const { canInlineIndentation } = require("../protocol");

// A held key can move the same line back through a temporarily broken
// statement. The answer for that exact draft is useful again on reversal.
// Retain at most one short sequence per worker, with no parser handles.
const MAX_DRAFTS = 8;
const MAX_UNITS = 2 * 1024 * 1024;
const RETENTION_MS = 1500;

function identify(host, session, candidate, data) {
  const { mode } = session;
  const { ranges, options } = data;
  const batches = candidate.initialSyntaxChanges;
  if (
    session.parent ||
    !data.inline ||
    !mode?.isLargeBuffer() ||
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
    ranges[0][0] !== ranges[0][1] ||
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
  return {
    text,
    row: ranges[0][0],
    tabLength: data.tabLength,
    softTabs: options.softTabs,
    version: host.environmentVersion,
    epoch: mode.getSyntaxRequestEpoch(),
    generation: mode.grammar.queryLoadGeneration,
  };
}

function recall(host, session, key) {
  const history = host.lineMoveIndent;
  if (history?.session !== session) return;
  return history.entries.find(
    (entry) =>
      entry.row === key.row &&
      entry.tabLength === key.tabLength &&
      entry.softTabs === key.softTabs &&
      entry.version === key.version &&
      entry.epoch === key.epoch &&
      entry.generation === key.generation &&
      entry.text.equals(key.text),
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
    levels?.length !== 1 ||
    levels[0][0] !== key.row ||
    (levels[0][1] !== null && !Number.isFinite(levels[0][1])) ||
    draft.buffer.getTextSnapshot() !== key.text ||
    !draft.indentationOnly ||
    draft.hasExternalInjectionContent ||
    draft.publicationPending ||
    draft.lastTransactionParseError ||
    draft.rootLanguageLayer?.childLayerMarkers.size !== 0 ||
    draft.rootLanguageLayer.rootRangesRestricted ||
    draft.grammar !== session.mode.grammar ||
    key.generation !== draft.grammar.queryLoadGeneration ||
    key.version !== host.environmentVersion ||
    key.epoch !== session.mode.getSyntaxRequestEpoch()
  )
    return;
  const previous = host.lineMoveIndent;
  const entries = previous?.session === session ? previous.entries : [];
  entries.unshift({ ...key, level: levels[0][1] });
  if (entries.length > MAX_DRAFTS) entries.pop();
  clearTimeout(previous?.timeout);
  const timeout = setTimeout(forget, RETENTION_MS, host, session);
  timeout.unref?.();
  host.lineMoveIndent = { session, entries, timeout };
}

module.exports = { identify, recall, remember, forget };
