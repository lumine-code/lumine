const NullLanguageMode = require("../null-language-mode");
const completeCleanup = require("../../base/complete-cleanup");
const HighlightCache = require("./highlighting/highlight-cache");
const ScopeDescriptor = require("../scopes/scope-descriptor");
const Point = require("../../text/point");
const Range = require("../../text/range");
const RangeList = require("./range-list");
const SyntaxPaintRetries = require("../painting/paint-retries");
const { SNAPSHOT_PACKET_UNITS } = require("../worker/protocol");
const requests = require("./highlighting/paint-requests");
const { primaryRequest, requestIntersects } = requests;
const { publishFolds } = require("./highlighting/paint-publication");
const { mayMatch } = require("../indentation/typing-rules");
const paint = require("./highlighting/paint-stream");
const {
  setTimeout: scheduleInitialPaint,
  clearTimeout: cancelInitialPaint,
} = require("node:timers");
const DEFERRED_SYNTAX_AVAILABILITY = Object.freeze({ available: true, deferred: true });
const STREAMED_BUILTINS = new Set([
  "getFoldableRanges",
  "getFoldableRangesAtIndentLevel",
  "syntaxSelections",
  "comments",
  "suggestedIndentForBufferRows",
  "suggestedIndentForBufferRowsAtRows",
  "suggestedIndentForPastedRanges",
]);
const rangeFromData = (range) => range && Range.fromObject(range);
let typingHelpers;
const getTypingContext = () => (typingHelpers ??= require("../analysis/typing-context"));

class TreeSitterWorkerLanguageMode extends NullLanguageMode {
  constructor({ buffer, grammar, service, onDeferredStart = null }) {
    super({ buffer, grammar });
    this.service = service;
    this.asynchronousSyntax = true;
    this.useAsyncParsing = true;
    this.useAsyncIndent = true;
    this.publicationPending = true;
    this.tokenized = false;
    this.autoIndentRequests = 0;
    this.transactionIndentRequests = 0;
    this.cache = new HighlightCache({ maxSnapshots: 256, maxEvents: 128000 });
    // Row -> last presentation confirming a gutter icon. Commands always
    // request a current range from the worker.
    this.folds = new Map();
    this.dirtyRanges = new RangeList();
    this.invalidateAll = true;
    this.presentationVersion = 0;
    this.warmupPaused = false;
    this.requests = new Set();
    this.requestsByOwner = new WeakMap();
    this.defaultOwner = {};
    this.onDeferredStart = onDeferredStart;
    this.dormantEpoch = 0;
    this.paintRetries = new SyntaxPaintRetries({
      ready: () => this.schedule(),
      wanted: (tile) =>
        [...this.requests].some(
          (request) =>
            primaryRequest(request) &&
            request.owner.deref() &&
            !request.owner.deref().destroyed &&
            requestIntersects(request, tile),
        ),
    });
    if (onDeferredStart) {
      this.dormantPathSubscription = buffer.onDidChangePath(() => this.dormantEpoch++);
    } else {
      this.startSyntax();
      // Send the opening view before editor construction and layout can
      // occupy the renderer for a full turn. Exact settlement stays separate.
      const early = buffer.getLength() > SNAPSHOT_PACKET_UNITS;
      this.requestHighlighting(this.defaultOwner, [[0, 63]], !early);
      if (early)
        queueMicrotask(() => {
          if (this.canRefresh()) void this.refresh().catch((error) => this.failed(error));
        });
    }
  }

  get ready() {
    if (!this.destroyed) this.startSyntax();
    return this.syntaxReady;
  }

  get syntaxAvailability() {
    return this.onDeferredStart ? DEFERRED_SYNTAX_AVAILABILITY : undefined;
  }

  startSyntax(signal) {
    signal?.throwIfAborted();
    if (this.destroyed) throw new DOMException("Syntax document was closed", "AbortError");
    if (!this.session) {
      this.session = this.service.acquire(
        this.buffer,
        this.grammar,
        (event) => this.receive(event),
        this.dormantEpoch,
      );
      this.dormantPathSubscription?.dispose();
      this.dormantPathSubscription = null;
      this.onDeferredStart?.();
      this.onDeferredStart = null;
      this.focusSubscription = this.service.grammars?.onDidChangeActiveBuffer?.((buffer) =>
        this.updateCacheAllowance(buffer === this.buffer),
      );
      this.initializeSyntax();
    }
    return this.session;
  }

