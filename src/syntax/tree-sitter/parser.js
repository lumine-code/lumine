const { Parser } = require("web-tree-sitter");
const runtime = require("./runtime");
const scheduler = require("./scheduler");
require("./cursor");
const { textRangeReader } = require("./node-text");
const ownTree = require("./tree");
const { sameRanges } = require("./parse-ranges");

const metadata = new WeakMap();
const BULK_EDIT_LIMIT = 128;
const LOCAL_INJECTION_EDIT_LIMIT = 512;
const LOCAL_INJECTION_EDIT_UNITS = 4096;
const LOCAL_INJECTION_EDIT_SPAN = 16 * 1024;
const LOCAL_INJECTION_MIN_UNITS = 64 * 1024;
const ASYNC_SLICE_MS = 4;
const PARSE_INPUT_UNITS = 4096;
const NODE_TEXT_UNITS = 32768;
const textInput = (text, units) =>
  typeof text.reader === "function"
    ? text.reader(units)
    : (index) => text.slice(index, index + units);
const nodeTextInput = (text) => {
  const reader = textInput(text, NODE_TEXT_UNITS);
  reader[textRangeReader] = (start, end) => text.slice(start, end);
  return reader;
};
const sourceOf = (tree) => metadata.get(tree)?.text ?? tree.input;

function endsLine(text, offset) {
  return (
    offset === text.length ||
    text.charCodeAt(offset) === 10 ||
    (text.charCodeAt(offset) === 13 && text.charCodeAt(offset + 1) === 10)
  );
}

// web-tree-sitter 0.27 retains its module-global callbacks when parsing throws.
// Keep their closure separate from the parse frame and detach every captured
// resource even on failure. A returned tree receives its own text reader.
function parseCallbacks() {
  let state = null;
  return {
    input: (index, position) => state?.input(index, position) ?? "",
    progress: (info) => state?.progress(info) ?? true,
    log: (...args) => state?.logger(...args),
    attach(next) {
      state = next;
    },
    release() {
      state = null;
    },
  };
}

function positionAt(text, index) {
  if (typeof text.positionAt === "function") return text.positionAt(index);
  let row = 0,
    start = 0;
  for (
    let next = text.indexOf("\n");
    next !== -1 && next < index;
    next = text.indexOf("\n", next + 1)
  ) {
    row++;
    start = next + 1;
  }
  return { row, column: index - start };
}

// A progress offset is in bytes, unlike the UTF-16 indices in the journal.
// Trace the prefix of this line back through sequential edits. A change can
// affect recovery in the original suffix beyond the end of the inserted text.
function interruptedEditedLine(text, edits, byteOffset) {
  let index = byteOffset / 2;
  if (!Number.isSafeInteger(index) || index < 0 || index > text.length) return false;
  let start =
    typeof text === "string" && index > 0
      ? text.lastIndexOf("\n", index - 1) + 1
      : index - positionAt(text, index).column;
  for (let i = edits.length - 1; i >= 0; i--) {
    const edit = edits[i];
    if (edit.startIndex > index) continue;
    const end = edit.newEndIndex ?? edit.startIndex + edit.newText.length;
    if (end >= start) return true;
    const delta = edit.oldEndIndex - end;
    start += delta;
    index += delta;
  }
  return false;
}

// Only a grammar that treats every printable non-space ASCII character as
// equivalent may claim that these replacements preserve the entire tree.
function sameGraphicShape(previous, text, replacements, deadline) {
  const source = metadata.get(previous)?.text;
  if (
    !source ||
    source.length !== text.length ||
    performance.now() >= deadline ||
    previous.rootNode.hasError
  )
    return false;
  const before = textInput(source, PARSE_INPUT_UNITS);
  const after = textInput(text, PARSE_INPUT_UNITS);
  let base,
    left,
    right,
    limit = 0;
  // The journal is strictly descending. Walk it forward and share bounded
  // reads across nearby replacements without scanning the gaps.
  for (let i = replacements.length - 1; i >= 0; i--) {
    const { startIndex, oldEndIndex, newEndIndex } = replacements[i];
    if (oldEndIndex !== newEndIndex) return false;
    for (let at = startIndex; at < oldEndIndex;) {
      if (at >= limit) {
        if (performance.now() >= deadline) return false;
        base = at;
        left = before(at);
        right = after(at);
        limit = base + Math.min(left.length, right.length);
        if (limit === base) return false;
      }
      const end = Math.min(oldEndIndex, limit);
      for (; at < end; at++) {
        const a = left.charCodeAt(at - base);
        const b = right.charCodeAt(at - base);
        if (a !== b && (a < 33 || a > 126 || b < 33 || b > 126)) return false;
      }
    }
  }
  return performance.now() < deadline;
}

