const { advanceInjectionPlan, finishInjectionPlanInChunks } = require("./injection-plan");
const {
  collectInjectionCandidateNodes,
  collectStaticInjectionCandidates,
  queryStaticInjectionCandidates,
  queryInjectionCandidateNodes,
  collectIndentationInjectionCandidates,
  canOmitStaticInjections,
} = require("./injection-candidates");
const {
  prepareCombinedInjectionMember,
  commitCombinedInjections,
  discardPreparedCombinedMembers,
} = require("./combined-injections");
const { collectSyntaxBoundaries } = require("./highlighting/syntax-boundaries");
const {
  runQuery,
  boundedQueryRange,
  withPredicateTextBudget,
  checkPredicateTextLength,
  QueryBudgetExceeded,
} = require("./query/query-budget");
const TreeSitterParser = require("./parser");
const {
  LayerHighlightIterator,
  NullLayerHighlightIterator,
} = require("./highlighting/highlight-iterator");
const captureQuery = require("./query/query-cache");
const Point = require("../../text/point");
const Range = require("../../text/range");
const { CompositeDisposable } = require("@lumine-code/event-kit");
const ScopeResolver = require("../scopes/scope-resolver");
const FoldResolver = require("./fold-resolver");
const {
  comparePoints,
  rangeForNode,
  nodeBreadth,
  isBetweenPoints,
  matchesAnyNode,
} = require("./node-helpers");
const TreeSitterRangeList = require("./range-list");
const TreeSitterInvalidationRanges = require("./highlighting/invalidation-ranges");
const {
  MINIMUM_BOUNDARY_DISTANCE,
  rangeToTreeSitterRangeSpec,
  smallFragmentRegions,
  splitIncludedRanges,
} = require("./parse-ranges");

const OPTIONAL_QUERY_TYPES = new Set(["localsQuery", "tagsQuery", "parseBoundariesQuery"]);
const ANCILLARY_QUERY_TYPES = ["foldsQuery", "indentsQuery"];
const MAX_RANGE = new Range(Point.ZERO, Point.INFINITY).freeze();

class GrammarLoadError extends Error {
  constructor(grammar, queryType, originalError = null) {
    super(
      `Grammar ${grammar.scopeName} failed to load its ${queryType}. Please fix this error or contact the maintainer.`,
    );
    this.name = "GrammarLoadError";
    this.queryType = queryType;
    this.originalError = originalError;
  }
}

// Manages all aspects of a given language's parsing duties over a given region
// of the buffer.
//
// The base `LanguageLayer` that's in charge of the entire buffer is the "root"
// `LanguageLayer`. Other `LanguageLayer`s are created when injections are
// required. Those injected languages may require injections themselves,
// meaning a layer could be of arbitrary depth.
//
// For example: a PHP file could inject an HTML grammar, which in turn injects
// a JavaScript grammar for `SCRIPT` blocks, which in turn injects a regex
// grammar for regular expressions.
//
// Thus, for many editor-related tasks that depend on the context of the
// cursor, we should figure out how many different `LanguageLayer`s are
// operating in that particular region, and either (a) compose their output or
// (b) choose the output of the most specific layer that meets our needs,
// depending on the task.
//
class LanguageLayer {
  constructor(marker, languageMode, grammar, depth, injectionPoint) {
    this.marker = marker;
    this.languageMode = languageMode;
    this.languageMode.invalidateSyntaxSnapshot();
    this.buffer = this.languageMode.buffer;
    this.grammar = grammar;
    this.grammarGeneration = grammar.queryLoadGeneration;
    this.depth = depth;
    this.injectionPoint = injectionPoint;
    this.rangeList = new TreeSitterRangeList();

    this.nodesToInvalidateOnChange = new TreeSitterInvalidationRanges();
    this.foldNodesToInvalidateOnChange = new TreeSitterInvalidationRanges();

    this.tree = null;
    this.lastSyntaxTree = null;
    this.injectionTopologyTree = null;

    this.subscriptions = new CompositeDisposable();

    this.injectionPointVersion = 0;
    this.injectionPopulationNeedsRetry = false;
    this.pendingInjectionPopulationRequests = [];
    this.injectionPopulationDrainPromise = null;
    this.pendingQueryReloadTypes = new Set();
    this.queryReloadPromise = null;
    this.queryLoadPromises = new Map();
    this.requestedQueryTypes = new Set();
    this.queryLoadFailures = new Map();
    this.queryRequestVersions = new Map();
    this.cancelAncillaryQueryLoad = null;
    this.currentRangesCache = undefined;
    this.lastIncludedRanges = null;
    this.includedRangesAreCurrent = false;
    this.rootRangesRestricted = false;
    this.rootRangePolicyNeedsUpdate = false;
    this.rootRangeSet = null;
    this.rootIncludedRanges = null;

    const handleInjectionPointChanges = () => {
      // When we add or remove injection points on this grammar, this language
      // layer must repopulate its injections.
      this.injectionPointVersion++;
      this.languageMode.invalidateSyntaxConfiguration();
      this._populateInjections(MAX_RANGE, null);
    };

    this.subscriptions.add(
      this.grammar.onDidAddInjectionPoint(handleInjectionPointChanges),
      this.grammar.onDidRemoveInjectionPoint(handleInjectionPointChanges),
    );

    this.currentRangesLayer = this.buffer.addMarkerLayer();
    this.ready = false;
    this.queries = {};

    // The markers that hold all the language layer children of this layer.
    this.childLayerMarkers = new Set();
    // Combined injections keep leaf discovery markers separate from their
    // shared parser's extent, so editing one member never widens discovery to
    // every other member of the document.
    this.combinedInjectionGroups = new Map();
    this.combinedInjectionMembersLayer = null;
    // All language strings that were given to us by injection points in the
    // past, but could not be matched to grammars.
    this.unrecognizedLanguageStrings = new Set();
    this.recognizedLanguageStrings = new Set();

    // A constructor can't go async, so all our async administrative tasks hang
    // off this promise. We can `await this.languageLoaded` later on.
    const finishInitialization = (loaded) => {
      if (!loaded || this.destroyed) return;
      // This used to be called only in dev mode. But there are other use cases
      // for dynamically reloading queries, so now we observer for changes in a
      // grammar's queries in all cases.
      //
      // The grammar itself, however, will still only watch the query files
      // themselves for changes if we're in dev mode.
      this.observeQueryChanges();

      this.tree = null;
      this.scopeResolver = new ScopeResolver(this, (name) => this.languageMode.idForScope(name));
      this.foldResolver = new FoldResolver(this.buffer, this);
      // Reusing a grammar must keep the warm path synchronous. Only a cold
      // compile is deferred; attaching the grammar's cached handle is cheap.
      for (const queryType of ANCILLARY_QUERY_TYPES) {
        const query = this.grammar.queryCache.get(queryType);
        if (query) this.adoptQuery(queryType, query);
      }

      // What should our language scope name be? Should we even have one?
      let languageScope;
      if (depth === 0) {
        languageScope = this.grammar.scopeName;
      } else {
        // Injections can control the base scope name of the grammar being
        // injected.
        languageScope = injectionPoint.languageScope;

        // The `languageScope` parameter can be a function. That means we won't
        // decide now; we'll decide later on a range-by-range basis.

        // Honor an explicit `null`, but fall back to the default scope name
        // otherwise.
        if (languageScope === undefined) {
          languageScope = this.grammar.scopeName;
        }
      }

      this.languageScope = languageScope;
      if (languageScope === null || typeof languageScope === "function") {
        // If `languageScope` is a function, we'll still often end up with a
        // `languageScopeId` (or several); we just won't be able to compute it
        // ahead of time.
        this.languageScopeId = null;
      } else {
        this.languageScopeId = this.languageMode.idForScope(languageScope);
      }
      this.ready = true;
    };
    const warmLanguage = this.grammar.getLanguageSync();
    if (
      this.languageMode.shouldParseSynchronously() &&
      warmLanguage &&
      this.grammar._queryFilesLoaded
    ) {
      this.language = warmLanguage;
      this.languageMode.registerGrammarForLanguage(warmLanguage, this.grammar);
      const queries = ["highlightsQuery", "injectionsQuery"];
      if (this.depth === 0 || this.grammar.queryPaths?.parseBoundariesInjections === true)
        queries.push("parseBoundariesQuery");
      for (const queryType of queries) {
        if (!grammar[queryType]) continue;
        this.requestedQueryTypes.add(queryType);
        try {
          this.queries[queryType] = grammar.getQuerySync(queryType);
        } catch (error) {
          grammar.reportQueryError(error, queryType);
        }
      }
      finishInitialization(true);
      this.languageLoaded = Promise.resolve(true);
      return;
    }
    this.languageLoaded = this.grammar
      .getLanguage()
      .then((language) => {
        if (this.destroyed) return false;
        this.language = language;
        this.languageMode.registerGrammarForLanguage(language, this.grammar);
        // All queries are optional. Regular expression language layers, for
        // instance, don't really have a need for any queries other than
        // `highlightsQuery`, and some kinds of layers don't even need
        // `highlightsQuery`.
        let queries = ["highlightsQuery", "injectionsQuery"];
        if (this.depth === 0 || this.grammar.queryPaths?.parseBoundariesInjections === true)
          queries.push("parseBoundariesQuery");
        let promises = [];
        let failures = [];

        for (let queryType of queries) {
          if (grammar[queryType]) {
            this.requestedQueryTypes.add(queryType);
            let promise = this.grammar
              .getQuery(queryType)
              .then((query) => {
                if (this.destroyed) return;
                this.queries[queryType] = query;
              })
              .catch((error) => {
                if (this.destroyed) return;
                if (error.name === "AbortError") {
                  this.destroy();
                  return;
                }
                // Collect every failure instead of letting `Promise.all`
                // reject on the first one; each broken query is reported
                // individually below, and the layer still activates.
                failures.push(new GrammarLoadError(grammar, queryType, error));
              });
            promises.push(promise);
          }
        }
        return Promise.all(promises).then(() => {
          if (this.destroyed) return false;
          for (let failure of failures) {
            grammar.reportQueryError(failure.originalError ?? failure, failure.queryType);
          }
          if (failures.some((failure) => failure.queryType === "highlightsQuery")) {
            // Recover by setting an empty `highlightsQuery` so that we don't
            // propagate errors.
            grammar.setQueryForTest("highlightsQuery", `; (placeholder)`);
          }
          return true;
        });
      })
      .then(finishInitialization)
      .catch((error) => {
        if (error.name === "AbortError") {
          this.destroy();
          return;
        }
        if (!this.destroyed) throw error;
      });
  }

