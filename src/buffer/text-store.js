const fs = require("node:fs");
const crypto = require("node:crypto");
const { once } = require("node:events");
const { addAbortSignal } = require("node:stream");
const { finished } = require("node:stream/promises");
const { TextDecoder } = require("node:util");
const iconv = require("iconv-lite");
const { diffChars, diffLines, lineDiff } = require("diff");
const PendingDigest = require("./file/pending-digest");
const { PieceTree, DocumentCore, TextPatch: Patch } = require("../text/model/text-model");
const zero = { row: 0, column: 0 };
const traverse = (a, b) => ({ row: a.row + b.row, column: b.row ? b.column : a.column + b.column });
const distance = (a, b) => ({
  row: a.row - b.row,
  column: a.row === b.row ? a.column - b.column : a.column,
});
const asText = (text) => (text instanceof PieceTree ? text : new PieceTree(text));
const extent = (text) => text.positionAt(text.length);
const livePatch = () => new Patch({ discardIdentityChanges: true });
const SOURCE_CHUNK_SIZE = 64 * 1024;
const DIFF_TEXT_LIMIT = 2 * 1024 * 1024;
const MAX_DIFF_LINE = 8192;
const LINE_DIFF_TIMEOUT_MS = 1000;
const REPLACEMENT_CHARACTER = "\uFFFD";

function encodingName(value) {
  const encoding = value || "utf8";
  if (!iconv.encodingExists(encoding)) throw new Error(`Invalid encoding name: ${encoding}`);
  return encoding;
}

function canonicalEncoding(encoding) {
  return encoding.toLowerCase().replace(/[^0-9a-z]|:\d{4}$/g, "");
}

function createUtf8SourceDecoder() {
  const strict = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
  const tail = Buffer.allocUnsafe(3);
  const boundary = Buffer.allocUnsafe(6);
  let pending = 0;
  let replacementDecoder;
  const useReplacementDecoder = () => {
    replacementDecoder = iconv.getDecoder("utf8", { stripBOM: false });
    if (pending) replacementDecoder.write(tail.subarray(0, pending));
    return replacementDecoder;
  };
  return {
    get hasDecodingErrors() {
      return Boolean(replacementDecoder);
    },
    write(bytes) {
      if (replacementDecoder) return replacementDecoder.write(bytes);
      let text;
      try {
        text = strict.decode(bytes, { stream: true });
      } catch (error) {
        if (error.code !== "ERR_ENCODING_INVALID_ENCODED_DATA") throw error;
        return useReplacementDecoder().write(bytes);
      }

      // Remember the incomplete code point held by the strict decoder. If
      // the next read fails, replay the suffix with that read to render
      // replacement text without decoding or copying any earlier content.
      let input = bytes;
      if (pending && bytes.length < 4) {
        tail.copy(boundary, 0, 0, pending);
        bytes.copy(boundary, pending);
        input = boundary.subarray(0, pending + bytes.length);
      }
      let start = input.length - 1;
      while (start >= 0 && (input[start] & 0xc0) === 0x80) start--;
      const lead = input[start];
      const length = lead < 0x80 ? 1 : lead < 0xe0 ? 2 : lead < 0xf0 ? 3 : 4;
      const suffix = input.length - start;
      pending = start >= 0 && suffix < length ? suffix : 0;
      if (pending) input.copy(tail, 0, start);
      return text;
    },
    end() {
      if (replacementDecoder) return replacementDecoder.end() || "";
      try {
        return strict.decode();
      } catch (error) {
        if (error.code !== "ERR_ENCODING_INVALID_ENCODED_DATA") throw error;
        return useReplacementDecoder().end() || "";
      }
    },
  };
}

