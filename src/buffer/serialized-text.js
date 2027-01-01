const { PieceTree } = require("../text/model/text-model");
const { isDeepStrictEqual } = require("node:util");

const INLINE_TEXT_LIMIT = 1024 * 1024;
// In-memory capture can share immutable strings without constructing a
// tree or writing snapshot nodes. Keep SQL admission independent so one-off
// medium strings still use the ordinary session record.
const REFERENCE_STRING_LENGTH = 64 * 1024;

function isSegmentedText(value) {
  return value?.type === "LumineText" && value.version === 1;
}

function serializeText(snapshot, deferred = false) {
  return snapshot.serializeSnapshot(deferred);
}

function deserializeText(value) {
  return PieceTree.deserializeSnapshot(value);
}

// Preserve immutable text roots while retaining the JSON value semantics of
// all other package state. Layout capture must not flatten document payloads.
function cloneSessionSnapshot(state) {
  const texts = [];
  const token = `lumine-snapshot-${require("node:crypto").randomUUID()}`;
  const encoded = JSON.stringify(state, (_key, value) => {
    // Use the value already read by JSON, including a package's toJSON
    // result. Reading the property again can consume a different text root.
    if (typeof value === "string") {
      if (value.length < REFERENCE_STRING_LENGTH) return value;
    } else {
      if (!value || typeof value !== "object") return value;
      if (isSegmentedText(value)) value = deserializeText(value);
      if (!(value instanceof PieceTree)) return value;
    }
    texts.push(value);
    return { [token]: texts.length - 1 };
  });
  // A JSON reviver visits every cell in a table and every byte in a
  // serialized buffer. Only walk objects that can need a replacement,
  // using the parsed copy so this never revisits package code.
  const snapshot = JSON.parse(encoded);
  if (!texts.length && !encoded.includes('"type":"Buffer"')) return snapshot;
  return restoreValues(snapshot, token, texts);
}

// Stored records may have been produced by an older serializer. Always
// recognize binary values, including escaped property names and whitespace.
function parseSessionRecord(encoded, record) {
  return restoreValues(JSON.parse(encoded), undefined, undefined, record);
}

function restoreValues(value, token, texts, record) {
  if (!value || typeof value !== "object") return value;
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) {
      const child = value[i];
      if (child && typeof child === "object") value[i] = restoreValues(child, token, texts, record);
    }
  } else {
    if (texts && Object.hasOwn(value, token)) return texts[value[token]];
    if (record && value.type === "LumineTextSnapshot" && value.hash != null)
      record.hasTextSnapshots = true;
    for (const key of Object.keys(value)) {
      const child = value[key];
      if (child && typeof child === "object")
        value[key] = restoreValues(child, token, texts, record);
    }
    if (value.type === "Buffer") return Buffer.from(value.data);
  }
  return value;
}

function portableSessionSnapshot(state) {
  const snapshot = cloneSessionSnapshot(state);
  const visit = (value) => {
    if (value instanceof PieceTree) return value.serializeSnapshot(false);
    if (Array.isArray(value)) return value.map(visit);
    if (value && typeof value === "object" && !Buffer.isBuffer(value))
      for (const key of Object.keys(value)) value[key] = visit(value[key]);
    return value;
  };
  return visit(snapshot);
}

function sessionSnapshotsEqual(left, right, options = {}) {
  if (left === right) return true;
  // Private roots are intentionally invisible to ordinary structural equality.
  // A different root may represent edits made while a previous save yielded.
  if (left instanceof PieceTree || right instanceof PieceTree) {
    return (
      options.compareTextByContent === true &&
      left instanceof PieceTree &&
      right instanceof PieceTree &&
      left.equals(right)
    );
  }
  if (!left || !right || typeof left !== "object" || typeof right !== "object") return false;
  if (Array.isArray(left) !== Array.isArray(right)) return false;
  if (Buffer.isBuffer(left) || Buffer.isBuffer(right)) return isDeepStrictEqual(left, right);
  const keys = Object.keys(left);
  return (
    keys.length === Object.keys(right).length &&
    keys.every(
      (key) => Object.hasOwn(right, key) && sessionSnapshotsEqual(left[key], right[key], options),
    )
  );
}

module.exports = {
  INLINE_TEXT_LIMIT,
  serializeText,
  deserializeText,
  parseSessionRecord,
  isSegmentedText,
  cloneSessionSnapshot,
  portableSessionSnapshot,
  sessionSnapshotsEqual,
};
