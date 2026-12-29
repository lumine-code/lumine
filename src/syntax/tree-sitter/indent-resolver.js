const { Emitter } = require("@lumine-code/event-kit");
const Point = require("../../text/point");
const captureQuery = require("./query/query-cache");
const { resolveNodePosition } = require("./node-helpers");
const { leadingIndentation, rangeIsBlank, trimmedRange } = require("../../text/text-source");
const { scanSuggestedIndentation } = require("./indentation/stream");
const {
  runQuery,
  withPredicateTextBudget,
  withoutPredicateTextBudget,
  checkPredicateTextLength,
  QueryBudgetExceeded,
} = require("./query/query-budget");
const {
  comparisonLayer,
  currentLayer,
  comparisonTree,
  currentTree,
} = require("./indentation/layers");
const { comparisonIndent, currentIndent, editedIndent } = require("./indentation/captures");

/**
 * A class that manages indentation hinting for a single editor.
 *
 * Each instance of `TreeSitterLanguageMode` has exactly one instance of
 * `IndentResolver`; the purpose of this class is to encapsulate indentation
 * logic instead of having it dominate the language mode for those
 * familiarizing themselves with the code.
 *
 * @private
 */
class IndentResolver {
  constructor(buffer, languageMode) {
    this.buffer = buffer;
    this.languageMode = languageMode;
    this.emitter = new Emitter();
  }

  get queryBudget() {
    return this.languageMode?.queryBudget ?? {};
  }

  get maxRangeLength() {
    return this.queryBudget.maxRangeLength ?? 65536;
  }

  resolveWithinBudget(callback) {
    const previousEvents = this.pendingSuggestionEvents;
    const previousResolvers = this.activeScopeResolvers;
    const events = [];
    const resolvers = new Set();
    this.pendingSuggestionEvents = events;
    this.activeScopeResolvers = resolvers;
    let result;
    try {
      for (let attempt = 0; ; attempt++) {
        // A deferred parse is returned as a value, not awaited inside this
        // synchronous context. Its continuation re-enters the public method.
        result = withPredicateTextBudget(() => ({ value: callback() }), this.queryBudget);
        for (const resolver of resolvers) resolver.reset();
        resolvers.clear();
        if (result.complete || result.reason !== "timeout" || attempt === 2) break;
        // A cold query or scheduler pause can consume one small slice. Retry
        // the exact operation with fresh scope state, keeping warm indentation
        // synchronous. Never publish events or partial results from a failed
        // attempt; persistent and structural budget failures remain errors.
        events.length = 0;
      }
    } finally {
      this.pendingSuggestionEvents = previousEvents;
      this.activeScopeResolvers = previousResolvers;
      for (const resolver of resolvers) resolver.reset();
    }
    if (!result.complete) throw new QueryBudgetExceeded(result.reason);
    if (previousEvents) previousEvents.push(...events);
    else for (const event of events) this.emitter.emit(...event);
    return result.value.value;
  }

  emitIndentSuggestion(...event) {
    if (this.pendingSuggestionEvents) this.pendingSuggestionEvents.push(event);
    else this.emitter.emit(...event);
  }

  storeScope(resolver, capture) {
    this.activeScopeResolvers?.add(resolver);
    return resolver.store(capture, { boundaries: false });
  }

  captureQuery(owner, query, tree, options) {
    const first = this.buffer.characterIndexForPosition(options.startPosition);
    const last = this.buffer.characterIndexForPosition(options.endPosition);
    if (last - first > this.maxRangeLength) throw new QueryBudgetExceeded("range-limit");
    if (first === last) return [];
    let reason;
    const captures = captureQuery(owner, query, tree, options, (query, node, options) => {
      const result = runQuery(query, node, options, this.queryBudget);
      reason = result.reason;
      return result.complete ? result.results : null;
    });
    if (captures === null) throw new QueryBudgetExceeded(reason);
    return captures;
  }

  exceedsRowBudget(row) {
    checkPredicateTextLength(0);
    return this.languageMode && this.buffer.lineLengthForRow(row) > this.maxRangeLength;
  }

  checkRowRange(row) {
    if (this.exceedsRowBudget(row)) throw new QueryBudgetExceeded("range-limit");
  }

  hasRow(row) {
    return (
      Number.isInteger(row) &&
      row >= 0 &&
      !this.buffer.isDestroyed?.() &&
      typeof this.buffer.lineLengthForRow(row) === "number"
    );
  }

  // Get the suggested indentation level for an existing line in the
  // buffer.
  //
  // See {@link TreeSitterLanguageMode#suggestedIndentForBufferRow}.
  suggestedIndentForBufferRow(row, tabLength, rawOptions = {}) {
    return this.resolveWithinBudget(() =>
      this.computeSuggestedIndentForBufferRow(row, tabLength, rawOptions),
    );
  }