  inspect() {
    let { scopeName } = this.grammar;
    return `[LanguageLayer ${scopeName || "(anonymous)"} depth=${this.depth} file=${this.buffer.getPath()}]`;
  }

  destroy() {
    if (this.destroyed) {
      return;
    }
    this.destroyed = true;
    this.languageMode.invalidateSyntaxSnapshot();
    this.parseAbort?.abort();
    this.backgroundTree = null;
    this.errorFreeTree = null;
    this.cancelAncillaryQueryLoad?.();
    this.cancelAncillaryQueryLoad = null;
    this.injectionPointVersion++;
    this.pendingInjectionPopulationRequests.length = 0;
    this.pendingQueryReloadTypes.clear();
    this.queryLoadPromises.clear();
    this.queryLoadFailures.clear();
    this.currentRangesCache = null;
    this.lastIncludedRanges = null;
    this.includedRangesAreCurrent = false;

    this.tree = null;
    this.lastSyntaxTree = null;

    this.injectionTopologyTree = null;
    this.marker?.parentLanguageLayer?.childLayerMarkers.delete(this.marker);
    this.marker?.destroy();
    this.currentRangesLayer?.destroy();
    this.combinedInjectionMembersLayer?.destroy();
    this.combinedInjectionGroups.clear();
    this.foldResolver?.reset();
    this.scopeResolver?.destroy();
    this.subscriptions.dispose();
    this.queries = {};

    const childLayerMarkers = [...this.childLayerMarkers];
    this.childLayerMarkers.clear();
    for (const marker of childLayerMarkers) {
      marker.languageLayer.destroy();
    }
  }

  // Start ancillary work only after this layer has published its first tree.
  scheduleAncillaryQueries() {
    if (
      this.destroyed ||
      this.cancelAncillaryQueryLoad ||
      this.grammar.queryLoadGeneration !== this.grammarGeneration ||
      this.grammar.getLanguageSync() !== this.language
    )
      return;
    const needsLoad = (type) =>
      typeof this.grammar[type] === "string" &&
      !this.queries[type] &&
      !this.queryLoadFailures.has(type);
    if (!ANCILLARY_QUERY_TYPES.some(needsLoad)) return;
    this.cancelAncillaryQueryLoad = this.languageMode.scheduleAfterHighlightPaint(() => {
      this.cancelAncillaryQueryLoad = null;
      if (this.destroyed || this.grammar.queryLoadGeneration !== this.grammarGeneration) return;
      const queryType = ANCILLARY_QUERY_TYPES.find(needsLoad);
      if (!queryType) return;
      // One compile per rendering opportunity also avoids combining two cold
      // compiles into a single long task. Demanded loads share this promise.
      this.ensureQuery(queryType).then(
        () => this.scheduleAncillaryQueries(),
        (error) => {
          if (!this.destroyed) {
            console.error(`Error loading deferred queries for ${this.grammar.scopeName}`, error);
          }
        },
      );
    });
  }

  ensureQuerySync(queryType) {
    if (this.destroyed || typeof this.grammar[queryType] !== "string") return null;
    this.requestedQueryTypes.add(queryType);
    if (this.queries[queryType]) return this.queries[queryType];
    const source = this.grammar[queryType];
    const generation = this.grammar.queryLoadGeneration;
    const failed = this.queryLoadFailures.get(queryType);
    if (failed?.source === source && failed.generation === generation) return null;
    if (this.grammar.getLanguageSync() !== this.language) return null;
    try {
      const query = this.grammar.getQuerySync(queryType);
      if (this.destroyed || generation !== this.grammar.queryLoadGeneration) return null;
      this.adoptQuery(queryType, query);
      this.queryLoadFailures.delete(queryType);
      return query;
    } catch (error) {
      if (error.name !== "AbortError" && generation === this.grammar.queryLoadGeneration) {
        this.queryLoadFailures.set(queryType, { source, generation });
        this.grammar.reportQueryError(error, queryType);
      }
      return null;
    }
  }

  adoptQuery(queryType, query) {
    const previous = this.queries[queryType];
    if (!query || query === previous) return;
    this.queries[queryType] = query;
    if (queryType === "foldsQuery" && this.tree) {
      this.foldResolver.reset();
      this.languageMode.emitRangeUpdate(this.getExtent());
    }
  }

  // Reload a query of a given type from the grammar.
  ensureQuery(queryType) {
    if (this.destroyed || typeof this.grammar[queryType] !== "string") {
      return Promise.resolve(null);
    }
    this.requestedQueryTypes.add(queryType);
    if (this.queries[queryType]) return Promise.resolve(this.queries[queryType]);
    const pending = this.queryLoadPromises.get(queryType);
    if (pending) return pending;
    const failed = this.queryLoadFailures.get(queryType);
    if (
      failed?.source === this.grammar[queryType] &&
      failed.generation === this.grammar.queryLoadGeneration
    ) {
      return Promise.resolve(null);
    }
    const promise = this.loadRequestedQuery(queryType).finally(() => {
      if (this.queryLoadPromises.get(queryType) === promise)
        this.queryLoadPromises.delete(queryType);
    });
    this.queryLoadPromises.set(queryType, promise);
    return promise;
  }

  async loadRequestedQuery(queryType) {
    while (!this.destroyed && typeof this.grammar[queryType] === "string") {
      const source = this.grammar[queryType];
      const generation = this.grammar.queryLoadGeneration;
      const version = this.queryRequestVersions.get(queryType);
      let query;
      try {
        query = await this.grammar.getQuery(queryType);
      } catch (error) {
        if (
          this.destroyed ||
          error.name === "AbortError" ||
          generation !== this.grammar.queryLoadGeneration
        )
          return null;
        if (
          source !== this.grammar[queryType] ||
          version !== this.queryRequestVersions.get(queryType)
        )
          continue;
        this.queryLoadFailures.set(queryType, { source, generation });
        this.grammar.reportQueryError(error, queryType);
        return null;
      }
      if (this.destroyed || generation !== this.grammar.queryLoadGeneration || !query) return null;
      if (
        source !== this.grammar[queryType] ||
        version !== this.queryRequestVersions.get(queryType)
      )
        continue;
      this.adoptQuery(queryType, query);
      this.queryLoadFailures.delete(queryType);
      return query;
    }
    return null;
  }

  async reloadGrammarQuery(queryType) {
    if (typeof this.grammar[queryType] !== "string") {
      return;
    }
    const query = await this.loadRequestedQuery(queryType);
    if (this.destroyed || !query) return;
    if (queryType === "injectionsQuery") {
      this.injectionPointVersion++;
      await this._populateInjections(MAX_RANGE, null);
      if (this.destroyed) return;
    }
    if (queryType === "foldsQuery") {
      this.foldResolver.reset();
    }

    // Force a re-highlight of this layer's entire region.
    let range = this.getExtent();
    this.nodesToInvalidateOnChange.clear();
    this.foldNodesToInvalidateOnChange.clear();
    this.languageMode.emitRangeUpdate(range);
  }

  // Observe the grammar for changes in queries.
  //
  // This won't happen very often. It can happen if a user edits a grammar’s
  // query files, but those edits are only monitored in dev mode.
  //
  // It can also happen if an installed package uses an API on
  // {@link TreeSitterGrammar} to modify a query after initial load.
  observeQueryChanges() {
    this.subscriptions.add(
      this.grammar.onDidChangeQuery(({ queryType }) => {
        this.languageMode.invalidateSyntaxRequestEpoch();
        return this.scheduleQueryReload(queryType);
      }),
    );
  }

  scheduleQueryReload(queryType) {
    if (this.destroyed) return null;
    this.languageMode.invalidateSyntaxSnapshot();
    this.queryRequestVersions.set(queryType, (this.queryRequestVersions.get(queryType) ?? 0) + 1);
    this.queryLoadFailures.delete(queryType);
    if (OPTIONAL_QUERY_TYPES.has(queryType) && !this.requestedQueryTypes.has(queryType))
      return null;
    this.pendingQueryReloadTypes.add(queryType);
    if (this.queryReloadPromise) return this.queryReloadPromise;

    const reloadPromise = this.drainQueryReloads();
    this.queryReloadPromise = reloadPromise;
    reloadPromise.then(
      () => this.finishQueryReload(reloadPromise),
      (error) => {
        console.error(`Error reloading Tree-sitter queries for ${this.grammar.scopeName}`, error);
        this.finishQueryReload(reloadPromise);
      },
    );
    return reloadPromise;
  }

  async drainQueryReloads() {
    while (!this.destroyed && this.pendingQueryReloadTypes.size > 0) {
      const queryType = this.pendingQueryReloadTypes.values().next().value;
      this.pendingQueryReloadTypes.delete(queryType);
      await this.reloadGrammarQuery(queryType);
    }
  }

  finishQueryReload(reloadPromise) {
    if (this.queryReloadPromise !== reloadPromise) return;
    this.queryReloadPromise = null;
    if (!this.destroyed && this.pendingQueryReloadTypes.size > 0) {
      this.scheduleQueryReload(this.pendingQueryReloadTypes.values().next().value);
    }
    if (!this.destroyed) this.languageMode.publishCurrentLayers();
  }

  getExtent() {
    return this.marker?.getRange() ?? this.languageMode.buffer.getRange();
  }

  canHighlightRevision(revision) {
    return (
      !this.destroyed &&
      this.tree?.revision === revision &&
      this.injectionTopologyTree === this.tree &&
      this.injectionTopologyVersion === this.injectionPointVersion &&
      !this.treeIsDirty &&
      !this.updateRequested &&
      !this.rootRangePolicyNeedsUpdate &&
      !this.injectionPopulationNeedsRetry &&
      !this.queryReloadPromise
    );
  }