  initializeSyntax() {
    const ready = this.settle().then((result) => {
      if (!this.destroyed && this.syntaxReady === ready) {
        this.tokenized = true;
        this.emitter.emit("did-tokenize");
        // Semantic readiness is independent of a moving viewport's paint
        // stream, which may keep accepting new tiles until scrolling stops.
        void this.refresh().catch((error) => this.failed(error));
      }
      return result;
    });
    this.syntaxReady = ready;
    void ready.catch((error) => {
      if (this.syntaxReady === ready) this.failed(error);
    });
  }

  failed(error) {
    if (this.destroyed || error.name === "AbortError") return;
    this.service.disableSession(this.session, {
      code: "analysis-failure",
      fatal: false,
      message: error.message,
      stack: error.stack,
    });
  }

  receive(event) {
    if (this.destroyed) return;
    if (event.event === "paint-folds") return publishFolds(this, event);
    if (event.event === "unavailable") {
      this.error = event.failure;
      if (this.buffer.getLanguageMode() !== this) return;
      const UnavailableMode = require("../unavailable-syntax-language-mode");
      const { buffer, grammar, service } = this;
      const fallback = new UnavailableMode({
        buffer,
        grammar,
        failure: event.failure,
        retry: () => {
          service.terminalError = null;
          service.recoveryAttempted = false;
          service.grammars.setBufferGrammar(buffer, grammar, { workerService: service });
        },
      });
      buffer.setLanguageMode(fallback);
      fallback.notify(service.grammars.notificationManager);
      return;
    }
    if (event.event === "settled") {
      if (event.revision === this.buffer.getTextRevision()) this.publicationPending = false;
      return;
    }
    if (event.event === "recovering") {
      this.typingContext = null;
      this.warmupPaused = false;
      this.presentationVersion++;
      this.paintRetries?.clear();
      this.invalidateAll = true;
      this.error = null;
      this.publicationPending = true;
      this.cache.clear();
      this.folds.clear();
    } else if (event.event === "recovered") {
      this.error = null;
      this.initializeSyntax();
    } else if (event.event === "failure") this.failed(event.error ?? new Error(event.message));
    else if (event.event === "pending" || event.event === "invalidate") {
      this.typingContext = null;
      this.warmupPaused = false;
      this.presentationVersion++;
      this.paintRetries?.clear();
      this.invalidateAll = true;
      this.refreshController?.abort();
      this.publicationPending = true;
      this.folds.clear();
      if (this.error && !this.service.terminalError) {
        this.error = null;
        this.initializeSyntax();
      }
      this.schedule();
    } else if (event.event === "highlight" && event.revision === this.buffer.getTextRevision()) {
      // Finishing the offscreen forest does not change already proven scopes
      // for this revision and grammar epoch.
      if (event.reconciled) {
        this.reconciledPresentation = this.presentationVersion;
        this.schedule();
        return;
      }
      this.presentationVersion++;
      this.paintRetries?.clear();
      this.refreshController?.abort();
      const range = this.buffer.clipRange(Range.fromObject(event.range));
      this.dirtyRanges.add(
        new Range([range.start.row, 0], this.buffer.clipPosition([range.end.row + 1, 0])),
      );
      this.schedule();
    } else if (event.event === "injection") {
      const grammar = this.service.grammars.grammarForScopeName(event.scopeName);
      if (grammar) this.emitter.emit("did-use-injection-grammar", grammar);
    }
  }

  onDidUseInjectionGrammar(callback) {
    return this.emitter.on("did-use-injection-grammar", callback);
  }

  onDidChangeFoldability(callback) {
    return this.emitter.on("did-change-foldability", callback);
  }

  shouldParseSynchronously() {
    return false;
  }

