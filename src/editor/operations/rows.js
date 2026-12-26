const { rowBounds, repeatText } = require("../../text/indentation");
const { PieceTree } = require("../../text/model/text-model");
const { leadingIndentation } = require("../../text/text-source");

const BULK_ROWS = 4096;
const pause = () => new Promise((resolve) => setImmediate(resolve));

function selectedRowCount(selections) {
  return selections.reduce((count, selection) => {
    const [start, end] = selection.getBufferRowRange();
    return count + end - start + 1;
  }, 0);
}

function leadingWhitespaceLength(source, start, end) {
  const read = source.reader(4096);
  let offset = start;
  while (offset < end) {
    const part = read(offset).slice(0, end - offset);
    const index = part.search(/\S/);
    if (index >= 0) return offset + index - start;
    offset += part.length;
  }
  return end - start;
}

function* rowSegments(selections) {
  const events = new Map();
  for (const selection of selections) {
    const [start, end] = selection.getBufferRowRange();
    events.set(start, (events.get(start) || 0) + 1);
    events.set(end + 1, (events.get(end + 1) || 0) - 1);
  }
  let start = 0,
    count = 0;
  for (const [row, delta] of [...events].sort(([a], [b]) => a - b)) {
    if (count && row > start) yield { start, end: row - 1, count };
    start = row;
    count += delta;
  }
}

function indentRows(editor, selections, options = {}, outdent = false) {
  const buffer = editor.getBuffer();
  const source = buffer.getTextSnapshot();
  const expectedRevision = buffer.getTextRevision();
  const isCurrent = editor.captureTextMutationGuard(options);
  const tabLength = editor.getTabLength();
  const tabText = editor.getTabText();
  const segments = [...rowSegments(selections)];
  async function* edits() {
    let deadline = performance.now() + 4;
    let batch = [];
    for (const segment of segments) {
      const inserted = outdent ? "" : repeatText(tabText, segment.count);
      for (let row = segment.start; row <= segment.end; row++) {
        const { start, end } = rowBounds(source, row);
        let removed = 0;
        if (outdent) {
          let offset = start;
          for (let repeat = 0; repeat < segment.count && offset < end; repeat++) {
            if (source.charCodeAt(offset) === 9) {
              offset++;
              continue;
            }
            let spaces = 0;
            while (spaces < tabLength && offset < end && source.charCodeAt(offset) === 32) {
              spaces++;
              offset++;
            }
            if (!spaces) break;
          }
          removed = offset - start;
        }
        if (outdent ? removed > 0 : end > start) {
          batch.push({
            range: [
              [row, 0],
              [row, removed],
            ],
            text: inserted,
          });
          if (batch.length === 64) {
            yield batch;
            batch = [];
          }
        }
        if ((row - segment.start) % 64 === 0 && performance.now() >= deadline) {
          await pause();
          deadline = performance.now() + 4;
        }
      }
    }
    if (batch.length) yield batch;
  }
  return buffer.applyTextEdits(edits(), { expectedRevision, signal: options.signal, isCurrent });
}