  canAdoptUnchangedTree(revision) {
    return (
      !this.destroyed &&
      this.tree &&
      this.tree.revision !== revision &&
      this.backgroundTree &&
      this.backgroundTree.language === this.language &&
      !this.updating &&
      !this.updateRequested &&
      !this.injectionPopulationNeedsRetry &&
      !this.injectionPopulationDrainPromise &&
      !this.queryReloadPromise &&
      this.marker?.parentLanguageLayer?.canHighlightRevision(revision)
    );
  }

  currentParserRanges() {
    return (this.getCurrentRanges() ?? []).map((range) =>
      rangeToTreeSitterRangeSpec(range, this.buffer),
    );
  }

  reuseUnchangedTree(ranges) {
    const { previous, text, revision, edits } = this.languageMode.document.capture(
      this.backgroundTree,
    );
    return (
      previous &&
      TreeSitterParser.reuseSnapshot(previous, text, {
        edits,
        revision,
        includedRanges: ranges,
      })
    );
  }

  adoptUnchangedTree(tree, ranges) {
    this.languageMode.backgroundSnapshots.add(tree);
    this.tree = this.lastSyntaxTree = tree;
    this.setBackgroundTree(tree);
    this.treeIsDirty = false;
    this.includedRangesAreCurrent = true;
    this.lastIncludedRanges = ranges;
    this.nodesToInvalidateOnChange.rebase();
    this.foldNodesToInvalidateOnChange.rebase();
    this.scopeResolver.reset();
    const editedRange = this.editedRange;
    this.editedRange = null;
    if (this.hasInjectionDescendants())
      return this._populateInjections(editedRange ?? this.getExtent(), null);
    this.markInjectionTopology();
  }

  markInjectionTopology(topologyChanged = false) {
    if (!this.languageMode.highlightRangeWaiters || this.pendingInjectionPopulationRequests.length)
      return;
    this.injectionTopologyTree = this.tree;
    this.injectionTopologyVersion = this.injectionPointVersion;
    this.languageMode.wakeHighlightRangeWaiters(this, topologyChanged);
  }

  // Given a grammar, returns whether the grammar might be used for this
  // layer's current injection points.
  //
  // Optionally accepts a `Map` so that it can cache results across a large
  // number of calls.
  injectionPointsMatchGrammar(grammar, cache = null) {
    let matches = (lang, grammar, cache) => {
      if (cache && cache.has(lang)) {
        return cache.get(lang) === grammar;
      }
      let match = this.languageMode.grammarForLanguageString(lang);
      if (cache) {
        cache.set(lang, match);
      }
      return match === grammar;
    };

    // Would this grammar have been a candidate for injection _instead_ of a
    // grammar that handled one of our active injections?
    for (let { languageString: lang } of this.childLayerMarkers) {
      if (matches(lang, grammar, cache)) return true;
    }
    // Would this grammar have matched a language string that we were unable to
    // match to an injection on this layer previously?
    for (let lang of Array.from(this.unrecognizedLanguageStrings)) {
      if (matches(lang, grammar, cache)) return true;
    }
    // A static rule may recognize a grammar but reject its owner through the
    // target's content filter. Replacing that filter still needs rediscovery.
    for (const lang of this.recognizedLanguageStrings) {
      if (matches(lang, grammar, cache)) return true;
    }
    // A fixed query can skip discovery while its targets are absent. Consult
    // its declared names so registration can discover matches in existing text.
    for (const { languageName } of this.queries.injectionsQuery?.injectionDescriptors?.values() ??
      []) {
      if (languageName && matches(languageName, grammar, cache)) return true;
    }
    return false;
  }

  // Determine whether a newly added or changed grammar warrants a
  // reexamination of this layer's injections.
  updateInjectionsForGrammar(grammar, cache = null) {
    // Changes to both buffer contents and the grammar's injection points each
    // independently trigger re-evaluation of injections. This code path is
    // solely for deciding whether the presence of a specific new or altered
    // grammar has implications for our current injections.
    //
    // Since reworking _all_ our injections is costly, we try to avoid it. If
    // we can demonstrate that this grammar would not be used even if we _did_
    // rebuild all injections on this layer from scratch, then we'll have
    // proven that this step can be skipped.
    // An in-flight plan has not published its recognized or unrecognized
    // language strings yet. If a grammar arrives while that plan is yielded,
    // consulting only the committed layer state can miss it permanently: the
    // old plan may resume, cache the earlier failed lookup, and commit the
    // language string as unrecognized after this notification has passed.
    // Queueing another full population is cheap here because the drain
    // coalesces requests, and grammar registrations are rare compared with
    // buffer edits.
    if (this.injectionPopulationDrainPromise || this.injectionPointsMatchGrammar(grammar, cache)) {
      this.injectionPointVersion++;
      this._populateInjections(MAX_RANGE, null);
    }

    let childLayers = Array.from(this.childLayerMarkers).map((m) => m.languageLayer);
    for (let child of childLayers) {
      child.updateInjectionsForGrammar(grammar, cache);
    }
  }

  // Run a highlights query for the given range and process the raw captures
  // through a `ScopeResolver`.
  getSyntaxBoundaries(from, to, options = {}) {
    const budget = this.languageMode.queryBudget ?? {};
    const now = budget.now ?? (() => performance.now());
    const timeoutMs = () =>
      Math.max(0, options.deadline == null ? (budget.timeoutMs ?? 25) : options.deadline - now());
    for (let attempt = 0; ; attempt++) {
      try {
        const outcome = withPredicateTextBudget(
          () => this.getBudgetedSyntaxBoundaries(from, to, options),
          { ...budget, timeoutMs: timeoutMs() },
        );
        if (outcome.complete) return outcome.value;
        throw new QueryBudgetExceeded(outcome.reason);
      } catch (error) {
        if (
          !options.presentation &&
          attempt === 0 &&
          options.deadline == null &&
          error.code === "ERR_SYNTAX_QUERY_BUDGET" &&
          error.reason === "timeout" &&
          this.buffer.characterIndexForPosition(this.buffer.clipPosition(to)) -
            this.buffer.characterIndexForPosition(this.buffer.clipPosition(from)) <=
            65536
        )
          continue;
        if (!options.presentation || error.code !== "ERR_SYNTAX_QUERY_BUDGET") throw error;
        // Keep base language scopes, but never present a truncated query as exact.
        const fallback = this.getBudgetedSyntaxBoundaries(from, to, {
          ...options,
          skipCaptures: true,
        });
        fallback[2] = error.reason;
        return fallback;
      }
    }
  }

  getBudgetedSyntaxBoundaries(from, to, options = {}) {
    return collectSyntaxBoundaries(this, from, to, options);
  }

  buildHighlightIterator(options = {}) {
    if (this.tree) {
      const iterator = new LayerHighlightIterator(this, this.tree);
      iterator.queryOptions = options;
      return iterator;
    } else {
      return new NullLayerHighlightIterator(this);
    }
  }

  handleTextChange(edit) {
    this.nodesToInvalidateOnChange.edit(edit);
    this.foldNodesToInvalidateOnChange.edit(edit);
    // Any text change within the layer invalidates our cached fold boundary
    // tree. This usually isn't a big deal because the language mode's own cache
    // is able to adjust when content shifts up and down, so typically only the
    // ranges that actually change will have fold data re-queried.
    if (this.foldResolver) {
      this.foldResolver.reset();
    }
    const sameExtent =
      edit.oldEndIndex === edit.newEndIndex &&
      Point.fromObject(edit.oldEndPosition).isEqual(edit.newEndPosition);
    const editedRange = new Range(edit.startPosition, edit.oldEndPosition);
    if (
      this.marker?.combinedInjectionGroup &&
      this.tree &&
      sameExtent &&
      this.currentRangesCache?.length &&
      !this.currentParsePromise &&
      this.currentRangesLayer.findMarkers({ intersectsRange: editedRange }).length === 0
    ) {
      // A combined owner spans holes between its actual parser ranges. An
      // equal-extent edit strictly inside a hole changes neither parser input
      // nor coordinates; tree.edit would only make this valid tree look dirty.
      // Descendant callbacks still receive the same local discovery range.
      // Boundary touches and edits during a parse retain the full path.
      if (this.hasInjectionDescendants()) {
        this.editedRange = this.editedRange ? this.editedRange.union(editedRange) : editedRange;
      }
      return;
    }
    const containingRange = this.currentRangesCache
      ? this.currentRangeContainingPoint(edit.startPosition)
      : null;
    // Equal-length edits wholly inside one included range (or wholly outside
    // every range) cannot move any of its boundaries or absolute indices.
    const rangesUnmoved =
      sameExtent &&
      this.currentRangesCache !== undefined &&
      (containingRange?.containsRange(editedRange) ||
        this.currentRangesLayer.findMarkers({ intersectsRange: editedRange }).length === 0);
    if (!rangesUnmoved) {
      this.currentRangesCache = undefined;
      this.includedRangesAreCurrent = false;
    }

    const { startPosition, oldEndPosition, newEndPosition } = edit;

    if (this.tree) {
      // We're tentatively marking this tree as dirty; we won't know if it
      // needs to be reparsed until the transaction is done. If it doesn't,
      // that means that the edits didn't encroach on the contents of the
      // layer, and we'll mark those trees as clean at the end of the
      // transaction.
      this.treeIsDirty = true;
      if (this.editedRange) {
        if (startPosition.isLessThan(this.editedRange.start)) {
          this.editedRange.start = startPosition;
        }
        if (oldEndPosition.isLessThan(this.editedRange.end)) {
          this.editedRange.end = newEndPosition.traverse(
            this.editedRange.end.traversalFrom(oldEndPosition),
          );
        } else {
          this.editedRange.end = newEndPosition;
        }
      } else {
        this.editedRange = new Range(startPosition, newEndPosition);
      }
    }
  }

