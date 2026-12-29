const path = require("node:path");
const resourceRoot = require("../../platform/resource-root");
const fs = require("node:fs");
const SyntaxWorkerConfig = require("./host/config");
const SelectorStore = require("@lumine-code/selector-store");
const GrammarRegistry = require("../grammar-registry");
const TreeSitterGrammar = require("../tree-sitter/grammar");
const TreeSitterLanguageMode = require("../tree-sitter/language-mode");
const FoldResolver = require("../tree-sitter/fold-resolver");
const { QueryBudgetExceeded } = require("../tree-sitter/query/query-budget");
const runtime = require("../tree-sitter/runtime");
const { paintTile } = require("../painting/paint-policy");
const { windowTile, rangeKey } = require("../painting/paint-window");
const SyntaxPreview = require("./host/preview");
const { CompositeDisposable, Emitter } = require("@lumine-code/event-kit");
const { serialize } = require("../analysis/context");
const { PAINT_PACKET_EVENTS, PAINT_TILE_ROWS } = require("./protocol");
const Point = require("../../text/point");
const Range = require("../../text/range");
const { aborted, waitFor } = require("./host/request");
const { FOLD_BUILTINS } = require("./host/analysis");
const { openSession, initializeSession, INPUT_PARSE_PRIORITY } = require("./host/sessions");
const { editDocument, appendDocument, receiveEdit } = require("./host/edits");
const { validateInput, prepareCandidate } = require("./host/indentation");
const lineMoveIndent = require("./host/line-move-indent");
const preparedMove = require("../tree-sitter/input/prepared-move");
const runQuery = require("./host/query");
const OPTIONAL_PAINT_BUDGET_MS = 8;
const PAINT_SCAN_SLICE_MS = 4;
const UNKNOWN_CONFIGURATION_CHANGE = [{ keyPath: null, scopeSelector: null, source: null }];

class SyntaxWorkerHost {
  constructor({ notify = () => {} } = {}) {
    this.notify = notify;
    this.runtimeSubscription = runtime.onDidFail((failure) => {
      this.notify({ event: "runtime-failure", failure });
    });
    this.config = new SyntaxWorkerConfig();
    this.sessions = new Map();
    this.modules = [];
    this.moduleConfigurationKeys = new Set();
    this.configurationJobs = new Set();
    this.watches = new Map();
    this.nextWatch = 0;
    this.environmentVersion = 0;
    this.environmentReady = Promise.resolve();
    this.grammars = new GrammarRegistry({
      config: this.config,
      isDevMode: () => this.devMode,
      isSpecMode: () => this.specMode,
      getActiveBuffer: () => this.sessions.get(this.activeSession)?.buffer,
      fileWatchClient: {
        watchFile: (file) => this.watchFile(file),
      },
      notificationManager: {
        addError: (message, options) =>
          this.notify({ event: "notification", level: "error", message, options }),
        addSuccess: (message, options) =>
          this.notify({ event: "notification", level: "success", message, options }),
      },
    });
    this.previews = new SyntaxPreview({ grammars: this.grammars, config: this.config });
  }

  watchFile(file) {
    const id = ++this.nextWatch;
    const emitter = new Emitter();
    let resolve, reject;
    const ready = new Promise((a, b) => {
      resolve = a;
      reject = b;
    });
    const watch = { emitter, resolve, reject };
    this.watches.set(id, watch);
    this.notify({ event: "watch", id, file });
    return {
      ready,
      onDidChange: (callback) => emitter.on("change", callback),
      onDidInvalidate: (callback) => emitter.on("invalidate", callback),
      onDidError: (callback) => emitter.on("error", callback),
      dispose: () => {
        if (!this.watches.delete(id)) return;
        resolve();
        emitter.dispose();
        this.notify({ event: "unwatch", id });
      },
    };
  }

  control(message) {
    const watch = this.watches.get(message.watch);
    if (message.operation === "watch-ready") watch?.resolve();
    else if (message.operation === "watch-error") {
      const error = new Error(message.message);
      watch?.reject(error);
      watch?.emitter.emit("error", error);
    } else if (message.operation === "watch-event") {
      for (const session of this.sessions.values()) this.abortJobs(session);
      watch?.emitter.emit(message.kind, message.events);
    } else if (message.operation === "unload-module") {
      for (const session of this.sessions.values()) this.abortJobs(session);
      this.clearPackageModules(message.path);
    } else if (message.operation === "focus") this.activeSession = message.session;
    else if (message.operation === "release") this.closeSession(message.session);
  }