  comparisonIndentForRow(row, comparisonRow, tabLength, options) {
    if (row === 0) return 0;
    // Blank insertion rows may retain a baseline from before observers trimmed
    // their prefix. Only an actual earlier prefix edit supersedes that value.
    const capturedBaselineChanged =
      options.comparisonRowIndentCaptured && options.indentationLevels?.hasPrefixChange?.(row - 1);
    const explicit = capturedBaselineChanged
      ? undefined
      : (options.comparisonRowIndent ?? options.comparisonRowIndents?.get(row));
    return (
      explicit ??
      options.indentationLevels?.get(comparisonRow) ??
      this.indentLevelForBufferRow(comparisonRow, tabLength)
    );
  }

  computeSuggestedIndentForBufferRow(row, tabLength, rawOptions = {}) {
    if (!this.hasRow(row)) return undefined;
    if (row === 0) return 0;
    const { languageMode } = this;
    const root = languageMode.rootLanguageLayer;
    if (!root?.tree || !root.ready) return null;
    const options = {
      // Whether to skip emitting the `did-suggest-indent` event.
      skipEvent: false,
      // Whether to skip blank lines when finding a comparison row.
      skipBlankLines: true,
      // Whether to skip the second (dedent) phase of indentation hinting.
      skipDedentCheck: false,
      // Whether to account for the leading whitespace that already exists on
      // the row when returning an indentation level.
      preserveLeadingWhitespace: false,
      // A cache of existing indentation levels to reduce work when resuming
      // an indentation hint started earlier. Takes the form of a `Map` whose
      // keys are line numbers and whose values are indentation levels.
      indentationLevels: null,
      // Whether to force a re-parse of the tree if we think the tree is dirty.
      forceTreeParse: false,
      ...rawOptions,
    };

    const comparisonRow = options.comparisonRow ?? this.getComparisonRow(row, options);
    const existingIndent = options.preserveLeadingWhitespace
      ? this.indentLevelForBufferRow(row, tabLength, options.insertedIndentLengths?.get(row) ?? 0)
      : 0;
    const controllingLayer = comparisonLayer(languageMode, this.buffer, comparisonRow);
    // Structural reindent rules can decide the current row on their own.
    // A long preceding statement need not fit the query budget in that case.
    const currentFirst = controllingLayer && options.isReindenting && !options.skipDedentCheck;
    let comparisonRowIndent = currentFirst
      ? undefined
      : this.comparisonIndentForRow(row, comparisonRow, tabLength, options);
    if (!controllingLayer) {
      const finalIndent = Math.max(0, comparisonRowIndent - existingIndent);
      if (!options.skipEvent)
        this.emitIndentSuggestion("did-suggest-indent", {
          currentRow: row,
          comparisonRow,
          finalIndent,
        });
      return finalIndent;
    }

    // A snapshot that lacks a required layer is incomplete. Only a live
    // request may wait for a fresh parse and resume with the original options.
    const unavailable = () =>
      options.treeForLayer
        ? null
        : this.deferIndentSuggestion(row, tabLength, rawOptions, {
            comparisonRow,
            comparisonRowIndent:
              comparisonRowIndent ??
              this.comparisonIndentForRow(row, comparisonRow, tabLength, options),
            controllingLayer,
          });
    const context = {
      currentRow: row,
      comparisonRow,
      tabLength,
      isReindenting: options.isReindenting,
      indentationLevels: options.indentationLevels,
    };
    controllingLayer.scopeResolver.reset();
    const tree = comparisonTree(languageMode, controllingLayer, options);
    if (!tree) return unavailable();
    let comparison;
    if (!currentFirst) comparison = comparisonIndent(this, controllingLayer, tree, context);

    // Check the row's text budget even if the caller only wants a baseline.
    const content = this.lineContent(row);
    controllingLayer.scopeResolver.reset();
    let dedentDelta = 0;
    if (!options.skipDedentCheck) {
      const layer = currentLayer(languageMode, row, content) ?? controllingLayer;
      let ownTree = tree;
      if (layer !== controllingLayer) {
        layer.scopeResolver.reset();
        ownTree = currentTree(languageMode, layer, options);
        if (!ownTree) return unavailable();
      }
      const result = currentIndent(this, layer, ownTree, context, content);
      layer.scopeResolver.reset();
      if (result.captureMode)
        return this.applyRowOverride(result, context, options, existingIndent);
      dedentDelta = result.dedentDelta;
    }

    if (currentFirst) {
      comparisonRowIndent = this.comparisonIndentForRow(row, comparisonRow, tabLength, options);
      comparison = comparisonIndent(this, controllingLayer, tree, context);
      controllingLayer.scopeResolver.reset();
    }
    const { indentDelta, matchNextResult } = comparison;
    const finalIndent = (matchNextResult ?? comparisonRowIndent) + indentDelta + dedentDelta;
    // Keep partial indentation already present when preserving whitespace.
    const adjustedIndent = Math.max(finalIndent - Math.floor(existingIndent), 0);
    if (!options.skipEvent)
      this.emitIndentSuggestion("did-suggest-indent", {
        currentRow: row,
        comparisonRow,
        comparisonRowIndent,
        indentDelta,
        dedentDelta,
        finalIndent,
        adjustedIndent,
        captureMode: "normal",
      });
    return adjustedIndent;
  }

