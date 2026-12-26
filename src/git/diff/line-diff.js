function countNewlines(text) {
  let count = 0;
  for (let i = text.indexOf("\n"); i !== -1; i = text.indexOf("\n", i + 1)) {
    count++;
    // On very short lines repeated indexOf calls cost more than a scan.
    if (count === 128 && i + 1 < 1024) {
      for (let j = i + 1; j < text.length; j++) if (text.charCodeAt(j) === 10) count++;
      break;
    }
  }
  return count;
}

function countLines(text) {
  return countNewlines(text) + (text.endsWith("\n") ? 0 : 1);
}

// Compare long equal prefixes in blocks, then locate the exact UTF-16 offset.
// Only count rows when we can return a hunk without running Git.
function firstDifference(a, b) {
  const length = Math.min(a.length, b.length);
  let index = 0;
  const step = 16 * 1024;
  while (index + step <= length && a.slice(index, index + step) === b.slice(index, index + step))
    index += step;
  while (a.charCodeAt(index) === b.charCodeAt(index)) index++;
  return index;
}

function singleReplacement(a, b, index = firstDifference(a, b)) {
  // Extending or shortening the last unterminated line is a replacement.
  if ((index === a.length || index === b.length) && (!index || a.charCodeAt(index - 1) === 10))
    return false;
  const oldEnd = a.indexOf("\n", index);
  const newEnd = b.indexOf("\n", index);
  if ((oldEnd === -1) !== (newEnd === -1)) return false;
  if (
    oldEnd >= 0 &&
    (a.length - oldEnd !== b.length - newEnd || a.slice(oldEnd) !== b.slice(newEnd))
  )
    return false;
  return { index, oldEnd, newEnd };
}

// A single complete record can be inserted or deleted without choosing an
// alignment if the suffix is identical. When the prefix has absorbed a copy
// of that record, leave the choice between identical adjacent lines to Git.
function singleLineDelta(a, b, index) {
  if (a.length === b.length) return false;
  const insertion = a.length < b.length;
  const longer = insertion ? b : a;
  const shorter = insertion ? a : b;
  const start = index === 0 ? 0 : longer.lastIndexOf("\n", index - 1) + 1;
  // A repeated, unterminated final line can match either side of an LF
  // under --ignore-cr-at-eol. Let Git place that boundary.
  if (index === shorter.length && start !== index) return false;
  const width = longer.length - shorter.length;
  const end = start + width;
  const newline = longer.indexOf("\n", start);
  if (newline !== end - 1 && !(newline === -1 && start === shorter.length)) return false;
  if (!longer.endsWith(shorter.slice(start))) return false;
  const previous = start - width;
  if (
    previous >= 0 &&
    (previous === 0 || longer.charCodeAt(previous - 1) === 10) &&
    longer.startsWith(longer.slice(start, end), previous)
  )
    return false;
  const line = 1 + countNewlines(shorter.slice(0, start));
  return insertion
    ? [{ oldStart: line, oldLines: 0, newStart: line, newLines: 1 }]
    : [{ oldStart: line, oldLines: 1, newStart: line - 1, newLines: 0 }];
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
  const first = firstDifference(a, b);
  if (!singleReplacement(a, b, first)) return singleLineDelta(a, b, first);
  const line = 1 + countNewlines(a.slice(0, first));
  return [{ oldStart: line, oldLines: 1, newStart: line, newLines: 1 }];
}

module.exports = { simpleLineDiff };