  prepareInitialHighlighting(row = 0) {
    // Keep the previous pane item visible while a small document prepares its
    // first colors. Parsing/transport remain asynchronous and the wait is
    // bounded even for a cold grammar, a slow query or a failed worker.
    if (this.destroyed || this.error || this.buffer.getLength() > 65536) return;
    row = typeof row === "number" && !Number.isNaN(row) ? Math.max(0, row) : 0;
    row = Math.min(this.buffer.getLastRow(), Math.floor(row));
    const first = Math.max(0, row - 32);
    const last = Math.min(this.buffer.getLastRow(), first + 127);
    const start = this.buffer.clipPosition([first, 0]);
    const end = this.buffer.clipPosition([last + 1, 0]);
    const ready = () => start.isEqual(end) || this.cache.covers(start, end);
    if (ready()) return;
    return new Promise((resolve) => {
      const finish = () => {
        subscription.dispose();
        cancelInitialPaint(timer);
        resolve();
      };
      const subscription = this.onDidChangeHighlighting(() => {
        if (this.destroyed || this.error || ready()) finish();
      });
      const timer = scheduleInitialPaint(finish, 32);
      this.requestHighlighting(this.defaultOwner, [[first, last]]);
    });
  }

  getSyntaxGeneration() {
    return `${this.session?.epoch ?? this.dormantEpoch}:${this.session?.generation ?? 0}`;
  }

  getSyntaxRequestEpoch() {
    return `${this.service.syntaxEpoch}:${this.session?.epoch ?? this.dormantEpoch}`;
  }

  get syntaxConfigurationPending() {
    return this.service.configurationPending;
  }

  whenSyntaxConfigured(signal) {
    return this.service.whenConfigured(signal);
  }

  getHighlightingStatus() {
    return requests.getHighlightingStatus(this);
  }

  advanceTypingContext(change, batch = false) {
    if (
      this.typingContext &&
      this.typingContextRevision != null &&
      this.typingIndentationEpoch === this.getSyntaxRequestEpoch()
    ) {
      const context = getTypingContext();
      const advance = batch ? context.advanceBatch : context.advance;
      this.typingContext = advance(
        this.typingContext,
        this.service.grammars,
        change,
        this.buffer,
        this.typingContextRevision,
      );
    } else this.typingContext = null;
    this.typingContextRevision = this.buffer.getTextRevision();
  }

  bufferDidChange(change, dirtyRanges) {
    if (!this.session) return;
    if (!dirtyRanges) this.advanceTypingContext(change);
    this.warmupPaused = false;
    this.presentationVersion++;
    this.paintRetries.clear();
    this.retireEditedFolds(change, Boolean(dirtyRanges));
    const refresh = this.refreshController;
    if (dirtyRanges?.length && refresh && !refresh.signal.aborted) {
      // Aborting a live refresh can synchronously re-enter the mode.
      // Publish the completed prefix before those listeners run.
      this.dirtyRanges.addAll(dirtyRanges);
      dirtyRanges.length = 0;
    }
    refresh?.abort();
    if (!this.publicationPending) this.transactionIndentRequests = 0;
    this.publicationPending = true;
    this.cache.edit(change, { extendScopes: this.scopesForInsertion(change) });
    // Inside a name, token extension can be unnecessary. Use geometry
    // instead: typing within one line cannot move either neighbour. Paint
    // publication still checks changed scopes, gaps and folds on all rows.
    const { oldRange, newRange } = change;
    const withinRow =
      oldRange.isEmpty() &&
      newRange.start.column > 0 &&
      newRange.start.row === newRange.end.row &&
      newRange.end.column > newRange.start.column;
    const padding = withinRow ? 0 : 1;
    const first = Math.max(0, change.newRange.start.row - padding);
    const dirtyRange = new Range(
      [first, 0],
      this.buffer.clipPosition([change.newRange.end.row + 1 + padding, 0]),
    );
    if (dirtyRanges) dirtyRanges.push(dirtyRange);
    else this.dirtyRanges.add(dirtyRange);
    if (change.oldRange.end.row !== change.newRange.end.row)
      this.dirtyFromRow = Math.min(this.dirtyFromRow ?? Infinity, first);
  }

