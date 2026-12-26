const { Emitter, CompositeDisposable, Disposable } = require("@lumine-code/event-kit");
const File = require("./buffer-file");
const { watchFile } = require("../platform/file-watch/file-watch");
const diff = require("diff");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const timers = require("node:timers");
const TextStore = require("./text-store");
const { INLINE_TEXT_LIMIT, serializeText, deserializeText } = require("./serialized-text");
const { TextPatch, PieceTree, TextChangeMap } = require("../text/model/text-model");
const {
  normalizeLineEndings: normalizeTextSourceLineEndings,
  rangeIsBlank,
} = require("../text/text-source");
const { idleDisposals } = require("../base/idle-disposal-queue");
const Point = require("../text/point");
const Range = require("../text/range");
const { newlineRegex } = require("../text/line-endings");
const DefaultHistoryProvider = require("./history-provider");
const NullLanguageMode = require("../syntax/null-language-mode");
const Marker = require("./markers/marker");
const MarkerLayer = require("./markers/marker-layer");
const DisplayLayer = require("./display/display-layer");
const {
  spliceArray,
  patchFromChanges,
  compactPatchChanges,
  normalizePatchChanges,
  debounce,
} = require("./text-changes");
const { traverse, traversal } = require("../text/point-arithmetic");
const Grim = require("@lumine-code/grim");
const { scanInRange, collectReplacements } = require("./search/text-buffer-search");
const { SaveCancelledError } = require("./save-errors");
const { confirmSave, sameSavePath } = require("./save-confirmation");

const LARGE_SPARSE_DISPLAY_ROW_SPAN = 32768;
const MIN_UNCHANGED_DISPLAY_ROWS_PER_CHANGED_ROW = 16;
const MIN_TRACKERS_FOR_EDIT_INDEX = 8;
const validatedRanges = Symbol("validated independent ranges");
const preparedDiff = Symbol("prepared diff");
const MAX_EDIT_COMPARISON_STRING_UNITS = 8192;
const MIN_INDEPENDENT_EDITS = 64;
const BLANK_ROW_READ_UNITS = 4096;

const LARGE_FILE_READ_BYTES = 8 * 1024 * 1024;
const WATCH_START_BUDGET_MS = 12;

function isHorizontalBlankRowRange(source, start, end) {
  if (end - start <= BLANK_ROW_READ_UNITS) return false;
  if (source.charCodeAt(end - 1) === 10) {
    end--;
    if (source.charCodeAt(end - 1) === 13) end--;
  }
  return source.trailingHorizontalWhitespace(start, end) === end - start;
}

function isBlankRowRange(source, start, end) {
  // The tree summarizes spaces and tabs. Other whitespace still needs a text scan.
  return (
    start === end ||
    isHorizontalBlankRowRange(source, start, end) ||
    rangeIsBlank(source, start, end)
  );
}

function textExtent(text) {
  if (text instanceof PieceTree) return Point.fromObject(text.positionAt(text.length));
  let row = 0,
    last = -1;
  for (let index = text.indexOf("\n"); index >= 0; index = text.indexOf("\n", index + 1)) {
    row++;
    last = index;
  }
  return new Point(row, text.length - last - 1);
}

function textChangesOnlyPatch(patch) {
  if (!patch || patch.getChangeCount() === 0) return patch;
  // A file load can invert an edit and rollback into an identical replacement.
  // Applying that replacement to marker layers would still move their ranges.
  const changes = patch.getChanges();
  const textChanges = changes.filter((change) =>
    change.oldTextSource && change.newTextSource
      ? !change.oldTextSource.equals(change.newTextSource)
      : change.oldText !== change.newText,
  );
  return textChanges.length === changes.length ? patch : patchFromChanges(textChanges);
}

// Patch geometry can address the physical boundary between CR and LF. Editor
// points clip that boundary, so retain its code unit when reading patch data.
function indexForPatchPoint(buffer, point) {
  const clipped = buffer.clipPosition(point);
  return buffer.characterIndexForPosition(clipped) + point.column - clipped.column;
}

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

function changeOrigin(origins) {
  if (origins.size === 0) return "edit";
  return origins.size === 1 ? origins.values().next().value : "mixed";
}

function lazyEventValue(read) {
  let value;
  const set = (next) => {
    value = next;
    read = null;
  };
  return {
    enumerable: true,
    configurable: true,
    get() {
      if (read) set(read());
      return value;
    },
    set,
  };
}

function immutableTransaction({ origin, changes }) {
  const normalized = normalizePatchChanges(changes);
  for (const change of normalized) {
    change.oldRange.freeze();
    change.newRange.freeze();
    Object.freeze(change);
  }
  return Object.freeze({ origin, changes: Object.freeze(normalized) });
}

/**
 * @public
 * @status extended
 *
 * A mutable text container with undo/redo support and the ability to
 * annotate logical regions in the text.
 *
 * ## Observing Changes
 *
 * You can observe changes in a {@link TextBuffer} using methods like {@link #onDidChange},
 * {@link #onDidStopChanging}, and {@link #getChangesSinceCheckpoint}. These methods report
 * aggregated buffer updates as arrays of change objects containing the following
 * fields: `oldRange`, `newRange`, `oldText`, and `newText`. The `oldText`,
 * `newText`, and `newRange` fields are self-explanatory, but the interpretation
 * of `oldRange` is more nuanced:
 *
 * The reported `oldRange` is the range of the replaced text in the original
 * contents of the buffer *irrespective of the spatial impact of any other
 * reported change*. So, for example, if you wanted to apply all the changes made
 * in a transaction to a clone of the observed buffer, the easiest approach would
 * be to apply the changes in reverse:
 *
 * ```js
 * buffer1.onDidChange(({changes}) => {
 *   for (const {oldRange, newText} of changes.reverse()) {
 *     buffer2.setTextInRange(oldRange, newText)
 *   }
 * })
 * ```
 *
 * If you needed to apply the changes in the forwards order, you would need to
 * incorporate the impact of preceding changes into the range passed to
 * {@link #setTextInRange}, as follows:
 *
 * ```js
 * buffer1.onDidChange(({changes}) => {
 *   for (const {oldRange, newRange, newText} of changes) {
 *     const rangeToReplace = Range(
 *       newRange.start,
 *       newRange.start.traverse(oldRange.getExtent())
 *     )
 *     buffer2.setTextInRange(rangeToReplace, newText)
 *   }
 * })
 * ```
 */
class TextBuffer {
  // During recovery the store loads the current disk text for comparison.
  // That is not necessarily the revision the user's draft was based on.
  #recoveredBaseDigest;

  /**
   * @category Construction
   */

  /**
   * @public
   * @status public
   *
   * Create a new buffer with the given params.
   *
   * function Object() { [native code] }
   *
   * @param {Object|String} [params] - or `String` of text
   * @param {String} [params.text] - The initial `String` text of the buffer.
   * @param {String} [params.filePath] - The initial backing path; the constructor does not load its contents.
   * @param {String} [params.encoding=utf8] - The initial character encoding.
   * @param {String|null} [params.preferredLineEnding=null] - Preferred line ending for inserted text, or null to derive it from the buffer.
   * @param {Number} [params.maxUndoEntries] - Maximum undo history size; defaults to the buffer limit.
   */
  constructor(params) {
    if (params == null) params = {};

    this.refcount = 0;
    this.fileWatchClient = params.fileWatchClient;
    this.file = null;
    this.pathRevision = 0;
    this.indexedPath = undefined;
    this.fileSubscriptions = null;
    this.nativeFileWatcher = null;
    this.fileWatchClosedForMove = null;
    this.oldFileSubscriptions = null;
    this.emitter = new Emitter();
    this.changesSinceLastStoppedChangingEvent = [];
    this.changesSinceLastDidChangeTextEvent = [];
    this.changeOriginsSinceLastDidChangeTextEvent = new Set();
    this.transactionsSinceLastStoppedChangingEvent = [];
    this.id = crypto.randomBytes(16).toString("hex");
    this.buffer = new TextStore(typeof params === "string" ? params : params.text || "");
    this._textRevision = 0;
    this.debouncedEmitDidStopChangingEvent = debounce(
      this.emitDidStopChangingEvent.bind(this),
      this.stoppedChangingDelay,
    );
    this.maxUndoEntries = params.maxUndoEntries ?? this.defaultMaxUndoEntries;
    this.setHistoryProvider(new DefaultHistoryProvider(this));
    this.languageMode = new NullLanguageMode({ buffer: this });
    this.nextMarkerLayerId = 0;
    this.nextDisplayLayerId = 0;
    this.defaultMarkerLayer = new MarkerLayer(this, String(this.nextMarkerLayerId++));
    this.displayLayers = {};
    this.markerLayers = {};
    this.markerLayers[this.defaultMarkerLayer.id] = this.defaultMarkerLayer;
    this.markerLayersWithPendingUpdateEvents = new Set();
    this.selectionsMarkerLayerIds = new Set();
    this.nextMarkerId = 1;
    this.outstandingSaveCount = 0;
    this.saveRequestSequence = 0;
    this.lastWrittenSaveRequest = 0;
    this.saveWriteDone = null;
    this.failedSaveRecovery = null;
    this.prepareSaveRecovery = null;
    this.projectWrites = null;
    this.saveConfirmation = null;
    this.saveConfirmationDecision = "ask";
    this.pendingConfirmedSave = null;
    this.loadCount = 0;
    this.cachedHasAstral = null;
    this._emittedWillChangeEvent = false;

    // File state is deliberately independent of the text store's dirty bit.
    // Conflict and removal remain visible until a disk operation reconciles
    // them, even if undo happens to return the text to its saved base.
    this.fileState = this.buffer.getLength() > 0 ? "modified" : "unmodified";
    this.fileOperationGeneration = 0;
    this.lossyRead = null;
    this.lossyBackingFile = null;
    this.baseEncoding = null;

    // Whether a buffer has ever had a backing file, whether or not it exists
    // now.
    this.didHaveFileOnDisk = false;

    this.fileWatchOperationDepth = 0;
    this.explicitReloadDepth = 0;
    this.pendingFileLoads = 0;
    this.fileLoadWaiters = [];
    this.pendingFileReconcile = false;

    this.setEncoding(params.encoding);
    this.setPreferredLineEnding(params.preferredLineEnding);

    this.loaded = false;
    this.destroyed = false;
    this.transactCallDepth = 0;
    this.transactionCompletionCallbacks = null;
    this.markerUpdateBatchDepth = 0;
    this.digestWhenLastPersisted = false;

    if (params.filePath) {
      this.setPath(params.filePath);
    }
    if (params.saveConfirmation != null) this.setSaveConfirmation(params.saveConfirmation);
  }

  toString() {
    return `<TextBuffer ${this.id}>`;
  }

  /**
   * @public
   * @status public
   *
   * Create a new buffer backed by the given file path.
   *
   * @param {String|Object} source - Either a `String` path to a local file or (experimentally) a file `Object` as described by the {@link #setFile} method.
   * @param {Object} [params] - An `Object` with the following properties:
   * @param {String} [params.encoding] - The file's encoding.
   * @param {Boolean} [params.mustExist=false] - Reject a missing path instead of creating an empty buffer.
   * @param {AbortSignal} [params.signal] - Cancel the initial read and discard its unpublished buffer.
   * @returns {Promise<TextBuffer>} Resolves to the buffer when the operation completes.
   */
  static async load(source, params) {
    const signal = params?.signal;
    signal?.throwIfAborted();
    const buffer = new TextBuffer(params);
    const observed = typeof source === "string" && params?.initialFileSize != null;
    const readAhead = observed && params.initialFileSize >= LARGE_FILE_READ_BYTES;
    try {
      if (observed) {
        buffer.#setFile(new File(source), params.initialFileSize >= 0);
        if (readAhead && buffer.nativeFileWatcher) {
          await buffer.#startWatchedRead();
          signal?.throwIfAborted();
        }
      } else if (typeof source === "string") {
        buffer.setPath(source);
      } else {
        buffer.setFile(source);
      }
      await buffer.load({
        clearHistory: true,
        internal: true,
        mustExist: params?.mustExist,
        signal,
        observed,
        readAhead,
      });
      signal?.throwIfAborted();
      return buffer;
    } catch (error) {
      buffer.destroy();
      throw error;
    }
  }