function isBulkChange(previous, edits) {
  if (!previous) return true;
  if (edits.length >= BULK_EDIT_LIMIT) return true;
  let changed = 0;
  for (const edit of edits) {
    const newEndIndex = edit.newEndIndex ?? edit.startIndex + edit.newText.length;
    changed += edit.oldEndIndex - edit.startIndex + newEndIndex - edit.startIndex;
  }
  return changed >= 8192 && changed >= sourceOf(previous).length / 2;
}

function rangeCoverage(ranges, text) {
  const result = [];
  let endPosition;
  for (const range of ranges) {
    if (range.startIndex >= text.length || range.startIndex === range.endIndex) continue;
    const current = { ...range };
    if (current.endIndex > text.length) {
      current.endIndex = text.length;
      current.endPosition = endPosition ??= positionAt(text, text.length);
    }
    const previous = result.at(-1);
    if (
      previous &&
      previous.endIndex === current.startIndex &&
      previous.endPosition.row === current.startPosition.row &&
      previous.endPosition.column === current.startPosition.column
    ) {
      previous.endIndex = current.endIndex;
      previous.endPosition = current.endPosition;
    } else result.push(current);
  }
  return result;
}

function hasSingleExplicitRange(ranges) {
  const range = ranges?.length === 1 ? ranges[0] : null;
  // The binding preserves earlier ranges if it rejects a new range. It
  // converts these UTF-16 indices to unsigned 32-bit byte offsets.
  return Boolean(
    range &&
    Number.isSafeInteger(range.startIndex) &&
    Number.isSafeInteger(range.endIndex) &&
    range.startIndex >= 0 &&
    range.endIndex >= range.startIndex &&
    range.endIndex <= 0x7fffffff,
  );
}

function prepareLocalInjectionTree(previous, text, edits, includedRanges, deadline, signal) {
  const canContinue = () => {
    signal?.throwIfAborted();
    return performance.now() < deadline;
  };
  if (!canContinue() || previous.rootNode.hasError) return null;
  const before = previous.getIncludedRanges();
  const [range] = includedRanges;
  if (
    before.length !== 1 ||
    before[0].endIndex > sourceOf(previous).length ||
    before[0].endIndex - before[0].startIndex < LOCAL_INJECTION_MIN_UNITS ||
    range.startIndex !== before[0].startIndex ||
    range.endIndex > text.length
  )
    return null;

  let end = before[0].endIndex;
  let first = Infinity;
  let last = -Infinity;
  let changed = 0;
  for (const edit of edits) {
    if (!canContinue()) return null;
    const { startIndex, oldEndIndex, newEndIndex, startPosition, oldEndPosition, newEndPosition } =
      edit;
    if (
      !startPosition ||
      !oldEndPosition ||
      !newEndPosition ||
      !Number.isSafeInteger(startIndex) ||
      !Number.isSafeInteger(oldEndIndex) ||
      !Number.isSafeInteger(newEndIndex) ||
      startIndex <= range.startIndex ||
      oldEndIndex >= end ||
      oldEndIndex < startIndex ||
      newEndIndex < startIndex
    )
      return null;
    end += newEndIndex - oldEndIndex;
    first = Math.min(first, startIndex);
    last = Math.max(last, oldEndIndex, newEndIndex);
    changed += oldEndIndex - startIndex + newEndIndex - startIndex;
    if (changed > LOCAL_INJECTION_EDIT_UNITS || last - first > LOCAL_INJECTION_EDIT_SPAN)
      return null;
  }
  if (end !== range.endIndex || !canContinue()) return null;

  // Verify that native edit replay preserved the one explicit ownership range.
  const tree = previous.copy();
  let matches = false;
  try {
    for (const edit of edits) {
      if (!canContinue()) return null;
      tree.edit(edit);
    }
    if (!canContinue()) return null;
    tree.textCallback = nodeTextInput(text);
    const shifted = tree.getIncludedRanges();
    matches =
      canContinue() &&
      shifted.length === 1 &&
      shifted[0].startIndex === range.startIndex &&
      shifted[0].endIndex === range.endIndex &&
      shifted[0].startPosition.row === range.startPosition.row &&
      shifted[0].startPosition.column === range.startPosition.column &&
      shifted[0].endPosition.row === range.endPosition.row &&
      shifted[0].endPosition.column === range.endPosition.column;
    return matches ? tree : null;
  } catch (error) {
    runtime.observe(error);
    throw error;
  } finally {
    if (!matches && !runtime.failure) tree.delete();
  }
}