  clearPackageModules(root) {
    if (typeof root !== "string" || !path.isAbsolute(root))
      throw new TypeError("Invalid syntax package path");
    try {
      root = fs.realpathSync(root);
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
      root = path.resolve(root);
    }
    if (typeof root !== "string" || !path.isAbsolute(root) || path.resolve(root) === resourceRoot)
      throw new TypeError("Invalid syntax package path");
    const removed = new Set();
    for (const file of Object.keys(require.cache)) {
      const relative = path.relative(root, file);
      if (
        !relative.startsWith(`..${path.sep}`) &&
        relative !== ".." &&
        !path.isAbsolute(relative) &&
        !relative.split(path.sep).includes("node_modules")
      ) {
        removed.add(require.cache[file]);
        delete require.cache[file];
      }
    }
    for (const module of Object.values(require.cache))
      module.children = module.children.filter((child) => !removed.has(child));
  }

  updateConfiguration(configuration, changes = UNKNOWN_CONFIGURATION_CHANGE) {
    this.config.schema = configuration.schema;
    this.config.defaultSettings = configuration.values;
    const store = new SelectorStore();
    for (const entry of configuration.scoped)
      store.addProperties(
        entry.source,
        { [entry.selector]: entry.properties },
        { priority: entry.priority },
      );
    this.config.scopedSettingsStore = store;
    this.config.resolvedScopedSettingsStore = null;
    this.config.transact(() => {
      for (const change of changes) this.config.emitChangeEvent(change);
    });
  }

  configure({ version, configuration, changes }) {
    if (!changes?.length) changes = UNKNOWN_CONFIGURATION_CHANGE;
    const event = SyntaxWorkerConfig.changeEventForRecords(changes);
    for (const controller of this.configurationJobs) controller.abort(aborted());

    // A factory can register a different set of injection points. Recreate
    // registrations in their original order when one of its inputs changes.
    for (const key of this.moduleConfigurationKeys) {
      if (event.affectsConfiguration(key))
        return this.updateEnvironment(
          { ...this.environment, version, configuration, changes },
          true,
        );
    }

    // Each mode observes the batch through its resolver. Its epoch also
    // records topology changes made by a module's configuration listener.
    const previous = [...this.sessions.values()].map((session) => {
      const { mode } = session;
      const preview = this.previews.entries.get(session.id)?.mode;
      return {
        session,
        preview,
        previewEpoch: preview?.getSyntaxRequestEpoch(),
        rebuild: mode?.callbackConfigurationChanged(event),
        epoch: mode?.getSyntaxRequestEpoch(),
      };
    });
    this.updateConfiguration(configuration, changes);

    const unknown = changes.some(
      ({ keyPath, scopeSelector }) => keyPath == null && scopeSelector == null,
    );
    const stale = new Map();
    for (const { session, preview, previewEpoch, rebuild, epoch } of previous) {
      if (
        unknown ||
        rebuild ||
        session.mode?.getSyntaxRequestEpoch() !== epoch ||
        preview?.getSyntaxRequestEpoch() !== previewEpoch ||
        preview?.callbackConfigurationChanged(event)
      ) {
        const owner = session.parent ? this.sessions.get(session.parent) : session;
        if (owner) stale.set(owner, stale.get(owner) || (owner === session && rebuild));
      }
    }
    for (const [session, rebuild] of stale) {
      this.previews.release(session);
      if (rebuild) {
        this.invalidate(session, true);
        this.installMode(session);
      } else this.abortJobs(session, true);
    }
    return version;
  }

  updateEnvironment(data, configurationChanged = false) {
    const { configuration, changes, version, warmPath, ...environment } = data;
    this.environment = environment;
    this.environmentVersion = version;
    this.devMode = data.devMode;
    this.specMode = data.specMode;
    for (const session of this.sessions.values()) {
      this.previews.release(session);
      this.invalidate(session, configurationChanged);
    }
    for (const module of this.modules.splice(0)) module.dispose?.();
    this.moduleConfigurationKeys.clear();
    for (const grammar of this.grammars.getGrammars()) {
      this.grammars.removeGrammar(grammar);
      grammar.destroy?.();
    }
    this.updateConfiguration(configuration, changes);
    for (const { file, definition } of data.grammars) {
      const grammar = new TreeSitterGrammar(this.grammars, file, definition);
      grammar.subscriptions.add(
        grammar.onDidChangeQuery(({ filePath, queryType }) =>
          this.notify({
            event: "query-changed",
            scopeName: grammar.scopeName,
            filePath,
            queryType,
          }),
        ),
      );
      this.grammars.addGrammar(grammar);
    }
    for (const descriptor of data.modules ?? []) {
      this.modules.push(
        this.config.readForSyntax(this.moduleConfigurationKeys, () =>
          this.grammars.registerSyntaxModule(descriptor.path, {
            method: descriptor.method,
            args: descriptor.args ?? [],
          }),
        ),
      );
    }
    for (const session of this.sessions.values())
      if (session.initialized) this.installMode(session);
    if (warmPath && !this.sessions.size) void this.warmGrammar(warmPath);
    return version;
  }

