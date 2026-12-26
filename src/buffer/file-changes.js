const TextStore = require("./text-store");
const { PieceTree } = require("../text/model/text-model");
const Range = require("../text/range");
const { patchFromChanges } = require("./text-changes");

function splitsCRLF(source, offset) {
  return (
    offset > 0 &&
    offset < source.length &&
    source.charCodeAt(offset - 1) === 13 &&
    source.charCodeAt(offset) === 10
  );
}

function diffWithWholeLineEndings(before, after, changes) {
  if (
    !changes.length ||
    (!before.getLineEndings().has("\r\n") && !after.getLineEndings().has("\r\n"))
  )
    return changes;

  // The text immediately outside a diff is shared by both revisions. Include
  // the same CR or LF on both sides if either range would split an ending.
  let expanded = false;
  for (let i = 0; i < changes.length; i++) {
    const change = changes[i];
    let oldStart = before.offsetAt(change.oldStart);
    let newStart = after.offsetAt(change.newStart);
    let oldEnd = oldStart + change.oldTextSource.length;
    let newEnd = newStart + change.newTextSource.length;
    const left = splitsCRLF(before, oldStart) || splitsCRLF(after, newStart);
    const right = splitsCRLF(before, oldEnd) || splitsCRLF(after, newEnd);
    if (!left && !right) continue;
    if (left) {
      oldStart--;
      newStart--;
    }
    if (right) {
      oldEnd++;
      newEnd++;
    }
    changes[i] = {
      oldStart: before.positionAt(oldStart),
      oldEnd: before.positionAt(oldEnd),
      newStart: after.positionAt(newStart),
      newEnd: after.positionAt(newEnd),
      oldTextSource: before.subtext(oldStart, oldEnd),
      newTextSource: after.subtext(newStart, newEnd),
    };
    expanded = true;
  }
  // Expansion can make two changes touch. Keep one edit per start point.
  return expanded ? patchFromChanges(changes).getChanges() : changes;
}

function fileChangesWithWholeLineEndings(text, changes) {
  const source = text instanceof PieceTree ? text : new PieceTree(text);
  const insideCRLF = (offset) => splitsCRLF(source, offset);
  if (!changes.some(({ start, end }) => insideCRLF(start) || insideCRLF(end))) return changes;

  // Buffer positions cannot address the middle of CRLF. Include the whole
  // ending and combine edits that now overlap, retaining their exact output.
  const groups = [];
  for (const change of changes) {
    const start = insideCRLF(change.start) ? change.start - 1 : change.start;
    const end = insideCRLF(change.end) ? change.end + 1 : change.end;
    const previous = groups.at(-1);
    if (previous && start < previous.end) {
      previous.end = Math.max(previous.end, end);
      previous.changes.push(change);
    } else {
      groups.push({ start, end, changes: [change] });
    }
  }
  return groups.map(({ start, end, changes: edits }) => {
    let result = new PieceTree();
    let offset = start;
    for (const edit of edits) {
      result = result.replace(result.length, result.length, source.subtext(offset, edit.start));
      result = result.replace(result.length, result.length, edit.newText);
      offset = edit.end;
    }
    result = result.replace(result.length, result.length, source.subtext(offset, end));
    return { start, end, newText: result };
  });
}