function applyEdits(tree, previous, text, edits) {
  let source = sourceOf(previous);
  const replay = edits.some((edit) => !edit.startPosition);
  for (const edit of edits) {
    const { startIndex, oldEndIndex } = edit;
    const startPosition = edit.startPosition ?? positionAt(source, startIndex);
    const oldEndPosition = edit.oldEndPosition ?? positionAt(source, oldEndIndex);
    let newEndPosition = edit.newEndPosition;
    if (!newEndPosition) {
      const { newText } = edit;
      const extent = positionAt(newText, newText.length);
      newEndPosition = {
        row: startPosition.row + extent.row,
        column: extent.row ? extent.column : startPosition.column + extent.column,
      };
    }
    tree.edit({
      startIndex,
      oldEndIndex,
      newEndIndex: edit.newEndIndex ?? startIndex + edit.newText.length,
      startPosition,
      oldEndPosition,
      newEndPosition,
    });
    // Document journals already carry coordinates. Synthetic boundary edits
    // are coordinate-neutral; only callers without coordinates need replay.
    if (replay) {
      const { newText } = edit;
      source =
        typeof source.replace === "function" && typeof source !== "string"
          ? source.replace(startIndex, oldEndIndex, newText)
          : source.slice(0, startIndex) + newText + source.slice(oldEndIndex);
    }
  }
  tree.textCallback = nodeTextInput(text);
  return tree;
}

// Tree-sitter stores the source reader on the tree. Resolve it and the
// publication metadata on the receiving view so a retained node or cursor
// keeps its own revision even when two views share the same native tree.
// No descriptor on the native tree may close over a view or its source.
const deferredReader = Symbol("deferredReader");
const snapshotProperties = {
  textCallback: {
    enumerable: true,
    get() {
      const state = metadata.get(this);
      if (state.reader === deferredReader) state.reader = nodeTextInput(state.text);
      return state.reader;
    },
    set(reader) {
      metadata.get(this).reader = reader;
    },
  },
  input: {
    get() {
      const { text } = metadata.get(this);
      return typeof text === "string" ? text : text.toString();
    },
  },
  revision: {
    get() {
      return metadata.get(this).revision;
    },
  },
  incremental: {
    get() {
      return metadata.get(this).incremental;
    },
  },
  changedRangesBaseRevision: {
    get() {
      return metadata.get(this).changedRangesBaseRevision;
    },
  },
  changedRanges: {
    get() {
      return metadata.get(this).changedRanges;
    },
  },
  edit: {
    value() {
      throw new Error("Cannot edit a published syntax tree; copy it first");
    },
  },
  delete: {
    value() {
      throw new Error("Published syntax trees follow their consumers' lifetimes");
    },
  },
};

const noChanges = Object.freeze([]);

function snapshot(state) {
  const view = state.owner.view();
  metadata.set(view, state);
  return view;
}