  applyRowOverride(
    { captureMode, matchIndentLevel },
    { currentRow, comparisonRow, tabLength },
    options,
    existingIndent,
  ) {
    if (captureMode === "preserve") {
      options.preservedRows?.add(currentRow);
      if (!options.skipEvent)
        this.emitIndentSuggestion("did-suggest-indent", {
          currentRow,
          comparisonRow,
          captureMode,
          finalIndent: this.indentLevelForBufferRow(currentRow, tabLength),
        });
      return null;
    }

    const finalIndent =
      captureMode === "none" ? 0 : Math.max(matchIndentLevel - Math.floor(existingIndent), 0);
    if (!options.skipEvent)
      this.emitIndentSuggestion("did-suggest-indent", {
        currentRow,
        comparisonRow,
        ...(captureMode === "match" ? { matchIndentLevel } : {}),
        finalIndent,
        captureMode,
      });
    return finalIndent;
  }

  deferIndentSuggestion(
    row,
    tabLength,
    rawOptions,
    { comparisonRow, comparisonRowIndent, controllingLayer },
  ) {
    const languageMode = this.languageMode;
    const revision = this.buffer.getTextRevision?.();
    const epoch = languageMode.getSyntaxRequestEpoch?.();
    if (!this.hasRow(comparisonRow) || !this.hasRow(row)) return Promise.resolve(undefined);
    const comparisonText = this.lineSource(comparisonRow);
    const rowText = this.lineSource(row);
    if (!comparisonText || !rowText) return Promise.resolve(undefined);
    return languageMode.atTransactionEnd().then(({ parseError }) => {
      if (
        parseError ||
        this.languageMode !== languageMode ||
        languageMode.destroyed ||
        controllingLayer.destroyed ||
        this.buffer.getTextRevision?.() !== revision ||
        languageMode.getSyntaxRequestEpoch?.() !== epoch ||
        !this.hasRow(comparisonRow) ||
        !this.hasRow(row)
      )
        return undefined;
      // Both phases must wait for current syntax. Retrying a missing dedent
      // snapshot synchronously would visit the same unavailable layer forever.
      // A later edit can also make the original comparison no longer relevant.
      const currentComparisonText = this.lineSource(comparisonRow);
      const currentRowText = this.lineSource(row);
      if (
        !currentComparisonText ||
        !currentRowText ||
        !comparisonText.equals(currentComparisonText) ||
        !rowText.equals(currentRowText)
      )
        return undefined;
      const tree = controllingLayer.getOrParseTree({ force: false });
      if (!tree) return undefined;
      return this.suggestedIndentForBufferRow(row, tabLength, {
        ...rawOptions,
        comparisonRow,
        comparisonRowIndent,
        tree,
        controllingLayer,
      });
    });
  }