function applyFileChanges(owner, oldText, newText, changes) {
  oldText = oldText instanceof PieceTree ? oldText : new PieceTree(oldText);
  newText = newText instanceof PieceTree ? newText : new PieceTree(newText);
  const previous = new TextStore(oldText);
  const baseDigest = owner.buffer.baseTextDigest();
  if (baseDigest !== previous.baseTextDigest()) {
    // A reload may already have consumed the write. Any other baseline is an
    // unrelated external change and cannot safely be merged with these edits.
    if (baseDigest !== new TextStore(newText).baseTextDigest()) {
      owner.setFileState("conflicted");
    }
    return;
  }

  const file = owner.file;
  const filePath = owner.getPath();
  owner.emitter.emit("will-reload");
  // Reload observers may edit, retarget or destroy the buffer. Derive the
  // mappings only after their edits, and keep this write on its original file.
  if (
    owner.isDestroyed() ||
    owner.file !== file ||
    owner.getPath() !== filePath ||
    owner.buffer.baseTextDigest() !== baseDigest
  ) {
    return;
  }
  const currentText = owner.getTextSnapshot();
  if (currentText.equals(newText)) {
    owner.buffer.reset(newText);
    owner.baseTextDigestCache = null;
    owner.digestWhenLastPersisted = owner.buffer.baseTextDigest();
    owner.updateFileStateFromBuffer({ resolveStickyState: true });
    owner.emitter.emit("did-reload");
    return;
  }

  const localChanges = previous
    .diff(currentText)
    .getChanges()
    .map((change) => ({
      start: previous.characterIndexForPosition(change.oldStart),
      end: previous.characterIndexForPosition(change.oldEnd),
      newEnd: owner.buffer.characterIndexForPosition(change.newEnd),
      newText: change.newTextSource ?? new PieceTree(change.newText),
    }));
  const mapOffset = (offset, end) => {
    let low = 0;
    let high = localChanges.length;
    while (low < high) {
      const middle = (low + high) >>> 1;
      const local = localChanges[middle];
      if (local.end < offset || (local.end === offset && (!end || local.start !== local.end))) {
        low = middle + 1;
      } else {
        high = middle;
      }
    }
    const local = localChanges[low - 1];
    return local ? offset + local.newEnd - local.end : offset;
  };

  let conflicted = false;
  let localIndex = 0;
  const adoptedInsertions = new Set();
  const mappedChanges = [];
  const fileChanges = fileChangesWithWholeLineEndings(oldText, changes);
  for (let fileIndex = 0; fileIndex < fileChanges.length; fileIndex++) {
    const fileChange = fileChanges[fileIndex];
    const { start, end } = fileChange;
    const replacement =
      fileChange.newText instanceof PieceTree
        ? fileChange.newText
        : new PieceTree(fileChange.newText);
    while (
      localIndex < localChanges.length &&
      (localChanges[localIndex].end < start ||
        (localChanges[localIndex].end === start &&
          localChanges[localIndex].start !== localChanges[localIndex].end))
    ) {
      localIndex++;
    }
    if (start === end) {
      // Native diff can shift an insertion across identical adjacent text.
      // Recognize an equivalent local insertion once, even after that shift.
      const alreadyApplied = [localChanges[localIndex - 1], localChanges[localIndex]].find(
        (local) => {
          if (
            !local ||
            local.start !== local.end ||
            local.newText.length !== replacement.length ||
            adoptedInsertions.has(local)
          ) {
            return false;
          }
          const gapStart = Math.min(start, local.start);
          const gapEnd = Math.max(start, local.start);
          if (
            local.start !== start &&
            [fileChanges[fileIndex - 1], fileChanges[fileIndex + 1]].some(
              (other) => other && other.start <= gapEnd && other.end >= gapStart,
            )
          ) {
            return false;
          }
          const gap = oldText.subtext(gapStart, gapEnd);
          return local.start >= start
            ? gap
                .replace(gap.length, gap.length, local.newText)
                .equals(replacement.replace(replacement.length, replacement.length, gap))
            : local.newText
                .replace(local.newText.length, local.newText.length, gap)
                .equals(gap.replace(gap.length, gap.length, replacement));
        },
      );
      if (alreadyApplied) {
        adoptedInsertions.add(alreadyApplied);
        continue;
      }
    }
    let overlaps = false;
    let contained = true;
    for (let i = localIndex; i < localChanges.length && localChanges[i].start <= end; i++) {
      const local = localChanges[i];
      const intersects =
        start === end
          ? (local.start < start && start < local.end) ||
            (local.start === start && local.end === end)
          : local.start === local.end
            ? start < local.start && local.start < end
            : start < local.end && local.start < end;
      if (intersects) {
        overlaps = true;
        if (local.start < start || local.end > end) contained = false;
      }
    }
    const mappedStart = owner.positionForCharacterIndex(mapOffset(start, false));
    const mappedEnd = owner.positionForCharacterIndex(mapOffset(end, start !== end));
    const mappedRange = new Range(mappedStart, mappedEnd);
    if (overlaps) {
      // A user may already have made this exact replacement. Adopt the new
      // disk baseline without repeating the edit or adding an undo entry.
      if (
        start !== end &&
        contained &&
        owner.getTextSnapshotInRange(mappedRange).equals(replacement)
      ) {
        continue;
      }
      conflicted = true;
      continue;
    }
    mappedChanges.push({ range: mappedRange, text: replacement });
  }

  owner.transact(() => {
    for (let i = mappedChanges.length - 1; i >= 0; i--) {
      owner.emitWillChangeEvent();
      const { range, text } = mappedChanges[i];
      owner.applyChange(owner.buffer.prepareEdit(range, text), {
        recordHistory: true,
        origin: "reload",
      });
    }
    if (conflicted) {
      // Keep the old baseline so file observation continues to report the
      // unresolved overlap, including after undoing the propagated edits.
      owner.setFileState("conflicted");
    } else {
      const mergedText = owner.getTextSnapshot();
      owner.buffer.reset(newText);
      owner.buffer.setText(mergedText);
      owner.baseTextDigestCache = null;
      owner.digestWhenLastPersisted = owner.buffer.baseTextDigest();
      owner.updateFileStateFromBuffer({ resolveStickyState: true });
    }
  });
  owner.emitter.emit("did-reload");
}

module.exports = { applyFileChanges, diffWithWholeLineEndings };