function publish(
  tree,
  text,
  revision,
  incremental,
  singleExplicitRange,
  changedRanges = noChanges,
  changedRangesBaseRevision = null,
) {
  const ranges = changedRanges.length
    ? Object.freeze(
        changedRanges.map((range) =>
          Object.freeze({
            ...range,
            startPosition: Object.freeze({ ...range.startPosition }),
            endPosition: Object.freeze({ ...range.endPosition }),
          }),
        ),
      )
    : noChanges;
  const reader = nodeTextInput(text);
  Object.defineProperties(tree, snapshotProperties);
  return snapshot({
    owner: ownTree(tree),
    text,
    revision,
    reader,
    incremental,
    singleExplicitRange,
    changedRanges: ranges,
    changedRangesBaseRevision,
  });
}

// Owns a private editable tree and a resumable WASM parse. Published trees
// remain valid for consumers holding nodes or cursors from older revisions.
class TreeSitterParser {
  static sourceForTree(tree) {
    return metadata.get(tree)?.text ?? null;
  }
  // Speculative documents own a new tree handle and revision while sharing the
  // immutable text backing. Parsing still copies this handle before editing it.
  static copySnapshot(tree, revision) {
    return publish(
      tree.copy(),
      sourceOf(tree),
      revision,
      false,
      metadata.get(tree)?.singleExplicitRange,
    );
  }

  static reuseAsciiGraphics(previous, text, revision, replacements, deadline) {
    if (!sameGraphicShape(previous, text, replacements, deadline)) return null;
    // Keep distinct tree handles and readers. A query may inspect the new
    // characters even though the structure did not change.
    return publish(
      previous.copy(),
      text,
      revision,
      false,
      metadata.get(previous).singleExplicitRange,
    );
  }

  static get bulkEditLimit() {
    return BULK_EDIT_LIMIT;
  }

  constructor(language) {
    this.language = language;
    this.parser = new Parser().setLanguage(language);
    this.pending = null;
    this.closed = false;
    this.running = false;
    this.executing = false;
    this.disposed = false;
    this.logger = null;
  }

  static isBulkChange(previous, edits) {
    return isBulkChange(previous, edits);
  }

  static prepareTree(previous, text, { edits = [] } = {}) {
    const tree = previous.copy();
    try {
      return applyEdits(tree, previous, text, edits);
    } catch (error) {
      runtime.observe(error);
      if (!runtime.failure) tree.delete();
      throw error;
    }
  }

  // An opted-in grammar guarantees that changing only the tail of this
  // field cannot change its production or the scanner state at the newline.
  // Keep the first character and the preceding dot outside the edit.
  static reuseMember({ previous, text, edits, revision }, ranges, policy, comparison = null) {
    if (
      !previous ||
      !edits.length ||
      (edits.length !== 1 && !comparison) ||
      typeof policy.parent !== "string" ||
      typeof policy.field !== "string" ||
      !Array.isArray(policy.reserved)
    )
      return null;
    const { startIndex, oldEndIndex } = edits[0];
    const newEndIndex = edits.at(-1).newEndIndex;
    if (comparison) {
      let end = startIndex;
      for (const edit of edits) {
        if (edit.startIndex !== end || edit.oldEndIndex !== end || edit.newEndIndex <= end)
          return null;
        end = edit.newEndIndex;
      }
    }
    const source = sourceOf(previous);
    if (
      startIndex < 2 ||
      oldEndIndex - startIndex > 256 ||
      newEndIndex - startIndex > 256 ||
      !endsLine(text, newEndIndex) ||
      !endsLine(source, oldEndIndex)
    )
      return null;
    const root = previous.rootNode;
    if (root.hasError) return null;
    const leaf = root.descendantForIndex(startIndex - 1);
    if (
      leaf?.type !== "identifier" ||
      leaf.grammarType !== "identifier" ||
      leaf.childCount ||
      leaf.endIndex !== oldEndIndex ||
      leaf.startIndex >= startIndex ||
      leaf.startIndex < 1 ||
      Math.max(oldEndIndex, newEndIndex) - leaf.startIndex > 256 ||
      source.charCodeAt(leaf.startIndex - 1) !== ".".charCodeAt(0)
    )
      return null;
    const parent = leaf.parent;
    if (parent?.type !== policy.parent || parent.childForFieldName(policy.field)?.id !== leaf.id)
      return null;
    const before = source.slice(leaf.startIndex, oldEndIndex);
    const after = text.slice(leaf.startIndex, newEndIndex);
    if (
      !/^[A-Za-z_][A-Za-z_0-9]*$/.test(before) ||
      !/^[A-Za-z_][A-Za-z_0-9]*$/.test(after) ||
      policy.reserved.includes(before) ||
      policy.reserved.includes(after)
    )
      return null;

    // Native edit replay moves all subsequent coordinates, including
    // included ranges. Never modify a tree retained by an earlier reader.
    const tree = this.prepareTree(previous, text, { edits });
    let verified = false;
    let baseline;
    try {
      const updated = tree.rootNode.descendantForIndex(startIndex - 1);
      if (
        updated?.startIndex !== leaf.startIndex ||
        updated.endIndex !== newEndIndex ||
        !sameRanges(tree.getIncludedRanges(), ranges)
      )
        return null;
      if (comparison) baseline = this.prepareTree(comparison.previous, text, comparison);
      const changed = baseline ? baseline.getChangedRanges(tree) : [];
      verified = true;
      return publish(
        tree,
        text,
        revision,
        true,
        ranges?.length === 1,
        changed,
        (comparison?.previous ?? previous).revision,
      );
    } finally {
      if (!runtime.failure) baseline?.delete();
      if (!verified && !runtime.failure) tree.delete();
    }
  }

