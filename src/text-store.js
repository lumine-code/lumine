const fs = require("node:fs");
const crypto = require("node:crypto");
const { once } = require("node:events");
const iconv = require("iconv-lite");
const { diffChars, diffLines } = require("diff");
const { PieceTree, DocumentCore, TextPatch: Patch } = require("./text-model");
const zero = { row: 0, column: 0 };
const traverse = (a, b) => ({ row: a.row + b.row, column: b.row ? b.column : a.column + b.column });
const distance = (a, b) => ({
  row: a.row - b.row,
  column: a.row === b.row ? a.column - b.column : a.column,
});
const asText = (text) => (text instanceof PieceTree ? text : new PieceTree(text));
const extent = (text) => text.positionAt(text.length);
const livePatch = () => new Patch({ discardIdentityChanges: true });

function encodingName(value) {
  const encoding = value || "utf8";
  if (!iconv.encodingExists(encoding)) throw new Error(`Invalid encoding name: ${encoding}`);
  return encoding;
}

function snapshotMatcher(snapshot) {
  const read = snapshot.reader(32768);
  return (text, offset) => {
    if (offset + text.length > snapshot.length) return false;
    let index = 0;
    while (index < text.length) {
      const expected = read(offset + index);
      if (!expected) return false;
      const count = Math.min(expected.length, text.length - index);
      if (expected.slice(0, count) !== text.slice(index, index + count)) return false;
      index += count;
    }
    return true;
  };
}

// Decode once, retaining the saved immutable backing buffers wherever the new
// stream matches them. An unchanged reload must not allocate a third complete
// document while the old base, current edit and undo history remain alive.
function sourceAccumulator(reference) {
  const matches = snapshotMatcher(reference);
  let offset = 0,
    text = null;
  return {
    append(decoded) {
      if (!decoded) return;
      const end = offset + decoded.length;
      const same = matches(decoded, offset);
      if (!same && text === null) text = reference.subtext(0, offset);
      if (text !== null)
        text = text.replace(
          text.length,
          text.length,
          same ? reference.subtext(offset, end) : decoded,
        );
      offset = end;
    },
    finish() {
      return text ?? (offset === reference.length ? reference : reference.subtext(0, offset));
    },
  };
}

function* decodeSourceChunk(decoder, chunk) {
  const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
  // Custom streams need not honor fs.createReadStream's default chunk size.
  // Bound each decoded string before allocating it, preserving decoder state
  // across byte boundaries inside multibyte characters.
  for (let offset = 0; offset < bytes.length; offset += 65536)
    yield decoder.write(bytes.subarray(offset, offset + 65536));
}

async function readSource(source, encoding, reference) {
  const decoder = iconv.getDecoder(encodingName(encoding), { stripBOM: false });
  const accumulator = sourceAccumulator(reference);
  const stream = typeof source === "string" ? fs.createReadStream(source) : source;
  for await (const chunk of stream)
    for (const decoded of decodeSourceChunk(decoder, chunk)) accumulator.append(decoded);
  accumulator.append(decoder.end());
  return accumulator.finish();
}

function readSourceSync(filePath, encoding, reference) {
  const decoder = iconv.getDecoder(encodingName(encoding), { stripBOM: false });
  const chunk = Buffer.allocUnsafe(64 * 1024);
  const fd = fs.openSync(filePath, "r");
  const accumulator = sourceAccumulator(reference);
  try {
    for (;;) {
      const count = fs.readSync(fd, chunk, 0, chunk.length, null);
      if (!count) break;
      const decoded = decoder.write(chunk.subarray(0, count));
      accumulator.append(decoded);
    }
    accumulator.append(decoder.end());
    return accumulator.finish();
  } finally {
    fs.closeSync(fd);
  }
}