  update(nodeRangeSet, params = {}) {
    if (this.destroyed) return false;
    if (this.updating) {
      this.updateRequested = true;
      this.pendingNodeRangeSet = nodeRangeSet;
      return false;
    }
    this.updating = true;
    this.injectionTopologyTree = null;
    this.languageMode.invalidateSyntaxSnapshot();
    this.languageMode.publicationPending = true;
    const needsRetry = () =>
      !params.initialInjectionUpdateAborted &&
      !this.destroyed &&
      (this.updateRequested ||
        this.injectionPopulationNeedsRetry ||
        this.rootRangePolicyNeedsUpdate ||
        !this.tree ||
        this.treeIsDirty ||
        this.tree.revision !== this.buffer.getTextRevision());
    const next = () => (needsRetry() ? run() : true);
    const afterParse = () => {
      if (this.depth === 0 && this.tree?.revision === this.buffer.getTextRevision()) {
        const advanced = this.languageMode.advanceUnchangedLayers();
        if (advanced?.then) return advanced.then(next);
      }
      return next();
    };
    const run = () => {
      if (this.destroyed) return false;
      if (!this.ready) return this.languageLoaded.then(run);
      if (
        this.depth > 0 &&
        this.marker?.parentLanguageLayer?.tree?.revision !== this.buffer.getTextRevision()
      ) {
        this.requestInjectionParentRetry({ layer: this.marker?.parentLanguageLayer });
        return false;
      }
      if (this.depth === 0) {
        const pending = this.languageMode.waitForRootUpdate();
        if (pending) return pending.then(run);
      }
      this.updateRequested = false;
      if (this.pendingNodeRangeSet) {
        nodeRangeSet = this.pendingNodeRangeSet;
        this.pendingNodeRangeSet = null;
      }
      params = {
        ...params,
        async: !this.languageMode.shouldParseSynchronously(),
        initialInjectionUpdateAborted: false,
      };
      const result = this._performUpdate(nodeRangeSet, params);
      return result?.then ? result.then(afterParse) : afterParse();
    };
    try {
      const result = run();
      if (result?.then) {
        const pending = result.finally(() => {
          if (this.currentParsePromise === pending) this.currentParsePromise = null;
          this.updating = false;
        });
        this.currentParsePromise = pending;
        return pending;
      }
      this.updating = false;
      return result;
    } catch (error) {
      this.updating = false;
      throw error;
    }
  }

  resolveRootRangeSet() {
    const registration = this.languageMode.grammarRegistry?.rootLanguageRangesByBuffer?.get(
      this.buffer,
    );
    const requested = registration
      ? (this.languageMode.readCallbackConfiguration(() => registration.provider(this.buffer)) ??
        null)
      : null;
    this.rootRangePolicyNeedsUpdate = false;
    if (requested === null) {
      if (this.rootRangesRestricted) {
        this.rootRangesRestricted = false;
        this.rootRangeSet.version++;
        this.injectionPointVersion++;
        this.rootIncludedRanges = null;
        for (const marker of this.currentRangesLayer.getMarkers()) marker.destroy();
        this.currentRangesCache = null;
        this.lastIncludedRanges = null;
        this.rootRangeInvalidationPending = true;
      }
      return null;
    }
    if (!Array.isArray(requested))
      throw new TypeError("A range provider must return ranges or null");
    const ranges = requested.map((range) => this.buffer.clipRange(Range.fromObject(range)));
    ranges.sort((a, b) => a.compare(b));
    const normalized = [];
    for (const range of ranges) {
      const previous = normalized.at(-1);
      if (previous && !previous.end.isLessThan(range.start)) {
        normalized[normalized.length - 1] = previous.union(range);
      } else {
        normalized.push(range);
      }
    }
    if (normalized.length === 0) {
      const eof = this.buffer.getEndPosition();
      normalized.push(new Range(eof, eof));
    }
    const current = this.rootRangesRestricted ? this.getCurrentRanges() : null;
    const changed =
      !current ||
      current.length !== normalized.length ||
      current.some((range, index) => !range.isEqual(normalized[index]));
    this.rootRangeSet ??= {
      isRootLanguageRangeSet: true,
      version: 0,
      rangesUnchanged: true,
      getRanges: () => this.rootIncludedRanges,
    };
    if (changed) {
      this.rootRangeSet.version++;
      this.injectionPointVersion++;
      this.rootRangeInvalidationPending = true;
    }
    this.rootRangesRestricted = true;
    this.rootIncludedRanges = normalized.map((range) =>
      rangeToTreeSitterRangeSpec(range, this.buffer),
    );
    // Marker positions already follow edits, including a moving EOF. Reuse them
    // unless the provider actually changed which source belongs to the language.
    if (changed) this.setCurrentRanges(this.rootIncludedRanges);
    else {
      this.currentRangesCache = normalized;
      this.lastIncludedRanges = this.rootIncludedRanges;
      this.includedRangesAreCurrent = true;
    }
    return this.rootRangeSet;
  }

  injectionParentSnapshotIsCurrent({ layer, tree, injectionPointVersion }) {
    return Boolean(
      layer &&
      tree &&
      !layer.destroyed &&
      layer.tree === tree &&
      layer.injectionPointVersion === injectionPointVersion &&
      tree.revision === this.buffer.getTextRevision(),
    );
  }

  requestInjectionParentRetry(parentSnapshot) {
    const parentLayer = parentSnapshot?.layer;
    if (parentLayer && !parentLayer.destroyed) {
      parentLayer.injectionPopulationNeedsRetry = true;
    }
  }

  isSafeParseBoundary(index, position) {
    const length = this.buffer.getLength();
    if (index < 0 || index > length || this.buffer.characterIndexForPosition(position) !== index)
      return false;
    if (index === 0 || index === length) return true;
    const surrounding = this.buffer.getTextInRange(
      new Range(
        this.buffer.positionForCharacterIndex(index - 1),
        this.buffer.positionForCharacterIndex(index + 1),
      ),
    );
    const first = surrounding.charCodeAt(0);
    const second = surrounding.charCodeAt(1);
    return (
      surrounding !== "\r\n" &&
      !(
        surrounding.length === 2 &&
        first >= 0xd800 &&
        first <= 0xdbff &&
        second >= 0xdc00 &&
        second <= 0xdfff
      )
    );
  }

  getParseBoundaryCaptures(tree = this.tree) {
    const query = this.queries.parseBoundariesQuery;
    const root = tree.rootNode;
    const budget = this.languageMode.queryBudget ?? {};
    const now = budget.now ?? (() => performance.now());
    const deadline = now() + (budget.timeoutMs ?? 25);
    const source = this.languageMode.document.capture().text;
    const captureWindows = (node, options = {}) => {
      const execute = (options) => {
        const result = runQuery(query, node, options, {
          ...budget,
          timeoutMs: Math.max(0, deadline - now()),
        });
        if (!result.complete) throw new QueryBudgetExceeded(result.reason);
        return result.results;
      };
      const captures = [];
      const endIndex = node.endIndex;
      let startIndex = node.startIndex;
      // Preserve the single-call path for ordinary documents and shallow
      // groups; only large nodes need source windows around that same query.
      if (endIndex - startIndex <= 8192) return execute(options);
      let first = true;
      do {
        const window = boundedQueryRange(source, startIndex, endIndex, 8192);
        const results = execute(
          window.empty
            ? options
            : {
                ...options,
                startPosition: this.buffer.positionForCharacterIndex(window.startIndex),
                endPosition: this.buffer.positionForCharacterIndex(window.endIndex),
              },
        );
        for (const capture of results) {
          if (!first && capture.node.startIndex < startIndex) continue;
          if (window.endIndex < endIndex && capture.node.startIndex >= window.endIndex) continue;
          if (captures.length >= (budget.maxResults ?? 16000))
            throw new QueryBudgetExceeded("result-limit");
          captures.push(capture);
        }
        if (window.endIndex >= endIndex) break;
        startIndex = window.endIndex;
        first = false;
      } while (true);
      return captures;
    };
    const maxStartDepth = this.grammar.queryPaths?.parseBoundariesMaxStartDepth;
    if (!Number.isSafeInteger(maxStartDepth) || maxStartDepth < 0 || maxStartDepth > 32)
      return captureWindows(root);

    const shallow = captureWindows(root, { maxStartDepth });
    const keyFor = ({ name, node }) => `${name}:${node.id}`;
    const captures = [];
    const seen = new Set();
    const pending = [];
    const expanded = new Set();
    const wantedSuccessor = new Map();
    const anchoredTypes = new Set();
    const addCapture = (capture) => {
      const key = keyFor(capture);
      if (seen.has(key)) return;
      const { name, node } = capture;
      if (
        name === "parse.boundary" &&
        node.childCount > 0 &&
        typeof node.type === "string" &&
        Number.isSafeInteger(node.startIndex) &&
        Number.isSafeInteger(node.endIndex)
      ) {
        // Leading uncaptured padding can change without marking a group dirty.
        // Keep its first stable anchor, then only nearby successors of edits.
        if (!anchoredTypes.has(node.type)) {
          anchoredTypes.add(node.type);
          wantedSuccessor.set(node.type, node.startIndex);
        }
        if (node.hasChanges) wantedSuccessor.set(node.type, node.endIndex);
        else {
          const anchorEnd = wantedSuccessor.get(node.type);
          if (anchorEnd === undefined || node.startIndex < anchorEnd) return;
          if (node.endIndex >= anchorEnd + MINIMUM_BOUNDARY_DISTANCE)
            wantedSuccessor.delete(node.type);
        }
      }
      seen.add(key);
      captures.push(capture);
      pending.push(capture.node);
    };
    shallow.forEach(addCapture);
    const childOptions = { maxStartDepth: Math.max(1, maxStartDepth + 1) };
    while (pending.length) {
      const node = pending.pop();
      if (!node.hasChanges || node.childCount === 0 || expanded.has(node.id)) continue;
      expanded.add(node.id);
      captureWindows(node, childOptions).forEach(addCapture);
    }
    return captures;
  }