  static reuseSnapshot(previous, text, { edits = [], includedRanges, revision = 0 } = {}) {
    if (!metadata.has(previous) || !includedRanges?.length || isBulkChange(previous, edits))
      return null;
    const { owner, text: previousText } = metadata.get(previous);
    const before = owner.ranges ?? previous.getIncludedRanges();
    if (before.length !== includedRanges.length) return null;
    const shift = includedRanges[0].startPosition.row - before[0].startPosition.row;
    for (let i = 0; i < before.length; i++) {
      const a = before[i],
        b = includedRanges[i];
      if (
        a.endIndex > previousText.length ||
        b.endIndex > text.length ||
        b.startPosition.row - a.startPosition.row !== shift ||
        b.endPosition.row - a.endPosition.row !== shift ||
        a.startPosition.column !== b.startPosition.column ||
        a.endPosition.column !== b.endPosition.column ||
        previousText.slice(a.startIndex, a.endIndex) !== text.slice(b.startIndex, b.endIndex)
      )
        return null;
      const first = previousText.charCodeAt(a.startIndex),
        last = previousText.charCodeAt(a.endIndex - 1);
      if (
        (first >= 0xdc00 && first <= 0xdfff) ||
        (last >= 0xd800 && last <= 0xdbff) ||
        (first === 0xfeff && (a.startIndex === 0) !== (b.startIndex === 0))
      )
        return null;
    }
    // The full content and UTF-16 boundaries were checked above. A
    // continuous journal strictly after the last included range cannot
    // move any point in this tree. Boundary touches still use native edit
    // replay, as do edits that temporarily shifted a range and moved it back.
    const end = before.at(-1).endIndex;
    if (
      edits.length &&
      edits.every((edit) => edit.startIndex > end) &&
      sameRanges(before, includedRanges)
    ) {
      // Cache only a single native range. Most of these small layers are
      // offscreen, so defer their piece-tree reader until the first read.
      if (before.length === 1) owner.ranges = before;
      return snapshot({
        owner,
        text,
        revision,
        reader: deferredReader,
        incremental: true,
        singleExplicitRange: before.length === 1,
        changedRanges: noChanges,
        changedRangesBaseRevision: previous.revision,
      });
    }
    const tree = this.prepareTree(previous, text, { edits });
    const shifted = tree.getIncludedRanges();
    if (!sameRanges(shifted, includedRanges)) {
      tree.delete();
      return null;
    }
    return publish(tree, text, revision, true, shifted.length === 1, [], previous.revision);
  }

