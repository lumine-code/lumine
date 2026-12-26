const Point = require("../../text/point");
const { runCancellableGrammarOperation } = require("./syntax-operation");
const { rowBounds, inspectRows, indentSource } = require("../../text/indentation");
const pause = () => new Promise((resolve) => setImmediate(resolve));

function columnForIndent(source, info, level, tabLength, check) {
  const goal = level * tabLength;
  if (goal >= info.indentColumns) return info.indentLength;
  if (info.firstTab == null || goal <= info.firstTab) return Math.ceil(goal);

  // Only a tab before the desired column requires revisiting the prefix.
  const read = source.reader(4096);
  let columns = info.firstTab;
  let offset = info.firstTab;
  function scan() {
    const deadline = check && performance.now() + 4;
    while (columns < goal) {
      check?.();
      const text = read(info.start + offset);
      for (let index = 0; index < text.length && columns < goal; index++) {
        columns += text[index] === "\t" ? tabLength - (columns % tabLength) : 1;
        offset++;
      }
      if (check && performance.now() >= deadline) return pause().then(scan);
    }
    return offset;
  }
  return scan();
}

function startDelimiterColumns(source, info, token) {
  const end = info.contentStart + token.length;
  if (info.blank || end > info.end || source.slice(info.contentStart, end) !== token) return null;
  return [
    info.contentStart - info.start,
    end - info.start + (source.charCodeAt(end) === 32 ? 1 : 0),
  ];
}

function endDelimiterColumns(source, row, token, check) {
  const bounds = rowBounds(source, row);
  let end = bounds.end;
  function scan() {
    const deadline = check && performance.now() + 4;
    while (end > bounds.start) {
      check?.();
      const offset = Math.max(bounds.start, end - 4096);
      const trimmed = source.slice(offset, end).trimEnd();
      end = offset + trimmed.length;
      if (trimmed.length) break;
      if (check && performance.now() >= deadline) return pause().then(scan);
    }
    let from = end - token.length;
    if (from < bounds.start || source.slice(from, end) !== token) return null;
    if (source.charCodeAt(from - 1) === 32) from--;
    return [from - bounds.start, end - bounds.start];
  }
  return scan();
}

// Both editing paths decide on one mode and indentation for the entire range.
// Small transactions retain the inspected prefixes. Streaming edits can read
// them again without keeping one record per line in memory.
function lineCommentPlan(editor, source, token, check) {
  const tabLength = editor.getTabLength();
  const prefix = token + " ";
  let minIndent = Infinity;
  let minBlank = Infinity;
  let uncommented = false;
  let blankText;

  function include(info) {
    if (info.blank) {
      minBlank = Math.min(minBlank, info.indentLevel);
      return;
    }
    minIndent = Math.min(minIndent, info.indentLevel);
    if (!uncommented) {
      info.commentColumns = startDelimiterColumns(source, info, token);
      uncommented = !info.commentColumns;
    }
  }

  function edit(row, info) {
    if (!uncommented && Number.isFinite(minIndent)) {
      if (info.blank) return null;
      const [start, end] = info.commentColumns ?? startDelimiterColumns(source, info, token);
      return {
        range: [
          [row, start],
          [row, end],
        ],
        text: "",
      };
    }

    const level = Number.isFinite(minIndent) ? minIndent : minBlank;
    if (info.blank) {
      if (blankText == null) {
        const indent = indentSource(editor, level);
        blankText =
          typeof indent === "string"
            ? indent + prefix
            : indent.replace(indent.length, indent.length, prefix);
      }
      return {
        range: [
          [row, 0],
          [row, info.end - info.start],
        ],
        text: blankText,
      };
    }

    const insert = (column) => ({
      range: [
        [row, column],
        [row, column],
      ],
      text: prefix,
    });
    const column = columnForIndent(source, info, level, tabLength, check);
    return column?.then ? column.then(insert) : insert(column);
  }

  return { include, edit };
}

