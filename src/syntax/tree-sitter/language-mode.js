const { Node } = require("web-tree-sitter");
const runtime = require("./runtime");
const { boundedQueryRange, QueryBudgetExceeded } = require("./query/query-budget");
const TreeSitterParser = require("./parser");
const HighlightCache = require("./highlighting/highlight-cache");
const {
  HighlightIterator,
  NullLanguageModeHighlightIterator,
  PendingHighlightIterator,
  removeLastOccurrenceOf,
} = require("./highlighting/highlight-iterator");
const TreeSitterPresentation = require("./highlighting/presentation");
const TreeSitterDocument = require("./document");
const SyntaxSnapshot = require("./syntax-snapshot");
const parserScheduler = require("./scheduler");
const waitWithSignal = require("../../base/wait-with-signal");
const Point = require("../../text/point");
const Range = require("../../text/range");
const { CompositeDisposable, Emitter } = require("@lumine-code/event-kit");
const ScopeDescriptor = require("../scope-descriptor");
const ScopeResolver = require("../scope-resolver");
const FoldResolver = require("./fold-resolver");
const IndentResolver = require("./indent-resolver");
const { comparePoints, rangeForNode, nodeBreadth, matchesAnyNode } = require("./node-helpers");
const TreeSitterRangeList = require("./range-list");
const Token = require("../token");
const { matcherForSelector } = require("../scope-selector");
const { commentStringsFromDelimiters, getDelimitersForScope } = require("../comment-utils.js");
const {
  setTimeout: scheduleBackgroundTask,
  clearTimeout: cancelBackgroundTask,
} = require("node:timers");
const LanguageLayer = require("./language-layer");
const { MAX_RANGE } = LanguageLayer;
const { foldsAtLevel, buildFoldRangeIndex, foldContainingPoint } = require("./fold-ranges");

const FEATURE_ASYNC_INDENT = true;
const FEATURE_ASYNC_PARSE = true;

// Initial loading shares a task budget and resumes in bounded WASM slices.
// Large-buffer edits share this allowance from their first update. Fast work
// publishes synchronously; unfinished work retains its parser for resumption.
const PARSE_JOB_LIMIT_MICROS = 5000;
const EDIT_PARSE_LIMIT_MICROS = 2000;
const LARGE_BUFFER_ASYNC_THRESHOLD = 512 * 1024;
// Parsing is only one subscriber on the input path. Even a completed 5 ms
// update is too costly to repeat at every key event alongside the package fleet.
const SLOW_SYNCHRONOUS_UPDATE_MS = 4;
const SLOW_PARSE_COALESCE_MS = 50;
// After a parse lands, fold data is prefilled eagerly so the gutter's
// chevrons don't each pay a query. Beyond this many rows the prefill would
// dwarf the parse itself — a whole-buffer prefill of a 15k-line file costs
// hundreds of milliseconds — so larger invalidations warm only this many rows
// and leave the rest to the on-demand path, which windows its own queries.
const FOLD_PREFILL_MAX_ROWS = 400;
const FOLD_RENDER_WINDOW_ROWS = 64;
const FOLD_RENDER_MAX_WINDOWS = 64;

// `Node#descendantsOfType` materializes its entire result synchronously.
// Injection points often target common leaf nodes — strings and comments — so
// one whole-file call can monopolize the renderer for hundreds of milliseconds.
// Row and code-unit windows keep each traversal bounded while preserving
// document order; nodes spanning a window boundary are deduplicated below.
const INJECTION_CANDIDATE_CHUNK_ROWS = 1000;
const INJECTION_CANDIDATE_CHUNK_CODE_UNITS = 4096;
const INJECTION_RECONCILE_CHUNK_SIZE = 1000;
// Full-buffer queries can return hundreds of thousands of captures. Keep both
// query execution and predicate resolution in small tasks so background symbol
// refreshes let typing and painting continue between batches.
const QUERY_CAPTURE_CHUNK_ROWS = 200;
const QUERY_CAPTURE_CHUNK_CODE_UNITS = 8192;
// Newly-created injection layers often become ready together because they
// share a grammar's cached language and queries. Without a shared budget,
// their first parses all begin in the same microtask checkpoint and each may
// consume its own synchronous parse allowance before yielding.
const INITIAL_INJECTION_UPDATE_BUDGET_MILLIS = 8;
const MAX_IDLE_PARSERS_PER_LANGUAGE = 2;
const QUERY_CONFIG_KEYS = new WeakMap();
// Some syntax operations read configuration outside query predicates. Their
// scopes can include captures as well as root and injected language scopes.
const SYNTAX_CONFIG_KEYS = [
  "editor.commentDelimiters",
  "editor.commentStart",
  "editor.commentEnd",
  "editor.nonWordCharacters",
];
function configKeysForQuery(query) {
  let keys = QUERY_CONFIG_KEYS.get(query);
  if (keys) return keys;
  keys = new Set();
  for (const properties of [
    query.setProperties,
    query.assertedProperties,
    query.refutedProperties,
  ]) {
    for (const pattern of properties ?? []) {
      const value = pattern?.["test.config"];
      if (typeof value !== "string") continue;
      const key = value.split(" ", 1)[0];
      if (key) keys.add(key);
    }
  }
  QUERY_CONFIG_KEYS.set(query, keys);
  return keys;
}
// The old `TreeSitterLanguageMode` added a `range` property to nodes that
// returns a `Range` instance. We do the same for reasons of backward
// compatibility — but it's also rather convenient.
Object.defineProperty(Node.prototype, "range", {
  get() {
    return rangeForNode(this);
  },
});
const COMMENT_MATCHER = matcherForSelector("comment");

/**
 * The language mode a grammar with a tree-sitter parser installs on a
 * buffer. Packages reach what it computes through {@link TextEditor} rather than
 * holding one directly.
 *
 * @private
 */
class TreeSitterLanguageMode {
  constructor({
    buffer,
    grammar,
    config,
    grammars,
    syncTimeoutMicros,
    editTimeoutMicros,
    injectionCandidateChunkRows,
    injectionCandidateChunkCodeUnits,
    injectionReconcileChunkSize,
    queryCaptureChunkRows,
    queryCaptureChunkCodeUnits,
    initialInjectionUpdateBudgetMs,
    maxIdleParsersPerLanguage,
    parsePriority,
    queryBudget,
    reportFailure,
    initialSyntaxSnapshot,
    initialSyntaxChanges,
    indentationOnly = false,
    indentationRanges = null,
    editedIndentationRows = null,
    scopedPresentation = false,
  }) {
    this.buffer = buffer;
    this.document = new TreeSitterDocument(buffer);
    for (const batch of initialSyntaxChanges ?? []) this.document.apply(batch);
    this.initialSyntaxSnapshot = initialSyntaxSnapshot;
    this.indentationOnly = indentationOnly;
    this.indentationRanges = indentationOnly ? indentationRanges : null;
    this.editedIndentationRows = indentationOnly ? editedIndentationRows : null;
    this.highlightCache = new HighlightCache({ maxEvents: 128000 });
    this.backgroundSnapshots = new WeakSet();
    this.parseDetails = new WeakMap();
    this.synchronousUpdates = false;
    this.syntaxGeneration = 0;
    this.syntaxRequestEpoch = 0;
    this.publicationPending = true;
    this.publicationRanges = new TreeSitterRangeList();
    this.highlightRangeWaiters = scopedPresentation ? new Set() : null;
    this.grammar = grammar;
    this.config = config ?? lumine.config;
    this.callbackConfigurationKeys = new Set();
    this.grammarRegistry = grammars;

    this.syncTimeoutMicros = syncTimeoutMicros ?? PARSE_JOB_LIMIT_MICROS;
    this.editTimeoutMicros = editTimeoutMicros ?? syncTimeoutMicros ?? EDIT_PARSE_LIMIT_MICROS;
    this.useAsyncParsing = FEATURE_ASYNC_PARSE;
    this.useAsyncIndent = FEATURE_ASYNC_INDENT;
    this.injectionCandidateChunkRows =
      injectionCandidateChunkRows ?? INJECTION_CANDIDATE_CHUNK_ROWS;
    this.injectionCandidateChunkCodeUnits =
      injectionCandidateChunkCodeUnits ?? INJECTION_CANDIDATE_CHUNK_CODE_UNITS;
    this.injectionReconcileChunkSize =
      injectionReconcileChunkSize ?? INJECTION_RECONCILE_CHUNK_SIZE;
    this.queryCaptureChunkRows = queryCaptureChunkRows ?? QUERY_CAPTURE_CHUNK_ROWS;
    this.queryCaptureChunkCodeUnits = queryCaptureChunkCodeUnits ?? QUERY_CAPTURE_CHUNK_CODE_UNITS;
    this.initialInjectionUpdateBudgetMs =
      initialInjectionUpdateBudgetMs ?? INITIAL_INJECTION_UPDATE_BUDGET_MILLIS;
    this.maxIdleParsersPerLanguage = maxIdleParsersPerLanguage ?? MAX_IDLE_PARSERS_PER_LANGUAGE;
    this.parsePriority = parsePriority;
    this.queryBudget = queryBudget;
    this.reportFailure = reportFailure;

    this.injectionsMarkerLayer = buffer.addMarkerLayer();

    this.rootScopeDescriptor = new ScopeDescriptor({
      scopes: [grammar.scopeName],
    });
    this.rootScopeId = this.grammar.idForScope(this.grammar.scopeName);

    this.emitter = new Emitter();
    this.isFoldableCache = new Map();
    this.foldRangeIndex = null;
    this.scopeDescriptorCache = null;
    this.pendingDirtyHighlightRanges = new TreeSitterRangeList();
    this.dirtyHighlightPromise = null;

    this.tokenized = false;

    this.subscriptions = new CompositeDisposable();
    this.presentation = new TreeSitterPresentation({
      buffer,
      cache: this.highlightCache,
      capture: () => this.capturePresentationVersion(),
      isCurrent: (stamp) => this.presentationVersionIsCurrent(stamp),
      iterator: () => new HighlightIterator(this, { presentation: true }),
      hasBudget: () =>
        this.shouldParseSynchronously() || parserScheduler.hasBudget(this.syncTimeoutMicros),
      publish: (range) => this.emitter.emit("did-change-highlighting", range),
    });
    this.subscriptions.add(
      buffer.onDidApplyChanges(() => {
        if (this.destroyed) return;
        for (const layer of this.getAllLanguageLayers()) {
          layer?.parseAbort?.abort();
        }
        queueMicrotask(() => {
          if (
            !this.destroyed &&
            this.rootLanguageLayer &&
            !this.rootLanguageLayer.updating &&
            this.rootLanguageLayer.tree?.revision !== buffer.getTextRevision()
          )
            this.requestDocumentUpdate();
        });
      }),
      buffer.onDidChangePath(() => this.invalidateSyntaxConfiguration()),
    );
    this.subscriptions.add(this.onDidTokenize(() => (this.tokenized = true)));

    this.rootLanguage = null;
    this.rootLanguageLayer = null;

    this.grammarForLanguageString = this.grammarForLanguageString.bind(this);

    this.parsersByLanguage = new Map();
    this.grammarsByLanguage = new Map();
    this.pendingInitialInjectionUpdates = [];
    this.initialInjectionUpdateDrainPromise = null;
    this.pendingTransactionRanges = new TreeSitterRangeList();

    this.autoIndentRequests = 0;

    // For our purposes, the “transaction” life cycle exposed by this promise
    // is a lot like the buffer's own concept of transactions, with one
    // exception: if transaction 2 finishes before transaction 1 is done
    // parsing, then the transaction 1 life cycle “adopts” all the changes of
    // transaction 2. That means that the `atTransactionEnd` method won't
    // resolve until the tree is clean and all outstanding updates are
    // performed and injections are populated.
    this.resolveNextTransactionPromise();

    // In contrast to `FoldResolver`s — which exist on each layer — we create a
    // single `IndentResolver` per language mode.
    //
    // We do this because folds aggregate, so we can always either (a) delegate
    // a job to an arbitrary layer's `FoldResolver`, or (b) ask _all_ layers to
    // do something and then assemble the results.
    //
    // Indentation tasks, on the other hand, cannot be divided into work that
    // considers only a single `LanguageLayer` at a time. For instance, a given
    // indentation task might consult one layer's indentation query to know
    // whether to indent a line, but another layer's indentation query to know
    // whether to dedent the line. There are no simplicity gains to be made.
    //
    // `IndentResolver` _could_ therefore fold its methods into
    // `TreeSitterLanguageMode`, but is separate from it for reasons of
    // code organization.
    this.indentResolver = new IndentResolver(this.buffer, this);

    this.ready = this.grammar
      .getLanguage()
      .then((language) => {
        if (this.destroyed) return null;
        this.rootLanguage = language;
        this.registerGrammarForLanguage(language, grammar);
        this.rootLanguageLayer = new LanguageLayer(null, this, grammar, 0);
        this.subscriptions.add(
          ScopeResolver.onDidChangeConfiguration(this.config, (event) =>
            this.configurationChanged(event),
          ),
        );
        return this.getOrCreateParserForLanguage(language);
      })
      .then((parser) => {
        if (this.destroyed || !parser) return null;
        // An edit queued before language loading can start the root update
        // first. Readiness must join it rather than treating reentry as done.
        return this.rootLanguageLayer.currentParsePromise ?? this.rootLanguageLayer.update(null);
      })
      .then((shouldEndTransaction) => {
        if (this.destroyed) return;
        if (shouldEndTransaction && this.resolveNextTransaction) {
          // An edit can arrive while the initial parse is waiting on its first
          // injection layers. The buffer's update is then subsumed into this
          // one, so its own completion callback receives `false`; finish that
          // pending transaction here after the initial update adopts it.
          this.finishTransactionUpdate();
        }
        this.publishCurrentLayers();
        this.emitter.emit("did-tokenize");
        return this.presentation.flush();
      })
      .catch((error) => {
        if (!this.destroyed) {
          if (this.resolveNextTransaction || this.pendingTransactionRanges.ranges.length > 0) {
            this.finishTransactionUpdate(error);
          }
          throw error;
        }
      });
  }

