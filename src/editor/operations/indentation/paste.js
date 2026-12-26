"use strict";

const TextBuffer = require("../../../buffer/text-buffer");
const { PieceTree } = require("../../../text/model/text-model");
const { inspectRows, indentSource } = require("../../../text/indentation");
const pause = () => new Promise((resolve) => setImmediate(resolve));

async function sourceFor(text, check) {
  if (typeof text !== "string") throw new TypeError("Clipboard text must be a string");
  let source = new PieceTree(),
    nonblank = false,
    deadline = performance.now() + 4;
  for (let offset = 0; offset < text.length; offset += 65536) {
    check();
    const part = text.slice(offset, offset + 65536);
    nonblank ||= /\S/.test(part);
    source = source.replace(source.length, source.length, part);
    if (performance.now() >= deadline) {
      await pause();
      check();
      deadline = performance.now() + 4;
    }
  }
  return { source, nonblank };
}

async function adjustBasis(editor, source, delta, check) {
  if (!delta || source.lineCount < 2) return source;
  if (!Number.isFinite(delta)) throw new RangeError("Invalid clipboard indentation basis");
  const buffer = new TextBuffer({ text: source });
  const inspect = inspectRows(source, editor.getTabLength(), check);
  try {
    async function* edits() {
      let deadline = performance.now() + 4;
      for (let row = 1; row < source.lineCount; row++) {
        check();
        if (performance.now() >= deadline) {
          await pause();
          check();
          deadline = performance.now() + 4;
        }
        const start = source.lineStart(row);
        const end = row + 1 < source.lineCount ? source.lineStart(row + 1) - 1 : source.length;
        if (start === end) continue;
        if (delta > 0)
          yield {
            range: [
              [row, 0],
              [row, 0],
            ],
            text: indentSource(editor, delta),
          };
        else {
          const info = await inspect(row);
          if (info.indentLength)
            yield {
              range: [
                [row, 0],
                [row, info.indentLength],
              ],
              text: indentSource(editor, Math.max(0, info.indentLevel + delta)),
            };
        }
      }
    }
    await buffer.applyTextEdits(edits());
    check();
    return buffer.getTextSnapshot();
  } finally {
    buffer.destroy();
  }
}

// Prepare each clipboard source once, even when several cursors reuse it.
// Markers keep earlier insertions aligned as later replacements change the draft.
module.exports = async function pasteIntoDraft(
  staged,
  data,
  options,
  { check, tabLength },
  { draft, records, pasteOperations },
) {
  const metadata = data.metadata ?? {};
  const targets = staged.getSelectionsOrderedByBufferPosition();
  const sources = new Map();
  for (let i = 0; i < targets.length; i++) {
    check();
    const selection = targets[i];
    const entry =
      metadata.selections?.length === targets.length ? metadata.selections[i] : metadata;
    const text = metadata.selections?.length === targets.length ? entry.text : data.text;
    // Hashing a clipboard-sized string can itself monopolize the renderer.
    const key =
      text.length > 65536 ? (metadata.selections?.length === targets.length ? entry : data) : text;
    let input = sources.get(key);
    if (!input) {
      input = await sourceFor(text, check);
      sources.set(key, input);
    }
    let inserted = input.source;
    const oldPosition = selection.getBufferRange().start;
    const fullLine = entry.fullLine && selection.isEmpty();
    const prefix = draft.getTextSnapshotInRange([[oldPosition.row, 0], oldPosition]);
    const prefixInfo = await inspectRows(prefix, tabLength, check)(0);
    const multiline = input.source.lineCount > 1;
    const indent = (fullLine || prefixInfo.blank) && input.nonblank && multiline;
    const basis =
      entry.indentBasis != null && (multiline || prefixInfo.blank) ? entry.indentBasis : null;
    if (basis != null && !options.preserveTrailingLineIndentation) {
      const level = fullLine ? 0 : prefixInfo.indentLevel;
      inserted = await adjustBasis(staged, inserted, level - basis, check);
    } else if (basis == null && indent && !fullLine && !options.preserveTrailingLineIndentation) {
      // The first line already inherits the destination's whitespace prefix.
      // Give following clipboard lines that same origin before asking the
      // grammar for a relative pasted-block adjustment.
      inserted = await adjustBasis(staged, inserted, prefixInfo.indentLevel, check);
    }
    if (fullLine)
      selection.setBufferRange([
        [oldPosition.row, 0],
        [oldPosition.row, 0],
      ]);
    if (options.normalizeLineEndings !== false) {
      const row = selection.getBufferRange().start.row;
      const ending =
        draft.getPreferredLineEnding() ||
        draft.lineEndingForRow(row) ||
        draft.lineEndingForRow(row - 1);
      inserted = (await require("../duplicate-lines").normalize(inserted, ending, [], check))
        .source;
    }
    check();
    staged.transact(() => {
      const range = pasteOperations.insertPreparedSource(selection, inserted, {
        ...options,
        undo: undefined,
        normalizeLineEndings: false,
        autoscroll: false,
      });
      records.push({ marker: staged.markBufferRange(range, { invalidate: "never" }), indent });
      staged.emitWillPublishTextInsertion(pasteOperations.insertedSourceEvent(inserted, range));
      if (fullLine) {
        const position = oldPosition.translate([1, 0]);
        selection.setBufferRange([position, position]);
      }
    });
  }
};