async function toggleComments(
  editor,
  startRow,
  endRow,
  startToken,
  endToken,
  options,
  prepareOnly = false,
) {
  if (/[\r\n]/.test(startToken) || /[\r\n]/.test(endToken || ""))
    throw new Error("Comment delimiters must occupy one line");
  const buffer = editor.getBuffer(),
    source = buffer.getTextSnapshot();
  const expectedRevision = buffer.getTextRevision();
  const ownerCurrent = editor.captureTextMutationGuard(options);
  const mode = buffer.getLanguageMode(),
    tabLength = editor.getTabLength(),
    softTabs = editor.getSoftTabs();
  const isCurrent = () =>
    ownerCurrent() &&
    buffer.getLanguageMode() === mode &&
    editor.getTabLength() === tabLength &&
    editor.getSoftTabs() === softTabs;
  const check = () => {
    if (options.signal?.aborted)
      throw Object.assign(new Error("Comment edit cancelled"), { name: "AbortError" });
    if (!isCurrent())
      throw Object.assign(new Error("Comment edit is stale"), { code: "ERR_STALE_EDIT" });
  };
  const inspect = inspectRows(source, tabLength, check);
  if (endToken) {
    const first = await inspect(startRow);
    const opening = startDelimiterColumns(source, first, startToken);
    let edits;
    if (opening) {
      const closing = await endDelimiterColumns(source, endRow, endToken, check);
      if (!closing) return 0;
      edits = [
        {
          range: [
            [startRow, opening[0]],
            [startRow, opening[1]],
          ],
          text: "",
        },
        {
          range: [
            [endRow, closing[0]],
            [endRow, closing[1]],
          ],
          text: "",
        },
      ];
      if (startRow === endRow && opening[1] >= closing[0])
        edits = [
          {
            range: [
              [startRow, opening[0]],
              [endRow, closing[1]],
            ],
            text: "",
          },
        ];
    } else {
      const end = rowBounds(source, endRow);
      const column = first.contentStart - first.start;
      edits = [
        {
          range: [
            [startRow, column],
            [startRow, column],
          ],
          text: startToken + " ",
        },
        {
          range: [
            [endRow, end.end - end.start],
            [endRow, end.end - end.start],
          ],
          text: " " + endToken,
        },
      ];
      if (startRow === endRow && column === end.end - end.start)
        edits = [{ range: edits[0].range, text: startToken + "  " + endToken }];
    }
    const commitOptions = {
      expectedRevision,
      isCurrent,
      signal: options.signal,
      didCommit:
        !opening && options.correctSelection && options.selection
          ? () => {
              for (const selection of options.selections || [options.selection]) {
                const range = selection.getBufferRange();
                const endLength = buffer.lineLengthForRow(endRow);
                const indentLength = first.contentStart - first.start;
                if (range.isEmpty()) {
                  if (range.start.row === endRow && range.start.column === endLength) {
                    const point = [endRow, endLength - endToken.length - 1];
                    selection.setBufferRange([point, point], { autoscroll: false });
                  }
                } else {
                  const startDelta =
                    range.start.row === startRow && range.start.column === indentLength
                      ? [0, startToken.length + 1]
                      : [0, 0];
                  const endDelta =
                    range.end.row === endRow && range.end.column === endLength
                      ? [0, -endToken.length - 1]
                      : [0, 0];
                  selection.setBufferRange(range.translate(startDelta, endDelta), {
                    autoscroll: false,
                  });
                }
              }
            }
          : undefined,
    };
    return prepareOnly
      ? { edits, didCommit: commitOptions.didCommit }
      : buffer.applyTextEdits(edits, commitOptions);
  }
  const plan = lineCommentPlan(editor, source, startToken, check);
  let deadline = performance.now() + 4;
  for (let row = startRow; row <= endRow; row++) {
    check();
    const pending = inspect(row);
    plan.include(pending?.then ? await pending : pending);
    if (row % 64 === 0 && performance.now() >= deadline) {
      await pause();
      deadline = performance.now() + 4;
    }
  }
  async function* edits() {
    let batch = [],
      deadline = performance.now() + 4;
    for (let row = startRow; row <= endRow; row++) {
      check();
      const pending = inspect(row);
      const edit = plan.edit(row, pending?.then ? await pending : pending);
      if (edit) batch.push(edit.then ? await edit : edit);
      if (batch.length === 64) {
        yield batch;
        batch = [];
      }
      if (row % 64 === 0 && performance.now() >= deadline) {
        await pause();
        deadline = performance.now() + 4;
      }
    }
    if (batch.length) yield batch;
  }
  return prepareOnly
    ? { edits: edits() }
    : buffer.applyTextEdits(edits(), { expectedRevision, isCurrent, signal: options.signal });
}