  retireEditedFolds({ oldRange, newRange }, batched) {
    if (!this.folds.size) return;
    const first = oldRange.start.row;
    const last = oldRange.end.row;
    const shift = newRange.end.row - last;
    // Unrelated headings should not disappear and return on every key.
    // Retire the changed row immediately. Commands always ask the worker.
    if (!shift && first === last && first === newRange.start.row) {
      this.folds.delete(first);
      return;
    }
    // On Enter or a join keep only untouched rows in primary views.
    // Bound the walk independently of cached folds or a large edit batch.
    if (batched || first !== newRange.start.row) {
      this.folds.clear();
      return;
    }
    const moved = new Map();
    let remaining = 512;
    for (const request of this.requests) {
      if (!primaryRequest(request)) continue;
      for (const [start, end] of request.ranges) {
        if ((remaining -= end - start + 1) < 0) {
          this.folds.clear();
          return;
        }
        for (let row = start; row <= end; row++)
          if ((row < first || row > last) && this.folds.has(row))
            moved.set(row < first ? row : row + shift, this.folds.get(row));
      }
    }
    this.folds = moved;
  }

  scopesForInsertion(change) {
    const { oldRange, newRange } = change;
    const { start } = oldRange;
    if (
      !oldRange.isEmpty() ||
      newRange.end.row !== start.row ||
      newRange.end.column <= start.column
    )
      return;
    // Optimistic token extension is for ordinary typing, not bulk pastes.
    // Decide from geometry before touching the event's lazy string getter.
    const length = newRange.end.column - start.column;
    if (length > 4096) return;
    const source = change.newTextSource ?? change.inserted;
    if (source && source.length !== length) return;
    const newText = source ? source.slice(0, length) : change.newText;
    if (typeof newText !== "string" || newText.length !== length || /[\r\n]/.test(newText)) return;
    const fallback = [this.grammar.idForScope(this.grammar.scopeName)];
    const boundary = this.cache.insertionScopes(start, fallback);
    if (!boundary) return;
    const { left, continuous } = boundary;
    const names = left.map((id) => this.grammar.scopeNameForScopeId(id));
    // Line comments own appended text up to the newline, but an inner TODO or
    // URL capture ending here does not necessarily own the new characters.
    if (newRange.end.column === this.buffer.lineLengthForRow(start.row)) {
      for (let index = names.length - 1; index >= 0; index--) {
        if (names[index] === "comment.line" || names[index]?.startsWith("comment.line."))
          return left.slice(0, index + 1);
      }
    }
    // Continue ordinary names/numbers when typing their characters. Keywords,
    // builtins, escapes and punctuation are not renameable token roles: their
    // old classification must not bleed into an adjacent new identifier.
    const previous = start.column
      ? this.buffer.getTextInRange([[start.row, Math.max(0, start.column - 2)], start])
      : "";
    const word = /^[\p{ID_Continue}$]+$/u.test(newText) && /[\p{ID_Continue}$]$/u.test(previous);
    const number = /^\d+$/.test(newText) && /[\da-fA-F._]$/.test(previous);
    if (
      (word || number) &&
      !names.some((name) => name?.startsWith("punctuation.")) &&
      (number || !names.some((name) => name?.startsWith("constant.numeric.")))
    ) {
      let index = 0;
      for (; index < names.length; index++) {
        const name = names[index] ?? "";
        if (/^(source|text|meta|markup|string)\./.test(name)) continue;
        if (word && /^(variable\.other|entity\.name)(\.|$)/.test(name)) continue;
        if (number && /^constant\.numeric(\.|$)/.test(name)) continue;
        break;
      }
      if (index > continuous.length) return left.slice(0, index);
    }
    // Prefixing an existing name/number continues that token on its right.
    // Keep its original opening affinity, but never borrow a quote, keyword
    // or other delimiter merely because it occupies the following character.
    if (/^[\p{ID_Continue}$]+$/u.test(newText)) {
      const next = this.buffer.getTextInRange([newRange.end, newRange.end.translate([0, 2])]);
      if (/^[\p{ID_Continue}$]/u.test(next) && this.cache.covers(start, start.translate([0, 1]))) {
        const { scopes, iterator } = this.cache.read(start, start.translate([0, 1]), fallback);
        while (iterator.getPosition().compare(start) <= 0) {
          for (const id of iterator.getCloseScopeIds()) {
            const index = scopes.lastIndexOf(id);
            if (index !== -1) scopes.splice(index, 1);
          }
          scopes.push(...iterator.getOpenScopeIds());
          if (!iterator.moveToSuccessor()) break;
        }
        const name = this.grammar.scopeNameForScopeId(scopes.at(-1)) ?? "";
        if (
          /^(variable\.other|entity\.name)(\.|$)/.test(name) ||
          (/^\d+$/.test(newText) && /^constant\.numeric(\.|$)/.test(name))
        )
          return;
      }
    }
    // Keep only scope instances actually spanning this boundary. Delimiter
    // scopes opening at the cursor belong to the existing character to its
    // right, including the closing quote of an otherwise empty string.
    return continuous.length ? continuous : fallback;
  }

