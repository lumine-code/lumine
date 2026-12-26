const {
  runQuery,
  boundedQueryRange,
  checkPredicateTextLength,
  QueryBudgetExceeded,
} = require("../query/query-budget");
const { OpenScopeMap, SortedBoundaryList } = require("./highlight-iterator");
const captureQuery = require("../query/query-cache");
const Point = require("../../../text/point");

function collectSyntaxBoundaries(layer, from, to, options = {}) {
  let { buffer } = layer.languageMode;
  if (!(layer.language && layer.tree) || layer.tree.revision !== buffer.getTextRevision()) {
    return [[], new OpenScopeMap()];
  }

  from = buffer.clipPosition(Point.fromObject(from, true));
  to = buffer.clipPosition(Point.fromObject(to, true));

  let boundaries = new SortedBoundaryList();
  let extent = layer.getExtent();

  let limitedReason = null;
  let queryEnd = to;
  const source = layer.languageMode.document.capture().text;
  if (options.presentation) {
    const window = boundedQueryRange(
      source,
      buffer.characterIndexForPosition(from),
      buffer.characterIndexForPosition(to),
      layer.languageMode.queryBudget?.presentationWindowLength ??
        (from.row === to.row && to.column - from.column > 16384 ? 2048 : 16384),
    );
    if (window.clipped) {
      limitedReason = "source-window";
      queryEnd = buffer.positionForCharacterIndex(window.endIndex);
    }
  }
  let captures = [];
  if (!options.skipCaptures && from.compare(queryEnd) < 0) {
    captures =
      captureQuery(
        layer,
        layer.queries.highlightsQuery,
        layer.tree,
        {
          startPosition: from,
          endPosition: queryEnd,
        },
        (query, node, queryOptions) => {
          const result = runQuery(query, node, queryOptions, {
            ...layer.languageMode.queryBudget,
            timeoutMs: Math.max(
              0,
              options.deadline == null
                ? (layer.languageMode.queryBudget?.timeoutMs ?? 25)
                : options.deadline - (layer.languageMode.queryBudget?.now?.() ?? performance.now()),
            ),
          });
          if (!result.complete) throw new QueryBudgetExceeded(result.reason);
          return result.results;
        },
      ) ?? [];
  }
  layer.scopeResolver.reset();

  let processedCaptures = 0;
  for (let capture of captures) {
    if ((processedCaptures++ & 31) === 0) checkPredicateTextLength(0);
    let { node } = capture;
    if (layer.scopeResolver.shouldInvalidateOnChange(capture)) {
      // This node wants to be invalidated in its entirety whenever a change
      // happens within it. This setting should be added to a query whenever
      // (a) a certain node's scope name can change just from its contents
      // changing, and (b) that node can possibly span more than one line.
      //
      // Without this setting, we're liable to invalidate only the line that
      // a change happened on, because we have no other way of knowing how
      // significant of a change it is. If we were able to do so, we'd set
      // this property automatically on any capture that (a) involved a
      // `#match?` predicate, and (b) started and ended on different lines.
      layer.nodesToInvalidateOnChange.add(node);
    }
    // Phantom nodes invented by the parse tree. Indentation captures can use
    // `allowEmpty` to force these to be considered, but for marking scopes,
    // there's no need for it; it'd just cause us to open and close a scope
    // in the same position.
    if (node.childCount === 0 && node.startIndex === node.endIndex) {
      continue;
    }

    // Ask the `ScopeResolver` to process each capture in turn. Some captures
    // will be ignored if they fail certain tests, and some will have their
    // original range altered.
    layer.scopeResolver.store(capture);
  }

  // A `HighlightIterator` will want to know which scopes were already open
  // when this range began. Sadly, we also have to keep track of the point in
  // the buffer at which each of those scopes would've been added, because
  // it's possible that later we'll find out that a deeper iterator has
  // suppressed the application of that scope boundary at that position.
  let alreadyOpenScopes = new OpenScopeMap();

  // How do we add a layer's root scope? There's no easy answer.
  //
  // If we rely on the grammar author to map the tree's root node to the
  // language's root scope, they could forget to do it, or map a scope that
  // isn't the same as the one given in the grammar's config file. We'd also
  // limit the ability of that `highlights.scm` to be used in multiple
  // contexts — for example, the HTML grammar would always carry around a
  // `text.html.basic` scope name no matter where we put it.
  //
  // If we manage it ourselves, we invite the complexity of _manually_
  // applying a root scope — plus knowing when it actually _shouldn't_ be
  // applied, and making sure that `scopeDescriptorForPosition` returns
  // results that agree with reality.
  //
  // Option B is the one we reluctantly choose because it gives us more
  // control. Here's roughly how this works:
  //
  // * The base language scope on the root layer will always be applied.
  // * The base language scope on an injection layer will be applied in areas
  //   where that injection is active, unless we were told otherwise in
  //   `addInjectionPoint`. That method's `languageScope` property can
  //   define another scope name to use instead… or pass `null`, signaling
  //   that we should skip the root scope altogether. (This is the best
  //   approach for special-purpose injections like `todo` and `hyperlink`.)
  // * A grammar can still opt to place a root scope conditionally based on
  //   whether it's on an injection layer. This also allows a grammar to
  //   apply that root scope more selectively in injection contexts if
  //   desired.

  // Ensure the whole source file (or whole bounds of the injection) is
  // annotated with the language's base scope name. We _do not_ want to leave
  // this up to the grammar author; it's too important. Also ensure that the
  // base scope name of an injection covers the true boundaries of where that
  // injection is active.
  //
  // NOTE: If an injection is active over a number of disjoint ranges, this
  // may have some surprising effects. For instance, areas where PHP is
  // injected into HTML…
  //
  //    <h1><?php echo "foo" ?></h1>
  //
  // …will include `<?php`, `echo`, `"foo"`, and `?>`, but may exclude the
  // spaces between those tokens. This is a consequence of the design of
  // a particular Tree-sitter parser and should be mitigated with the
  // `includeAdjacentWhitespace` option of `addInjectionPoint`.
  //
  let includedRanges =
    layer.depth === 0 && !layer.rootRangesRestricted ? [extent] : layer.getCurrentRanges();

  let languageScopeIdForRange = () => layer.languageScopeId;
  if (typeof layer.languageScope === "function") {
    languageScopeIdForRange = (range) => {
      const scopeName = layer.languageMode.readCallbackConfiguration(() =>
        layer.languageScope(layer.grammar, layer.languageMode.buffer, range),
      );
      if (Array.isArray(scopeName)) {
        return scopeName.map((s) => layer.languageMode.idForScope(s));
      } else {
        return layer.languageMode.idForScope(scopeName);
      }
    };
  }

  if (layer.languageScopeId || typeof layer.languageScope === "function") {
    for (let range of includedRanges) {
      // Filter out ranges that have no intersection with ours.
      if (range.end.isLessThanOrEqual(from)) {
        continue;
      }
      if (range.start.isGreaterThanOrEqual(to)) {
        continue;
      }

      let languageScopeIds = languageScopeIdForRange(range);
      if (!languageScopeIds) continue;

      if (!Array.isArray(languageScopeIds)) {
        languageScopeIds = [languageScopeIds];
      }

      if (range.start.isLessThan(from)) {
        // If we get this far, we know that the base language scope was open
        // when our range began.
        // setBoundary(root: true) prepends each scope while streaming, so
        // reconstruct that same outer-to-inner order when seeking mid-range.
        alreadyOpenScopes.set(range.start, [...languageScopeIds].reverse());
      } else {
        // Range start must be between `from` and `to`, or else equal `from`
        // exactly.
        for (let id of languageScopeIds) {
          layer.scopeResolver.setBoundary(range.start, id, "open", {
            root: true,
            length: Infinity,
          });
        }
      }

      if (range.end.isGreaterThan(to)) {
        // Do nothing; we don't need to set this boundary.
      } else {
        // The range must end somewhere within our range.
        //
        // Close the boundaries in the opposite order of how we opened them.
        for (let i = languageScopeIds.length - 1; i >= 0; i--) {
          layer.scopeResolver.setBoundary(range.end, languageScopeIds[i], "close", {
            root: true,
            length: Infinity,
          });
        }
      }
    }
  }

  // `ScopeResolver` ensures that these points will be iterated in buffer
  // order.
  for (let [point, data] of layer.scopeResolver) {
    // The boundaries that occur before the start of our range will tell us
    // which scopes should already be open when our range starts.
    if (point.isLessThan(from)) {
      alreadyOpenScopes.set(point, data.open);
      for (let c of data.close) {
        alreadyOpenScopes.removeLastOccurrenceOf(c);
      }
      continue;
    } else if (point.isGreaterThan(to)) {
      continue;
    }

    let OPEN_KEY = { position: point, boundary: "start" };
    let CLOSE_KEY = { position: point, boundary: "end" };

    // Each point will contain either one or more scopes to _close_…
    if (data.close.length > 0) {
      boundaries.add(CLOSE_KEY, {
        scopeIds: Object.freeze(data.close),
      });
    }

    // …or one or more scopes to _open_. One point is not allowed to close
    // one scope and open another; there's always a chance that a different
    // injection layer needs to act in between.
    if (data.open.length > 0) {
      boundaries.add(OPEN_KEY, {
        scopeIds: Object.freeze(data.open),
      });
    }
  }

  return [boundaries, alreadyOpenScopes, limitedReason];
}

module.exports = { collectSyntaxBoundaries };
