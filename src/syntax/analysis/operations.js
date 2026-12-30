function comments(context, position) {
  const { commentStartString, commentEndString, commentDelimiters } =
    context.getCommentStringsForBufferPosition(position);
  if (commentDelimiters) return commentDelimiters;
  if (!commentStartString) return null;
  return commentEndString
    ? { block: [commentStartString.trim(), commentEndString.trim()] }
    : { line: commentStartString.trim() };
}

// Transport packets hold 256 points. Check for input between smaller
// groups without adding an acknowledgement round trip for each group.
const POINTS_PER_SLICE = 64;

exports.points = async function (context, { positions, kind }, { signal, emit, yieldTurn }) {
  const dictionary = new Map();
  for (let start = 0; start < positions.length; start += 512) {
    const end = Math.min(start + 512, positions.length);
    const labels = new Uint32Array((end - start) / 2);
    const values = [];
    let deadline = performance.now() + 3;
    for (let offset = start; offset < end; offset += 2 * POINTS_PER_SLICE) {
      signal.throwIfAborted();
      const points = [];
      const limit = Math.min(end, offset + 2 * POINTS_PER_SLICE);
      for (let i = offset; i < limit; i += 2)
        points.push(new context.Point(positions[i], positions[i + 1]));
      const paths = kind === "scopes" ? context.scopeNamesForBufferPositions?.(points) : null;
      for (let i = 0; i < points.length; i++) {
        signal.throwIfAborted();
        const value =
          kind === "scopes"
            ? (paths?.[i] ?? context.scopeDescriptorForBufferPosition(points[i]).getScopesArray())
            : comments(context, points[i]);
        const key = JSON.stringify(value);
        let id = dictionary.get(key);
        if (id === undefined) {
          id = dictionary.size;
          dictionary.set(key, id);
          values.push(value);
        }
        labels[(offset - start) / 2 + i] = id;
      }
      if (limit < end && performance.now() >= deadline) {
        if (yieldTurn) await yieldTurn();
        else await new Promise((resolve) => setImmediate(resolve));
        deadline = performance.now() + 3;
      }
    }
    await emit({ labels, values }, [labels.buffer]);
  }
  return { count: positions.length / 2 };
};

exports.paragraphs = async function (context, { rows }, { signal, emit }) {
  const found = new Map();
  let previous,
    steps = 0;
  const pause = () => new Promise((resolve) => setImmediate(resolve));
  for (const row of [...new Set(rows)].sort((a, b) => a - b)) {
    signal.throwIfAborted();
    if (previous && row >= previous.start.row && row <= previous.end.row) {
      found.set(row, previous);
      continue;
    }
    if (row < 0 || row > context.getLastBufferRow() || context.buffer.isRowBlank(row)) {
      found.set(row, null);
      continue;
    }
    const commented = context.isBufferRowCommented(row);
    let start = row,
      end = row;
    while (
      start > 0 &&
      !context.buffer.isRowBlank(start - 1) &&
      context.isBufferRowCommented(start - 1) === commented
    ) {
      start--;
      if (++steps % 128 === 0) {
        await pause();
        signal.throwIfAborted();
      }
    }
    while (
      end < context.getLastBufferRow() &&
      !context.buffer.isRowBlank(end + 1) &&
      context.isBufferRowCommented(end + 1) === commented
    ) {
      end++;
      if (++steps % 128 === 0) {
        await pause();
        signal.throwIfAborted();
      }
    }
    previous = new context.Range([start, 0], [end, context.buffer.lineLengthForRow(end)]);
    found.set(row, previous);
  }
  for (let start = 0; start < rows.length; start += 256) {
    signal.throwIfAborted();
    await emit(rows.slice(start, start + 256).map((row) => found.get(row)));
  }
  return { count: rows.length };
};