  // Ordered operations and independent cursor rows preserve the complete
  // edit journal. Batch their dirty ranges even for smaller commands.
  canBatchTextChanges(count, ordered = false, columnOfCursors = false) {
    if (ordered) return count >= 8;
    return count >= (columnOfCursors ? 64 : 128);
  }

  applyPresentationMap(coordinateMap) {
    this.cache.edit({ coordinateMap });
    for (const { start, end, target } of coordinateMap.transfers) {
      const source = new Range(start, end),
        destination = Point.fromObject(target);
      this.emitter.emit(
        "did-change-highlighting",
        new Range(destination, destination.traverse(source.getExtent())),
      );
    }
  }

  bufferDidChangeBatch(change, count, changes) {
    if (!changes) return this.bufferDidChange(change);
    if (!this.session) return;
    if (count !== changes.length) this.typingContext = null;
    this.advanceTypingContext(changes, true);
    const dirtyRanges = [];
    try {
      for (const edit of changes) this.bufferDidChange(edit, dirtyRanges);
    } finally {
      this.dirtyRanges.addAll(dirtyRanges);
    }
  }

  bufferDidFinishTransaction() {
    this.transactionIndentRequests += this.autoIndentRequests;
    this.autoIndentRequests = 0;
    this.schedule();
  }

  async settle(signal) {
    const result = await this.service.settle(this.session, signal);
    signal?.throwIfAborted();
    if (this.destroyed) return { parseError: true };
    this.publicationPending = false;
    this.receiveMetadata(result);
    return {
      ...result,
      range: result.range && Range.fromObject(result.range),
      autoIndentRequests: this.transactionIndentRequests,
    };
  }

  async atGrammarSettlement(signal) {
    signal?.throwIfAborted();
    await this.ready;
    signal?.throwIfAborted();
    return this.settle(signal);
  }

  atTransactionEnd() {
    return this.atGrammarSettlement();
  }

  hasQuery(type) {
    return Boolean(
      this.grammar.queryPaths?.[type] || this.grammar[type] || this.availableQueries?.has(type),
    );
  }

  receiveMetadata(result) {
    const previous = this.softTabsHint;
    this.availableQueries = new Set(result.queries);
    this.usedGrammarScopes = result.grammars;
    this.softTabsHint = result.softTabs;
    this.typingIndentationRules = result.typingIndentationRules;
    if (
      result.syntaxReady ||
      result.typingContext ||
      this.typingContextRevision !== result.typingContextRevision ||
      this.typingIndentationEpoch !== this.getSyntaxRequestEpoch()
    )
      this.typingContext = result.typingContext;
    this.typingContextRevision = result.typingContextRevision;
    this.usesSyntaxIndentation = result.usesSyntaxIndentation;
    this.typingIndentationEpoch = this.getSyntaxRequestEpoch();
    if (this.tokenized && previous !== this.softTabsHint) this.emitter.emit("did-tokenize");
  }

  getSoftTabsHint() {
    return this.softTabsHint;
  }

  canIndentWithoutSyntax() {
    return (
      this.usesSyntaxIndentation === false &&
      this.typingIndentationEpoch === this.getSyntaxRequestEpoch()
    );
  }