  begin(text, options) {
    return runtime.run(options.runtimeContext, () => this.beginCurrent(text, options));
  }

  beginCurrent(text, options) {
    runtime.assertHealthy();
    if (this.closed) throw new Error("Parser is closed");
    const {
      previous = null,
      edits = [],
      revision = 0,
      includedRanges,
      comparison,
      allowLocalInjectionReuse = false,
    } = options;
    if (this.pending) {
      const job = this.pending;
      if (
        job.text === text &&
        job.previous === previous &&
        (job.edits === edits || (!job.edits.length && !edits.length)) &&
        job.revision === revision &&
        job.includedRanges === includedRanges &&
        job.comparison === comparison &&
        job.allowLocalInjectionReuse === allowLocalInjectionReuse
      )
        return job;
      this.resetPending();
    }
    if (
      comparison != null &&
      (comparison.previous?.language !== this.language || !metadata.has(comparison.previous))
    ) {
      throw new TypeError("Comparison requires a published tree of the parser's language");
    }
    const reusable = previous?.language === this.language && metadata.has(previous);
    const incremental = reusable && !isBulkChange(previous, edits);
    const oldTree = incremental ? TreeSitterParser.prepareTree(previous, text, { edits }) : null;
    this.pending = {
      text,
      input: textInput(text, PARSE_INPUT_UNITS),
      previous,
      edits,
      revision,
      includedRanges,
      comparison,
      allowLocalInjectionReuse,
      prepareLocalInjection:
        reusable &&
        !incremental &&
        allowLocalInjectionReuse &&
        edits.length >= BULK_EDIT_LIMIT &&
        edits.length <= LOCAL_INJECTION_EDIT_LIMIT &&
        includedRanges?.length === 1 &&
        metadata.get(previous)?.singleExplicitRange === true,
      oldTree,
      incremental,
      runtimeContext: options.runtimeContext,
    };
    if (incremental && options.preparedMove) {
      // Re-enter at the same point as a completed slice. The ordinary
      // comparison against the live edited tree still owns changed ranges.
      this.pending.parsedTree = options.preparedMove.copy();
      this.pending.singleExplicitRange = hasSingleExplicitRange(includedRanges);
    }
    return this.pending;
  }

  step(job, deadline, signal) {
    return runtime.run(job.runtimeContext, () => this.stepCurrent(job, deadline, signal));
  }