  destroy() {
    if (this.destroyed) return;
    // Queued and running initial parses observe destruction before publishing.
    this.destroyed = true;
    for (const waiter of this.highlightRangeWaiters ?? []) waiter.cancel();
    this.foldRenderingRecovery?.cancel?.();
    this.foldRenderingRecovery = null;
    this.initialSyntaxSnapshot?.close();
    this.initialSyntaxSnapshot = null;
    this.invalidateSyntaxConfiguration();
    this.cancelPendingRootUpdate();
    this.document.close();
    this.presentation.destroy();
    this.highlightCache.clear();

    let layers = this.getAllLanguageLayers();
    for (let layer of layers) {
      layer?.destroy();
    }
    this.cancelPendingInitialInjectionUpdates();
    this.pendingTransactionRanges.clear();
    this.resolveNextTransactionPromise();
    this.transactionChangeCount = 0;
    this.autoIndentRequests = 0;
    this.injectionsMarkerLayer?.destroy();
    this.rootLanguageLayer = null;
    this.pendingDirtyHighlightRanges.clear();
    this.subscriptions?.dispose();
    this.emitter.dispose();

    // close() cancels active work; the binding keeps its resources alive until
    // completion. The active pool entry is removed by the parse finalizer.
    for (const [language, pool] of this.parsersByLanguage) {
      for (const parser of pool.active) parser.close();
      for (const parser of pool.idle) {
        parser.close();
      }
      pool.idle.length = 0;
      if (pool.active.size === 0) this.parsersByLanguage.delete(language);
    }
  }

  getGrammar() {
    return this.grammar;
  }

  getLanguageId() {
    return this.grammar.scopeName;
  }

  getNonWordCharacters(position) {
    const scope = this.scopeDescriptorForPosition(position);
    return this.config.get("editor.nonWordCharacters", { scope });
  }

  getRootParser() {
    return this.getOrCreateParserForLanguage(this.rootLanguage);
  }

  registerGrammarForLanguage(language, grammar) {
    this.grammarsByLanguage.set(language, grammar);
  }

  getParserPoolForLanguage(language) {
    let pool = this.parsersByLanguage.get(language);
    if (!pool) {
      pool = { idle: [], active: new Set() };
      this.parsersByLanguage.set(language, pool);
    }
    return pool;
  }

  createParserForLanguage(language) {
    const grammar = this.grammarsByLanguage.get(language);
    if (!grammar) {
      throw new Error("Cannot create a Tree-sitter parser for an unregistered language");
    }
    return runtime.run(runtime.contextForBuffer(this.buffer, grammar.scopeName), () =>
      grammar.createParser(language),
    );
  }

  getOrCreateParserForLanguage(language) {
    const pool = this.getParserPoolForLanguage(language);
    if (pool.idle.length === 0) {
      pool.idle.push(this.createParserForLanguage(language));
    }
    return pool.idle[pool.idle.length - 1];
  }

  acquireParserForLanguage(language) {
    const pool = this.getParserPoolForLanguage(language);
    const parser = pool.idle.pop() ?? this.createParserForLanguage(language);
    pool.active.add(parser);
    return parser;
  }

  releaseParserForLanguage(language, parser) {
    const pool = this.parsersByLanguage.get(language);
    if (!pool?.active.delete(parser)) return;

    if (this.destroyed || pool.idle.length >= this.maxIdleParsersPerLanguage) {
      parser.close();
    } else {
      pool.idle.push(parser);
    }

    if (pool.idle.length === 0 && pool.active.size === 0) {
      this.parsersByLanguage.delete(language);
    }
  }

  _yieldForInjectionCandidateScan() {
    return new Promise((resolve) => setImmediate(resolve));
  }

  _yieldForInjectionReconcile() {
    return new Promise((resolve) => setImmediate(resolve));
  }

  _yieldForQueryCaptureScan() {
    return new Promise((resolve) => setImmediate(resolve));
  }

  _yieldForInitialInjectionUpdates() {
    return new Promise((resolve) => setImmediate(resolve));
  }

  scheduleAfterHighlightPaint(callback) {
    const workspace = globalThis.lumine?.workspace;
    const domWindow = [
      workspace?.getFocusedWindow()?.getDOMWindow(),
      ...(workspace?.getWindows().map((window) => window.getDOMWindow()) ?? []),
      globalThis.window,
    ].find((window) => window && !window.closed && window.document.visibilityState !== "hidden");
    const cancelFrame = domWindow?.cancelAnimationFrame.bind(domWindow);
    const cancelIdle = domWindow?.cancelIdleCallback?.bind(domWindow);
    let cancelled = false;
    let frame = null;
    let idle = null;
    let timer = null;
    const run = () => {
      if (cancelled) return;
      cancel();
      if (!this.destroyed) callback();
    };
    const afterFrame = () => {
      frame = null;
      if (cancelled || this.destroyed) return;
      if (domWindow?.requestIdleCallback) {
        idle = domWindow.requestIdleCallback(run, { timeout: 1000 });
      } else {
        run();
      }
    };
    // Idle work queued from a frame runs after its rendering opportunity. A
    // microtask here would compile before the new highlighting could paint.
    const cancel = () => {
      cancelled = true;
      if (frame != null) cancelFrame(frame);
      if (idle != null) cancelIdle(idle);
      if (timer != null) cancelBackgroundTask(timer);
      frame = idle = timer = null;
    };
    // The fallback also covers a window being occluded after its frame was
    // queued. Hidden presentations have no paint opportunity to wait for.
    timer = scheduleBackgroundTask(run, domWindow ? 1000 : 0);
    if (domWindow) frame = domWindow.requestAnimationFrame(afterFrame);
    return cancel;
  }

  scheduleInitialInjectionUpdate(callback, layer) {
    if (this.destroyed) return Promise.resolve(false);

    let resolveJob;
    let rejectJob;
    const jobPromise = new Promise((resolve, reject) => {
      resolveJob = resolve;
      rejectJob = reject;
    });
    this.pendingInitialInjectionUpdates.push({
      callback,
      layer,
      resolve: resolveJob,
      reject: rejectJob,
    });
    if (this.highlightPriorityLayers?.has(layer)) this.initialInjectionPrioritiesChanged = true;
    this.ensureInitialInjectionUpdateDrain();
    return jobPromise;
  }

  ensureInitialInjectionUpdateDrain() {
    if (this.destroyed || this.initialInjectionUpdateDrainPromise) return;

    const drainPromise = this.drainInitialInjectionUpdates();
    this.initialInjectionUpdateDrainPromise = drainPromise;
    drainPromise.then(
      () => this.finishInitialInjectionUpdateDrain(drainPromise),
      (error) => {
        const pendingJobs = this.pendingInitialInjectionUpdates.splice(0);
        for (const job of pendingJobs) job.reject(error);
        this.finishInitialInjectionUpdateDrain(drainPromise);
      },
    );
  }

  async drainInitialInjectionUpdates() {
    while (!this.destroyed && this.pendingInitialInjectionUpdates.length > 0) {
      await this._yieldForInitialInjectionUpdates();
      if (this.destroyed) break;

      if (this.initialInjectionPrioritiesChanged) {
        this.initialInjectionPrioritiesChanged = false;
        const visible = [];
        const rest = [];
        for (const job of this.pendingInitialInjectionUpdates) {
          (this.highlightPriorityLayers?.has(job.layer) ? visible : rest).push(job);
        }
        this.pendingInitialInjectionUpdates = visible.concat(rest);
      }
      const startedAt = performance.now();
      do {
        const job = this.pendingInitialInjectionUpdates.shift();
        if (!job) break;

        let result;
        try {
          result = job.callback();
        } catch (error) {
          job.reject(error);
          continue;
        }
        Promise.resolve(result).then(job.resolve, job.reject);
      } while (
        !this.destroyed &&
        this.pendingInitialInjectionUpdates.length > 0 &&
        performance.now() - startedAt < this.initialInjectionUpdateBudgetMs
      );
    }

    if (this.destroyed) this.cancelPendingInitialInjectionUpdates();
  }

  finishInitialInjectionUpdateDrain(drainPromise) {
    if (this.initialInjectionUpdateDrainPromise !== drainPromise) return;
    this.initialInjectionUpdateDrainPromise = null;
    if (!this.destroyed && this.pendingInitialInjectionUpdates.length > 0) {
      this.ensureInitialInjectionUpdateDrain();
    }
  }

  cancelPendingInitialInjectionUpdates() {
    const pendingJobs = this.pendingInitialInjectionUpdates.splice(0);
    for (const job of pendingJobs) job.resolve(false);
  }

  canBatchTextChanges(count) {
    return count >= TreeSitterParser.bulkEditLimit;
  }

  applyPresentationMap(coordinateMap) {
    this.highlightCache.edit({ coordinateMap });
    for (const { start, end, target } of coordinateMap.transfers) {
      const source = new Range(start, end),
        destination = Point.fromObject(target);
      this.emitter.emit(
        "did-change-highlighting",
        new Range(destination, destination.traverse(source.getExtent())),
      );
    }
  }

  // Large independent batches already force a fresh parser tree. Invalidate
  // presentation and injection routing once over their affected extent; the
  // document journal still receives every exact splice for revision tracking.
  bufferDidChangeBatch(change, count, changes, { selectionEdit = false } = {}) {
    if (changes) {
      for (const edit of changes) this.highlightCache.edit(edit);
      change = Object.create(change, { skipPresentation: { value: true } });
    }
    this.bufferDidChange(change);
    if (this.rootLanguageLayer) {
      this.transactionChangeCount += count - 1;
      // Coalesce rapid multicursor input. Other batched operations such as
      // commenting a block and undo still need the warm tree on return.
      if (selectionEdit && count >= TreeSitterParser.bulkEditLimit)
        this.lastBulkEditAt = performance.now();
    }
  }

  bufferDidChange(change) {
    this.highlightCache.edit(change);
    this.presentation.edit(change);
    this.publicationPending = true;
    if (!this.rootLanguageLayer) {
      return;
    }

    const { oldRange, newRange } = change;
    this.foldRangeIndex = null;
    this.scopeDescriptorCache = null;

    const { startIndex } = change;

    // Mark edits in the tree, but don't actually reparse until
    // `bufferDidFinishTransaction`.
    let edit = {
      startIndex,
      oldEndIndex:
        change.oldEndIndex ??
        startIndex +
          (change.oldTextSource?.length ?? change.removed?.length ?? change.oldText.length),
      newEndIndex:
        change.newEndIndex ??
        startIndex +
          (change.newTextSource?.length ?? change.inserted?.length ?? change.newText.length),
      startPosition: oldRange.start,
      oldEndPosition: oldRange.end,
      newEndPosition: newRange.end,
    };

    if (!this.resolveNextTransaction) {
      // This is the first change after the last transaction finished, so we
      // need to create a new promise that will resolve when the next
      // transaction is finished.
      this.transactionChangeCount = 1;
      this.refreshNextTransactionPromise();
      this.lastTransactionParseError = null;
    } else {
      // We have a different definition of "changes" than what we get from
      // `bufferDidFinishTransaction`. Even when multiple calls to `insertText`
      // happen within a transaction, `TextBuffer` will attempt to consolidate
      // them into a single "change" — but what we care about is how many
      // atomic operations have taken place. So we keep track on our own.
      this.transactionChangeCount++;
    }

    this.rootLanguageLayer.handleTextChange(edit);

    const sameExtent =
      edit.oldEndIndex === edit.newEndIndex && edit.oldEndPosition.isEqual(edit.newEndPosition);
    const changedEndRow = Math.max(edit.oldEndPosition.row, edit.newEndPosition.row);
    let foldRowCacheInvalidated = false;
    const markers = this.injectionsMarkerLayer.getMarkers();
    let packedRanges;
    if (markers.length >= 64) {
      const ids = new Uint32Array(markers.length);
      for (let index = 0; index < markers.length; index++) ids[index] = markers[index].id;
      // The synchronous routing loop only edits trees and clears their caches;
      // it cannot mutate owner markers while this position snapshot is in use.
      packedRanges = this.injectionsMarkerLayer.index.getRanges(ids);
    }
    for (let index = 0; index < markers.length; index++) {
      const marker = markers[index];
      // Marker layers have already incorporated this buffer splice. If an
      // injection still ends strictly before the edit starts, neither its
      // contents nor any absolute position in its tree can have changed. A
      // boundary touch is deliberately not skipped: injection markers are
      // non-exclusive by default, so an insertion at either edge may become
      // part of the injection.
      const offset = index * 4;
      const markerRange = packedRanges ? null : marker.getRange();
      const endsBeforeEdit = packedRanges
        ? packedRanges[offset + 2] < edit.startPosition.row ||
          (packedRanges[offset + 2] === edit.startPosition.row &&
            packedRanges[offset + 3] < edit.startPosition.column)
        : markerRange.end.isLessThan(edit.startPosition);
      const startsAfterEdit =
        sameExtent &&
        (packedRanges
          ? edit.newEndPosition.row < packedRanges[offset] ||
            (edit.newEndPosition.row === packedRanges[offset] &&
              edit.newEndPosition.column < packedRanges[offset + 1])
          : edit.newEndPosition.isLessThan(markerRange.start));
      const layer = marker.languageLayer;
      // An equal-extent edit strictly before both the owner and all cached
      // content ranges cannot change this layer's source or coordinates. The
      // content check also protects injections that return ranges outside
      // their owner node. Unknown ranges keep the full path for leading edits.
      if (
        endsBeforeEdit ||
        (startsAfterEdit &&
          layer.currentRangesCache?.length &&
          layer.currentRangesCache.every((range) => edit.newEndPosition.isLessThan(range.start)))
      ) {
        // Fold predicates can inspect the full buffer row outside the layer's
        // ranges, so unchanged syntax does not imply unchanged fold captures.
        layer.foldResolver?.reset();
        // Their boolean row cache needs invalidation as well, even if the fold
        // starts on a different row. Unrelated row contexts retain the cache;
        // unknown content ranges conservatively invalidate it once per edit.
        const ranges = layer.currentRangesCache;
        if (
          !foldRowCacheInvalidated &&
          (!ranges?.length ||
            ranges.some(
              (range) =>
                range.start.row <= changedEndRow && range.end.row >= edit.startPosition.row,
            ))
        ) {
          this.isFoldableCache = new Map();
          foldRowCacheInvalidated = true;
        }
        continue;
      }
      layer.handleTextChange(edit);
    }
  }

  bufferDidFinishTransaction({ changes }) {
    if (!this.rootLanguageLayer) {
      return;
    }
    if (this.deferLargeBufferUpdates) {
      const now = performance.now();
      this.coalesceLargeBufferEdits =
        now - (this.lastLargeBufferEditAt ?? -Infinity) < SLOW_PARSE_COALESCE_MS;
      this.lastLargeBufferEditAt = now;
    }
    this.rebaseFoldCache(changes);
    this.pendingTransactionRanges.addAll(changes.map(({ newRange }) => newRange));

    this.requestDocumentUpdate();
  }

