const CSON = require("@lumine-code/season");
const { Disposable, CompositeDisposable, Emitter } = require("@lumine-code/event-kit");
const TreeSitterGrammar = require("./tree-sitter/grammar");
const NullLanguageMode = require("./null-language-mode");
const NullGrammar = require("./null-grammar");
const DocumentSyntaxPolicy = require("./document-syntax-policy");
const SuspendedSyntaxLanguageMode = require("./suspended-syntax-language-mode");
const GrammarSelection = require("./grammar-selection");
const ScopeConfigCache = require("./scopes/scope-config-cache");
const path = require("path");
const Point = require("../text/point");
const Range = require("../text/range");
const {
  appendLifecycleError,
  captureLifecycleError,
  throwLifecycleErrors,
} = require("../base/lifecycle-errors");

/**
 * @public
 * @status extended
 *
 * This class holds the grammars used for tokenizing.
 *
 * An instance of this class is always available as the `lumine.grammars` global.
 */
module.exports = class GrammarRegistry {
  constructor({
    config,
    fileWatchClient,
    notificationManager,
    syntaxExecution = "inline",
    isDevMode = () => false,
    isSpecMode = () => false,
    getActiveBuffer = () => null,
    getVisibleWindow,
    onDidChangeActiveBuffer,
    onDidUnloadPackage,
  } = {}) {
    if (!["inline", "worker"].includes(syntaxExecution))
      throw new TypeError("Invalid syntax execution owner");
    this.config = config;
    this.syntaxExecution = syntaxExecution;
    this.fileWatchClient = fileWatchClient;
    this.notificationManager = notificationManager;
    this.isDevMode = isDevMode;
    this.isSpecMode = isSpecMode;
    this.getActiveBuffer = getActiveBuffer;
    this.getVisibleWindow = getVisibleWindow;
    this.onDidChangeActiveBuffer = onDidChangeActiveBuffer;
    this.onDidUnloadPackage = onDidUnloadPackage;
    this.scopeConfigCaches = new Map();
    this.grammarSelection = new GrammarSelection({
      getGrammars: () => this.getGrammars(),
      getRevision: () => this.grammarSelectionRevision,
      getCustomFileTypes: () => this.config?.get("core.customFileTypes"),
    });
    this.subscriptions = new CompositeDisposable();
    this.emitter = new Emitter();
    this.clear();
  }

  clear() {
    const failures = [];
    captureLifecycleError(failures, () => this.clearScopeConfigCaches());
    captureLifecycleError(failures, () => this.syntaxLoadLimitSubscription?.dispose());
    this.syntaxLoadLimitSubscription = null;
    for (const buffer of this.syntaxPoliciesByBuffer?.keys() ?? [])
      captureLifecycleError(failures, () => {
        const mode = buffer.getLanguageMode();
        if (mode instanceof SuspendedSyntaxLanguageMode) mode.dismissNotification();
      });
    captureLifecycleError(failures, () => this.syntaxWorkerService?.dispose());
    this.syntaxWorkerService = null;
    for (const entry of this.syntaxModules?.values() ?? [])
      captureLifecycleError(failures, () => entry.registration.dispose());
    this.syntaxModules = new Map();
    this.nextSyntaxModuleId ??= 0;
    this.windowUnloading = false;
    this.grammarSelectionRevision = (this.grammarSelectionRevision ?? 0) + 1;
    this.treeSitterGrammarsById = {};
    this.registeredGrammars = null;
    this.treeSitterGrammarsByInjectionName = new Map();
    this.grammarRegistrations = new WeakMap();

    if (this.subscriptions) this.subscriptions.dispose();
    this.subscriptions = new CompositeDisposable();

    this.languageOverridesByBufferId = new Map();
    this.rootLanguageRangesByBuffer = new WeakMap();
    this.grammarScoresByBuffer = new Map();
    this.languageModeMaintenanceByBuffer = new WeakMap();
    this.deferredRestoredSyntax = new WeakSet();
    this.syntaxPoliciesByBuffer = new Map();
    this.syntaxLoadLimit = undefined;
    this.observingSyntaxLoadLimit = false;
    throwLifecycleErrors(failures, "Unable to clear syntax registry");
  }

  /** @private A configuration reset can replace the emitter on the same object. */
  getScopeConfigCache(config = this.config) {
    let cache = this.scopeConfigCaches.get(config);
    if (cache && cache.configEmitter !== config.emitter) {
      cache.dispose();
      cache = null;
    }
    if (!cache) {
      cache = new ScopeConfigCache(config, this);
      this.scopeConfigCaches.set(config, cache);
    }
    return cache;
  }

  /** @private */
  clearScopeConfigCaches() {
    for (const cache of this.scopeConfigCaches.values()) cache.dispose();
    this.scopeConfigCaches.clear();
  }

  /** @private Keep existing language modes while a confirmed window unload releases packages. */
  beginWindowUnload() {
    this.windowUnloading = true;
  }

  serialize() {
    const languageOverridesByBufferId = {};
    this.languageOverridesByBufferId.forEach((languageId, bufferId) => {
      languageOverridesByBufferId[bufferId] = languageId;
    });
    return { languageOverridesByBufferId };
  }

  deserialize(params) {
    for (const bufferId in params.languageOverridesByBufferId || {}) {
      const languageId = params.languageOverridesByBufferId[bufferId];
      this.languageOverridesByBufferId.set(bufferId, languageId);
    }
  }

  /**
   * @category Language Modes
   */

  /**
   * @public
   * @status extended
   *
   * Set a {@link TextBuffer}'s language mode based on its path and content,
   * and continue to update its language mode as grammars are added or updated, or
   * the buffer's file path changes. Repeated calls share one maintenance setup;
   * each returned disposable releases one lease.
   *
   * @param {TextBuffer} buffer - The {@link TextBuffer} whose language mode will be maintained.
   * @returns {Disposable} that can be used to stop updating the buffer's language mode.
   */
  maintainLanguageMode(buffer) {
    const maintenanceToken = {};
    let maintenance = this.languageModeMaintenanceByBuffer.get(buffer);
    if (maintenance) {
      maintenance.tokens.add(maintenanceToken);
      return new Disposable(() =>
        this.releaseLanguageModeMaintenance(buffer, maintenance, maintenanceToken),
      );
    }

    maintenance = {
      tokens: new Set([maintenanceToken]),
      pathChangeSubscription: null,
    };
    const alreadyTracked = this.syntaxPoliciesByBuffer.has(buffer);
    const previousScore = this.grammarScoresByBuffer.get(buffer);
    const languageOverride = this.languageOverridesByBufferId.get(buffer.id);
    this.languageModeMaintenanceByBuffer.set(buffer, maintenance);
    try {
      this.grammarScoresByBuffer.set(buffer, null);
      this.trackDocumentSyntax(buffer);
      maintenance.pathChangeSubscription = buffer.onDidChangePath(() => {
        if (!this.languageOverridesByBufferId.has(buffer.id)) this.autoAssignLanguageMode(buffer);
      });
      this.subscriptions.add(maintenance.pathChangeSubscription);
      if (languageOverride) {
        if (!this.assignLanguageMode(buffer, languageOverride))
          this.assignFallbackLanguageMode(buffer);
      } else {
        this.autoAssignLanguageMode(buffer);
      }
    } catch (error) {
      const failures = [error];
      // A synchronous grammar hook may already have retired this registration.
      if (this.languageModeMaintenanceByBuffer.get(buffer) === maintenance) {
        maintenance.tokens.delete(maintenanceToken);
        if (!maintenance.tokens.size) {
          captureLifecycleError(failures, () => this.#removeMaintenance(buffer, maintenance));
          if (!alreadyTracked)
            captureLifecycleError(failures, () => this.untrackDocumentSyntax(buffer));
          if (previousScore === undefined) this.grammarScoresByBuffer.delete(buffer);
          else this.grammarScoresByBuffer.set(buffer, previousScore);
          if (languageOverride != null)
            this.languageOverridesByBufferId.set(buffer.id, languageOverride);
        }
      }
      throwLifecycleErrors(failures, "Failed to initialize grammar maintenance");
    }

    return new Disposable(() =>
      this.releaseLanguageModeMaintenance(buffer, maintenance, maintenanceToken),
    );
  }

  releaseLanguageModeMaintenance(buffer, maintenance, maintenanceToken) {
    if (this.languageModeMaintenanceByBuffer.get(buffer) !== maintenance) return;
    maintenance.tokens.delete(maintenanceToken);
    if (maintenance.tokens.size > 0) return;

    this.untrackDocumentSyntax(buffer);
  }

  /** @private Select the restored grammar without starting an unused syntax session. */
  maintainRestoredLanguageMode(buffer) {
    if (this.syntaxExecution === "worker") this.deferredRestoredSyntax.add(buffer);
    return this.maintainLanguageMode(buffer);
  }

  /**
   * @public
   * @status extended
   *
   * Force a {@link TextBuffer} to use a different grammar than the
   * one that would otherwise be selected for it.
   *
   * @param {TextBuffer|TextEditor} buffer - The {@link TextBuffer} whose grammar will be set.
   * @param {String|null} languageId - The `String` id of the desired language. Pass `null`
   * to remove an override and restore automatic selection.
   * @returns {Boolean} that indicates whether the language was successfully found.
   */
  assignLanguageMode(buffer, languageId) {
    if (buffer.getBuffer) buffer = buffer.getBuffer();

    if (languageId == null) {
      this.autoAssignLanguageMode(buffer);
      return true;
    }

    const grammar = this.grammarForId(languageId);
    if (!grammar || !grammar.scopeName) return false;
    this.languageOverridesByBufferId.set(buffer.id, languageId);

    this.grammarScoresByBuffer.set(buffer, null);
    this.trackDocumentSyntax(buffer);
    this.selectBufferGrammar(buffer, grammar);

    return true;
  }

  /**
   * @public
   * @status extended
   *
   * Limit a buffer's root language to source ranges without changing its text.
   * The policy follows the buffer across grammar changes and is not serialized.
   * The provider runs before each parse; return `null` to parse the whole buffer,
   * or an empty array to parse no source. Ranges use buffer coordinates.
   *
   * @param {TextBuffer|TextEditor} buffer - The {@link TextBuffer} whose root language is constrained.
   * @param {Object} provider - A portable policy with an absolute `module` path, exported `method` name and cloneable `params`. The method receives an immutable text snapshot and params, and synchronously returns ranges or `null`. Inline parser tests may also supply a function receiving the buffer.
   * @returns {Disposable} Removes this policy and restores full-buffer parsing, unless a newer policy replaced it.
   */
  setRootLanguageRanges(buffer, provider) {
    if (buffer.getBuffer) buffer = buffer.getBuffer();
    let descriptor = null;
    if (typeof provider === "function") {
      if (this.syntaxExecution === "worker" || buffer.getLanguageMode().asynchronousSyntax)
        throw new TypeError("Worker root ranges require a syntax module descriptor");
    } else {
      if (
        !provider ||
        typeof provider.module !== "string" ||
        !path.isAbsolute(provider.module) ||
        typeof provider.method !== "string"
      )
        throw new TypeError("A range policy requires an absolute module path and exported method");
      descriptor = structuredClone({
        module: provider.module,
        method: provider.method,
        params: provider.params,
      });
      const policy = descriptor;
      provider = (buffer) => {
        const method = require(policy.module)[policy.method];
        if (typeof method !== "function")
          throw new TypeError(`Unknown root range policy: ${policy.method}`);
        return method(buffer.getTextSnapshot(), structuredClone(policy.params));
      };
    }
    if (buffer.isDestroyed()) return new Disposable();
    const previous = this.rootLanguageRangesByBuffer.get(buffer);
    previous?.destroySubscription.dispose();
    if (previous) this.subscriptions.remove(previous.destroySubscription);
    const registration = { provider, descriptor, destroySubscription: null };
    this.rootLanguageRangesByBuffer.set(buffer, registration);
    registration.destroySubscription = buffer.onDidDestroy(() => {
      this.rootLanguageRangesByBuffer.delete(buffer);
      this.subscriptions.remove(registration.destroySubscription);
    });
    this.subscriptions.add(registration.destroySubscription);
    buffer.getLanguageMode().rootLanguageRangesChanged?.();
    return new Disposable(() => {
      if (this.rootLanguageRangesByBuffer.get(buffer) !== registration) return;
      this.rootLanguageRangesByBuffer.delete(buffer);
      registration.destroySubscription.dispose();
      this.subscriptions.remove(registration.destroySubscription);
      if (!buffer.isDestroyed()) buffer.getLanguageMode().rootLanguageRangesChanged?.();
    });
  }

  /**
   * @public
   * @status extended
   *
   * Force a {@link TextBuffer} to use a different grammar than the
   * one that would otherwise be selected for it.
   *
   * @param {TextBuffer|TextEditor} buffer - The {@link TextBuffer} whose grammar will be set.
   * @param {TreeSitterGrammar|Object} grammar - The desired {@link TreeSitterGrammar}, or the null grammar sentinel.
   * @returns {Boolean} that indicates whether the assignment was successful
   */
  assignGrammar(buffer, grammar) {
    if (!grammar) return false;
    if (buffer.getBuffer) buffer = buffer.getBuffer();
    this.languageOverridesByBufferId.set(buffer.id, grammar.scopeName || null);
    this.grammarScoresByBuffer.set(buffer, null);
    this.trackDocumentSyntax(buffer);
    this.selectBufferGrammar(buffer, grammar);
    return true;
  }

  // Keep the registry-wide listener out of the first buffer's closure scope.
  // The buffer-specific subscriptions below are released when its views close.
  #didChangeSyntaxLoadLimit({ newValue }) {
    this.syntaxLoadLimit = newValue;
    for (const buffer of this.syntaxPoliciesByBuffer.keys()) this.updateDocumentSyntax(buffer);
  }

  // Each document has one admission policy across grammar changes and split views.
  trackDocumentSyntax(buffer) {
    if (this.syntaxPoliciesByBuffer.has(buffer)) return;
    if (!this.observingSyntaxLoadLimit) {
      this.syntaxLoadLimit = this.config?.get("core.grammarLoadLimit");
      this.syntaxLoadLimitSubscription = this.config?.onDidChange?.(
        "core.grammarLoadLimit",
        this.#didChangeSyntaxLoadLimit.bind(this),
      );
      this.observingSyntaxLoadLimit = true;
    }

    const policy = new DocumentSyntaxPolicy();
    // Install this before constructing a mode so a crossing edit releases
    // the old session before its transport listener can queue the batch.
    const subscriptions = new CompositeDisposable(
      buffer.onDidApplyChanges(() => this.updateDocumentSyntax(buffer)),
      buffer.onDidDestroy(() => this.untrackDocumentSyntax(buffer)),
    );
    this.syntaxPoliciesByBuffer.set(buffer, { policy, subscriptions });
    this.subscriptions.add(subscriptions);
  }

  #removeMaintenance(buffer, maintenance) {
    maintenance.tokens.clear();
    this.languageModeMaintenanceByBuffer.delete(buffer);
    if (maintenance.pathChangeSubscription) {
      this.subscriptions.remove(maintenance.pathChangeSubscription);
      maintenance.pathChangeSubscription.dispose();
    }
  }

  untrackDocumentSyntax(buffer) {
    const entry = this.syntaxPoliciesByBuffer.get(buffer);
    if (!entry) return;
    const maintenance = this.languageModeMaintenanceByBuffer.get(buffer);
    if (maintenance) this.#removeMaintenance(buffer, maintenance);
    this.syntaxPoliciesByBuffer.delete(buffer);
    this.grammarScoresByBuffer.delete(buffer);
    this.languageOverridesByBufferId.delete(buffer.id);
    this.subscriptions.remove(entry.subscriptions);
    entry.subscriptions.dispose();
    const mode = buffer.getLanguageMode();
    if (mode instanceof SuspendedSyntaxLanguageMode) mode.dismissNotification();
  }

  updateDocumentSyntax(buffer) {
    if (buffer.isDestroyed() || this.windowUnloading) return;
    const policy = this.syntaxPoliciesByBuffer.get(buffer)?.policy;
    if (!policy) return;
    const allowed = policy.update(buffer.getTextSnapshot(), this.syntaxLoadLimit);
    const mode = buffer.getLanguageMode();
    if (!(mode.grammar instanceof TreeSitterGrammar)) return;
    const wasSuspended = mode instanceof SuspendedSyntaxLanguageMode;
    if (allowed === wasSuspended) this.setBufferGrammar(buffer, mode.grammar);
    else if (wasSuspended && !mode.notification) this.notifySyntaxSuspension(buffer, mode);
  }

  /**
   * @public
   * @status extended
   *
   * Get the `languageId` that has been explicitly assigned to
   * the given buffer, if any.
   *
   * @param {TextBuffer} buffer
   * @returns {String|null|undefined} The explicit language id, including `text.plain.null-grammar` for None, or `null`/`undefined` when no id is assigned.
   */
  getAssignedLanguageId(buffer) {
    return this.languageOverridesByBufferId.get(buffer.id);
  }

  /**
   * @public
   * @status extended
   *
   * Remove any language mode override that has been set for the
   * given {@link TextBuffer}. This will assign to the buffer the best language
   * mode available.
   *
   * @param {TextBuffer} buffer - The {@link TextBuffer}.
   */
  autoAssignLanguageMode(buffer) {
    const result = this.grammarSelection.selectGrammarWithScore(
      buffer.getPath(),
      getGrammarSelectionContent(buffer),
    );
    this.languageOverridesByBufferId.delete(buffer.id);
    this.grammarScoresByBuffer.set(buffer, result.score);
    this.trackDocumentSyntax(buffer);
    this.selectBufferGrammar(buffer, result.grammar);
  }

  selectBufferGrammar(buffer, grammar) {
    if (grammar !== buffer.getLanguageMode().grammar) this.setBufferGrammar(buffer, grammar);
    else this.updateDocumentSyntax(buffer);
  }

  /** @private */
  setBufferGrammar(buffer, grammar, options) {
    const mode = this.languageModeForGrammarAndBuffer(grammar, buffer, options);
    buffer.setLanguageMode(mode);
    if (mode instanceof SuspendedSyntaxLanguageMode && buffer.getLanguageMode() === mode)
      this.notifySyntaxSuspension(buffer, mode);
  }

  notifySyntaxSuspension(buffer, mode) {
    mode.notify(this.notificationManager, () => {
      if (buffer.isDestroyed() || buffer.getLanguageMode() !== mode) return;
      const policy = this.syntaxPoliciesByBuffer.get(buffer)?.policy;
      if (!policy) return;
      policy.override = true;
      this.updateDocumentSyntax(buffer);
    });
  }

  fallbackGrammar() {
    return this.grammarForId("text.plain") ?? NullGrammar;
  }

  assignFallbackLanguageMode(buffer) {
    const grammar = this.fallbackGrammar();
    this.grammarScoresByBuffer.set(buffer, null);
    this.selectBufferGrammar(buffer, grammar);
  }

  /** @private Overlap cold worker startup with reading large foreground files. */
  prepareFileSyntax(filePath, fileSize) {
    if (
      this.syntaxExecution !== "worker" ||
      this.windowUnloading ||
      !filePath ||
      !(fileSize >= 64 * 1024)
    )
      return;
    // The byte count is a conservative warmup hint for common ASCII files.
    // Admission still uses the decoded snapshot and its UTF-16 length.
    const limit = this.config?.get("core.grammarLoadLimit");
    if (limit > 0 && fileSize * 2 >= limit * 1048576) return;
    this.#workerService().warmUp(filePath);
  }

  #workerService() {
    const Service = require("./worker/service");
    return (this.syntaxWorkerService ??= new Service(this));
  }

  languageModeForGrammarAndBuffer(grammar, buffer, { workerService } = {}) {
    if (grammar === NullGrammar) {
      return new NullLanguageMode({ grammar, buffer });
    }
    if (!(grammar instanceof TreeSitterGrammar)) {
      throw new TypeError("Language modes require a Tree-sitter grammar");
    }
    this.trackDocumentSyntax(buffer);
    const documentSyntax = this.syntaxPoliciesByBuffer.get(buffer);
    // A worker retry keeps its existing service, including if admission
    // suspends the document before that service can open a new session.
    if (workerService) documentSyntax.workerService = workerService;
    workerService = documentSyntax.workerService;
    const allowsSnapshot = (snapshot) =>
      this.syntaxPoliciesByBuffer.get(buffer)?.policy.allows(snapshot, this.syntaxLoadLimit) ??
      true;
    if (!allowsSnapshot(buffer.getTextSnapshot()))
      return new SuspendedSyntaxLanguageMode({ grammar, buffer });
    let mode;
    if (workerService || this.syntaxExecution === "worker") {
      const Mode = require("./tree-sitter/worker-language-mode");
      workerService ??= this.#workerService();
      const deferred = this.deferredRestoredSyntax.has(buffer);
      mode = new Mode({
        grammar,
        buffer,
        service: workerService,
        onDeferredStart: deferred ? () => this.deferredRestoredSyntax.delete(buffer) : null,
      });
    } else {
      const TreeSitterLanguageMode = require("./tree-sitter/language-mode");
      mode = new TreeSitterLanguageMode({
        grammar,
        buffer,
        config: this.config,
        grammars: this,
      });
    }
    mode.allowsSyntaxForSnapshot = allowsSnapshot;
    return mode;
  }

  /**
   * @category Grammar Selection
   */

  /**
   * @public
   * @status extended
   *
   * Select a grammar for the given file path and file contents.
   *
   * This picks the best match by checking the file path and contents against
   * each grammar.
   *
   * @param {String|null} [filePath] - A `String` file path.
   * @param {String} [fileContents] - A `String` of text for the file path.
   * @returns {TreeSitterGrammar|Object} a Tree-sitter grammar or the null grammar sentinel.
   */
  selectGrammar(filePath, fileContents) {
    return this.grammarSelection.selectGrammarWithScore(filePath, fileContents).grammar;
  }

  /**
   * @public
   * @status extended
   *
   * Select a grammar for a file on disk without synchronously reading it.
   * Scoring yields between grammars when its current slice exceeds 5 ms.
   * Missing files are scored by path alone. Cancellation rejects with an
   * `AbortError` and can be used to discard work when its consumer unloads.
   *
   * @param {String} filePath - The file path to read and match.
   * @param {Object} [options] - Selection options.
   * @param {AbortSignal} [options.signal] - Cancels reading and scoring.
   * @returns {Promise<TreeSitterGrammar|Object>} Resolves to the best grammar or the null grammar sentinel.
   */
  selectGrammarAsync(filePath, options = {}) {
    return this.grammarSelection.selectGrammarAsync(filePath, options);
  }

  /**
   * @public
   * @status extended
   *
   * Evaluates a grammar's fitness for use for a certain file.
   *
   * By analyzing the file's extension and contents — plus other criteria, like
   * the user's configuration — Lumine will assign a score to this grammar that
   * represents how suitable it is for the given file.
   *
   * Ultimately, whichever grammar scores highest for this file will be used
   * to highlight it.
   *
   * @param {TreeSitterGrammar|Object} grammar - A given {@link TreeSitterGrammar}, or the null grammar sentinel.
   * @param {String|null} [filePath] - A `String` path to the file.
   * @param {String} [contents] - The `String` contents of the file.
   * @returns {Number}
   */
  getGrammarScore(grammar, filePath, contents) {
    return this.grammarSelection.getGrammarScore(grammar, filePath, contents);
  }

  getGrammarPathScore(grammar, filePath, ...options) {
    return this.grammarSelection.getGrammarPathScore(grammar, filePath, ...options);
  }

  grammarMatchesPrefix(grammar, contents) {
    return this.grammarSelection.grammarMatchesPrefix(grammar, contents);
  }

  forEachGrammar(callback) {
    this.getGrammars().forEach(callback);
  }

  grammarForId(languageId) {
    if (!languageId) return null;
    if (languageId === NullGrammar.scopeName) return NullGrammar;
    const grammar = this.treeSitterGrammarsById[languageId];
    return grammar instanceof TreeSitterGrammar ? grammar : undefined;
  }

  grammarAddedOrUpdated(grammar, isCurrent = () => true) {
    this.grammarSelectionRevision++;
    if (grammar.scopeName && !grammar.id) grammar.id = grammar.scopeName;
    if (this.windowUnloading) return;

    this.grammarScoresByBuffer.forEach((score, buffer) => {
      if (!isCurrent()) return;
      const languageMode = buffer.getLanguageMode();
      const languageOverride = this.languageOverridesByBufferId.get(buffer.id);
      const overriddenGrammar = this.grammarForId(languageOverride);
      const currentGrammar = languageMode.grammar;

      if (
        grammar === currentGrammar ||
        grammar.scopeName === currentGrammar?.scopeName ||
        grammar === overriddenGrammar
      ) {
        this.setBufferGrammar(buffer, grammar);
        return;
      } else if (
        this.languageOverridesByBufferId.has(buffer.id) &&
        !overriddenGrammar &&
        grammar.scopeName === "text.plain" &&
        currentGrammar === NullGrammar
      ) {
        this.assignFallbackLanguageMode(buffer);
        return;
      } else if (!this.languageOverridesByBufferId.has(buffer.id)) {
        const score = this.getGrammarScore(
          grammar,
          buffer.getPath(),
          getGrammarSelectionContent(buffer),
        );
        const currentScore = this.grammarScoresByBuffer.get(buffer);
        // A newly loaded plain-text grammar ties with the null fallback.
        const isPlainTextFallback =
          grammar.scopeName === "text.plain" && currentGrammar === NullGrammar;
        if (
          currentScore == null ||
          score > currentScore ||
          (score === currentScore && isPlainTextFallback)
        ) {
          this.setBufferGrammar(buffer, grammar);
          if (isCurrent()) this.grammarScoresByBuffer.set(buffer, score);
          return;
        }
      }

      languageMode.updateInjectionsForGrammar?.(grammar);
    });
  }

  /**
   * @category Event Subscription
   */

  /**
   * @public
   * @status extended
   *
   * Invoke the given callback when a grammar is added to the registry.
   *
   * @param {Function} callback - to call when a grammar is added.
   * @param {TreeSitterGrammar} callback.grammar - that was added.
   * @returns {Disposable} on which `.dispose()` can be called to unsubscribe.
   */
  onDidAddGrammar(callback) {
    return this.emitter.on("did-add-grammar", callback);
  }

  /**
   * @public
   * @status extended
   *
   * Invoke the given callback when a registered grammar is updated,
   * such as when an injection point is added to it.
   *
   * @param {Function} callback - to call when a grammar is updated.
   * @param {TreeSitterGrammar} callback.grammar - that was updated.
   * @returns {Disposable} on which `.dispose()` can be called to unsubscribe.
   */
  onDidUpdateGrammar(callback) {
    return this.emitter.on("did-update-grammar", callback);
  }

  /**
   * @public
   * @status experimental
   *
   * Register a syntax-only module in each parser owner. The module exports a
   * factory receiving this registry followed by serializable arguments, and
   * returns a disposable registration. It must not access renderer objects.
   *
   * @param {String} modulePath - Absolute path to the package's syntax module.
   * @param {Object} [options]
   * @param {String} [options.method] - Named factory export; omit for the default export.
   * @param {Array} [options.args] - Serializable factory arguments.
   * @returns {Disposable} Removes this module and its injection points.
   */
  registerSyntaxModule(modulePath, { method = null, args = [] } = {}) {
    if (!path.isAbsolute(modulePath)) throw new TypeError("Syntax module path must be absolute");
    const resolved = require.resolve(modulePath);
    const module = require(resolved);
    const factory = method ? module[method] : module;
    if (typeof factory !== "function") throw new TypeError("Syntax module must export a factory");
    const argumentsCopy = structuredClone(args);
    const captured = new CompositeDisposable();
    const previousCapture = this.capturingSyntaxModule;
    this.capturingSyntaxModule = captured;
    let registration;
    try {
      const owner = factory(this, ...structuredClone(argumentsCopy));
      if (typeof owner?.dispose !== "function")
        throw new TypeError("Syntax module must return a disposable registration");
      registration = new CompositeDisposable(owner, captured);
    } catch (error) {
      const failures = [error];
      captureLifecycleError(failures, () => captured.dispose());
      throwLifecycleErrors(failures, "Unable to register syntax module");
    } finally {
      this.capturingSyntaxModule = previousCapture;
    }
    const id = ++this.nextSyntaxModuleId;
    const entry = { id, path: resolved, method, args: argumentsCopy, registration };
    this.syntaxModules.set(id, entry);
    try {
      this.emitter.emit("did-change-syntax-modules");
    } catch (error) {
      this.syntaxModules.delete(id);
      const failures = [error];
      captureLifecycleError(failures, () => registration.dispose());
      throwLifecycleErrors(failures, "Unable to publish syntax module");
    }
    return new Disposable(() => {
      if (!this.syntaxModules.delete(id)) return;
      try {
        registration.dispose();
      } finally {
        this.emitter.emit("did-change-syntax-modules");
      }
    });
  }

  /** @private */
  onDidChangeSyntaxModules(callback) {
    return this.emitter.on("did-change-syntax-modules", callback);
  }

  /**
   * @public
   * @status extended
   *
   * Invoke the given callback when a grammar is removed from the
   * registry, which happens whenever the package that provides it deactivates.
   *
   * @param {Function} callback - to call when a grammar is removed.
   * @param {TreeSitterGrammar} callback.grammar - that was removed.
   * @returns {Disposable} on which `.dispose()` can be called to unsubscribe.
   */
  onDidRemoveGrammar(callback) {
    return this.emitter.on("did-remove-grammar", callback);
  }

  /**
   * @category Language Injections
   */

  /**
   * @public
   * @status public
   *
   * Specify a type of syntax node that may embed other languages.
   *
   * @param {String} grammarId - The id of the parent language.
   * @param {Object} injectionPoint - Injection behavior.
   * @param {String} injectionPoint.type - The syntax-node type that may embed other languages.
   * @param {String|Function} injectionPoint.language - A language name declared by the target Tree-sitter grammar in `injectionNames`, or a function called with a matching syntax node that returns one. Prefer a string for a fixed language so operations can skip irrelevant injections before scanning. Matching ignores surrounding whitespace and letter case.
   * @param {Function} injectionPoint.content - Called with a matching syntax node and returns the node or nodes containing embedded source. The nodes become visible buffer ranges for the injected parser.
   * @param {Boolean|Function} [injectionPoint.combined=false] - Share child language layers for matching owners and their resolved language name. Defaults to `false`. A function is called with the owner node and returns whether that node can share a layer; `false` keeps its context independent. Without a member limit the owners form one shared document. Individual ranges remain indexed so unrelated edits do not rescan every owner.
   * @param {Number} [injectionPoint.combinedMaxMembers] - An optional positive safe integer limiting the number of owners in a combined child layer. Omit it for an unbounded combined document. Set a limit only when each owner remains correct at a group boundary. An owner returning several content nodes counts as one member and stays in one layer.
   * @param {Boolean} [injectionPoint.includeChildren=false] - A `Boolean` that indicates whether the children (and, in fact, all descendants) of the nodes returned by `content` should be included in the injection's buffer range(s). Defaults to `false`.
   * @param {Boolean} [injectionPoint.excludeChildrenLines=false] - When `includeChildren` is false, subtract the complete physical rows occupied by each direct child, clipped to the content node and buffer. Overlapping row exclusions are merged. Defaults to false.
   * @param {Boolean} [injectionPoint.newlinesBetween=false] - A `Boolean` that indicates whether each node returned from `content` should be separated by at least one newline character so that the parser understands them to be logically separated. Embedded languages like ERB and EJS need this. Defaults to `false`.
   * @param {String|null|Function} [injectionPoint.languageScope] - A `String` or `Function` that returns the desired scope name to apply to each of the injection's buffer ranges. Defaults to the injected grammar's own language scope — e.g., `source.js` for the JavaScript grammar. Set to `null` if the language scope should be omitted. If a `Function`, will be called with the grammar instance as an argument, and should return either a `String` or `null`.
   * @param {Boolean} [injectionPoint.coverShallowerScopes=false] - A `Boolean` that indicates whether this injection should prevent shallower layers (including the layer that created this injection) from adding scopes within any of this injection's buffer ranges. Useful for injecting languages into themselves — for instance, injecting Rust into Rust macro definitions.
   * @param {Boolean} [injectionPoint.includeAdjacentWhitespace=false] - A `Boolean` that indicates whether the injection's buffer range(s) should include whitespace that occurs between two adjacent ranges. Defaults to `false`. When `true`, if two consecutive injection buffer ranges are separated _only_ by whitespace, those ranges will be consolidated into one range along with that whitespace.
   * @param {Boolean} [injectionPoint.contentDependsOnlyOnNode=false] - For a fixed language, allow reuse when the enclosing parser input moves unchanged. The content callback must depend only on the node's text and subtree, with all returned ranges relative to that node. It must not depend on absolute coordinates, surrounding text, settings or external state.
   * @param {SyntaxNode} injectionPoint.language.node - The syntax node matching the injection type.
   * @param {SyntaxNode} injectionPoint.content.node - The matching syntax node whose content is requested.
   * @returns {Disposable} A disposable that removes the injection point.
   */
  addInjectionPoint(grammarId, injectionPoint) {
    if (this.syntaxExecution === "worker" && !this.capturingSyntaxModule)
      throw new Error(
        "Register JavaScript injections through registerSyntaxModule so callbacks run in the syntax owner",
      );
    if (
      injectionPoint.combinedMaxMembers !== undefined &&
      (!Number.isSafeInteger(injectionPoint.combinedMaxMembers) ||
        injectionPoint.combinedMaxMembers <= 0)
    ) {
      throw new TypeError("combinedMaxMembers must be a positive safe integer");
    }
    const table = this.treeSitterGrammarsById;
    const grammar = table[grammarId];
    if (grammar) {
      if (grammar.addInjectionPoint) {
        grammar.addInjectionPoint(injectionPoint);

        // This is a grammar that's already loaded — not just a stub. Editors
        // that already use this grammar will want to know that we added an
        // injection.
        this.emitter.emit("did-update-grammar", grammar);
      } else {
        grammar.injectionPoints.push(injectionPoint);
      }
    } else {
      table[grammarId] = { injectionPoints: [injectionPoint] };
    }

    const originalEntry = table[grammarId];
    let attachedGrammar = grammar?.removeInjectionPoint ? grammar : null;
    // A registration made before the grammar loads starts on a stub. Remember
    // the grammar that receives it, even if that grammar is later removed.
    let loadSubscription = attachedGrammar
      ? null
      : this.onDidAddGrammar((added) => {
          if (added.scopeName !== grammarId) return;
          attachedGrammar = added;
          loadSubscription.dispose();
          this.subscriptions.remove(loadSubscription);
          loadSubscription = null;
        });
    if (loadSubscription) this.subscriptions.add(loadSubscription);

    const registration = new Disposable(() => {
      loadSubscription?.dispose();
      if (loadSubscription) this.subscriptions.remove(loadSubscription);
      const currentTable = this.treeSitterGrammarsById;
      const entries = new Set([originalEntry, attachedGrammar, currentTable[grammarId]]);
      for (const entry of entries) {
        if (entry?.removeInjectionPoint) {
          const injectionPoints = entry.injectionPointsByType[injectionPoint.type];
          if (injectionPoints?.includes(injectionPoint)) entry.removeInjectionPoint(injectionPoint);
          continue;
        }

        const injectionPoints = entry?.injectionPoints;
        const index = injectionPoints?.indexOf(injectionPoint) ?? -1;
        if (index === -1) continue;
        injectionPoints.splice(index, 1);
        if (injectionPoints.length === 0) {
          if (table[grammarId] === entry) delete table[grammarId];
          if (currentTable[grammarId] === entry) delete currentTable[grammarId];
        }
      }
    });
    this.capturingSyntaxModule?.add(registration);
    return registration;
  }

  get nullGrammar() {
    return NullGrammar;
  }

  get grammars() {
    return this.getGrammars();
  }

  grammarForScopeName(scopeName) {
    return this.grammarForId(scopeName);
  }

  addGrammar(grammar) {
    if (!(grammar instanceof TreeSitterGrammar)) {
      throw new TypeError("Only Tree-sitter grammars can be registered");
    }
    const grammarsById = this.treeSitterGrammarsById;
    const grammarsByInjectionName = this.treeSitterGrammarsByInjectionName;
    const registrations = this.grammarRegistrations;
    const previousRegistration = registrations.get(grammar);
    const registration = { disposed: false };
    const activationToken = grammar.activationToken;
    const transferredInjectionPoints = [];
    const hadPreviousGrammar = Object.hasOwn(grammarsById, grammar.scopeName);
    const previousGrammar = grammarsById[grammar.scopeName];
    const existingParams = previousGrammar || {};
    const replacedGrammar = existingParams instanceof TreeSitterGrammar ? existingParams : null;
    const replacedRegistration = replacedGrammar && registrations.get(replacedGrammar);
    this.validateTreeSitterInjectionNames(grammar, replacedGrammar);
    const previousInjectionNames = new Map(
      [...new Set([...grammar.injectionNames, ...(replacedGrammar?.injectionNames || [])])].map(
        (name) => [name, grammarsByInjectionName.get(name)],
      ),
    );
    const isCurrent = () =>
      this.treeSitterGrammarsById === grammarsById &&
      this.treeSitterGrammarsByInjectionName === grammarsByInjectionName &&
      this.grammarRegistrations === registrations &&
      registrations.get(grammar) === registration &&
      (!grammar.scopeName || grammarsById[grammar.scopeName] === grammar);
    const disposable = new Disposable(() => {
      registration.disposed = true;
      if (
        this.grammarRegistrations === registrations &&
        registrations.get(grammar) === registration
      ) {
        this.removeGrammar(grammar);
      }
    });
    const withdrawTransferredInjectionPoints = () => {
      const currentRegistration = this.grammarRegistrations.get(grammar);
      if (
        (grammar.activationToken && grammar.activationToken !== activationToken) ||
        (currentRegistration &&
          currentRegistration !== registration &&
          currentRegistration !== previousRegistration)
      ) {
        return [];
      }
      const removed = [];
      for (const point of transferredInjectionPoints.splice(0)) {
        const points = grammar.injectionPointsByType[point.type];
        const index = points?.indexOf(point) ?? -1;
        if (index === -1) continue;
        points.splice(index, 1);
        if (points.length === 0) delete grammar.injectionPointsByType[point.type];
        removed.push(point);
      }
      return removed;
    };
    const notifyTransferredInjectionPointsRemoved = (points, failures) => {
      for (const point of points) {
        captureLifecycleError(failures, () =>
          grammar.emitter.emit("did-remove-injection-point", point),
        );
      }
    };
    const cancelRegistration = () => {
      const points = withdrawTransferredInjectionPoints();
      const failures = [];
      captureLifecycleError(failures, () => disposable.dispose());
      notifyTransferredInjectionPointsRemoved(points, failures);
      throwLifecycleErrors(failures, "Cancelled grammar registration cleanup failed");
      return disposable;
    };
    registrations.set(grammar, registration);
    try {
      if (replacedGrammar && replacedGrammar !== grammar) {
        this.unregisterTreeSitterInjectionNames(replacedGrammar);
      }
      if (grammar.scopeName) {
        grammarsById[grammar.scopeName] = grammar;
        // Transferring an injection point can already notify a consumer.
        this.registeredGrammars = null;
      }
      this.registerTreeSitterInjectionNames(grammar);
      if (existingParams.injectionPoints) {
        for (const injectionPoint of existingParams.injectionPoints) {
          if (!grammar.injectionPointsByType[injectionPoint.type]?.includes(injectionPoint)) {
            // addInjectionPoint publishes before its observers run, so retain
            // ownership even if one of those observers throws.
            transferredInjectionPoints.push(injectionPoint);
            grammar.addInjectionPoint(injectionPoint);
          }
          if (!isCurrent()) return cancelRegistration();
        }
      }
      this.grammarAddedOrUpdated(grammar, isCurrent);
      if (!isCurrent()) return cancelRegistration();
      this.emitter.emit("did-add-grammar", grammar);
      if (!isCurrent()) return cancelRegistration();
    } catch (error) {
      const cleanupFailures = [];
      const removedInjectionPoints = withdrawTransferredInjectionPoints();
      if (isCurrent()) {
        // Withdraw this registration before notifying consumers. An observer
        // may install a replacement, including a new activation of this object.
        this.grammarSelectionRevision++;
        const restorePreviousGrammar =
          !replacedGrammar ||
          (replacedRegistration &&
            !replacedRegistration.disposed &&
            (replacedGrammar === grammar ||
              registrations.get(replacedGrammar) === replacedRegistration));
        if (previousRegistration && !previousRegistration.disposed)
          registrations.set(grammar, previousRegistration);
        else registrations.delete(grammar);
        if (grammar.scopeName) {
          if (hadPreviousGrammar && restorePreviousGrammar)
            grammarsById[grammar.scopeName] = previousGrammar;
          else delete grammarsById[grammar.scopeName];
          this.registeredGrammars = null;
        }
        for (const [name, previousGrammar] of previousInjectionNames) {
          const currentGrammar = grammarsByInjectionName.get(name);
          if (currentGrammar && currentGrammar !== grammar) continue;
          if (previousGrammar && restorePreviousGrammar)
            grammarsByInjectionName.set(name, previousGrammar);
          else grammarsByInjectionName.delete(name);
        }
        if (replacedGrammar !== grammar || !restorePreviousGrammar) {
          this.updateBuffersAfterGrammarRemoval(grammar, cleanupFailures, true);
          captureLifecycleError(cleanupFailures, () =>
            this.emitter.emit("did-remove-grammar", grammar),
          );
        }
      }
      notifyTransferredInjectionPointsRemoved(removedInjectionPoints, cleanupFailures);
      if (cleanupFailures.length === 0) throw error;
      const failures = [];
      appendLifecycleError(failures, error);
      for (const failure of cleanupFailures) appendLifecycleError(failures, failure);
      throwLifecycleErrors(failures, "Grammar registration and rollback failed");
    }
    return disposable;
  }

  removeGrammar(grammar) {
    if (!(grammar instanceof TreeSitterGrammar)) return false;
    const registration = this.grammarRegistrations.get(grammar);
    if (registration) registration.disposed = true;
    this.grammarRegistrations.delete(grammar);
    this.unregisterTreeSitterInjectionNames(grammar);
    if (this.treeSitterGrammarsById[grammar.scopeName] === grammar) {
      this.grammarSelectionRevision++;
      delete this.treeSitterGrammarsById[grammar.scopeName];
      this.registeredGrammars = null;
    }
    const failures = [];
    this.updateBuffersAfterGrammarRemoval(grammar, failures);
    captureLifecycleError(failures, () => this.emitter.emit("did-remove-grammar", grammar));
    throwLifecycleErrors(failures, "Grammar removal failed");
    return true;
  }

  updateBuffersAfterGrammarRemoval(grammar, failures, restoreOverrides = false) {
    if (this.windowUnloading) return;
    this.grammarScoresByBuffer.forEach((_score, buffer) => {
      const update = () => {
        const languageMode = buffer.getLanguageMode();
        if (languageMode.grammar === grammar) {
          if (this.languageOverridesByBufferId.has(buffer.id)) {
            const override = this.languageOverridesByBufferId.get(buffer.id);
            if (!restoreOverrides || !this.assignLanguageMode(buffer, override)) {
              this.assignFallbackLanguageMode(buffer);
            }
          } else {
            this.autoAssignLanguageMode(buffer);
          }
        } else {
          languageMode.repopulateInjections?.();
        }
      };
      captureLifecycleError(failures, update);
    });
  }

  removeGrammarForScopeName(scopeName) {
    const grammar = this.grammarForId(scopeName);
    return grammar instanceof TreeSitterGrammar ? this.removeGrammar(grammar) : false;
  }

  /**
   * @category Loading Grammars
   */

  /**
   * @public
   * @status extended
   *
   * Read a grammar asynchronously and add it to the registry.
   *
   * @param {String} grammarPath - A `String` absolute file path to a grammar file.
   * @param {Function} callback - A `Function` to call when loaded with the following arguments:
   * @param {Error|null} callback.error - An `Error`, may be null.
   * @param {TreeSitterGrammar|undefined} [callback.grammar] - A {@link TreeSitterGrammar} or `undefined` if an error occurred.
   * @returns {void}
   */
  loadGrammar(grammarPath, callback) {
    this.readGrammar(grammarPath, (error, grammar) => {
      if (error) return callback(error);
      this.addGrammar(grammar);
      callback(null, grammar);
    });
  }

  /**
   * @public
   * @status extended
   *
   * Read a grammar synchronously and add it to this registry.
   *
   * @param {String} grammarPath - A `String` absolute file path to a grammar file.
   * @returns {TreeSitterGrammar}
   */
  loadGrammarSync(grammarPath) {
    const grammar = this.readGrammarSync(grammarPath);
    this.addGrammar(grammar);
    return grammar;
  }

  /**
   * @public
   * @status extended
   *
   * Read a grammar asynchronously but don't add it to the registry.
   *
   * @param {String} grammarPath - A `String` absolute file path to a grammar file.
   * @param {Function} [callback] - A `Function` to call when read with the following arguments:
   * @param {Error|null} callback.error - An `Error`, may be null.
   * @param {TreeSitterGrammar|undefined} [callback.grammar] - A {@link TreeSitterGrammar} or `undefined` if an error occurred.
   * @returns {void}
   */
  readGrammar(grammarPath, callback) {
    if (!callback) callback = () => {};
    CSON.readFile(grammarPath, (error, params = {}) => {
      if (error) return callback(error);
      let grammar;
      try {
        grammar = this.createGrammar(grammarPath, params);
      } catch (error) {
        return callback(error);
      }
      callback(null, grammar);
    });
  }

  /**
   * @public
   * @status extended
   *
   * Read a grammar synchronously but don't add it to the registry.
   *
   * @param {String} grammarPath - A `String` absolute file path to a grammar file.
   * @returns {TreeSitterGrammar}
   */
  readGrammarSync(grammarPath) {
    return this.createGrammar(grammarPath, CSON.readFileSync(grammarPath) || {});
  }

  createGrammar(grammarPath, params) {
    if (params.type !== "tree-sitter") {
      throw new Error(`Grammar must declare type 'tree-sitter': ${grammarPath}`);
    }
    return new TreeSitterGrammar(this, grammarPath, params);
  }

  /**
   * @category Grammars
   */

  /**
   * @public
   * @status extended
   *
   * Get all the grammars in this registry.
   *
   * @returns {Array<TreeSitterGrammar>} Registered grammar instances; excludes the null sentinel and unloaded stubs.
   */
  getGrammars() {
    // Settings can ask once per package card. Keep table order and omit
    // pending injection stubs, but give each caller its own editable array.
    this.registeredGrammars ??= Object.values(this.treeSitterGrammarsById).filter(
      (grammar) => grammar instanceof TreeSitterGrammar,
    );
    return this.registeredGrammars.slice();
  }

  validateTreeSitterInjectionNames(grammar, replacedGrammar = null) {
    for (const name of grammar.injectionNames) {
      const existing = this.treeSitterGrammarsByInjectionName.get(name);
      if (existing && existing !== grammar && existing !== replacedGrammar) {
        throw new Error(
          `Tree-sitter injection name '${name}' is declared by both ` +
            `'${existing.scopeName}' and '${grammar.scopeName}'`,
        );
      }
    }
  }

  registerTreeSitterInjectionNames(grammar) {
    for (const name of grammar.injectionNames) {
      this.treeSitterGrammarsByInjectionName.set(name, grammar);
    }
  }

  unregisterTreeSitterInjectionNames(grammar) {
    for (const name of grammar.injectionNames) {
      if (this.treeSitterGrammarsByInjectionName.get(name) === grammar) {
        this.treeSitterGrammarsByInjectionName.delete(name);
      }
    }
  }

  // Match a language string produced by an injection point to one explicit
  // alias owned by a Tree-sitter grammar.
  treeSitterGrammarForLanguageString(languageString) {
    const normalizedName = normalizeInjectionName(languageString);
    if (!normalizedName) return null;
    return this.treeSitterGrammarsByInjectionName.get(normalizedName) ?? null;
  }
};

function normalizeInjectionName(value) {
  if (typeof value !== "string") return null;
  const normalized = value.trim().toLowerCase();
  return normalized || null;
}

function getGrammarSelectionContent(buffer) {
  return buffer.getTextInRange(Range(Point(0, 0), buffer.positionForCharacterIndex(1024)));
}
