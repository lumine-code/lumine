"use strict";

const Point = require("../../../text/point");
const Range = require("../../../text/range");
const { PieceTree } = require("../../../text/model/text-model");
const {
  MAX_EDIT_COMPARISON_STRING_UNITS,
  textExtent,
} = require("../../../buffer/edits/independent-edits");
const { aborted } = require("./request");

const MIN_BATCH_CHANGES = 128;

// Invalidate old readers before the first packet. Readers arriving during
// the transfer wait for the whole revision or for the session to close.
function beginEdit(host, session, data) {
  for (const id of session.forks ?? []) host.closeSession(id);
  if (
    session.pendingEdit ||
    !Number.isSafeInteger(data.revision) ||
    data.revision < session.revision ||
    data.beforeRevision !== session.revision ||
    !Number.isSafeInteger(data.count) ||
    data.count < 0
  )
    throw new Error("Invalid syntax edit transaction");
  const { promise: ready, resolve, reject } = Promise.withResolvers();
  ready.catch(() => {});
  session.pendingEdit = {
    revision: data.revision,
    count: data.count,
    changes: [],
    ready,
    resolve,
    reject,
    text: null,
  };
  for (const controller of session.jobs) controller.abort(aborted());
}

function appendEdits(edit, data) {
  if (
    edit.text ||
    !Array.isArray(data.changes) ||
    data.changes.length > 128 ||
    edit.changes.length + data.changes.length > edit.count
  )
    throw new Error("Invalid syntax edit packet");
  let units = 0;
  for (const change of data.changes) {
    if (typeof change.text !== "string") throw new TypeError("Syntax edits require text");
    units += change.text.length;
  }
  if (units > 64 * 1024) throw new Error("Syntax edit packet is too large");
  for (const change of data.changes) edit.changes.push(change);
}

function beginText(edit, data) {
  if (
    edit.text ||
    edit.changes.length >= edit.count ||
    !Number.isSafeInteger(data.length) ||
    data.length < 0
  )
    throw new Error("Invalid syntax text transfer");
  edit.text = {
    startIndex: data.startIndex,
    oldEndIndex: data.oldEndIndex,
    length: data.length,
    units: 0,
    source: new PieceTree(),
  };
}

function appendText(edit, data) {
  if (
    !edit.text ||
    typeof data.text !== "string" ||
    data.text.length > 64 * 1024 ||
    edit.text.units + data.text.length > edit.text.length
  )
    throw new Error("Invalid syntax text packet");
  edit.text.source = edit.text.source.replace(
    edit.text.source.length,
    edit.text.source.length,
    data.text,
  );
  edit.text.units += data.text.length;
}

function finishText(edit) {
  if (!edit.text || edit.text.units !== edit.text.length)
    throw new Error("Incomplete syntax text transfer");
  edit.changes.push({
    startIndex: edit.text.startIndex,
    oldEndIndex: edit.text.oldEndIndex,
    text: edit.text.source,
  });
  edit.text = null;
}

function commitChanges(host, session, changes) {
  try {
    applyChanges(session.buffer, changes);
  } catch (error) {
    host.closeSession(session.id);
    throw error;
  }
}

function receiveEdit(host, session, operation, data) {
  if (operation === "edit-begin") return beginEdit(host, session, data);
  const edit = session.pendingEdit;
  if (!edit) throw new Error("Invalid syntax edit transaction state");
  switch (operation) {
    case "edit-chunk":
      return appendEdits(edit, data);
    case "edit-text-begin":
      return beginText(edit, data);
    case "edit-text-chunk":
      return appendText(edit, data);
    case "edit-text-end":
      return finishText(edit);
    case "edit-commit":
      if (edit.text || edit.changes.length !== edit.count)
        throw new Error("Incomplete syntax edit transaction");
      session.revision = edit.revision;
      session.tabStyleReady = false;
      commitChanges(host, session, edit.changes);
      session.pendingEdit = null;
      edit.resolve();
      return;
    default:
      throw new Error("Invalid syntax edit transaction state");
  }
}