  rebaseFoldCache(changes) {
    if (
      this.isFoldableCache.size === 0 ||
      !changes.some(
        ({ oldRange, newRange }) =>
          oldRange.start.row !== oldRange.end.row || newRange.start.row !== newRange.end.row,
      )
    )
      return;

    // Transaction changes are ordered in original and final coordinates.
    // Move only rows the gutter has actually queried, once per transaction;
    // shifting a document-sized sparse array once per cursor is quadratic.
    const rebased = new Map();
    for (const [row, value] of this.isFoldableCache) {
      let low = 0;
      let high = changes.length;
      while (low < high) {
        const middle = (low + high) >>> 1;
        if (changes[middle].oldRange.start.row <= row) low = middle + 1;
        else high = middle;
      }
      if (low === 0) {
        rebased.set(row, value);
      } else {
        const { oldRange, newRange } = changes[low - 1];
        if (row > oldRange.end.row) rebased.set(row + newRange.end.row - oldRange.end.row, value);
      }
    }
    this.isFoldableCache = rebased;
  }

  requestDocumentUpdate() {
    if (this.destroyed || !this.rootLanguageLayer) return;
    this.publicationPending = true;
    if (!this.resolveNextTransaction) this.refreshNextTransactionPromise();
    this.updateRootLayer();
  }

  acquireInputParsePriority(priority) {
    const revision = this.buffer.getTextRevision();
    const epoch = this.getSyntaxRequestEpoch();
    let demand = this.inputParseDemand;
    if (!demand || demand.revision !== revision || demand.epoch !== epoch) {
      demand = { revision, epoch, priority, count: 0 };
      this.inputParseDemand = demand;
      // The interactive operation is blocked on this revision. Wake an
      // existing quiet-period wait without restarting an active parse.
      this.cancelPendingRootUpdate();
    }
    demand.count++;
    return () => {
      if (--demand.count === 0 && this.inputParseDemand === demand) this.inputParseDemand = null;
    };
  }

  inputParsePriority(revision, epoch = this.getSyntaxRequestEpoch()) {
    const demand = this.inputParseDemand;
    if (
      demand &&
      demand.revision === revision &&
      demand.epoch === epoch &&
      epoch === this.getSyntaxRequestEpoch() &&
      revision === this.buffer.getTextRevision()
    )
      return demand.priority;
  }

  parsePriorityForRevision(revision, depth, layer, epoch) {
    const priority = this.inputParsePriority(revision, epoch) ?? this.parsePriority;
    if (priority !== undefined) return priority + depth;
    const focused = lumine.workspace?.getActiveTextEditor()?.getBuffer() === this.buffer;
    return (focused ? 0 : 100) - (this.highlightPriorityLayers?.has(layer) ? 10 : 0) + depth;
  }

  waitForRootUpdate() {
    if (!this.useAsyncParsing) return null;
    const coalesceLarge =
      this.deferLargeBufferUpdates && this.coalesceLargeBufferEdits && this.isLargeBuffer();
    const coalesceBulk = this.lastBulkEditAt != null;
    if (
      (coalesceLarge || coalesceBulk) &&
      this.inputParsePriority(this.inputParseDemand?.revision) == null
    ) {
      const deadline =
        Math.max(
          coalesceLarge ? this.lastLargeBufferEditAt : 0,
          coalesceBulk ? this.lastBulkEditAt : 0,
        ) + SLOW_PARSE_COALESCE_MS;
      const remaining = deadline - performance.now();
      if (remaining > 0) {
        // Keep the owning layer transaction alive, but create no new parse
        // or cancellation scope until edits stop. Recheck after waking: a
        // later edit can move the deadline without allocating another timer.
        if (!this.pendingRootUpdatePromise) {
          this.pendingRootUpdatePromise = new Promise((resolve) => {
            this.resolvePendingRootUpdate = resolve;
            this.pendingRootUpdateTimer = scheduleBackgroundTask(
              () => this.cancelPendingRootUpdate(),
              remaining,
            );
          });
        }
        return this.pendingRootUpdatePromise;
      }
    }
    return null;
  }

  cancelPendingRootUpdate() {
    if (this.pendingRootUpdateTimer != null) cancelBackgroundTask(this.pendingRootUpdateTimer);
    this.pendingRootUpdateTimer = null;
    this.pendingRootUpdatePromise = null;
    this.resolvePendingRootUpdate?.();
    this.resolvePendingRootUpdate = null;
  }

  rootLanguageRangesChanged() {
    const layer = this.rootLanguageLayer;
    if (this.destroyed || this.grammarRegistry?.windowUnloading) return;
    this.invalidateSyntaxConfiguration();
    if (!layer) return;
    if (!layer.tree) {
      layer.rootRangePolicyNeedsUpdate = true;
      return;
    }
    layer.resolveRootRangeSet();
    if (!layer.rootRangeInvalidationPending) return;
    layer.rootRangePolicyNeedsUpdate = true;
    layer.treeIsDirty = true;
    this.scopeDescriptorCache = null;
    if (!this.resolveNextTransaction) this.refreshNextTransactionPromise();
    this.updateRootLayer();
  }

  updateRootLayer() {
    try {
      const measure =
        this.shouldParseSynchronously() && this.rootLanguageLayer.tree && this.isLargeBuffer();
      const started = measure ? performance.now() : 0;
      const result = this.rootLanguageLayer.update(null);
      if (measure) {
        this.recordSynchronousUpdate(performance.now() - started);
      }
      const finish = (shouldEndTransaction) => {
        if (shouldEndTransaction) this.finishTransactionUpdate();
      };
      if (result?.then) result.then(finish, (error) => this.finishTransactionUpdate(error));
      else finish(result);
    } catch (error) {
      this.finishTransactionUpdate(error);
    }
  }

  finishTransactionUpdate(error = null) {
    const revision = this.buffer.getTextRevision();
    if (!error) this.publishCurrentLayers();
    if (revision !== this.buffer.getTextRevision()) return;
    this.lastTransactionEditedRange = this.rootLanguageLayer?.lastTransactionEditedRange;
    this.lastTransactionChangeCount = this.transactionChangeCount;
    this.lastTransactionAutoIndentRequests = this.autoIndentRequests;
    this.lastTransactionParseError = error;

    this.pendingTransactionRanges.clear();
    if (error) {
      if (this.reportFailure) {
        // Finish settling this transaction before its owner can dispose the
        // mode. An obsolete failure must not disable a newer revision.
        queueMicrotask(() => {
          if (!this.destroyed && this.lastTransactionParseError === error)
            this.reportFailure(error);
        });
      } else if (!runtime.failure && !error.failure && error.code !== "ERR_SYNTAX_QUERY_BUDGET") {
        console.error("Tree-sitter update failed", error);
      }
    } else {
      // Warm only current views, not thousands of individual edit ranges.
      // Off-screen folds remain invalidated and resolve when requested.
      for (const range of this.presentation.getRequestedRanges()) {
        let prefillRange = range;
        if (range.end.row - range.start.row > FOLD_PREFILL_MAX_ROWS) {
          prefillRange = new Range(
            range.start,
            new Point(range.start.row + FOLD_PREFILL_MAX_ROWS, 0),
          );
        }
        if (!parserScheduler.hasBudget(this.syncTimeoutMicros)) break;
        this.prefillFoldCache(prefillRange);
      }

      for (const layer of this.getAllInjectionLayers()) {
        // The owning update has now either reparsed this layer or proved that
        // the transaction did not affect its contents.
        layer.treeIsDirty = false;
        layer.editedRange = null;
      }
    }

    const finish = () => {
      if (revision !== this.buffer.getTextRevision()) return;
      this.resolveNextTransactionPromise();
      this.transactionChangeCount = 0;
      this.lastBulkEditAt = null;
      this.autoIndentRequests = 0;
    };
    const presentation = !error && this.presentation.flush();
    if (presentation?.then) presentation.then(finish, finish);
    else finish();
  }

  // Invalidate fold caches for the rows touched by the given range.
  //
  // Invalidating syntax highlighting also invalidates fold caches for the same
  // range, but this method allows us to invalidate parts of the fold cache
  // without affecting syntax highlighting.
  emitFoldUpdate(range, { prefill = true } = {}) {
    this.foldRangeIndex = null;
    const startRow = range.start.row;
    const endRow = range.end.row;
    if (endRow - startRow < this.isFoldableCache.size) {
      for (let row = startRow; row <= endRow; row++) this.isFoldableCache.delete(row);
    } else {
      for (const row of this.isFoldableCache.keys())
        if (row >= startRow && row <= endRow) this.isFoldableCache.delete(row);
    }
    if (!prefill) return;
    // Invalidation must cover the whole range, but eager re-computation must
    // not: prefilling a whole large buffer after its initial parse costs more
    // than the parse did. Rows past the cap resolve on demand the first time
    // the gutter asks about them.
    let prefillRange = range;
    if (endRow - startRow > FOLD_PREFILL_MAX_ROWS) {
      prefillRange = new Range(range.start, new Point(startRow + FOLD_PREFILL_MAX_ROWS, 0));
    }
    if (parserScheduler.hasBudget(this.syncTimeoutMicros)) this.prefillFoldCache(prefillRange);
  }

  emitRangeUpdate(range) {
    this.presentation.invalidate(range);
    if (this.publicationPending) {
      this.publicationRanges.add(this.buffer.clipRange(range));
      return;
    }
    this.scopeDescriptorCache = null;
    this.emitFoldUpdate(range, { prefill: false });
    this.emitter.emit("did-change-highlighting", range);
    this.presentation.flush();
  }

  publishCurrentLayers() {
    if (this.destroyed) return false;
    const revision = this.buffer.getTextRevision();
    if (
      this.getAllLanguageLayers().some(
        (layer) =>
          layer &&
          !layer.destroyed &&
          (layer.tree?.revision !== revision ||
            layer.updating ||
            layer.injectionPopulationDrainPromise ||
            layer.queryReloadPromise),
      )
    )
      return false;
    this.publicationPending = false;
    this.publishedSyntaxEpoch = this.syntaxRequestEpoch;
    this.synchronousUpdates = true;
    this.wakeHighlightRangeWaiters();
    const ranges = [...this.publicationRanges];
    this.publicationRanges.clear();
    this.publishingHighlightRanges = true;
    try {
      for (const range of ranges) {
        this.scopeDescriptorCache = null;
        this.emitFoldUpdate(range, { prefill: false });
        this.emitter.emit("did-change-highlighting", range);
      }
    } finally {
      this.publishingHighlightRanges = false;
    }
    this.presentation.flush();
    return true;
  }

  advanceUnchangedLayers() {
    const revision = this.buffer.getTextRevision();
    const layers = this.getAllInjectionLayers().sort((a, b) => a.depth - b.depth);
    const advance = (index) => {
      for (; index < layers.length; index++) {
        if (this.destroyed || revision !== this.buffer.getTextRevision()) return;
        const layer = layers[index];
        if (layer.destroyed) continue;
        const adoption = layer.highlightAdoption;
        if (
          adoption?.revision === revision &&
          adoption.epoch === this.getSyntaxRequestEpoch() &&
          adoption.pending
        )
          return adoption.pending.then(() => advance(index));
        if (layer.tree?.revision === revision) continue;
        if (layer.currentParsePromise) return layer.currentParsePromise.then(() => advance(index));
        const ranges = layer.currentParserRanges();
        const reused = layer.reuseUnchangedTree(ranges);
        if (reused) {
          const children = layer.adoptUnchangedTree(reused, ranges);
          if (children?.then) return children.then(() => advance(index + 1));
          continue;
        }
        const result = layer.update({ getRanges: () => ranges, rangesUnchanged: true });
        if (result?.then) return result.then(() => advance(index + 1));
      }
    };
    return advance(0);
  }

  configurationChanged(event) {
    if (this.destroyed) return;
    const ranges = new TreeSitterRangeList();
    const unknown = event.changes.some(
      ({ keyPath, scopeSelector }) => keyPath == null && scopeSelector == null,
    );
    let affected = unknown || SYNTAX_CONFIG_KEYS.some((key) => event.affectsConfiguration(key));
    if (unknown) ranges.add(this.buffer.getRange());
    for (const layer of this.getAllLanguageLayers()) {
      if (!layer) continue;
      const options = { scope: [layer.grammar.scopeName], matchScope: true };
      for (const [type, query] of Object.entries(layer.queries)) {
        if (!query) continue;
        const keys = configKeysForQuery(query);
        for (const key of keys) {
          if (!event.affectsConfiguration(key, options)) continue;
          affected = true;
          if (type === "highlightsQuery") ranges.add(layer.getExtent());
          break;
        }
      }
    }
    if (!affected) return;
    this.invalidateSyntaxConfiguration();
    this.scopeDescriptorCache = null;
    this.foldRangeIndex = null;
    this.isFoldableCache.clear();
    for (const range of ranges) this.presentation.invalidate(range);
    if (ranges.ranges.length) this.presentation.flush();
  }

  readCallbackConfiguration(callback) {
    if (this.config.readForSyntax)
      return this.config.readForSyntax(this.callbackConfigurationKeys, callback);
    return callback();
  }

  callbackConfigurationChanged(event) {
    for (const key of this.callbackConfigurationKeys)
      if (event.affectsConfiguration(key)) return true;
    return false;
  }

  scheduleDirtyHighlightUpdate(range) {
    this.pendingDirtyHighlightRanges.add(range);
    if (this.dirtyHighlightPromise) return;

    const updatePromise = this.atTransactionEnd().then(() => {
      const ranges = [...this.pendingDirtyHighlightRanges];
      this.pendingDirtyHighlightRanges.clear();
      if (this.destroyed) return;
      for (const dirtyRange of ranges) {
        this.emitRangeUpdate(dirtyRange);
      }
    });
    this.dirtyHighlightPromise = updatePromise;
    updatePromise.then(
      () => this.finishDirtyHighlightUpdate(updatePromise),
      (error) => {
        console.error("Error scheduling Tree-sitter highlight update", error);
        this.pendingDirtyHighlightRanges.clear();
        this.finishDirtyHighlightUpdate(updatePromise);
      },
    );
  }