  getParseRanges(includedRanges) {
    // These are parser hints, never new ownership boundaries for injections.
    // A scanner must explicitly opt in and tolerate adjacent included ranges.
    this.parseCompactionEdits = [];
    this.parseBoundaryLimitedReason = null;
    const query = this.queries.parseBoundariesQuery;
    if (
      (this.depth !== 0 && this.grammar.queryPaths?.parseBoundariesInjections !== true) ||
      !this.backgroundTree ||
      !query
    )
      return includedRanges;
    if (this.backgroundTree.language !== this.grammar.getLanguageSync()) return includedRanges;
    const capture = this.languageMode.document.capture(this.backgroundTree);
    if (!capture.previous || TreeSitterParser.isBulkChange(capture.previous, capture.edits))
      return includedRanges;
    const tree = TreeSitterParser.prepareTree(capture.previous, capture.text, {
      edits: capture.edits,
    });
    const wasDirty = this.treeIsDirty;
    try {
      const length = this.buffer.getLength();
      let captures = this.getParseBoundaryCaptures(tree);
      const fragments = [];
      for (const { name, node } of captures) {
        if (name !== "parse.boundary") continue;
        const startIndex = node.startIndex;
        const endIndex = node.endIndex;
        if (endIndex - startIndex >= MINIMUM_BOUNDARY_DISTANCE) continue;
        fragments.push({
          startIndex,
          endIndex,
          startPosition: node.startPosition,
          endPosition: node.endPosition,
        });
      }
      // Repeated edits can accumulate reused tiny leaves. Mark only a bounded
      // contiguous region dirty without changing any byte or coordinate, so the
      // scanner can consolidate it during this parse. Reacquire nodes afterward.
      let compacted = false;
      for (const edit of smallFragmentRegions(fragments)) {
        if (
          includedRanges &&
          !includedRanges.some(
            (range) => edit.startIndex >= range.startIndex && edit.oldEndIndex <= range.endIndex,
          )
        )
          continue;
        if (
          !this.isSafeParseBoundary(edit.startIndex, edit.startPosition) ||
          !this.isSafeParseBoundary(edit.oldEndIndex, edit.oldEndPosition)
        )
          continue;
        tree.edit(edit);
        this.parseCompactionEdits.push(
          Object.freeze({
            startIndex: edit.startIndex,
            oldEndIndex: edit.oldEndIndex,
            newText: capture.text.slice(edit.startIndex, edit.oldEndIndex),
            startPosition: Object.freeze({ ...edit.startPosition }),
            oldEndPosition: Object.freeze({ ...edit.oldEndPosition }),
            newEndPosition: Object.freeze({ ...edit.newEndPosition }),
          }),
        );
        compacted = true;
      }
      if (compacted) {
        this.treeIsDirty = true;
        captures = this.getParseBoundaryCaptures(tree);
      }
      const boundaries = [];
      for (const { name, node } of captures) {
        if (name !== "parse.boundary") continue;
        const index = node.endIndex;
        if (index <= 0 || index >= length) continue;
        const position = node.endPosition;
        if (!this.isSafeParseBoundary(index, position)) continue;
        boundaries.push({ index, position });
      }
      return splitIncludedRanges(
        includedRanges ?? [rangeToTreeSitterRangeSpec(this.buffer.getRange(), this.buffer)],
        boundaries,
      );
    } catch (error) {
      if (error.code !== "ERR_SYNTAX_QUERY_BUDGET") throw error;
      // Boundary hints only optimize incremental reuse. Keep the original
      // language ownership and discard every tentative hint/compaction edit
      // when their scan cannot finish; syntax itself is still available.
      this.parseBoundaryLimitedReason = error.reason;
      this.parseCompactionEdits = [];
      this.treeIsDirty = wasDirty;
      return includedRanges;
    } finally {
      tree.delete();
    }
  }

  _performUpdate(nodeRangeSet, params = {}) {
    params.async = !this.languageMode.shouldParseSynchronously();
    // It's much more common in specs than in real life, but it's always
    // possible for a layer to get destroyed during the async period between
    // layer updates.
    if (this.destroyed) return;

    const injectionOnlyParent = nodeRangeSet?.injectionOnlyParentSnapshot;
    if (injectionOnlyParent && !this.injectionParentSnapshotIsCurrent(injectionOnlyParent)) {
      this.requestInjectionParentRetry(injectionOnlyParent);
      params.initialInjectionUpdateAborted = true;
      return;
    }
    if (
      nodeRangeSet?.injectionOnly &&
      nodeRangeSet.rangesUnchanged &&
      this.includedRangesAreCurrent &&
      this.tree &&
      this.tree === this.lastSyntaxTree &&
      !this.treeIsDirty &&
      this.tree.revision === this.buffer.getTextRevision() &&
      !this.injectionPopulationNeedsRetry &&
      !this.rootRangePolicyNeedsUpdate &&
      nodeRangeSet.getRanges(this.buffer) === this.lastIncludedRanges
    ) {
      const affectedRange = this.editedRange;
      this.lastTransactionEditedRange = affectedRange;
      this.editedRange = null;
      const included = this.lastIncludedRanges;
      const range =
        affectedRange ?? new Range(included[0].startPosition, included.at(-1).endPosition);
      // This is the existing discovery extent with no syntax changes. Keep
      // update's async/retry lifecycle, without parsing, publishing or freeing
      // the unchanged tree. No broader scan of external callback state is added.
      const finish = () => {
        if (this.destroyed) return;
        if (injectionOnlyParent && !this.injectionParentSnapshotIsCurrent(injectionOnlyParent)) {
          this.requestInjectionParentRetry(injectionOnlyParent);
          params.initialInjectionUpdateAborted = true;
        }
      };
      const result = this._populateInjections(range, nodeRangeSet);
      return result?.then ? result.then(finish) : finish();
    }

    if (
      !this.languageMode.shouldParseSynchronously() &&
      this.depth > 0 &&
      !this.tree &&
      !params.initialInjectionUpdateStarted
    ) {
      // The topology for this layer has already been committed. Defer only its
      // first parse so a burst of newly-ready injection layers shares one
      // renderer-task budget instead of each consuming a separate initial
      // parse allowance in the same microtask checkpoint.
      const parentLayer = this.marker?.parentLanguageLayer;
      const parentSnapshot = {
        layer: parentLayer,
        tree: parentLayer?.tree,
        injectionPointVersion: parentLayer?.injectionPointVersion,
      };
      params.async = true;
      return this.languageMode.scheduleInitialInjectionUpdate(() => {
        if (this.destroyed || !this.injectionParentSnapshotIsCurrent(parentSnapshot)) {
          // The included ranges were planned from an older parent tree. Let
          // the parent's in-flight update finish and retry reconciliation
          // instead of parsing invalid ranges or spinning this layer's retry
          // loop while the parent is waiting on it.
          this.requestInjectionParentRetry(parentSnapshot);
          params.initialInjectionUpdateAborted = true;
          return;
        }
        const updatePromise = this._performUpdate(nodeRangeSet, {
          ...params,
          initialInjectionUpdateStarted: true,
          initialInjectionParentSnapshot: parentSnapshot,
        });
        return Promise.resolve(updatePromise).finally(() => {
          if (!this.injectionParentSnapshotIsCurrent(parentSnapshot)) {
            this.requestInjectionParentRetry(parentSnapshot);
            params.initialInjectionUpdateAborted = true;
          }
        });
      }, this);
    }

    if (this.depth === 0) nodeRangeSet = this.resolveRootRangeSet();
    const rootRangeVersion = this.depth === 0 ? this.rootRangeSet?.version : null;
    let includedRanges = null;
    this.rangeList.clear();

    if (nodeRangeSet) {
      includedRanges = nodeRangeSet.getRanges(this.languageMode.buffer);
      if (includedRanges.length === 0) {
        // We have no ranges to inject into. This layer should no longer exist.
        const range = this.marker.getRange();
        this.destroy();
        this.languageMode.emitRangeUpdate(range);
        return;
      }
    }

    const language = this.grammar.getLanguageSync();
    const generation = this.grammar.queryLoadGeneration;
    const revision = this.buffer.getTextRevision();
    const context = {
      params,
      nodeRangeSet,
      includedRanges,
      rootRangeVersion,
      generation,
      revision,
    };
    if (!this.backgroundTree && this.languageMode.initialSyntaxSnapshot) {
      const tree = this.languageMode.initialSyntaxSnapshot.claim(
        this.languageMode,
        this,
        includedRanges,
      );
      if (tree?.language === language) {
        this.languageMode.backgroundSnapshots.add(tree);
        this.setBackgroundTree(tree);
      }
    }
    if (nodeRangeSet?.rangesUnchanged && this.backgroundTree && !this.treeIsDirty) {
      // An owner can change inside a hole without changing any parser input.
      // Preserve this optimization with a new immutable snapshot: callbacks
      // still need the current text between the included ranges.
      const capture = this.languageMode.document.capture(this.backgroundTree);
      const reused =
        capture.previous &&
        TreeSitterParser.reuseSnapshot(capture.previous, capture.text, {
          edits: capture.edits,
          revision,
          includedRanges,
        });
      if (reused) {
        this.languageMode.backgroundSnapshots.add(reused);
        this.languageMode.parseDetails.set(reused, { incremental: true });
        return this._applyParsedTree(reused, context);
      }
    }
    const parseRanges = this.getParseRanges(includedRanges);
    if (this.languageMode.shouldParseSynchronously()) {
      const controller = new AbortController();
      this.parseAbort = controller;
      const tree = this.languageMode.parse(language, this.backgroundTree, parseRanges, {
        scopeName: this.grammar.scopeName,
        extraEdits: this.parseCompactionEdits,
        signal: controller.signal,
        depth: this.depth,
        layer: this,
        resumable: this.languageMode.shouldBudgetSynchronousParse(),
      });
      if (tree?.then) {
        params.async = true;
        return tree
          .then((result) => this._applyParsedTree(result, context))
          .finally(() => {
            if (this.parseAbort === controller) this.parseAbort = null;
          });
      }
      this.parseAbort = null;
      return this._applyParsedTree(tree, context);
    }
    const controller = new AbortController();
    this.parseAbort = controller;
    return this.languageMode
      .parseAsync(language, this.backgroundTree, parseRanges, {
        scopeName: this.grammar.scopeName,
        extraEdits: this.parseCompactionEdits,
        signal: controller.signal,
        depth: this.depth,
        layer: this,
      })
      .then((tree) => this._applyParsedTree(tree, context))
      .finally(() => {
        if (this.parseAbort === controller) this.parseAbort = null;
      });
  }

  setBackgroundTree(tree) {
    this.backgroundTree = tree;
    if (this.depth !== 0) return;
    this.backgroundHasErrors = tree.rootNode.hasError;
    if (this.errorFreeTree?.language !== tree.language) this.errorFreeTree = null;
    if (!this.languageMode.isLargeBuffer()) {
      this.errorFreeTree = null;
    } else if (!this.backgroundHasErrors) {
      this.errorFreeTree = tree;
    }
  }

