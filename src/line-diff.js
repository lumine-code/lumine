function countLines(text) {
  let count = text.endsWith("\n") ? 0 : 1;
  for (let i = 0; i < text.length; i++) if (text[i] === "\n") count++;
  return count;
}

// Called only for unequal strings. A missing line or a different suffix
// means Git must choose an alignment.
function singleReplacement(a, b) {
  let line = 1;
  let index = 0;
  while (a.charCodeAt(index) === b.charCodeAt(index)) {
    if (a.charCodeAt(index) === 10) line++;
    index++;
  }
  if (index === a.length || index === b.length) return false;
  const oldEnd = a.indexOf("\n", index);
  const newEnd = b.indexOf("\n", index);
  if ((oldEnd === -1) !== (newEnd === -1)) return false;
  if (
    oldEnd >= 0 &&
    (a.length - oldEnd !== b.length - newEnd || a.slice(oldEnd) !== b.slice(newEnd))
  )
    return false;
  return { line, index, oldEnd, newEnd };
}

// Changing a unique unmatched line to another unique unmatched line leaves
// Git's equality comparisons intact. Preserve indentation and blank lines as
// well, because the indent heuristic uses both when positioning hunks.
function preservesAlignment(baseline, previous, current) {
  if (previous === current) return true;
  const change = singleReplacement(previous, current);
  if (!change) return false;
  const { index, oldEnd, newEnd } = change;
  const start = index === 0 ? 0 : previous.lastIndexOf("\n", index - 1) + 1;
  const before = previous.slice(start, oldEnd < 0 ? undefined : oldEnd).replace(/\r$/, "");
  const after = current.slice(start, newEnd < 0 ? undefined : newEnd).replace(/\r$/, "");
  if (!before.trim() || !after.trim() || before.match(/^\s*/)[0] !== after.match(/^\s*/)[0])
    return false;
  if (baseline.includes(before) || baseline.includes(after)) return false;
  const prefix = previous.slice(0, start);
  const suffix = oldEnd < 0 ? "" : previous.slice(oldEnd);
  return (
    !prefix.includes(before) &&
    !prefix.includes(after) &&
    !suffix.includes(before) &&
    !suffix.includes(after)
  );
}

// Return false only when a fresh Git comparison is required.
function simpleLineDiff(a, b, { ignoreCrAtEol = false, previous } = {}) {
  a ??= "";
  if (a === b) return [];
  if (!a) return [{ oldStart: 1, oldLines: 0, newStart: 1, newLines: countLines(b) }];
  if (!b) return [{ oldStart: 1, oldLines: countLines(a), newStart: 0, newLines: 0 }];
  if (previous != null && preservesAlignment(a, previous, b)) return "reuse";
  if (ignoreCrAtEol) {
    a = a.replace(/\r\n/g, "\n");
    b = b.replace(/\r\n/g, "\n");
    if (a === b) return [];
  }
  const change = singleReplacement(a, b);
  if (!change) return false;
  return [{ oldStart: change.line, oldLines: 1, newStart: change.line, newLines: 1 }];
}

module.exports = { simpleLineDiff };