  /**
   * @public
   * @status extended
   *
   * Register a callback that fires when `IndentResolver` suggests an
   * indentation level.
   *
   * This callback is merely a glimpse into the indentation life-cycle and does
   * not offer the callback any opportunity to change the value being
   * suggested. Its goal is to report metadata that may make it easier to
   * diagnose _why_ a particular indentation level is being suggested without
   * having to step through the logic in a debugger.
   *
   * Nearly all exit paths for {@link #suggestedIndentForBufferRow} and
   * {@link #suggestedIndentForEditedBufferRow} invoke this callback.
   *
   * One indentation “level” consists of either (a) one tab character, or (b)
   * one multiple of `editor.tabLength` spaces (if `editor.softTabs` is
   * `true`).
   *
   * - `callback` A `Function` that takes one parameter:
   *   - `meta` An `Object` consisting of _some subset_ of the following
   *     properties:
   *     - `captureMode` A `String` describing one of several different modes
   *       which influence a capture; when this property is absent, it means
   *       that indentation level was determined in a simpler manner that
   *       did not use any Tree-sitter features.
   *       - A value of `normal` means that an indentation level was determined
   *         through the normal two-phase process.
   *       - A value of `match` means that an indentation level was determined
   *         when we encountered a `@match` capture. `@match` captures are
   *         considered in Phase 2, but use the syntax tree to override earlier
   *         logic and give a definitive answer on a row’s indentation level.
   *       - A value of `none` means that a `@none` capture was encountered in
   *         Phase 2. `@none` is an extremely rare capture that, when used,
   *         instantly signals a suggested indent level of `0`, overriding all
   *         other logic.
   *     - `currentRow` The `Number` of the row whose indentation was suggested.
   *       (Zero-indexed, so you must add one to match the row number displayed
   *       in the gutter.)
   *     - `comparisonRow` The `Number` of the row that was consulted to
   *       determine the baseline indentation of the target row. This is
   *       often the row directly above `row`, but can be an earlier row if
   *       the target row was preceded by whitespace. (Zero-indexed just like
   *       `currentRow`.)
   *     - `comparisonRowIndent` `Number` The indentation level of the
   *       comparison row.
   *     - `indentDelta` `Number` The amount of indentation (in increments)
   *       suggested during the first phase of indent analysis. This phase
   *       determines the baseline indentation of the target row by querying
   *       the content on the comparison row. (For instance, if the comparison
   *       row ends with `(`, `indentDelta` will typically be `1`.) Since
   *       the first phase can only maintain or increase the indentation level,
   *       this value will be either `0` or `1`.
   *     - `dedentDelta` `Number` The amount of indentation (in increments)
   *       suggested during the second phase of indent analysis. This phase
   *       determines whether any content on the target line suggests that we
   *       should dedent the line by one level. (For instance, if the target
   *       line starts with `)`, `dedentDelta` will often be `-1`.) Since the
   *       second phase can only maintain or decrease the indentation level,
   *       this value will be either `0` or `-1`.
   *     - `matchIndentLevel` `Number` A number representing the ideal amount
   *       of indentation as determined by a `@match` capture. A `@match`
   *       capture tries to match the indentation level of a previous line in
   *       the buffer — one that it has a semantic relationship with — instead
   *       of determining indentation in relative terms. When it's present, it
   *       overrides the conventional indentation logic.
   *     - `finalIndent` `Number` A number representing the final value that
   *       will shortly be returned from a call to
   *       `suggestedIndentForBufferRow`. This value does not account for the
   *       `preserveLeadingWhitespace` option; it represents what the actual
   *       indentation level of the line is going to be.
   *     - `adjustedIndent` `Number` Like `finalIndent`, but takes existing
   *       indentation level into account if the `preserveLeadingWhitespace`
   *       option was enabled. For instance, if `finalIndent` is `5`, but the
   *       target row already has an indent level of `3`, `adjustedIndent` will
   *       instead be `2`. If `preserveLeadingWhitespace` is `false`,
   *       `finalIndent` and `adjustedIndent` will always be identical.
   */
  onDidSuggestIndent(callback) {
    return this.emitter.on("did-suggest-indent", callback);
  }

  suggestedIndentForBufferRows(startRow, endRow, tabLength, options = {}) {
    const results = new Map();
    const iterator = this.iterateSuggestedIndentationRows(startRow, endRow, tabLength, options);
    while (true) {
      const next = iterator.next();
      if (next.done) return next.value === null ? null : results;
      results.set(...next.value);
    }
  }

  scanSuggestedIndentation(ranges, tabLength, options = {}) {
    return scanSuggestedIndentation(this, ranges, tabLength, options);
  }