  finishDirtyHighlightUpdate(updatePromise) {
    if (this.dirtyHighlightPromise !== updatePromise) return;
    this.dirtyHighlightPromise = null;
    if (!this.destroyed && this.pendingDirtyHighlightRanges.ranges.length > 0) {
      this.scheduleDirtyHighlightUpdate(this.pendingDirtyHighlightRanges.ranges[0]);
    }
  }

  // Resolve the promise that was created when we reacted to the first change
  // in a given transaction. We resolve it with the number of changes in the
  // transaction so that we can react differently to batches of changes than to
  // single changes.
  resolveNextTransactionPromise() {
    if (this.resolveNextTransaction) {
      this.resolveNextTransaction();
      this.resolveNextTransaction = null;
    }

    if (!this.nextTransaction) {
      // No edits have happened yet, so we should put this here as a
      // placeholder until the user edits the buffer for the first time.
      this.nextTransaction = Promise.resolve();
    }
  }

  // Create a promise that will resolve when the next transaction is done and
  // all its side effects are handled. When this promise resolves, all parse
  // trees will be clean and up to date. This promise cannot reject — only
  // resolve.
  refreshNextTransactionPromise() {
    if (this.resolveNextTransaction) {
      return false;
    }
    this.nextTransaction = new Promise((resolve) => {
      this.resolveNextTransaction = (changes) => {
        resolve(changes);
      };
    });
    return true;
  }

  // Resolves the next time that all Tree-sitter trees are clean — or
  // immediately, if they're clean at the time of invocation.
  //
  // Resolves with metadata about the previous transaction that may be useful
  // for the caller to know:
  //
  // * How many atomic changes have been made since the last clean tree.
  // * The range that represents the extent of the changes made since the last
  //   clean tree.
  // * How many times Lumine requested auto-indent actions that this language
  //   mode couldn't fulfill (see `suggestedIndentForLineAtBufferRow`).
  //
  async atTransactionEnd() {
    if (!this.tokenized) {
      // `this.ready` resolves with nothing, and callers destructure what they
      // are given: a mode that has not tokenized yet still owes them a
      // description of a transaction, even an empty one.
      await this.ready;
      return this.transactionMetadata();
    }
    if (this.atTransactionEndPromise) {
      return this.atTransactionEndPromise;
    }
    let prerequisite = this.nextTransaction || Promise.resolve();
    this.atTransactionEndPromise = prerequisite
      .then(() => this.transactionMetadata())
      .finally(() => {
        this.atTransactionEndPromise = null;
      });
    return this.atTransactionEndPromise;
  }

  // Resolves after the current parse transaction and in-flight query/layer
  // work settle. Queued ancillary idle work is not a prerequisite: a consumer
  // requests the query it needs rather than forcing background compiles before
  // the first paint. Awaiting a batch may create another layer or schedule
  // another reload, so rescan until no unseen in-flight work remains.
  async atGrammarSettlement(signal) {
    signal?.throwIfAborted();
    await this.ready;
    signal?.throwIfAborted();
    let transaction = await this.atTransactionEnd();
    const awaitedPromises = new Set();

    while (!this.destroyed && !transaction.parseError) {
      signal?.throwIfAborted();
      const pending = new Set();
      for (const layer of this.getAllLanguageLayers()) {
        for (const promise of [
          layer?.queryReloadPromise,
          layer?.injectionPopulationDrainPromise,
          layer?.currentParsePromise,
          ...(layer?.queryLoadPromises?.values?.() ?? []),
        ]) {
          if (typeof promise?.then === "function" && !awaitedPromises.has(promise)) {
            pending.add(promise);
          }
        }
      }
      if (pending.size === 0) break;

      for (const promise of pending) awaitedPromises.add(promise);
      await Promise.all(pending);
      signal?.throwIfAborted();
      if (this.destroyed) break;
      transaction = await this.atTransactionEnd();
    }

    signal?.throwIfAborted();
    if (!this.destroyed && !transaction.parseError) {
      this.publishCurrentLayers();
      while (!this.destroyed) {
        signal?.throwIfAborted();
        const pending = this.presentation.flush();
        if (!pending) break;
        await pending;
      }
    }
    signal?.throwIfAborted();
    return transaction;
  }

  waitForHighlightRange(range, signal, optional = false) {
    return this.waitForHighlightRanges([range], signal, optional);
  }

  waitForHighlightRanges(ranges, signal, optional = false) {
    signal?.throwIfAborted();
    if (!this.publicationPending && this.publishedSyntaxEpoch === this.syntaxRequestEpoch)
      return this.transactionMetadata();
    if (optional || !this.highlightRangeWaiters || !this.publicationPending)
      return this.atGrammarSettlement(signal);
    if (ranges.every((range) => this.highlightRangeIsReady(range)))
      return this.transactionMetadata();
    return new Promise((resolve, reject) => {
      const finish = () => {
        signal?.removeEventListener("abort", waiter.cancel);
        this.highlightRangeWaiters.delete(waiter);
        this.updateHighlightPriorityLayers();
      };
      const waiter = {
        ranges,
        complete: () => {
          finish();
          resolve(this.transactionMetadata());
        },
        cancel: () => {
          finish();
          reject(signal?.reason ?? new DOMException("Highlighting was cancelled", "AbortError"));
        },
      };
      this.highlightRangeWaiters.add(waiter);
      signal?.addEventListener("abort", waiter.cancel, { once: true });
      this.updateHighlightPriorityLayers();
    });
  }

  highlightRangeIsReady(range) {
    // Owner bounds are enough because descendant parsers intersect their
    // input with their ancestors' included ranges. An arbitrary dynamic
    // input outside its owner breaks that proof, requiring full settlement.
    if (this.hasExternalInjectionContent) return false;
    const revision = this.buffer.getTextRevision();
    const root = this.rootLanguageLayer;
    if (!root?.canHighlightRevision(revision)) return false;
    const checked = new Set([root]);
    for (const marker of this.injectionsMarkerLayer.findMarkers({ intersectsRange: range })) {
      let pendingLayer;
      for (
        let layer = marker.languageLayer;
        layer && !checked.has(layer);
        layer = layer.marker?.parentLanguageLayer
      ) {
        if (layer.canHighlightRevision(revision)) checked.add(layer);
        else pendingLayer = layer;
      }
      if (pendingLayer) {
        this.requestHighlightAdoption(pendingLayer, revision);
        return false;
      }
    }
    return true;
  }

  requestHighlightAdoption(layer, revision) {
    const epoch = this.getSyntaxRequestEpoch();
    const previous = layer.highlightAdoption;
    if (previous?.revision === revision && previous.epoch === epoch) return;
    if (!layer.canAdoptUnchangedTree(revision)) return;

    const adoption = { revision, epoch };
    layer.highlightAdoption = adoption;
    adoption.pending = Promise.resolve()
      .then(() => {
        // The waiter may have been cancelled or redirected before this turn.
        if (
          layer.highlightAdoption !== adoption ||
          this.destroyed ||
          this.hasExternalInjectionContent ||
          epoch !== this.getSyntaxRequestEpoch() ||
          revision !== this.buffer.getTextRevision() ||
          !this.highlightPriorityLayers?.has(layer) ||
          !layer.canAdoptUnchangedTree(revision)
        ) {
          if (layer.highlightAdoption === adoption) layer.highlightAdoption = null;
          return;
        }
        const ranges = layer.currentParserRanges();
        const reused = layer.reuseUnchangedTree(ranges);
        if (reused) return layer.adoptUnchangedTree(reused, ranges);
      })
      .then(() => {
        adoption.pending = null;
        if (!layer.destroyed) this.wakeHighlightRangeWaiters(layer);
      });
    // The document update joins this work, including failures, before it
    // settles the revision. A view can stop waiting independently.
    void adoption.pending.catch(() => {});
  }

  wakeHighlightRangeWaiters(layer, topologyChanged = false) {
    if (!this.highlightRangeWaiters?.size) return;
    const extent = layer?.marker?.getRange();
    let changedPriorities = false;
    for (const waiter of this.highlightRangeWaiters) {
      if (extent && !waiter.ranges.some((range) => range.intersectsWith(extent))) continue;
      if (topologyChanged && !changedPriorities) {
        this.updateHighlightPriorityLayers();
        changedPriorities = true;
      }
      if (
        !this.publicationPending ||
        waiter.ranges.every((range) => this.highlightRangeIsReady(range))
      )
        waiter.complete();
    }
  }

  updateHighlightPriorityLayers() {
    const hadPriorities = this.highlightPriorityLayers?.size > 0;
    if (!this.highlightRangeWaiters?.size) {
      this.highlightPriorityLayers = null;
      this.initialInjectionPrioritiesChanged ||= hadPriorities;
      return;
    }
    const layers = new Set();
    for (const { ranges } of this.highlightRangeWaiters) {
      for (const range of ranges) {
        for (const marker of this.injectionsMarkerLayer.findMarkers({ intersectsRange: range })) {
          for (
            let layer = marker.languageLayer;
            layer?.depth && !layers.has(layer);
            layer = layer.marker?.parentLanguageLayer
          )
            layers.add(layer);
        }
      }
    }
    this.highlightPriorityLayers = layers;
    this.initialInjectionPrioritiesChanged ||= hadPriorities || layers.size > 0;
  }

  transactionMetadata() {
    return {
      changeCount: this.lastTransactionChangeCount ?? 0,
      range: this.lastTransactionEditedRange ?? null,
      autoIndentRequests: this.lastTransactionAutoIndentRequests ?? 0,
      parseError: this.lastTransactionParseError ?? null,
    };
  }

  prefillFoldCache(range) {
    this.rootLanguageLayer?.foldResolver?.prefillFoldCache(range);

    let markers = this.injectionsMarkerLayer.findMarkers({
      intersectsRange: range,
    });

    for (let marker of markers) {
      let { foldResolver } = marker.languageLayer;
      if (!foldResolver) {
        continue;
      }
      foldResolver.prefillFoldCache(range);
    }
  }

  grammarForLanguageString(languageString) {
    let result = this.grammarRegistry.treeSitterGrammarForLanguageString(languageString);
    return result;
  }

  injectionCanAffectIndentation(grammar) {
    if (!this.indentationOnly) return true;
    return this.grammarCanAffectIndentation(grammar);
  }

  grammarCanAffectIndentation(grammar) {
    if (!grammar) return false;
    // An explicitly empty indents query still controls indentation. Keep
    // intermediate languages too: their descendants may provide the query.
    return Boolean(
      grammar.queryPaths?.indentsQuery ||
      grammar.queryCache?.has("indentsQuery") ||
      grammar.queryPaths?.injectionsQuery ||
      grammar.queryCache?.has("injectionsQuery") ||
      Object.keys(grammar.injectionPointsByType ?? {}).length,
    );
  }

  // Called when any grammar is added or changed, on the off chance that it
  // affects an injection of ours.
  updateInjectionsForGrammar(grammar) {
    if (this.destroyed || !grammar.injectionNames?.length) return;
    this.invalidateSyntaxConfiguration();
    if (!this.rootLanguageLayer) {
      // We haven't gotten far enough for this to matter yet. Injections will
      // be handled later.
      return;
    }
    // Now we'll visit every layer in the document in turn and see if any of
    // them might be affected by the addition of this grammar. We keep a cache
    // to cut down on redundant lookups.
    let cache = new Map();

    // Each layer calls `updateInjectionsForGrammar` on its children, so we
    // need only start the process.
    this.rootLanguageLayer.updateInjectionsForGrammar(grammar, cache);
    cache.clear();
    this.publishCurrentLayers();
  }

  repopulateInjections() {
    // Grammar removal can arrive before the root is ready or after this mode
    // was destroyed while its buffer still refers to it.
    if (this.destroyed) return;
    this.invalidateSyntaxConfiguration();
    if (!this.rootLanguageLayer) return;
    // Grammar removal/replacement must cancel any plan holding the old target
    // grammar, including plans that have not published their child layers yet.
    for (const layer of this.getAllLanguageLayers()) layer.injectionPointVersion++;
    this.rootLanguageLayer?._populateInjections(MAX_RANGE, null);
  }

  /*
  Section - Highlighting
  */

  onDidTokenize(callback) {
    return this.emitter.on("did-tokenize", callback);
  }

  // An injection grammar becomes used as soon as an injection point has
  // resolved it and supplied non-empty content. This deliberately fires before
  // its child LanguageLayer is constructed: listeners can prepare any
  // package-owned lazy grammar work before that layer performs tokenization.
  onDidUseInjectionGrammar(callback) {
    return this.emitter.on("did-use-injection-grammar", callback);
  }

  emitInjectionGrammarUsed(grammar) {
    this.emitter.emit("did-use-injection-grammar", grammar);
  }

  onDidChangeHighlighting(callback) {
    return this.emitter.on("did-change-highlighting", callback);
  }

  onDidChangeFoldability(callback) {
    return this.emitter.on("did-change-foldability", callback);
  }

  buildHighlightIterator(options = {}) {
    if (!this.rootLanguageLayer) {
      return new NullLanguageModeHighlightIterator();
    }
    if (this.publicationPending && !options.allowPending) return new PendingHighlightIterator(this);
    return new HighlightIterator(this, options);
  }

  buildPresentationHighlightIterator(owner) {
    return new PendingHighlightIterator(this, true, owner);
  }

  requestHighlighting(owner, ranges) {
    const synchronous = this.shouldParseSynchronously();
    this.presentation.requestRanges(owner, ranges, !synchronous);
    if (synchronous) this.presentation.flush();
  }

  // Semantic caches must survive paint and lazy ancillary-query preparation.
  // Mutation owners advance this counter without scanning layers on each read.
  getSyntaxGeneration() {
    return this.syntaxGeneration;
  }

  captureSyntaxSnapshot(options) {
    return SyntaxSnapshot.capture(this, options);
  }

  // Requests survive parse publication at the same configuration. Grammar,
  // query, injection and root-range policy changes invalidate them separately.
  getSyntaxRequestEpoch() {
    return this.syntaxRequestEpoch;
  }

  invalidateSyntaxConfiguration() {
    this.invalidateSyntaxRequestEpoch();
    this.invalidateSyntaxSnapshot();
  }

  invalidateSyntaxRequestEpoch() {
    this.syntaxRequestEpoch++;
  }

  invalidateSyntaxSnapshot() {
    this.syntaxGeneration++;
  }