  async warmGrammar(filePath) {
    try {
      // Speculate only on a filename. Real selection still uses the buffer.
      const grammar = this.grammars.selectGrammar(filePath, "");
      if (grammar?.type !== "tree-sitter") return;
      await grammar.getLanguage();
      await Promise.all([grammar.getQuery("highlightsQuery"), grammar.getQuery("injectionsQuery")]);
    } catch {
      // The eventual session owns diagnostics for the grammar it actually uses.
    }
  }

  invalidate(session, configuration) {
    this.abortJobs(session, configuration);
    session.subscriptions?.dispose();
  }

  abortJobs(session, configuration = false) {
    lineMoveIndent.forget(this, session);
    preparedMove.discard(session.mode);
    for (const id of session.forks ?? []) this.closeSession(id);
    session.generation++;
    session.metadataDirty = true;
    session.tabStyleReady = false;
    for (const controller of session.jobs) controller.abort(aborted());
    this.notify({
      event: "invalidate",
      session: session.id,
      generation: session.generation,
      configuration,
    });
  }

  installMode(session) {
    return runtime.run(this.contextFor(session, "initialize"), () =>
      this.installModeCurrent(session),
    );
  }

  installModeCurrent(session) {
    const grammar = this.grammars.grammarForScopeName(session.scopeName);
    if (!grammar || grammar.type !== "tree-sitter")
      throw new Error(`Unavailable grammar: ${session.scopeName}`);
    const mode = new TreeSitterLanguageMode({
      buffer: session.buffer,
      grammar,
      config: this.config,
      grammars: this.grammars,
      reportFailure: (error) => {
        if (this.sessions.get(session.id) === session && session.mode === mode)
          this.failSession(session, error);
      },
      initialSyntaxSnapshot: session.initialSyntaxSnapshot,
      initialMoveInput: session.initialMoveInput,
      initialSyntaxChanges: session.initialSyntaxChanges,
      parsePriority: session.purpose === "input" ? INPUT_PARSE_PRIORITY : undefined,
      indentationOnly: Boolean(session.parent),
      indentationRanges: session.indentationRanges,
      editedIndentationRows: session.editedIndentationRows,
      scopedPresentation: !session.parent,
    });
    session.initialSyntaxSnapshot = null;
    session.initialMoveInput = null;
    session.initialSyntaxChanges = null;
    session.captureInitialChanges?.dispose();
    // The renderer owns presentation windows. Semantic work must not also
    // prepare an unused default viewport at the beginning of every document.
    mode.requestHighlighting(this, []);
    session.mode = mode;
    session.metadata = null;
    session.scopedPaint = null;
    session.tabStyleReady = false;
    session.buffer.setLanguageMode(mode);
    session.subscriptions = new CompositeDisposable(
      mode.onDidChangeHighlighting((range) => {
        if (!mode.publicationPending) this.previews.release(session);
        if (range.start.row <= 1000) session.tabStyleReady = false;
        const scoped = session.scopedPaint;
        this.notify({
          event: "highlight",
          session: session.id,
          revision: session.revision,
          generation: session.generation,
          range: range.serialize(),
          reconciled:
            mode.publishingHighlightRanges &&
            scoped?.revision === session.revision &&
            scoped?.generation === session.generation &&
            scoped.epoch === mode.getSyntaxRequestEpoch(),
        });
      }),
      mode.onDidTokenize(() =>
        this.notify({ event: "tokenize", session: session.id, generation: session.generation }),
      ),
      mode.onDidUseInjectionGrammar((grammar) => {
        session.metadataDirty = true;
        this.notify({
          event: "injection",
          session: session.id,
          scopeName: grammar.scopeName,
        });
      }),
    );
    void mode.ready.catch((error) => {
      if (this.sessions.get(session.id) === session && session.mode === mode)
        this.failSession(session, error);
    });
  }