  *iterateSuggestedIndentationRows(startRow, endRow, tabLength, options = {}) {
    options = {
      isReindenting: !options.isPastedText && !options.preserveLeadingWhitespace,
      ...options,
    };
    const revision = this.buffer.getTextRevision();
    function* consecutiveRows() {
      for (let row = startRow; row <= endRow; row++) yield row;
    }
    const rows = options.rows ?? consecutiveRows();
    const trees = new Map();
    const treeForLayer = (layer) => {
      if (!trees.has(layer)) {
        if (trees.size >= 32) trees.delete(trees.keys().next().value);
        trees.set(
          layer,
          options.treeForLayer
            ? options.treeForLayer(layer)
            : withoutPredicateTextBudget(() => layer.getOrParseTree()),
        );
      }
      return trees.get(layer);
    };
    let { languageMode } = this;
    let root = languageMode.rootLanguageLayer;
    if (!root || !root.tree || !root.ready) {
      if (options.requireComplete) throw new QueryBudgetExceeded("indentation-unavailable");
      return null;
    }

    // Returned values may be additive; references and @match captures need
    // the absolute indentation that previously planned rows will have.
    const indentationLevels = options.indentationLevels ?? new Map();
    const preservedRows = new Set();
    let previousRow = -1,
      previousComparison = 0;

    let { isPastedText = false } = options;
    let indentDelta,
      preservePastedIndentation = false;

    for (const row of rows) {
      options.checkCurrent?.();
      if (this.buffer.getTextRevision() !== revision) return null;
      const rowOptions = options.rowOptions?.get(row);
      if (rowOptions) {
        const settings = {
          ...options,
          ...rowOptions,
          indentationLevels,
          treeForLayer,
          isReindenting:
            rowOptions.isReindenting ??
            (!rowOptions.preserveLeadingWhitespace && !rowOptions.edited),
          forceTreeParse: true,
        };
        settings.comparisonRow ??= this.getComparisonRow(row, settings);
        settings.comparisonRowIndent = this.comparisonIndentForRow(
          row,
          settings.comparisonRow,
          tabLength,
          settings,
        );
        const level = rowOptions.edited
          ? this.suggestedIndentForEditedBufferRow(row, tabLength, settings)
          : this.suggestedIndentForBufferRow(row, tabLength, settings);
        if (level?.then) throw new Error("Prepared indentation requires settled syntax");
        yield [row, Number.isFinite(level) ? level : null];
        if (Number.isFinite(level))
          indentationLevels.set(
            row,
            settings.preserveLeadingWhitespace
              ? this.indentLevelForBufferRow(
                  row,
                  tabLength,
                  settings.insertedIndentLengths?.get(row) ?? 0,
                  Math.floor(level * tabLength),
                )
              : level,
          );
        continue;
      }
      preservedRows.clear();
      const comparisonRow =
        options.comparisonRow ??
        (options.skipBlankLines !== false &&
        row > 1 &&
        row === previousRow + 1 &&
        this.buffer.isRowBlank(row - 1)
          ? previousComparison
          : this.getComparisonRow(row, options));
      previousRow = row;
      previousComparison = comparisonRow;
      // If this row were being indented by `suggestedIndentForBufferRow`, it'd
      // look at the end of the previous row to find the controlling layer,
      // because we start at the previous row to find the suggested indent for
      // the current row.
      let controllingLayer = languageMode.controllingLayerAtPoint(
        this.buffer.clipPosition(new Point(comparisonRow, Infinity)),
        // This query isn't as precise as the one we end up making later, but
        // that's OK. This is just a first pass.
        (layer) => !!layer.queries.indentsQuery,
      );
      if (isPastedText) {
        // In this mode, we're not trying to auto-indent every line; instead,
        // we're trying to auto-indent the _first_ line of a region of text
        // that's just been pasted, while trying to preserve the relative
        // levels of indentation within the pasted region. So if the
        // auto-indent of the first line increases its indent by one level,
        // all other lines should also be increased by one level — without even
        // consulting their own suggested indent levels.
        if (preservePastedIndentation) {
          yield [row, null];
          continue;
        }
        if (row === startRow) {
          // The only time we consult the indents query is for the first row,
          // so we're not going to insist that the _entire range_ fall under
          // the control of a layer with an indents query — just the row we
          // need.
          if (!controllingLayer) {
            // A grammar without indentation rules declines to adjust the
            // pasted block. A complete stream must still cover every row;
            // null preserves its whitespace without treating this as failure.
            if (!options.requireComplete) return null;
            preservePastedIndentation = true;
            yield [row, null];
            continue;
          }
          let tree = treeForLayer(controllingLayer);
          if (!tree) {
            if (options.requireComplete) throw new QueryBudgetExceeded("indentation-unavailable");
            return null;
          }

          let firstLineCurrentIndent = this.indentLevelForBufferRow(row, tabLength);

          let firstLineIdealIndent = this.suggestedIndentForBufferRow(row, tabLength, {
            ...options,
            comparisonRowIndent:
              options.comparisonRowIndent ?? indentationLevels.get(comparisonRow),
            indentationLevels,
            controllingLayer,
            tree,
            treeForLayer,
            preservedRows,
          });

          if (preservedRows.has(row)) {
            if (!options.requireComplete) return null;
            preservePastedIndentation = true;
            yield [row, null];
            continue;
          }
          if (typeof firstLineIdealIndent !== "number" || !Number.isFinite(firstLineIdealIndent)) {
            // If we decline to suggest an indent level for the first line,
            // then there's no change to be made here. Keep the whole region
            // the way it is.
            if (options.requireComplete) throw new QueryBudgetExceeded("indentation-unavailable");
            return null;
          } else {
            indentDelta = options.preserveLeadingWhitespace
              ? firstLineIdealIndent
              : firstLineIdealIndent - firstLineCurrentIndent;
            if (indentDelta === 0) {
              // A relative paste with no shift must keep its original bytes,
              // including hard tabs and whitespace-only rows. A complete
              // stream still covers every row without normalizing its prefix.
              if (!options.requireComplete) return null;
              preservePastedIndentation = true;
              yield [row, null];
              continue;
            }
            yield [row, firstLineIdealIndent];
          }
          continue;
        }

        // All rows other than the first are easy — just apply the delta.
        let actualIndent = this.indentLevelForBufferRow(row, tabLength);

        yield [
          row,
          options.preserveLeadingWhitespace
            ? Math.max(indentDelta, 0)
            : Math.max(actualIndent + indentDelta, 0),
        ];
        continue;
      }

      // For line X to know its appropriate indentation level, it needs row X-1,
      // if it exists, to be indented properly. That's why `TextEditor` wants to
      // indent each line atomically. Instead, we'll determine the right level
      // for the first row, then supply the result for the previous row when we
      // call `suggestedIndentForBufferRow` for the _next_ row, and so on, so
      // that `suggestedIndentForBufferRow` doesn't try to look up the comparison
      // row itself and find out we haven't actually fixed any of the previous
      // rows' indentations yet.
      {
        const tree = controllingLayer ? treeForLayer(controllingLayer) : null;
        if (controllingLayer && !tree) {
          if (options.requireComplete) throw new QueryBudgetExceeded("indentation-unavailable");
          return;
        }
        let rowOptions = {
          ...options,
          tree,
          controllingLayer,
          comparisonRow,
          comparisonRowIndent: indentationLevels.get(comparisonRow),
          indentationLevels,
          treeForLayer,
          preservedRows,
        };
        const indent = this.suggestedIndentForBufferRow(row, tabLength, rowOptions);
        if (preservedRows.has(row)) {
          indentationLevels.set(row, this.indentLevelForBufferRow(row, tabLength));
          yield [row, null];
          continue;
        }
        if (typeof indent !== "number" || !Number.isFinite(indent)) {
          // We could not retrieve the correct indentation level for this row
          // without re-parsing the tree. We should give up and return what we
          // have so that `TextEditor` can finish the job through a less
          // efficient means.
          if (options.requireComplete) throw new QueryBudgetExceeded("indentation-unavailable");
          return;
        }
        indentationLevels.set(
          row,
          options.preserveLeadingWhitespace
            ? this.indentLevelForBufferRow(
                row,
                tabLength,
                options.insertedIndentLengths?.get(row) ?? 0,
                Math.floor(indent * tabLength),
              )
            : indent,
        );
        yield [row, indent];
      }
    }
  }