async function toggleSelections(editor, options) {
  const buffer = editor.getBuffer(),
    mode = buffer.getLanguageMode();
  const revision = buffer.getTextRevision(),
    epoch = mode.getSyntaxRequestEpoch?.();
  const ownerCurrent = editor.captureTextMutationGuard(options);
  const isCurrent = () =>
    ownerCurrent() && buffer.getLanguageMode() === mode && mode.getSyntaxRequestEpoch?.() === epoch;
  const selections = editor.getSelectionsOrderedByBufferPosition();
  const rows = selections.map((selection) => selection.getBufferRowRange());
  let comments;
  if (!Object.hasOwn(options, "commentStrings") && mode.asynchronousSyntax)
    comments = await mode.commentStringsForRows([...new Set(rows.map(([start]) => start))]);
  if (!isCurrent()) return;
  const groups = [];
  for (let index = 0; index < selections.length; index++) {
    const [start, end] = rows[index];
    const descriptor = Object.hasOwn(options, "commentStrings")
      ? options.commentStrings
      : comments
        ? comments.get(start)
        : await mode.commentStringsForPosition?.({ row: start, column: 0 });
    const startToken = descriptor?.commentStartString?.trim(),
      endToken = descriptor?.commentEndString?.trim();
    if (!startToken) continue;
    if (/[\r\n]/.test(startToken) || /[\r\n]/.test(endToken || ""))
      throw new Error("Comment delimiters must occupy one line");
    const previous = groups.at(-1);
    if (previous && start <= previous.end) {
      if (startToken !== previous.startToken || endToken !== previous.endToken)
        throw new Error("Overlapping selections require different comment delimiters");
      previous.end = Math.max(previous.end, end);
      previous.selections.push(selections[index]);
    } else groups.push({ start, end, startToken, endToken, selections: [selections[index]] });
  }
  if (!isCurrent() || !groups.length) return;
  const plans = [];
  for (const group of groups) {
    const plan = await toggleComments(
      editor,
      group.start,
      group.end,
      group.startToken,
      group.endToken,
      {
        ...options,
        selection: group.selections[0],
        selections: group.selections,
        correctSelection: true,
      },
      true,
    );
    if (plan) plans.push(plan);
  }
  if (!isCurrent() || !plans.length) return;
  async function* edits() {
    for (const plan of plans) for await (const batch of plan.edits) yield batch;
  }
  return buffer.applyTextEdits(edits(), {
    expectedRevision: revision,
    isCurrent,
    signal: options.signal,
    didCommit() {
      for (const plan of plans) plan.didCommit?.();
    },
  });
}