  contextFor(session, operation) {
    return (
      session && {
        session: session.id,
        scopeName: session.scopeName,
        revision: session.revision,
        bufferLength: session.buffer.getLength(),
        operation,
      }
    );
  }

  failSession(session, error) {
    if (runtime.failure) {
      runtime.observe(error, this.contextFor(session, "parse"));
      return;
    }
    if (session.failure || error.name === "AbortError") return;
    session.failure = true;
    session.failureError = error;
    this.notify({
      event: "failure",
      session: session.id,
      failure: {
        ...this.contextFor(session, "parse"),
        code: error.code === "ERR_SYNTAX_QUERY_BUDGET" ? "query-budget" : "analysis-failure",
        reason: error.reason,
        fatal: false,
        message: error.message,
        stack: error.stack,
        ...error.failure,
      },
    });
    this.closeSession(session.id);
  }

  closeSession(id) {
    const session = this.sessions.get(id);
    if (!session) return;
    this.sessions.delete(id);
    session.releaseInputPriority?.();
    session.releaseInputPriority = null;
    this.sessions.get(session.parent)?.forks?.delete(id);
    session.captureInitialChanges?.dispose();
    session.inputSnapshot?.destroy();
    session.inputBaseline = null;
    session.initialMoveInput = null;
    session.inputChanges = null;
    session.forkBase = null;
    session.initialSyntaxSnapshot?.close();
    session.pendingEdit?.reject(aborted("Syntax document was closed"));
    this.previews.release(session);
    this.invalidate(session);
    session.buffer.destroy();
    // Removing a root policy from a live mode schedules an unrestricted parse.
    // End the candidate's syntax lifetime before releasing that registration.
    session.rootRanges?.dispose();
    if (runtime.releaseSession(id)) this.notify({ event: "recycle-requested" });
  }

  async dispatch(operation, data, { signal, emit } = {}) {
    const session = this.sessions.get(data.session);
    try {
      const run = () =>
        runtime.run(this.contextFor(this.sessions.get(data.session), operation), () =>
          this.dispatchOperation(operation, data, { signal, emit }),
        );
      return await (operation === "input-indent" ? this.withInputPriority(run) : run());
    } catch (error) {
      if (session?.parent && session.failureError && !signal?.aborted)
        throw Object.assign(
          new Error("Unable to prepare input indentation", {
            cause: session.failureError,
          }),
          {
            code: "ERR_SYNTAX_INPUT",
            reason:
              session.failureError.failure?.code ?? session.failureError.code ?? "analysis-failure",
          },
        );
      if (error.code === "ERR_SYNTAX_QUERY_BUDGET") {
        if (
          operation === "builtin" &&
          FOLD_BUILTINS.has(data.method) &&
          error.reason !== "cancelled"
        )
          throw error;
        const unavailable = aborted("Syntax query exceeded its resource budget");
        unavailable.code = error.code;
        unavailable.reason = error.reason;
        throw unavailable;
      }
      throw error;
    }
  }