  suggestedIndentForEditedBufferRow(row, tabLength, options = {}) {
    return this.resolveWithinBudget(() =>
      this.computeSuggestedIndentForEditedBufferRow(row, tabLength, options),
    );
  }

  computeSuggestedIndentForEditedBufferRow(row, tabLength, options = {}) {
    if (!this.hasRow(row)) return undefined;
    let { languageMode } = this;
    const revision = this.buffer.getTextRevision?.();
    const epoch = languageMode.getSyntaxRequestEpoch?.();
    const currentRowIndent = this.indentLevelForBufferRow(row, tabLength);
    let comparisonRow = options.comparisonRow ?? this.getComparisonRow(row, options);

    // If the row is not indented at all, we have nothing to do, because we can
    // only dedent a line at this phase.
    if (currentRowIndent === 0) {
      return;
    }

    // If we're on the first row, we have no preceding line to compare
    // ourselves to. We should do nothing.
    if (row === 0) {
      return;
    }

    // By the time this function runs, we probably know enough to be sure of
    // which layer controls the beginning of this row, even if we don't know
    // which one owns the position at the cursor.
    //
    // Use the position of the first text on the line as the reference point.
    const lineContent = this.lineContent(row);
    const controllingLayer = currentLayer(languageMode, row, lineContent);
    if (!controllingLayer) {
      return undefined;
    }

    let {
      queries: { indentsQuery },
      scopeResolver,
    } = controllingLayer;
    if (!indentsQuery) {
      return undefined;
    }

    // TODO: We use `ScopeResolver` here so that we can use its tests. Maybe we
    // need a way to share those tests across different kinds of capture
    // resolvers.
    scopeResolver.reset();

    // Ideally, we're running when the tree is clean, but if not, we must
    // re-parse the tree in order to make an accurate indents query.
    let indentTree = options.treeForLayer ? options.treeForLayer(controllingLayer) : options.tree;
    if (!indentTree && options.treeForLayer) {
      if (options.requireComplete) throw new QueryBudgetExceeded("indentation-unavailable");
      return null;
    }
    if (!indentTree) {
      // Unlike `suggestedIndentForBufferRow`, this method is not something
      // that can run in the middle of a transaction. That means we don't need
      // to consult the reparse budget.
      if (
        !controllingLayer.treeIsDirty ||
        options.forceTreeParse ||
        !languageMode.useAsyncIndent ||
        !languageMode.useAsyncParsing
      ) {
        indentTree = withoutPredicateTextBudget(() => controllingLayer.getOrParseTree());
      } else {
        return languageMode.atTransactionEnd().then(({ changeCount, parseError }) => {
          if (
            changeCount > 1 ||
            parseError ||
            this.languageMode !== languageMode ||
            languageMode.destroyed ||
            controllingLayer.destroyed ||
            this.buffer.getTextRevision?.() !== revision ||
            languageMode.getSyntaxRequestEpoch?.() !== epoch ||
            !this.hasRow(row)
          ) {
            // Unlike `suggestedIndentForBufferRow`, we should not return
            // `undefined` here and implicitly tell `TextEditor` to handle the
            // auto-indent itself. If there were several changes in this
            // transaction, we missed our chance to dedent this row, and should
            // return `null` to signal that `TextEditor` should do nothing
            // about it.
            return null;
          }
          let result = this.suggestedIndentForEditedBufferRow(row, tabLength, {
            ...options,
            tree: controllingLayer.tree,
          });
          if (currentRowIndent === result) {
            // Return `null` here so that `TextEditor` realizes that no work
            // needs to be done.
            return null;
          }
          return result;
        });
      }
    }

    if (!indentTree) {
      console.error(`No indent tree!`, controllingLayer.inspect());
      return undefined;
    }

    const indents = this.captureQuery(controllingLayer, indentsQuery, indentTree, {
      startPosition: { row: row - 1, column: Infinity },
      endPosition: { row: row + 1, column: 0 },
    });

    // This is the indent level that is suggested from context — the level we'd
    // have if this row were completely blank. We won't alter the indent level
    // of the current row — even if it's “wrong” — unless typing triggers a
    // dedent. But once a dedent is triggered, we should dedent one level from
    // this value, not from the current row indent.
    //
    // If more than one level of dedent is needed, a `@match` capture must be
    // used so that indent level can be expressed in absolute terms.
    const originalRowIndent = this.suggestedIndentForBufferRow(row, tabLength, {
      ...options,
      skipBlankLines: true,
      skipDedentCheck: true,
      skipEvent: true,
      tree: indentTree,
    });

    const context = {
      currentRow: row,
      comparisonRow,
      tabLength,
      indentationLevels: options.indentationLevels,
    };
    const result = editedIndent(this, controllingLayer, indents, context, lineContent);
    scopeResolver.reset();
    if (result.captureMode) return this.applyRowOverride(result, context, {}, 0);

    const finalIndent = result.dedent ? Math.max(0, originalRowIndent - 1) : currentRowIndent;
    this.emitIndentSuggestion("did-suggest-indent", {
      currentRow: row,
      comparisonRow,
      finalIndent,
      captureMode: "normal",
    });
    return finalIndent;
  }