  capturePresentationVersion() {
    if (this.destroyed || this.publicationPending) return null;
    return {
      revision: this.buffer.getTextRevision(),
      generation: this.presentation.generation,
      layers: this.getAllLanguageLayers()
        .filter(Boolean)
        .map((layer) => ({
          layer,
          tree: layer.tree,
          grammar: layer.grammar,
          query: layer.queries?.highlightsQuery,
          queryGeneration: layer.grammar.queryLoadGeneration,
          topology: layer.injectionPointVersion,
        })),
    };
  }

  presentationVersionIsCurrent(stamp) {
    const layers = this.getAllLanguageLayers().filter(Boolean);
    return (
      !this.destroyed &&
      !this.publicationPending &&
      stamp.revision === this.buffer.getTextRevision() &&
      stamp.generation === this.presentation.generation &&
      layers.length === stamp.layers.length &&
      stamp.layers.every((entry, index) => {
        const layer = layers[index];
        return (
          entry.layer === layer &&
          !layer.destroyed &&
          entry.tree === layer.tree &&
          entry.grammar === layer.grammar &&
          entry.query === layer.queries?.highlightsQuery &&
          entry.queryGeneration === layer.grammar.queryLoadGeneration &&
          entry.topology === layer.injectionPointVersion
        );
      })
    );
  }

  classNameForScopeId(scopeId) {
    return this.grammar.classNameForScopeId(scopeId);
  }

  scopeNameForScopeId(scopeId) {
    return this.grammar.scopeNameForScopeId(scopeId);
  }

  idForScope(name) {
    return this.grammar.idForScope(name);
  }

  // Behaves like `scopeDescriptorForPosition`, but returns a list of
  // Tree-sitter node names. Useful for understanding Tree-sitter parsing or
  // for writing syntax highlighting query files.
  syntaxTreeScopeDescriptorForPosition(point) {
    point = this.normalizePointForPositionQuery(point);
    let index = this.buffer.characterIndexForPosition(point);

    let layers = this.languageLayersAtPoint(point);
    let matches = [];

    for (let layer of layers) {
      if (!layer.tree) {
        continue;
      }
      let layerMatches = [];

      let root = layer.tree.rootNode;
      let current = root.descendantForIndex(index);

      while (current) {
        // Keep track of layer depth as well so we can use it to break ties
        // later.
        layerMatches.unshift({ node: current, depth: layer.depth });
        current = current.parent;
      }

      matches.push(...layerMatches);
    }

    // The nodes are mostly already sorted from smallest to largest,
    // but for files with multiple syntax trees (e.g. ERB), each tree's
    // nodes are separate. Sort the nodes from largest to smallest.
    matches.sort(
      (a, b) =>
        a.node.startIndex - b.node.startIndex ||
        b.node.endIndex - a.node.endIndex ||
        a.depth - b.depth,
    );

    let scopes = matches.map(({ node }) => (node.isNamed ? node.type : `"${node.type}"`));
    scopes.unshift(this.grammar.scopeName);

    return new ScopeDescriptor({ scopes });
  }

  // Returns the buffer range for the first scope to match the given scope
  // selector, starting with the smallest scope and moving outward.
  bufferRangeForScopeAtPosition(selector, point) {
    point = this.normalizePointForPositionQuery(point);

    if (typeof selector === "function") {
      // We've been given a node-matching function instead of a scope name.
      let node = this.getSyntaxNodeAtPosition(point, selector);
      return node?.range;
    }
    // Results returned from `scopeMapAtPosition` lack the context to know
    // whether they've been covered by deeper scopes. Keep a scope descriptor
    // around so that we can compare results with reality.
    let scopeDescriptor = this.scopeDescriptorForPosition(point).getScopesArray();

    let match = selector ? matcherForSelector(selector) : matchesAnyNode;

    if (!this.rootLanguageLayer) {
      return match("text") ? this.buffer.getRange() : null;
    }

    let layers = this.languageLayersAtPoint(point);
    let results = [];
    for (let layer of layers) {
      if (layer.grammar.scopeName === selector) {
        return layer.getExtent();
      }
      let items = layer.scopeMapAtPosition(point);
      for (let { capture, adjustedRange } of items) {
        let range = rangeForNode(adjustedRange);
        if (!range.containsPoint(point)) {
          continue;
        }
        // If this scope name isn't present in the scope descriptor, assume
        // it's been covered by an injection layer. This isn't perfect but
        // it'll be good enough for now.
        if (!scopeDescriptor.includes(capture.name)) {
          continue;
        }
        results.push({ capture, adjustedRange, range });
      }
    }

    // We need the results sorted from smallest to biggest.
    results = results.sort((a, b) => {
      return nodeBreadth(a.adjustedRange) - nodeBreadth(b.adjustedRange);
    });

    for (let { capture, range } of results) {
      if (match(capture.name)) {
        return range;
      }
    }
  }

  // Given a point, return all scopes active at that point.
  scopeDescriptorForPosition(point, { allowPending = false } = {}) {
    if (!this.rootLanguageLayer || (this.publicationPending && !allowPending)) {
      return new ScopeDescriptor({ scopes: [this.grammar.scopeName, "text"] });
    }
    point = this.normalizePointForPositionQuery(point);
    const settled = !this.publicationPending;
    if (settled && this.scopeDescriptorCache?.point.isEqual(point)) {
      return this.scopeDescriptorCache.descriptor;
    }

    // The most accurate way to do this is to reconstruct the results from the
    // highlight iterator itself.
    const { start: queryStart, end: queryEnd } = this.scopeQueryRange(point);
    const iterator = this.buildHighlightIterator({ endPosition: queryEnd, allowPending });
    const scopes = [];

    // Add scopes that were open already at this point.
    for (const scope of iterator.seek(queryStart, queryEnd.row)) {
      scopes.push(this.grammar.scopeNameForScopeId(scope));
    }

    while (comparePoints(iterator.getPosition(), point) <= 0) {
      for (const scope of iterator.getOpenScopeIds()) {
        scopes.push(this.grammar.scopeNameForScopeId(scope));
      }
      // Don't count anything that ends at this point.
      for (const scope of iterator.getCloseScopeIds()) {
        removeLastOccurrenceOf(scopes, this.grammar.scopeNameForScopeId(scope));
      }
      iterator.moveToSuccessor();
    }

    if (
      (!this.rootLanguageLayer.rootRangesRestricted ||
        this.rootLanguageLayer.containsPoint(point)) &&
      (scopes.length === 0 || scopes[0] !== this.grammar.scopeName)
    ) {
      scopes.unshift(this.grammar.scopeName);
    }
    const descriptor = new ScopeDescriptor({ scopes });
    if (settled) this.scopeDescriptorCache = { point: point.freeze(), descriptor };
    return descriptor;
  }

  scopeQueryRange(point) {
    const source = this.buffer.getTextSnapshot();
    const index = this.buffer.characterIndexForPosition(point);
    const window = boundedQueryRange(source, index, Math.min(source.length, index + 1), 2);
    return new Range(
      this.buffer.positionForCharacterIndex(window.startIndex),
      this.buffer.positionForCharacterIndex(window.endIndex),
    );
  }

  pointQueryRanges(kind, coordinates) {
    const rows = new Set();
    const ranges = [];
    for (let index = 0; index < coordinates.length; index += 2) {
      const position = new Point(coordinates[index], coordinates[index + 1]);
      ranges.push(this.scopeQueryRange(this.normalizePointForPositionQuery(position)));
      if (kind === "comments") {
        // Comment strings consider both the cursor and the first nonblank
        // character, and may ask which grammar owns those exact ranges.
        if (!this.buffer.clipPosition(position).isEqual(position)) return null;
        ranges.push(new Range(position, position));
        if (!rows.has(position.row)) {
          const first = this.firstNonWhitespaceRange(position.row);
          if (first) {
            ranges.push(
              first,
              this.scopeQueryRange(this.normalizePointForPositionQuery(first.start)),
            );
          }
          rows.add(position.row);
        }
      }
    }
    const coverage = new TreeSitterRangeList();
    coverage.addAll(ranges);
    return coverage.ranges;
  }

  normalizePointForPositionQuery(point) {
    // Convert bare arrays to points.
    if (Array.isArray(point)) {
      point = new Point(...point);
    }

    // Convert bare objects to points and ensure we're dealing with a copy.
    if (!("copy" in point)) {
      point = Point.fromObject(point, true);
    } else {
      point = point.copy();
    }

    // Constrain the point to the buffer range.
    point = this.buffer.clipPosition(point);

    // If the position is the end of a line, get the scope of the character to
    // its left instead of the newline.
    if (point.column > 0 && point.column === this.buffer.lineLengthForRow(point.row)) {
      point.column--;
    }

    return point;
  }

  // A parser fault can surface with a stack that stops at `Parser.parse` — it
  // names neither the grammar nor what it was parsing, and an injection layer
  // means the file's own grammar is not even a good guess.
  // This says which grammar faulted and on what, which is the whole difference
  // between a reportable bug and a shrug.
  describeParseFailure(error, { scopeName, includedRanges }) {
    let where = scopeName ? `grammar '${scopeName}'` : "an unknown grammar";
    let ranges = includedRanges?.length ? ` over ${includedRanges.length} included range(s)` : "";
    let detail = `${where}${ranges}, buffer length ${this.buffer.getLength()}`;
    let wrapped = new Error(`Tree-sitter parse failed in ${detail}: ${error.message}`);
    wrapped.stack = `${wrapped.message}\n${error.stack ?? ""}`;
    wrapped.cause = error;
    if (error.failure) wrapped.failure = error.failure;
    return wrapped;
  }

  async parseAsync(
    language,
    oldTree,
    includedRanges,
    { scopeName = null, signal, depth = 0, onStart, extraEdits = [], layer: parseLayer } = {},
  ) {
    if (this.destroyed || signal?.aborted) return null;
    let pending;
    while (depth === 0 && oldTree && (pending = this.waitForRootUpdate())) {
      // A slow parse cannot finish between repeat-key events. Coalesce them
      // before copying a tree or capturing a growing revision journal. Ranges
      // still belong to the submitted revision; never pair them with new text.
      const revision = this.buffer.getTextRevision();
      await waitWithSignal(pending, signal, () => null);
      if (this.destroyed || signal?.aborted || revision !== this.buffer.getTextRevision())
        return null;
    }
    // Ranges and compaction edits describe the revision at submission. Capture
    // its input before queuing so a later edit cannot pair them with new text.
    const previous =
      oldTree?.language === language && this.backgroundSnapshots.has(oldTree) ? oldTree : null;
    const layer = depth === 0 ? this.rootLanguageLayer : null;
    const checkpoint =
      layer?.backgroundHasErrors && oldTree === layer.backgroundTree ? layer.errorFreeTree : null;
    let capture;
    let fromCheckpoint = false;
    if (
      checkpoint &&
      checkpoint.language === language &&
      this.backgroundSnapshots.has(checkpoint)
    ) {
      capture = this.document.capture(checkpoint);
      fromCheckpoint = capture.previous === checkpoint;
      if (!fromCheckpoint) layer.errorFreeTree = null;
    }
    if (!fromCheckpoint) capture = this.document.capture(previous);
    const comparison = fromCheckpoint ? this.document.capture(previous) : null;
    const epoch = this.getSyntaxRequestEpoch();
    return (async () => {
      // Ordinary documents coalesce edit bursts before leasing a parser.
      // A private indentation candidate already contains its complete edit;
      // delaying it cannot coalesce anything and adds a task to every Enter.
      // It still shares the same bounded synchronous allowance and scheduler.
      if (this.indentationOnly) await Promise.resolve();
      else await new Promise((resolve) => setImmediate(resolve));
      if (this.destroyed || signal?.aborted) return null;
      onStart?.();
      const parser = this.acquireParserForLanguage(language);
      try {
        signal?.throwIfAborted();
        const options = {
          signal,
          priority: () => this.parsePriorityForRevision(capture.revision, depth, parseLayer, epoch),
          runtimeContext: runtime.contextForBuffer(this.buffer, scopeName),
          deadlineForSlice: () => parserScheduler.deadline(4000),
          previous: capture.previous,
          edits: extraEdits.length
            ? Object.freeze([...capture.edits, ...extraEdits])
            : capture.edits,
          revision: capture.revision,
          includedRanges: includedRanges ?? undefined,
          allowLocalInjectionReuse: depth > 0 && !this.indentationOnly,
          comparison: this.indentationOnly
            ? null
            : fromCheckpoint
              ? comparison.previous
                ? {
                    previous: comparison.previous,
                    edits: extraEdits.length
                      ? [...comparison.edits, ...extraEdits]
                      : comparison.edits,
                  }
                : null
              : undefined,
        };
        let tree =
          this.syncTimeoutMicros > 0
            ? parser.tryParseSync(capture.text, {
                ...options,
                deadline: parserScheduler.deadline(this.syncTimeoutMicros),
              })
            : null;
        if (!tree) tree = await parser.parse(capture.text, options);
        if (!tree) return null;
        this.backgroundSnapshots.add(tree);
        const details = {
          incremental: tree.incremental && tree.changedRangesBaseRevision === previous?.revision,
        };
        if (fromCheckpoint && details.incremental) details.changedRanges = tree.changedRanges;
        this.parseDetails.set(tree, details);
        return tree;
      } catch (error) {
        if (error.name === "AbortError" || this.destroyed) return null;
        throw this.describeParseFailure(error, { scopeName, includedRanges });
      } finally {
        this.releaseParserForLanguage(language, parser);
      }
    })().catch((error) => {
      if (error.name === "AbortError" || this.destroyed) return null;
      throw error;
    });
  }