function editDocument(host, session, data) {
  for (const id of session.forks ?? []) host.closeSession(id);
  if (session.pendingEdit) throw new Error("Syntax edit transaction is already open");
  if (!Number.isSafeInteger(data.revision) || data.revision < session.revision)
    throw new Error("Invalid syntax revision");
  if (data.beforeRevision !== session.revision) throw new Error("Syntax revision mismatch");
  for (const controller of session.jobs) controller.abort(aborted());
  session.revision = data.revision;
  if (data.changes.some((change) => !change.range || change.range[0][0] <= 1000))
    session.tabStyleReady = false;
  commitChanges(host, session, data.changes);
  return { revision: session.revision, generation: session.generation };
}

function appendDocument(session, data) {
  const { buffer } = session;
  if (session.initialized) throw new Error("Syntax document is already initialized");
  const end = buffer.getLength();
  applyChanges(buffer, [{ startIndex: end, oldEndIndex: end, text: data.text }]);
}

// A diff arrives from the end of the document. For independent rows with
// stable row counts its original offsets remain valid until each splice.
// Prepare storage in ascending order, preserving the descending journal.
function reverseReplacements(source, changes) {
  const edits = new Array(changes.length);
  let nextRow = Infinity;
  for (let i = 0; i < changes.length; i++) {
    const { startIndex, oldEndIndex, text } = changes[i];
    if (
      !Number.isSafeInteger(startIndex) ||
      !Number.isSafeInteger(oldEndIndex) ||
      startIndex < 0 ||
      oldEndIndex <= startIndex ||
      oldEndIndex > source.length ||
      oldEndIndex - startIndex > MAX_EDIT_COMPARISON_STRING_UNITS ||
      typeof text !== "string" ||
      !text.length ||
      text.length > MAX_EDIT_COMPARISON_STRING_UNITS
    )
      return null;
    const start = source.positionAt(startIndex);
    const end = source.positionAt(oldEndIndex);
    if (end.row >= nextRow || end.row - start.row !== textExtent(text).row) return null;
    nextRow = start.row;
    edits[changes.length - 1 - i] = {
      range: new Range(start, end),
      text,
      oldTextSource: source.subtext(startIndex, oldEndIndex),
      newTextSource: new PieceTree(text),
    };
  }
  return edits;
}

function tryApplyBatch(buffer, changes) {
  if (changes.length < MIN_BATCH_CHANGES) return false;
  const source = buffer.getTextSnapshot();
  if (changes[0].startIndex > changes[1].startIndex) {
    const edits = reverseReplacements(source, changes);
    return (
      edits !== null &&
      buffer.tryApplyIndependentEdits(edits, false, "syntax-sync", { reverseDiff: edits })
    );
  }

  let delta = 0,
    previousEnd = -1,
    previousStart = -1;
  const independent = [];
  for (const change of changes) {
    if (!Number.isSafeInteger(change.startIndex) || !Number.isSafeInteger(change.oldEndIndex))
      return false;
    const start = change.startIndex - delta,
      end = change.oldEndIndex - delta;
    if (start < previousEnd || start <= previousStart || end < start || end > source.length)
      return false;
    independent.push({
      range: new Range(source.positionAt(start), source.positionAt(end)),
      text: change.text,
    });
    previousStart = start;
    previousEnd = end;
    delta += change.text.length - (end - start);
  }
  return buffer.tryApplyIndependentEdits(independent, false, "syntax-sync");
}

function applyChanges(buffer, changes) {
  buffer.transact(() => {
    if (tryApplyBatch(buffer, changes)) return;
    for (const change of changes) {
      const text = buffer.getTextSnapshot();
      const start = change.startIndex ?? text.offsetAt(Point.fromObject(change.range[0]));
      const end = change.oldEndIndex ?? text.offsetAt(Point.fromObject(change.range[1]));
      if (
        !Number.isSafeInteger(start) ||
        !Number.isSafeInteger(end) ||
        start < 0 ||
        end < start ||
        end > text.length
      )
        throw new RangeError("Invalid syntax edit offsets");
      const oldStart = text.positionAt(start),
        oldEnd = text.positionAt(end);
      buffer.emitWillChangeEvent();
      buffer.applyChange(
        buffer.buffer.prepareEditFromChange({
          oldStart,
          oldEnd,
          newStart: oldStart,
          oldTextSource: text.subtext(start, end),
          newText: change.text,
        }),
        { origin: "syntax-sync" },
      );
    }
  });
}

module.exports = { receiveEdit, editDocument, appendDocument };