  mayIndentEditedText(range, text) {
    if (range.start.row === 0) return false;
    if (text.includes("\n")) return true;
    const source = this.buffer.getTextSnapshot();
    const first = source.lineStart(range.start.row);
    const sameRow = range.start.row === range.end.row;
    const start = source.offsetAt(range.start);
    const end =
      sameRow && range.start.column === range.end.column ? start : source.offsetAt(range.end);
    const last =
      (sameRow ? first : source.lineStart(range.end.row)) +
      this.buffer.lineLengthForRow(range.end.row);
    if (start - first + text.length + last - end > 4096) return true;
    const before = source.slice(first, start);
    const candidate = before + text + source.slice(end, last);
    if (!/^[\t ]/.test(candidate)) return false;
    if (this.typingIndentationEpoch !== this.getSyntaxRequestEpoch()) return true;
    if (this.typingContext && this.typingContextRevision === this.buffer.getTextRevision()) {
      if (
        !sameRow &&
        getTypingContext().permitsLineJoin(
          this.typingContext,
          this.service.grammars,
          range,
          before,
          text,
          candidate,
        )
      )
        return false;
      if (
        sameRow &&
        last - first <= 4096 &&
        getTypingContext().permits(
          this.typingContext,
          this.service.grammars,
          range,
          text,
          source.slice(first, last),
        )
      )
        return false;
    }
    return mayMatch(this.typingIndentationRules, candidate);
  }

  mayIndentEditedRanges(ranges, text, distinctRows) {
    if (this.typingIndentationEpoch !== this.getSyntaxRequestEpoch()) return true;
    const snapshot =
      this.typingContextRevision === this.buffer.getTextRevision() ? this.typingContext : null;
    return !getTypingContext().permitsBatch(
      snapshot,
      this.service.grammars,
      ranges,
      text,
      this.buffer,
      this.typingIndentationRules,
      distinctRows,
    );
  }

  mayIndentEditedRow(source, row) {
    if (row === 0) return false;
    const start = source.lineStart(row);
    const end = row + 1 < source.lineCount ? source.lineStart(row + 1) : source.length;
    if (end - start > 4096 || this.typingIndentationEpoch !== this.getSyntaxRequestEpoch())
      return true;
    return mayMatch(this.typingIndentationRules, source.slice(start, end));
  }

  getUsedGrammars() {
    return (this.usedGrammarScopes ?? [this.grammar.scopeName])
      .map((scope) => this.service.grammars.grammarForScopeName(scope))
      .filter(Boolean);
  }

  async analyze(module, method, params, options = {}) {
    const session = this.startSyntax(options.signal);
    if (method === "points" && module === require.resolve("../analysis/operations"))
      return this.service.request(session, "points", params, options);
    return this.service.request(session, "analyze", { module, method, params }, options);
  }

  getSyntaxNodeAtPosition() {
    throw new TypeError("Syntax nodes belong to the worker; use editor.analyzeSyntax()");
  }
  getSyntaxNodeContainingRange() {
    throw new TypeError("Syntax nodes belong to the worker; use editor.analyzeSyntax()");
  }
  getQueryCaptureGroups() {
    throw new TypeError("Syntax captures belong to the worker; use editor.analyzeSyntax()");
  }

  async builtin(method, args, { convert = (value) => value, ...options } = {}) {
    const session = this.startSyntax(options.signal);
    if (!STREAMED_BUILTINS.has(method))
      return this.service.request(session, "builtin", { method, args }, options);
    const values = [],
      entries = new Map();
    const summary = await this.service.request(
      session,
      "builtin",
      { method, args, stream: true },
      {
        ...options,
        onChunk(packet) {
          if (packet.kind === "map") {
            for (const [key, value] of packet.values) entries.set(key, convert(value));
          } else if (packet.kind === "array") {
            for (const value of packet.values) values.push(convert(value));
          } else throw new Error("Invalid syntax result packet");
        },
      },
    );
    if (!summary?.stream) return summary;
    const result = summary.stream === "map" ? entries : values;
    if ((result.size ?? result.length) !== summary.count)
      throw new Error("Incomplete syntax result stream");
    return result;
  }

  requestHighlighting(owner, ranges, schedule = true, options) {
    return requests.requestHighlighting(this, owner, ranges, schedule, options);
  }

  wantedRanges() {
    return requests.wantedRanges(this);
  }

  updateCacheAllowance(active) {
    return requests.updateCacheAllowance(this, active);
  }

  backgroundRange(stamp) {
    return requests.backgroundRange(this, stamp);
  }

  canRefresh() {
    return (
      !this.destroyed &&
      !this.error &&
      this.session != null &&
      !this.session.closed &&
      !this.service.closed &&
      !this.service.terminalError
    );
  }