  parse(
    language,
    oldTree,
    includedRanges,
    {
      scopeName = null,
      extraEdits = [],
      budgetOnly = false,
      resumable = false,
      signal,
      depth = 0,
      layer,
    } = {},
  ) {
    if (this.destroyed) return null;
    const previous =
      oldTree?.language === language && this.backgroundSnapshots.has(oldTree) ? oldTree : null;
    const capture = this.document.capture(previous);
    const epoch = this.getSyntaxRequestEpoch();
    const parser = this.acquireParserForLanguage(language);
    const options = {
      signal,
      runtimeContext: runtime.contextForBuffer(this.buffer, scopeName),
      deadlineForSlice: () => parserScheduler.deadline(4000),
      previous: capture.previous,
      edits: extraEdits.length ? Object.freeze([...capture.edits, ...extraEdits]) : capture.edits,
      revision: capture.revision,
      includedRanges: includedRanges ?? undefined,
      allowLocalInjectionReuse: depth > 0 && !this.indentationOnly,
    };
    const finish = (tree) => {
      if (!tree) return null;
      this.backgroundSnapshots.add(tree);
      this.parseDetails.set(tree, { incremental: tree.incremental });
      return tree;
    };
    const fail = (error) => {
      if (error.name === "AbortError" || this.destroyed) return null;
      throw this.describeParseFailure(error, { scopeName, includedRanges });
    };
    let retained = false;
    try {
      const tree =
        resumable ||
        (budgetOnly && (!this.shouldParseSynchronously() || this.shouldBudgetSynchronousParse()))
          ? parser.tryParseSync(capture.text, {
              ...options,
              deadline: parserScheduler.deadline(
                this.shouldBudgetSynchronousParse()
                  ? (this.editTimeoutMicros ?? this.syncTimeoutMicros)
                  : this.syncTimeoutMicros,
              ),
            })
          : parser.parseSync(capture.text, options);
      if (tree) return finish(tree);
      if (this.shouldBudgetSynchronousParse()) {
        this.deferLargeBufferUpdates = true;
        this.lastLargeBufferEditAt = performance.now();
      }
      if (budgetOnly) {
        parser.reset();
        return null;
      }
      if (resumable) {
        retained = true;
        return Promise.resolve()
          .then(() => {
            signal?.throwIfAborted();
            if (this.destroyed) return null;
            return parser.parse(capture.text, {
              ...options,
              priority: () => this.parsePriorityForRevision(capture.revision, depth, layer, epoch),
            });
          })
          .then(finish, fail)
          .finally(() => {
            // A queued cancellation has not entered parser.parse's cleanup.
            if (parser.pending) parser.reset();
            this.releaseParserForLanguage(language, parser);
          });
      }
      return null;
    } catch (error) {
      return fail(error);
    } finally {
      if (!retained) this.releaseParserForLanguage(language, parser);
    }
  }

  get tree() {
    return this.publicationPending ? null : this.rootLanguageLayer?.tree;
  }

  /*
  Section - Syntax Tree APIs
  */

  getSyntaxNodeContainingRange(range, where = matchesAnyNode) {
    if (!this.rootLanguageLayer) {
      return null;
    }
    return this.getSyntaxNodeAndGrammarContainingRange(range, where)?.node;
  }

  getSyntaxNodeAndGrammarContainingRange(
    range,
    where = matchesAnyNode,
    { allowPending = false } = {},
  ) {
    if (!this.rootLanguageLayer || (this.publicationPending && !allowPending)) {
      return { node: null, grammar: null };
    }

    let layersAtStart = this.languageLayersAtPoint(range.start, { exact: true });
    let layersAtEnd = new Set(this.languageLayersAtPoint(range.end, { exact: true }));
    let sharedLayers = layersAtStart.filter((layer) => layersAtEnd.has(layer));
    let indexStart = this.buffer.characterIndexForPosition(range.start);
    let indexEnd = this.buffer.characterIndexForPosition(range.end);
    let rangeBreadth = indexEnd - indexStart;

    sharedLayers.reverse();
    let results = [];
    for (let layer of sharedLayers) {
      if (!layer.tree) {
        continue;
      }
      let { grammar, depth } = layer;
      let rootNode = layer.tree.rootNode;

      if (rootNode.startIndex > indexStart || rootNode.endIndex < indexEnd) {
        // There's often a difference between (a) the areas that we consider to
        // be our canonical content ranges for a layer and (b) the range
        // covered by the layer's root node. Root tree nodes usually ignore any
        // whitespace that occurs before the first meaningful content of the
        // node, but we consider that space to be under the purview of the
        // layer all the same.
        //
        // If we've gotten this far, we've already decided that this layer
        // includes this range. So let's just pretend that the root node covers
        // this area.
        results.push({ node: rootNode, grammar, depth });
        continue;
      }

      let node = rootNode.descendantForIndex(indexStart);
      while (node) {
        let breadth = node.endIndex - node.startIndex;
        const qualifies =
          node.startIndex <= indexEnd && node.endIndex >= indexEnd && breadth > rangeBreadth;
        if (qualifies) break;
        node = node.parent;
      }

      if (node) {
        results.push({ node, grammar, depth });
      }
    }

    results.sort((a, b) => {
      return (
        // Favor smaller nodes first…
        nodeBreadth(a.node) - nodeBreadth(b.node) ||
        // …but deeper grammars in case of ties.
        b.depth - a.depth
      );
    });

    for (let { node, grammar } of results) {
      if (where(node, grammar)) {
        return { node, grammar };
      }
    }

    return { node: null, grammar: null };
  }

  getRangeForSyntaxNodeContainingRange(range, where = matchesAnyNode) {
    if (!this.rootLanguageLayer) {
      return null;
    }
    let node = this.getSyntaxNodeContainingRange(range, where);
    return node && rangeForNode(node);
  }

  // Return the smallest syntax node at the given position, or the smallest
  // node that matches the optional `where` predicate. The `where` predicate is
  // given the node and the associated grammar as arguments.
  getSyntaxNodeAtPosition(position, where = matchesAnyNode) {
    if (!this.rootLanguageLayer || this.publicationPending) {
      return null;
    }
    position = this.buffer.clipPosition(position);
    let allLayers = this.languageLayersAtPoint(position);
    const index = this.buffer.characterIndexForPosition(position);

    if (where === matchesAnyNode) {
      let bestNode = null;
      let bestBreadth = Infinity;
      let bestDepth = -Infinity;
      for (let i = allLayers.length - 1; i >= 0; i--) {
        const layer = allLayers[i];
        if (!layer.tree) continue;
        const rootNode = layer.tree.rootNode;
        const node =
          rootNode.startIndex <= index && rootNode.endIndex >= index
            ? rootNode.descendantForIndex(index)
            : rootNode;
        const breadth = nodeBreadth(node);
        if (breadth < bestBreadth || (breadth === bestBreadth && layer.depth > bestDepth)) {
          bestNode = node;
          bestBreadth = breadth;
          bestDepth = layer.depth;
        }
      }
      return bestNode;
    }

    // We start with the deepest layer and move outward.
    //
    // TODO: Instead of sorting all candidates at the end, let's just keep
    // track of the smallest we've seen and then return it after all the
    // looping.
    allLayers.reverse();
    let results = [];
    for (let layer of allLayers) {
      if (!layer.tree) {
        continue;
      }
      let { depth, grammar } = layer;
      let rootNode = layer.tree.rootNode;
      if (rootNode.startIndex > index || rootNode.endIndex < index) {
        // There's often a difference between (a) the areas that we consider to
        // be our canonical content ranges for a layer and (b) the range
        // covered by the layer's root node. Root tree nodes usually ignore any
        // whitespace that occurs before the first meaningful content of the
        // node, but we consider that space to be under the purview of the
        // layer all the same.
        //
        // If we've gotten this far, we've already decided that this layer
        // includes this point. So let's just pretend that the root node covers
        // this area.
        results.push({ node: rootNode, depth, grammar });
        continue;
      }

      let node = rootNode.descendantForIndex(index);
      while (node) {
        // We aren't checking against the predicate yet because passing the
        // predicate won't end our search. Users will reasonably expect that
        // returning `true` from the predicate will mean that the predicate
        // won't run any more. Since the predicate can have side effects, we
        // should keep this contract. That means throwing all nodes into the
        // bucket and not sifting through them until later.
        //
        // TODO: If we need to optimize performance here, we could compromise
        // by re-running the predicate at the end even though we already know
        // it's going to match.
        results.push({ node, depth, grammar });
        node = node.parent;
      }
    }

    // Sort results from smallest to largest.
    results.sort((a, b) => {
      return (
        // Favor smaller nodes first…
        nodeBreadth(a.node) - nodeBreadth(b.node) ||
        // …but deeper grammars in case of ties.
        b.depth - a.depth
      );
    });

    for (let { node, grammar } of results) {
      if (where(node, grammar)) {
        return node;
      }
    }
    return null;
  }

  /*
  Section - Folds
  */
  getFoldableRangeContainingPoint(point) {
    if (this.publicationPending) return null;
    this.ensureQueriesForLayersSync("foldsQuery");
    point = this.buffer.clipPosition(point);
    if (point.column >= this.buffer.lineLengthForRow(point.row)) {
      let fold = this.getFoldRangeForRow(point.row);
      if (fold) {
        return fold;
      }
    }

    const entries =
      this.foldRangeIndex ??
      (this.foldRangeIndex = buildFoldRangeIndex(this.getAllLanguageLayers()));
    return foldContainingPoint(entries, point);
  }

  getFoldableRanges() {
    if (!this.tokenized || this.publicationPending) {
      return [];
    }
    this.ensureQueriesForLayersSync("foldsQuery");

    let layers = this.getAllLanguageLayers();
    let allFolds = [];
    for (let layer of layers) {
      let folds = layer.foldResolver.getAllFoldRanges();
      allFolds.push(...folds);
    }
    return allFolds;
  }

  // This method is improperly named, and is based on an assumption that every
  // nesting of folds carries an extra level of indentation. Several languages
  // violate that — perhaps most notably the C grammar in its use of nested
  // folds within `#ifdef` and its siblings.
  //
  // Instead, a level of `0` means “all folds that are not contained by any
  // other fold,” a level of `1` means “all folds that are contained by exactly
  // one other fold,” and so on. This happens to work as expected if you're
  // working in a language where nested folds are always indented relative to
  // their enclosing fold, but it doesn't require it.
  //
  getFoldableRangesAtIndentLevel(goalLevel) {
    const work = foldsAtLevel(this.getFoldableRanges(), goalLevel);
    let step = work.next();
    while (!step.done) step = work.next();
    return step.value;
  }

  async prepareWorkerFoldRanges(layers, { signal, yieldTurn }) {
    const pending = new Set(layers.filter((layer) => !layer.foldResolver.currentPreparedRanges()));
    if (!pending.size) return;
    const complete = [];
    let collector;
    let deadline = performance.now() + 4;
    const yieldWhenNeeded = (force) => {
      if (force || performance.now() >= deadline) {
        return yieldTurn().then(() => {
          deadline = performance.now() + 4;
        });
      }
    };
    const scan = require("./highlighting/capture-stream")(
      this,
      "foldsQuery",
      { signal },
      {
        yieldTurn: yieldWhenNeeded,
        queryBudget: this.queryBudget,
        splitOnDensity: true,
        includeLayer: (layer) => pending.has(layer),
      },
    );
    for await (const { captures, layer, last } of scan) {
      collector ??= layer.foldResolver.beginRangeCollection();
      for (const capture of captures) collector.add(capture);
      const turn = yieldWhenNeeded();
      if (turn) await turn;
      if (!last) continue;

      const work = collector.finish();
      let step = work.next();
      while (!step.done) {
        const turn = yieldWhenNeeded();
        if (turn) await turn;
        step = work.next();
      }
      complete.push([collector.resolver, step.value]);
      collector = null;
    }
    for (const [resolver, result] of complete) resolver.storePreparedRanges(result);
  }

  async getWorkerFoldableRanges(options) {
    if (!this.tokenized || this.publicationPending) return [];
    const layers = this.getAllLanguageLayers();
    await this.prepareWorkerFoldRanges(layers, options);
    const ranges = [];
    let deadline = performance.now() + 4;
    for (const layer of layers) {
      const entries = layer.foldResolver.currentPreparedRanges() ?? [];
      for (const range of entries) {
        ranges.push(range);
        if (ranges.length % 256 === 0 && performance.now() >= deadline) {
          await options.yieldTurn();
          deadline = performance.now() + 4;
        }
      }
    }
    return ranges;
  }

  async getWorkerFoldableRangesAtIndentLevel(goalLevel, options) {
    const ranges = await this.getWorkerFoldableRanges(options);
    const work = foldsAtLevel(ranges, goalLevel);
    let deadline = performance.now() + 4;
    let step = work.next();
    while (!step.done) {
      if (performance.now() >= deadline) {
        await options.yieldTurn();
        deadline = performance.now() + 4;
      }
      step = work.next();
    }
    return step.value;
  }

  async getWorkerFoldRangeForRow(row, options) {
    if (!this.tokenized || this.publicationPending) return null;
    const point = new Point(row, this.buffer.lineLengthForRow(row));
    const layers = this.languageLayersAtPoint(point);
    this.ensureQueriesForLayersSync("foldsQuery", layers);
    try {
      let best = null;
      let bestDepth = -1;
      for (const { depth, foldResolver } of layers) {
        const range = await foldResolver?.getWorkerFoldRangeForRow(row, options);
        if (range && depth > bestDepth) {
          best = range;
          bestDepth = depth;
        }
      }
      return best;
    } catch (error) {
      if (
        !FoldResolver.needsRangeCollection(error) &&
        !(error instanceof QueryBudgetExceeded && error.reason === "timeout")
      )
        throw error;
    }
    await this.prepareWorkerFoldRanges(layers, options);
    return this.getFoldRangeForRow(row, 4, { localOnly: true });
  }

  async getWorkerFoldableRangeContainingPoint(point, options) {
    if (this.publicationPending) return null;
    point = this.buffer.clipPosition(point);
    if (point.column >= this.buffer.lineLengthForRow(point.row)) {
      const local = await this.getWorkerFoldRangeForRow(point.row, options);
      if (local) return local;
    }

    const layers = this.getAllLanguageLayers();
    await this.prepareWorkerFoldRanges(layers, options);
    let best = null;
    let bestDepth = -1;
    for (const { depth, foldResolver } of layers) {
      const range = foldResolver.preparedRangeContainingPoint(point);
      if (
        range &&
        (!best ||
          range.start.row > best.start.row ||
          (range.start.row === best.start.row && depth > bestDepth))
      ) {
        best = range;
        bestDepth = depth;
      }
    }
    return best;
  }

  // Adjusts a buffer position by a fixed number of characters.
  adjustPositionByOffset(position, offset) {
    let { buffer } = this;
    let index = buffer.characterIndexForPosition(position);
    index += offset;
    return buffer.positionForCharacterIndex(index);
  }

  isFoldableAtRow(row) {
    if (this.tokenized) {
      const point = new Point(row, this.buffer.lineLengthForRow(row));
      this.ensureQueriesForLayersSync("foldsQuery", this.languageLayersAtPoint(point));
    }
    return this.readFoldability(row);
  }