async function sourceMatchesSnapshot(source, encoding, snapshot) {
  const decoder = iconv.getDecoder(encodingName(encoding), { stripBOM: false });
  const ownsStream = typeof source === "string";
  const stream = ownsStream ? fs.createReadStream(source) : source;
  // Close our native stream explicitly even after an early mismatch. The
  // default async iterator requests destruction without awaiting native close.
  const chunks = ownsStream ? stream.iterator({ destroyOnReturn: false }) : stream;
  const matches = snapshotMatcher(snapshot);
  let offset = 0;
  const accept = (text) => {
    if (!matches(text, offset)) return false;
    offset += text.length;
    return true;
  };
  try {
    for await (const chunk of chunks)
      for (const decoded of decodeSourceChunk(decoder, chunk)) if (!accept(decoded)) return false;
    return accept(decoder.end() || "") && offset === snapshot.length;
  } finally {
    if (ownsStream && !stream.closed) {
      await new Promise((resolve, reject) => {
        let failure = stream.errored;
        const onError = (error) => {
          failure ??= error;
        };
        stream.on("error", onError);
        stream.once("close", () => {
          stream.removeListener("error", onError);
          if (failure) reject(failure);
          else resolve();
        });
        stream.destroy();
      });
    }
  }
}

function* encode(snapshot, encoding) {
  const encoder = iconv.getEncoder(encodingName(encoding));
  let carry = "";
  for (const part of snapshot.chunks()) {
    let text = carry + part;
    carry = "";
    const last = text.charCodeAt(text.length - 1);
    if (last >= 0xd800 && last <= 0xdbff) {
      carry = text.slice(-1);
      text = text.slice(0, -1);
    }
    if (text) yield encoder.write(text);
  }
  if (carry) yield encoder.write(carry);
  const tail = encoder.end();
  if (tail?.length) yield tail;
}

function diff(before, after) {
  const patch = livePatch();
  if (before === after) return patch;
  const length = Math.min(before.length, after.length);
  const start = before.commonPrefixLength(after);
  const end = before.commonSuffixLength(after, length - start);
  if (start === before.length && start === after.length) return patch;
  const oldMiddle = before.subtext(start, before.length - end),
    newMiddle = after.subtext(start, after.length - end);
  let parts = null;
  // Check before constructing either string. A timeout inside diff cannot
  // protect allocations already performed by its caller.
  if (oldMiddle.length && newMiddle.length && oldMiddle.length + newMiddle.length <= 2097152) {
    const oldValue = oldMiddle.toString(),
      newValue = newMiddle.toString();
    if (oldMiddle.length + newMiddle.length < 262144)
      parts = diffChars(oldValue, newValue, { timeout: 100 });
    parts ??= diffLines(oldValue, newValue, { timeout: 1000 });
  }
  if (!parts) {
    // Keep timeout degradation explicit: common prefix/suffix trimming means
    // this coarse replacement need not span the full document.
    if (oldMiddle.length && newMiddle.length) patch.isCoarse = true;
    patch.splice(
      before.positionAt(start),
      extent(oldMiddle),
      extent(newMiddle),
      oldMiddle,
      newMiddle,
    );
    return patch;
  }
  let oldOffset = start,
    newOffset = start;
  for (let index = 0; index < parts.length;) {
    if (!parts[index].added && !parts[index].removed) {
      oldOffset += parts[index].value.length;
      newOffset += parts[index].value.length;
      index++;
      continue;
    }
    const oldStart = oldOffset,
      newStart = newOffset;
    while (index < parts.length && (parts[index].added || parts[index].removed)) {
      if (parts[index].added) newOffset += parts[index].value.length;
      else oldOffset += parts[index].value.length;
      index++;
    }
    const removed = before.subtext(oldStart, oldOffset),
      inserted = after.subtext(newStart, newOffset);
    patch.splice(after.positionAt(newStart), extent(removed), extent(inserted), removed, inserted);
  }
  return patch;
}

// Authoritative JavaScript text storage. The editor facade owns notification
// ordering and marker/selection policy; this layer owns immutable text roots,
// prepared edits, saved-base identity, search, and snapshot-based file I/O.
class TextStore {
  #document;
  #base;
  #comparisonBase;
  #changes = livePatch();
  #revision = 0;
  #digest = null;
  #saveSequence = 0;
  #lastSaved = 0;
  #resetGeneration = 0;
  #lines = new Map();
  #lastLine = null;
  #wordIndex;