  schedule() {
    if (!this.canRefresh()) return;
    if (this.timer || this.refreshPromise) return;
    this.timer = setTimeout(() => {
      this.timer = null;
      void this.refresh().catch((error) => this.failed(error));
    }, 0);
  }

  async refresh() {
    if (!this.canRefresh()) return;
    if (!this.refreshPromise) {
      this.refreshPromise = paint(this).finally(() => {
        this.refreshPromise = null;
      });
    }
    return this.refreshPromise;
  }

  buildHighlightIterator() {
    return this.buildPresentationHighlightIterator();
  }

  buildPresentationHighlightIterator() {
    const mode = this;
    let iterator;
    const seekToPosition = (position, end) => {
      const result = mode.cache.read(Point.fromObject(position), mode.buffer.clipPosition(end), [
        mode.grammar.idForScope(mode.grammar.scopeName),
      ]);
      iterator = result.iterator;
      return result.scopes;
    };
    return {
      seek(position, endRow = mode.buffer.getLastRow()) {
        return seekToPosition(position, [endRow + 1, 0]);
      },
      seekToPosition,
      getPosition: () => iterator?.getPosition() ?? Point.INFINITY,
      getOpenScopeIds: () => iterator?.getOpenScopeIds() ?? [],
      getCloseScopeIds: () => iterator?.getCloseScopeIds() ?? [],
      moveToSuccessor: () => iterator?.moveToSuccessor(),
    };
  }

  classNameForScopeId(id) {
    return this.grammar.classNameForScopeId(id);
  }
  scopeNameForScopeId(id) {
    return this.grammar.scopeNameForScopeId(id);
  }

  scopeDescriptorForPosition(position) {
    let point = this.buffer.clipPosition(Point.fromObject(position));
    if (point.column > 0 && point.column === this.buffer.lineLengthForRow(point.row))
      point = point.translate([0, -1]);
    const end = this.buffer.clipPosition(point.translate([0, 1]));
    // Synchronous UI consumers read the retained, edit-adjusted presentation.
    // Exact semantic decisions use the asynchronous scope analysis instead.
    if (!this.cache.covers(point, end))
      return new ScopeDescriptor({ scopes: [this.grammar.scopeName, "text"] });
    const result = this.cache.read(point, point.translate([0, 1]), [
      this.grammar.idForScope(this.grammar.scopeName),
    ]);
    const scopes = [...result.scopes];
    while (result.iterator.getPosition().compare(point) <= 0) {
      for (const id of result.iterator.getCloseScopeIds()) {
        const index = scopes.lastIndexOf(id);
        if (index !== -1) scopes.splice(index, 1);
      }
      scopes.push(...result.iterator.getOpenScopeIds());
      if (!result.iterator.moveToSuccessor()) break;
    }
    const names = scopes.map((id) => this.grammar.scopeNameForScopeId(id));
    if (
      !names.length &&
      !this.cache.covers(point, end, {
        revision: this.buffer.getTextRevision(),
        generation: this.session?.generation,
      })
    )
      names.push(this.grammar.scopeName, "text");
    return new ScopeDescriptor({ scopes: names });
  }

  suggestedIndentForLineAtBufferRow(...args) {
    this.autoIndentRequests++;
    return super.suggestedIndentForLineAtBufferRow(...args);
  }
  commentStringsForPosition(point) {
    return this.builtin("commentStringsForPosition", [point]);
  }
  commentStringsForRows(rows) {
    return this.builtin("comments", [rows]);
  }
  rootLanguageRangesChanged() {
    if (this.session) this.service.updateRootRanges(this.session);
    else this.dormantEpoch++;
  }
  validateGrammarQueries() {
    return this.builtin("validateGrammarQueries", []);
  }
  syntaxSelectionRanges(ranges, options = {}) {
    return this.builtin("syntaxSelections", [ranges], { ...options, convert: rangeFromData });
  }
  suggestedIndentForBufferRow(...args) {
    this.autoIndentRequests++;
    return this.builtin("suggestedIndentForBufferRow", args);
  }
  suggestedIndentForEditedBufferRow(row, ...args) {
    const first = this.buffer.getTextInRange([
      [row, 0],
      [row, 1],
    ]);
    if (row === 0 || (first !== " " && first !== "\t")) return;
    return this.builtin("suggestedIndentForEditedBufferRow", [row, ...args]);
  }
  hasPendingIndentRequests() {
    return this.autoIndentRequests > 0 || this.transactionIndentRequests > 0;
  }
  suggestedIndentForBufferRows(startRow, endRow, tabLength, options, requestOptions = {}) {
    return this.builtin(
      "suggestedIndentForBufferRows",
      [startRow, endRow, tabLength, options],
      requestOptions,
    );
  }
  async *scanSuggestedIndentation(ranges, tabLength, options = {}) {
    const { signal, isCurrent, ...parameters } = options;
    return yield* this.service.stream(
      this.startSyntax(signal),
      "indent",
      { ranges, tabLength, options: parameters },
      { signal, isCurrent },
    );
  }
  suggestedIndentForBufferRowsAtRows(...args) {
    return this.builtin("suggestedIndentForBufferRowsAtRows", args);
  }