  isFoldableAtRowForRendering(row) {
    if (this.publicationPending) return false;
    const cached = this.isFoldableCache.get(row);
    if (cached != null) return cached;
    let recovery = this.foldRenderingRecovery;
    if (recovery && !this.presentationVersionIsCurrent(recovery.stamp)) {
      recovery.cancel?.();
      this.foldRenderingRecovery = recovery = null;
    }
    const window = Math.floor(row / FOLD_RENDER_WINDOW_ROWS);
    const entry = recovery?.windows.get(window);
    // A limited window gets at most one idle attempt at this version. A
    // redraw must not turn an unavailable query into a render/retry loop.
    if (entry && !entry.recovered) return false;
    try {
      return this.readFoldability(row);
    } catch (error) {
      if (!(error instanceof QueryBudgetExceeded)) throw error;
      if (entry) {
        entry.recovered = false;
        return false;
      }
      if (recovery?.windows.size === FOLD_RENDER_MAX_WINDOWS) return false;
      const stamp = recovery?.stamp ?? this.capturePresentationVersion();
      if (!stamp) return false;
      recovery ||= this.foldRenderingRecovery = { stamp, windows: new Map(), cancel: null };
      recovery.windows.set(window, { row, pending: error.reason === "timeout", recovered: false });
      this.scheduleFoldRenderingRecovery(recovery);
      return false;
    }
  }

  scheduleFoldRenderingRecovery(recovery) {
    if (recovery.cancel || ![...recovery.windows.values()].some((entry) => entry.pending)) return;
    recovery.cancel = this.scheduleAfterHighlightPaint(() => {
      recovery.cancel = null;
      if (
        this.foldRenderingRecovery !== recovery ||
        !this.presentationVersionIsCurrent(recovery.stamp)
      )
        return;
      const entry = [...recovery.windows.values()].reverse().find((entry) => entry.pending);
      if (!entry) return;
      entry.pending = false;
      const start = Math.floor(entry.row / FOLD_RENDER_WINDOW_ROWS) * FOLD_RENDER_WINDOW_ROWS;
      const end = Math.min(start + FOLD_RENDER_WINDOW_ROWS - 1, this.buffer.getLastRow());
      // Prepare the requested row first, with its unchanged exact-query budget.
      // A successful window can then supply its neighbors during rendering.
      try {
        this.readFoldability(entry.row);
        if (!this.presentationVersionIsCurrent(recovery.stamp)) return;
        entry.recovered = true;
        const changedRows = new Set();
        for (let row = start; row <= end; row++) changedRows.add(row);
        this.emitter.emit("did-change-foldability", changedRows);
      } catch (error) {
        if (!(error instanceof QueryBudgetExceeded)) throw error;
      }
      this.scheduleFoldRenderingRecovery(recovery);
    });
  }

  readFoldability(row) {
    // A read inside an open transaction must not cache an incomplete result.
    if (this.publicationPending) return false;
    const cached = this.isFoldableCache.get(row);
    if (cached != null) return cached;

    // The gutter asks during rendering. It can acquire chevrons after the
    // deferred query lands without making that render compile a cold query.
    let range = this.getFoldRangeForRowInternal(row, false);

    // A later ancillary-query update invalidates this cache, including an
    // initial false result while the gutter is waiting for its query.
    if (this.tokenized) {
      // We can easily keep track of _if_ this row is foldable, even if edits
      // to the buffer end up moving this row around. But we don't bother to
      // cache the actual _range_ because it'd just get stale once the buffer
      // is edited. Better to wait and look it up when it's needed.
      this.isFoldableCache.set(row, !!range);
    }
    return !!range;
  }

  getFoldRangeForRow(row, _tabLength, options) {
    return this.getFoldRangeForRowInternal(row, true, options);
  }

  getFoldRangeForRowInternal(row, demandQuery, options) {
    if (!this.tokenized || this.publicationPending) {
      return null;
    }

    let rowEnd = this.buffer.lineLengthForRow(row);
    let point = new Point(row, rowEnd);
    let layers = this.languageLayersAtPoint(point);
    if (demandQuery) this.ensureQueriesForLayersSync("foldsQuery", layers);

    let leadingCandidate = null;
    // Multiple language layers may want to claim a fold for a given row.
    // Prefer deeper layers over shallower ones.
    for (let layer of layers) {
      let { depth } = layer;
      let candidateFold = layer.foldResolver?.getFoldRangeForRow(row, options);
      if (!candidateFold) {
        continue;
      }
      if (!leadingCandidate || depth > leadingCandidate.depth) {
        leadingCandidate = { fold: candidateFold, depth };
      }
    }

    return leadingCandidate?.fold ?? null;
  }

  /*
  Section - Comments
  */

  // Returns the correct comment delimiters for the given buffer position. This
  // may be defined on the grammar itself, but it can also be defined as a
  // scope-specific setting for scenarios where a language has different
  // comment delimiters for different contexts.
  //
  // Returns `commentStartString` and (sometimes) `commentEndString`
  // properties. If only the former is a `String`, then “Toggle Line Comments”
  // will insert a line comment; if both are `Strings`, it'll insert a block
  // comment.
  //
  // NOTE: This method also returns a `commentDelimiters` property with
  // metadata about the comment delimiters at the given position. Since the
  // main purpose of this method, historically, has been to determine which
  // delimiter(s) to use for the “Toggle Line Comment” command, we adjust the
  // position we're given to cover the first non-whitespace content on the line
  // for more accurate results. But `commentDelimiters` contains unadjusted
  // data wherever possible because we don't make assumptions about how the
  // caller will use the data.
  //
  // This might produce surprising results sometimes — like `commentDelimiters`
  // containing delimiters from a different language than the delimiters in the
  // other returned properties. But that's OK. Consumers of this function will
  // know why those properties disagree and which one they're most interested
  // in, and it still makes sense for these different use cases to share code.
  //
  // TODO: When toggling comments on a line or buffer range, our understanding
  // of the correct delimiters for a given buffer position is only as granular
  // as the entire buffer row. This can bite us in edge cases like JSX. It's
  // the right decision if the user toggles a comment with an empty selection,
  // but if specific buffer text is selected, we should look up the right
  // delimiters for that specific range. This will require a new branch in the
  // “Editor: Toggle Line Comments” command.
  commentStringsForPosition(position, options) {
    const range = this.firstNonWhitespaceRange(position.row) || new Range(position, position);

    // Ask the config system if it has a setting for this scope. This allows
    // for overrides from the grammar default.
    const scope = this.scopeDescriptorForPosition(range.start, options);
    const commentStartEntries = this.config.getAll("editor.commentStart", { scope });
    const commentEndEntries = this.config.getAll("editor.commentEnd", { scope });

    // If a `commentDelimiters` setting exists, attach it to the return object.
    // This can contain more comprehensive delimiter metadata for snippets and
    // other purposes.
    //
    // This is just general metadata. We don't know the user's intended use
    // case. So we should look up the scope descriptor of the _original_
    // position, not the one at the beginning of the line.
    const originalScope = this.scopeDescriptorForPosition(position, options);
    const commentDelimiters = getDelimitersForScope(originalScope);

    // The two config entries are separate, but if they're paired, then we need
    // to make sure we're reading them from the same layer. Otherwise we could
    // wind up with, say, `<!--` and `*/` as “paired” delimiters.
    const commentStartEntry = commentStartEntries.find((entry) => !!entry);
    const commentEndEntry = commentEndEntries.find((entry) => {
      return entry.scopeSelector === commentStartEntry?.scopeSelector;
    });

    if (commentStartEntry) {
      return {
        commentStartString: commentStartEntry && commentStartEntry.value,
        commentEndString: commentEndEntry && commentEndEntry.value,
        commentDelimiters: commentDelimiters,
      };
    } else {
      // If we have only comment delimiter data, rather than the legacy
      // `comment(Start|End)` settings, we can still construct the expected
      // output.
      let adjustedDelimiters = getDelimitersForScope(scope);
      if (adjustedDelimiters) {
        let result = commentStringsFromDelimiters(adjustedDelimiters);
        if (commentDelimiters) {
          result.commentDelimiters = commentDelimiters;
        }
        return result;
      }
    }

    // Fall back to looking up this information on the grammar. (This is better
    // than just returning `commentDelimiters` data because we still want to
    // take the adjusted range into account if we can.)
    const { grammar } = this.getSyntaxNodeAndGrammarContainingRange(range, undefined, options);
    const { grammar: originalPositionGrammar } = this.getSyntaxNodeAndGrammarContainingRange(
      new Range(position, position),
      undefined,
      options,
    );

    if (grammar && grammar.getCommentDelimiters) {
      let delimiters = grammar.getCommentDelimiters();
      let result = commentStringsFromDelimiters(delimiters);
      if (originalPositionGrammar !== grammar) {
        let originalPositionDelimiters = originalPositionGrammar.getCommentDelimiters();
        result = {
          ...result,
          commentDelimiters: originalPositionDelimiters,
        };
      }
      return result;
    } else if (commentDelimiters) {
      // This is an unusual case, and it's the one case that doesn't take into
      // account the difference between the original position and our adjusted
      // position — which is why we've tried other techniques first. But it's
      // better than nothing!
      return commentStringsFromDelimiters(commentDelimiters);
    }
    return {
      commentStartString: undefined,
      commentEndString: undefined,
      commentDelimiters: { line: undefined, block: undefined },
    };
  }

  isRowCommented(row) {
    const range = this.firstNonWhitespaceRange(row);
    if (range) {
      let descriptor = this.scopeDescriptorForPosition(range.start);
      return descriptor.getScopesArray().some((scope) => COMMENT_MATCHER(scope));
    }
    return false;
  }

  /*
  Section - auto-indent
  */

  indentLevelForLine(line, tabLength) {
    let indentLength = 0;
    for (let i = 0, { length } = line; i < length; i++) {
      const char = line[i];
      if (char === "\t") {
        indentLength += tabLength - (indentLength % tabLength);
      } else if (char === " ") {
        indentLength++;
      } else {
        break;
      }
    }
    return indentLength / tabLength;
  }

  recordSynchronousUpdate(duration) {
    if (duration > SLOW_SYNCHRONOUS_UPDATE_MS) this.deferLargeBufferUpdates = true;
  }

  isLargeBuffer() {
    return this.buffer.getLength() >= LARGE_BUFFER_ASYNC_THRESHOLD;
  }

  shouldBudgetSynchronousParse() {
    return this.useAsyncParsing && this.isLargeBuffer();
  }

  // A timed-out slice or a slow non-interruptible stage switches subsequent
  // large-buffer updates to the revision-checked async path.
  shouldParseSynchronously() {
    return (
      !this.useAsyncParsing ||
      (this.synchronousUpdates &&
        this.lastBulkEditAt == null &&
        !(this.deferLargeBufferUpdates && this.isLargeBuffer()))
    );
  }

  shouldUseAsyncIndent() {
    return !this.shouldParseSynchronously() && this.useAsyncIndent;
  }

  /**
   * @public
   * @status essential
   *
   * Get the suggested indentation level for an existing line in the
   * buffer.
   *
   * * `bufferRow` A `Number` indicating the buffer row.
   * * `tabLength` A `Number` signifying the length of a tab, in spaces,
   *   according to the current settings of the buffer.
   * * `options` An optional `Object` with the following properties, all of
   *   which are themselves optional:
   *   * `options.skipBlankLines`: `Boolean` indicating whether to ignore blank
   *     lines when determining which row to use as a reference row. Default is
   *     `true`. Irrelevant if `options.comparisonRow` is specified.
   *   * `options.skipDedentCheck`: `Boolean` indicating whether to skip the
   *     second phase of the check and determine only if the current row should
   *     _start out_ indented from the reference row.
   *   * `options.preserveLeadingWhitespace`: `Boolean` indicating whether to
   *     adjust the returned number to account for the indentation level of any
   *     whitespace that may already be on the row. Defaults to `false`.
   *   * `options.forceTreeParse`: `Boolean` indicating whether to force this
   *     method to synchronously parse the buffer into a tree, even if it
   *     otherwise would not. Defaults to `false`.
   *   * `options.comparisonRow`: A `Number` specifying the row to use as a
   *     reference row. Must be a valid row that occurs earlier in the buffer
   *     than `row`. If omitted, this method will determine the reference row
   *     on its own.
   *
   *
   * This method will return a synchronous result if (a) the tree is clean, (b)
   * the language mode decides it can afford to do a synchronous re-parse of
   * the buffer, or (c) `options.forceTreeParse` is `true`. Otherwise, this
   * method will wait until the end of the current buffer transaction. If this
   * method synchronously returns `null`, it means that this method cannot make
   * a suggestion.
   *
   * When acting asynchronously, this method may or may not be able to give an
   * answer. If it can, it will return a `Promise` that resolves with a
   * `Number` signifying the suggested indentation level. If it can't — because
   * it thinks the content has been altered too much for it to make a
   * suggestion — it will return a `Promise` that resolves with `undefined`,
   * signalling that a fallback style of indentation adjustment should take
   * place.
   *
   * @returns {Number}, `null`, or a `Promise` that will resolve with either a `Number` or `undefined`.
   */
  suggestedIndentForBufferRow(...args) {
    this.ensureQueriesForLayersSync("indentsQuery");
    const result = this.indentResolver.suggestedIndentForBufferRow(...args);
    // A newline burst can supersede every individual revision-bound hint.
    // Keep the transaction-level correction alive so it plans all affected
    // rows together once the latest syntax has settled.
    if (result?.then) this.autoIndentRequests++;
    return result;
  }

  // Given a range of buffer rows, retrieves the suggested indent for each one
  // while re-using the same tree. Computing these results in bulk may prevent
  // a tree re-parse after each individual line adjustment when auto-indenting
  // multiple rows at once.
  //
  // * `startRow` The row `Number` to start at.
  // * `endRow` The row `Number` to end at.
  //
  // Returns either a `Map` or `null`. If a `Map`, its keys will be row numbers
  // and its values will be desired indentation levels, or null to explicitly
  // preserve a row's whitespace. Missing rows request fallback. May not return the
  // entire range of requested rows, in which case the caller should
  // auto-indent the remaining rows through another means. If `null`, signifies
  // that no auto-indent should be attempted at all for the given range.
  suggestedIndentForBufferRows(...args) {
    this.ensureQueriesForLayersSync("indentsQuery");
    return this.indentResolver.suggestedIndentForBufferRows(...args);
  }