  _applyParsedTree(
    tree,
    { params, nodeRangeSet, includedRanges, rootRangeVersion, generation, revision },
  ) {
    if (!tree || this.destroyed) return;
    if (
      tree.revision !== this.buffer.getTextRevision() ||
      revision !== tree.revision ||
      generation !== this.grammar.queryLoadGeneration
    )
      return;
    if (this.depth === 0 && rootRangeVersion !== this.rootRangeSet?.version) {
      this.rootRangePolicyNeedsUpdate = true;
      return;
    }
    if (
      params.initialInjectionParentSnapshot &&
      !this.injectionParentSnapshotIsCurrent(params.initialInjectionParentSnapshot)
    ) {
      this.requestInjectionParentRetry(params.initialInjectionParentSnapshot);
      return;
    }
    this.setBackgroundTree(tree);

    if (includedRanges && !nodeRangeSet.rangesUnchanged) {
      this.setCurrentRanges(includedRanges);
    }

    let affectedRange = this.editedRange;
    if (affectedRange) this.rangeList.add(affectedRange);
    this.lastTransactionEditedRange = this.editedRange;
    this.editedRange = null;
    if (this.rootRangeInvalidationPending) {
      this.rootRangeInvalidationPending = false;
      affectedRange = this.buffer.getRange();
      this.rangeList.add(affectedRange);
    }

    let foldRangeList = new TreeSitterRangeList();

    if (this.languageMode.parseDetails.get(tree)?.incremental) {
      if (affectedRange) {
        this.rangeList.addAll(this.nodesToInvalidateOnChange.takeIntersecting(affectedRange));
        foldRangeList.addAll(this.foldNodesToInvalidateOnChange.takeIntersecting(affectedRange));
      } else {
        this.nodesToInvalidateOnChange.rebase();
        this.foldNodesToInvalidateOnChange.rebase();
      }
    } else {
      // A fresh parse invalidates the whole layer. Its new queries will record
      // dependencies again; do not replay a large edit batch through old ones.
      this.nodesToInvalidateOnChange.clear();
      this.foldNodesToInvalidateOnChange.clear();
    }
    if (this.lastSyntaxTree) {
      const details = this.languageMode.parseDetails.get(tree);
      const rangesWithSyntaxChanges = details?.incremental
        ? (details.changedRanges ?? tree.changedRanges)
        : [tree.rootNode];

      this.lastSyntaxTree = tree;
      this.tree = tree;
      this.treeIsDirty = false;

      if (rangesWithSyntaxChanges.length > 0) {
        const syntaxRanges = rangesWithSyntaxChanges.map((range) => {
          const result = rangeForNode(range);
          // Switching between explicit ranges and the parser's unrestricted
          // sentinel can report a changed range ending beyond the buffer.
          return this.depth === 0 && this.rootRangeSet ? this.buffer.clipRange(result) : result;
        });
        this.rangeList.addAll(syntaxRanges);

        const combinedRangeWithSyntaxChange = new Range(
          syntaxRanges[0].start,
          syntaxRanges.at(-1).end,
        );

        if (affectedRange) {
          this.rangeList.add(affectedRange);
          affectedRange = affectedRange.union(combinedRangeWithSyntaxChange);
        } else {
          affectedRange = combinedRangeWithSyntaxChange;
        }
      }
    } else {
      this.tree = tree;
      this.treeIsDirty = false;

      // Store a reference to this tree so we can compare it with the next
      // transaction's tree later on.
      this.lastSyntaxTree = tree;

      this.rangeList.add(rangeForNode(tree.rootNode));
      if (includedRanges) {
        affectedRange = new Range(
          includedRanges[0].startPosition,
          includedRanges.at(-1).endPosition,
        );
      } else {
        affectedRange = MAX_RANGE;
      }
    }

    // Now that we've assembled and coalesced all the ranges that need
    // invalidating, we'll invalidate them in buffer order.
    for (let range of this.rangeList) {
      if (this.depth === 0 && this.rootRangeSet) range = this.buffer.clipRange(range);
      this.languageMode.emitRangeUpdate(range);
    }

    for (let range of foldRangeList) {
      // The fold cache is automatically cleared for any range that needs
      // re-highlighting. But sometimes we need to go further and invalidate
      // rows that don't even need highlighting changes.
      this.languageMode.emitFoldUpdate(range);
    }
    this.scheduleAncillaryQueries();

    if (this.injectionPopulationNeedsRetry) {
      // A queued child update was planned from an older tree. The current tree
      // may already have been synchronously replaced with a clean one, so its
      // `hasChanges` bit alone cannot request this reconciliation retry.
      affectedRange = this.getExtent();
      this.injectionPopulationNeedsRetry = false;
    }

    if (affectedRange) {
      let injectionPromise = this._populateInjections(affectedRange, nodeRangeSet);
      if (injectionPromise) {
        params.async = true;
        return injectionPromise;
      }
    } else this.markInjectionTopology();
  }

  setCurrentRanges(includedRanges) {
    if (this.depth === 0 && !this.rootRangesRestricted) {
      return;
    }
    const newRanges = includedRanges.map((range) => rangeForNode(range).freeze());
    const oldMarkers = this.currentRangesLayer.getMarkers();
    const markersByRange = new Map();
    const rangeKey = (range) =>
      `${range.start.row},${range.start.column}/${range.end.row},${range.end.column}`;

    for (const marker of oldMarkers) {
      const key = rangeKey(marker.getRange());
      let markers = markersByRange.get(key);
      if (!markers) {
        markers = [];
        markersByRange.set(key, markers);
      }
      markers.push(marker);
    }

    // These are the “official” ranges, received right after the parent layer's
    // tree parse. We'll get a new set of official ranges at the end of the
    // next transaction, but until then, we should try our best to adapt to
    // buffer changes, and to allow each range to shift or grow or shrink so
    // that off-schedule parses are more likely to be accurate.
    const retainedMarkers = new Set();
    const unmatchedRanges = [];
    for (const range of newRanges) {
      const markers = markersByRange.get(rangeKey(range));
      const marker = markers?.shift();
      if (marker) {
        retainedMarkers.add(marker);
      } else {
        unmatchedRanges.push(range);
      }
    }

    const unmatchedMarkers = oldMarkers.filter((marker) => !retainedMarkers.has(marker));
    const reusedCount = Math.min(unmatchedMarkers.length, unmatchedRanges.length);
    for (let index = 0; index < reusedCount; index++) {
      unmatchedMarkers[index].setRange(unmatchedRanges[index]);
    }
    for (let index = reusedCount; index < unmatchedMarkers.length; index++) {
      unmatchedMarkers[index].destroy();
    }
    for (let index = reusedCount; index < unmatchedRanges.length; index++) {
      this.currentRangesLayer.markRange(unmatchedRanges[index]);
    }

    this.currentRangesCache = newRanges;
    this.lastIncludedRanges = includedRanges;
    this.includedRangesAreCurrent = true;
  }

  getCurrentRanges() {
    if (this.currentRangesCache !== undefined) {
      return this.currentRangesCache;
    }
    let markers = this.currentRangesLayer?.getMarkers();
    if (!markers || markers.length === 0) {
      this.currentRangesCache = null;
    } else {
      this.currentRangesCache = markers.map((marker) => marker.getRange());
    }
    return this.currentRangesCache;
  }

  // Checks whether a given {@link Point} lies within one of this layer's content
  // ranges — not just its extent. The optional `exclusive` flag will return
  // `false` if the point lies on a boundary of a content range.
  containsPoint(point, exclusive = false) {
    if (this.depth === 0 && !this.rootRangesRestricted) {
      return this.getExtent().containsPoint(point, exclusive);
    }
    return Boolean(this.currentRangeContainingPoint(point, exclusive));
  }

  currentRangeContainingPoint(point, exclusive = false) {
    const ranges = this.getCurrentRanges();
    if (!ranges?.length) return null;

    let low = 0;
    let high = ranges.length;
    while (low < high) {
      const middle = (low + high) >>> 1;
      if (ranges[middle].start.compare(point) <= 0) {
        low = middle + 1;
      } else {
        high = middle;
      }
    }

    const candidate = ranges[low - 1];
    return candidate?.containsPoint(point, exclusive) ? candidate : null;
  }

  // Return the current immutable snapshot, or parse a private snapshot for an
  // in-transaction indentation request. Private snapshots never replace the
  // committed tree; retained nodes remain valid. force:false returns null when
  // the committed snapshot is stale.
  getOrParseTree({ force = true, bounded = false } = {}) {
    if (this.tree?.revision === this.buffer.getTextRevision() && !this.treeIsDirty) {
      return this.tree;
    }
    if (!force) return null;

    let ranges;
    if (this.depth === 0) {
      ranges = this.resolveRootRangeSet()?.getRanges(this.buffer) ?? null;
    } else {
      ranges = this.getCurrentRanges().map((r) => {
        return rangeToTreeSitterRangeSpec(r, this.buffer);
      });
    }

    return this.languageMode.parse(this.language, this.tree, this.getParseRanges(ranges), {
      scopeName: this.grammar.scopeName,
      extraEdits: this.parseCompactionEdits,
      budgetOnly: bounded,
    });
  }

  // Given a point, return all syntax captures that are active at that point.
  // Used by `bufferRangeForScopeAtPosition`.
  scopeMapAtPosition(point) {
    if (!this.language || !this.tree || this.tree.revision !== this.buffer.getTextRevision()) {
      return [];
    }
    const budget = this.languageMode.queryBudget ?? {};
    const source = this.languageMode.document.capture().text;
    const index = this.buffer.characterIndexForPosition(point);
    const window = boundedQueryRange(source, index, Math.min(source.length, index + 1), 2);
    if (window.empty) return [];
    const options = {
      startPosition: this.buffer.positionForCharacterIndex(window.startIndex),
      endPosition: this.buffer.positionForCharacterIndex(window.endIndex),
    };
    for (let attempt = 0; ; attempt++) {
      const resolver = new ScopeResolver(this, this.scopeResolver.idForScope);
      try {
        const result = withPredicateTextBudget(() => {
          // A narrow window may still return an enclosing document-sized node.
          // Both built-in query predicates and scope adjustments need budgets.
          const captures =
            captureQuery(
              this,
              this.queries.highlightsQuery,
              this.tree,
              options,
              (query, node, options) => {
                const result = runQuery(query, node, options, budget);
                if (!result.complete) throw new QueryBudgetExceeded(result.reason);
                return result.results;
              },
            ) ?? [];
          const results = [];
          let processedCaptures = 0;
          for (const capture of captures) {
            if ((processedCaptures++ & 31) === 0) checkPredicateTextLength(0);
            const range = resolver.store(capture, { boundaries: false });
            if (!range || comparePoints(range.endPosition, point) === 0) continue;
            if (isBetweenPoints(point, range.startPosition, range.endPosition))
              results.push({ capture, adjustedRange: range });
          }
          return results.sort(
            (a, b) => nodeBreadth(b.adjustedRange) - nodeBreadth(a.adjustedRange),
          );
        }, budget);
        if (!result.complete) throw new QueryBudgetExceeded(result.reason);
        return result.value;
      } catch (error) {
        if (attempt === 0 && error.code === "ERR_SYNTAX_QUERY_BUDGET" && error.reason === "timeout")
          continue;
        throw error;
      } finally {
        resolver.destroy();
      }
    }
  }

