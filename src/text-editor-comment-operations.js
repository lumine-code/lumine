const { PieceTree } = require("./text-model");
const { rowBounds } = require("./text-editor-row-operations");
const pause = () => new Promise((resolve) => setImmediate(resolve));

function inspectRows(source, tabLength, check) {
  const line = source.lineReader();
  const read = source.reader(4096);
  return function inspect(row) {
    const { start, end } = rowBounds(source, row);
    const prefix = end - start <= 4096 ? line(row) : source.slice(start, start + 4096);
    let length = 0,
      columns = 0,
      firstTab = null;
    const addIndent = (text) => {
      let index = 0;
      for (; index < text.length; index++) {
        if (text[index] === " ") columns++;
        else if (text[index] === "\t") {
          firstTab ??= length + index;
          columns += tabLength - (columns % tabLength);
        } else break;
      }
      length += index;
      return index === text.length;
    };
    let indentPending = addIndent(prefix);
    const found = prefix.search(/\S/);
    const result = (contentStart) => ({
      start,
      end,
      indentLength: length,
      indentColumns: columns,
      firstTab,
      indentLevel: columns / tabLength,
      contentStart,
      blank: contentStart === end,
    });
    if (found >= 0 || prefix.length === end - start) return result(found < 0 ? end : start + found);
    // Small editing transactions must finish synchronously. Prepared edits
    // supply a guard and can yield while scanning an unusually long prefix.
    let offset = start + prefix.length;
    function scan() {
      const deadline = check && performance.now() + 4;
      while (offset < end) {
        check?.();
        const text = read(offset).slice(0, end - offset);
        if (indentPending) indentPending = addIndent(text);
        const found = text.search(/\S/);
        if (found >= 0) return result(offset + found);
        offset += text.length;
        if (check && performance.now() >= deadline) return pause().then(scan);
      }
      return result(end);
    }
    return scan();
  };
}

function repeat(text, count) {
  if (text.length * count <= 32768) return text.repeat(count);
  let result = new PieceTree(),
    part = new PieceTree(text);
  while (count > 0) {
    if (count % 2) result = result.replace(result.length, result.length, part);
    count = Math.floor(count / 2);
    if (count) part = part.replace(part.length, part.length, part);
  }
  return result;
}

function indentSource(editor, level) {
  if (editor.getSoftTabs()) return repeat(" ", Math.floor(level * editor.getTabLength()));
  const tabs = repeat("\t", Math.floor(level));
  const spaces = " ".repeat(Math.round((level - Math.floor(level)) * editor.getTabLength()));
  return typeof tabs === "string" ? tabs + spaces : tabs.replace(tabs.length, tabs.length, spaces);
}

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

module.exports = {
  inspectRows,
  indentSource,
  lineCommentPlan,
  startDelimiterColumns,
  endDelimiterColumns,
  toggleComments,
  toggleSelections,
};