  async *scanSuggestedIndentation(ranges, tabLength, options = {}) {
    const transaction = await this.atGrammarSettlement();
    options.signal?.throwIfAborted();
    if (this.destroyed || transaction.parseError || this.lastTransactionParseError)
      throw new QueryBudgetExceeded("indentation-unavailable");
    this.ensureQueriesForLayersSync("indentsQuery");
    yield* this.indentResolver.scanSuggestedIndentation(ranges, tabLength, options);
  }

  async *scanDraftIndentation(buffer, ranges, tabLength, options) {
    const registry = this.grammarRegistry;
    const policy = registry?.rootLanguageRangesByBuffer.get(this.buffer)?.descriptor;
    const rootRanges = policy && registry.setRootLanguageRanges(buffer, policy);
    const mode = new TreeSitterLanguageMode({
      buffer,
      grammar: this.grammar,
      config: this.config,
      grammars: registry,
      queryBudget: this.queryBudget,
      indentationOnly: true,
    });
    const cancel = () => mode.destroy();
    options.signal?.addEventListener("abort", cancel, { once: true });
    try {
      options.signal?.throwIfAborted();
      mode.requestHighlighting(this, []);
      yield* mode.scanSuggestedIndentation(ranges, tabLength, options);
    } finally {
      options.signal?.removeEventListener("abort", cancel);
      mode.destroy();
      rootRanges?.dispose();
    }
  }

  suggestedIndentForPastedRanges(ranges, tabLength) {
    this.ensureQueriesForLayersSync("indentsQuery");
    const results = new Map(),
      indentationLevels = new Map();
    for (const { startRow, endRow, options = {} } of [...ranges].sort(
      (a, b) => a.startRow - b.startRow,
    )) {
      const plan = this.indentResolver.suggestedIndentForBufferRows(startRow, endRow, tabLength, {
        ...options,
        isPastedText: true,
        indentationLevels,
      });
      for (const [row, indent] of plan ?? []) {
        if (row < startRow || row > endRow || !Number.isFinite(indent) || indent < 0) continue;
        results.set(row, indent);
        indentationLevels.set(
          row,
          options.preserveLeadingWhitespace
            ? this.indentResolver.indentLevelForBufferRow(
                row,
                tabLength,
                options.insertedIndentLengths?.get(row) ?? 0,
                Math.floor(indent * tabLength),
              )
            : indent,
        );
      }
    }
    return results;
  }

  suggestedIndentForBufferRowsAtRows(rows, tabLength, options = {}) {
    this.ensureQueriesForLayersSync("indentsQuery");
    const results = this.indentResolver.suggestedIndentForBufferRows(
      rows[0],
      rows[rows.length - 1],
      tabLength,
      { ...options, rows },
    );
    if (!results) return results;
    for (const row of rows) {
      if (results.has(row)) continue;
      const indent = this.indentResolver.suggestedIndentForBufferRow(row, tabLength, options);
      if (typeof indent === "number") results.set(row, indent);
    }
    return results;
  }

  async suggestedIndentForInputRows(rows, tabLength, options = {}) {
    if (!rows.length) return new Map();
    const buffer = this.buffer,
      revision = buffer.getTextRevision(),
      epoch = this.getSyntaxRequestEpoch();
    const isCurrent = () =>
      !options.signal?.aborted &&
      !this.destroyed &&
      !buffer.isDestroyed() &&
      buffer.getLanguageMode() === this &&
      buffer.getTextRevision() === revision &&
      this.getSyntaxRequestEpoch() === epoch &&
      options.isCurrent?.() !== false;
    let snapshot;
    try {
      const { createInputSnapshot, isWhitespaceInsertion } = require("./input/snapshot");
      snapshot = await createInputSnapshot(this, buffer, options.inputChanges ?? [], {
        snapshot: options.inputSnapshot ?? null,
        signal: options.signal,
        isCurrent,
      });
      if (
        !snapshot &&
        options.inputSnapshot?.complete &&
        isWhitespaceInsertion(options.inputChanges ?? [])
      ) {
        await this.atGrammarSettlement();
        if (!isCurrent()) return null;
        snapshot = createInputSnapshot(this, buffer, options.inputChanges, {
          snapshot: options.inputSnapshot,
          ownershipSnapshot: this.captureSyntaxSnapshot({ indentationOnly: true }),
          signal: options.signal,
          isCurrent,
        });
      }
      const mode = snapshot ?? this;
      const result = new Map();
      for await (const batch of mode.scanSuggestedIndentation(
        rows.map((row) => [row, row]),
        tabLength,
        {
          ...options,
          isPastedText: false,
          isCurrent,
        },
      )) {
        if (!isCurrent()) return null;
        for (const [row, level] of batch) result.set(row, level);
      }
      return isCurrent() ? result : null;
    } catch (error) {
      if (error.name === "AbortError" || !isCurrent()) return null;
      throw error;
    } finally {
      snapshot?.destroy();
    }
  }

  // Get the suggested indentation level for a line in the buffer on which the
  // user is currently typing. This may return a different result from
  // {@link #suggestedIndentForBufferRow} in order to avoid unexpected changes in
  // indentation. It may also return undefined if no change should be made.
  //
  // * row - The row `Number`
  //
  // Returns a `Number`.
  suggestedIndentForEditedBufferRow(...args) {
    this.ensureQueriesForLayersSync("indentsQuery");
    return this.indentResolver.suggestedIndentForEditedBufferRow(...args);
  }

  // Get the suggested indentation level for a given line of text, if it were
  // inserted at the given row in the buffer.
  //
  // * bufferRow - A `Number` indicating the buffer row
  //
  // Returns a `Number`.
  suggestedIndentForLineAtBufferRow(row, _line, tabLength) {
    // We can't answer this question accurately for text that isn't yet in the
    // tree, so instead we'll just note that this request was made and try to
    // correct indentation when the transaction is over.
    this.autoIndentRequests++;
    return this.suggestedIndentForBufferRow(row, tabLength);
  }

  // Private

  getAllInjectionLayers() {
    let markers = this.injectionsMarkerLayer.getMarkers();
    return markers.map((m) => m.languageLayer);
  }

  getAllLanguageLayers(where = null) {
    let layers = [this.rootLanguageLayer, ...this.getAllInjectionLayers()];
    if (!where) return layers;

    let results = [];
    for (let layer of layers) {
      if (!where(layer)) continue;
      results.push(layer);
    }

    return results;
  }

  ensureQueriesForLayersSync(queryType, layers = this.getAllLanguageLayers()) {
    for (const layer of layers) {
      if (layer?.ready && layer.tree) layer.ensureQuerySync(queryType);
    }
  }

  hasQuery(queryType) {
    const declaresQuery = (grammar) => {
      return typeof grammar?.[queryType] === "string" || Boolean(grammar?.queryPaths?.[queryType]);
    };
    if (declaresQuery(this.grammar)) return true;
    return this.getAllLanguageLayers((layer) => declaresQuery(layer?.grammar)).length > 0;
  }

  scanQueryCaptures(queryType, options = {}) {
    return require("./highlighting/capture-stream")(this, queryType, options);
  }

  async getQueryCaptureGroups(queryType, options = {}) {
    const groups = [];
    try {
      for await (const { grammar, captures, layerId } of this.scanQueryCaptures(
        queryType,
        options,
      )) {
        const group = (groups[layerId] ??= { grammar, captures: [] });
        group.captures.push(...captures);
      }
    } catch (error) {
      if (error.name === "AbortError") return [];
      throw error;
    }
    return groups.filter(Boolean);
  }

  queryCaptureSnapshotIsCurrent(snapshots, queryType, signal) {
    if (this.destroyed || signal?.aborted || this.resolveNextTransaction) return false;
    for (const { layer, tree, query, injectionPointVersion } of snapshots) {
      if (
        layer?.destroyed ||
        layer?.tree !== tree ||
        layer?.queries?.[queryType] !== query ||
        layer?.injectionPointVersion !== injectionPointVersion ||
        layer?.queryReloadPromise ||
        layer?.injectionPopulationDrainPromise ||
        tree?.revision !== this.buffer.getTextRevision()
      ) {
        return false;
      }
    }
    const layers = this.getAllLanguageLayers();
    return (
      layers.length === snapshots.length && layers.every((layer, i) => layer === snapshots[i].layer)
    );
  }

  /**
   * @public
   * @status extended
   *
   * Re-compiles every query of every grammar in use in this buffer —
   * the root grammar plus any injected grammars — from its current source and
   * reports an error notification for each query that fails to compile.
   *
   * Compilation is done freshly rather than through the query cache, so this
   * validates edits made to query files after the grammar first loaded.
   *
   * @returns {Array} of failure descriptors (see {@link TreeSitterGrammar#describeQueryError}); the array is empty when every query compiled.
   */
  validateGrammarQueries() {
    const queryTypes = [
      "highlightsQuery",
      "injectionsQuery",
      "foldsQuery",
      "indentsQuery",
      "localsQuery",
      "tagsQuery",
      "parseBoundariesQuery",
    ];
    let failures = [];
    let grammars = new Set();
    for (let layer of this.getAllLanguageLayers()) {
      if (layer?.grammar) grammars.add(layer.grammar);
    }

    let validatedCount = 0;
    for (let grammar of grammars) {
      // A grammar whose language hasn't loaded yet can't compile anything
      // synchronously; skip it rather than misreport it as broken.
      if (!grammar.getLanguageSync()) continue;
      for (let queryType of queryTypes) {
        let source = grammar[queryType];
        if (typeof source !== "string") continue;
        try {
          grammar._createGrammarQuery(grammar.getLanguageSync(), queryType);
          // Native query ownership follows JavaScript references.
          validatedCount++;
        } catch (error) {
          let descriptor = error.queryDescriptor ?? grammar.describeQueryError(error, queryType);
          failures.push(descriptor);
          lumine.notifications.addError(`Tree-sitter query error in ${grammar.scopeName}`, {
            detail: grammar.constructor.formatQueryErrorDescriptor(descriptor),
            dismissable: true,
          });
        }
      }
    }

    if (failures.length === 0) {
      lumine.notifications.addSuccess(
        `All Tree-sitter queries compiled (${grammars.size} grammar${grammars.size === 1 ? "" : "s"}, ${validatedCount} quer${validatedCount === 1 ? "y" : "ies"})`,
      );
    }
    return failures;
  }

  // Given a {@link Point}, returns all injection `LanguageLayers` that include that
  // point. Does not include the root language layer.
  //
  // A `LanguageLayer` can have multiple content ranges. Its “extent” is a
  // single contiguous {@link Range} that includes all of its content ranges. To
  // return only layers with a content range that spans the given point, pass
  // `{ exact: true }` as the second argument.
  // Layers with the same extent are ordered from deepest to shallowest.
  //
  // * point - A {@link Point} representing a buffer position.
  // * options - An `Object` containing these keys:
  //   * exact - `Boolean` that, when `true`, checks for containment within the
  //     layer's _content ranges_ instead of its _extent_ (see description
  //     above).
  injectionLayersAtPoint(point, { exact = false } = {}) {
    let injectionMarkers = this.injectionsMarkerLayer.findMarkers({
      containsPosition: point,
    });

    injectionMarkers.sort((a, b) => {
      return a.getRange().compare(b.getRange()) || b.languageLayer.depth - a.languageLayer.depth;
    });

    let results = injectionMarkers.map((m) => m.languageLayer);

    if (exact) {
      results = results.filter((l) => l.containsPoint(point));
    }
    return results;
  }

  // Given a {@link Point}, returns all `LanguageLayers` that include that point,
  // including the root language layer.
  //
  // A `LanguageLayer` can have multiple content ranges. Its “extent” is a
  // single contiguous {@link Range} that includes all of its content ranges. To
  // return only layers with a content range that spans the given point, pass
  // `{ exact: true }` as the second argument.
  //
  // * point - A {@link Point} representing a buffer position.
  // * options - An `Object` containing these keys: * exact - `Boolean` that,
  //   when `true`, checks for containment within the layer's _content ranges_
  //   instead of its _extent_ (see description above).
  languageLayersAtPoint(point, { exact = false } = {}) {
    let injectionLayers = this.injectionLayersAtPoint(point, { exact });
    if (
      (exact || this.rootLanguageLayer?.rootRangesRestricted) &&
      !this.rootLanguageLayer?.containsPoint(point)
    )
      return injectionLayers;
    return [this.rootLanguageLayer, ...injectionLayers];
  }

  // Returns the deepest language layer at a given point, or optionally the
  // deepest layer to fulfill a criterion.
  //
  // Will ignore any layer whose content ranges do not include the point, even if
  // the point is within its extent.
  controllingLayerAtPoint(point, where = matchesAnyNode) {
    let layers = this.languageLayersAtPoint(point, { exact: true });

    // Deeper layers go first.
    layers.sort((a, b) => b.depth - a.depth);
    return layers.find((layer) => where(layer)) ?? null;
  }

  firstNonWhitespaceRange(row) {
    const source = this.buffer.getTextSnapshot();
    row = Math.max(0, Math.min(source.lineCount - 1, Math.trunc(row) || 0));
    const start = source.lineStart(row);
    const end = start + this.buffer.lineLengthForRow(row);
    // This probe is also used while creating an editor to infer its tab style.
    // Do not pass a potentially unmaterializable row through document search.
    // A bounded prefix can prove the first non-white position; exhausting it
    // cannot prove that the rest of a huge row is blank.
    const limit = Math.min(end, start + 64 * 1024);
    const read = source.reader(4096);
    for (let offset = start; offset < limit;) {
      const text = read(offset).slice(0, limit - offset);
      if (!text.length) throw new RangeError("Text source ended before the requested row");
      const index = text.search(/\S/);
      if (index >= 0) {
        const column = offset - start + index;
        // The previous non-Unicode /\S/ expression matched one UTF-16 unit.
        return new Range(new Point(row, column), new Point(row, column + 1));
      }
      offset += text.length;
    }
    if (limit < end) throw new QueryBudgetExceeded("source-window");
    return null;
  }

  // If you want to analyze the content at a point, prefer inspecting the syntax
  // tree or running queries against it.
  tokenForPosition(point) {
    if (Array.isArray(point)) {
      point = new Point(...point);
    }
    const scopes = this.scopeDescriptorForPosition(point).getScopesArray();
    let range = this.bufferRangeForScopeAtPosition(scopes.at(-1), point);
    return new Token({
      scopes,
      valueSource: this.buffer
        .getTextSnapshot()
        .subtext(
          this.buffer.characterIndexForPosition(range.start),
          this.buffer.characterIndexForPosition(range.end),
        ),
    });
  }
}

module.exports = TreeSitterLanguageMode;