  // Like `TreeSitterLanguageMode#getSyntaxNodeAtPosition`, but for just this
  // layer.
  getSyntaxNodeAtPosition(position, where = matchesAnyNode) {
    if (!this.language || !this.tree) {
      return null;
    }
    let { buffer } = this.languageMode;

    let index = buffer.characterIndexForPosition(position);
    let node = this.tree.rootNode.descendantForIndex(index);

    while (node) {
      if (where(node, this.grammar)) {
        return node;
      }
      node = node.parent;
    }

    return null;
  }

  // Used to find the most specific node affected by an edited range.
  getSyntaxNodeContainingRange(range, where = matchesAnyNode) {
    if (!this.language || !this.tree) {
      return null;
    }
    let { buffer } = this.languageMode;

    if (range.start.isEqual(range.end)) {
      return this.getSyntaxNodeAtPosition(range.start, where);
    }

    let indexStart = buffer.characterIndexForPosition(range.start);
    let indexEnd = buffer.characterIndexForPosition(range.end);

    let rangeBreadth = indexEnd - indexStart;
    let node = this.getSyntaxNodeAtPosition(range.start, (node) => {
      let breadth = node.endIndex - node.startIndex;
      let qualifies =
        node.startIndex <= indexEnd && node.endIndex >= indexEnd && breadth >= rangeBreadth;
      return qualifies && where(node);
    });

    return node ?? null;
  }

  // Assuming a buffer change in the given range, decides which injections need
  // to be created and where to create them, ideally reusing as many layers as
  // possible from previous updates.
  _populateInjections(range, nodeRangeSet) {
    if (!this.tree || this.destroyed || this.languageMode.grammarRegistry?.windowUnloading) {
      return;
    }
    if (!this.hasInjectionDescendants()) {
      this.markInjectionTopology();
      return;
    }
    this.injectionTopologyTree = null;

    if (!nodeRangeSet && this.depth === 0 && this.rootRangesRestricted) {
      nodeRangeSet = this.rootRangeSet;
    } else if (!nodeRangeSet && this.depth > 0) {
      // Grammar and registration changes do not carry the parent update's
      // range set. Preserve this layer's current included ranges when its
      // descendants are rebuilt outside a buffer transaction.
      nodeRangeSet = {
        rootRangeSet: this.languageMode.rootLanguageLayer.rootRangesRestricted
          ? this.languageMode.rootLanguageLayer.rootRangeSet
          : undefined,
        getRanges: (buffer) =>
          (this.getCurrentRanges() ?? []).map((current) =>
            rangeToTreeSitterRangeSpec(current, buffer),
          ),
      };
    }
    if (this.languageMode.shouldParseSynchronously() && !this.injectionPopulationDrainPromise) {
      const result = this._performPopulateInjections(range, nodeRangeSet);
      if (!result?.then) return result;
      const finish = () => {
        if (!this.destroyed && this.pendingInjectionPopulationRequests.length > 0)
          return this._drainInjectionPopulationRequests().then(finish);
      };
      const pending = result.then(finish).finally(() => {
        if (this.injectionPopulationDrainPromise === pending)
          this.injectionPopulationDrainPromise = null;
        if (!this.destroyed) this.languageMode.publishCurrentLayers();
      });
      this.injectionPopulationDrainPromise = pending;
      return pending;
    }
    this.pendingInjectionPopulationRequests.push({ range, nodeRangeSet });
    if (this.injectionPopulationDrainPromise) {
      return this.injectionPopulationDrainPromise;
    }

    let resolveDrain;
    let rejectDrain;
    const drainPromise = new Promise((resolve, reject) => {
      resolveDrain = resolve;
      rejectDrain = reject;
    });
    this.injectionPopulationDrainPromise = drainPromise;

    const finishDrain = () => {
      if (!this.destroyed && this.pendingInjectionPopulationRequests.length > 0) {
        this._drainInjectionPopulationRequests().then(finishDrain, failDrain);
        return;
      }
      if (this.injectionPopulationDrainPromise === drainPromise) {
        this.injectionPopulationDrainPromise = null;
      }
      resolveDrain();
      if (!this.destroyed) this.languageMode.publishCurrentLayers();
    };
    const failDrain = (error) => {
      this.pendingInjectionPopulationRequests.length = 0;
      if (this.injectionPopulationDrainPromise === drainPromise) {
        this.injectionPopulationDrainPromise = null;
      }
      rejectDrain(error);
    };

    this._drainInjectionPopulationRequests().then(finishDrain, failDrain);
    return drainPromise;
  }

  hasInjectionDescendants() {
    return Boolean(
      this.childLayerMarkers.size ||
      this.combinedInjectionGroups.size ||
      this.queries.injectionsQuery ||
      Object.keys(this.grammar.injectionPointsByType).length,
    );
  }

  async _drainInjectionPopulationRequests() {
    while (!this.destroyed && this.pendingInjectionPopulationRequests.length > 0) {
      const { range, nodeRangeSet } = this._takePendingInjectionPopulationRequest();
      await this._performPopulateInjections(range, nodeRangeSet);
    }
    if (this.destroyed) {
      this.pendingInjectionPopulationRequests.length = 0;
    }
  }

  _takePendingInjectionPopulationRequest() {
    const requests = this.pendingInjectionPopulationRequests.splice(0);
    let range = requests[0].range;
    let nodeRangeSet = requests[0].nodeRangeSet;
    for (let index = 1; index < requests.length; index++) {
      const request = requests[index];
      range = range.union(request.range);
      if (request.nodeRangeSet) nodeRangeSet = request.nodeRangeSet;
    }
    return { range, nodeRangeSet };
  }

  canSkipEditedIndentation(grammars) {
    const filter = require("../indentation/typing-rules");
    const rules = [filter.forGrammar(this.grammar)];
    for (const grammar of grammars) rules.push(filter.forMode(this.languageMode, grammar));
    return (
      rules.every(Boolean) &&
      this.languageMode.editedIndentationRows.every((row) => {
        if (this.buffer.lineLengthForRow(row) > 4096) return false;
        const text = this.buffer.lineForRow(row);
        return rules.every((rule) => !filter.mayMatch(rule, text));
      })
    );
  }