  suggestedIndentForPastedRanges(ranges, tabLength, options = {}) {
    return this.builtin("suggestedIndentForPastedRanges", [ranges, tabLength], options);
  }

  async *scanPreparedIndentation(changes, ranges, tabLength, options) {
    return yield* this.service.scanPreparedIndentation(
      this.startSyntax(options?.signal),
      changes,
      ranges,
      tabLength,
      options,
    );
  }

  // Plan an interactive mutation against exact private syntax. The bounded
  // result covers every requested row; the editor publishes text, indentation
  // and selections together. Bulk edits use scanPreparedIndentation instead.
  async prepareInputIndentation(request) {
    return this.service.prepareInputIndentation(this.startSyntax(request.signal), request);
  }

  async getFoldRangeForRow(row, tabLength, options = {}) {
    const range = await this.builtin("getFoldRangeForRow", [row, tabLength], options);
    return range && Range.fromObject(range);
  }
  isFoldableAtRow(row) {
    return this.builtin("isFoldableAtRow", [row]);
  }
  isFoldableAtRowForRendering(row) {
    return this.folds.has(row);
  }
  async syntaxTreeScopeDescriptorForPosition(point) {
    return new ScopeDescriptor({ scopes: await this.builtin("syntaxScopes", [point]) });
  }
  async bufferRangeForScopeAtPosition(selector, point) {
    const range = await this.builtin("bufferRangeForScopeAtPosition", [selector, point]);
    return range && Range.fromObject(range);
  }
  async tokenForPosition(point) {
    const Token = require("../token");
    return new Token(await this.builtin("token", [point]));
  }
  getFoldableRanges(tabLength, options = {}) {
    return this.builtin("getFoldableRanges", [tabLength], { ...options, convert: rangeFromData });
  }
  getFoldableRangesAtIndentLevel(level, tabLength, options = {}) {
    return this.builtin("getFoldableRangesAtIndentLevel", [level, tabLength], {
      ...options,
      convert: rangeFromData,
    });
  }
  async getFoldableRangeContainingPoint(point, tabLength, options = {}) {
    const range = await this.builtin(
      "getFoldableRangeContainingPoint",
      [point, tabLength],
      options,
    );
    return range && Range.fromObject(range);
  }
  async getRangeForSyntaxNodeContainingRange(...args) {
    const range = await this.builtin("getRangeForSyntaxNodeContainingRange", args);
    return range && Range.fromObject(range);
  }

  destroy() {
    if (this.destroyed) return;
    this.destroyed = true;
    clearTimeout(this.timer);
    this.timer = null;
    clearTimeout(this.warmupTimer);
    this.warmupTimer = null;
    this.onDeferredStart = null;
    completeCleanup(
      [
        () => this.dormantPathSubscription?.dispose(),
        () => this.focusSubscription?.dispose(),
        () => this.refreshController?.abort(),
        () => {
          if (this.session) this.service.release(this.session);
        },
        () => this.paintRetries.clear(),
        () => this.requests.clear(),
        () => this.cache.clear(),
        () => this.folds.clear(),
        () => this.dirtyRanges.clear(),
        () => super.destroy(),
      ],
      "Unable to release all worker language mode resources",
    );
  }
}

module.exports = TreeSitterWorkerLanguageMode;