async function indentSelections(editor, selections, options) {
  const rowSelections = selections.filter((selection) => !selection.isEmpty());
  if (rowSelections.length === selections.length) return indentRows(editor, selections, options);
  const buffer = editor.getBuffer();
  const source = buffer.getTextSnapshot();
  const expectedRevision = buffer.getTextRevision();
  const isCurrent = editor.captureTextMutationGuard(options);
  const tabLength = editor.getTabLength();
  const tabText = editor.getTabText();
  const languageMode = buffer.getLanguageMode();
  const segments = [...rowSegments(rowSelections)];
  let hints;
  if (options.autoIndent) {
    const rows = [];
    for (const selection of selections) {
      if (!selection.isEmpty()) continue;
      const { row } = selection.getBufferRange().start;
      if (rows.at(-1) !== row) rows.push(row);
    }
    if (languageMode.suggestedIndentForBufferRowsAtRows) {
      hints = await languageMode.suggestedIndentForBufferRowsAtRows(rows, tabLength, {
        isReindenting: false,
      });
    } else if (languageMode.suggestedIndentForBufferRow) {
      hints = new Map();
      for (const row of rows) {
        options.signal?.throwIfAborted();
        hints.set(row, await languageMode.suggestedIndentForBufferRow(row, tabLength));
      }
    }
  }
  options.signal?.throwIfAborted();
  if (!isCurrent()) return;
  const inline = [];
  // TextEditor supplies selections in buffer order. The selected row
  // segments are disjoint and sorted, so each needs visiting at most once.
  let segmentIndex = 0;
  let deadline = performance.now() + 4;
  for (const selection of selections) {
    if (!selection.isEmpty()) continue;
    if (inline.length % 64 === 0 && performance.now() >= deadline) {
      await pause();
      options.signal?.throwIfAborted();
      if (!isCurrent()) return;
      deadline = performance.now() + 4;
    }
    const point = selection.getBufferRange().start;
    const { start, end } = rowBounds(source, point.row);
    const indent = leadingIndentation(source, start, end, tabLength);
    const column = Math.max(point.column, indent.length);
    const hint =
      options.autoIndent && point.column <= indent.length ? hints?.get(point.row) : undefined;
    let delta = 0;
    if (Number.isFinite(hint)) {
      while (segmentIndex < segments.length && segments[segmentIndex].end < point.row)
        segmentIndex++;
      const segment = segments[segmentIndex];
      const rowIndents = segment && segment.start <= point.row ? segment.count : 0;
      delta = hint - indent.level - rowIndents;
    }
    if (delta > 0 && !editor.getSoftTabs()) delta = Math.max(delta, 1);
    const text = delta > 0 ? editor.buildIndentString(delta) : editor.buildIndentString(1, column);
    inline.push({
      selection,
      range: [
        [point.row, column],
        [point.row, column],
      ],
      text,
    });
  }
  // Clamping to the leading indentation preserves the column order too.
  async function* rawEdits() {
    let cursor = 0,
      deadline = performance.now() + 4;
    for (const segment of segments) {
      const text = repeatText(tabText, segment.count);
      for (let row = segment.start; row <= segment.end; row++) {
        while (cursor < inline.length && inline[cursor].range[0][0] < row) yield inline[cursor++];
        const bounds = rowBounds(source, row);
        if (bounds.end > bounds.start)
          yield {
            range: [
              [row, 0],
              [row, 0],
            ],
            text,
          };
        while (cursor < inline.length && inline[cursor].range[0][0] === row) yield inline[cursor++];
        if ((row - segment.start) % 64 === 0 && performance.now() >= deadline) {
          await pause();
          deadline = performance.now() + 4;
        }
      }
    }
    while (cursor < inline.length) yield inline[cursor++];
  }
  // An empty cursor at column zero can share a row with a nonempty
  // selection. Preserve both insertions as one source-coordinate edit.
  async function* edits() {
    let pending;
    let batch = [];
    for await (const edit of rawEdits()) {
      if (
        pending &&
        pending.range[0][0] === edit.range[0][0] &&
        pending.range[0][1] === edit.range[0][1]
      ) {
        const source =
          typeof pending.text === "string" ? new PieceTree(pending.text) : pending.text;
        pending.text = source.replace(source.length, source.length, edit.text);
      } else {
        if (pending) batch.push(pending);
        if (batch.length === 64) {
          yield batch;
          batch = [];
        }
        pending = edit;
      }
    }
    if (pending) batch.push(pending);
    if (batch.length) yield batch;
  }
  let positions;
  return buffer.applyTextEdits(edits(), {
    expectedRevision,
    isCurrent,
    signal: options.signal,
    // The completed change map already tracks every insertion. Right
    // affinity places a cursor after all edits at its clamped column.
    withCommit(publish, map) {
      positions = map;
      publish();
    },
    didCommit() {
      for (const { selection, range } of inline) {
        const [row, column] = range[0];
        const point = positions.mapPoint({ row, column }, true);
        selection.setBufferRange([point, point], { autoscroll: false });
      }
    },
  });
}

module.exports = {
  BULK_ROWS,
  selectedRowCount,
  leadingWhitespaceLength,
  indentRows,
  indentSelections,
};