function toggleLineCommentsForBufferRows(editor, start, end, options = {}) {
  if (!editor.ensureWritable("toggleLineCommentsForBufferRows", options)) return;
  const languageMode = editor.buffer.getLanguageMode();
  if (languageMode.asynchronousSyntax && !Object.hasOwn(options, "commentStrings")) {
    const isCurrent = editor.captureTextMutationGuard(
      options,
      options.selection ? [options.selection] : null,
    );
    const epoch = languageMode.getSyntaxRequestEpoch?.();
    return runCancellableGrammarOperation(editor, languageMode, null, null, () =>
      languageMode.commentStringsForPosition(new Point(start, 0)),
    )
      .then((commentStrings) => {
        if (
          isCurrent() &&
          editor.buffer.getLanguageMode() === languageMode &&
          languageMode.getSyntaxRequestEpoch?.() === epoch
        )
          return editor.transact(() =>
            editor.toggleLineCommentsForBufferRows(start, end, { ...options, commentStrings }),
          );
      })
      .catch((error) => {
        if (error.name !== "AbortError") throw error;
      });
  }
  let { commentStartString, commentEndString } =
    (Object.hasOwn(options, "commentStrings")
      ? options.commentStrings
      : languageMode.commentStringsForPosition &&
        languageMode.commentStringsForPosition(new Point(start, 0))) || {};
  if (!commentStartString) return;
  commentStartString = commentStartString.trim();

  if (end - start + 1 >= 4096 || editor.buffer.getLength() > 1048576)
    return toggleComments(
      editor,
      start,
      end,
      commentStartString,
      commentEndString?.trim(),
      options,
    );

  const source = editor.buffer.getTextSnapshot();
  const inspect = inspectRows(source, editor.getTabLength());
  if (commentEndString) {
    commentEndString = commentEndString.trim();
    const first = inspect(start);
    const startDelimiterColumnRange = startDelimiterColumns(source, first, commentStartString);
    if (startDelimiterColumnRange) {
      const endDelimiterColumnRange = endDelimiterColumns(source, end, commentEndString);
      if (endDelimiterColumnRange) {
        editor.buffer.transact(() => {
          editor.buffer.delete([
            [end, endDelimiterColumnRange[0]],
            [end, endDelimiterColumnRange[1]],
          ]);
          editor.buffer.delete([
            [start, startDelimiterColumnRange[0]],
            [start, startDelimiterColumnRange[1]],
          ]);
        });
      }
    } else {
      editor.buffer.transact(() => {
        const indentLength = first.contentStart - first.start;
        editor.buffer.insert([start, indentLength], commentStartString + " ");
        editor.buffer.insert([end, editor.buffer.lineLengthForRow(end)], " " + commentEndString);

        // Prevent the cursor from selecting / passing the delimiters
        // See https://github.com/atom/atom/pull/17519
        if (options.correctSelection && options.selection) {
          const endLineLength = editor.buffer.lineLengthForRow(end);
          const oldRange = options.selection.getBufferRange();
          if (oldRange.isEmpty()) {
            if (oldRange.start.column === endLineLength) {
              const endCol = endLineLength - commentEndString.length - 1;
              options.selection.setBufferRange(
                [
                  [end, endCol],
                  [end, endCol],
                ],
                { autoscroll: false },
              );
            }
          } else {
            const startDelta =
              oldRange.start.column === indentLength ? [0, commentStartString.length + 1] : [0, 0];
            const endDelta =
              oldRange.end.column === endLineLength ? [0, -commentEndString.length - 1] : [0, 0];
            options.selection.setBufferRange(oldRange.translate(startDelta, endDelta), {
              autoscroll: false,
            });
          }
        }
      });
    }
  } else {
    const plan = lineCommentPlan(editor, source, commentStartString);
    const rows = [];
    for (let row = start; row <= end; row++) {
      const info = inspect(row);
      plan.include(info);
      rows.push(info);
    }

    const edits = [];
    for (let row = start; row <= end; row++) {
      const edit = plan.edit(row, rows[row - start]);
      if (edit) edits.push(edit);
    }
    editor.buffer.setTextInIndependentRanges(edits);
  }
}

module.exports = {
  toggleLineCommentsForBufferRows,
  lineCommentPlan,
  startDelimiterColumns,
  endDelimiterColumns,
  toggleComments,
  toggleSelections,
};