  constructor(text = "", { wordIndex = true } = {}) {
    this.#base = asText(text);
    this.#document = new DocumentCore(this.#base, { historyLimit: 0 });
    this.#wordIndex = wordIndex ? new (require("./word-index"))() : null;
  }
  get #text() {
    return this.#document.getTextSnapshot();
  }
  getTextSnapshot() {
    return this.#text;
  }
  getText() {
    return this.#text.toString();
  }
  getLength() {
    return this.#text.length;
  }
  getLineCount() {
    return this.#text.lineCount;
  }
  getLineEndings() {
    return this.#text.getLineEndings();
  }
  getExtent() {
    return extent(this.#text);
  }

  #line(row) {
    if (!Number.isInteger(row) || row < 0 || row >= this.getLineCount()) return undefined;
    let line = this.#lines.get(row);
    if (line) return line;
    const text = this.#text;
    const start = text.lineStart(row);
    const last = row === text.lineCount - 1;
    const end = last ? text.length : text.lineStart(row + 1);
    const ending = last ? "" : text.charCodeAt(end - 2) === 13 ? "\r\n" : "\n";
    line = { start, length: end - start - ending.length, ending };
    if (this.#lines.size === 256) this.#lines.delete(this.#lines.keys().next().value);
    this.#lines.set(row, line);
    return line;
  }
  #invalidateLines() {
    this.#lines.clear();
    this.#lastLine = null;
  }
  lineEndingForRow(row) {
    return this.#line(row)?.ending;
  }
  lineLengthForRow(row) {
    return this.#line(row)?.length;
  }
  lineForRow(row) {
    if (this.#lastLine?.row === row) return this.#lastLine.text;
    const line = this.#line(row);
    if (!line) return undefined;
    const text = this.#text.slice(line.start, line.start + line.length);
    // Rendering and cursor operations repeatedly request the same long line.
    // Keep one materialized line and bounded geometry, never a document cache.
    this.#lastLine = { row, text };
    return text;
  }
  getLines() {
    return Array.from(this.#text.lines());
  }

  clipPosition(position) {
    let row = Math.max(0, Math.min(this.getLineCount() - 1, Math.trunc(position.row) || 0));
    const column =
      position.row >= this.getLineCount()
        ? this.lineLengthForRow(row)
        : Math.max(0, Math.min(this.lineLengthForRow(row), Math.trunc(position.column) || 0));
    return { row, column };
  }
  characterIndexForPosition(position) {
    const clipped = this.clipPosition(position);
    return this.#line(clipped.row).start + clipped.column;
  }
  positionForCharacterIndex(index) {
    index = Math.max(0, Math.min(this.#text.length, Math.trunc(index) || 0));
    return this.clipPosition(this.#text.positionAt(index));
  }
  getCharacterAtPosition(position) {
    const index = this.characterIndexForPosition(position);
    return this.#text.slice(index, index + 1);
  }
  getTextInRange(range) {
    return this.#text.slice(
      this.characterIndexForPosition(range.start),
      this.characterIndexForPosition(range.end),
    );
  }
  hasAstral() {
    return this.#text.hasAstral;
  }

  prepareEdit(range, value) {
    return this.#prepare(
      this.characterIndexForPosition(range.start),
      this.characterIndexForPosition(range.end),
      asText(value),
    );
  }

  // Precompile a chronological edit journal without touching live storage.
  // Publication only installs these ready states, so a storage preparation
  // failure cannot leave some live marker layers in an intermediate document.
  async preparePublication(edits, { check = () => {} } = {}) {
    const revision = this.#revision;
    const scratch = new TextStore(this.#text, { wordIndex: false });
    scratch.#base = this.#base;
    scratch.#changes = this.#changes.copy();
    const copyWordIndex = (index) =>
      index ? Object.assign(new (require("./word-index"))(), index) : null;
    scratch.#wordIndex = copyWordIndex(this.#wordIndex);
    const prepared = [],
      states = [];
    let next = 0,
      closed = false,
      savedBase = this.#base,
      deadline = performance.now() + 4;
    const validate = () => {
      if (closed) throw new Error("Prepared publication is closed");
      if (this.#revision !== revision + next)
        throw Object.assign(new Error("Prepared publication no longer matches the buffer"), {
          code: "ERR_STALE_EDIT",
        });
      // A save can complete while the cooperative preparation yields without
      // changing the text revision. Rebase the ready saved-state patches before
      // the first publication; text roots and marker geometry remain reusable.
      if (next === 0 && this.#base !== savedBase) {
        const changes = this.#changes.copy();
        for (let index = 0; index < prepared.length; index++) {
          const change = prepared[index].getChange();
          changes.splice(
            change.oldStart,
            distance(change.oldEnd, change.oldStart),
            distance(change.newEnd, change.newStart),
            change.oldTextSource,
            change.newTextSource,
          );
          states[index].changes = changes.copy();
        }
        savedBase = this.#base;
      }
    };
    try {
      for (const change of edits) {
        check();
        if (performance.now() >= deadline) {
          await new Promise((resolve) => setImmediate(resolve));
          check();
          deadline = performance.now() + 4;
        }
        const edit = scratch.prepareEditFromChange({
          newStart: change.oldRange.start,
          oldStart: change.oldRange.start,
          oldEnd: change.oldRange.end,
          oldTextSource: change.oldTextSource,
          newTextSource: change.newTextSource,
          get oldText() {
            return change.oldText;
          },
          get newText() {
            return change.newText;
          },
        });
        const physicalChange = edit.getChange();
        try {
          edit.commit();
        } finally {
          edit.dispose();
        }
        let state = {
          document: scratch.#document,
          changes: scratch.#changes.copy(),
          wordIndex: copyWordIndex(scratch.#wordIndex),
        };
        states.push(state);
        const snapshot = scratch.#text;
        // Each retained DocumentCore is a completed immutable root. The next
        // scratch edit owns a different mutable document facade.
        scratch.#document = new DocumentCore(snapshot, { historyLimit: 0 });
        const index = prepared.length;
        prepared.push({
          snapshot,
          getChange: () => physicalChange,
          commit: () => {
            validate();
            if (!state || next !== index) throw new Error("Prepared edits must publish in order");
            // All allocation, text validation and saved-base patch work has
            // completed. Invalidate any old in-flight word query, then install
            // the already prepared text and bounded caches by reference.
            if (this.#wordIndex) this.#wordIndex.generation++;
            this.#document = state.document;
            this.#changes = state.changes;
            this.#wordIndex = state.wordIndex;
            this.#invalidateLines();
            this.#revision++;
            next++;
          },
          dispose: () => {
            state = null;
          },
        });
      }
      check();
      validate();
      return {
        edits: prepared,
        snapshot: scratch.#text,
        validate,
        dispose() {
          closed = true;
          for (const edit of prepared) edit.dispose();
          prepared.length = 0;
          states.length = 0;
        },
      };
    } catch (error) {
      for (const edit of prepared) edit.dispose();
      throw error;
    }
  }

  // Offsets address one source snapshot. The facade validates the independent-edit
  // contract; storage shares untouched pieces and publishes only one root.
  prepareEdits(edits) {
    const revision = this.#revision;
    const draft = this.#document.begin();
    try {
      draft.replaceAll(edits);
    } catch (error) {
      draft.abort();
      throw error;
    }
    const snapshot = draft.text;
    const deltas = draft.changeSet.changes;
    let active = true;
    return {
      snapshot,
      commit: () => {
        if (!active) throw new Error("Prepared edit is closed");
        active = false;
        if (revision !== this.#revision)
          throw Object.assign(new Error("Prepared edits no longer match the buffer revision"), {
            code: "ERR_STALE_EDIT",
          });
        let oldEnd = zero,
          newEnd = zero;
        let changes =
          this.#changes.getChangeCount() === 0
            ? Patch.fromIndependentChanges(
                deltas
                  .slice()
                  .reverse()
                  .map((delta) => {
                    const newStart = traverse(newEnd, distance(delta.oldRange.start, oldEnd));
                    oldEnd = delta.oldRange.end;
                    newEnd = traverse(newStart, extent(delta.inserted));
                    return {
                      oldStart: delta.oldRange.start,
                      oldEnd: delta.oldRange.end,
                      newStart,
                      newEnd,
                      oldTextSource: delta.removed,
                      newTextSource: delta.inserted,
                    };
                  }),
                { discardIdentityChanges: true },
              )
            : null;
        if (!changes) {
          changes = this.#changes.copy();
          for (const delta of deltas) {
            changes.splice(
              delta.oldRange.start,
              extent(delta.removed),
              extent(delta.inserted),
              delta.removed,
              delta.inserted,
            );
          }
        }
        draft.commit();
        this.#wordIndex?.invalidateBatch(deltas);
        this.#changes = changes;
        this.#invalidateLines();
        this.#revision++;
      },
      dispose: () => {
        active = false;
        draft.abort();
      },
    };
  }
  prepareEditFromChange(change) {
    const startPosition = change.newStart;
    const endPosition = traverse(startPosition, distance(change.oldEnd, change.oldStart));
    const start = this.#text.offsetAt(startPosition),
      end = this.#text.offsetAt(endPosition);
    const old = change.oldTextSource ?? asText(change.oldText);
    if (!this.#text.subtext(start, end).equals(old))
      throw new Error("Patch change does not match the current buffer");
    return this.#prepare(start, end, change.newTextSource ?? asText(change.newText));
  }

  #prepare(start, end, inserted) {
    const before = this.#text,
      revision = this.#revision;
    // Expand boundaries that split or create CRLF. Parser deltas and history
    // describe the same exact code units; cursor positions remain clipped.
    if (before.charCodeAt(start - 1) === 13 && before.charCodeAt(start) === 10) {
      start--;
      inserted = new PieceTree("\r").replace(1, 1, inserted);
    }
    if (before.charCodeAt(end - 1) === 13 && before.charCodeAt(end) === 10) {
      end++;
      inserted = inserted.replace(inserted.length, inserted.length, "\n");
    }
    if (
      before.charCodeAt(start - 1) === 13 &&
      (inserted.charCodeAt(0) === 10 || (!inserted.length && before.charCodeAt(end) === 10))
    ) {
      start--;
      inserted = new PieceTree("\r").replace(1, 1, inserted);
    }
    if (before.charCodeAt(end) === 10 && inserted.charCodeAt(inserted.length - 1) === 13) {
      end++;
      inserted = inserted.replace(inserted.length, inserted.length, "\n");
    }
    const removed = before.subtext(start, end);
    const draft = this.#document.begin().replace(start, end, inserted);
    const after = draft.text;
    let oldText,
      newText,
      active = true;
    const oldStart = Object.freeze(before.positionAt(start)),
      oldEnd = Object.freeze(before.positionAt(end)),
      newEnd = Object.freeze(after.positionAt(start + inserted.length));
    const change = Object.freeze({
      oldStart,
      oldEnd,
      newStart: oldStart,
      newEnd,
      startIndex: start,
      oldEndIndex: end,
      newEndIndex: start + inserted.length,
      oldTextSource: removed,
      newTextSource: inserted,
      get oldText() {
        return (oldText ??= removed.toString());
      },
      get newText() {
        return (newText ??= inserted.toString());
      },
    });
    const check = () => {
      if (!active) throw new Error("Prepared edit is closed");
    };
    return {
      snapshot: after,
      getChange: () => {
        check();
        return change;
      },
      createPatch: () => {
        check();
        const patch = new Patch();
        patch.splice(oldStart, extent(removed), extent(inserted), removed, inserted);
        return patch;
      },
      commit: () => {
        check();
        active = false;
        if (revision !== this.#revision)
          throw Object.assign(new Error("Prepared edit no longer matches the buffer revision"), {
            code: "ERR_STALE_EDIT",
          });
        this.#changes.splice(oldStart, extent(removed), extent(inserted), removed, inserted);
        draft.commit();
        this.#wordIndex?.invalidate(oldStart.row, oldEnd.row, newEnd.row);
        this.#invalidateLines();
        this.#revision++;
      },
      dispose: () => {
        active = false;
        draft.abort();
      },
    };
  }

  setTextInRange(range, text) {
    const edit = this.prepareEdit(range, text);
    try {
      edit.commit();
    } finally {
      edit.dispose();
    }
  }
  setText(text) {
    this.setTextInRange({ start: zero, end: this.getExtent() }, text);
  }
  reset(text) {
    this.#wordIndex?.clear();
    const base = asText(text),
      digest = base === this.#base ? this.#digest : null;
    this.#base = base;
    this.#comparisonBase = undefined;
    this.#document = new DocumentCore(this.#base, { historyLimit: 0 });
    this.#invalidateLines();
    this.#changes = livePatch();
    this.#digest = digest;
    this.#revision++;
    this.#resetGeneration++;
  }
  isModified() {
    if (this.#changes.getChangeCount() === 0) return false;
    const text = this.#text;
    if (!text.equals(this.#comparisonBase ?? this.#base)) return true;
    // Future edits can share aligned subtrees with this verified equal snapshot.
    this.#comparisonBase = text;
    return false;
  }
  diff(text) {
    return diff(this.#text, asText(text));
  }
  baseTextDigest() {
    if (!this.#digest) {
      const hash = crypto.createHash("sha256");
      for (const chunk of this.#base.chunks()) hash.update(Buffer.from(chunk, "utf16le"));
      this.#digest = hash.digest("hex");
    }
    return this.#digest;
  }
  serializeChanges(options = {}) {
    return options.textSnapshots || this.#changes.getTextSize() > 1048576
      ? this.#changes.serializeSnapshot(options.textSnapshots === true)
      : this.#changes.serialize();
  }
  deserializeChanges(bytes) {
    const patch = Patch.deserialize(bytes);
    for (const change of patch.getChanges()) {
      const edit = this.prepareEditFromChange(change);
      edit.commit();
    }
  }

  async load(source, options = {}, progress) {
    if (typeof options === "function") {
      progress = options;
      options = {};
    }
    if (!options.force && this.isModified()) return null;
    const before = this.#text;
    const text = await readSource(source, options.encoding, this.#base);
    if (!options.force && (this.isModified() || !this.#text.equals(before))) return null;
    const patch = options.patch === false ? null : diff(this.#text, text);
    let error;
    try {
      if (progress?.(100, patch) === false) return null;
    } catch (caught) {
      error = caught;
    }
    if (!options.force && !this.#text.equals(before)) return null;
    this.reset(text);
    if (error) throw error;
    return patch;
  }
  loadSync(filePath, encoding = "utf8", progress) {
    if (this.isModified()) return undefined;
    const text = readSourceSync(filePath, encoding, this.#base);
    const patch = diff(this.#text, text);
    let error;
    try {
      if (progress?.(100, patch) === false) return null;
    } catch (caught) {
      error = caught;
    }
    this.reset(text);
    if (error) throw error;
    return patch;
  }
  async baseTextMatchesFile(source, encoding) {
    const base = this.#base;
    return sourceMatchesSnapshot(source, encoding, base);
  }
  async save(destination, encoding = "utf8") {
    encoding = encodingName(encoding);
    const snapshot = this.#text,
      sequence = ++this.#saveSequence;
    const resetGeneration = this.#resetGeneration;
    const stream =
      typeof destination === "string" ? fs.createWriteStream(destination) : destination;
    // Register completion before writing, including synchronously failing streams.
    const completion = once(stream, "finish");
    completion.catch(() => {});
    try {
      for (const chunk of encode(snapshot, encoding)) {
        if (!stream.write(chunk)) await once(stream, "drain");
      }
      stream.end();
      await completion;
      if (sequence > this.#lastSaved && resetGeneration === this.#resetGeneration) {
        this.#lastSaved = sequence;
        this.#base = snapshot;
        this.#comparisonBase = undefined;
        this.#digest = null;
        this.#changes = diff(snapshot, this.#text);
      }
    } catch (error) {
      stream.destroy();
      throw error;
    }
  }

  createSearch(regex, range, options = {}) {
    const { DocumentSearch } = require("./document-search");
    const snapshot = this.#text;
    return new DocumentSearch(
      snapshot,
      regex,
      range && {
        start: this.characterIndexForPosition(range.start),
        end: this.characterIndexForPosition(range.end),
      },
      options,
    );
  }

  *#matches(regex, range) {
    const search = this.createSearch(regex, range);
    for (const match of search.scan()) if (match) yield search.range(match);
  }
  findSync(regex) {
    return this.#matches(regex, null).next().value ?? null;
  }
  findAllSync(regex) {
    return Array.from(this.#matches(regex, null));
  }
  findInRangeSync(regex, range) {
    return this.#matches(regex, range).next().value ?? null;
  }
  findAllInRangeSync(regex, range) {
    return Array.from(this.#matches(regex, range));
  }
  async find(regex, options) {
    return this.#asyncFind(regex, null, false, options);
  }
  async findAll(regex, options) {
    return this.#asyncFind(regex, null, true, options);
  }
  async findInRange(regex, range, options) {
    return this.#asyncFind(regex, range, false, options);
  }
  async findAllInRange(regex, range, options) {
    return this.#asyncFind(regex, range, true, options);
  }

  async #asyncFind(regex, range, all, options) {
    const search = this.createSearch(regex, range, options);
    const result = [];
    for await (const match of search.matches()) {
      if (!all) return search.range(match);
      result.push(search.range(match));
    }
    return all ? result : null;
  }

  async findWordsWithSubsequence(query, extra, maxCount) {
    return this.findWordsWithSubsequenceInRange(query, extra, maxCount, {
      start: zero,
      end: this.getExtent(),
    });
  }
  async findWordsWithSubsequenceInRange(query, extra, maxCount, range) {
    const { findWords } = require("./text-store-search");
    return findWords(
      this.#text.subtext(
        this.characterIndexForPosition(range.start),
        this.characterIndexForPosition(range.end),
      ),
      query,
      extra,
      maxCount,
    );
  }

  async findWordCandidates(
    query,
    { range, position, extraWordCharacters = "", maxCount = 20, signal } = {},
  ) {
    if (/[\r\n]/.test(extraWordCharacters))
      throw new RangeError("Completion word characters cannot include line endings");
    const { findWords } = require("./text-store-search");
    const start = range ? this.characterIndexForPosition(range.start) : 0;
    const end = range ? this.characterIndexForPosition(range.end) : this.#text.length;
    const origin = this.#text.positionAt(start);
    const finish = this.#text.positionAt(end);
    const capturedPosition = position ? { row: position.row, column: position.column } : undefined;
    if (
      this.#wordIndex &&
      origin.column === 0 &&
      (finish.column === 0 || end === this.#text.length) &&
      end > start &&
      end - start <= 2 * 1024 * 1024
    )
      return this.#wordIndex.find(
        this.#text,
        origin.row,
        end === this.#text.length ? this.#text.lineCount : finish.row,
        query,
        extraWordCharacters,
        maxCount,
        { position: capturedPosition, signal },
      );
    return findWords(this.#text.subtext(start, end), query, extraWordCharacters, maxCount, {
      compact: true,
      position: capturedPosition,
      origin,
      signal,
    });
  }
}

module.exports = TextStore;