  // If the watcher is already armed when we open the stream, this read
  // covers the startup race. Later events still request a fresh check.
  // Never wait on a stalled watcher or skip its eventual reconciliation.
  async #startWatchedRead() {
    let timer;
    try {
      const armed = await Promise.race([
        this.fileWatchStartPromise.then(
          () => true,
          () => false,
        ),
        new Promise((resolve) => {
          timer = timers.setTimeout(resolve, WATCH_START_BUDGET_MS, false);
        }),
      ]);
      if (armed) this.pendingFileReconcile = false;
    } finally {
      timers.clearTimeout(timer);
    }
  }

  /**
   * @public
   * @status public
   *
   * Create a new buffer backed by the given file path. For better
   * performance, use {@link TextBuffer.load} instead.
   *
   * @param {String} filePath - The `String` file path.
   * @param {Object} [params] - An `Object` with the following properties:
   * @param {String} [params.encoding] - The file's encoding.
   * @param {Boolean} [params.mustExist=false] - Reject a missing path instead of creating an empty buffer.
   * @returns {TextBuffer} instance.
   */
  static loadSync(filePath, params) {
    const buffer = new TextBuffer(params);
    buffer.setPath(filePath);
    try {
      buffer.loadSync({ internal: true, mustExist: params && params.mustExist });
    } catch (e) {
      buffer.destroy();
      throw e;
    }
    return buffer;
  }

  /**
   * @public
   * @status experimental
   *
   * Create an immutable text snapshot from a string, an existing snapshot or
   * the segmented LumineText value returned by portable session capture.
   * Existing immutable roots are reused; segmented input is validated and
   * joined without materializing a document string or creating a live buffer.
   * @param {String|Object} [value] - Text or serialized snapshot; defaults to empty text.
   * @returns {Object} An immutable snapshot supporting chunks, subtext and source-coordinate reads.
   */
  static createTextSnapshot(value = "") {
    return typeof value === "string" ? new PieceTree(value) : PieceTree.deserializeSnapshot(value);
  }

  /**
   * @public
   * @status public
   *
   * Restore a {@link TextBuffer} based on an earlier state created using
   * the `TextBuffer.serialize` method.
   *
   * @param {Object} params - An `Object` returned from `TextBuffer.serialize`
   * @returns {Promise<TextBuffer|undefined>} Resolves to the restored buffer, or undefined when the serialized version is incompatible.
   */
  static async deserialize(params) {
    if (params.version && params.version !== TextBuffer.version) return;

    params = { ...params };
    delete params.load;
    const textSnapshot = params.textSnapshot == null ? null : deserializeText(params.textSnapshot);
    if (textSnapshot) params.text = textSnapshot;

    let buffer;
    let fileContentsChanged = false;
    if (params.filePath) {
      // `text` is the serialized in-memory contents of a dirty file-backed
      // buffer, not its saved base. Load the actual base (or an empty missing
      // path) first, then apply the serialized text in the branches below.
      buffer = await TextBuffer.load(params.filePath, { ...params, text: "" });
      const fileExists = fs.existsSync(params.filePath);
      const persistedBaseMatchesDisk =
        fileExists && buffer.digestWhenLastPersisted === params.digestWhenLastPersisted;
      const serializedState = params.fileState || "unmodified";
      const hadBackingFile =
        params.digestWhenLastPersisted !== false ||
        serializedState === "removed" ||
        serializedState === "conflicted";
      const serializedDirty = serializedState !== "unmodified";

      if (persistedBaseMatchesDisk && serializedState === "modified") {
        const changes = params.outstandingChanges;
        buffer.buffer.deserializeChanges(
          typeof changes === "string" ? Buffer.from(changes, "base64") : changes,
        );
        buffer._textRevision++;
      }

      if (!fileExists) {
        if (serializedDirty && params.text != null) {
          buffer.buffer.setText(params.text);
          buffer._textRevision++;
        }
        fileContentsChanged = hadBackingFile && !textSnapshot;
        if (hadBackingFile) {
          buffer.didHaveFileOnDisk = true;
          if (serializedDirty && params.text != null)
            buffer.#recoveredBaseDigest = params.digestWhenLastPersisted ?? false;
          buffer.setFileState("removed");
        } else {
          buffer.updateFileStateFromBuffer({ resolveStickyState: true });
        }
      } else if (persistedBaseMatchesDisk) {
        if (
          (serializedState === "conflicted" || serializedState === "removed") &&
          params.text != null
        ) {
          buffer.buffer.setText(params.text);
          buffer._textRevision++;
        }
        buffer.setFileState(buffer.deriveFileStateFromBuffer());
      } else if (serializedDirty && params.text != null) {
        buffer.buffer.setText(params.text);
        buffer._textRevision++;
        // The recovered in-memory snapshot still has exactly the contents its
        // undo stack and markers describe, even when the disk base changed.
        fileContentsChanged = !textSnapshot;
        buffer.#recoveredBaseDigest = params.digestWhenLastPersisted ?? false;
        buffer.setFileState("conflicted");
      } else {
        fileContentsChanged = true;
        buffer.setFileState("unmodified");
      }
    } else {
      buffer = new TextBuffer(params);
    }

    // A recovered edit may still contain replacement text from its old
    // backing bytes, even if a fresh read of the path now succeeds.
    if (params.lossyRead && (!params.filePath || params.fileState !== "unmodified")) {
      buffer.lossyRead = params.lossyRead;
    }
    if (params.filePath && params.fileState !== "unmodified" && params.lossyRead === null) {
      // Recovered edits come from the serialized snapshot or patch. A new
      // problem in the file on disk does not make those edits lossy.
      if (buffer.lossyRead) {
        buffer.lossyBackingFile = { ...buffer.lossyRead, file: buffer.file };
        buffer.lossyRead = null;
      }
    }

    buffer.id = params.id;
    buffer.preferredLineEnding = params.preferredLineEnding;
    buffer.nextMarkerId = params.nextMarkerId;
    buffer.nextMarkerLayerId = params.nextMarkerLayerId;
    buffer.nextDisplayLayerId = params.nextDisplayLayerId;
    buffer.historyProvider.deserialize(fileContentsChanged ? {} : params.history, buffer);

    const foldMarkerLayerIds = new Set(
      Object.values(params.displayLayers || {}).map(({ foldsMarkerLayerId }) =>
        String(foldsMarkerLayerId),
      ),
    );

    for (const layerId in params.markerLayers) {
      let layerState = params.markerLayers[layerId];
      if (fileContentsChanged && foldMarkerLayerIds.has(String(layerId))) {
        // A fold is meaningful only for the exact file contents it described.
        // Clipping it can hide unrelated text after an external rewrite.
        layerState = { ...layerState, markersById: {} };
      }
      let layer;
      if (layerId === params.defaultMarkerLayerId) {
        buffer.defaultMarkerLayer.id = layerId;
        buffer.defaultMarkerLayer.deserialize(layerState);
        layer = buffer.defaultMarkerLayer;
      } else {
        layer = MarkerLayer.deserialize(buffer, layerState);
      }
      buffer.markerLayers[layerId] = layer;
    }

    for (const layerId in params.displayLayers) {
      const layerState = params.displayLayers[layerId];
      buffer.displayLayers[layerId] = DisplayLayer.deserialize(buffer, layerState);
    }

    return buffer;
  }

  // Returns a `String` representing a unique identifier for this {@link TextBuffer}.
  getId() {
    return this.id;
  }

  /**
   * @public
   * @status extended
   *
   * Capture this buffer's state for restoration with {@link TextBuffer.deserialize}.
   *
   * @param {Object} [options] - Serialization options.
   * @param {Boolean} [options.markerLayers=true] - Include persistent marker layers.
   * @param {Boolean} [options.history=true] - Include undo and redo history.
   * @param {Boolean} [options.textSnapshots=false] - Keep immutable text roots for the session store. Other callers receive segmented text for large payloads; stream their JSON instead of constructing one document-sized string.
   * @returns {Object} State accepted by {@link TextBuffer.deserialize}.
   * @category Serialization
   */

  serialize(options) {
    if (options == null) options = {};
    if (options.markerLayers == null) options.markerLayers = true;
    if (options.history == null) options.history = true;

    const markerLayers = {};
    if (options.markerLayers) {
      for (const id in this.markerLayers) {
        const layer = this.markerLayers[id];
        if (layer.persistent) {
          markerLayers[id] = layer.serialize();
        }
      }
    }

    const displayLayers = {};
    for (const id in this.displayLayers) {
      const layer = this.displayLayers[id];
      displayLayers[id] = layer.serialize();
    }

    let history = {};
    if (options.history) {
      history = this.historyProvider.serialize(options);
    }

    const result = {
      id: this.getId(),
      version: TextBuffer.version,
      defaultMarkerLayerId: this.defaultMarkerLayer.id,
      markerLayers,
      displayLayers,
      nextMarkerLayerId: this.nextMarkerLayerId,
      nextDisplayLayerId: this.nextDisplayLayerId,
      history,
      encoding: this.getEncoding(),
      preferredLineEnding: this.preferredLineEnding,
      nextMarkerId: this.nextMarkerId,
    };
    const saveConfirmation = this.getSaveConfirmation();
    if (saveConfirmation) result.saveConfirmation = saveConfirmation;
    result.lossyRead = this.lossyRead && { ...this.lossyRead };

    const filePath = this.getPath();
    if (filePath) {
      if (this.baseTextDigestCache == null) this.baseTextDigestCache = this.buffer.baseTextDigest();
      result.filePath = filePath;
      result.digestWhenLastPersisted = this.#recoveredBaseDigest ?? this.digestWhenLastPersisted;
      // Session snapshots pass through JSON; keep binary patches out of its byte-array form.
      const changes = this.buffer.serializeChanges(options);
      result.outstandingChanges = Buffer.isBuffer(changes) ? changes.toString("base64") : changes;
      result.fileState = this.fileState;
      if (this.fileState !== "unmodified") {
        if (options.textSnapshots || this.getLength() > INLINE_TEXT_LIMIT)
          result.textSnapshot = serializeText(this.getTextSnapshot(), options.textSnapshots);
        else result.text = this.getText();
      }
    } else {
      if (options.textSnapshots || this.getLength() > INLINE_TEXT_LIMIT)
        result.textSnapshot = serializeText(this.getTextSnapshot(), options.textSnapshots);
      else result.text = this.getText();
      result.fileState = this.fileState;
    }

    return result;
  }

  /**
   * @category Event Subscription
   */

  /**
   * @public
   * @status public
   *
   * Invoke the given callback synchronously _before_ the content of the
   * buffer changes.
   *
   * Because observers are invoked synchronously, it's important not to perform
   * any expensive operations via this method.
   * Observers may read the document but must not edit it, undo, or redo.
   * Reentrant edits belong in post-transaction notifications instead.
   *
   * @param {Function} callback - to be called when the buffer changes.
   * @returns {Disposable} on which `.dispose()` can be called to unsubscribe.
   */
  onWillChange(callback) {
    return this.emitter.on("will-change", callback);
  }

  /**
   * @public
   * @status public
   *
   * Invoke the given callback synchronously when a transaction
   * finishes with a list of all the changes in the transaction.
   *
   * @param {Function} callback - to be called when a transaction in which textual changes occurred is completed.
   * @param {Object} callback.event - with the following keys:
   * @param {String} callback.event.origin - `edit` for editor and API mutations, `undo` or `redo` for history replay, `reload` for text loaded from the backing file, or `mixed` when a transaction contains more than one origin. `edit` includes programmatic changes and does not prove that a key was pressed.
   * @param {Range} callback.event.oldRange - The smallest combined {@link Range} containing all of the old text.
   * @param {Range} callback.event.newRange - The smallest combined {@link Range} containing all of the new text.
   * @param {Array<Object>} callback.event.changes - of `Objects` summarizing the aggregated changes that occurred during the transaction. See *Working With Aggregated Changes* in the description of the {@link TextBuffer} class for details.
   * @param {Range} callback.event.changes[].oldRange - The {@link Range} of the deleted text in the contents of the buffer as it existed *before* the batch of changes reported by this event.
   * @param {Range} callback.event.changes[].newRange - The {@link Range} of the inserted text in the current contents of the buffer.
   * @param {String} callback.event.changes[].oldText - A `String` representing the deleted text.
   * @param {String} callback.event.changes[].newText - A `String` representing the inserted text.
   * @returns {Disposable} on which `.dispose()` can be called to unsubscribe.
   */
  onDidChange(callback) {
    return this.emitter.on("did-change-text", callback);
  }

  /**
   * @public
   * @status public
   *
   * Invoke the callback synchronously at the end of a transaction with its
   * individual edits in application order, before the consolidated change event.
   * Each edit uses the coordinates of the buffer immediately before and after
   * that edit. Edits that cancel each other still appear, allowing external
   * range snapshots to follow every applied edit.
   *
   * @param {Function} callback - Receives an object containing a `changes` array
   * of immutable edits with `oldRange`, `newRange`, `oldText`, `newText`,
   * `startIndex`, `oldEndIndex`, and `newEndIndex`. Indices and columns count
   * UTF-16 code units. `beforeRevision` and `afterRevision` identify the text
   * states surrounding the batch; compare them with {@link #getTextRevision}.
   * `isCurrent()` returns false after the buffer advances beyond this batch.
   * `origin` identifies the batch as `edit`, `undo`, `redo`, `reload`, or `mixed`;
   * each individual edit also carries its own `origin`.
   * @returns {Disposable} Subscription to the applied edit batches.
   */
  onDidApplyChanges(callback) {
    return this.emitter.on("did-apply-changes", callback);
  }

  /**
   * @public
   * @status public
   *
   * Subscribe to aggregated buffer changes; an alias of {@link #onDidChange}.
   * @param {Function} callback - Called when tokenization completes.
   * @returns {Disposable} Subscription to the same change events as {@link #onDidChange}.
   */
  onDidChangeText(callback) {
    return this.onDidChange(callback);
  }

  /**
   * @public
   * @status public
   *
   * Invoke the given callback asynchronously following one or more
   * changes after {@link #getStoppedChangingDelay} milliseconds elapse without an
   * additional change.
   *
   * This method can be used to perform potentially expensive operations that
   * don't need to be performed synchronously. If you need to run your callback
   * synchronously, use {@link #onDidChange} instead.
   *
   * @param {Function} callback - to be called when the buffer stops changing.
   * @param {Object} callback.event - with the following keys:
   * @param {String} callback.event.origin - `edit`, `undo`, `redo`, `reload`, or `mixed`, covering all transactions in this idle interval. `mixed` means that more than one origin occurred.
   * @param {Array} callback.event.transactions - Immutable transaction snapshots in application order, each containing `origin` and `changes`. Their ranges use the coordinates of their own transaction. Use these for reactions to the latest edit rather than treating the combined diff as user input.
   * @param {Array<Object>} callback.event.changes - An `Array` containing `Objects` summarizing the aggregated changes. See *Working With Aggregated Changes* in the description of the {@link TextBuffer} class for details.
   * @param {Range} callback.event.changes[].oldRange - The {@link Range} of the deleted text in the contents of the buffer as it existed *before* the batch of changes reported by this event.
   * @param {Range} callback.event.changes[].newRange - The {@link Range} of the inserted text in the current contents of the buffer.
   * @param {String} callback.event.changes[].oldText - A `String` representing the deleted text.
   * @param {String} callback.event.changes[].newText - A `String` representing the inserted text.
   * @returns {Disposable} on which `.dispose()` can be called to unsubscribe.
   */
  onDidStopChanging(callback) {
    return this.emitter.on("did-stop-changing", callback);
  }

  /**
   * @public
   * @status public
   *
   * Invoke the given callback when the value of {@link #getFileState} changes.
   *
   * @param {Function} callback - to be called with the new state string from {@link #getFileState}.
   * @returns {Disposable} on which `.dispose()` can be called to unsubscribe.
   */
  onDidChangeFileState(callback) {
    return this.emitter.on("did-change-file-state", callback);
  }

  /**
   * @public
   * @status public
   *
   * Invoke the given callback when all marker `::onDidChange`
   * observers have been notified following a change to the buffer.
   *
   * The order of events following a buffer change is as follows:
   *
   * * The text of the buffer is changed
   * * All markers are updated accordingly, but their `::onDidChange` observers
   *   are not notified.
   * * `TextBuffer::onDidChange` observers are notified.
   * * `Marker::onDidChange` observers are notified.
   * * `TextBuffer::onDidUpdateMarkers` observers are notified.
   *
   * Basically, this method gives you a way to take action after both a buffer
   * change and all associated marker changes.
   *
   * @param {Function} callback - to be called after markers are updated.
   * @returns {Disposable} on which `.dispose()` can be called to unsubscribe.
   */
  onDidUpdateMarkers(callback) {
    return this.emitter.on("did-update-markers", callback);
  }

  /**
   * @public
   * @status public
   *
   * Invoke the given callback when a marker is created.
   *
   * @param {Function} callback - to be called when a marker is created.
   * @param {Marker} callback.marker - that was created.
   * @returns {Disposable} on which `.dispose()` can be called to unsubscribe.
   */
  onDidCreateMarker(callback) {
    return this.emitter.on("did-create-marker", callback);
  }

  /**
   * @public
   * @status public
   *
   * Invoke the given callback when the value of {@link #getPath} changes.
   *
   * @param {Function} callback - to be called when the path changes.
   * @param {String|undefined} callback.path - representing the buffer's current path on disk.
   * @returns {Disposable} on which `.dispose()` can be called to unsubscribe.
   */
  onDidChangePath(callback) {
    return this.emitter.on("did-change-path", callback);
  }

  // Keep the project and workspace indexes current before a path, language or
  // file-state observer can open another document. No public event is implied
  // until the backing store has finished its transition.
  onDidUpdatePath(callback) {
    return this.emitter.on("did-update-path", callback);
  }

  // Path identity changes independently of text revisions, including a move
  // away and back to the same spelling while a save is in flight.
  updatePathIndex() {
    const current = this.getPath();
    if (current === this.indexedPath) return;
    this.indexedPath = current;
    this.pathRevision++;
    this.emitter.emit("did-update-path", current);
  }

  /**
   * @public
   * @status public
   *
   * Invoke the given callback when the value of {@link #getEncoding} changes.
   *
   * @param {Function} callback - to be called when the encoding changes.
   * @param {String} callback.encoding - character set encoding of the buffer.
   * @returns {Disposable} on which `.dispose()` can be called to unsubscribe.
   */
  onDidChangeEncoding(callback) {
    return this.emitter.on("did-change-encoding", callback);
  }

  /**
   * @public
   * @status public
   *
   * Invoke the given callback before the buffer is saved to disk.
   *
   * @param {Function} callback - A hook that runs before the buffer is saved. The save waits for each hook to succeed. A thrown exception or rejected promise aborts the save.
   * @returns {Disposable} on which `.dispose()` can be called to unsubscribe.
   */
  onWillSave(callback) {
    return this.emitter.on("will-save", callback);
  }

  /**
   * @public
   * @status public
   *
   * Invoke the given callback after the buffer is saved to disk.
   *
   * @param {Function} callback - to be called after the buffer is saved.
   * @param {Object} callback.event - with the following keys:
   * @param {String} callback.event.path - The path to which the buffer was saved.
   * @param {Boolean} [callback.event.autoSave] - Present and `true` when the save was marked as automatic.
   * @returns {Disposable} on which `.dispose()` can be called to unsubscribe.
   */
  onDidSave(callback) {
    return this.emitter.on("did-save", callback);
  }

  /**
   * @public
   * @status public
   *
   * Invoke the given callback before the buffer is reloaded from the
   * contents of its file on disk.
   *
   * @param {Function} callback - to be called before the buffer is reloaded.
   * @returns {Disposable} on which `.dispose()` can be called to unsubscribe.
   */
  onWillReload(callback) {
    return this.emitter.on("will-reload", callback);
  }

  /**
   * @public
   * @status public
   *
   * Invoke the given callback after the buffer is reloaded from the
   * contents of its file on disk.
   *
   * @param {Function} callback - to be called after the buffer is reloaded.
   * @returns {Disposable} on which `.dispose()` can be called to unsubscribe.
   */
  onDidReload(callback) {
    return this.emitter.on("did-reload", callback);
  }

  /**
   * @public
   * @status public
   *
   * Invoke the given callback when the buffer is destroyed.
   *
   * @param {Function} callback - to be called when the buffer is destroyed.
   * @returns {Disposable} on which `.dispose()` can be called to unsubscribe.
   */
  onDidDestroy(callback) {
    return this.emitter.on("did-destroy", callback);
  }

  /**
   * @public
   * @status public
   *
   * Invoke the given callback when there is an error in watching the
   * file.
   *
   * @param {Function} callback - callback
   * @param {Object} callback.errorObject
   * @param {Object} callback.errorObject.error - the error object
   * @param {Function} callback.errorObject.handle - call this to indicate you have handled the error. The error will not be thrown if this function is called.
   * @returns {Disposable} on which `.dispose()` can be called to unsubscribe.
   */
  onWillThrowWatchError(callback) {
    return this.emitter.on("will-throw-watch-error", callback);
  }

  /**
   * @public
   * @status public
   *
   * Get the number of milliseconds that will elapse without a change
   * before {@link #onDidStopChanging} observers are invoked following a change.
   *
   * @returns {Number}
   * @category Configuration
   */
  getStoppedChangingDelay() {
    return this.stoppedChangingDelay;
  }

  /**
   * @category File Details
   */

  /**
   * @public
   * @status public
   *
   * Get the buffer's mutually exclusive persistence state.
   *
   * `"unmodified"` matches the saved base, `"modified"` has local changes,
   * `"conflicted"` has diverged from its backing file, and `"removed"` has lost
   * its backing file.
   *
   * @returns {String} `"unmodified"`, `"modified"`, `"conflicted"`, or `"removed"`.
   */
  getFileState() {
    return this.fileState;
  }

  /**
   * @public
   * @status public
   *
   * Get the path of the associated file.
   *
   * @returns {String|undefined} The backing path, or undefined when the buffer has no backing file.
   */
  getPath() {
    return this.file ? this.file.getPath() : undefined;
  }

  /**
   * @public
   * @status extended
   *
   * Get the revision of this buffer's backing path.
   * @returns {Number} A buffer-local revision that changes before observers
   *   receive a change to the backing path. Saving to the same path keeps it.
   */
  getPathRevision() {
    if (this.relocatingFile) this.updatePathIndex();
    return this.pathRevision;
  }

  /**
   * @public
   * @status public
   *
   * Set the path for the buffer's associated file.
   *
   * @param {String|null} filePath - A `String` representing the new file path
   */
  setPath(filePath) {
    if (filePath === this.getPath()) return;
    return this.setFile(filePath && new File(filePath));
  }

  /** @private */
  getFileMovePath() {
    return this.file instanceof File || typeof this.file?.setPath === "function"
      ? this.getPath()
      : null;
  }

  /** @private */
  async relocateFile(filePath) {
    const file = this.file;
    if (!file || this.destroyed || filePath === file.getPath()) return;
    if (file instanceof File) return this.setPath(filePath);
    if (typeof file.setPath !== "function") {
      throw new Error("This data source does not support filesystem relocation");
    }
    const previousPath = file.getPath();
    this.fileOperationGeneration++;
    this.loadCount++;
    this.relocatingFile = file;
    try {
      this.emitter.emit("did-update-path", previousPath);
      const relocation = file.setPath(filePath);
      if (!this.destroyed && this.file === file) this.updatePathIndex();
      await relocation;
    } finally {
      try {
        if (!this.destroyed && this.file === file) {
          this.updatePathIndex();
          this.subscribeToFile();
          if (file.getPath() !== previousPath) {
            this.fileRelocationNotice = { file, path: file.getPath() };
            this.emitter.emit("did-change-path", file.getPath());
          }
        }
      } finally {
        if (this.relocatingFile === file) {
          this.relocatingFile = null;
          this.emitter.emit("did-update-path", this.indexedPath);
        }
      }
    }
  }

  /**
   * @public
   * @status experimental
   *
   * Set a custom `File` object as the buffer's backing store.
   *
   * @param {Object|null} file - An `Object` with the following properties:
   * @param {Function} file.getPath - A `Function` that returns the `String` path to the file.
   * @param {Function} [file.setPath] - A `Function` that retargets this same data source, optionally returning a Promise. Supplying it opts into editor-initiated filesystem moves; without it, the provider owns relocation.
   * @param {Function} file.createReadStream - A `Function` that returns a `Readable` stream that can be used to load the file's content.
   * @param {Function} file.createWriteStream - A `Function` that returns a `Writable` stream that can be used to save content to the file.
   * @param {Function} file.existsSync - A `Function` that returns a `Boolean`, true if the file exists, false otherwise.
   * @param {Function} [file.onDidChange] - A `Function` that invokes its callback argument when the file changes. The method should return a `Disposable` that can be used to prevent further calls to the callback.
   * @param {Function} [file.onDidDelete] - A `Function` that invokes its callback argument when the file is deleted. The method should return a `Disposable` that can be used to prevent further calls to the callback.
   * @param {Function} [file.onDidRename] - A `Function` that invokes its callback argument when the file is renamed. The method should return a `Disposable` that can be used to prevent further calls to the callback.
   */
  setFile(file) {
    return this.#setFile(file);
  }

  #setFile(file, existed) {
    if (!this.file && !file) return;
    if (file === this.file) return;

    if (!sameSavePath(this.getPath(), file?.getPath())) {
      this.pendingConfirmedSave?.cancel();
      this.saveConfirmation = null;
      this.saveConfirmationDecision = "ask";
    }

    const hadFile = Boolean(this.file);
    this.fileOperationGeneration++;
    this.loadCount++;
    this.file = file;
    this.updatePathIndex();
    // A new File object represents a new backing path. Do not carry the old
    // path's deletion history into it, even when the new path does not exist.
    this.didHaveFileOnDisk = existed ?? false;
    if (existed == null) this.updateDidHaveFileOnDisk();
    this.fileRelocationNotice = null;
    if (this.file && !this.destroyed) {
      if (typeof this.file.setEncoding === "function") {
        this.file.setEncoding(this.getEncoding());
      }
      this.subscribeToFile();
    } else {
      this.fileSubscriptions?.dispose();
      this.oldFileSubscriptions?.dispose();
      this.fileSubscriptions = null;
      this.oldFileSubscriptions = null;
      this.nativeFileWatcher = null;
      this.usesNativeFileWatch = false;
      this.reconcileWatchedFile = null;
      this.fileWatchStartPromise = Promise.resolve();
    }

    if (!this.file) {
      this.updateFileStateFromBuffer({ resolveStickyState: true });
    } else if (hadFile) {
      if (this.didHaveFileOnDisk) {
        if (this.#recoveredBaseDigest !== undefined) this.setFileState("conflicted");
        else this.updateFileStateFromBuffer({ resolveStickyState: true });
      } else {
        // A buffer retargeted to a path that has never existed is an unsaved
        // document, not a removed instance of its previous backing file.
        this.setFileState("modified");
      }
    }

    this.emitter.emit("did-change-path", this.getPath());
  }

  /**
   * @public
   * @status public
   *
   * Sets the character set encoding for this buffer.
   *
   * @param {String} encoding - The `String` encoding to use (default: 'utf8').
   */
  setEncoding(encoding = "utf8") {
    if (encoding === this.getEncoding()) return;

    this.encoding = encoding;
    if (this.file) {
      this.fileOperationGeneration++;
      if (typeof this.file.setEncoding === "function") {
        this.file.setEncoding(encoding);
      }
      this.emitter.emit("did-change-encoding", encoding);
      if (this.fileState === "unmodified") {
        this.load({ clearHistory: true, internal: true });
      }
    } else {
      this.emitter.emit("did-change-encoding", encoding);
    }
  }

  /**
   * @public
   * @status public
   *
   * Get the character encoding used by this buffer.
   *
   * @returns {String} encoding of this buffer.
   */
  getEncoding() {
    return this.encoding || (this.file && this.file.getEncoding());
  }

  /**
   * @public
   * @status public
   *
   * Tell whether decoding errors prevent overwriting the backing file.
   * If only the version on disk is affected, saving to another file is allowed.
   * Detection covers UTF-8, UTF-16 and the legacy encodings offered in the editor.
   *
   * @returns {Boolean} Whether saving is blocked by decoding errors.
   */
  hasDecodingErrors() {
    return (
      this.lossyRead !== null ||
      (this.lossyBackingFile !== null &&
        (this.lossyBackingFile.file === this.file ||
          sameSavePath(this.lossyBackingFile.path, this.getPath())))
    );
  }

  /**
   * @public
   * @status public
   *
   * Reread the backing file with an explicitly chosen encoding. This replaces
   * the current text and clears its edit history. Confirm discarding any local
   * edits before calling.
   *
   * @param {String} encoding - Encoding to use when decoding the source.
   *   Use `utf16le` or `utf16be` to preserve byte order on save.
   *   The generic `utf16` choice detects byte order when reading and writes little-endian.
   * @param {Object} [options]
   * @param {AbortSignal} [options.signal] - Cancels an unfinished reread.
   * @returns {Promise<TextBuffer|undefined>} Resolves to this buffer if the read commits.
   */
  async reopenWithEncoding(encoding, { signal } = {}) {
    if (typeof encoding !== "string" || !encoding) throw new TypeError("An encoding is required");
    if (!this.file || this.destroyed || this.outstandingSaveCount > 0 || signal?.aborted) return;
    return this.reloadFromSource({
      encoding,
      signal,
      textRevision: this.getTextRevision(),
      clearHistory: true,
      discardChanges: true,
      mustExist: true,
    });
  }

  setPreferredLineEnding(preferredLineEnding = null) {
    this.preferredLineEnding = preferredLineEnding;
  }

  getPreferredLineEnding() {
    return this.preferredLineEnding;
  }

  /**
   * @public
   * @status public
   *
   * Get the path of the associated file.
   *
   * @returns {String|undefined} The backing path, or undefined when the buffer has no backing file.
   */
  getUri() {
    return this.getPath();
  }

  // Get the basename of the associated file.
  //
  // The basename is the name portion of the file's path, without the containing
  // directories.
  //
  // Returns a `String`.
  getBaseName() {
    return this.file && this.file.getBaseName();
  }

  /**
   * @category Reading Text
   */

  /**
   * @public
   * @status public
   *
   * Determine whether the buffer is empty.
   *
   * @returns {Boolean}
   */
  isEmpty() {
    return this.buffer.getLength() === 0;
  }

  /**
   * @public
   * @status public
   *
   * Get the entire text of the buffer. Avoid using this unless you know that the
   * buffer's text is reasonably short.
   *
   * @returns {String}
   */
  getText() {
    if (this.cachedText == null) this.cachedText = this.buffer.getText();
    return this.cachedText;
  }

  /**
   * @public
   * @status extended
   *
   * Check a full-text allocation budget without reading or copying the text.
   * The runtime's maximum string length remains an upper bound even when the
   * supplied budget is larger. Use snapshots and chunk readers for other work.
   *
   * @param {Number} [maxLength=Infinity] - Maximum UTF-16 units to materialize.
   * @returns {Boolean} Whether this document fits both limits.
   * @category Reading Text
   */
  canMaterializeText(maxLength = Infinity) {
    return this.getTextSnapshot().canMaterialize(maxLength);
  }

  /**
   * @public
   * @status extended
   *
   * Capture immutable text without copying the document. The snapshot remains
   * valid after edits, undo and buffer destruction. Its read interface exposes
   * `length`, `lineCount`, `slice(start, end)`, `charCodeAt(index)`, `chunks()`,
   * `lines(startRow, endRow)`, `lineReader()`, `positionAt(index)` and `offsetAt(point)`.
   * `subtext(start, end)` captures a shared subrange; `replace(start, end, text)`
   * returns a new snapshot, accepting a string or another snapshot. Neither
   * operation mutates the captured text or materializes the whole document.
   * `mapChunks(mapper, {cache, signal, isCurrent})` asynchronously transforms
   * bounded chunks with cooperative yields. A cache is a WeakMap owned by one
   * pure context-free mapper; unchanged branches are reused across revisions.
   * The mapper receives a string and synchronously returns a string or snapshot.
   * It must preserve its own semantics across arbitrary chunk boundaries.
   * `commonPrefixLength(other, limit)` and `commonSuffixLength(other, limit)`
   * compare UTF-16 units exactly while skipping shared immutable branches.
   * The default limit is the shorter snapshot's length.
   * A line reader returns a row-to-text function with efficient sequential reads
   * and indexed jumps; requests outside the snapshot return `undefined`.
   * Offsets count UTF-16 units; line iteration strips LF/CRLF and uses an
   * exclusive end row. Explicit string reads materialize only their range.
   * Read {@link #getTextRevision} alongside the snapshot when preparing an
   * asynchronous edit plan, then pass that revision when applying the plan.
   * @returns {Object} An immutable text snapshot with indexed and sequential readers.
   * @category Reading Text
   */
  getTextSnapshot() {
    return this.buffer.getTextSnapshot();
  }

  /**
   * @public
   * @status extended
   *
   * Capture a clipped buffer range as immutable shared text without creating a
   * string. Snapshot offsets and row positions are relative to the range start.
   * Pass the snapshot to {@link #setTextInRange}, {@link #insert} or {@link #append}
   * to copy text of any size with normal change events and undo history.
   * @param {Range|Array|Object} range - The buffer range to capture.
   * @returns {Object} An immutable text snapshot with the interface of {@link #getTextSnapshot}.
   * @category Reading Text
   */
  getTextSnapshotInRange(range) {
    const clipped = this.clipRange(range);
    const source = this.getTextSnapshot();
    return source.subtext(source.offsetAt(clipped.start), source.offsetAt(clipped.end));
  }

  /**
   * @public
   * @status extended
   *
   * Run a read-only analysis in this buffer's syntax owner. The request survives
   * closing one editor split and is cancelled by text, grammar or buffer disposal.
   * @param {String} modulePath - Absolute path to the analysis module.
   * @param {String} method - Named export to execute with a syntax context.
   * @param {*} params - Serializable analysis parameters.
   * @param {Object} [options] - Optional signal and streamed-data consumer.
   * @returns {Promise<*>} Data, or null when analysis is unavailable, disabled by None, or the captured revision is invalidated.
   */
  analyzeSyntax(modulePath, method, params, options) {
    return require("../syntax/buffer-syntax-analysis")(this, modulePath, method, params, options);
  }

  /**
   * @public
   * @status extended
   *
   * Identify the current settled syntax without exposing parser objects.
   * Compare tokens by identity; null means syntax is pending or unavailable.
   * @returns {Object|null} An opaque immutable token for revision-bound caches.
   */
  getSyntaxSnapshotToken() {
    const mode = this.getLanguageMode();
    if (
      this.isDestroyed() ||
      mode.destroyed ||
      mode.publicationPending ||
      mode.syntaxAvailability?.available === false
    )
      return null;
    const revision = this.getTextRevision();
    const path = this.getPath();
    const generation = mode.getSyntaxGeneration?.() ?? mode.presentation?.generation ?? 0;
    const previous = this.syntaxSnapshotToken;
    if (
      previous?.mode === mode &&
      previous.revision === revision &&
      previous.generation === generation &&
      previous.path === path
    )
      return previous.token;
    const token = Object.freeze({});
    this.syntaxSnapshotToken = { mode, revision, generation, path, token };
    return token;
  }

  /**
   * @public
   * @status public
   *
   * Get the revision of the current text state. Revisions increase before
   * change observers read the new text, including undo, redo and file loads.
   * A revision identifies a state of this buffer, not an undo entry or byte offset.
   *
   * @returns {Number} Monotonically increasing text revision for this buffer.
   */
  getTextRevision() {
    return this._textRevision;
  }

  getCharacterAtPosition(position) {
    return this.buffer.getCharacterAtPosition(Point.fromObject(position));
  }

  /**
   * @public
   * @status public
   *
   * Get the text in a range.
   *
   * @param {Range|Array|Object} range - A {@link Range}
   * @returns {String}
   */
  getTextInRange(range) {
    return this.buffer.getTextInRange(Range.fromObject(range));
  }

  /**
   * @public
   * @status public
   *
   * Measure the text returned by {@link #getTextInRange} without reading it.
   * @param {Range|Array|Object} range - Buffer range, clipped to the document.
   * @returns {Number} Length in UTF-16 code units, including both units of CRLF.
   */
  getTextLengthInRange(range) {
    const { start, end } = Range.fromObject(range);
    return Math.max(0, this.characterIndexForPosition(end) - this.characterIndexForPosition(start));
  }

  /**
   * @public
   * @status public
   *
   * Get the text of all lines in the buffer, without their line endings.
   *
   * @returns {Array<String>} The buffer lines, excluding line endings.
   */
  getLines() {
    return this.buffer.getLines();
  }

  /**
   * @public
   * @status public
   *
   * Get the text of the last line of the buffer, without its line
   * ending.
   *
   * @returns {String}
   */
  getLastLine() {
    return this.lineForRow(this.getLastRow());
  }

  /**
   * @public
   * @status public
   *
   * Get the text of the line at the given 0-indexed row, without its
   * line ending.
   *
   * @param {Number} row - A `Number` representing the row.
   * @returns {String}
   */
  lineForRow(row) {
    return this.buffer.lineForRow(row);
  }

  /**
   * @public
   * @status public
   *
   * Get the line ending for the given 0-indexed row.
   *
   * @param {Number} row - A `Number` indicating the row.
   * @returns {String} The returned newline is represented as a literal string: `'\n'`, `'\r\n'`, or `''` for the last line of the buffer, which doesn't end in a newline.
   */
  lineEndingForRow(row) {
    return this.buffer.lineEndingForRow(row);
  }

  /**
   * @public
   * @status experimental
   *
   * Reads persistent tree metadata in constant time. A lone CR is ordinary text.
   *
   * @returns {Set<string>} LF and/or CRLF endings currently present in the buffer.
   */
  getLineEndings() {
    return this.buffer.getLineEndings();
  }

  /**
   * @public
   * @status public
   *
   * Get the length of the line for the given 0-indexed row, without its
   * line ending.
   *
   * @param {Number} row - A `Number` indicating the row.
   * @returns {Number}
   */
  lineLengthForRow(row) {
    return this.buffer.lineLengthForRow(row);
  }

  /**
   * @public
   * @status public
   *
   * Determine if the given row contains only whitespace.
   *
   * @param {Number} row - A `Number` representing a 0-indexed row.
   * @returns {Boolean}
   */
  isRowBlank(row) {
    const source = this.getTextSnapshot();
    if (!Number.isInteger(row) || row < 0 || row >= source.lineCount) return false;
    const end = row + 1 < source.lineCount ? source.lineStart(row + 1) : source.length;
    return isBlankRowRange(source, source.lineStart(row), end);
  }

  /**
   * @public
   * @status public
   *
   * Given a row, find the first preceding row that's not blank.
   *
   * @param {Number} startRow - A `Number` identifying the row to start checking at.
   * @returns {Number|null} The preceding non-blank row, or null when none exists.
   */
  previousNonBlankRow(startRow) {
    const source = this.getTextSnapshot();
    const firstRow = Math.min(startRow, source.lineCount - 1) - 1;
    if (!Number.isInteger(firstRow) || firstRow < 0) return null;
    let end = source.lineStart(firstRow + 1);
    for (let row = firstRow; row >= 0; row--) {
      const start = source.lineStart(row);
      if (!isBlankRowRange(source, start, end)) return row;
      end = start;
    }
    return null;
  }

  /**
   * @public
   * @status public
   *
   * Given a row, find the next row that's not blank.
   *
   * @param {Number} startRow - A `Number` identifying the row to start checking at.
   * @returns {Number|null} The next non-blank row, or null when none exists.
   */
  nextNonBlankRow(startRow) {
    const source = this.getTextSnapshot();
    if (!Number.isInteger(startRow) || startRow >= source.lineCount - 1) return null;
    const firstRow = Math.max(0, startRow + 1);
    const read = source.reader(BLANK_ROW_READ_UNITS);
    let offset = source.lineStart(firstRow);
    let probeOffset =
      source.maxLineSpan > BLANK_ROW_READ_UNITS ? offset + BLANK_ROW_READ_UNITS : Infinity;
    while (offset < source.length) {
      const part = read(offset);
      const match = part.search(/\S/);
      if (match !== -1) return source.positionAt(offset + match).row;
      offset += part.length;
      if (offset >= probeOffset) {
        // Check the remaining whitespace run at most once per long row.
        const { row } = source.positionAt(offset);
        const end = row + 1 < source.lineCount ? source.lineStart(row + 1) : source.length;
        probeOffset = Math.max(end, offset + BLANK_ROW_READ_UNITS);
        if (isHorizontalBlankRowRange(source, offset, end)) offset = end;
      }
    }
    return null;
  }

  /**
   * @public
   * @status extended
   *
   * Determine whether the buffer contains Unicode surrogate pairs.
   *
   * @returns {Boolean} Whether the buffer contains astral-plane Unicode characters encoded as surrogate pairs.
   */
  hasAstral() {
    if (this.cachedHasAstral !== null) {
      return this.cachedHasAstral;
    } else {
      this.cachedHasAstral = this.buffer.hasAstral();
      return this.cachedHasAstral;
    }
  }

  /**
   * @category Mutating Text
   */

  /**
   * @public
   * @status public
   *
   * Replace the entire contents of the buffer with the given text.
   *
   * @param {String} text - A `String`
   * @returns {Range} spanning the new buffer contents.
   */
  setText(text) {
    return this.setTextInRange(this.getRange(), text, { normalizeLineEndings: false });
  }

  /**
   * @public
   * @status extended
   *
   * Compute diff changes to target text without modifying this buffer,
   * its history, markers or observers. Ranges use UTF-16 buffer coordinates
   * and include complete CRLF line endings in both revisions.
   *
   * @param {String|PieceTree} text - Target text or immutable snapshot.
   * @returns {Array<Object>} Changes containing oldRange, newRange, source snapshots and lazy oldText/newText string getters.
   */
  getChangesToText(text) {
    const target = text instanceof PieceTree ? text : new PieceTree(text);
    const changes = this.buffer.diff(target).getChanges();
    return diffWithWholeLineEndings(this.getTextSnapshot(), target, changes).map((change) =>
      Object.defineProperties(
        {
          oldRange: new Range(change.oldStart, change.oldEnd),
          newRange: new Range(change.newStart, change.newEnd),
          get oldText() {
            return change.oldText;
          },
          get newText() {
            return change.newText;
          },
        },
        {
          oldTextSource: { value: change.oldTextSource },
          newTextSource: { value: change.newTextSource },
        },
      ),
    );
  }

  /**
   * @public
   * @status public
   *
   * Replace the current buffer contents by applying a diff based on the
   * given text.
   *
   * @param {String|PieceTree} text - The new buffer contents as a string or immutable snapshot.
   */
  setTextViaDiff(text) {
    this.assertCanEdit();
    const patch = this.buffer.diff(text);
    const changes = patch.getChanges();
    if (changes.length === 0) return;

    // A bounded diff may replace unchanged interior lines after its deadline.
    // Recompute by lines without that deadline to preserve their markers.
    if (patch.isCoarse && this.getLength() + text.length <= 2097152)
      return this.setTextViaLineDiff(text);

    // Diffs use physical UTF-16 boundaries, including the middle of CRLF.
    // Apply edits backwards at their original offsets so storage can expand
    // such boundaries without clipping them or flattening shared snapshots.
    const options = {};
    this.transact(options, () => {
      if (this.#tryApplyDiffBatch(changes)) {
        // Only this transaction's successful publication can reuse the
        // ordered patch. Single-row changes already have a cheap composer.
        if (this.transactCallDepth === 1 && changes.some((c) => c.oldStart.row !== c.oldEnd.row))
          options[preparedDiff] = { changes, revision: this._textRevision };
        return;
      }
      for (let i = changes.length - 1; i >= 0; i--) {
        const { oldStart, oldEnd, oldTextSource, newTextSource } = changes[i];
        this.emitWillChangeEvent();
        this.applyChange(
          this.buffer.prepareEditFromChange({
            oldStart,
            oldEnd,
            newStart: oldStart,
            oldTextSource,
            newTextSource,
          }),
          { recordHistory: true },
        );
      }
    });
  }

  #tryApplyDiffBatch(changes) {
    if (changes.length < MIN_INDEPENDENT_EDITS) return false;
    // On separate rows with no row shifts, every splice has the same
    // points in either order. The physical indices can still differ.
    let previousEndRow = -1;
    for (const change of changes) {
      if (
        change.oldStart.row <= previousEndRow ||
        change.oldEnd.row !== change.newEnd.row ||
        change.oldTextSource.length > MAX_EDIT_COMPARISON_STRING_UNITS ||
        change.newTextSource.length > MAX_EDIT_COMPARISON_STRING_UNITS
      )
        return false;
      previousEndRow = change.oldEnd.row;
    }

    return this.tryApplyIndependentEdits(
      changes.map((change) => ({
        range: new Range(change.oldStart, change.oldEnd),
        text: change.newText,
      })),
      true,
      "edit",
      { reverseDiff: changes },
    );
  }

  setTextViaLineDiff(text) {
    if (this.getLength() + text.length > 2097152) return this.setTextViaDiff(text);
    if (text instanceof PieceTree) text = text.toString();
    const currentText = this.getText();
    if (currentText === text) return;

    const computeBufferColumn = function (str) {
      const newlineIndex = str.lastIndexOf("\n");
      if (newlineIndex === -1) {
        return str.length;
      } else {
        return str.length - newlineIndex - 1;
      }
    };

    this.transact(() => {
      let row = 0;
      let column = 0;
      const currentPosition = [0, 0];

      const lineDiff = diff.diffLines(currentText, text);
      const changeOptions = { normalizeLineEndings: false };

      for (let change of lineDiff) {
        const lineCount = change.count;
        currentPosition[0] = row;
        currentPosition[1] = column;

        if (change.added) {
          row += lineCount;
          column = computeBufferColumn(change.value);
          this.setTextInRange([currentPosition, currentPosition], change.value, changeOptions);
        } else if (change.removed) {
          const endRow = row + lineCount;
          const endColumn = column + computeBufferColumn(change.value);
          this.setTextInRange([currentPosition, [endRow, endColumn]], "", changeOptions);
        } else {
          row += lineCount;
          column = computeBufferColumn(change.value);
        }
      }
    });
  }

  /**
   * @public
   * @status public
   *
   * Set the text in the given range.
   *
   * @param {Range|Array|Object} range - A {@link Range}
   * @param {String|Object} newText - A string or immutable snapshot from {@link #getTextSnapshot} or {@link #getTextSnapshotInRange}.
   * @param {Object} [options]
   * @param {Boolean} [options.normalizeLineEndings] - (default: true)
   * @param {String} [options.undo] - *Deprecated* `String` 'skip' will cause this change to be grouped with the preceding change for the purposes of undo and redo. This property is deprecated. Call groupLastChanges() on the buffer after instead.
   * @returns {Range} of the inserted text.
   */
  setTextInRange(range, newText, options) {
    this.assertCanEdit();
    let normalizeLineEndings, undo;
    if (options) ({ normalizeLineEndings, undo } = options);
    if (normalizeLineEndings == null) normalizeLineEndings = true;
    if (undo != null) {
      Grim.deprecate(
        "The `undo` option is deprecated. Call groupLastChanges() on the TextBuffer afterward instead.",
      );
    }

    if (this.transactCallDepth === 0) {
      const newRange = this.transact(() =>
        this.setTextInRange(range, newText, { normalizeLineEndings }),
      );
      if (undo === "skip") this.groupLastChanges();
      return newRange;
    }

    const oldRange = this.clipRange(range);

    if (normalizeLineEndings) {
      const normalizedEnding =
        this.preferredLineEnding ||
        this.lineEndingForRow(oldRange.start.row) ||
        this.lineEndingForRow(oldRange.start.row - 1);
      if (normalizedEnding) {
        newText = normalizeTextSourceLineEndings(newText, normalizedEnding);
      }
    }

    this.emitWillChangeEvent();
    const edit = this.buffer.prepareEdit(oldRange, newText);
    const newRange = this.applyChange(edit, { recordHistory: true });
    if (undo === "skip") this.groupLastChanges();
    return newRange;
  }

  /**
   * @public
   * @status extended
   *
   * Apply disjoint edits against the current revision as one undo
   * operation. Ranges may span multiple rows but cannot overlap or share a start.
   * Text is stored literally unless line-ending normalization is requested. Input order does not matter. All edits are
   * validated before changing text; stale revisions and overlapping ranges reject.
   *
   * Dense batches share unchanged text and update display geometry once.
   * Widely spaced edits in large documents retain local display updates.
   * Custom range trackers retain intermediate-text callbacks.
   * @param {Array<Object>} edits - Objects with a buffer `range` and replacement `text` (string or immutable text snapshot).
   * @param {Object} [options] - Batch options.
   * @param {Number} [options.expectedRevision] - Required current revision for an asynchronous plan.
   * @param {Boolean} [options.normalizeLineEndings=false] - Normalize replacements using each original start row's line ending.
   * @returns {Boolean} Whether the batch changed text.
   * @category Mutating Text
   */
  setTextInIndependentRanges(
    edits,
    { expectedRevision = this.getTextRevision(), normalizeLineEndings = false } = {},
  ) {
    this.#assertEditRevision(expectedRevision);
    const planned = edits
      .map(({ range, text }) => {
        range = this.clipRange(range);
        if (
          (typeof text !== "string" && !(text instanceof PieceTree)) ||
          ![range.start.row, range.start.column, range.end.row, range.end.column].every(
            Number.isSafeInteger,
          )
        )
          throw new RangeError(
            "Independent edits require integer ranges and string or snapshot text",
          );
        if (normalizeLineEndings) {
          const ending =
            this.preferredLineEnding ||
            this.lineEndingForRow(range.start.row) ||
            this.lineEndingForRow(range.start.row - 1);
          if (ending) text = normalizeTextSourceLineEndings(text, ending);
        }
        return { range, text };
      })
      .sort((a, b) => a.range.start.compare(b.range.start));
    for (let i = 1; i < planned.length; i++) {
      const previous = planned[i - 1].range,
        current = planned[i].range;
      if (previous.end.compare(current.start) > 0 || previous.start.isEqual(current.start))
        throw new RangeError("Independent edit ranges overlap");
    }
    return this.#applyPlannedEdits(planned);
  }

  #assertEditRevision(expectedRevision) {
    this.assertCanEdit();
    if (expectedRevision !== this.getTextRevision())
      throw Object.assign(new Error("Edit plan no longer matches the buffer revision"), {
        code: "ERR_STALE_EDIT",
      });
  }

  // The editor already owns a transaction and has matched each range to a
  // distinct live row. A nested checkpoint would publish marker callbacks
  // before the editor can collapse tails and track its insertion events.
  applySelectionEdits(edits, expectedRevision) {
    this.#assertEditRevision(expectedRevision);
    if (this.transactCallDepth === 0) throw new Error("Selection edits require a transaction");
    return this.#applyPlannedEdits(edits, { selectionEdit: true });
  }

  #applyPlannedEdits(planned, { selectionEdit = false } = {}) {
    const source = this.getTextSnapshot();
    const changes = planned.filter(({ range, text }) => {
      if (
        range.start.row === range.end.row &&
        range.end.column - range.start.column !== text.length
      )
        return true;
      const start = source.offsetAt(range.start);
      const end = source.offsetAt(range.end);
      if (end - start !== text.length) return true;
      if (typeof text === "string" && text.length <= MAX_EDIT_COMPARISON_STRING_UNITS)
        return source.slice(start, end) !== text;
      const previous = source.subtext(start, end);
      return !previous.equals(text instanceof PieceTree ? text : new PieceTree(text));
    });
    if (!changes.length) return false;
    const apply = () => {
      if (
        !this.tryApplyIndependentEdits(changes, true, "edit", {
          validation: validatedRanges,
          selectionEdit,
        })
      ) {
        let oldEnd = Point.ZERO,
          newEnd = Point.ZERO;
        for (const { range, text } of changes) {
          const newStart = newEnd.traverse(range.start.traversalFrom(oldEnd));
          const oldTextSource = source.subtext(
            source.offsetAt(range.start),
            source.offsetAt(range.end),
          );
          // A previous edit can form CRLF around the next physical boundary.
          // Preserve the original plan's offsets instead of clipping it again.
          this.emitWillChangeEvent();
          this.applyChange(
            this.buffer.prepareEditFromChange({
              oldStart: range.start,
              oldEnd: range.end,
              newStart,
              oldTextSource,
              newTextSource: text instanceof PieceTree ? text : new PieceTree(text),
            }),
            { recordHistory: true },
          );
          oldEnd = range.end;
          newEnd = newStart.traverse(textExtent(text));
        }
      }
      return true;
    };
    return selectionEdit ? apply() : this.transact(apply);
  }

  /**
   * @public
   * @status experimental
   *
   * Prepare an ordered stream of disjoint edits with shared text and compressed
   * coordinate runs, then publish one atomic undo operation. Ranges address the
   * captured revision and must be ordered, in bounds, with distinct starts.
   * Marker positions and invalidation follow forward individual edit semantics.
   * Text and markers remain unchanged on cancellation or stale preparation.
   * Custom range trackers receive each intermediate edit inside the transaction.
   * @param {Iterable|AsyncIterable} edits - Entries with `range` and `text` (string or immutable snapshot), optionally grouped into arrays of at most 1024 entries to amortize asynchronous delivery.
   * @param {Object} [options]
   * @param {Number} [options.expectedRevision] - Required source revision.
   * @param {AbortSignal} [options.signal] - Cancels preparation before publication.
   * @param {Boolean} [options.normalizeLineEndings=false] - Normalize inserted line endings.
   * @param {Function} [options.isCurrent] - Optional synchronous owner-validity predicate checked through publication.
   * @param {Function} [options.didCommit] - Optional synchronous selection finalizer inside the transaction. A throwing finalizer aborts the transaction; failures from later observers report `committed: true`.
   * @param {Function} [options.withCommit] - Optional synchronous presentation wrapper receiving the commit callback and the prepared change map. It must invoke the callback exactly once.
   * @returns {Promise<Number>} Number of committed edits; a committed observer failure has `committed: true`.
   * @category Mutating Text
   */
  async applyTextEdits(edits, options = {}) {
    this.assertCanEdit();
    const revision = options.expectedRevision ?? this.getTextRevision();
    const check = () => {
      if (options.signal?.aborted)
        throw Object.assign(new Error("Text edit preparation was cancelled"), {
          name: "AbortError",
        });
      if (
        this.isDestroyed() ||
        this.getTextRevision() !== revision ||
        options.isCurrent?.() === false
      )
        throw Object.assign(new Error("Text edit preparation is stale"), {
          code: "ERR_STALE_EDIT",
        });
    };
    check();
    const source = this.getTextSnapshot();
    const ReplacementMarkerPlan = require("./markers/replacement-marker-plan");
    const plan = new ReplacementMarkerPlan(this, source, { allowCustomTrackers: true });
    const markerPlan = {
      verify() {
        check();
        plan.verify();
      },
      publish(text) {
        plan.publish(text);
      },
    };
    const { prepareTextEdits } = require("./streaming-edits");
    const result = await prepareTextEdits(
      this,
      source,
      edits,
      options,
      (start, end, length, boundaries) => plan.splice(start, end, length, boundaries),
      check,
    );
    check();
    if (!result.count) return 0;
    markerPlan.verify();
    let committed = false,
      markerPublications,
      rollbackObservation,
      restoreAbortedMarkers,
      startedEditing = false;
    const failures = [];
    try {
      let invoked = false;
      const publish = () => {
        if (invoked) throw new Error("An edit publication callback can only run once");
        invoked = true;
        // Trackers read each live splice, but marker observers see the completed
        // text, selection finalizer and enclosing presentation wrapper.
        if (plan.requiresIntermediateEdits) {
          markerPublications = require("./markers/marker-events").begin(this);
          const displayMarkers = plan.layers.flatMap(({ layer }) =>
            Array.from(layer.displayMarkerLayers, (displayLayer) => ({
              layer: displayLayer,
              markers: new Map(displayLayer.markersById),
              destroyListeners: new Set(displayLayer.markersWithDestroyListeners),
            })),
          );
          let restored = false;
          restoreAbortedMarkers = () => {
            if (committed || !startedEditing || restored || !this.getTextSnapshot().equals(source))
              return;
            restored = true;
            // Aborting publication restores provider-owned annotations too;
            // ordinary undo still obeys each layer's maintainHistory policy.
            for (const { layer, original } of plan.layers) {
              const emitCreateMarkerEvents = layer.emitCreateMarkerEvents;
              layer.emitCreateMarkerEvents = false;
              try {
                layer.restoreFromSnapshot(original, false);
              } finally {
                layer.emitCreateMarkerEvents = emitCreateMarkerEvents;
              }
              for (const { marker } of Object.values(original)) {
                if (marker.hasChangeObservers) layer.markersWithChangeListeners.add(marker);
                if (marker.emitter.listenerCountForEventName("did-destroy"))
                  layer.markersWithDestroyListeners.add(marker);
              }
            }
            for (const { layer, markers, destroyListeners } of displayMarkers) {
              for (const [id, marker] of markers) layer.markersById.set(id, marker);
              for (const marker of destroyListeners) layer.markersWithDestroyListeners.add(marker);
              layer.bufferMarkerRangesDidChange();
            }
          };
          // Rollback publishes its applied batch before transact() returns.
          // Restore annotations before any public observer receives that batch.
          rollbackObservation = this.emitter.preempt("did-apply-changes", restoreAbortedMarkers);
        }
        return this.transact({ coordinateMap: result.coordinateMap }, () => {
          this.emitWillChangeEvent();
          check();
          markerPlan.verify();
          startedEditing = true;
          if (plan.requiresIntermediateEdits) {
            // Replay the prepared map rather than the producer: calculations
            // and other stateful transformations must run only once. Expanding
            // it lazily also retains every splice beyond the parser journal.
            for (const change of require("../text/text-change-map-edits")(result.coordinateMap))
              this.applyChange(this.buffer.prepareEditFromChange(change), {
                recordHistory: true,
              });
          } else {
            this.applyChange(this.buffer.prepareEdit(result.range, result.inserted), {
              recordHistory: true,
              markerPlan,
              coordinateMap: result.coordinateMap,
              // This map describes the full storage splice. A history replay
              // can also carry a map that includes other, earlier splices.
              projectionEdits: result.coordinateMap,
              syntaxChanges: result.syntaxChanges,
            });
          }
          options.didCommit?.();
          require("./markers/marker-finalizers").run(this);
          committed = true;
        });
      };
      const wrapped = options.withCommit
        ? options.withCommit(publish, result.coordinateMap)
        : publish();
      if (!invoked || wrapped?.then)
        throw new Error("Text edit publication wrappers must commit synchronously");
    } catch (error) {
      failures.push(error);
      try {
        restoreAbortedMarkers?.();
      } catch (restoreError) {
        failures.push(restoreError);
      }
    } finally {
      if (committed) markerPublications?.flush(failures);
      markerPublications?.dispose();
      rollbackObservation?.dispose();
    }
    if (failures.length) {
      const cause =
        failures.length === 1
          ? failures[0]
          : new AggregateError(failures, "Text edit publication observers failed");
      if (committed)
        throw Object.assign(
          new Error("Text edits were committed, but a change listener failed", { cause }),
          { code: "ERR_EDIT_OBSERVER_FAILED", committed: true, editCount: result.count },
        );
      throw cause;
    }
    return result.count;
  }

  tryApplyIndependentEdits(
    edits,
    recordHistory,
    origin = "edit",
    { validation, selectionEdit = false, reverseDiff } = {},
  ) {
    if (this.presentationTransfer) return false;
    const requiresIntermediateText = () =>
      (reverseDiff && this.transactionPositions?.size) ||
      Object.values(this.markerLayers).some(
        (layer) =>
          layer.getMarkerCount() > 0 && (layer.trackRanges || layer.destroyInvalidatedMarkers),
      );
    if (edits.length < MIN_INDEPENDENT_EDITS || requiresIntermediateText()) return false;

    // Check the materialization budget below using the same physical
    // offsets that the storage batch will consume.
    const source = this.getTextSnapshot();
    const changes = [];
    const canonicalChanges = [];
    const storageEdits = [];
    let previousRange = null;
    let previousNewEnd = Point.ZERO;
    let previousOutputLastUnit = NaN;
    let offset = 0;
    let endIndex = 0;
    let firstIndex;
    let affectedRows = 0;
    for (const planned of edits) {
      const { range, text } = planned;
      const oldRange = validation === validatedRanges ? range : this.clipRange(range);
      if (
        typeof text !== "string" ||
        !Number.isInteger(oldRange.start.row) ||
        !Number.isInteger(oldRange.start.column) ||
        !Number.isInteger(oldRange.end.column) ||
        !Number.isInteger(oldRange.end.row) ||
        !oldRange.isEqual(range) ||
        (previousRange &&
          (previousRange.end.compare(oldRange.start) > 0 ||
            previousRange.start.compare(oldRange.start) >= 0))
      )
        return false;
      const index = source.lineStart(oldRange.start.row) + oldRange.start.column;
      const oldEndIndex =
        oldRange.start.row === oldRange.end.row
          ? index + oldRange.end.column - oldRange.start.column
          : this.characterIndexForPosition(oldRange.end);
      if (oldEndIndex - index > 1024 * 1024) return false;
      const oldText = oldEndIndex === index ? "" : source.slice(index, oldEndIndex);
      if (Object.hasOwn(planned, "oldText") && planned.oldText !== oldText) return false;
      const leftUnit =
        previousRange && index === endIndex ? previousOutputLastUnit : source.charCodeAt(index - 1);
      // Scalar storage expands edits that split or create CRLF. Keep those
      // boundary-affinity semantics by retaining scalar application at seams.
      if (
        (leftUnit === 13 &&
          (source.charCodeAt(index) === 10 ||
            text.charCodeAt(0) === 10 ||
            (!text.length && source.charCodeAt(oldEndIndex) === 10))) ||
        (text.charCodeAt(text.length - 1) === 13 && source.charCodeAt(oldEndIndex) === 10)
      )
        return false;
      if (changes.length === 0) firstIndex = endIndex = index;
      storageEdits.push({ start: index, end: oldEndIndex, text });
      endIndex = oldEndIndex;
      const sameRowCoordinates =
        !previousRange ||
        (previousRange.end.row === previousNewEnd.row &&
          oldRange.start.row > previousRange.end.row);
      const newStart = sameRowCoordinates
        ? oldRange.start.copy()
        : previousNewEnd.traverse(oldRange.start.traversalFrom(previousRange.end));
      const newExtent = textExtent(text);
      const newEnd = newStart.traverse(newExtent);
      affectedRows += Math.max(oldRange.end.row - oldRange.start.row, newExtent.row) + 1;
      // Diffs publish right to left, before any preceding splice shifts
      // these offsets. Independent range edits publish left to right.
      const shift = reverseDiff ? 0 : offset;
      const change = {
        oldStart: newStart,
        oldEnd: oldRange.isEmpty() ? newStart : newStart.traverse(oldRange.getExtent()),
        newStart,
        newEnd,
        oldText,
        newText: text,
        startIndex: index + shift,
        oldEndIndex: oldEndIndex + shift,
        newEndIndex: index + shift + text.length,
      };
      if (reverseDiff) {
        const original = reverseDiff[changes.length];
        change.oldTextSource = original.oldTextSource;
        change.newTextSource = original.newTextSource;
      }
      canonicalChanges.push(
        sameRowCoordinates
          ? change
          : {
              oldStart: oldRange.start,
              oldEnd: oldRange.end,
              newStart,
              newEnd,
              oldText,
              newText: text,
            },
      );
      changes.push(change);
      offset += text.length - oldText.length;
      previousRange = oldRange;
      previousNewEnd = newEnd;
      previousOutputLastUnit = text.length ? text.charCodeAt(text.length - 1) : leftUnit;
    }

    // A single display change invalidates every row between the first and last
    // edit. For large sparse batches that rescans mostly unchanged geometry;
    // the existing scalar path keeps those local display updates independent.
    // Count inserted rows too, so large replacements retain storage batching.
    const oldRowSpan = canonicalChanges.at(-1).oldEnd.row - canonicalChanges[0].oldStart.row + 1;
    if (
      oldRowSpan >= LARGE_SPARSE_DISPLAY_ROW_SPAN &&
      oldRowSpan - affectedRows > MIN_UNCHANGED_DISPLAY_ROWS_PER_CHANGED_ROW * affectedRows &&
      Object.keys(this.displayLayers).length > 0
    )
      return false;

    this.emitWillChangeEvent();
    if (requiresIntermediateText()) return false;
    const batchLanguageMode =
      typeof this.languageMode.bufferDidChangeBatch === "function" &&
      this.languageMode.canBatchTextChanges?.(changes.length)
        ? this.languageMode
        : null;
    if (
      reverseDiff &&
      !batchLanguageMode &&
      this.languageMode.bufferDidChange !== NullLanguageMode.prototype.bufferDidChange
    )
      return false;
    const range = new Range(canonicalChanges[0].oldStart, canonicalChanges.at(-1).oldEnd);
    // A column of literal insertions has identical buffer and draft
    // coordinates. Share its validated row plan with the text store.
    const column = changes.every(
      (change, i) =>
        change.oldText === "" &&
        change.newText.length > 0 &&
        change.newText === changes[0].newText &&
        change.oldStart.row === change.newEnd.row &&
        (!i || changes[i - 1].oldStart.row < change.oldStart.row),
    );
    const edit = this.buffer.prepareEdits(storageEdits, column ? changes : null);
    const wasApplying = this.applyingEdit;
    try {
      this.applyingEdit = true;
      const displayChange = {
        oldRange: range,
        newRange: new Range(range.start, changes.at(-1).newEnd),
        preservesBufferRows: changes.every((change) => change.oldEnd.row === change.newEnd.row),
        startIndex: firstIndex,
        oldEndIndex: endIndex,
        newEndIndex: endIndex + offset,
        get oldText() {
          return source.slice(firstIndex, endIndex);
        },
        get newText() {
          return edit.snapshot.slice(firstIndex, endIndex + offset);
        },
        origin,
      };
      this.prepareDisplayLayersForChange(displayChange, edit.snapshot);
      const patch = recordHistory
        ? (edit.columnPatch ??
          TextPatch.fromIndependentChanges(canonicalChanges) ??
          patchFromChanges(changes))
        : null;
      edit.commit();
      const projectionEdits =
        this.transactionPositions?.size >= MIN_TRACKERS_FOR_EDIT_INDEX
          ? require("./buffer-position-after-change").indexIndependentEdits(canonicalChanges)
          : changes;
      this.updateTransactionPositions(displayChange, projectionEdits);
      this.cachedText = null;
      if (recordHistory) this.historyProvider.pushPatch(patch);
      const updateErrors = [];
      const historyLayers = Object.values(this.markerLayers);
      // One edit per row only moves local markers. Keep incremental history
      // updates there, even when the text itself is applied in a single batch.
      // Shared rows and line shifts can move the same marker many times.
      const deferColumns = changes.some(
        ({ oldStart, oldEnd, newEnd }, index) =>
          oldStart.row !== oldEnd.row ||
          oldStart.row !== newEnd.row ||
          (index > 0 && oldStart.row === changes[index - 1].oldEnd.row),
      );
      // Only a batch-aware language mode can wait for all point updates.
      // Other modes may inspect the intermediate markers on each splice.
      let scalarLayers;
      if (!deferColumns && batchLanguageMode) {
        scalarLayers = [];
        for (const layer of historyLayers) {
          if (!layer.getMarkerCount() || layer.spliceSelectionRows(changes))
            this.markerLayersWithPendingUpdateEvents.add(layer);
          else scalarLayers.push(layer);
        }
      }
      const syntaxEvents = batchLanguageMode ? [] : null;
      for (const layer of historyLayers) layer.beginHistoryBatch(deferColumns);
      try {
        for (let i = 0; i < changes.length; i++) {
          const change = changes[reverseDiff ? changes.length - 1 - i : i];
          this._textRevision++;
          const event = reverseDiff
            ? this.changeEventForPreparedEdit(change, origin)
            : Object.freeze({
                oldRange: new Range(change.oldStart, change.oldEnd).freeze(),
                newRange: new Range(change.newStart, change.newEnd).freeze(),
                oldText: change.oldText,
                newText: change.newText,
                startIndex: change.startIndex,
                oldEndIndex: change.oldEndIndex,
                newEndIndex: change.newEndIndex,
                origin,
              });
          const { oldRange, newRange } = event;
          this.changesSinceLastDidChangeTextEvent.push(change);
          this.changesSinceLastStoppedChangingEvent.push(change);
          this.changeOriginsSinceLastDidChangeTextEvent.add(origin);
          this.recordAppliedChange(event);
          syntaxEvents?.push(event);
          if (scalarLayers?.length === 0) continue;
          const oldExtent = oldRange.getExtent();
          const newExtent = newRange.getExtent();
          for (const layer of scalarLayers ?? Object.values(this.markerLayers)) {
            try {
              layer.splice(oldRange.start, oldExtent, newExtent, change.newText);
            } catch (error) {
              updateErrors.push(error);
            }
            this.markerLayersWithPendingUpdateEvents.add(layer);
          }
          try {
            if (!batchLanguageMode && (!oldRange.isEmpty() || !newRange.isEmpty()))
              this.languageMode.bufferDidChange(event);
          } catch (error) {
            updateErrors.push(error);
          }
        }
      } finally {
        for (const layer of historyLayers) layer.endHistoryBatch(deferColumns);
      }
      if (batchLanguageMode) {
        try {
          batchLanguageMode.bufferDidChangeBatch(displayChange, changes.length, syntaxEvents, {
            selectionEdit,
          });
        } catch (error) {
          updateErrors.push(error);
        }
      }
      // Text already committed in full. Finish recording and delivering its
      // splices before surfacing an observer error so rollback can invert the
      // same complete batch rather than an unreported suffix.
      try {
        this.updateDisplayLayersForChange(displayChange, projectionEdits);
      } catch (error) {
        updateErrors.push(error);
      }
      if (updateErrors.length) throw updateErrors[0];
      return true;
    } finally {
      edit.dispose();
      this.applyingEdit = wasApplying;
    }
  }

  applyHistoryUpdates(changes, origin = "edit") {
    const map = changes.coordinateMap;
    const editsForMap = require("../text/text-change-map-edits");
    if (editsForMap.canReplay(map)) {
      const edits = editsForMap(map);
      let current = edits.next();
      while (!current.done) {
        const next = edits.next();
        this.applyChange(this.buffer.prepareEditFromChange(current.value), {
          origin,
          coordinateMap: next.done ? map : undefined,
          skipPresentation: !next.done,
        });
        current = next;
      }
      return;
    }
    let legacyFailure;
    const legacyMarkers =
      map &&
      require("./markers/legacy-history-markers")(this, map, (error) => {
        legacyFailure = error;
      });
    if (
      !changes.coordinateMap &&
      changes.length >= 64 &&
      !changes.some(
        (change) =>
          (change.oldTextSource?.length ?? 0) > 1024 * 1024 ||
          (change.newTextSource?.length ?? 0) > 1024 * 1024,
      )
    ) {
      const edits = changes.map((change) => ({
        range: new Range(change.oldStart, change.oldEnd),
        text: change.newText,
        oldText: change.oldText,
      }));
      if (this.tryApplyIndependentEdits(edits, false, origin)) return;
    }
    for (const change of changes)
      this.applyChange(this.buffer.prepareEditFromChange(change), {
        origin,
        markerPlan:
          legacyMarkers &&
          (change === changes.at(-1) ? legacyMarkers : { verify() {}, publish() {} }),
        coordinateMap: change === changes.at(-1) ? changes.coordinateMap : undefined,
        skipPresentation: Boolean(changes.coordinateMap && change !== changes.at(-1)),
      });
    if (legacyMarkers && !changes.length) legacyMarkers.publish();
    if (legacyFailure) throw legacyFailure;
  }

  /**
   * @public
   * @status public
   *
   * Insert text at the given position.
   *
   * @param {Point|Array<Number>|Object} position - A {@link Point} representing the insertion location. The position is clipped before insertion.
   * @param {String|Object} text - A string or immutable text snapshot to insert.
   * @param {Object} [options]
   * @param {Boolean} [options.normalizeLineEndings] - (default: true)
   * @param {String} [options.undo] - *Deprecated* The value `skip` groups this edit with the preceding change. Call {@link #groupLastChanges} afterward instead.
   * @returns {Range} of the inserted text.
   */
  insert(position, text, options) {
    return this.setTextInRange(new Range(position, position), text, options);
  }

  /**
   * @public
   * @status public
   *
   * Append text to the end of the buffer.
   *
   * @param {String|Object} text - A string or immutable text snapshot to append.
   * @param {Object} [options]
   * @param {Boolean} [options.normalizeLineEndings] - (default: true)
   * @param {String} [options.undo] - *Deprecated* The value `skip` groups this edit with the preceding change. Call {@link #groupLastChanges} afterward instead.
   * @returns {Range} of the inserted text
   */
  append(text, options) {
    return this.insert(this.getEndPosition(), text, options);
  }

  // All synchronous mutations commit a prepared text edit. History receives
  // the same immutable text blocks; notifications receive only value snapshots.
  applyChange(
    edit,
    {
      recordHistory = false,
      origin = "edit",
      markerPlan,
      atomicToken,
      skipDisplayPreparation = false,
      deferDidChange = false,
      coordinateMap,
      projectionEdits,
      syntaxChanges,
      skipPresentation = false,
      collectErrors,
    } = {},
  ) {
    const wasApplying = this.applyingEdit;
    try {
      this.assertCanEdit(atomicToken);
      this.applyingEdit = true;
      const change = edit.getChange();
      if (this.presentationTransfer) skipPresentation = true;
      const { oldStart, oldEnd, newStart, newEnd } = change;
      const oldRange = new Range(oldStart, oldEnd).freeze();
      const newRange = new Range(newStart, newEnd).freeze();
      const oldExtent = oldRange.getExtent();
      const newExtent = newRange.getExtent();
      const changeEvent = this.changeEventForPreparedEdit(change, origin, {
        coordinateMap,
        skipPresentation,
      });
      if (!skipDisplayPreparation) this.prepareDisplayLayersForChange(changeEvent, edit.snapshot);
      markerPlan?.verify();
      const patch = recordHistory ? edit.createPatch() : null;
      if (patch && coordinateMap) patch.coordinateMap = coordinateMap;
      edit.commit();
      this.updateTransactionPositions(changeEvent, projectionEdits);
      this.presentationTransfer?.changes.push(change);
      // The public text revision advances before any observer reads parser input.
      this._textRevision++;
      this.cachedText = null;
      if (recordHistory) this.historyProvider.pushPatch(patch);

      this.changesSinceLastDidChangeTextEvent.push(change);
      this.changesSinceLastStoppedChangingEvent.push(change);
      this.changeOriginsSinceLastDidChangeTextEvent.add(origin);
      if (syntaxChanges?.length) {
        for (const local of syntaxChanges) this.recordAppliedChange(local);
      } else this.recordAppliedChange(changeEvent);

      if (markerPlan) markerPlan.publish(this.getTextSnapshot());
      else if (this.markerLayers) {
        for (const id in this.markerLayers) {
          const markerLayer = this.markerLayers[id];
          try {
            markerLayer.splice(
              oldRange.start,
              oldExtent,
              newExtent,
              change.newTextSource ?? change.newText,
            );
          } catch (error) {
            if (!collectErrors) throw error;
            collectErrors(error);
          }
          this.markerLayersWithPendingUpdateEvents.add(markerLayer);
        }
      }

      if (!deferDidChange) this.emitDidChangeEvent(changeEvent, projectionEdits);
      return newRange;
    } finally {
      edit.dispose();
      this.applyingEdit = wasApplying;
    }
  }

  changeEventForPreparedEdit(change, origin = "edit", presentation = {}) {
    const { oldStart, oldEnd, newStart, newEnd, startIndex, oldEndIndex, newEndIndex } = change;
    const oldRange = new Range(oldStart, oldEnd).freeze();
    const newRange = new Range(newStart, newEnd).freeze();
    return Object.freeze(
      Object.defineProperties(
        {
          oldRange,
          newRange,
          get oldText() {
            return change.oldText;
          },
          get newText() {
            return change.newText;
          },
          origin,
          startIndex,
          oldEndIndex,
          newEndIndex,
        },
        {
          oldTextSource: { value: change.oldTextSource },
          newTextSource: { value: change.newTextSource },
          coordinateMap: { value: presentation.coordinateMap },
          skipPresentation: { value: presentation.skipPresentation },
        },
      ),
    );
  }

  emitDidChangeEvent(changeEvent, projectionEdits) {
    if (!changeEvent.oldRange.isEmpty() || !changeEvent.newRange.isEmpty()) {
      this.languageMode.bufferDidChange(changeEvent);
      this.updateDisplayLayersForChange(changeEvent, projectionEdits);
    }
  }

  recordAppliedChange(change) {
    if (this.emitter.listenerCountForEventName("did-apply-changes") > 0) {
      if (!this.appliedChanges?.length) this.appliedChangesBeforeRevision = this._textRevision - 1;
      (this.appliedChanges ||= []).push(
        Object.isFrozen(change)
          ? change
          : Object.freeze(Object.defineProperties({}, Object.getOwnPropertyDescriptors(change))),
      );
    }
  }

  // A private parser snapshot can be requested between edits of a transaction
  // (for indentation). Expose the exact already-applied splices without
  // delivering the public event early or sharing its mutable accumulator.
  getPendingAppliedChanges() {
    if (this.applyingEdit || !this.appliedChanges?.length) return null;
    return Object.freeze({
      beforeRevision: this.appliedChangesBeforeRevision,
      afterRevision: this._textRevision,
      changes: Object.freeze(this.appliedChanges.slice()),
    });
  }

  emitAppliedChanges(changes, origin, beforeRevision) {
    const afterRevision = this._textRevision;
    (this.appliedChangeBatches ||= []).push(
      Object.freeze({
        changes: Object.freeze(changes),
        origin,
        beforeRevision,
        afterRevision,
        isCurrent: () => !this.isDestroyed() && afterRevision === this._textRevision,
      }),
    );
    // An observer can make another edit. Finish delivering the current batch
    // before its nested batch so every range tracker sees application order.
    if (this.emittingAppliedChanges) return;
    this.emittingAppliedChanges = true;
    try {
      while (this.appliedChangeBatches.length)
        this.emitter.emit("did-apply-changes", this.appliedChangeBatches.shift());
    } finally {
      this.emittingAppliedChanges = false;
    }
  }

  updateDisplayLayersForChange(changeEvent, projectionEdits) {
    for (const group of this.groupDisplayLayersByLayout()) {
      const source = this.mostCompletelyIndexedDisplayLayer(group);
      const layoutChange = source.bufferDidChange(changeEvent, projectionEdits);
      for (const displayLayer of group) {
        if (displayLayer !== source) {
          displayLayer.adoptSpatialStateFrom(source, layoutChange, changeEvent, projectionEdits);
        }
      }
    }
  }

  prepareDisplayLayersForChange(changeEvent, nextSnapshot) {
    for (const layer of Object.values(this.displayLayers))
      layer.prepareProjectionForChange(changeEvent, nextSnapshot);
    for (const group of this.groupDisplayLayersByLayout()) {
      const source = this.mostCompletelyIndexedDisplayLayer(group);
      source.bufferWillChange(changeEvent);
      for (const displayLayer of group) {
        if (
          displayLayer !== source &&
          displayLayer.indexedBufferRowCount < source.indexedBufferRowCount
        ) {
          displayLayer.adoptSpatialStateFrom(source);
        }
      }
    }
  }

  groupDisplayLayersByLayout() {
    const groups = new Map();
    for (const id in this.displayLayers) {
      const displayLayer = this.displayLayers[id];
      let group = groups.get(displayLayer.layoutGroupId);
      if (!group) groups.set(displayLayer.layoutGroupId, (group = []));
      group.push(displayLayer);
    }
    return groups.values();
  }

  mostCompletelyIndexedDisplayLayer(group) {
    let source = group[0];
    for (let i = 1; i < group.length; i++) {
      if (group[i].indexedBufferRowCount > source.indexedBufferRowCount) source = group[i];
    }
    return source;
  }

  /**
   * @public
   * @status public
   *
   * Delete the text in the given range.
   *
   * @param {Range|Array|Object} range - A {@link Range} in which to delete. The range is clipped before deleting.
   * @returns {Range} empty {@link Range} starting at the start of deleted range.
   */
  delete(range) {
    return this.setTextInRange(range, "");
  }

  /**
   * @public
   * @status public
   *
   * Delete the line associated with a specified 0-indexed row.
   *
   * @param {Number} row - A `Number` representing the row to delete.
   * @returns {Range} of the deleted text.
   */
  deleteRow(row) {
    return this.deleteRows(row, row);
  }

  /**
   * @public
   * @status public
   *
   * Delete the lines associated with the specified 0-indexed row range.
   *
   * If the row range is out of bounds, it will be clipped. If the `startRow` is
   * greater than the `endRow`, they will be reordered.
   *
   * @param {Number} startRow - A `Number` representing the first row to delete.
   * @param {Number} endRow - A `Number` representing the last row to delete, inclusive.
   * @returns {Range} of the deleted text.
   */
  deleteRows(startRow, endRow) {
    let endPoint, startPoint;
    const lastRow = this.getLastRow();

    if (startRow > endRow) {
      [startRow, endRow] = [endRow, startRow];
    }

    if (endRow < 0) {
      return new Range(this.getFirstPosition(), this.getFirstPosition());
    }

    if (startRow > lastRow) {
      return new Range(this.getEndPosition(), this.getEndPosition());
    }

    startRow = Math.max(0, startRow);
    endRow = Math.min(lastRow, endRow);

    if (endRow < lastRow) {
      startPoint = new Point(startRow, 0);
      endPoint = new Point(endRow + 1, 0);
    } else {
      if (startRow === 0) {
        startPoint = new Point(startRow, 0);
      } else {
        startPoint = new Point(startRow - 1, this.lineLengthForRow(startRow - 1));
      }
      endPoint = new Point(endRow, this.lineLengthForRow(endRow));
    }

    return this.delete(new Range(startPoint, endPoint));
  }

  /**
   * @category Markers
   */

  /**
   * @public
   * @status public
   *
   * Create a layer to contain a set of related markers.
   *
   * @param {Object} [options] - An `Object` containing the following keys:
   * @param {Boolean} [options.maintainHistory] - A `Boolean` indicating whether or not the state of this layer should be restored on undo/redo operations. Defaults to `false`.
   * @param {Boolean} [options.destroyInvalidatedMarkers=false] - Destroy markers when edits invalidate them instead of keeping them on the layer as invalid markers.
   * @param {Boolean} [options.persistent] - A `Boolean` indicating whether or not this marker layer should be serialized and deserialized along with the rest of the buffer. Defaults to `false`. If `true`, the marker layer's id will be maintained across the serialization boundary, allowing you to retrieve it via {@link #getMarkerLayer}.
   * @param {String} [options.role] - A `String` indicating role of this marker layer
   * @param {Function} [options.trackRanges] - A synchronous `(ranges, change)` callback overriding the ranges of markers touched by an edit. `ranges` is a sorted array of `{id, range}` entries in pre-edit buffer coordinates; each `range` is a {@link Range}. `change` contains `oldRange`, `newRange` and `newText`. Return an array of `{id, range}` entries in post-edit coordinates, using each supplied id at most once. Omitting an id or returning a null range invalidates that marker. Untouched markers follow the standard index update. The callback must not edit the buffer or markers; exceptions and invalid results are reported and invalidate the touched markers without cancelling the text edit. The callback is retained by layer copies but is not serialized; see {@link MarkerLayer#setRangeTracker} to replace or remove it.
   * @returns {MarkerLayer}
   */
  addMarkerLayer(options) {
    const layer = new MarkerLayer(this, String(this.nextMarkerLayerId++), options);
    this.markerLayers[layer.id] = layer;
    return layer;
  }

  /**
   * @public
   * @status public
   *
   * Get a {@link MarkerLayer} by id.
   *
   * @param {String} id - The id of the marker layer to retrieve.
   * @returns {MarkerLayer|undefined} The layer, or undefined when the id is unknown.
   */
  getMarkerLayer(id) {
    return this.markerLayers[id];
  }

  /**
   * @public
   * @status public
   *
   * Get the default {@link MarkerLayer}.
   *
   * All `Marker` APIs not tied to an explicit layer interact with this default
   * layer.
   *
   * @returns {MarkerLayer}
   */
  getDefaultMarkerLayer() {
    return this.defaultMarkerLayer;
  }

  /**
   * @public
   * @status public
   *
   * Create a `Marker` with the given range in the default {@link MarkerLayer}.
   * This marker will maintain its logical location as the buffer is changed,
   * so if you mark a particular word, the marker will remain over that word
   * even if the word's location in the buffer changes.
   *
   * @param {Range|Array|Object} range - A {@link Range} or range-compatible `Array`
   * @param {Object} [properties] - A hash of key-value pairs to associate with the marker. There are also reserved property names that have marker-specific meaning.
   * @param {Boolean} [properties.reversed] - Creates the marker in a reversed orientation. (default: false)
   * @param {String} [properties.invalidate] - Determines the rules by which changes to the buffer *invalidate* the marker. (default: 'overlap') It can be any of the following strategies, in order of fragility: * __never__: The marker is never marked as invalid. This is a good choice for markers representing selections in an editor. * __surround__: The marker is invalidated by changes that completely surround it. * __overlap__: The marker is invalidated by changes that surround the start or end of the marker. This is the default. * __inside__: The marker is invalidated by changes that extend into the inside of the marker. Changes that end at the marker's start or start at the marker's end do not invalidate the marker. * __touch__: The marker is invalidated by a change that touches the marked region in any way, including changes that end at the marker's start or start at the marker's end. This is the most fragile strategy.
   * @param {Boolean} [properties.exclusive] - indicating whether insertions at the start or end of the marked range should be interpreted as happening *outside* the marker. Defaults to `false`, except when using the `inside` invalidation strategy or when the marker has no tail, in which case it defaults to true. Explicitly assigning this option overrides the default.
   * @returns {Marker}
   */
  markRange(range, properties) {
    return this.defaultMarkerLayer.markRange(range, properties);
  }

  /**
   * @public
   * @status public
   *
   * Create a `Marker` at the given position with no tail in the default
   * marker layer.
   *
   * @param {Point} position - or point-compatible `Array`
   * @param {Object} [options] - An `Object` with the following keys:
   * @param {String} [options.invalidate] - Determines the rules by which changes to the buffer *invalidate* the marker. (default: 'overlap') It can be any of the following strategies, in order of fragility: * __never__: The marker is never marked as invalid. This is a good choice for markers representing selections in an editor. * __surround__: The marker is invalidated by changes that completely surround it. * __overlap__: The marker is invalidated by changes that surround the start or end of the marker. This is the default. * __inside__: The marker is invalidated by changes that extend into the inside of the marker. Changes that end at the marker's start or start at the marker's end do not invalidate the marker. * __touch__: The marker is invalidated by a change that touches the marked region in any way, including changes that end at the marker's start or start at the marker's end. This is the most fragile strategy.
   * @param {Boolean} [options.exclusive] - indicating whether insertions at the start or end of the marked range should be interpreted as happening *outside* the marker. Defaults to `false`, except when using the `inside` invalidation strategy or when the marker has no tail, in which case it defaults to true. Explicitly assigning this option overrides the default.
   * @returns {Marker}
   */
  markPosition(position, options) {
    return this.defaultMarkerLayer.markPosition(position, options);
  }

  /**
   * @public
   * @status public
   *
   * Get all existing markers on the default marker layer.
   *
   * @returns {Array<Marker>} The matching markers.
   */
  getMarkers() {
    return this.defaultMarkerLayer.getMarkers();
  }

  /**
   * @public
   * @status public
   *
   * Get an existing marker by its id from the default marker layer.
   *
   * @param {Number} id - id of the marker to retrieve
   * @returns {Marker|undefined} The marker on the default layer, or undefined when the id is unknown.
   */
  getMarker(id) {
    return this.defaultMarkerLayer.getMarker(id);
  }

  /**
   * @public
   * @status public
   *
   * Find markers conforming to the given parameters in the default
   * marker layer.
   *
   * Markers are sorted based on their position in the buffer. If two markers
   * start at the same position, the larger marker comes first.
   *
   * @param {Object} [params] - A hash of key-value pairs constraining the set of returned markers. You can query against custom marker properties by listing the desired key-value pairs here. In addition, the following keys are reserved and have special semantics:
   * @param {Point} [params.startPosition] - Only include markers that start at the given {@link Point}.
   * @param {Point} [params.endPosition] - Only include markers that end at the given {@link Point}.
   * @param {Range} [params.startsInRange] - Only include markers that start inside the given {@link Range}.
   * @param {Range} [params.endsInRange] - Only include markers that end inside the given {@link Range}.
   * @param {Point} [params.containsPoint] - Only include markers that contain the given {@link Point}, inclusive.
   * @param {Range} [params.containsRange] - Only include markers that contain the given {@link Range}, inclusive.
   * @param {Number} [params.startRow] - Only include markers that start at the given row `Number`.
   * @param {Number} [params.endRow] - Only include markers that end at the given row `Number`.
   * @param {Number} [params.intersectsRow] - Only include markers that intersect the given row `Number`.
   * @returns {Array<Marker>} The matching markers.
   */
  findMarkers(params) {
    return this.defaultMarkerLayer.findMarkers(params);
  }

  /**
   * @public
   * @status public
   *
   * Get the number of markers in the default marker layer.
   *
   * @returns {Number}
   */
  getMarkerCount() {
    return this.defaultMarkerLayer.getMarkerCount();
  }

  destroyMarker(id) {
    const marker = this.getMarker(id);
    if (marker) marker.destroy();
  }

  /**
   * @category History
   */

  setHistoryProvider(historyProvider) {
    const context = this.atomicEditContext;
    if (context?.selectionFinalizersHandled && !this.finalizingTransactionMarkers) {
      // Post-publication observers (for example a completed snippet) can
      // release their history wrapper. Finish the current transaction on the
      // provider that owns its checkpoint before installing the replacement.
      (context.historyProviderUpdates ??= new Map()).set(this, historyProvider);
      return;
    }
    if (this.atomicEditContext || this.finalizingTransactionMarkers) this.assertCanEdit();
    this.historyProvider = historyProvider;
  }

  restoreDefaultHistoryProvider(history) {
    const provider = new DefaultHistoryProvider(this);
    provider.restoreFromSnapshot(history);
    return this.setHistoryProvider(provider);
  }

  getHistory(maxEntries) {
    if (this.transactCallDepth > 0) {
      throw new Error("Cannot build history snapshots within transactions");
    }

    const snapshot = this.historyProvider.getSnapshot(maxEntries);

    const baseTextBuffer = new TextStore(this.getTextSnapshot());
    for (const change of snapshot.undoPatch.getChanges()) {
      const edit = baseTextBuffer.prepareEditFromChange(change);
      try {
        edit.commit();
      } finally {
        edit.dispose();
      }
    }

    const result = {
      get baseText() {
        return baseTextBuffer.getText();
      },
      undoStack: snapshot.undoStack,
      redoStack: snapshot.redoStack,
      nextCheckpointId: snapshot.nextCheckpointId,
    };
    Object.defineProperty(result, "baseTextSnapshot", { value: baseTextBuffer.getTextSnapshot() });
    return result;
  }

  /**
   * @public
   * @status public
   *
   * Undo the last operation. If a transaction is in progress, aborts it.
   *
   * @param {Object} [options]
   * @param {MarkerLayer} [options.selectionsMarkerLayer] - Restore snapshot of selections marker layer to given selectionsMarkerLayer.
   * @returns {Boolean} of whether or not a change was made.
   */
  undo(options) {
    this.assertCanEdit();
    const pop = this.historyProvider.undo();
    if (!pop) return false;

    return this.replayHistory(pop, options, "undo");
  }

  /**
   * @public
   * @status public
   *
   * Redo the last operation
   *
   * @param {Object} [options]
   * @param {MarkerLayer} [options.selectionsMarkerLayer] - Restore snapshot of selections marker layer to given selectionsMarkerLayer.
   * @returns {Boolean} of whether or not a change was made.
   */
  redo(options) {
    this.assertCanEdit();
    const pop = this.historyProvider.redo();
    if (!pop) return false;

    return this.replayHistory(pop, options, "redo");
  }

  replayHistory(pop, options, origin) {
    this.emitWillChangeEvent();
    let failure;
    this.transactCallDepth++;
    try {
      this.applyHistoryUpdates(pop.textUpdates, origin);
    } catch (error) {
      failure = error;
    } finally {
      this.transactCallDepth--;
    }
    try {
      this.restoreFromMarkerSnapshot(pop.markers, options && options.selectionsMarkerLayer, origin);
    } catch (error) {
      failure ??= error;
    }
    try {
      this.emitDidChangeTextAndMarkerEvents(pop.markers);
    } catch (error) {
      failure ??= error;
    }
    if (failure) throw failure;
    return true;
  }

  /**
   * @public
   * @status public
   *
   * Batch multiple operations as a single undo/redo step.
   *
   * Any group of operations that are logically grouped from the perspective of
   * undoing and redoing should be performed in a transaction. If you want to
   * abort the transaction, call {@link #abortTransaction} to terminate the function's
   * execution and revert any changes performed up to the abortion.
   *
   * Pass only a callback to use default options. A numeric first argument supplies a grouping interval.
   *
   * The callback runs synchronously; returned promises are not awaited before committing.
   *
   * @param {Object|Number|Function} [options]
   * @param {Number} [options.groupingInterval] - Milliseconds for which this
   *   transaction remains open for grouping. A subsequent transaction committed
   *   in that interval is merged with it for undo and redo.
   * @param {MarkerLayer} [options.selectionsMarkerLayer] - Skip snapshots for
   *   other selection marker layers.
   * @param {Function} [fn] - A `Function` to call inside the transaction.
   * @returns {*} The callback result, or undefined when the transaction is aborted.
   */
  transact(options, fn) {
    if (this.finalizingTransactionMarkers) this.assertCanEdit();
    if (this.atomicEditContext && options?.atomicToken !== this.atomicEditContext.token)
      this.assertCanEdit();
    let groupingInterval, result, selectionsMarkerLayer;
    const revisionBefore = this.getTextRevision();
    const completionStart = this.transactionCompletionCallbacks?.length ?? 0;
    const positionsBefore = this.transactionPositions?.size
      ? Array.from(this.transactionPositions, (tracker) => [tracker, tracker.position])
      : null;
    let aborted = false;
    if (typeof options === "function") {
      fn = options;
      groupingInterval = 0;
    } else if (typeof options === "object") {
      ({ groupingInterval, selectionsMarkerLayer } = options);
      if (groupingInterval == null) {
        groupingInterval = 0;
      }
    } else {
      groupingInterval = options;
    }

    const checkpointBefore = this.historyProvider.createCheckpoint({
      markers: this.createMarkerSnapshot(selectionsMarkerLayer),
      isBarrier: true,
    });

    const previousTransfer = this.presentationTransfer;
    // A move publishes ordinary source edits for markers and the parser, but
    // retains paint until the whole synchronous transfer has completed. Keep
    // its mapping in grouped history so undo/redo can move the paint too.
    const transfer =
      options?.textTransfers && !previousTransfer
        ? { changes: [], mode: this.languageMode, transfers: options.textTransfers }
        : null;
    let coordinateMap = options?.coordinateMap;
    let completionCallbacks, failures;
    let committed = false;
    if (transfer) this.presentationTransfer = transfer;

    try {
      try {
        this.transactCallDepth++;
        result = fn();
        if (
          this.transactCallDepth === 1 &&
          this.getTextRevision() !== revisionBefore &&
          !this.atomicEditContext?.selectionFinalizersHandled
        )
          require("./markers/marker-finalizers").run(this);
        if (transfer?.changes.length) {
          coordinateMap = TextChangeMap.transfer(
            TextChangeMap.fromChanges(transfer.changes),
            transfer.transfers,
          );
        }
      } catch (exception) {
        aborted = true;
        try {
          this.revertToCheckpoint(checkpointBefore, { deleteCheckpoint: true });
        } finally {
          // Inverse splices cannot recover a point that was inside deleted
          // text. Restore the positions that entered this transaction.
          if (positionsBefore) {
            for (const [tracker, position] of positionsBefore) tracker.position = position;
          }
        }
        if (!(exception instanceof TransactionAbortedError)) throw exception;
        return;
      } finally {
        if (transfer) this.presentationTransfer = previousTransfer;
        this.transactCallDepth--;
        if (this.transactCallDepth === 0) {
          // A change listener may open its own transaction during publication.
          // Keep this transaction's callbacks with the edits that queued them.
          completionCallbacks = this.transactionCompletionCallbacks;
          this.transactionCompletionCallbacks = null;
          if (aborted && !this.isDestroyed()) this.emitDidChangeTextAndMarkerEvents(null);
        } else if (aborted && this.transactionCompletionCallbacks?.length > completionStart) {
          completionCallbacks = this.transactionCompletionCallbacks.splice(completionStart);
        }
      }

      if (this.isDestroyed()) return result;
      const endMarkerSnapshot = this.createMarkerSnapshot(selectionsMarkerLayer);
      this.historyProvider.groupChangesSinceCheckpoint(checkpointBefore, {
        markers: endMarkerSnapshot,
        deleteCheckpoint: true,
        returnChanges: false,
        coordinateMap,
      });
      if (this.getTextRevision() !== revisionBefore) {
        this.historyProvider.applyGroupingInterval(groupingInterval);
      }
      this.historyProvider.enforceUndoStackSizeLimit();
      committed = true;
      try {
        if (transfer && coordinateMap && transfer.mode === this.languageMode)
          this.languageMode.applyPresentationMap?.(coordinateMap);
      } finally {
        this.emitDidChangeTextAndMarkerEvents(endMarkerSnapshot, options?.[preparedDiff]);
      }
      return result;
    } catch (error) {
      if (completionCallbacks) failures = [error];
      throw error;
    } finally {
      if (completionCallbacks)
        require("../base/complete-cleanup")(
          completionCallbacks.map((callback) => () => callback(committed)),
          "Transaction completion failed",
          failures,
        );
    }
  }

  // Presentation work queued inside a transaction runs after the outer edit's
  // display and marker events, including cleanup when that edit rolls back.
  deferTransactionCompletion(callback) {
    if (this.transactCallDepth === 0) return false;
    (this.transactionCompletionCallbacks ??= []).push(callback);
    return true;
  }

  // Follow source edits without including a presentation position in marker
  // plans or undo state. Savepoints restore existing trackers on rollback.
  trackTransactionPosition(position, project) {
    const tracker = { position, project, dispose: () => this.transactionPositions.delete(tracker) };
    (this.transactionPositions ??= new Set()).add(tracker);
    return tracker;
  }

  updateTransactionPositions(change, projectionEdits) {
    if (!this.transactionPositions?.size) return;
    const bufferPositionAfterChange = require("./buffer-position-after-change");
    for (const tracker of this.transactionPositions) {
      tracker.position = (tracker.project ?? bufferPositionAfterChange)(
        tracker.position,
        change,
        projectionEdits,
      );
    }
  }

  // Coalesce layer-level marker notifications without opening an undo
  // transaction or delaying individual Marker change events. TextEditor uses
  // this when one command moves a whole selection set.
  batchMarkerLayerUpdates(fn) {
    this.markerUpdateBatchDepth++;
    try {
      return fn();
    } finally {
      this.markerUpdateBatchDepth--;
      this.emitPendingMarkerLayerUpdateEvents();
    }
  }

  // Scalar selection edits still expose every intermediate text state. Defer
  // history after row shifts; column-only edits keep their local index probes.
  // Snapshot readers flush dirty maps even inside a nested batch.
  batchMarkerHistory(fn) {
    const layers = Object.values(this.markerLayers).filter((layer) => layer.historyShadow);
    for (const layer of layers) layer.beginHistoryBatch(false);
    try {
      return fn();
    } finally {
      for (const layer of layers) layer.endHistoryBatch(false);
    }
  }

  /**
   * @public
   * @status public
   *
   * Abort the currently running transaction
   *
   * Only intended to be called within the `fn` option to {@link #transact}
   */
  abortTransaction() {
    throw new TransactionAbortedError("Transaction aborted.");
  }

  /**
   * @public
   * @status public
   *
   * Clear the undo stack.
   */
  clearUndoStack() {
    if (this.atomicEditContext || this.finalizingTransactionMarkers) this.assertCanEdit();
    return this.historyProvider.clearUndoStack();
  }

  /**
   * @public
   * @status extended
   *
   * Clear the redo stack without changing text or the undo stack.
   */
  clearRedoStack() {
    if (this.atomicEditContext || this.finalizingTransactionMarkers) this.assertCanEdit();
    return this.historyProvider.clearRedoStack();
  }

  /**
   * @public
   * @status public
   *
   * Create a pointer to the current state of the buffer for use
   * with {@link #revertToCheckpoint} and {@link #groupChangesSinceCheckpoint}.
   *
   * @param {Object} [options]
   * @param {MarkerLayer} [options.selectionsMarkerLayer] - When provided, skip taking snapshot for other selections markerLayers except given one.
   * @returns {Number} checkpoint id value.
   */
  createCheckpoint(options) {
    return this.historyProvider.createCheckpoint({
      markers: this.createMarkerSnapshot(options?.selectionsMarkerLayer ?? undefined),
      isBarrier: false,
    });
  }

  /**
   * @public
   * @status public
   *
   * Revert the buffer to the state it was in when the given
   * checkpoint was created.
   *
   * The redo stack will be empty following this operation, so changes since the
   * checkpoint will be lost. If the given checkpoint is no longer present in the
   * undo history, no changes will be made to the buffer and this method returns false.
   *
   * @param {Number} checkpoint - id of the checkpoint to revert to.
   * @param {Object} [options]
   * @param {MarkerLayer} [options.selectionsMarkerLayer] - Restore snapshot of selections marker layer to given selectionsMarkerLayer.
   * @returns {Boolean} Whether the operation succeeded.
   */
  revertToCheckpoint(checkpoint, options) {
    this.assertCanEdit();
    const truncated = this.historyProvider.revertToCheckpoint(checkpoint);
    if (!truncated) return false;
    if (truncated.textUpdates.length > 0) this.emitWillChangeEvent();
    this.transactCallDepth++;
    try {
      this.applyHistoryUpdates(truncated.textUpdates);
    } finally {
      this.transactCallDepth--;
    }
    this.restoreFromMarkerSnapshot(truncated.markers, options && options.selectionsMarkerLayer);
    const origin = this.emitDidChangeTextEvent();
    this.emitter.emit("did-update-markers");
    this.emitMarkerChangeEvents(truncated.markers, origin);
    return true;
  }

  /**
   * @public
   * @status public
   *
   * Group all changes since the given checkpoint into a single
   * transaction for purposes of undo/redo.
   *
   * If the given checkpoint is no longer present in the undo history, no
   * grouping will be performed and this method will return `false`.
   *
   * @param {Number} checkpoint - id of the checkpoint to group changes since.
   * @param {Object} [options]
   * @param {MarkerLayer} [options.selectionsMarkerLayer] - When provided, skip taking snapshot for other selections markerLayers except given one.
   * @returns {Boolean} indicating whether the operation succeeded.
   */
  groupChangesSinceCheckpoint(checkpoint, options) {
    return this.historyProvider.groupChangesSinceCheckpoint(checkpoint, {
      markers: this.createMarkerSnapshot(options && options.selectionsMarkerLayer),
      deleteCheckpoint: false,
    });
  }

  /**
   * @public
   * @status public
   *
   * Group the last two text changes for purposes of undo/redo.
   *
   * This operation will only succeed if there are two changes on the undo
   * stack. It will not group past the beginning of an open transaction.
   *
   * @returns {Boolean} indicating whether the operation succeeded.
   */
  groupLastChanges() {
    return this.historyProvider.groupLastChanges();
  }

  /**
   * @public
   * @status public
   *
   * Get the aggregated text changes since a checkpoint.
   *
   * If the given checkpoint is no longer present in the undo history, this
   * method will return an empty `Array`.
   *
   *
   * * `oldRange` The {@link Range} of the deleted text in the text as it existed when
   *   the checkpoint was created.
   * * `newRange`: The {@link Range} of the inserted text in the current text.
   * * `oldText`: A `String` representing the deleted text.
   * * `newText`: A `String` representing the inserted text.
   *
   * @param {Number} checkpoint - id of the checkpoint to get changes since.
   * @returns {Array<Object>} Changes since the checkpoint. See *Working With Aggregated Changes* in the {@link TextBuffer} class description for the fields.
   */
  getChangesSinceCheckpoint(checkpoint) {
    const changes = this.historyProvider.getChangesSinceCheckpoint(checkpoint);
    if (changes) {
      return normalizePatchChanges(changes);
    } else {
      return [];
    }
  }

  /**
   * @category Searching and Replacing
   */

  /**
   * @public
   * @status public
   *
   * Scan regular expression matches in the entire buffer, calling the
   * given iterator function on each match.
   *
   * If you're programmatically modifying the results, you may want to try
   * {@link #backwardsScan} to avoid tripping over your own changes.
   *
   * When options is omitted, pass the callback in its place.
   *
   * @param {RegExp} regex - A `RegExp` to search for.
   * @param {Object|Function} [options]
   * @param {Number} [options.leadingContextLineCount] - default `0`; The number of lines before the matched line to include in the results object.
   * @param {Number} [options.trailingContextLineCount] - default `0`; The number of lines after the matched line to include in the results object.
   * @param {Function} [iterator] - A `Function` that's called on each match with an `Object` containing the following keys:
   * @param {Object} iterator.result - Match information supplied as the callback's only argument.
   * @param {Array} iterator.result.match - The current regular expression match.
   * @param {String} iterator.result.matchText - A `String` with the text of the match.
   * @param {Range} iterator.result.range - The {@link Range} of the match.
   * @param {Function} iterator.result.stop - Call this `Function` to terminate the scan.
   * @param {Function} iterator.result.replace - Call this `Function` with a `String` to replace the match.
   * @param {Array<String>} iterator.result.leadingContextLines - An `Array` with `leadingContextLineCount` lines before the match.
   * @param {Array<String>} iterator.result.trailingContextLines - An `Array` with `trailingContextLineCount` lines after the match.
   */
  scan(regex, options = {}, iterator) {
    if (typeof options === "function") {
      iterator = options;
      options = {};
    }

    return this.scanInRange(regex, this.getRange(), options, iterator);
  }

  /**
   * @public
   * @status public
   *
   * Scan regular expression matches in the entire buffer in reverse
   * order, calling the given iterator function on each match.
   *
   * When options is omitted, pass the callback in its place.
   *
   * @param {RegExp} regex - A `RegExp` to search for.
   * @param {Object|Function} [options]
   * @param {Number} [options.leadingContextLineCount] - default `0`; The number of lines before the matched line to include in the results object.
   * @param {Number} [options.trailingContextLineCount] - default `0`; The number of lines after the matched line to include in the results object.
   * @param {Function} [iterator] - A `Function` that's called on each match with an `Object` containing the following keys:
   * @param {Object} iterator.result - Match information supplied as the callback's only argument.
   * @param {Array} iterator.result.match - The current regular expression match.
   * @param {String} iterator.result.matchText - A `String` with the text of the match.
   * @param {Range} iterator.result.range - The {@link Range} of the match.
   * @param {Function} iterator.result.stop - Call this `Function` to terminate the scan.
   * @param {Function} iterator.result.replace - Call this `Function` with a `String` to replace the match.
   * @param {Array<String>} iterator.result.leadingContextLines - An `Array` with `leadingContextLineCount` lines before the match.
   * @param {Array<String>} iterator.result.trailingContextLines - An `Array` with `trailingContextLineCount` lines after the match.
   */
  backwardsScan(regex, options = {}, iterator) {
    if (typeof options === "function") {
      iterator = options;
      options = {};
    }

    return this.backwardsScanInRange(regex, this.getRange(), options, iterator);
  }

  /**
   * @public
   * @status public
   *
   * Scan regular expression matches in a given range , calling the given
   * iterator function on each match.
   *
   * When options is omitted, pass the callback in its place.
   *
   * @param {RegExp} regex - A `RegExp` to search for.
   * @param {Range|Array|Object} range - A {@link Range} in which to search.
   * @param {Object|Function} [options]
   * @param {Number} [options.leadingContextLineCount] - default `0`; The number of lines before the matched line to include in the results object.
   * @param {Number} [options.trailingContextLineCount] - default `0`; The number of lines after the matched line to include in the results object.
   * @param {Function} [callback] - A `Function` that's called on each match with an `Object` containing the following keys:
   * @param {Object} callback.result - Match information supplied as the callback's only argument.
   * @param {Array} callback.result.match - The original native regular expression match, including captures and groups. Its `index`, `indices` and `input` refer to a bounded search window.
   * @param {Number} callback.result.inputOffset - UTF-16 offset of that search window in the captured buffer snapshot; add it to `match.index` for the original match offset.
   * @param {String} callback.result.matchText - A `String` with the text of the match.
   * @param {Range} callback.result.range - The {@link Range} of the match.
   * @param {Function} callback.result.stop - Call this `Function` to terminate the scan.
   * @param {Function} callback.result.replace - Call this `Function` with a `String` to replace the match.
   * @param {Array<String>} callback.result.leadingContextLines - An `Array` with `leadingContextLineCount` lines before the match.
   * @param {Array<String>} callback.result.trailingContextLines - An `Array` with `trailingContextLineCount` lines after the match.
   * @param {Boolean} [reverse] - Visit matches in reverse order. Defaults to false.
   */
  scanInRange(regex, range, options = {}, callback, reverse = false) {
    if (typeof options === "function") {
      reverse = callback;
      callback = options;
      options = {};
    }

    return scanInRange(this, regex, range, options, callback, reverse);
  }

  /**
   * @public
   * @status public
   *
   * Scan regular expression matches in a given range in reverse order,
   * calling the given iterator function on each match.
   *
   * When options is omitted, pass the callback in its place.
   *
   * @param {RegExp} regex - A `RegExp` to search for.
   * @param {Range|Array|Object} range - A {@link Range} in which to search.
   * @param {Object|Function} [options]
   * @param {Number} [options.leadingContextLineCount] - default `0`; The number of lines before the matched line to include in the results object.
   * @param {Number} [options.trailingContextLineCount] - default `0`; The number of lines after the matched line to include in the results object.
   * @param {Function} [iterator] - A `Function` that's called on each match with an `Object` containing the following keys:
   * @param {Object} iterator.result - Match information supplied as the callback's only argument.
   * @param {Array} iterator.result.match - The original native regular expression match, including captures and groups. Its `index`, `indices` and `input` refer to a bounded search window.
   * @param {Number} iterator.result.inputOffset - UTF-16 offset of that search window in the captured buffer snapshot; add it to `match.index` for the original match offset.
   * @param {String} iterator.result.matchText - A `String` with the text of the match.
   * @param {Range} iterator.result.range - The {@link Range} of the match.
   * @param {Function} iterator.result.stop - Call this `Function` to terminate the scan.
   * @param {Function} iterator.result.replace - Call this `Function` with a `String` to replace the match.
   */
  backwardsScanInRange(regex, range, options = {}, iterator) {
    if (typeof options === "function") {
      iterator = options;
      options = {};
    }

    return this.scanInRange(regex, range, options, iterator, true);
  }

  /**
   * @public
   * @status public
   *
   * Replace all regular expression matches in the entire buffer.
   * This synchronous compatibility API is limited to 8 Mi UTF-16 units so native
   * RegExp execution and replacement expansion stay bounded. Use
   * {@link #replaceAllMatches} for cooperative snapshot-backed bulk replacement.
   *
   * @param {RegExp} regex - A `RegExp` representing the matches to be replaced.
   * @param {String} replacementText - A `String` representing the text to replace each match.
   * @returns {Number} representing the number of replacements made.
   */
  replace(regex, replacementText) {
    this.assertCanEdit();
    const replacements = collectReplacements(this, regex, replacementText);

    this.transact(() => {
      if (
        !replacements.some((replacement) => replacement.physicalRange) &&
        this.tryApplyIndependentEdits(replacements, true)
      )
        return;
      for (let i = replacements.length - 1; i >= 0; i--) {
        const replacement = replacements[i];
        if (replacement.physicalRange) {
          // Editor positions clip the interior of CRLF. Regex indices do not:
          // preserve either half through storage's physical-boundary handling.
          this.emitWillChangeEvent();
          const { start, end } = replacement.physicalRange;
          this.applyChange(
            this.buffer.prepareEditFromChange({
              oldStart: start,
              oldEnd: end,
              newStart: start,
              oldText: replacement.oldText,
              newText: replacement.text,
            }),
            { recordHistory: true },
          );
        } else {
          this.setTextInRange(replacement.range, replacement.text, {
            normalizeLineEndings: false,
          });
        }
      }
    });

    return replacements.length;
  }

  /**
   * @public
   * @status experimental
   *
   * Search an immutable revision without flattening the document. The returned
   * session provides cancellable iteration, exact counting, sparse navigation
   * checkpoints and a separately bounded list of presentation ranges.
   * @param {RegExp} regex - Expression to search for.
   * @param {Object} [options] - Optional range and AbortSignal.
   * @returns {Object} Revision-bound search session.
   */
  createSearch(regex, { range, ...options } = {}) {
    const revision = this.getTextRevision();
    return this.buffer.createSearch(regex, range && Range.fromObject(range), {
      ...options,
      revision,
      isCurrent: () => !this.isDestroyed() && this.getTextRevision() === revision,
    });
  }

  /**
   * @public
   * @status experimental
   *
   * Prepare all replacements against one snapshot, then commit atomically as
   * one undo operation. Cancellation or concurrent edits discard the plan.
   * @param {RegExp} regex - Expression to replace.
   * @param {String} replacement - ECMAScript replacement template.
   * @param {Object} [options] - Ranges, signal, literalReplacement and transformReplacement.
   * @param {Function} [options.didCommit] - Synchronous finalizer run after all text changes and before public change observers.
   * @returns {Promise<Number>} Number of replaced matches.
   */
  async replaceAllMatches(regex, replacement, options = {}) {
    const plan = await this.prepareReplaceAllMatches(regex, replacement, options);
    return plan.commit(options);
  }

  /**
   * @public
   * @status experimental
   *
   * Prepare replacements without publishing text or markers. The one-use plan exposes count, snapshot, validate(), commit() and dispose().
   * @param {RegExp} regex - Expression to replace.
   * @param {String} replacement - Replacement template.
   * @param {Object} [options] - Replacement options and cancellation signal.
   * @returns {Promise<Object>} Revision-bound replacement plan.
   */
  async prepareReplaceAllMatches(regex, replacement, options = {}) {
    return require("./prepared-replacements").preparePlan(this, regex, replacement, options);
  }

  /**
   * @public
   * @status experimental
   *
   * Publish prepared replacements across buffers before delivering any change observers.
   * @param {Array<Object>} plans - One prepared replacement plan per buffer.
   * @param {Object} [options] - Optional signal, isCurrent predicate, and synchronous didCommit model-publication callback.
   * @returns {Number} Replaced occurrences; observer failures are marked committed.
   */
  static commitPreparedReplacements(plans, options = {}) {
    return require("./prepared-replacements").commitPlans(plans, options);
  }

  /**
   * @public
   * @status experimental
   *
   * Asynchronously search the buffer for a given regex.
   *
   * @param {RegExp} regex - A `RegExp` to search for.
   * @returns {Promise<Object|null>} Resolves to the first range-compatible object with start/end points, or null when no match exists. Use {@link Range.fromObject} when a Range instance is needed.
   */
  find(regex) {
    return this.buffer.find(regex);
  }

  /**
   * @public
   * @status experimental
   *
   * Asynchronously search a given range of the buffer for a given regex.
   *
   * @param {RegExp} regex - A `RegExp` to search for.
   * @param {Range|Array|Object} range - A {@link Range} to search within.
   * @returns {Promise<Object|null>} Resolves to the first range-compatible object with start/end points, or null when no match exists. Use {@link Range.fromObject} when a Range instance is needed.
   */
  findInRange(regex, range) {
    return this.buffer.findInRange(regex, Range.fromObject(range));
  }

  /**
   * @public
   * @status experimental
   *
   * Search the buffer for a given regex.
   *
   * @param {RegExp} regex - A `RegExp` to search for.
   * @returns {Object|null} The first range-compatible object with start/end points, or null when no match exists. Use {@link Range.fromObject} when a Range instance is needed.
   */
  findSync(regex) {
    return this.buffer.findSync(regex);
  }

  /**
   * @public
   * @status experimental
   *
   * Search a given range of the buffer for a given regex.
   *
   * @param {RegExp} regex - A `RegExp` to search for.
   * @param {Range|Array|Object} range - A {@link Range} to search within.
   * @returns {Object|null} The first range-compatible object with start/end points, or null when no match exists. Use {@link Range.fromObject} when a Range instance is needed.
   */
  findInRangeSync(regex, range) {
    return this.buffer.findInRangeSync(regex, Range.fromObject(range));
  }

  /**
   * @public
   * @status experimental
   *
   * Asynchronously search the buffer for a given regex.
   *
   * @param {RegExp} regex - A `RegExp` to search for.
   * @returns {Promise<Array<Object>>} Resolves to range-compatible objects with start/end points. Convert an entry with {@link Range.fromObject} when a Range instance is needed.
   */
  findAll(regex) {
    return this.buffer.findAll(regex);
  }

  /**
   * @public
   * @status experimental
   *
   * Asynchronously search a given range of the buffer for a given regex.
   *
   * @param {RegExp} regex - A `RegExp` to search for.
   * @param {Range|Array|Object} range - A {@link Range} to search within.
   * @returns {Promise<Array<Object>>} Resolves to range-compatible objects with start/end points. Convert an entry with {@link Range.fromObject} when a Range instance is needed.
   */
  findAllInRange(regex, range) {
    return this.buffer.findAllInRange(regex, Range.fromObject(range));
  }

  /**
   * @public
   * @status experimental
   *
   * Run an regexp search on the buffer
   *
   * @param {RegExp} regex - A `RegExp` to search for.
   * @returns {Array<Object>} Range-compatible objects with start/end points. Convert an entry with {@link Range.fromObject} when a Range instance is needed.
   */
  findAllSync(regex) {
    return this.buffer.findAllSync(regex);
  }

  /**
   * @public
   * @status experimental
   *
   * Search a given range of the buffer for a given regex.
   *
   * @param {RegExp} regex - A `RegExp` to search for.
   * @param {Range|Array|Object} range - A {@link Range} to search within.
   * @returns {Array<Object>} Range-compatible objects with start/end points. Convert an entry with {@link Range.fromObject} when a Range instance is needed.
   */
  findAllInRangeSync(regex, range) {
    return this.buffer.findAllInRangeSync(regex, Range.fromObject(range));
  }

  /**
   * @public
   * @status experimental
   *
   * Search a given range of the buffer for a given regex. Store
   * the matching ranges in the given marker layer.
   *
   * @param {MarkerLayer} markerLayer - A {@link MarkerLayer} to populate.
   * @param {RegExp} regex - A `RegExp` to search for.
   * @param {Range|Array|Object} range - A {@link Range} to search within.
   * @param {Object} [options] - Options for this operation.
   * @param {Boolean} [options.exclusive] - Treat edits at the marker endpoints as outside the marker.
   * @param {String} [options.invalidate=overlap] - Marker invalidation strategy; see {@link #markRange}.
   * @param {Boolean} [options.tailed=true] - Whether each match marker retains a tail.
   * @returns {Array<Marker>} The matching markers.
   */
  findAndMarkAllInRangeSync(markerLayer, regex, range, options = {}) {
    const startId = this.nextMarkerId;
    const exclusive =
      options.exclusive ?? (options.invalidate === "inside" || options.tailed === false);
    for (const match of this.buffer.findAllInRangeSync(regex, Range.fromObject(range))) {
      const id = this.nextMarkerId++;
      markerLayer.index.insert(id, match.start, match.end);
      markerLayer.index.setExclusive(id, exclusive);
    }
    const markers = [];
    for (let id = startId; id < this.nextMarkerId; id++) {
      const marker = new Marker(id, markerLayer, null, options, true);
      markerLayer.markersById.set(id, marker);
      markers.push(marker);
    }
    return markers;
  }

  /**
   * @public
   * @status experimental
   *
   * Find fuzzy match suggestions in the buffer
   *
   * @param {String} query - A `String` to search for.
   * @param {String} extraWordCharacters - A `String` of additional word characters to use when deciphering word boundaries
   * @param {Number} maxCount - A `Number` that limits the number of matches returned
   * @returns {Promise<Array<Object>|null>} Resolves to subsequence matches containing plain row/column positions, or null when the search provides no result.
   */
  findWordsWithSubsequence(query, extraWordCharacters, maxCount) {
    return this.buffer.findWordsWithSubsequence(query, extraWordCharacters, maxCount);
  }

  /**
   * @public
   * @status experimental
   *
   * Find fuzzy match suggestions in the buffer in a given range
   *
   * @param {String} query - A `String` to search for.
   * @param {String} extraWordCharacters - A `String` of additional word characters to use when deciphering word boundaries
   * @param {Number} maxCount - A `Number` that limits the number of matches returned
   * @param {Range|Array|Object} range - A {@link Range} that specifies the portion of the buffer to search
   * @returns {Promise<Array<Object>|null>} Resolves to subsequence matches containing plain row/column positions, or null when the search provides no result.
   */
  findWordsWithSubsequenceInRange(query, extraWordCharacters, maxCount, range) {
    return this.buffer.findWordsWithSubsequenceInRange(
      query,
      extraWordCharacters,
      maxCount,
      Range.fromObject(range),
    );
  }

  /**
   * @public
   * @status extended
   *
   * Find completion words in an immutable snapshot without allocating every
   * occurrence. Coordinates are absolute UTF-16 buffer points. Each result
   * contains word, score, matchIndices, the first position, occurrences,
   * minimum row distance and containsPosition (inclusive of the word's end).
   * Words and queries are limited to 80 UTF-16 units. Word characters cannot
   * include line endings; use the legacy subsequence API for multiline tokens.
   * @param {String} query - Typed subsequence.
   * @param {Object} [options] - Search options.
   * @param {Range} [options.range] - Clipped search range; defaults to the buffer.
   * @param {Point} [options.position] - Cursor for distance and containment.
   * @param {String} [options.extraWordCharacters] - Additional word characters.
   * @param {Number} [options.maxCount=20] - Maximum distinct words returned.
   * @param {AbortSignal} [options.signal] - Cancel obsolete work; resolves to an empty list.
   * @returns {Promise<Array<Object>>} Ranked candidates. Distance is Infinity without a position.
   * @category Searching
   */
  findWordCandidates(query, options = {}) {
    return this.buffer.findWordCandidates(query, {
      ...options,
      range: options.range ? this.clipRange(options.range) : undefined,
      position: options.position ? this.clipPosition(options.position) : undefined,
    });
  }

  /**
   * @category Buffer Range Details
   */

  /**
   * @public
   * @status public
   *
   * Get the range spanning from `[0, 0]` to {@link #getEndPosition}.
   *
   * @returns {Range}
   */
  getRange() {
    return new Range(this.getFirstPosition(), this.getEndPosition());
  }

  /**
   * @public
   * @status public
   *
   * Get the number of lines in the buffer.
   *
   * @returns {Number}
   */
  getLineCount() {
    return this.buffer.getLineCount();
  }

  /**
   * @public
   * @status public
   *
   * Get the last 0-indexed row in the buffer.
   *
   * @returns {Number}
   */
  getLastRow() {
    return this.getLineCount() - 1;
  }

  /**
   * @public
   * @status public
   *
   * Get the first position in the buffer, which is always `[0, 0]`.
   *
   * @returns {Point}
   */
  getFirstPosition() {
    return new Point(0, 0);
  }

  /**
   * @public
   * @status public
   *
   * Get the maximal position in the buffer, where new text would be
   * appended.
   *
   * @returns {Point}
   */
  getEndPosition() {
    return Point.fromObject(this.buffer.getExtent());
  }

  /**
   * @public
   * @status public
   *
   * Get the length of the buffer's text.
   * @returns {Number} The number of UTF-16 code units, including line endings.
   */
  getLength() {
    return this.buffer.getLength();
  }

  /**
   * @public
   * @status public
   *
   * Get the length of the buffer in characters.
   *
   * @returns {Number}
   */
  getMaxCharacterIndex() {
    return this.characterIndexForPosition(Point.INFINITY);
  }

  /**
   * @public
   * @status public
   *
   * Get the range for the given row
   *
   * @param {Number} row - A `Number` representing a 0-indexed row.
   * @param {Boolean} [includeNewline] - A `Boolean` indicating whether or not to include the newline, which results in a range that extends to the start of the next line. (default: `false`)
   * @returns {Range}
   */
  rangeForRow(row, includeNewline) {
    row = Math.max(row, 0);
    row = Math.min(row, this.getLastRow());
    if (includeNewline && row < this.getLastRow()) {
      return new Range(new Point(row, 0), new Point(row + 1, 0));
    } else {
      return new Range(new Point(row, 0), new Point(row, this.lineLengthForRow(row)));
    }
  }

  /**
   * @public
   * @status public
   *
   * Convert a position in the buffer in row/column coordinates to an
   * absolute character offset, inclusive of line ending characters.
   *
   * The position is clipped prior to translating.
   *
   * @param {Point|Array<Number>|Object} position - A {@link Point} or point-compatible `Array`.
   * @returns {Number}
   */
  characterIndexForPosition(position) {
    return this.buffer.characterIndexForPosition(Point.fromObject(position));
  }

  /**
   * @public
   * @status public
   *
   * Convert an absolute character offset, inclusive of newlines, to a
   * position in the buffer in row/column coordinates.
   *
   * The offset is clipped prior to translating.
   *
   * @param {Number} offset - A `Number`.
   * @returns {Point}
   */
  positionForCharacterIndex(offset) {
    return Point.fromObject(this.buffer.positionForCharacterIndex(offset));
  }

  /**
   * @public
   * @status public
   *
   * Clip the given range so it starts and ends at valid positions.
   *
   * For example, the position `[1, 100]` is out of bounds if the line at row 1 is
   * only 10 characters long, and it would be clipped to `(1, 10)`.
   *
   * @param {Range|Array|Object} range - A {@link Range} or range-compatible `Array` to clip.
   * @returns {Range} given {@link Range} if it is already in bounds, or a new clipped {@link Range} if the given range is out-of-bounds.
   */
  clipRange(range) {
    range = Range.fromObject(range);
    if (this.clipPosition === defaultClipPosition && range.start.row === range.end.row) {
      Point.assertValid(range.start);
      Point.assertValid(range.end);
      const row = range.start.row;
      if (row >= 0 && row <= this.getLastRow()) {
        // Both endpoints share the same bounds. A single-row edit should not
        // repeat the line count and line length lookups for each point.
        const lineLength = this.lineLengthForRow(row);
        const start =
          range.start.column < 0
            ? new Point(row, 0)
            : range.start.column > lineLength
              ? new Point(row, lineLength)
              : range.start;
        const end =
          range.end.column < 0
            ? new Point(row, 0)
            : range.end.column > lineLength
              ? new Point(row, lineLength)
              : range.end;
        return start === range.start && end === range.end ? range : new Range(start, end);
      }
    }
    const start = this.clipPosition(range.start);
    const end = this.clipPosition(range.end);
    if (range.start.isEqual(start) && range.end.isEqual(end)) {
      return range;
    } else {
      return new Range(start, end);
    }
  }

  /**
   * @public
   * @status public
   *
   * Clip the given point so it is at a valid position in the buffer.
   *
   * For example, the position (1, 100) is out of bounds if the line at row 1 is
   * only 10 characters long, and it would be clipped to (1, 10)
   *
   * @param {Point|Array<Number>|Object} position - A {@link Point} or point-compatible `Array`.
   * @param {Object} [options] - Options for this operation.
   * @param {String} [options.clipDirection] - The value forward moves a position at or beyond a non-final line ending to the start of the next row.
   * @returns {Point} new {@link Point} if the given position is invalid, otherwise returns the given position.
   */
  clipPosition(position, options) {
    position = Point.fromObject(position);
    Point.assertValid(position);
    const { row, column } = position;
    if (row < 0) {
      return this.getFirstPosition();
    } else if (row > this.getLastRow()) {
      return this.getEndPosition();
    } else if (column < 0) {
      return Point(row, 0);
    } else if (column === 0 && options?.clipDirection !== "forward") {
      // Every line contains its start; only forward clipping can cross it.
      return position;
    } else {
      const lineLength = this.lineLengthForRow(row);
      if (
        column >= lineLength &&
        row < this.getLastRow() &&
        options &&
        options.clipDirection === "forward"
      ) {
        return new Point(row + 1, 0);
      } else if (column > lineLength) {
        return new Point(row, lineLength);
      } else {
        return position;
      }
    }
  }

  /**
   * @category Buffer Operations
   */

  /**
   * @public
   * @status public
   *
   * Save the buffer.
   *
   * @param {Object} [options]
   * @param {EditorWindow} [options.window] - Window that owns a save-confirmation notification; defaults to the focused window.
   * @param {Boolean} [options.autoSave] - Mark the completed save as automatic in {@link #onDidSave}.
   * @returns {Promise<TextBuffer>} Resolves to the saved buffer. Rejects with SaveCancelledError if confirmation is cancelled, the backing file changes before writing, or a newer save supersedes this one.
   */
  save(options = {}) {
    return this.saveTo(options);
  }

  /**
   * @public
   * @status public
   *
   * Save the buffer at a specific path.
   *
   * @param {String} filePath - The path to save at.
   * @param {Object} [options]
   * @param {EditorWindow} [options.window] - Window that owns a save-confirmation notification; defaults to the focused window.
   * @param {Boolean} [options.autoSave] - Mark the completed save as automatic in {@link #onDidSave}.
   * @returns {Promise<TextBuffer>} Resolves to the saved buffer. Rejects with SaveCancelledError if confirmation is cancelled or a newer save supersedes this one. A successful save to another path clears the confirmation policy.
   */
  saveAs(filePath, options = {}) {
    if (!filePath) {
      throw new Error("Can't save buffer with no file path");
    }
    let file;
    if (this.file?.getPath() === filePath) {
      file = this.file;
    } else {
      file = new File(filePath);
    }
    return this.saveTo(options, file);
  }

  /**
   * @public
   * @status public
   *
   * Require confirmation before saving to the current backing path. The
   * serializable policy is shared by all editors of this buffer. The warning
   * offers approval once, approval for this buffer's session, or cancellation.
   * Session approval is not serialized. Setting the same policy again
   * preserves its pending warning and session approval.
   *
   * @param {Object|null} confirmation - Warning text, or null to clear it.
   * @param {String} confirmation.message - A concise authored Markdown question shown before saving. Put paths and other raw data in `detail`.
   * @param {String} [confirmation.detail] - Literal plain-text context, including paths and other raw data.
   */
  setSaveConfirmation(confirmation) {
    if (confirmation != null) {
      if (
        typeof confirmation !== "object" ||
        Array.isArray(confirmation) ||
        typeof confirmation.message !== "string" ||
        !confirmation.message.trim() ||
        (confirmation.detail != null && typeof confirmation.detail !== "string")
      ) {
        throw new TypeError("Save confirmation requires a message and optional detail strings");
      }
      if (!this.getPath()) throw new Error("Save confirmation requires a backing path");
      if (
        this.saveConfirmation &&
        sameSavePath(this.saveConfirmation.path, this.getPath()) &&
        this.saveConfirmation.message === confirmation.message &&
        this.saveConfirmation.detail === (confirmation.detail ?? undefined)
      ) {
        return;
      }
    }
    this.pendingConfirmedSave?.cancel();
    this.saveConfirmationDecision = "ask";
    this.saveConfirmation =
      confirmation == null
        ? null
        : {
            path: this.getPath(),
            message: confirmation.message,
            ...(confirmation.detail == null ? {} : { detail: confirmation.detail }),
          };
  }

  /**
   * @public
   * @status public
   *
   * Return a copy of the current backing path's save-confirmation policy.
   *
   * @returns {Object|null} The message and optional detail, or null.
   */
  getSaveConfirmation() {
    if (!this.saveConfirmation || !sameSavePath(this.saveConfirmation.path, this.getPath())) {
      return null;
    }
    const { message, detail } = this.saveConfirmation;
    return { message, ...(detail == null ? {} : { detail }) };
  }

  /**
   * @public
   * @status public
   *
   * Determine whether the current path can be saved automatically.
   *
   * @returns {Boolean} Whether an automatic save may proceed.
   */
  canSaveAutomatically() {
    return (
      this.fileState !== "conflicted" &&
      this.fileState !== "removed" &&
      !this.hasDecodingErrors() &&
      (!this.saveConfirmation ||
        !sameSavePath(this.saveConfirmation.path, this.getPath()) ||
        this.saveConfirmationDecision === "always")
    );
  }

  assertDecodingAllowsSave(file, filePath) {
    let lossyRead = this.lossyRead;
    const observed = this.lossyBackingFile;
    if (!lossyRead && observed) {
      if (
        file === observed.file ||
        sameSavePath(filePath, observed.path) ||
        sameSavePath(filePath, observed.file.getPath())
      ) {
        lossyRead = observed;
      } else if (file instanceof File && observed.file instanceof File) {
        // A distinct Save As name can still refer to the protected source.
        const options = { bigint: true, throwIfNoEntry: false };
        const destination = fs.statSync(filePath, options);
        const source = destination && fs.statSync(observed.file.getPath(), options);
        if (source && source.dev === destination.dev && source.ino === destination.ino) {
          lossyRead = observed;
        }
      }
    }
    if (lossyRead) {
      const error = new Error(
        "Some file bytes could not be decoded. Reopen the file in the correct encoding using Encoding Selector: Show, then save again.",
      );
      error.code = "ELOSSYDECODING";
      error.path = lossyRead.path ?? filePath;
      throw error;
    }
  }

  /** @private */
  saveTo(options, destination) {
    if (this.destroyed) return Promise.reject(new Error("Can't save destroyed buffer"));
    const file = destination ?? this.file;
    if (!file) return Promise.reject(new Error("Can't save a buffer with no file"));
    const filePath = file.getPath();
    try {
      this.assertDecodingAllowsSave(file, filePath);
    } catch (error) {
      return Promise.reject(error);
    }
    const confirmation = this.saveConfirmation;
    const autoSave = options?.autoSave === true;
    if (
      autoSave &&
      (this.fileState === "conflicted" || this.fileState === "removed") &&
      sameSavePath(filePath, this.getPath())
    )
      return Promise.reject(
        new SaveCancelledError("Automatic save cancelled because the file changed on disk"),
      );
    if (!confirmation || !sameSavePath(confirmation.path, filePath)) {
      return this.performSave(file, { autoSave, useCurrentFile: !destination });
    }
    const pending = this.pendingConfirmedSave;
    if (pending && sameSavePath(pending.path, filePath) && !pending.cancelled) {
      if (
        !autoSave &&
        pending.writeRevision != null &&
        pending.writeRevision !== this.getTextRevision()
      ) {
        // The current write cannot include this revision. Start a fresh save
        // after it completes so the later request owns its own confirmation.
        return pending.promise.then(() => {
          this.assertSaveTargetCurrent(pending.destination, true, pending);
          return this.saveTo(options, destination);
        });
      }
      pending.autoSave &&= autoSave;
      return pending.promise;
    }
    const operation = {
      path: filePath,
      destination: file,
      confirmation,
      autoSave,
      fileOperationGeneration: this.fileOperationGeneration,
      started: false,
      cancelled: false,
      cancel: () => {
        operation.cancelled = true;
        operation.cancelPrompt?.();
      },
    };
    this.pendingConfirmedSave = operation;
    operation.promise = Promise.resolve()
      .then(() => {
        this.assertConfirmedSaveCurrent(operation);
        return this.saveConfirmationDecision === "always"
          ? "always"
          : confirmSave(this, confirmation, operation, options.window);
      })
      .then((decision) => {
        this.assertConfirmedSaveCurrent(operation);
        if (decision === "always") this.saveConfirmationDecision = "always";
        return this.performSave(file, { operation });
      })
      .finally(() => {
        if (this.pendingConfirmedSave === operation) this.pendingConfirmedSave = null;
      });
    return operation.promise;
  }

  /** @private */
  assertConfirmedSaveCurrent(operation) {
    if (
      this.destroyed ||
      operation.cancelled ||
      this.saveConfirmation !== operation.confirmation ||
      (!operation.started && operation.fileOperationGeneration !== this.fileOperationGeneration) ||
      !sameSavePath(operation.path, this.getPath())
    ) {
      throw new SaveCancelledError("Save cancelled because the buffer or its backing file changed");
    }
  }

  /** @private */
  assertSaveTargetCurrent(file, useCurrentFile, operation) {
    if (operation) this.assertConfirmedSaveCurrent(operation);
    if (useCurrentFile && this.file !== file) {
      throw new SaveCancelledError("Save cancelled because the backing file changed");
    }
  }

  /** @private */
  performSave(file, options) {
    const writes = this.projectWrites;
    const saving = this.#writeFile(file, options);
    return writes ? writes.track(saving) : saving;
  }

  async #writeFile(file, { autoSave, operation, useCurrentFile }) {
    if (this.destroyed) throw new Error("Can't save destroyed buffer");
    if (!file) throw new Error("Can't save a buffer with no file");

    const filePath = file.getPath();
    const sourceRevision = this.getPathRevision();
    this.assertDecodingAllowsSave(file, filePath);

    if (operation) operation.started = true;
    const saveRequest = ++this.saveRequestSequence;
    this.fileOperationGeneration++;
    this.outstandingSaveCount++;

    let resolveWrite;
    let writeSucceeded = false;
    let recoveryCleanup;
    let retainRecoveryOnFailure;
    try {
      const localFile = file instanceof File;
      await this.emitter.emitAsync("will-save", { path: filePath });

      // Hooks can await a separate save. Serialize the backup, write and state
      // update after hooks finish, and discard any request overtaken there.
      while (this.saveWriteDone) await this.saveWriteDone;
      if (saveRequest < this.lastWrittenSaveRequest) {
        throw new SaveCancelledError("Save cancelled because a newer save completed");
      }
      if (this.fileWatchOperationDepth > 0) {
        throw new SaveCancelledError("Save cancelled because a file operation is in progress");
      }
      this.assertSaveTargetCurrent(file, useCurrentFile, operation);
      if (this.file === file && this.getPathRevision() !== sourceRevision)
        throw new SaveCancelledError("Save cancelled because the backing file moved");
      const backingFile = this.file;
      const backingPath = this.getPath();
      const backingRevision = this.getPathRevision();
      const assertWriteTarget = () => {
        if (
          this.file !== backingFile ||
          this.getPathRevision() !== backingRevision ||
          this.getPath() !== backingPath ||
          file.getPath() !== filePath
        )
          throw new SaveCancelledError("Save cancelled because the backing file changed");
      };
      assertWriteTarget();
      const { promise, resolve } = Promise.withResolvers();
      this.saveWriteDone = promise;
      resolveWrite = resolve;
      // A load begun while save hooks were pending must not commit a read
      // that overlaps the write those hooks allowed.
      this.fileOperationGeneration++;

      if (localFile) await fs.promises.mkdir(path.dirname(filePath), { recursive: true });
      let releaseRecovery;
      if (this.prepareSaveRecovery) {
        releaseRecovery = await this.prepareSaveRecovery(filePath);
      }
      try {
        this.assertSaveTargetCurrent(file, useCurrentFile, operation);
        assertWriteTarget();
        this.assertDecodingAllowsSave(file, filePath);
      } catch (error) {
        await releaseRecovery?.();
        throw error;
      }

      const encoding = this.getEncoding();
      retainRecoveryOnFailure = releaseRecovery;
      const destination = localFile ? filePath : file.createWriteStream();
      const writeTo = (target) => {
        if (operation) operation.writeRevision = this.getTextRevision();
        return this.buffer.save(target, encoding, { deferCommit: true });
      };
      let commit;
      try {
        commit = await writeTo(destination);
      } catch (error) {
        if (!["EACCES", "EPERM"].includes(error.code) || !localFile) throw error;

        const isWindows = process.platform === "win32";
        if (isWindows) {
          const winattr = await getWinattr();
          assertWriteTarget();
          const attrs = await winattr.getAttributes(filePath);
          assertWriteTarget();
          if (!attrs.hidden) throw error;

          try {
            await winattr.setAttributes(filePath, { hidden: false });
            try {
              assertWriteTarget();
              this.assertDecodingAllowsSave(file, filePath);
              commit = await writeTo(filePath);
            } finally {
              await winattr.setAttributes(filePath, { hidden: true });
            }
          } catch (retryError) {
            if (retryError instanceof SaveCancelledError) throw retryError;
            throw error;
          }
        } else {
          assertWriteTarget();
          const fsAdmin = require("@lumine-code/fs-admin");
          try {
            this.assertDecodingAllowsSave(file, filePath);
            commit = await writeTo(fsAdmin.createWriteStream(filePath));
          } catch {
            throw error;
          }
        }
      }

      retainRecoveryOnFailure = null;
      recoveryCleanup = releaseRecovery?.();
      const failedRecovery = this.failedSaveRecovery?.get(filePath);
      if (failedRecovery) {
        this.failedSaveRecovery.delete(filePath);
        recoveryCleanup = Promise.all([recoveryCleanup, failedRecovery()]);
      }
      this.lastWrittenSaveRequest = saveRequest;
      assertWriteTarget();
      commit();
      this.#recoveredBaseDigest = undefined;
      this.lossyBackingFile = null;
      this.didHaveFileOnDisk = true;
      this.setFile(file);
      this.baseEncoding = encoding;
      this.fileOperationGeneration++;
      this.digestWhenLastPersisted = this.buffer.baseTextDigest();
      this.loaded = true;
      this.updateFileStateFromBuffer({ resolveStickyState: true });
      writeSucceeded = true;
    } catch (error) {
      // Keep the pre-failure copy. The fresh lease also covers a retry after
      // recovery has already cleared the previous lease.
      if (retainRecoveryOnFailure) {
        const failedRecovery = (this.failedSaveRecovery ??= new Map());
        const releasePrevious = failedRecovery.get(filePath);
        failedRecovery.set(filePath, retainRecoveryOnFailure);
        recoveryCleanup = releasePrevious?.();
      }
      throw error;
    } finally {
      if (resolveWrite) {
        const finishWrite = () => {
          this.saveWriteDone = null;
          resolveWrite(writeSucceeded);
        };
        // Let this save finish while cleanup runs. The next writer needs a
        // fresh backup of the committed bytes.
        if (recoveryCleanup) recoveryCleanup.then(finishWrite, finishWrite);
        else finishWrite();
      }
      this.outstandingSaveCount--;
      if (this.destroyed && this.outstandingSaveCount === 0) this.resetDestroyedText();
      if (this.pendingFileReconcile) queueMicrotask(() => void this.reconcileWatchedFile?.());
    }

    const event = { path: filePath };
    if (operation?.autoSave ?? autoSave) event.autoSave = true;
    this.emitter.emit("did-save", event);
    return this;
  }

  /**
   * @public
   * @status public
   *
   * Reload the file's content from disk.
   *
   * @returns {Promise<TextBuffer|undefined>} Resolves to this buffer after loading, or undefined when a newer operation supersedes the load.
   */
  async reload() {
    if (!this.saveWriteDone) return this.reloadFromSource({ discardChanges: true });
    const file = this.file;
    const filePath = this.getPath();
    const textRevision = this.getTextRevision();
    do {
      const saved = await this.saveWriteDone;
      // A failed writer may have left an incomplete file. A deferred reload
      // also loses ownership when the document is edited or retargeted.
      if (
        !saved ||
        this.destroyed ||
        this.file !== file ||
        this.getPath() !== filePath ||
        this.getTextRevision() !== textRevision
      )
        return;
    } while (this.saveWriteDone);
    return this.reloadFromSource({ discardChanges: true, textRevision });
  }

  async reloadFromSource(options) {
    this.explicitReloadDepth++;
    try {
      return await this.load({ ...options, internal: true });
    } finally {
      this.explicitReloadDepth--;
      if (this.explicitReloadDepth === 0 && this.pendingFileReconcile) {
        await this.reconcileWatchedFile?.();
      }
    }
  }

  /**
   * @category Display Layers
   */

  addDisplayLayer(params) {
    const id = this.nextDisplayLayerId++;
    const displayLayer = new DisplayLayer(id, this, params);
    this.displayLayers[id] = displayLayer;
    return displayLayer;
  }

  getDisplayLayer(id) {
    return this.displayLayers[id];
  }

  setDisplayLayers(displayLayers) {
    this.displayLayers = displayLayers;
    // Used for deserialization
  }

  /**
   * @category Language Modes
   */

  /**
   * @public
   * @status experimental
   *
   * Get the language mode associated with this buffer.
   *
   * @returns {Object} language mode `Object` (See {@link TextBuffer#setLanguageMode} for its interface).
   */
  getLanguageMode() {
    return this.languageMode;
  }

  /**
   * @public
   * @status experimental
   *
   * Set the language mode for this buffer.
   *
   * @param {Object} languageMode - an `Object` with the following methods:
   * @param {Function} languageMode.getLanguageId - A `Function` that returns a `String` identifying the language.
   * @param {Function} languageMode.bufferDidChange - A `Function` that is called whenever the buffer changes.
   * @param {Object} languageMode.bufferDidChange.change - An `Object` with the following fields:
   * @param {String} languageMode.bufferDidChange.change.oldText - The deleted text
   * @param {Range} languageMode.bufferDidChange.change.oldRange - The {@link Range} of the deleted text before the change took place.
   * @param {String} languageMode.bufferDidChange.change.newText - The inserted text
   * @param {Range} languageMode.bufferDidChange.change.newRange - The {@link Range} of the inserted text after the change took place.
   * @param {Function} languageMode.onDidChangeHighlighting - A `Function` that takes a callback `Function` and calls it with a {@link Range} argument whenever the syntax of a given part of the buffer is updated.
   * @param {Function} languageMode.buildHighlightIterator - A function that returns an iterator object with the following methods:
   * @param {Function} languageMode.buildHighlightIterator.seek - A `Function` that takes a {@link Point} and resets the iterator to that position.
   * @param {Function} languageMode.buildHighlightIterator.moveToSuccessor - A `Function` that advances the iterator to the next token
   * @param {Function} languageMode.buildHighlightIterator.getPosition - A `Function` that returns a {@link Point} representing the iterator's current position in the buffer.
   * @param {Function} languageMode.buildHighlightIterator.getCloseScopeIds - A `Function` that returns an `Array` of `Numbers` representing scopes that end at the current position.
   * @param {Function} languageMode.buildHighlightIterator.getOpenScopeIds - A `Function` that returns an `Array` of `Numbers` representing scopes that begin at the current position.
   * @param {Function} languageMode.bufferDidFinishTransaction - Called after the text changes in a transaction have been aggregated.
   */
  setLanguageMode(languageMode) {
    if (languageMode !== this.languageMode) {
      this.syntaxSnapshotToken = null;
      const oldLanguageMode = this.languageMode;
      if (typeof this.languageMode.destroy === "function") {
        this.languageMode.destroy();
      }
      this.languageMode = languageMode || new NullLanguageMode({ buffer: this });
      for (const id in this.displayLayers) {
        const displayLayer = this.displayLayers[id];
        displayLayer.bufferDidChangeLanguageMode(languageMode);
      }
      this.emitter.emit("did-change-language-mode", {
        newMode: this.languageMode,
        oldMode: oldLanguageMode,
      });
    }
  }

  /**
   * @public
   * @status experimental
   *
   * Call the given callback whenever the buffer's language mode changes.
   *
   * @param {Function} callback - A `Function` to call when the language mode changes.
   * @param {Object} callback.languageMode - The buffer's new language mode `Object`. See {@link TextBuffer#setLanguageMode} for its interface.
   * @param {Object} callback.oldLanguageMode - The buffer's old language mode `Object`. See {@link TextBuffer#setLanguageMode} for its interface.
   * @returns {Disposable} that can be used to stop the callback from being called.
   * @category Event Subscription
   */
  onDidChangeLanguageMode(callback) {
    return this.emitter.on("did-change-language-mode", ({ newMode, oldMode }) =>
      callback(newMode, oldMode),
    );
  }

  /**
   * @category Private Utility Methods
   */
  setFileState(fileState) {
    if (fileState !== "conflicted" && fileState !== "removed")
      this.#recoveredBaseDigest = undefined;
    if (this.fileState === fileState) return false;
    this.fileState = fileState;
    this.emitter.emit("did-change-file-state", fileState);
    return true;
  }

  deriveFileStateFromBuffer() {
    if (this.file) {
      return this.buffer.isModified() ? "modified" : "unmodified";
    }
    return this.buffer.getLength() > 0 ? "modified" : "unmodified";
  }

  updateFileStateFromBuffer({ resolveStickyState = false } = {}) {
    if (!resolveStickyState && (this.fileState === "conflicted" || this.fileState === "removed")) {
      return false;
    }
    return this.setFileState(this.deriveFileStateFromBuffer());
  }

  #reconcileMatchingBase() {
    // The watcher's first read can confirm the external revision just loaded
    // by deserialize(). It must not approve overwriting it with the draft.
    if (this.#recoveredBaseDigest !== undefined && this.buffer.isModified())
      return this.setFileState("conflicted");
    return this.updateFileStateFromBuffer({ resolveStickyState: true });
  }

  updateDidHaveFileOnDisk() {
    if (this.didHaveFileOnDisk || !this.file) return;
    this.didHaveFileOnDisk = this.file.existsSync();
  }

  registerSelectionsMarkerLayer(markerLayer) {
    return this.selectionsMarkerLayerIds.add(markerLayer.id);
  }

  loadSync(options) {
    const operationGeneration = ++this.fileOperationGeneration;
    this.updateDidHaveFileOnDisk();
    let patch;
    let checkpoint = null;
    let changesText = false;
    try {
      try {
        const encoding = this.getEncoding();
        const filePath = this.getPath();
        patch = this.buffer.loadSync(
          filePath,
          encoding,
          (_percent, patch) => {
            if (textChangesOnlyPatch(patch)?.getChangeCount() > 0) {
              changesText = true;
              checkpoint = this.historyProvider.createCheckpoint({
                markers: this.createMarkerSnapshot(),
                isBarrier: true,
              });
              this.emitter.emit("will-reload");
              this.emitWillChangeEvent();
            }
            return this.fileOperationGeneration === operationGeneration && !this.isDestroyed();
          },
          (decodingErrors) => {
            if (changesText) this._textRevision++;
            this.recordLoadedDecoding(filePath, encoding, decodingErrors);
          },
        );
      } finally {
        this.cachedText = null;
      }
      patch = textChangesOnlyPatch(patch);
      this.finishLoading(checkpoint, patch, options);
    } catch (error) {
      if ((!options || !options.mustExist) && error.code === "ENOENT") {
        this.loaded = true;
        this.emitter.emit("will-reload");
        if (options && options.discardChanges) this.clearTextForReload();
        if (this.didHaveFileOnDisk) this.setFileState("removed");
        this.emitter.emit("did-reload");
      } else {
        throw error;
      }
    }

    return this;
  }

  recordLoadedDecoding(filePath, encoding, decodingErrors) {
    this.lossyRead = decodingErrors ? { path: filePath, revision: this.getTextRevision() } : null;
    this.lossyBackingFile = null;
    this.baseEncoding = encoding;
  }

  async load(options) {
    const file = this.file;
    const filePath = file.getPath();
    if (!options?.observed) this.updateDidHaveFileOnDisk();
    this.pendingFileLoads++;
    const loadCount = ++this.loadCount;
    const operationGeneration = ++this.fileOperationGeneration;
    const encoding = options?.encoding ?? this.getEncoding();
    const isCurrent = () =>
      this.loadCount === loadCount &&
      this.fileOperationGeneration === operationGeneration &&
      this.file === file &&
      this.getPath() === filePath &&
      !this.isDestroyed() &&
      (committed ||
        options?.textRevision == null ||
        this.getTextRevision() === options.textRevision);

    let checkpoint = null;
    let patch;
    let guardedPatch;
    let changesText = false;
    let committed = false;
    let encodingChanged = false;
    try {
      const source = file instanceof File ? filePath : () => file.createReadStream();
      patch = await this.buffer.load(
        source,
        {
          encoding,
          force: options && options.discardChanges,
          patch: this.loaded,
          digestOnLoad: !this.loaded,
          readAhead: options?.readAhead,
          signal: options?.signal,
          didLoad: (decodingErrors) => {
            if (file instanceof File) this.didHaveFileOnDisk = true;
            if (changesText) this._textRevision++;
            this.recordLoadedDecoding(filePath, encoding, decodingErrors);
            encodingChanged = options?.encoding != null && encoding !== this.getEncoding();
            if (encodingChanged) this.encoding = encoding;
            committed = true;
          },
        },
        // The text loader calls this once more before applying its patch.
        // Ignoring an obsolete result only after it resolves is too late: it
        // would already have changed the base text and invalidated undo and
        // the diff returned by the next load.
        (_percentDone, patch) => {
          const current = isCurrent() && !options?.signal?.aborted;
          // The final guard receives the patch and returns straight into the
          // text reset; progress-only callbacks do not change the text.
          if (current && patch !== undefined) {
            guardedPatch = textChangesOnlyPatch(patch);
            changesText = patch === null || guardedPatch.getChangeCount() > 0;
          }
          return current;
        },
      );

      // If this is not the most recent load of this file, then we should bow
      // out and let the newer call to `load` handle the tasks below.
      if (!isCurrent() || (options?.encoding != null && !committed)) {
        return;
      }

      patch = guardedPatch ?? textChangesOnlyPatch(patch);

      // A non-forced reload can begin while the buffer is clean, then finish
      // after the user has edited it. The text store returns `null` in that
      // case so it does not overwrite the edit. Every caller, including an
      // encoding change, must compare the unchanged base text with the file
      // instead of treating the cancelled load as a successful reload.
      if (patch == null && this.loaded && !options?.discardChanges) {
        await this.reconcileFileChangeAfterCancelledLoad(
          loadCount,
          operationGeneration,
          file,
          file instanceof File ? (this.baseEncoding ?? encoding) : encoding,
        );
        return this;
      }

      if (options?.encoding != null) {
        this.historyProvider.clearUndoStack();
        this.historyProvider.clearRedoStack();
      }

      try {
        if (patch) {
          if (patch.getChangeCount() > 0) {
            checkpoint = this.historyProvider.createCheckpoint({
              markers: this.createMarkerSnapshot(),
              isBarrier: true,
            });
            this.emitter.emit("will-reload");
            this.emitWillChangeEvent();
          } else if (options && options.discardChanges) {
            this.emitter.emit("will-reload");
          }
        }
        this.finishLoading(checkpoint, patch, options);
      } finally {
        if (encodingChanged && this.file === file && this.getEncoding() === encoding) {
          file.setEncoding?.(encoding);
          this.emitter.emit("did-change-encoding", encoding);
        }
      }
    } catch (error) {
      if (options?.encoding != null && !committed && (!isCurrent() || options.signal?.aborted)) {
        return;
      }
      if (
        !options?.mustExist &&
        (error.code === "ENOENT" || (this.loaded && options?.observed && error.code === "ENOTDIR"))
      ) {
        if (!isCurrent()) return this;
        // An automatic read can race with deletion. It leaves the text intact,
        // so only initial loads and explicit reloads publish reload events.
        const notifyReload = !this.loaded || Boolean(options?.discardChanges);
        this.loaded = true;
        if (notifyReload) this.emitter.emit("will-reload");
        if (options && options.discardChanges) this.clearTextForReload();
        if (this.didHaveFileOnDisk) this.setFileState("removed");
        if (notifyReload) this.emitter.emit("did-reload");
      } else {
        throw error;
      }
    } finally {
      this.pendingFileLoads--;
      if (this.pendingFileLoads === 0) {
        for (const resolve of this.fileLoadWaiters.splice(0)) resolve();
      }
      if (this.pendingFileReconcile) queueMicrotask(() => void this.reconcileWatchedFile?.());
    }

    return this;
  }

  clearTextForReload() {
    if (this.isEmpty()) return;
    this.transact(() => {
      this.emitWillChangeEvent();
      this.applyChange(this.buffer.prepareEdit(this.getRange(), ""), {
        recordHistory: true,
        origin: "reload",
      });
    });
  }

  finishLoading(checkpoint, patch, options) {
    if (this.isDestroyed()) {
      if (options && options.discardChanges) {
        this.emitter.emit("did-reload");
      }
      return;
    }

    if (this.loaded && checkpoint == null && patch != null) {
      // The file was read successfully, but its contents were already equal
      // to the buffer's base text, so there is no patch or reload event.
      this.digestWhenLastPersisted = this.buffer.baseTextDigest();
      this.updateFileStateFromBuffer({ resolveStickyState: true });
      if (options && options.discardChanges) {
        this.emitter.emit("did-reload");
      }
      return;
    }

    this.digestWhenLastPersisted = this.buffer.baseTextDigest();
    this.cachedText = null;
    let failure;
    const attempt = (callback) => {
      try {
        callback();
      } catch (error) {
        failure ??= error;
      }
    };
    try {
      if (this.loaded && patch && patch.getChangeCount() > 0) {
        const changes = patch.getChanges();

        if (options && options.clearHistory) {
          this.historyProvider.clearUndoStack();
        } else {
          this.historyProvider.pushPatch(patch);
        }

        if (changes) {
          this.changesSinceLastDidChangeTextEvent.push(...changes);
          this.changesSinceLastStoppedChangingEvent.push(...changes);
          this.changeOriginsSinceLastDidChangeTextEvent.add("reload");
        }

        for (const change of changes) {
          if (this.markerLayers != null) {
            for (const id in this.markerLayers) {
              const markerLayer = this.markerLayers[id];
              markerLayer.splice(
                change.newStart,
                traversal(change.oldEnd, change.oldStart),
                traversal(change.newEnd, change.newStart),
                change.newTextSource ?? change.newText,
              );
            }
          }
          const start = Point.fromObject(change.newStart);
          const startIndex = indexForPatchPoint(this, start);
          this.recordAppliedChange(
            Object.defineProperties(
              {
                startIndex,
                oldEndIndex: startIndex + (change.oldTextSource?.length ?? change.oldText.length),
                newEndIndex: startIndex + (change.newTextSource?.length ?? change.newText.length),
                oldRange: Range(
                  start,
                  traverse(start, traversal(change.oldEnd, change.oldStart)),
                ).freeze(),
                newRange: Range(start, change.newEnd).freeze(),
                get oldText() {
                  return change.oldText;
                },
                get newText() {
                  return change.newText;
                },
                origin: "reload",
              },
              {
                oldTextSource: { value: change.oldTextSource },
                newTextSource: { value: change.newTextSource },
              },
            ),
          );
        }

        attempt(() => require("./markers/marker-finalizers").run(this));
        const markersSnapshot = this.createMarkerSnapshot();
        this.historyProvider.groupChangesSinceCheckpoint(checkpoint, {
          markers: markersSnapshot,
          deleteCheckpoint: true,
          returnChanges: false,
        });

        attempt(() => this.emitDidChangeEvent(new ChangeEvent(this, changes, "reload")));
        attempt(() => this.updateFileStateFromBuffer({ resolveStickyState: true }));
        attempt(() => this.emitDidChangeTextAndMarkerEvents(markersSnapshot));
      }
    } catch (error) {
      failure ??= error;
    } finally {
      this.loaded = true;
      attempt(() => this.updateFileStateFromBuffer({ resolveStickyState: true }));
      attempt(() => this.emitter.emit("did-reload"));
    }
    if (failure) throw failure;
    return this;
  }

  async reconcileFileChangeAfterCancelledLoad(loadCount, operationGeneration, file, encoding) {
    const source = file instanceof File ? file.getPath() : () => file.createReadStream();
    let comparison;
    try {
      comparison = await this.compareFileWithBaseText(source, encoding);
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
      if (
        this.loadCount === loadCount &&
        this.fileOperationGeneration === operationGeneration &&
        this.file === file &&
        !this.isDestroyed()
      ) {
        this.pendingConfirmedSave?.cancel();
        this.setFileState("removed");
      }
      return;
    }

    // A newer load or a new backing file owns the state now. Do not let this
    // older comparison clear or reintroduce its conflict.
    if (
      this.loadCount !== loadCount ||
      this.fileOperationGeneration !== operationGeneration ||
      this.file !== file ||
      this.isDestroyed()
    ) {
      return;
    }

    this.recordComparedDecoding(file, comparison.lossyRead);
    if (comparison.matches) {
      if (!comparison.lossyRead) this.baseEncoding = encoding;
      this.#reconcileMatchingBase();
    } else {
      // A save prompt can open after this load starts but before its backing
      // file comparison finishes, sharing the same operation generation.
      this.pendingConfirmedSave?.cancel();
      this.setFileState("conflicted");
    }
  }

  /**
   * @public
   * @status essential
   *
   * Destroy this buffer, dispose its file watcher and marker layers, and notify destruction observers.
   *
   * @category Lifecycle
   */

  destroy() {
    if (this.atomicEditContext || this.finalizingTransactionMarkers) this.assertCanEdit();
    if (this.destroyed) return;
    this.destroyed = true;
    this.debouncedEmitDidStopChangingEvent.cancel();
    this.changesSinceLastStoppedChangingEvent.length = 0;
    this.transactionsSinceLastStoppedChangingEvent.length = 0;
    this.syntaxSnapshotToken = null;
    this.pendingConfirmedSave?.cancel();
    this.emitter.emit("did-destroy");
    this.emitter.clear();

    this.fileSubscriptions?.dispose();

    for (const id in this.markerLayers) {
      const markerLayer = this.markerLayers[id];
      markerLayer.destroy();
    }
    this.cachedText = null;
    if (this.outstandingSaveCount === 0) this.resetDestroyedText();
    if (typeof this.historyProvider.clear === "function") this.historyProvider.clear();
    if (typeof this.languageMode.destroy === "function") this.languageMode.destroy();
  }

  /** @private */
  resetDestroyedText() {
    this.buffer.reset("");
    this.cachedText = null;
    this._textRevision++;
    // Editors detach their own layers during destruction. Standalone layers
    // and copies may still cache rows until the last pending save releases
    // the text, including rows read while that save was in progress.
    for (const id in this.displayLayers) this.displayLayers[id].destroy();
  }

  isAlive() {
    return !this.destroyed;
  }

  /**
   * @public
   * @status essential
   *
   * Determine whether this buffer has been destroyed.
   *
   * @returns {Boolean} Whether the buffer has been destroyed.
   * @category Lifecycle
   */

  isDestroyed() {
    return this.destroyed;
  }

  isRetained() {
    return this.refcount > 0;
  }

  retain() {
    this.refcount++;
    return this;
  }

  release() {
    if (this.atomicEditContext || this.finalizingTransactionMarkers) this.assertCanEdit();
    this.refcount--;
    if (this.refcount <= 0) this.destroy();
    return this;
  }

  // Integrate an editor-owned disk write without searching unsaved text again.
  // The caller suspends file observation until this synchronous merge finishes.
  applyFileChanges({ oldText, newText, changes }) {
    if (this.isDestroyed() || oldText === newText) return;
    // The disk edits refer to another revision. Applying offsets from it
    // would silently merge an unrelated change into the recovered draft.
    if (this.#recoveredBaseDigest !== undefined) {
      this.setFileState("conflicted");
      return;
    }
    oldText = oldText instanceof PieceTree ? oldText : new PieceTree(oldText);
    newText = newText instanceof PieceTree ? newText : new PieceTree(newText);
    const previous = new TextStore(oldText);
    const baseDigest = this.buffer.baseTextDigest();
    if (baseDigest !== previous.baseTextDigest()) {
      // A reload may already have consumed the write. Any other baseline is an
      // unrelated external change and cannot safely be merged with these edits.
      if (baseDigest !== new TextStore(newText).baseTextDigest()) {
        this.setFileState("conflicted");
      }
      return;
    }

    const file = this.file;
    const filePath = this.getPath();
    this.emitter.emit("will-reload");
    // Reload observers may edit, retarget or destroy the buffer. Derive the
    // mappings only after their edits, and keep this write on its original file.
    if (
      this.isDestroyed() ||
      this.file !== file ||
      this.getPath() !== filePath ||
      this.buffer.baseTextDigest() !== baseDigest
    ) {
      return;
    }
    const currentText = this.getTextSnapshot();
    if (currentText.equals(newText)) {
      this.buffer.reset(newText);
      this.baseTextDigestCache = null;
      this.digestWhenLastPersisted = this.buffer.baseTextDigest();
      this.updateFileStateFromBuffer({ resolveStickyState: true });
      this.emitter.emit("did-reload");
      return;
    }

    const localChanges = previous
      .diff(currentText)
      .getChanges()
      .map((change) => ({
        start: previous.characterIndexForPosition(change.oldStart),
        end: previous.characterIndexForPosition(change.oldEnd),
        newEnd: this.buffer.characterIndexForPosition(change.newEnd),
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
      const mappedStart = this.positionForCharacterIndex(mapOffset(start, false));
      const mappedEnd = this.positionForCharacterIndex(mapOffset(end, start !== end));
      const mappedRange = new Range(mappedStart, mappedEnd);
      if (overlaps) {
        // A user may already have made this exact replacement. Adopt the new
        // disk baseline without repeating the edit or adding an undo entry.
        if (
          start !== end &&
          contained &&
          this.getTextSnapshotInRange(mappedRange).equals(replacement)
        ) {
          continue;
        }
        conflicted = true;
        continue;
      }
      mappedChanges.push({ range: mappedRange, text: replacement });
    }

    this.transact(() => {
      for (let i = mappedChanges.length - 1; i >= 0; i--) {
        this.emitWillChangeEvent();
        const { range, text } = mappedChanges[i];
        this.applyChange(this.buffer.prepareEdit(range, text), {
          recordHistory: true,
          origin: "reload",
        });
      }
      if (conflicted) {
        // Keep the old baseline so file observation continues to report the
        // unresolved overlap, including after undoing the propagated edits.
        this.setFileState("conflicted");
      } else {
        const mergedText = this.getTextSnapshot();
        this.buffer.reset(newText);
        this.buffer.setText(mergedText);
        this.baseTextDigestCache = null;
        this.digestWhenLastPersisted = this.buffer.baseTextDigest();
        this.updateFileStateFromBuffer({ resolveStickyState: true });
      }
    });
    this.emitter.emit("did-reload");
  }

  async compareFileWithBaseText(source, encoding = this.baseEncoding ?? this.getEncoding()) {
    const file = this.file;
    const path = file.getPath();
    const revision = this.getTextRevision();
    this.pendingFileLoads++;
    try {
      let hasDecodingErrors = false;
      const matches = await this.buffer.baseTextMatchesFile(source, encoding, () => {
        hasDecodingErrors = true;
      });
      return { matches, lossyRead: hasDecodingErrors ? { path, revision, file } : null };
    } finally {
      this.pendingFileLoads--;
      if (this.pendingFileLoads === 0) {
        for (const resolve of this.fileLoadWaiters.splice(0)) resolve();
      }
    }
  }

  recordComparedDecoding(file, lossyRead) {
    // A clean comparison scans to EOF. It can clear an observation about
    // this file, while only a committed reload can clear the buffer's state.
    if (lossyRead || this.lossyBackingFile?.file === file) this.lossyBackingFile = lossyRead;
  }

  async beginFileOperation({ releaseWatch = false } = {}) {
    this.fileWatchOperationDepth++;
    this.fileOperationGeneration++;
    // Let an active write finish before a worker can move or rewrite its file.
    // A failed writer may have left partial bytes protected by recovery.
    if (this.saveWriteDone && !(await this.saveWriteDone)) {
      throw new SaveCancelledError("File operation cancelled because an active save failed");
    }
    while (this.pendingFileLoads > 0) {
      await new Promise((resolve) => this.fileLoadWaiters.push(resolve));
    }
    // The worker may still be resolving this path while observation is arming.
    // Finish that preparation before the caller starts moving the file.
    await this.fileWatchStartPromise;
    if (releaseWatch && !this.fileWatchClosedForMove) {
      // On Windows a native watch on a descendant can block a parent move.
      // Wait until the worker has closed the watch before allowing disk work.
      this.nativeFileWatcher?.dispose();
      this.fileWatchClosedForMove = this.nativeFileWatcher?.closed ?? Promise.resolve();
    }
    if (this.fileWatchClosedForMove) await this.fileWatchClosedForMove;
  }

  async endFileOperation() {
    this.fileWatchOperationDepth = Math.max(0, this.fileWatchOperationDepth - 1);
    if (this.fileWatchOperationDepth === 0) {
      const needsWatch = this.fileWatchClosedForMove && this.usesNativeFileWatch;
      this.fileWatchClosedForMove = null;
      if (needsWatch && this.file && !this.destroyed) {
        this.subscribeToFile();
        // Arming the new watch also reconciles changes made while it was closed.
        await this.fileWatchStartPromise;
        return;
      }
      await this.fileWatchStartPromise;
      await this.reconcileWatchedFile?.();
    }
  }

  subscribeToFile() {
    const file = this.file;
    const hasCustomWatch = file.onDidChange || file.onDidDelete || file.onDidRename;
    this.nativeFileWatcher = null;
    this.usesNativeFileWatch = !hasCustomWatch && typeof file.getPath === "function";
    let disposed = false;
    this.reconcileWatchedFile = null;
    if (this.fileSubscriptions) {
      // If we were to unsubscribe and immediately resubscribe, we might
      // trigger destruction and recreation of a native file watcher — which is
      // costly and unnecessary. We can avoid that cost by overlapping the
      // switch and only disposing of the old `CompositeDisposable` after the
      // new one has attached its subscriptions.
      this.oldFileSubscriptions = this.fileSubscriptions;
    }
    this.fileSubscriptions = new CompositeDisposable();
    // Reset each time we resubscribe; the default-data-source branch below
    // replaces this with the new watcher's arm promise.
    this.fileWatchStartPromise = Promise.resolve();

    const reconcileChange = async (checkForRemoval = false) => {
      if (disposed || this.destroyed || this.file !== file) return;
      if (
        this.fileWatchOperationDepth ||
        this.explicitReloadDepth > 0 ||
        this.outstandingSaveCount > 0 ||
        !this.loaded
      ) {
        this.pendingFileReconcile = true;
        return;
      }
      this.pendingFileReconcile = false;
      // Native reads report ENOENT themselves. Checking first blocks the
      // renderer and cannot guarantee the path still exists at open time.
      if (!(file instanceof File) && !file.existsSync()) {
        if (checkForRemoval && this.didHaveFileOnDisk) onDidDelete();
        return;
      }
      const operationGeneration = ++this.fileOperationGeneration;

      if (this.fileState !== "unmodified") {
        // Read the file the same way `load` does. A custom data source (see
        // `setFile`) may transform its contents on the way in and out, so its
        // raw bytes on disk are not what the base text was loaded from —
        // comparing against the path would report a conflict for every save.
        const source = file instanceof File ? file.getPath() : () => file.createReadStream();
        let comparison;
        try {
          comparison = await this.compareFileWithBaseText(source);
        } catch (error) {
          if (error.code === "ENOENT" || error.code === "ENOTDIR") {
            if (operationGeneration === this.fileOperationGeneration && this.didHaveFileOnDisk)
              onDidDelete();
            return;
          }
          throw error;
        }
        if (
          this.fileOperationGeneration !== operationGeneration ||
          this.file !== file ||
          this.isDestroyed()
        ) {
          return;
        }

        if (file instanceof File) this.didHaveFileOnDisk = true;
        this.recordComparedDecoding(file, comparison.lossyRead);
        if (!comparison.matches) {
          // A confirmation can open while this read is pending and capture the
          // generation above. Invalidate it when the changed backing contents
          // are observed, before publishing conflict to save-capable observers.
          this.pendingConfirmedSave?.cancel();
          if (
            this.#recoveredBaseDigest !== undefined ||
            this.buffer.isModified() ||
            this.fileState === "conflicted"
          ) {
            // Keep the current buffer contents so the user's changes are not
            // lost. Conflict remains sticky across undo until disk and base
            // are explicitly reconciled.
            this.setFileState("conflicted");
          } else {
            // A clean buffer whose removed file reappeared with different
            // contents can safely follow the disk again.
            return this.load({ internal: true, observed: file instanceof File });
          }
        } else {
          this.#reconcileMatchingBase();
        }
      } else {
        // This buffer was previously in sync with what was on disk, so we
        // can update its contents to match the new contents on disk. By
        // definition, this means there is no conflict if the load succeeds.
        return this.load({ internal: true, observed: file instanceof File });
      }
    };
    const reportWatchError = (error) => {
      if (error.code === "ABORT_ERR" || this.destroyed) return;
      let handled = false;
      this.emitter.emit("will-throw-watch-error", {
        error,
        handle: () => {
          handled = true;
        },
      });
      if (!handled) console.error(error);
    };
    const requestReconcile = debounce(() => {
      void reconcileChange().catch(reportWatchError);
    }, this.fileChangeDelay);
    const onDidChange = () => {
      if (!disposed && !this.destroyed && this.file === file) requestReconcile();
    };
    this.fileSubscriptions.add(
      new Disposable(() => {
        disposed = true;
        requestReconcile.cancel();
      }),
    );

    const onDidDelete = () => {
      if (disposed || this.destroyed || this.file !== file) return;
      this.didHaveFileOnDisk = true;
      if (
        this.fileWatchOperationDepth ||
        this.explicitReloadDepth > 0 ||
        (this.pendingFileLoads > 0 && !this.loaded) ||
        this.outstandingSaveCount > 0
      ) {
        this.pendingFileReconcile = true;
        return;
      }
      this.fileOperationGeneration++;
      // Keep `this.file` so a regular Save recreates the same path. The
      // workspace owns the optional clean-tab auto-close policy.
      return this.setFileState("removed");
    };

    const onDidRename = () => {
      if (disposed || this.destroyed || this.file !== file) return;
      this.updatePathIndex();
      if (this.relocatingFile === file) return;
      if (
        this.fileRelocationNotice?.file === file &&
        this.fileRelocationNotice.path === file.getPath()
      )
        return;
      this.fileRelocationNotice = null;
      this.emitter.emit("did-change-path", this.getPath());
    };

    // Both filesystem and custom sources can defer notifications during load,
    // save or an explicit move. A single reconciliation path drains those
    // notifications when the operation finishes, including a deferred delete.
    const reconcileWatchedFile = () => reconcileChange(true).catch(reportWatchError);
    this.reconcileWatchedFile = reconcileWatchedFile;

    if (hasCustomWatch) {
      // A custom data source (see `setFile`) supplies its own change
      // notifications; wire them straight through to the on-disk handlers.
      if (this.file.onDidChange) this.fileSubscriptions.add(this.file.onDidChange(onDidChange));
      if (this.file.onDidDelete) this.fileSubscriptions.add(this.file.onDidDelete(onDidDelete));
      if (this.file.onDidRename) this.fileSubscriptions.add(this.file.onDidRename(onDidRename));
      if (this.file.onWillThrowWatchError) {
        this.fileSubscriptions.add(
          this.file.onWillThrowWatchError((error) => {
            this.emitter.emit("will-throw-watch-error", error);
          }),
        );
      }
    } else if (this.usesNativeFileWatch && !this.fileWatchClosedForMove) {
      const watcher = this.fileWatchClient
        ? this.fileWatchClient.watchFile(file.getPath())
        : watchFile(file.getPath());
      this.nativeFileWatcher = watcher;
      // Catch up changes that raced with watcher startup before exposing the
      // watcher as ready. Otherwise callers can write immediately after
      // awaiting this promise while the startup reload still owns an older
      // snapshot of the file.
      this.fileWatchStartPromise = watcher.ready.then(() => reconcileWatchedFile());
      this.fileWatchStartPromise.catch(() => {});
      this.fileSubscriptions.add(
        new Disposable(() => {
          disposed = true;
          watcher.dispose();
        }),
        watcher.onDidChange((events) => {
          if (events.some((event) => event.action === "deleted")) void reconcileWatchedFile();
          else onDidChange();
        }),
        watcher.onDidInvalidate(() => void reconcileWatchedFile()),
        watcher.onDidError(reportWatchError),
      );
    }

    if (this.oldFileSubscriptions) {
      this.oldFileSubscriptions.dispose();
      this.oldFileSubscriptions = null;
    }
  }

  /**
   * @public
   * @status experimental
   *
   * Wait until this buffer's file watcher is ready to report external changes.
   *
   * @returns {Promise} that resolves once this buffer's file watcher has been armed and is delivering external-change events. Watching is served asynchronously by the file-watcher worker; this lets callers wait for it before relying on external-change detection. Resolves immediately when the buffer has no path or a custom data source that watches synchronously.
   * @category Buffer Operations
   */
  getFileWatchStartPromise() {
    return this.fileWatchStartPromise || Promise.resolve();
  }

  createMarkerSnapshot(selectionsMarkerLayer) {
    const snapshot = {};
    for (const markerLayerId in this.markerLayers) {
      const markerLayer = this.markerLayers[markerLayerId];
      if (!markerLayer.maintainHistory) continue;
      if (
        selectionsMarkerLayer &&
        markerLayer.getRole() === "selections" &&
        markerLayerId !== selectionsMarkerLayer.id
      )
        continue;
      snapshot[markerLayerId] = markerLayer.createSnapshot();
    }
    return snapshot;
  }

  restoreFromMarkerSnapshot(snapshot, selectionsMarkerLayer, origin = "edit") {
    if (snapshot == null) return;
    // Fold markers are restored straight onto their layer below, so each
    // display layer has to be told afterwards which rows moved — see
    // `DisplayLayer::foldsDidRestore`.
    const foldRangesByDisplayLayerId = new Map();
    for (const id in this.displayLayers) {
      const displayLayer = this.displayLayers[id];
      if (snapshot[displayLayer.foldsMarkerLayer.id]) {
        foldRangesByDisplayLayerId.set(id, displayLayer.foldRangesSnapshot());
      }
    }

    let selectionsSnapshotId;
    if (selectionsMarkerLayer != null) {
      // Do selective selections marker restoration only when snapshot includes single selections snapshot.
      const selectionsSnapshotIds = Object.keys(snapshot).filter((id) =>
        this.selectionsMarkerLayerIds.has(id),
      );
      if (selectionsSnapshotIds.length === 1) {
        selectionsSnapshotId = selectionsSnapshotIds[0];
      }
    }

    for (const markerLayerId in snapshot) {
      const layerSnapshot = snapshot[markerLayerId];
      // Old prepared-edit history may contain annotations despite their layer
      // opting out. Provider-owned markers must never be restored from history.
      const targetLayer =
        this.markerLayers[
          markerLayerId === selectionsSnapshotId ? selectionsMarkerLayer.id : markerLayerId
        ];
      if (!targetLayer?.maintainHistory) continue;
      if (markerLayerId === selectionsSnapshotId) {
        this.markerLayers[selectionsMarkerLayer.id].restoreFromSnapshot(
          layerSnapshot,
          markerLayerId !== selectionsMarkerLayer.id,
          origin,
        );
      } else if (this.markerLayers[markerLayerId]) {
        this.markerLayers[markerLayerId].restoreFromSnapshot(layerSnapshot, false, origin);
      }
    }

    for (const [id, previousRanges] of foldRangesByDisplayLayerId) {
      const displayLayer = this.displayLayers[id];
      if (displayLayer) displayLayer.foldsDidRestore(previousRanges, origin);
    }
  }

  emitMarkerChangeEvents(snapshot, origin = "edit") {
    this.emitPendingMarkerLayerUpdateEvents();

    for (const markerLayerId in this.markerLayers) {
      const markerLayer = this.markerLayers[markerLayerId];
      markerLayer.emitChangeEvents(snapshot && snapshot[markerLayerId], origin);
    }
  }

  emitPendingMarkerLayerUpdateEvents() {
    if (this.transactCallDepth !== 0 || this.markerUpdateBatchDepth !== 0) return;

    while (this.markerLayersWithPendingUpdateEvents.size > 0) {
      const updatedMarkerLayers = Array.from(this.markerLayersWithPendingUpdateEvents);
      this.markerLayersWithPendingUpdateEvents.clear();
      for (const markerLayer of updatedMarkerLayers) {
        markerLayer.emitUpdateEvent();
        if (markerLayer === this.defaultMarkerLayer) {
          this.emitter.emit("did-update-markers");
        }
      }
    }
  }

  emitWillChangeEvent() {
    if (!this._emittedWillChangeEvent) {
      this._emittedWillChangeEvent = true;
      this.emittingWillChange = true;
      try {
        this.emitter.emit("will-change");
      } catch (error) {
        this._emittedWillChangeEvent = false;
        throw error;
      } finally {
        this.emittingWillChange = false;
      }
    }
  }

  assertCanEdit(atomicToken) {
    if (this.finalizingTransactionMarkers)
      throw Object.assign(new Error("Document edits are not allowed during marker finalization"), {
        code: "ERR_MARKER_FINALIZER_REENTRANCY",
      });
    if (this.atomicEditContext && atomicToken !== this.atomicEditContext.token) {
      throw Object.assign(
        new Error("Document edits are locked during atomic multi-buffer publication"),
        { code: "ERR_ATOMIC_EDIT_REENTRANCY" },
      );
    }
    if (this.emittingWillChange) {
      throw new Error("Document edits are not allowed from onWillChange observers");
    }
    if (this.applyingEdit) {
      throw new Error("Document edits are not allowed during synchronous edit notifications");
    }
  }

  emitDidChangeTextAndMarkerEvents(snapshot, diff) {
    let origin = changeOrigin(this.changeOriginsSinceLastDidChangeTextEvent),
      failure;
    try {
      origin = this.emitDidChangeTextEvent(diff);
    } catch (error) {
      failure = error;
    }
    try {
      this.emitMarkerChangeEvents(snapshot, origin);
    } catch (error) {
      failure ??= error;
    }
    if (failure) throw failure;
    return origin;
  }

  emitDidChangeTextEvent(diff) {
    this.cachedHasAstral = null;
    const origin = changeOrigin(this.changeOriginsSinceLastDidChangeTextEvent);
    if (this.transactCallDepth !== 0) return origin;
    let failure,
      changed = false;
    const attempt = (callback) => {
      try {
        callback();
      } catch (error) {
        failure ??= error;
      }
    };
    try {
      this._emittedWillChangeEvent = false;
      if (this.changesSinceLastDidChangeTextEvent.length > 0) {
        changed = true;
        this.changeOriginsSinceLastDidChangeTextEvent.clear();
        const appliedChanges = this.appliedChanges;
        const beforeRevision = this.appliedChangesBeforeRevision;
        this.appliedChanges = null;
        this.appliedChangesBeforeRevision = null;
        // A history provider can edit again before publication. Require
        // both the original revision and a journal containing just this diff.
        const pending = this.changesSinceLastDidChangeTextEvent;
        const compactedChanges =
          diff?.revision === this._textRevision && pending.length === diff.changes.length
            ? diff.changes
            : compactPatchChanges(pending);
        pending.length = 0;
        this.transactionsSinceLastStoppedChangingEvent.push({ origin, changes: compactedChanges });
        // Applied-change observers can edit again before receiving this transaction's
        // consolidated event. Capture its text while it still matches these coordinates.
        let changeEvent;
        if (compactedChanges.length)
          attempt(() => (changeEvent = new ChangeEvent(this, compactedChanges, origin)));
        if (appliedChanges?.length)
          attempt(() => this.emitAppliedChanges(appliedChanges, origin, beforeRevision));
        if (changeEvent && !this.destroyed) {
          idleDisposals.didEdit();
          attempt(() => this.languageMode.bufferDidFinishTransaction(changeEvent));
          attempt(() => this.emitter.emit("did-change-text", changeEvent));
        }
      }
    } catch (error) {
      failure ??= error;
    } finally {
      if (changed && !this.destroyed) attempt(() => this.debouncedEmitDidStopChangingEvent());
      for (const displayLayer of Object.values(this.displayLayers))
        attempt(() => displayLayer.emitDeferredChangeEvents());
      attempt(() => this.updateFileStateFromBuffer());
    }
    if (failure) throw failure;
    return origin;
  }

  // Identifies if the buffer belongs to multiple editors.
  //
  // For example, if the `EditorView` was split.
  //
  // Returns a `Boolean`.
  hasMultipleEditors() {
    return this.refcount > 1;
  }

  emitDidStopChangingEvent() {
    if (this.destroyed) return;
    const changes = this.changesSinceLastStoppedChangingEvent;
    const transactions = this.transactionsSinceLastStoppedChangingEvent;
    this.changesSinceLastStoppedChangingEvent = [];
    this.transactionsSinceLastStoppedChangingEvent = [];
    if (!this.emitter.listenerCountForEventName("did-stop-changing")) return;

    const firstOrigin = transactions[0]?.origin ?? "edit";
    const origin = transactions.some((transaction) => transaction.origin !== firstOrigin)
      ? "mixed"
      : firstOrigin;
    const event = Object.defineProperties(
      {},
      {
        changes: lazyEventValue(() =>
          Object.freeze(normalizePatchChanges(compactPatchChanges(changes))),
        ),
        origin: { value: origin, enumerable: true, configurable: true, writable: true },
        transactions: lazyEventValue(() => Object.freeze(transactions.map(immutableTransaction))),
      },
    );
    this.emitter.emit("did-stop-changing", event);
  }

  logLines(start = 0, end = this.getLastRow()) {
    for (let row = start; row <= end; row++) {
      const line = this.lineForRow(row);
      console.log(row, line, line.length);
    }
  }

  /**
   * @category Private History Delegate Methods
   */

  invertChange(change) {
    return Object.freeze({
      oldRange: change.newRange,
      newRange: change.oldRange,
      oldText: change.newText,
      newText: change.oldText,
    });
  }

  serializeChange(change) {
    return {
      oldRange: change.oldRange.serialize(),
      newRange: change.newRange.serialize(),
      oldText: change.oldText,
      newText: change.newText,
    };
  }

  deserializeChange(change) {
    return {
      oldRange: Range.deserialize(change.oldRange),
      newRange: Range.deserialize(change.newRange),
      oldText: change.oldText,
      newText: change.newText,
    };
  }

  serializeSnapshot(snapshot, options) {
    if (!options.markerLayers) return;

    return MarkerLayer.serializeSnapshot(snapshot);
  }

  deserializeSnapshot(snapshot) {
    return MarkerLayer.deserializeSnapshot(snapshot);
  }

  /**
   * @category Private MarkerLayer Delegate Methods
   */

  markerLayerDestroyed(markerLayer) {
    return delete this.markerLayers[markerLayer.id];
  }

  markerCreated(layer, marker) {
    if (layer === this.defaultMarkerLayer) {
      return this.emitter.emit("did-create-marker", marker);
    }
  }

  markersUpdated(layer) {
    if (this.transactCallDepth === 0 && this.markerUpdateBatchDepth === 0) {
      layer.emitUpdateEvent();
      if (layer === this.defaultMarkerLayer) {
        return this.emitter.emit("did-update-markers");
      }
    } else {
      return this.markerLayersWithPendingUpdateEvents.add(layer);
    }
  }

  getNextMarkerId() {
    return this.nextMarkerId++;
  }
}

const defaultClipPosition = TextBuffer.prototype.clipPosition;

Object.assign(TextBuffer, {
  version: 6,
  Point: Point,
  Range: Range,
  newlineRegex,
  spliceArray: spliceArray,
});

Object.assign(TextBuffer.prototype, {
  stoppedChangingDelay: 300,
  fileChangeDelay: 200,
  backwardsScanChunkSize: 8000,
  defaultMaxUndoEntries: 10000,
});

class TransactionAbortedError extends Error {}

class ChangeEvent {
  constructor(buffer, changes, origin = "edit") {
    this.origin = origin;
    Object.defineProperty(
      this,
      "changes",
      lazyEventValue(() => Object.freeze(normalizePatchChanges(changes))),
    );

    const start = changes[0].oldStart;
    const { oldEnd, newEnd } = changes[changes.length - 1];
    this.oldRange = new Range(start, oldEnd).freeze();
    this.newRange = new Range(start, newEnd).freeze();
    Object.defineProperty(this, "startIndex", {
      value: indexForPatchPoint(buffer, this.newRange.start),
    });

    const single =
      changes.length === 1 && changes[0].oldTextSource && changes[0].newTextSource
        ? changes[0]
        : null;
    const current = single ? null : buffer.getTextSnapshot();
    const newTextSource =
      single?.newTextSource ??
      current.subtext(this.startIndex, indexForPatchPoint(buffer, this.newRange.end));
    // Resolve offsets relative to the immutable event slice only on demand.
    // Avoid retaining the whole document for a delayed oldText read.
    const restoreOldText = () => {
      const inverse = changes.map((change) => {
        const offset = newTextSource.offsetAt(traversal(change.newStart, start));
        return {
          start: offset,
          end: offset + (change.newTextSource?.length ?? change.newText.length),
          text: change.oldTextSource ?? change.oldText,
        };
      });
      return newTextSource.replaceAll(inverse);
    };
    let oldTextSource = single?.oldTextSource,
      oldText,
      newText;
    Object.defineProperties(this, {
      newTextSource: { value: newTextSource },
      oldTextSource: { get: () => (oldTextSource ??= restoreOldText()) },
      newText: { get: () => (newText ??= newTextSource.toString()) },
      oldText: { get: () => (oldText ??= this.oldTextSource.toString()) },
    });
  }

  isEqual(other) {
    return (
      this.origin === other.origin &&
      this.changes.length === other.changes.length &&
      this.changes.every((change, i) => change.isEqual(other.changes[i])) &&
      this.oldRange.isEqual(other.oldRange) &&
      this.newRange.isEqual(other.newRange)
    );
  }
}

let _winattrPromise = null;
const getWinattr = function () {
  if (_winattrPromise === null) _winattrPromise = import("winattr");
  return _winattrPromise;
};

module.exports = TextBuffer;