function createSourceDecoder(encoding) {
  encoding = encodingName(encoding);
  const name = canonicalEncoding(encoding);
  if (name === "utf8" || name === "unicode11utf8") return createUtf8SourceDecoder();

  const decoder = iconv.getDecoder(encoding, { stripBOM: false });
  const utf16 = ["utf16", "utf16le", "utf16be", "ucs2"].includes(name);
  const utf32 = /^(utf32|ucs4)/.test(name);
  const unicodeCodec = utf32 || name.startsWith("utf7") || name === "cesu8";
  const gb18030 =
    name === "gb18030" || name === "chinese"
      ? new TextDecoder("gb18030", { fatal: true, ignoreBOM: true })
      : null;
  let gb18030Valid = true;
  let gb18030HasReplacement = false;
  let bytesRead = 0;
  let utf16Units = 0;
  let hasDecodingErrors = false;
  return {
    get hasDecodingErrors() {
      return hasDecodingErrors;
    },
    write(bytes) {
      // The generic UTF-16 and UTF-32 decoders retain a short prefix to
      // choose endianness. The synchronous reader reuses its input buffer.
      const undecided =
        (name === "utf16" && bytesRead + bytes.length < 16) ||
        ((name === "utf32" || name === "ucs4") && bytesRead + bytes.length < 32);
      const input = undecided ? Buffer.from(bytes) : bytes;
      const text = decoder.write(input);
      bytesRead += bytes.length;
      if (utf16) {
        utf16Units += text.length;
      } else if (!hasDecodingErrors) {
        if (gb18030) {
          // GB18030 can encode U+FFFD. Corroborate replacement detection
          // without comparing against the encoder's preferred byte mapping.
          try {
            if (gb18030Valid) gb18030.decode(bytes, { stream: true });
          } catch {
            gb18030Valid = false;
          }
          gb18030HasReplacement ||= text.includes(REPLACEMENT_CHARACTER);
          hasDecodingErrors = gb18030HasReplacement && !gb18030Valid;
        } else if (!unicodeCodec) {
          // Legacy tables use U+FFFD for unmapped input. Distinct valid byte
          // sequences can decode to the same character (for example CP932).
          hasDecodingErrors = text.includes(REPLACEMENT_CHARACTER);
        }
      }
      return text;
    },
    end() {
      const text = decoder.end() || "";
      if (!hasDecodingErrors) {
        if (utf16) hasDecodingErrors = bytesRead !== (utf16Units + text.length) * 2;
        else if (utf32) hasDecodingErrors = bytesRead % 4 !== 0;
        else if (gb18030 && gb18030Valid) {
          try {
            gb18030.decode();
          } catch {
            hasDecodingErrors = true;
          }
        } else if (!unicodeCodec) {
          hasDecodingErrors = text.includes(REPLACEMENT_CHARACTER);
        }
      }
      return text;
    },
  };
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
function sourceAccumulator(reference, digest) {
  const matches = snapshotMatcher(reference);
  let offset = 0,
    text = null;
  return {
    append(decoded) {
      if (!decoded) return;
      digest?.update(decoded, "utf16le");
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
  for (let offset = 0; offset < bytes.length; offset += SOURCE_CHUNK_SIZE)
    yield decoder.write(bytes.subarray(offset, offset + SOURCE_CHUNK_SIZE));
}

function openSource(source, readAhead = false) {
  if (typeof source === "string") {
    // Reduce trips to the filesystem for known large inputs. The decoder
    // still receives bounded pieces, even if a character straddles two reads.
    if (readAhead) return fs.createReadStream(source, { highWaterMark: 4 * SOURCE_CHUNK_SIZE });
    return fs.createReadStream(source);
  }
  return typeof source === "function" ? source() : source;
}

async function readSource(source, reference, { encoding, signal, readAhead }, digest) {
  const decoder = createSourceDecoder(encoding);
  const accumulator = sourceAccumulator(reference, digest);
  const stream = openSource(source, readAhead);
  if (signal) addAbortSignal(signal, stream);
  for await (const chunk of stream)
    for (const decoded of decodeSourceChunk(decoder, chunk)) accumulator.append(decoded);
  accumulator.append(decoder.end());
  return { text: accumulator.finish(), hasDecodingErrors: decoder.hasDecodingErrors };
}

function readSourceSync(filePath, encoding, reference) {
  const decoder = createSourceDecoder(encoding);
  const chunk = Buffer.allocUnsafe(SOURCE_CHUNK_SIZE);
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
    return { text: accumulator.finish(), hasDecodingErrors: decoder.hasDecodingErrors };
  } finally {
    fs.closeSync(fd);
  }
}

async function sourceMatchesSnapshot(source, encoding, snapshot, onDecodingErrors) {
  const decoder = createSourceDecoder(encoding);
  const ownsStream = typeof source === "string";
  const stream = openSource(source);
  // Close our native stream explicitly even after an early mismatch. The
  // default async iterator requests destruction without awaiting native close.
  const chunks = ownsStream ? stream.iterator({ destroyOnReturn: false }) : stream;
  const matches = snapshotMatcher(snapshot);
  let offset = 0;
  let matchesText = true;
  const accept = (text) => {
    matchesText = matchesText && matches(text, offset);
    offset += text.length;
    return matchesText || (Boolean(onDecodingErrors) && !decoder.hasDecodingErrors);
  };
  try {
    for await (const chunk of chunks)
      for (const decoded of decodeSourceChunk(decoder, chunk)) if (!accept(decoded)) return false;
    return accept(decoder.end()) && matchesText && offset === snapshot.length;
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
    if (decoder.hasDecodingErrors) onDecodingErrors?.();
  }
}

function* encode(snapshot, encoding) {
  // The text already contains the BOM when one was present on input. The
  // generic UTF-16 alias writes little-endian, like iconv's default encoder.
  const options = canonicalEncoding(encoding) === "utf16" ? { addBOM: false } : undefined;
  const encoder = iconv.getEncoder(encoding, options);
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

// diffLines compares whole lines, including their terminators. If every
// changed line is absent from the other side, all common lines already
// occur in the same order and cardinality (including duplicates). Their
// positions are the unique longest alignment. Otherwise use the full diff.
function alignedLinePatch(before, after, offset, oldValue, newValue) {
  const previous = lineDiff.tokenize(oldValue, {});
  const current = lineDiff.tokenize(newValue, {});
  if (previous.length !== current.length) return null;
  const oldLines = new Set(previous);
  const newLines = new Set(current);
  const changes = [];
  const initial = before.positionAt(offset);
  let oldOffset = offset;
  let newOffset = offset;
  for (let i = 0; i < previous.length;) {
    if (previous[i] === current[i]) {
      oldOffset += previous[i].length;
      newOffset += current[i].length;
      i++;
      continue;
    }
    const startRow = i;
    const oldStart = oldOffset;
    const newStart = newOffset;
    do {
      if (newLines.has(previous[i]) || oldLines.has(current[i])) return null;
      oldOffset += previous[i].length;
      newOffset += current[i].length;
      i++;
    } while (i < previous.length && previous[i] !== current[i]);
    // Only the two trimmed edges can be partial lines. Every interior token
    // starts after one LF in each snapshot, even when the lengths differ.
    const start = startRow === 0 ? initial : { row: initial.row + startRow, column: 0 };
    const end = i === previous.length ? null : { row: initial.row + i, column: 0 };
    changes.push({
      oldStart: start,
      oldEnd: end ?? before.positionAt(oldOffset),
      newStart: start,
      newEnd: end ?? after.positionAt(newOffset),
      oldText: oldValue.slice(oldStart - offset, oldOffset - offset),
      newText: newValue.slice(newStart - offset, newOffset - offset),
    });
  }
  return Patch.fromIndependentChanges(changes, { discardIdentityChanges: true });
}

// A document-wide substitution can have a large edit distance even when
// the changed fields stay on their original rows. If removed and inserted
// characters are disjoint, matching all unchanged positions attains the
// character-count upper bound on the common subsequence. Every occurrence
// of a neutral character must then match its counterpart. Require such
// anchors around each run so repeated text cannot move a marker boundary.
function alignedSubstitutions(before, offset, left, right) {
  if (Math.min(left.length, right.length) < 1024) return null;
  const removed = new Set();
  const inserted = new Set();
  const spans = [];
  let i = 0,
    j = 0;
  while (i < left.length || j < right.length) {
    if (left[i] === right[j]) {
      i++;
      j++;
      continue;
    }
    if (spans.length >= 4096) return null;
    // Keep at most one differing field per row. Its length can change, so
    // find the common suffix of this row before continuing at the next LF.
    const oldLF = left.indexOf("\n", i);
    const newLF = right.indexOf("\n", j);
    if (oldLF < 0 !== newLF < 0) return null;
    let end = oldLF < 0 ? left.length : oldLF;
    let nextEnd = newLF < 0 ? right.length : newLF;
    while (end > i && nextEnd > j && left[end - 1] === right[nextEnd - 1]) {
      end--;
      nextEnd--;
    }
    // Reject edits inside a code point, including an insertion that splits
    // a pair or a deletion that brings two unpaired surrogates together.
    if (/[\uD800-\uDBFF]/.test(left[i - 1]) || /[\uDC00-\uDFFF]/.test(left[end])) return null;
    for (let k = i; k < end; k++) {
      const c = left[k];
      if (/[\r\uD800-\uDFFF]/.test(c) || inserted.has(c)) return null;
      removed.add(c);
    }
    for (let k = j; k < nextEnd; k++) {
      const c = right[k];
      if (/[\r\uD800-\uDFFF]/.test(c) || removed.has(c)) return null;
      inserted.add(c);
    }
    spans.push({ start: i, end, next: j, nextEnd });
    if (oldLF < 0) break;
    i = oldLF + 1;
    j = newLF + 1;
  }
  if (spans.length < 64) return null;
  const neutral = (c) => !removed.has(c) && !inserted.has(c);
  for (const { start, end } of spans)
    if (!neutral(left[start - 1]) || !neutral(left[end])) return null;
  const changes = spans.map(({ start, end, next, nextEnd }) => {
    const oldStart = before.positionAt(offset + start);
    // All preceding rows are aligned and this row's prefix agrees.
    const { row, column } = oldStart;
    return {
      oldStart,
      oldEnd: { row, column: column + (end - start) },
      newStart: oldStart,
      newEnd: { row, column: column + (nextEnd - next) },
      oldText: left.slice(start, end),
      newText: right.slice(next, nextEnd),
    };
  });
  return Patch.fromIndependentChanges(changes, { discardIdentityChanges: true });
}

// Visit complete LF-delimited tokens, retaining the CR in CRLF. Each
// snapshot is the trimmed middle, so the first and last tokens may be partial.
function* lineTokens(text) {
  let start = 0;
  for (let row = 1; row < text.lineCount; row++) {
    const end = text.lineStart(row);
    yield text.slice(start, end);
    start = end;
  }
  if (start < text.length) yield text.slice(start);
}

// A long context row can push a small change set beyond the string budget.
// Keep only changed tokens, then verify none occurs on the opposite side.
function alignedSnapshotPatch(before, after, offset, left, right) {
  // Bound both passes independently of the amount of text retained.
  if (
    left.length + right.length > 4 * DIFF_TEXT_LIMIT ||
    left.lineCount < 512 ||
    left.lineCount > 32768 ||
    left.lineCount !== right.lineCount ||
    left.maxLineSpan >= MAX_DIFF_LINE ||
    right.maxLineSpan >= MAX_DIFF_LINE
  )
    return null;
  const deadline = performance.now() + LINE_DIFF_TIMEOUT_MS;
  const oldLines = new Set(),
    newLines = new Set(),
    changes = [];
  const incoming = lineTokens(right);
  let oldOffset = offset,
    newOffset = offset,
    units = 0;
  for (const oldText of lineTokens(left)) {
    const next = incoming.next();
    if (next.done || performance.now() >= deadline) return null;
    const newText = next.value;
    if (oldText !== newText) {
      units += oldText.length + newText.length;
      if (units > DIFF_TEXT_LIMIT || changes.length >= 4096) return null;
      oldLines.add(oldText);
      newLines.add(newText);
      changes.push({
        oldStart: before.positionAt(oldOffset),
        oldEnd: before.positionAt(oldOffset + oldText.length),
        newStart: after.positionAt(newOffset),
        newEnd: after.positionAt(newOffset + newText.length),
        oldText,
        newText,
      });
    }
    oldOffset += oldText.length;
    newOffset += newText.length;
  }
  if (!incoming.next().done) return null;
  for (const line of lineTokens(left))
    if (newLines.has(line) || performance.now() >= deadline) return null;
  for (const line of lineTokens(right))
    if (oldLines.has(line) || performance.now() >= deadline) return null;
  return Patch.fromIndependentChanges(changes, { discardIdentityChanges: true });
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
  if (
    oldMiddle.length &&
    newMiddle.length &&
    oldMiddle.length + newMiddle.length <= DIFF_TEXT_LIMIT
  ) {
    const oldValue = oldMiddle.toString(),
      newValue = newMiddle.toString();
    if (oldMiddle.length + newMiddle.length < 262144) {
      if (oldMiddle.lineCount >= 64 && oldMiddle.lineCount === newMiddle.lineCount) {
        const substitutions = alignedSubstitutions(before, start, oldValue, newValue);
        if (substitutions) return substitutions;
      }
      parts = diffChars(oldValue, newValue, { timeout: 100 });
    } else if (
      oldMiddle.lineCount >= 512 &&
      oldMiddle.lineCount <= 32768 &&
      oldMiddle.lineCount === newMiddle.lineCount
    ) {
      const aligned = alignedLinePatch(before, after, start, oldValue, newValue);
      if (aligned) return aligned;
    }
    parts ??= diffLines(oldValue, newValue, { timeout: LINE_DIFF_TIMEOUT_MS });
  } else if (oldMiddle.length && newMiddle.length) {
    const aligned = alignedSnapshotPatch(before, after, start, oldMiddle, newMiddle);
    if (aligned) return aligned;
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
  #lines = [];
  #lastLine = null;
  #editRow = -1;
  #suffixShift = 0;
  #wordIndex;

  constructor(text = "", { wordIndex = true } = {}) {
    this.#base = asText(text);
    this.#document = new DocumentCore(this.#base, { historyLimit: 0 });
    this.#wordIndex = wordIndex ? new (require("./search/word-index"))() : null;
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
    // A dense edit streams through many more rows than the cache holds.
    // Replace the collided slot directly, keeping the same 256-row bound.
    const slot = row % 256;
    let line = this.#lines[slot];
    if (line?.row === row) {
      if (row > this.#editRow && line.shift !== this.#suffixShift) {
        line.start += this.#suffixShift - line.shift;
        line.shift = this.#suffixShift;
      }
      return line;
    }
    const text = this.#text;
    const start = text.lineStart(row);
    const last = row === text.lineCount - 1;
    const end = last ? text.length : text.lineStart(row + 1);
    const ending = last ? "" : text.charCodeAt(end - 2) === 13 ? "\r\n" : "\n";
    line = { row, start, length: end - start - ending.length, ending, shift: this.#suffixShift };
    this.#lines[slot] = line;
    return line;
  }
  #invalidateLines(change) {
    this.#lastLine = null;
    // Typing on one line leaves all other lengths and endings intact. Move
    // later starts lazily by the physical UTF-16 delta, including on undo.
    // Keep a single pivot, so neither typing nor distant edits scan the cache.
    if (change) {
      const row = change.oldStart.row;
      if (
        row === change.oldEnd.row &&
        row === change.newEnd.row &&
        (this.#editRow === -1 || this.#editRow === row)
      ) {
        this.#editRow = row;
        this.#suffixShift += change.newEndIndex - change.oldEndIndex;
        const slot = row % 256;
        if (this.#lines[slot]?.row === row) this.#lines[slot] = undefined;
        return;
      }
    }
    this.#lines.length = 0;
    this.#editRow = -1;
    this.#suffixShift = 0;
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
    // Display mapping probes every token endpoint. For an already clipped
    // point, read one UTF-16 code unit without constructing a slice.
    const line = this.#line(position.row);
    const column = position.column;
    const index =
      line && Number.isInteger(column) && column >= 0 && column <= line.length
        ? line.start + column
        : this.characterIndexForPosition(position);
    const code = this.#text.charCodeAt(index);
    return Number.isNaN(code) ? "" : String.fromCharCode(code);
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
      index ? Object.assign(new (require("./search/word-index"))(), index) : null;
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
  prepareEdits(edits, column = null, preparedDiff = null, reverseChanges = preparedDiff?.changes) {
    const revision = this.#revision;
    let snapshot, deltas, draft, historyPatch;
    if (reverseChanges) {
      // A mirror already has the validated old and new sources, but needs
      // its own document root. Computed diffs also provide the target.
      snapshot = preparedDiff?.target ?? this.#text.replaceAll(edits);
      historyPatch = preparedDiff?.patch.copy({ discardIdentityChanges: false });
      deltas = reverseChanges.toReversed().map((change) => ({
        oldRange: { start: change.oldStart, end: change.oldEnd },
        newRange: { start: change.newStart, end: change.newEnd },
        removed: change.oldTextSource,
        inserted: change.newTextSource,
      }));
    } else if (column) {
      // Offsets and row coordinates have already been paired by TextBuffer.
      // Keep just the reverse journal needed for dirty tracking and the word
      // index. Like preparePublication, install the completed root at commit.
      const inserted = asText(column[0].newText);
      const removed = asText("");
      historyPatch = Patch.fromColumnInsertions(column, inserted, removed);
      const replacements = [];
      deltas = new Array(edits.length);
      for (let i = 0; i < edits.length; i++) {
        const { start, end } = edits[i];
        const { newStart, newEnd } = column[i];
        replacements.push({ start, end, text: inserted });
        deltas[edits.length - 1 - i] = {
          oldRange: { start: newStart, end: newStart },
          newRange: { start: newStart, end: newEnd },
          removed,
          inserted,
        };
      }
      snapshot = this.#text.replaceAll(replacements);
    } else {
      draft = this.#document.begin();
      try {
        draft.replaceAll(edits);
      } catch (error) {
        draft.abort();
        throw error;
      }
      snapshot = draft.text;
      deltas = draft.changeSet.changes;
    }
    let active = true;
    return {
      snapshot,
      historyPatch,
      commit: () => {
        if (!active) throw new Error("Prepared edit is closed");
        active = false;
        if (revision !== this.#revision)
          throw Object.assign(new Error("Prepared edits no longer match the buffer revision"), {
            code: "ERR_STALE_EDIT",
          });
        let oldEnd = zero,
          newEnd = zero;
        let changes;
        if (!this.#changes.getChangeCount()) {
          // Column insertions and computed diffs have no identities. Reuse
          // the persistent root with the saved-state identity policy.
          changes = historyPatch
            ? historyPatch.copy({ discardIdentityChanges: true })
            : Patch.fromIndependentChanges(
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
              );
        }
        // With an empty saved revision all changes are a single insertion.
        // Reuse the published root rather than splicing that insertion once
        // per cursor to reconstruct the exact same text.
        if (!changes && this.#base.length === 0) {
          changes = livePatch();
          changes.splice(zero, zero, extent(snapshot), this.#base, snapshot);
        }
        if (!changes && deltas.length >= 64) changes = this.#changes.composeRowEdits(deltas);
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
        if (draft) draft.commit();
        else this.#document = new DocumentCore(snapshot, { historyLimit: 0 });
        this.#wordIndex?.invalidateBatch(deltas);
        this.#changes = changes;
        this.#invalidateLines();
        this.#revision++;
      },
      dispose: () => {
        active = false;
        draft?.abort();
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
        this.#invalidateLines(change);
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
    const base = asText(text);
    if (base !== this.#base) this.#replaceDigest(null);
    this.#base = base;
    this.#comparisonBase = undefined;
    this.#document = new DocumentCore(this.#base, { historyLimit: 0 });
    this.#invalidateLines();
    this.#changes = livePatch();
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
  #replaceDigest(digest) {
    if (this.#digest instanceof PendingDigest) this.#digest.stop();
    this.#digest = digest;
    if (digest instanceof PendingDigest) digest.start();
  }
  // Capture the exact saved version even if a save or reload replaces the
  // store's base before the owner first needs the hexadecimal string.
  captureBaseDigest() {
    return this.#digest ?? this.baseTextDigest();
  }
  baseTextDigest() {
    if (this.#digest instanceof PendingDigest) return this.#digest.finish();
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
    // Large initial native reads can make the text available before the
    // digest is needed. Never schedule work for a rejected or superseded read.
    const defer = options.readAhead && typeof source === "string" && !this.#base.length;
    const digest = !options.digestOnLoad
      ? null
      : defer
        ? new PendingDigest()
        : crypto.createHash("sha256");
    const { text, hasDecodingErrors } = await readSource(source, this.#base, options, digest);
    if (!options.force && (this.isModified() || !this.#text.equals(before))) return null;
    const patch = options.patch === false ? null : diff(this.#text, text);
    // The final callback is the publication gate. An exception there must
    // leave both the live document and its saved baseline untouched.
    if (progress?.(100, patch) === false) return null;
    if (!options.force && !this.#text.equals(before)) return null;
    this.reset(text);
    if (digest)
      this.#replaceDigest(digest instanceof PendingDigest ? digest : digest.digest("hex"));
    options.didLoad?.(hasDecodingErrors);
    return patch;
  }
  loadSync(filePath, encoding = "utf8", progress, didLoad) {
    if (this.isModified()) return undefined;
    const { text, hasDecodingErrors } = readSourceSync(filePath, encoding, this.#base);
    const patch = diff(this.#text, text);
    if (progress?.(100, patch) === false) return null;
    this.reset(text);
    didLoad?.(hasDecodingErrors);
    return patch;
  }
  async baseTextMatchesFile(source, encoding, onDecodingErrors) {
    const base = this.#base;
    return sourceMatchesSnapshot(source, encoding, base, onDecodingErrors);
  }
  async save(destination, encoding = "utf8", { deferCommit = false } = {}) {
    encoding = encodingName(encoding);
    const snapshot = this.#text,
      sequence = ++this.#saveSequence;
    const resetGeneration = this.#resetGeneration;
    const ownsStream = typeof destination === "string";
    const stream = ownsStream ? fs.createWriteStream(destination) : destination;
    // Register completion before writing, including synchronously failing streams.
    const completion = ownsStream ? finished(stream, { cleanup: true }) : once(stream, "finish");
    completion.catch(() => {});
    try {
      for (const chunk of encode(snapshot, encoding)) {
        if (!stream.write(chunk)) await once(stream, "drain");
      }
      stream.end();
      await completion;
    } catch (error) {
      stream.destroy();
      throw error;
    }

    const commit = () => {
      if (sequence > this.#lastSaved && resetGeneration === this.#resetGeneration) {
        this.#lastSaved = sequence;
        this.#base = snapshot;
        this.#comparisonBase = undefined;
        this.#replaceDigest(null);
        this.#changes = diff(snapshot, this.#text);
      }
    };
    if (deferCommit) return commit;
    commit();
  }

  createSearch(regex, range, options = {}) {
    const { DocumentSearch } = require("./search/document-search");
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
    const { findWords } = require("./search/text-store-search");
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
    const { findWords } = require("./search/text-store-search");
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