  getComparisonRow(row, { skipBlankLines = true, isReindenting = false } = {}) {
    let comparisonRow = row - 1;
    if (skipBlankLines) {
      // It usually makes no sense to compare to a blank row, so we'll move
      // upward until we find a line with text on it.
      while (comparisonRow > 0) {
        if (this.exceedsRowBudget(comparisonRow)) {
          // A bounded prefix can prove that this row is nonblank. A blank
          // prefix proves nothing about the rest of an oversized line.
          if (isReindenting) {
            const source = this.buffer.getTextSnapshot();
            const start = source.lineStart(comparisonRow);
            if (!rangeIsBlank(source, start, start + this.maxRangeLength)) break;
          }
          throw new QueryBudgetExceeded("range-limit");
        }
        if (!this.buffer.isRowBlank(comparisonRow)) break;
        comparisonRow--;
      }
    }
    return comparisonRow;
  }

  indentLevelForLine(line, tabLength, initialColumn = 0) {
    let indentLength = initialColumn;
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

  lineSource(row) {
    if (!this.hasRow(row)) return null;
    this.checkRowRange(row);
    const source = this.buffer.getTextSnapshot();
    if (row >= source.lineCount) return null;
    const start = source.lineStart(row);
    return source.subtext(start, start + this.buffer.lineLengthForRow(row));
  }

  lineContent(row) {
    this.checkRowRange(row);
    const source = this.buffer.getTextSnapshot();
    const lineStart = source.lineStart(row);
    return {
      source,
      lineStart,
      ...trimmedRange(source, lineStart, lineStart + this.buffer.lineLengthForRow(row)),
    };
  }

  indentLevelForBufferRow(row, tabLength, skip = 0, initialColumn = 0) {
    this.checkRowRange(row);
    const source = this.buffer.getTextSnapshot();
    const start = source.lineStart(row);
    const end = start + this.buffer.lineLengthForRow(row);
    return leadingIndentation(source, Math.min(end, start + skip), end, tabLength, initialColumn)
      .level;
  }

  nodeMatchesLineContent(node, content, prefix = false) {
    const length = node.endIndex - node.startIndex;
    const available = content.end - content.start;
    if (prefix ? length > available : length !== available) return false;
    for (let offset = 0; offset < length;) {
      checkPredicateTextLength(0);
      const value = node.tree.textCallback(node.startIndex + offset, node.startPosition);
      const count = Math.min(value?.length ?? 0, length - offset, 4096);
      if (
        !count ||
        content.source.slice(content.start + offset, content.start + offset + count) !==
          value.slice(0, count)
      )
        return false;
      offset += count;
    }
    return true;
  }

  resolveMatch(capture, { currentRow, tabLength, indentationLevels }) {
    let { node } = capture;

    // `indent.match` used to be called `indent.matchIndentOf`.
    let matchIndentOf = this.getProperty(capture, ["match", "matchIndentOf"], "string", null);
    // `indent.offset` used to be called `indent.offsetIndent`.
    let offsetIndent = this.getProperty(capture, ["offset", "offsetIndent"], "number", 0);

    // A `@match` or `@match.next` capture must have an `indent.match`
    // predicate. If it’s missing, the capture is invalid and we should pretend
    // it wasn’t there at all.
    if (!matchIndentOf) return undefined;

    // Turn an `indent.match` predicate into a node position.
    let targetPosition = resolveNodePosition(node, matchIndentOf);
    let targetRow = targetPosition?.row;
    // If we fail to resolve the node position, it means the path described
    // doesn't exist. We should behave as though this `@match` capture wasn’t
    // present at all.
    if (typeof targetRow !== "number" || targetRow >= currentRow) {
      return undefined;
    }

    let baseIndent;
    if (indentationLevels) {
      baseIndent = indentationLevels.get(targetRow);
    }
    baseIndent ??= this.indentLevelForBufferRow(targetRow, tabLength);

    let result = baseIndent + offsetIndent;

    // Because `indent.offset` can be any number, we can wind up with a
    // negative number here, which is invalid.
    return Math.max(result, 0);
  }

  // Look up an `indent.` capture property applied with a `#set!` directive,
  // optionally coercing to a specified type or falling back to a default
  // value.
  //
  // `names` can be an array in cases where the property may have several
  // aliases. The first one that exists will be returned. (Omit the leading
  // `indent.` when passing property names.)
  getProperty(capture, names, coercion = null, fallback = null) {
    let { setProperties: props = {} } = capture;
    if (typeof names === "string") {
      names = [names];
    }
    for (let name of names) {
      let fullName = `indent.${name}`;
      if (!(fullName in props)) {
        continue;
      }
      return this.coerce(props[fullName], coercion) ?? fallback;
    }
    return fallback;
  }

  coerce(value, coercion) {
    switch (coercion) {
      case String:
      case "string":
        if (value == null) return "";
        return value;
      case Number:
      case "number": {
        let number = Number(value);
        if (isNaN(number)) return null;
        return number;
      }
      case Boolean:
      case "boolean":
        if (value == null) return null;
        return true;
      default:
        return value;
    }
  }

  applyTests(capture, meta) {
    let { node, assertedProperties: asserted = {}, refutedProperties: refuted = {} } = capture;
    for (let [name, test] of Object.entries(IndentResolver.TESTS)) {
      let fullName = `indent.${name}`;
      let passed = true;
      if (asserted[fullName]) {
        passed = test(node, asserted[fullName], meta);
      } else if (refuted[fullName]) {
        passed = !test(node, refuted[fullName], meta);
      }
      if (!passed) return false;
    }
    return true;
  }
}

// Indentation queries have a small number of query tests. These can't be
// implemented as generic scope tests because they expose metadata that only
// makes sense in an indentation context.
IndentResolver.TESTS = {
  // Structural rules may guide an explicit reindent, but must not infer a
  // newly typed line's intended scope from temporarily incomplete Python syntax.
  reindent(_node, _value, { isReindenting }) {
    return Boolean(isReindenting);
  },
  // Returns `true` if the position descriptor's row equals that of the current
  // row (the row whose indentation level is being suggested).
  //
  // For example:
  //
  //   (#is? indent.matchesCurrentRow startPosition)
  //
  // in a `@match` capture will pass if the captured node starts on the current
  // row.
  matchesCurrentRow(node, value, { currentRow }) {
    let position = resolveNodePosition(node, value);
    if (!position) return null;
    return position.row === currentRow;
  },

  // Returns `true` if the position descriptor's row equals that of the
  // comparison row (the row used as a reference when determining the
  // indentation level of the current row).
  //
  // For example:
  //
  //   (#is? indent.matchesComparisonRow endPosition)
  //
  // in a `@match` capture will pass if the captured node ends on the
  // comparison row.
  matchesComparisonRow(node, value, { comparisonRow }) {
    let position = resolveNodePosition(node, value);
    if (!position) return null;
    return position.row === comparisonRow;
  },
};

module.exports = IndentResolver;