  stepCurrent(job, deadline, signal) {
    signal?.throwIfAborted();
    if (job.prepareLocalInjection) {
      if (performance.now() >= deadline) return null;
      // Attempt the optional seed only once, within the admitted slice. A
      // synchronous full parse can still fall back immediately if it expires.
      job.prepareLocalInjection = false;
      const seedDeadline =
        deadline === Infinity ? scheduler.deadline(ASYNC_SLICE_MS * 1000) : deadline;
      job.oldTree = prepareLocalInjectionTree(
        job.previous,
        job.text,
        job.edits,
        job.includedRanges,
        seedDeadline,
        signal,
      );
      signal?.throwIfAborted();
      if (performance.now() >= deadline) return null;
    }
    const confirming = job.confirmRecovery;
    let pauseOffset;
    let tree = confirming ? null : job.parsedTree;
    if (!tree) {
      // Resumption keeps the same input callback, but it owns the source only
      // while the native call is executing.
      const callbacks = (job.callbacks ??= parseCallbacks());
      const slice = runtime.beginParseSlice(job.runtimeContext);
      callbacks.attach({
        input: job.input,
        progress: (info) => {
          if (this.closed || signal?.aborted || runtime.shouldStopParse(slice)) return true;
          if (performance.now() < deadline) return false;
          pauseOffset = info?.currentOffset;
          const retry = job.checkpointRetry;
          if (retry && !retry.advanced && pauseOffset === retry.offset) {
            // Stopping the retry at the very same byte recreates the same
            // ambiguous recovery state. Allow one native progress interval
            // to cross it. Cancellation and resource limits always win.
            retry.advanced = true;
            return false;
          }
          return true;
        },
        logger: this.logger,
      });
      this.executing = true;
      try {
        if (this.logger) this.parser.setLogger(callbacks.log);
        const singleExplicitRange = hasSingleExplicitRange(job.includedRanges);
        tree = this.parser.parse(callbacks.input, job.oldTree, {
          includedRanges: job.includedRanges,
          progressCallback: callbacks.progress,
        });
        runtime.endParseSlice(slice, { throwOnLimit: !this.closed && !signal?.aborted });
        if (tree) {
          job.singleExplicitRange = singleExplicitRange;
          tree.textCallback = nodeTextInput(job.text);
        }
      } catch (error) {
        runtime.endParseSlice(slice, { throwOnLimit: false });
        runtime.observe(error);
        if (tree && !runtime.failure) {
          tree.delete();
          tree = null;
        }
        throw error;
      } finally {
        callbacks.release();
        if (!runtime.failure) this.parser.setLogger(this.logger);
        this.executing = false;
        if (this.closed) {
          if (!runtime.failure) tree?.delete();
          this.dispose();
        }
      }
    }
    if (this.closed) return null;
    if (signal?.aborted) {
      if (tree !== job.parsedTree) tree?.delete();
      signal.throwIfAborted();
    }
    if (confirming) {
      job.confirmRecovery = false;
      if (tree) {
        job.parsedTree.delete();
      } else {
        // The confirmation ran out of budget. Discard its partial native
        // state and keep the already complete tree without another attempt.
        this.parser.reset();
        tree = job.parsedTree;
      }
      job.parsedTree = null;
    }
    if (!tree) {
      job.suspended = true;
      if (job.oldTree && !job.resumeSafetyChecked) {
        job.resumeSafetyChecked = true;
        // Parse-boundary hints partition the same source into adjacent ranges.
        // Compare their union, clipped at EOF, so changing those hints does not
        // turn a local edit in a large paragraph into a complete reparse.
        const before = rangeCoverage(job.oldTree.getIncludedRanges(), job.text);
        const after = rangeCoverage(this.parser.getIncludedRanges(), job.text);
        const originalRanges = job.previous.getIncludedRanges();
        const unrestricted =
          job.includedRanges == null &&
          originalRanges.length === 1 &&
          originalRanges[0].startIndex === 0 &&
          originalRanges[0].endIndex > sourceOf(job.previous).length;
        if ((!sameRanges(before, after) && !unrestricted) || job.previous.rootNode.hasError) {
          // The 0.27.2 runtime clears included-range differences when resuming
          // an incremental parse. It can then reuse an old subtree over newly
          // included source. Keep the fast path if the first slice completes;
          // otherwise restart this changed-range job fresh and resume normally.
          // Resuming from a tree with existing errors can also change error
          // recovery depending on the slice boundary. Fresh resumable parsing
          // avoids carrying those recovery states into the next slice.
          // An unrestricted tree edited at offset zero moves its sentinel's
          // start too. That is an ordinary recorded source edit, not a change
          // to included language ownership; it can keep incremental reuse.
          this.parser.reset();
          job.suspended = false;
          job.oldTree.delete();
          job.oldTree = null;
          job.incremental = false;
        }
      }
      if (
        job.oldTree &&
        job.comparison &&
        !job.checkpointRetry &&
        interruptedEditedLine(job.text, job.edits, pauseOffset)
      ) {
        // Even a clean checkpoint can enter ambiguous recovery on the edited
        // line. Restart once from the same private seed in the next slice.
        // Other suspensions resume normally, including on the second attempt.
        this.parser.reset();
        job.checkpointRetry = { offset: pauseOffset, advanced: false };
        job.suspended = false;
      }
      return null;
    }
    // Even a fresh parse can take a different recovery path after a yield
    // (e.g. Python's print statement versus a call). For a single input chunk
    // give it one clean slice, preserving both the deadline and the original
    // result until the replacement finishes. Never replay a valid parse.
    if (
      job.suspended &&
      !confirming &&
      !job.oldTree &&
      job.text.length <= PARSE_INPUT_UNITS &&
      tree.rootNode.hasError
    ) {
      job.suspended = false;
      job.parsedTree = tree;
      job.confirmRecovery = true;
      return deadline === Infinity ? this.stepCurrent(job, deadline, signal) : null;
    }
    if (performance.now() >= deadline) {
      job.parsedTree = tree;
      return null;
    }
    job.parsedTree = null;
    let comparisonTree;
    try {
      // Prepare a separate presentation base only after parsing completes.
      // Cancelled jobs never copy it, and resumption retains the same choice.
      let baseRevision = null;
      // Local bulk reuse reduces parsing work. The mode still applies its
      // full bulk invalidation without a changed-range comparison.
      if (job.incremental && job.comparison !== null) {
        comparisonTree =
          job.comparison === undefined
            ? job.oldTree
            : TreeSitterParser.prepareTree(job.comparison.previous, job.text, job.comparison);
        baseRevision = (job.comparison?.previous ?? job.previous).revision;
      }
      const changed = comparisonTree ? comparisonTree.getChangedRanges(tree) : [];
      return publish(
        tree,
        job.text,
        job.revision,
        job.incremental,
        job.singleExplicitRange,
        changed,
        baseRevision,
      );
    } catch (error) {
      runtime.observe(error);
      if (!runtime.failure) tree.delete();
      throw error;
    } finally {
      if (!runtime.failure) {
        if (comparisonTree && comparisonTree !== job.oldTree) comparisonTree.delete();
        job.oldTree?.delete();
      }
      this.pending = null;
    }
  }

