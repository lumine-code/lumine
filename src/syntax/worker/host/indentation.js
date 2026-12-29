"use strict";

const { createInputSnapshot } = require("../../tree-sitter/input/snapshot");
const lineMoveIndent = require("./line-move-indent");
const preparedMove = require("../../tree-sitter/input/prepared-move");
const { IndentationLevels } = require("../../tree-sitter/indentation/stream");
const {
  INLINE_INDENT_ROWS,
  canInlineIndentation,
  canPrepareInputIndentation,
} = require("../protocol");
const { aborted } = require("./request");

function validateInput(data) {
  if (
    !data.inline ||
    !data.ranges?.length ||
    !canInlineIndentation(data.ranges) ||
    (data.target != null && !canPrepareInputIndentation(data.changes, data.ranges))
  )
    throw new RangeError("Interactive indentation exceeds its request budget");
}

// A private copy is never visible to later requests, including when a
// consumer stops acknowledging results or cancels an earlier step.
async function prepareCandidate(host, session, operation, data, { signal, emit }) {
  const target = data.target;
  if (!Number.isSafeInteger(target) || host.sessions.has(target))
    throw new Error("Invalid speculative syntax session");
  try {
    await host.dispatch(
      "fork",
      {
        session: session.id,
        revision: data.revision,
        target,
        purpose:
          operation === "input-indent" || data.options?.isPastedText === false
            ? "input"
            : undefined,
      },
      { signal },
    );
    const candidate = host.sessions.get(target);
    if (!candidate) throw aborted("Syntax candidate was closed");
    await host.dispatch(
      "edit",
      { session: target, beforeRevision: 0, revision: 1, changes: data.changes },
      { signal },
    );
    signal?.throwIfAborted();
    const key =
      operation === "prepared-indent" && lineMoveIndent.identify(host, session, candidate, data);
    const cached = key && lineMoveIndent.recall(host, session, key);
    if (cached) {
      preparedMove.discard(session.mode);
      return {
        revision: data.revision,
        generation: session.generation,
        syntaxReady: true,
        value: {
          count: cached.count,
          levels: cached.answers.map((level, index) => [cached.row + index, level]),
        },
      };
    }
    await host.dispatch(
      "initialize",
      {
        session: target,
        indentationRanges: data.ranges,
        indentationOptions: data.options,
        // Only this bounded, single-use request knows every row that can
        // be queried before the candidate is released.
        singleUseInput: operation === "input-indent",
      },
      { signal },
    );
    const result = await host.dispatch(
      operation,
      {
        session: target,
        revision: 1,
        ranges: data.ranges,
        tabLength: data.tabLength,
        options: data.options,
        inline: data.inline,
      },
      { signal, emit },
    );
    // Transport releases its signal after success. Only a completed
    // result can be offered to the independently validated live edit.
    if (
      operation === "prepared-indent" &&
      data.inline &&
      data.options?.isPastedText === false &&
      data.changes.length === 2 &&
      !session.parent &&
      !signal?.aborted &&
      session.revision === data.revision &&
      host.sessions.get(target) === candidate
    ) {
      preparedMove.remember(session.mode, candidate.mode);
      if (key) lineMoveIndent.remember(host, session, key, candidate.mode, result);
    }
    return { ...result, revision: data.revision, generation: session.generation };
  } finally {
    host.closeSession(target);
  }
}

function modeForInput(host, session, data, { mode, signal: combined, current }) {
  const { buffer } = session;
  if (
    session.parent &&
    !session.inputSnapshot &&
    session.inputChanges &&
    session.inputBaseline?.complete &&
    data.options?.isPastedText === false
  ) {
    const parent = host.sessions.get(session.parent);
    if (!parent) throw aborted();
    mode.ensureQueriesForLayersSync("indentsQuery");
    session.inputSnapshot = createInputSnapshot(parent.mode, buffer, session.inputChanges, {
      snapshot: session.inputBaseline,
      ownershipSnapshot: mode.captureSyntaxSnapshot({ indentationOnly: true }),
      signal: combined,
      isCurrent: current,
    });
  }
  return session.inputSnapshot ?? mode;
}

async function preparedIndent(host, session, data, request) {
  const { signal: combined, emit, current } = request;
  const indentationMode = modeForInput(host, session, data, request);
  const history = new IndentationLevels();
  const levels = data.inline && canInlineIndentation(data.ranges) ? [] : null;
  const scan = async function* () {
    if (data.options?.isPastedText === false) {
      yield* indentationMode.scanSuggestedIndentation(data.ranges, data.tabLength, {
        ...data.options,
        indentationLevels: history,
        signal: combined,
        isCurrent: current,
      });
      return;
    }
    for (const [start, end] of data.ranges)
      yield* indentationMode.scanSuggestedIndentation([[start, end]], data.tabLength, {
        ...data.options,
        isPastedText: data.options?.isPastedText !== false,
        indentationLevels: history,
        signal: combined,
        isCurrent: current,
      });
  };
  let previousEnd = -1,
    count = 0;
  for (const [start, end] of data.ranges) {
    if (start <= previousEnd) throw new RangeError("Overlapping paste indentation ranges");
    previousEnd = end;
  }
  for await (const batch of scan()) {
    current();
    for (const [row, level] of batch) {
      const rowOptions = data.options?.rowOptions?.get(row) ?? data.options;
      if (level !== null)
        history.set(
          row,
          rowOptions?.preserveLeadingWhitespace
            ? indentationMode.indentResolver.indentLevelForBufferRow(
                row,
                data.tabLength,
                rowOptions.insertedIndentLengths?.get(row) ?? 0,
                Math.floor(level * data.tabLength),
              )
            : level,
        );
      count++;
    }
    if (levels) {
      if (levels.length + batch.length > INLINE_INDENT_ROWS)
        throw new RangeError("Inline indentation result exceeds its row budget");
      levels.push(...batch);
    } else await emit(batch);
  }
  return levels ? { count, levels } : { count };
}

async function streamIndent(data, { mode, signal: combined, current, emit }) {
  let count = 0;
  for await (const batch of mode.scanSuggestedIndentation(data.ranges, data.tabLength, {
    ...data.options,
    signal: combined,
  })) {
    current();
    await emit(batch);
    current();
    count += batch.length;
  }
  return { count };
}

module.exports = { validateInput, prepareCandidate, preparedIndent, streamIndent };