  acquireInputPriority() {
    if (this.closed) throw aborted("Syntax worker was closed");
    if (!this.inputBarrier) {
      let resolve;
      const promise = new Promise((done) => {
        resolve = done;
      });
      this.inputBarrier = { promise, resolve, count: 0 };
    }
    const barrier = this.inputBarrier;
    clearImmediate(barrier.wake);
    barrier.wake = null;
    barrier.count++;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      if (--barrier.count === 0 && this.inputBarrier === barrier) {
        // Deliver the input reply before waking optional presentation. A new
        // input may join this barrier before the next task; do not release it.
        barrier.wake = setImmediate(() => {
          if (barrier.count || this.inputBarrier !== barrier) return;
          this.inputBarrier = null;
          barrier.resolve();
        });
      }
    };
  }

  async withInputPriority(callback) {
    const release = this.acquireInputPriority();
    try {
      return await callback();
    } finally {
      release();
    }
  }

  waitForInput(current, signal) {
    if (this.closed) throw aborted("Syntax worker was closed");
    current?.();
    const barrier = this.inputBarrier;
    if (!barrier) return null;
    return waitFor(barrier.promise, signal).then(() => this.waitForInput(current, signal));
  }

  async yieldForInput(current, signal) {
    await new Promise(setImmediate);
    const input = this.waitForInput(current, signal);
    if (input) await input;
    current?.();
  }

  async dispatchOperation(operation, data, { signal, emit } = {}) {
    if (operation === "environment" || operation === "configure") {
      this.environmentReady = this.environmentReady
        .catch(() => {})
        .then(() =>
          operation === "environment" ? this.updateEnvironment(data) : this.configure(data),
        );
      return waitFor(this.environmentReady, signal);
    }
    await waitFor(this.environmentReady, signal);
    signal?.throwIfAborted();
    if (operation === "open") return openSession(this, data);
    const session = this.sessions.get(data.session);
    if (!session) throw aborted("Syntax document was closed");
    // A view can be cancelled after the colors arrive and resume with
    // prefetch only. Keep the primary rows independent of the paint stream.
    if ((operation === "view" || operation === "settle") && data.revision === session.revision) {
      const rows = data.typingRows;
      session.typingRows =
        Array.isArray(rows) &&
        rows.length === 2 &&
        rows.every(Number.isSafeInteger) &&
        rows[0] >= 0 &&
        rows[1] >= rows[0] &&
        rows[1] - rows[0] < PAINT_TILE_ROWS
          ? rows
          : undefined;
    }
    if (operation === "input-indent") validateInput(data);
    if ((operation === "prepared-indent" || operation === "input-indent") && data.target != null)
      return prepareCandidate(this, session, operation, data, { signal, emit });
    if (operation.startsWith("edit-")) return receiveEdit(this, session, operation, data);
    const { buffer } = session;
    if (operation === "path") {
      buffer.getPath = () => data.path;
      this.abortJobs(session);
      return;
    }
    if (operation === "root-ranges") {
      this.abortJobs(session);
      const previous = session.rootRanges;
      session.rootRanges = data.descriptor
        ? this.grammars.setRootLanguageRanges(buffer, data.descriptor)
        : null;
      previous?.dispose();
      return;
    }
    if (operation === "append") return appendDocument(session, data);
    if (operation === "initialize") return initializeSession(this, session, data, signal);
    if (operation === "edit") return editDocument(this, session, data);
    if (operation === "close") {
      this.closeSession(data.session);
      return;
    }
    if (session.pendingEdit) await waitFor(session.pendingEdit.ready, signal);
    return runQuery(this, session, operation, data, { signal, emit });
  }

  metadata(session) {
    const { mode, buffer } = session;
    if (mode.publicationPending) return { syntaxReady: false };
    const count = mode.injectionsMarkerLayer.getMarkerCount();
    if (!session.metadata || session.metadataDirty || session.metadata.count !== count) {
      const grammars = new Set(),
        queries = new Set();
      for (const layer of mode.getAllLanguageLayers()) {
        if (!layer) continue;
        grammars.add(layer.grammar.scopeName);
        for (const type of Object.keys(layer.grammar.queryPaths ?? {}))
          if (type.endsWith("Query")) queries.add(type);
      }
      session.metadata = { count, grammars: [...grammars], queries: [...queries] };
      session.metadataDirty = false;
    }
    if (!session.tabStyleReady) {
      session.softTabs = undefined;
      const source = buffer.getTextSnapshot();
      for (let row = 0, end = Math.min(1000, buffer.getLastRow()); row <= end; row++) {
        const first = source.slice(source.lineStart(row), source.lineStart(row) + 1);
        if (first !== " " && first !== "\t") continue;
        try {
          if (mode.isRowCommented(row)) continue;
        } catch (error) {
          if (error.code !== "ERR_SYNTAX_QUERY_BUDGET") throw error;
          break;
        }
        session.softTabs = first === " ";
        break;
      }
      session.tabStyleReady = true;
    }
    return {
      queries: session.metadata.queries,
      grammars: session.metadata.grammars,
      softTabs: session.softTabs,
      syntaxReady: !mode.publicationPending,
      typingIndentationRules: require("../indentation/typing-rules").forMode(mode),
      typingContext: require("../analysis/typing-context").capture(mode, session.typingRows),
      typingContextRevision: session.revision,
      usesSyntaxIndentation: require("../indentation/typing-rules").usesSyntaxIndentation(mode),
    };
  }

  async waitForViewSyntax(session, range, signal, optional = false) {
    const { mode } = session;
    try {
      const transaction = await waitFor(
        mode.waitForHighlightRange
          ? mode.waitForHighlightRange(range, signal, optional)
          : mode.atGrammarSettlement(),
        signal,
      );
      const error = transaction.parseError ?? mode.lastTransactionParseError;
      if (error) throw error;
      if (mode.publicationPending && !optional) {
        const scoped = session.scopedPaint;
        if (scoped?.revision !== session.revision || scoped?.generation !== session.generation) {
          session.scopedPaint = {
            revision: session.revision,
            generation: session.generation,
            epoch: mode.getSyntaxRequestEpoch(),
          };
        }
      }
      return transaction;
    } catch (error) {
      this.failSession(session, error);
      throw error;
    }
  }

  async preparePaintTile(session, tile, optional, current, signal) {
    const { buffer, mode } = session;
    const options = { presentation: true };
    if (mode.waitForHighlightRange) {
      await this.waitForViewSyntax(session, new Range(tile.start, tile.end), signal, optional);
      const input = this.waitForInput(current, signal);
      if (input) await input;
      options.allowPending = true;
    }
    if (tile.window) options.endPosition = tile.end;
    if (optional) options.timeBudgetMs = OPTIONAL_PAINT_BUDGET_MS;
    for (let retries = 0; ; retries++) {
      const iterator = mode.buildHighlightIterator(options);
      const scopes = runtime.run(this.contextFor(session, "paint-query"), () =>
        iterator.seek(tile.start, tile.endRow),
      );
      if (iterator.limitedReason !== "timeout" || (!optional && retries > 0))
        return { tile, iterator, scopes: [...scopes] };
      if (optional) {
        // Refine optional work on row boundaries against the same full tree.
        // Leave a stubborn range uncovered for the foreground budget.
        if (tile.window || tile.start.row === tile.endRow) return null;
        const middle = Math.floor((tile.start.row + tile.endRow) / 2);
        tile = paintTile(buffer, tile.start.row, middle);
      }
      await this.yieldForInput(current, signal);
    }
  }

  async view(
    session,
    ranges,
    emit,
    current,
    follow = false,
    presentation,
    signal,
    optional = false,
  ) {
    const { buffer, mode } = session;
    const tiles = [],
      names = new Map();
    const pending = ranges.map((range) => ({ range, origin: range, optional }));
    const deferredFolds = new Map();
    let optionalPaintPaused = false;
    while (pending.length) {
      const input = this.waitForInput(current, signal);
      if (input) await input;
      const work = pending.shift();
      const { range, origin, optional } = work;
      const isWindow = !Array.isArray(range);
      const tile = isWindow ? windowTile(buffer, range) : paintTile(buffer, ...range);
      if (!tile) continue;
      const prepared = await this.preparePaintTile(session, tile, optional, current, signal);
      current?.();
      if (!prepared) {
        optionalPaintPaused = true;
        break;
      }
      const {
        iterator,
        scopes,
        tile: { start, end, endRow },
      } = prepared;
      const first = start.row;
      const last = isWindow ? endRow : range[1];
      const events = [],
        folds = [];
      for (const id of scopes) names.set(id, mode.scopeNameForScopeId(id));
      const quality = iterator.limitedReason ? "limited" : "exact";
      const window = isWindow;
      let header = { start, end, scopes, quality, reason: iterator.limitedReason, window };
      let scanDeadline;
      let scanned = 0;
      while (iterator.getPosition().compare(end) < 0) {
        scanDeadline ??= performance.now() + PAINT_SCAN_SLICE_MS;
        const open = [...iterator.getOpenScopeIds()],
          close = [...iterator.getCloseScopeIds()];
        events.push({ position: iterator.getPosition(), open, close });
        for (const id of [...open, ...close]) names.set(id, mode.scopeNameForScopeId(id));
        iterator.moveToSuccessor();
        if (emit && events.length >= PAINT_PACKET_EVENTS) {
          await emit(serialize({ ...header, kind: "events", events, names: [...names] }));
          header = null;
          events.length = 0;
          names.clear();
          const input = this.waitForInput(current, signal);
          if (input) await input;
          current?.();
          scanDeadline = performance.now() + PAINT_SCAN_SLICE_MS;
        } else if ((++scanned & 63) === 0 && performance.now() >= scanDeadline) {
          await this.yieldForInput(current, signal);
          scanDeadline = performance.now() + PAINT_SCAN_SLICE_MS;
        }
      }
      // Publish the complete color tile before folds. Fold lookup can compile
      // a query and visit ancestors; it must not delay the text's first paint.
      // Compute it while the existing color acknowledgement is in flight, so
      // the split adds no second acknowledgement round trip.
      const acknowledgement = emit?.(
        serialize({ ...header, kind: "end", events, folds: [], names: [...names] }),
      );
      if (acknowledgement) void Promise.resolve(acknowledgement).catch(() => {});
      if (quality === "exact" && mode.publicationPending) {
        if (emit) for (let row = first; row <= endRow; row++) deferredFolds.set(row, folds);
      } else if (quality === "exact") {
        let deadline = performance.now() + 4;
        for (let row = first; row <= endRow; row++) {
          try {
            folds.push([row, mode.getFoldRangeForRow(row, 4, { localOnly: true })]);
            deferredFolds.delete(row);
          } catch (error) {
            if (error.code !== "ERR_SYNTAX_QUERY_BUDGET") throw error;
            if (FoldResolver.needsRangeCollection(error)) {
              deferredFolds.set(row, folds);
            } else {
              // A preempted local query must not strand the rest of the
              // gutter. Give it one deferred pass, preserving the color tile
              // and any local folds already computed. Structural limits stand.
              if (error instanceof QueryBudgetExceeded && error.reason === "timeout") {
                for (let pending = row; pending <= endRow; pending++)
                  deferredFolds.set(pending, folds);
              } else if (emit) {
                // A failed pass cannot confirm retained gutter hints.
                for (let pending = row; pending <= endRow; pending++)
                  if (!deferredFolds.has(pending)) folds.push([pending, null]);
              }
              break;
            }
          }
          if (row < endRow && performance.now() >= deadline) {
            await this.yieldForInput(current, signal);
            deadline = performance.now() + 4;
          }
        }
      }
      if (emit) {
        current?.();
        this.publishPaintFolds(session, presentation, folds);
        const next = await acknowledgement;
        names.clear();
        current?.();
        if (follow) {
          if (next?.range) {
            const same = rangeKey(next.range) === rangeKey(origin);
            if (same && endRow < last)
              pending.unshift({
                ...work,
                range: [endRow + 1, last],
                optional: Boolean(next.optional),
              });
            else if (!same)
              pending.unshift({
                range: next.range,
                origin: next.range,
                optional: Boolean(next.optional),
              });
          }
        } else if (endRow < last) pending.unshift({ ...work, range: [endRow + 1, last] });
      } else {
        tiles.push({
          start,
          end,
          scopes,
          events,
          folds,
          quality,
          reason: iterator.limitedReason,
          window,
        });
        if (endRow < last) pending.unshift({ ...work, range: [endRow + 1, last] });
      }
    }
    if (deferredFolds.size) {
      current?.();
      if (emit) this.scheduleDeferredPaintFolds(session, presentation, deferredFolds);
      else await this.resolveDeferredPaintFolds(mode, deferredFolds, current, signal);
    }
    const value = emit ? this.metadata(session) : { tiles, scopes: [...names] };
    return optionalPaintPaused ? { ...value, optionalPaintPaused: true } : value;
  }

  publishPaintFolds(session, presentation, folds, deferred = false) {
    if (!folds.length) return;
    this.notify(
      serialize({
        event: "paint-folds",
        session: session.id,
        revision: session.revision,
        generation: session.generation,
        presentation,
        folds,
        deferred,
      }),
    );
  }

  scheduleDeferredPaintFolds(session, presentation, rows) {
    const { mode, generation, revision } = session;
    const epoch = mode.getSyntaxRequestEpoch?.();
    const previous = session.deferredPaintFolds;
    if (
      previous &&
      previous.presentation === presentation &&
      previous.epoch === epoch &&
      !previous.controller.signal.aborted
    ) {
      for (const [row, folds] of rows) previous.rows.set(row, folds);
      return;
    }
    previous?.controller.abort(aborted());
    const controller = new AbortController();
    const { signal } = controller;
    const job = { presentation, epoch, controller, rows };
    session.deferredPaintFolds = job;
    session.jobs.add(controller);
    const current = () => {
      signal.throwIfAborted();
      if (
        session.generation !== generation ||
        session.revision !== revision ||
        session.mode !== mode ||
        mode.getSyntaxRequestEpoch?.() !== epoch
      )
        throw aborted();
    };
    const publish = (folds) => {
      current();
      this.publishPaintFolds(session, presentation, folds, true);
    };
    // The paint RPC can return before this lookup finishes, so a new viewport
    // can paint immediately. Edits cancel this work with the other session jobs.
    void runtime
      .run(this.contextFor(session, "paint-folds"), () =>
        this.resolveDeferredPaintFolds(mode, rows, current, signal, publish),
      )
      .catch((error) => this.failSession(session, error))
      .finally(() => {
        session.jobs.delete(controller);
        if (session.deferredPaintFolds === job) session.deferredPaintFolds = null;
      });
  }

  async resolveDeferredPaintFolds(mode, rows, current, signal, publish) {
    const options = { signal, yieldTurn: () => this.yieldForInput(current, signal) };
    if (mode.publicationPending) {
      const { parseError } = await waitFor(mode.atGrammarSettlement(), signal);
      if (parseError) throw parseError;
    }
    await options.yieldTurn();
    const results = [];
    let exhausted = false;
    for (const [row, folds] of rows) {
      let fold = null;
      try {
        if (!exhausted) fold = await mode.getWorkerFoldRangeForRow(row, options);
      } catch (error) {
        if (error.code !== "ERR_SYNTAX_QUERY_BUDGET") throw error;
        // An exact fold that still exceeds a budget stays unavailable. The
        // renderer needs an explicit answer for old hints still on screen.
        if (!publish) break;
        exhausted = true;
      }
      const target = publish ? results : folds;
      target.push([row, fold]);
      if (publish && results.length === 256) {
        publish(results);
        results.length = 0;
        await options.yieldTurn();
      }
    }
    publish?.(results);
  }

  async previewView(session, range, emit, current, signal) {
    if (!emit) return null;
    const pendingInput = this.waitForInput(current, signal);
    if (pendingInput) await pendingInput;
    const [startRow, endRow] = range;
    const preview = await this.previews.get(
      session,
      { startRow, endRow },
      {
        signal,
        prefix: true,
        context: () => this.contextFor(session, "preview"),
      },
    );
    const input = this.waitForInput(current, signal);
    if (input) await input;
    current();
    if (!preview || session.mode?.publicationPending === false) return null;
    try {
      const localStart = new Point(startRow - preview.startRow, 0);
      const localEndRow = Math.min(endRow - preview.startRow, preview.buffer.getLastRow());
      const iterator = preview.mode.buildHighlightIterator({ presentation: true });
      const scopes = [
        ...runtime.run(this.contextFor(session, "preview-paint"), () =>
          iterator.seek(localStart, localEndRow),
        ),
      ];
      // A bounded query can stop inside the preview's source window. Its
      // missing captures are unknown, not evidence that the suffix is plain
      // text. Wait for the real document instead of caching that false paint.
      if (iterator.limitedReason) return null;
      const names = new Map(scopes.map((id) => [id, preview.mode.scopeNameForScopeId(id)]));
      const end = Point.fromObject(preview.requestedEnd);
      let header = {
        start: Point.fromObject(preview.requestedStart),
        end,
        scopes,
        quality: "provisional",
        reason: iterator.limitedReason ?? (preview.limited ? "source-window" : null),
      };
      const events = [];
      while (iterator.getPosition().row <= localEndRow) {
        const position = iterator.getPosition().translate([preview.startRow, 0]);
        if (position.compare(end) > 0) break;
        const open = [...iterator.getOpenScopeIds()],
          close = [...iterator.getCloseScopeIds()];
        events.push({ position, open, close });
        for (const id of [...open, ...close]) names.set(id, preview.mode.scopeNameForScopeId(id));
        iterator.moveToSuccessor();
        if (events.length >= PAINT_PACKET_EVENTS) {
          await emit(serialize({ ...header, kind: "events", events, names: [...names] }));
          header = null;
          events.length = 0;
          names.clear();
          const input = this.waitForInput(current, signal);
          if (input) await input;
          current();
          if (session.mode?.publicationPending === false)
            throw aborted("Exact syntax superseded the preview");
        }
      }
      current();
      if (session.mode?.publicationPending === false) return null;
      await emit(serialize({ ...header, kind: "end", events, folds: [], names: [...names] }));
      current();
      if (session.mode?.publicationPending === false) return null;
      return { queries: [], grammars: [session.scopeName], syntaxReady: false };
    } catch (error) {
      if (
        runtime.failure ||
        error instanceof WebAssembly.RuntimeError ||
        error.name === "AbortError"
      )
        throw error;
      // Provisional presentation is optional. Its failure cannot disable the
      // real document or replace a valid grammar/query with a fallback.
      this.previews.release(session);
      return null;
    }
  }

  close() {
    this.closed = true;
    if (this.inputBarrier) {
      clearImmediate(this.inputBarrier.wake);
      this.inputBarrier.resolve();
      this.inputBarrier = null;
    }
    this.runtimeSubscription.dispose();
    this.previews.dispose();
    for (const id of [...this.sessions.keys()]) this.closeSession(id);
    for (const module of this.modules.splice(0)) module.dispose?.();
    for (const grammar of this.grammars.getGrammars()) grammar.destroy?.();
    this.grammars.clear();
  }
}

module.exports = SyntaxWorkerHost;