  parseSync(text, options = {}) {
    if (this.running) throw new Error("Parser already has an active parse");
    this.running = true;
    try {
      return this.step(this.begin(text, options), Infinity, options.signal);
    } catch (error) {
      this.resetPending();
      throw error;
    } finally {
      this.running = false;
    }
  }

  tryParseSync(text, options = {}) {
    if (this.running) throw new Error("Parser already has an active parse");
    this.running = true;
    const deadline = options.deadline ?? performance.now() + (options.timeoutMicros ?? 5000) / 1000;
    try {
      if (performance.now() >= deadline) return null;
      return this.step(this.begin(text, options), deadline, options.signal);
    } catch (error) {
      this.resetPending();
      throw error;
    } finally {
      this.running = false;
    }
  }

  async parse(text, options = {}) {
    if (this.running) throw new Error("Parser already has an active parse");
    this.running = true;
    try {
      const job = this.begin(text, options);
      return await scheduler.runSlices(
        (allowance) => {
          if (this.closed) return { done: true, value: null };
          options.signal?.throwIfAborted();
          const deadline = Math.min(allowance, options.deadlineForSlice?.() ?? Infinity);
          if (performance.now() >= deadline) return { done: false };
          const tree = this.step(job, deadline, options.signal);
          return { done: Boolean(tree) || this.closed, value: this.closed ? null : tree };
        },
        {
          signal: options.signal,
          priority: options.priority,
          timeoutMicros: ASYNC_SLICE_MS * 1000,
        },
      );
    } catch (error) {
      this.resetPending();
      throw error;
    } finally {
      this.running = false;
    }
  }

  reset() {
    if (this.running)
      throw new Error("Cannot reset an active parse; cancel it or close the parser");
    this.resetPending();
  }

  resetPending() {
    if (runtime.failure) {
      this.pending = null;
      return;
    }
    if (!this.disposed) this.parser.reset();
    this.pending?.oldTree?.delete();
    this.pending?.parsedTree?.delete();
    this.pending = null;
  }

  getLogger() {
    return this.closed ? null : this.logger;
  }

  setLogger(logger) {
    if (this.running || this.closed)
      throw new Error("Cannot change the logger of an active or closed parser");
    this.parser.setLogger(logger);
    this.logger = this.parser.getLogger();
    return this;
  }

  dispose() {
    if (this.disposed) return;
    this.resetPending();
    if (!runtime.failure) {
      this.parser.delete();
      this.parser.setLogger(null);
    }
    this.logger = null;
    this.disposed = true;
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    if (!this.executing) this.dispose();
  }
}

module.exports = TreeSitterParser;