  _performPopulateInjections(range, nodeRangeSet, skipEditedProbe = false) {
    if (!this.tree || this.destroyed || this.languageMode.grammarRegistry?.windowUnloading) {
      return;
    }

    // Resolve the prospective root's local ownership before parsing embedded
    // languages. A no-op proof needs only the edited rows; a real correction
    // falls back to full discovery, including distant combined members.
    if (
      !skipEditedProbe &&
      this.depth === 0 &&
      this.languageMode.editedIndentationRows?.length &&
      this.childLayerMarkers.size === 0 &&
      this.queries.injectionsQuery?.injectionDescriptors &&
      Object.keys(this.grammar.injectionPointsByType).length === 0
    ) {
      const tree = this.tree,
        version = this.injectionPointVersion;
      return collectIndentationInjectionCandidates(this, tree, range, version).then((records) => {
        if (!records || !this._injectionCandidateScanIsCurrent(tree, version)) return;
        const grammars = new Set(
          records
            .map(({ languageName }) => this.languageMode.grammarForLanguageString(languageName))
            .filter(Boolean),
        );
        if (this.canSkipEditedIndentation(grammars)) return;
        return this._performPopulateInjections(range, nodeRangeSet, true);
      });
    }

    // We won't touch _all_ injections, but we will touch any injection that
    // could possibly have been affected by this layer's update.
    const childMarkerRanges = Array.from(this.childLayerMarkers)
      .filter((marker) => !marker.combinedInjectionGroup)
      .map((marker) => ({
        marker,
        range: marker.getRange(),
      }));
    let existingInjectionMarkerEntries = childMarkerRanges.filter((entry) =>
      entry.range.intersectsWith(range),
    );

    if (existingInjectionMarkerEntries.length > 0) {
      // Enlarge our range to contain all of the injection zones in the
      // affected buffer range.
      let earliest = range.start,
        latest = range.end;
      for (const entry of existingInjectionMarkerEntries) {
        if (entry.range.start.compare(earliest) === -1) {
          earliest = entry.range.start;
        }
        if (entry.range.end.compare(latest) === 1) {
          latest = entry.range.end;
        }
      }

      range = range.union(new Range(earliest, latest));
    }

    let existingCombinedMembers =
      this.combinedInjectionMembersLayer
        ?.findMarkers({ intersectsRange: range })
        .filter((marker) => marker.combinedInjectionMember)
        .map((marker) => marker.combinedInjectionMember) ?? [];
    for (const member of existingCombinedMembers) {
      range = range.union(member.marker.getRange());
    }
    // Widening to a member's owner node can catch more members (for example,
    // content subranges from overlapping registrations on the same owner).
    existingCombinedMembers =
      this.combinedInjectionMembersLayer
        ?.findMarkers({ intersectsRange: range })
        .filter((marker) => marker.combinedInjectionMember)
        .map((marker) => marker.combinedInjectionMember) ?? [];
    const affectedCombinedGroups = [];
    for (const byLanguage of this.combinedInjectionGroups.values()) {
      for (const pool of byLanguage.values()) {
        for (const group of pool.groups) {
          // Joined newline/whitespace ranges can be affected without touching
          // an owner. Rebuild their included ranges, but keep discovery local.
          if (
            group.marker?.languageLayer.currentRangesLayer.findMarkers({ intersectsRange: range })
              .length
          ) {
            affectedCombinedGroups.push(group);
          }
        }
      }
    }

    // Why do we have to do this explicitly? Because `descendantsOfType` will
    // incorrectly return nodes if the range runs from (0, 0) to (0, 0). All
    // other empty ranges seem not to have this problem. Upon cursory
    // inspection, this bug doesn't seem to be limited to `web-tree-sitter`.
    if (
      range.isEmpty() &&
      existingInjectionMarkerEntries.length === 0 &&
      existingCombinedMembers.length === 0 &&
      affectedCombinedGroups.length === 0
    ) {
      this.markInjectionTopology();
      return;
    }

    // Imagine our original range touched the outer boundaries of some
    // injection markers. Above, we widened the range so that it covered the
    // full bounds of all those markers. But now that we've widened the range,
    // we should look for markers again. It's possible there are some new ones
    // that weren't caught in the first pass.
    //
    // This time, though, we check for containment rather than intersection
    // so that we don't have to enlarge the range again.
    existingInjectionMarkerEntries = childMarkerRanges.filter((entry) =>
      range.containsRange(entry.range),
    );
    existingInjectionMarkerEntries.sort((a, b) => a.range.compare(b.range));
    const existingInjectionMarkers = existingInjectionMarkerEntries.map((entry) => entry.marker);
    const rangesByInjectionMarker = new Map(
      existingInjectionMarkerEntries.map((entry) => [entry.marker, entry.range]),
    );

    const tree = this.tree;
    const injectionPointVersion = this.injectionPointVersion;
    const injectionPointsByType = {};
    for (const [type, injectionPoints] of Object.entries(this.grammar.injectionPointsByType)) {
      const needed = this.languageMode.indentationOnly
        ? injectionPoints.filter(
            (point) =>
              typeof point.language !== "string" ||
              this.languageMode.injectionCanAffectIndentation(
                this.languageMode.grammarForLanguageString(point.language),
              ),
          )
        : injectionPoints.slice();
      if (needed.length) injectionPointsByType[type] = needed;
    }

    // Query for all the nodes within the original range that could possibly
    // prompt the creation of injection points. A large range is collected in
    // bounded row windows so the query cannot monopolize one task.
    const nodes = this._collectInjectionCandidateNodes(
      tree,
      Object.keys(injectionPointsByType),
      range,
      injectionPointVersion,
    );
    let staticCandidates;
    try {
      staticCandidates =
        nodes?.length === 0 && canOmitStaticInjections(this)
          ? []
          : this._collectStaticInjectionCandidates(tree, range, injectionPointVersion);
    } catch (error) {
      // A dynamic window may already be yielding for its bounded retry. Its
      // rejection still needs an owner if static discovery fails synchronously
      // before both operations can be joined by Promise.all below.
      if (nodes?.then) Promise.resolve(nodes).catch(() => {});
      throw error;
    }
    if (nodes?.then || staticCandidates?.then) {
      return Promise.all([nodes, staticCandidates]).then(
        ([resolvedNodes, resolvedStaticCandidates]) => {
          if (
            resolvedNodes === null ||
            resolvedStaticCandidates === null ||
            !this._injectionCandidateScanIsCurrent(tree, injectionPointVersion)
          ) {
            return;
          }
          return this._reconcileInjections(
            resolvedNodes,
            nodeRangeSet,
            existingInjectionMarkers,
            rangesByInjectionMarker,
            injectionPointsByType,
            tree,
            injectionPointVersion,
            existingCombinedMembers,
            affectedCombinedGroups,
            resolvedStaticCandidates,
          );
        },
      );
    }

    if (!this._injectionCandidateScanIsCurrent(tree, injectionPointVersion)) {
      return;
    }
    return this._reconcileInjections(
      nodes,
      nodeRangeSet,
      existingInjectionMarkers,
      rangesByInjectionMarker,
      injectionPointsByType,
      tree,
      injectionPointVersion,
      existingCombinedMembers,
      affectedCombinedGroups,
      staticCandidates,
    );
  }

  _injectionCandidateScanIsCurrent(tree, injectionPointVersion) {
    return (
      !this.destroyed &&
      !this.languageMode.grammarRegistry?.windowUnloading &&
      this.tree === tree &&
      this.injectionPointVersion === injectionPointVersion &&
      tree.revision === this.buffer.getTextRevision()
    );
  }

  _collectInjectionCandidateNodes(tree, types, range, injectionPointVersion) {
    return collectInjectionCandidateNodes(this, tree, types, range, injectionPointVersion);
  }

  _collectStaticInjectionCandidates(tree, range, injectionPointVersion, state = null) {
    return collectStaticInjectionCandidates(this, tree, range, injectionPointVersion, state);
  }

  _queryStaticInjectionCandidates(tree, query, start, end, injectionPointVersion, state) {
    return queryStaticInjectionCandidates(
      this,
      tree,
      query,
      start,
      end,
      injectionPointVersion,
      state,
    );
  }

  _queryInjectionCandidateNodes(tree, types, start, end, query, injectionPointVersion) {
    return queryInjectionCandidateNodes(
      this,
      tree,
      types,
      start,
      end,
      query,
      injectionPointVersion,
    );
  }

  _reconcileInjections(
    nodes,
    nodeRangeSet,
    existingInjectionMarkers,
    rangesByInjectionMarker,
    injectionPointsByType,
    tree,
    injectionPointVersion,
    existingCombinedMembers = [],
    affectedCombinedGroups = [],
    staticCandidates = [],
  ) {
    const plan = {
      nodes,
      nodeRangeSet,
      injectionPointsByType,
      tree,
      injectionPointVersion,
      nodeIndex: 0,
      injectionPointIndex: 0,
      staticCandidates,
      staticCandidateIndex: 0,
      candidates: [],
      combinedCandidates: [],
      existingCombinedMembers,
      affectedCombinedGroups,
      recognizedLanguageNames: new Set(),
      unrecognizedLanguageNames: new Set(),
      grammarsByLanguageName: new Map(),
      phase: "static-candidates",
      candidateIndex: 0,
      existingInjectionMarkers,
      rangesByInjectionMarker,
      existingInjectionMarkerIndex: 0,
      claimedMarkers: new Set(),
      assignments: [],
    };
    const chunkSize = this.languageMode.shouldParseSynchronously()
      ? Infinity
      : Math.max(1, this.languageMode.injectionReconcileChunkSize);

    const commit = (completedPlan) => {
      if (!completedPlan || !this._injectionCandidateScanIsCurrent(tree, injectionPointVersion)) {
        discardPreparedCombinedMembers(plan);
        return;
      }
      return this._commitInjectionPlan(completedPlan);
    };
    try {
      if (this._advanceInjectionPlan(plan, chunkSize, tree, injectionPointVersion)) {
        return commit(plan);
      }
    } catch (error) {
      discardPreparedCombinedMembers(plan);
      throw error;
    }
    return finishInjectionPlanInChunks(this, plan, chunkSize, tree, injectionPointVersion)
      .then(commit)
      .catch((error) => {
        discardPreparedCombinedMembers(plan);
        throw error;
      });
  }

  _advanceInjectionPlan(plan, chunkSize, tree, injectionPointVersion) {
    return this.languageMode.readCallbackConfiguration(() =>
      advanceInjectionPlan(this, plan, chunkSize, tree, injectionPointVersion),
    );
  }

  createChildLayer(marker, grammar, injectionPoint) {
    return new LanguageLayer(marker, this.languageMode, grammar, this.depth + 1, injectionPoint);
  }

  _commitInjectionPlan(plan) {
    if (plan.stale) {
      discardPreparedCombinedMembers(plan);
      return;
    }

    const createdMarkers = [];
    const markersToUpdate = new Map();

    try {
      for (const assignment of plan.assignments) {
        const { candidate } = assignment;
        let { marker } = assignment;
        const { grammar, injectionPoint, languageName, injectionRange, nodeRangeSet } = candidate;

        if (!marker) {
          marker = this.languageMode.injectionsMarkerLayer.markRange(injectionRange);
          createdMarkers.push(marker);
          marker.languageLayer = this.createChildLayer(marker, grammar, injectionPoint);
          marker.parentLanguageLayer = this;
          marker.languageString = languageName;
          this.childLayerMarkers.add(marker);
        }

        markersToUpdate.set(marker, nodeRangeSet);
      }
      commitCombinedInjections(this, plan, markersToUpdate, createdMarkers);
    } catch (error) {
      for (const marker of createdMarkers) {
        this.childLayerMarkers.delete(marker);
        if (marker.languageLayer) {
          marker.languageLayer.destroy();
        } else {
          marker.destroy();
        }
      }
      throw error;
    }

    const staleRanges = [];
    for (const marker of plan.existingInjectionMarkers) {
      if (!plan.claimedMarkers.has(marker)) {
        staleRanges.push(marker.getRange());
        this.childLayerMarkers.delete(marker);
        marker.languageLayer.destroy();
      }
    }

    for (const languageName of plan.recognizedLanguageNames) {
      this.unrecognizedLanguageStrings.delete(languageName);
      this.recognizedLanguageStrings.add(languageName);
    }
    for (const languageName of plan.unrecognizedLanguageNames) {
      this.unrecognizedLanguageStrings.add(languageName);
      this.recognizedLanguageStrings.delete(languageName);
    }

    for (const staleRange of staleRanges) {
      this.languageMode.emitRangeUpdate(staleRange);
    }

    const promises = [];
    for (const [marker, ranges] of markersToUpdate) {
      const result = marker.languageLayer.update(ranges);
      if (result?.then) promises.push(result);
    }

    if (this._injectionCandidateScanIsCurrent(plan.tree, plan.injectionPointVersion))
      this.markInjectionTopology(true);
    return promises.length > 0 ? Promise.all(promises) : undefined;
  }

  _prepareCombinedInjectionMember(candidate) {
    return prepareCombinedInjectionMember(this, candidate);
  }
}

module.exports = LanguageLayer;
module.exports.MAX_RANGE = MAX_RANGE;
