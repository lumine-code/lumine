const {
  runQuery,
  boundedQueryRange,
  withPredicateTextBudget,
  QueryBudgetExceeded,
} = require("./query/query-budget");
const Point = require("../../text/point");
const Range = require("../../text/range");
const { rangeForNode } = require("./node-helpers");
const { collectInjectionMatches, mergeInjectionState } = require("./injections");
const { recordEmptyCallbackScan } = require("./tree-reuse");

// Warm ordinary documents can finish one guarded query synchronously. Larger
// populations still use the smaller cooperative windows above.
const SYNCHRONOUS_INJECTION_QUERY_UNITS = 64 * 1024;
// Injection routing sometimes tests complete comments/templates, not just an
// identifier. Permit ordinary large comments while retaining a hard text cap;
// extracted language names and custom scope predicates keep their 64 Ki limit.
const INJECTION_PREDICATE_TEXT_UNITS = 1024 * 1024;
const DRAFT_SCAN_SLICE_MS = 1.5;
const DRAFT_SCAN_MAX_WINDOWS = 12;

function collectInjectionCandidateNodes(layer, tree, types, range, injectionPointVersion) {
  if (types.length === 0) {
    return [];
  }

  const treeRange = rangeForNode(tree.rootNode);
  const start = Point.max(range.start, treeRange.start);
  const end = Point.min(range.end, treeRange.end);
  if (start.compare(end) >= 0) {
    return [];
  }

  const chunkRows = Math.max(1, layer.languageMode.injectionCandidateChunkRows);
  const chunkCodeUnits = Math.max(
    2,
    Math.min(8192, layer.languageMode.injectionCandidateChunkCodeUnits),
  );
  const startIndex = layer.buffer.characterIndexForPosition(start);
  const endIndex = layer.buffer.characterIndexForPosition(end);
  let candidateQuery = null;
  try {
    const patterns = types
      .map((type) =>
        type !== "_" && type !== "MISSING" && /^[A-Za-z_][A-Za-z0-9_-]*$/.test(type)
          ? `  (${type})`
          : `  ${JSON.stringify(type)}`,
      )
      .join("\n");
    candidateQuery = layer.grammar._getOrCreateInternalQuerySync(
      `[\n${patterns}\n] @_INJECTION_CANDIDATE_`,
    );
  } catch {
    // Mixed known/unknown types still use a bounded cursor traversal.
  }

  const fitsChunk = end.row - start.row <= chunkRows && endIndex - startIndex <= chunkCodeUnits;
  const collectChunks = () =>
    collectInjectionCandidateNodesInChunks(
      layer,
      tree,
      types,
      start,
      end,
      startIndex,
      endIndex,
      chunkRows,
      chunkCodeUnits,
      injectionPointVersion,
      candidateQuery,
    );
  if (
    fitsChunk ||
    (layer.languageMode.shouldParseSynchronously() &&
      endIndex - startIndex <= SYNCHRONOUS_INJECTION_QUERY_UNITS)
  ) {
    const nodes = runInjectionQuery(
      layer,
      () =>
        layer._queryInjectionCandidateNodes(
          tree,
          types,
          start,
          end,
          candidateQuery,
          injectionPointVersion,
        ),
      tree,
      injectionPointVersion,
      fitsChunk ? null : collectChunks,
    );
    // Never infer absence from a local edit window, a private indentation
    // subset, or a suspended query whose result has yet to be verified.
    if (
      nodes?.length === 0 &&
      layer.depth > 0 &&
      layer.languageMode.highlightRangeWaiters &&
      start.isEqual(treeRange.start) &&
      end.isEqual(treeRange.end)
    )
      recordEmptyCallbackScan(tree, injectionPointVersion);
    return nodes;
  }

  return collectChunks();
}

function canOmitStaticInjections(layer) {
  if (layer.languageMode.indentationOnly) return false;
  const { injectionDescriptors, textPredicates } = layer.queries.injectionsQuery ?? {};
  if (
    !injectionDescriptors?.size ||
    !Array.isArray(textPredicates) ||
    textPredicates.length !== injectionDescriptors.size
  )
    return false;
  // Missing fixed targets cannot contribute topology. Preserve the query
  // budget for text predicates, even when their targets are unavailable.
  for (const [pattern, { languageName }] of injectionDescriptors) {
    if (
      !languageName ||
      textPredicates[pattern]?.length !== 0 ||
      layer.languageMode.grammarForLanguageString(languageName)
    )
      return false;
  }
  return true;
}

function collectStaticInjectionCandidates(layer, tree, range, injectionPointVersion, state = null) {
  const query = layer.queries.injectionsQuery;
  if (!query) return [];
  if (
    layer.languageMode.indentationOnly &&
    query.injectionDescriptors &&
    [...query.injectionDescriptors.values()].every(
      ({ languageName }) =>
        languageName &&
        !layer.languageMode.injectionCanAffectIndentation(
          layer.languageMode.grammarForLanguageString(languageName),
        ),
    )
  )
    return [];
  const mode = layer.languageMode;
  if (layer.depth === 0 && mode.indentationRanges && !state && query.injectionDescriptors) {
    const combined = [...query.injectionDescriptors.values()].some((point) => point.combined);
    const probe =
      mode.editedIndentationRows?.length &&
      layer.childLayerMarkers.size === 0 &&
      Object.keys(layer.grammar.injectionPointsByType).length === 0;
    if (!combined || probe)
      return collectIndentationInjectionCandidates(layer, tree, range, injectionPointVersion, {
        probe,
        combined,
      });
  }
  return collectStaticWindow(layer, tree, range, injectionPointVersion, state);
}

function collectStaticWindow(layer, tree, range, injectionPointVersion, state = null) {
  const query = layer.queries.injectionsQuery;
  const treeRange = rangeForNode(tree.rootNode);
  const start = Point.max(range.start, treeRange.start);
  const end = Point.min(range.end, treeRange.end);
  if (start.compare(end) >= 0) return [];
  const chunkRows = Math.max(1, layer.languageMode.injectionCandidateChunkRows);
  const chunkCodeUnits = Math.max(
    2,
    Math.min(8192, layer.languageMode.injectionCandidateChunkCodeUnits),
  );
  const startIndex = layer.buffer.characterIndexForPosition(start);
  const endIndex = layer.buffer.characterIndexForPosition(end);
  const fitsChunk = end.row - start.row <= chunkRows && endIndex - startIndex <= chunkCodeUnits;
  const collectChunks = () =>
    collectStaticInjectionCandidatesInChunks(
      layer,
      tree,
      query,
      start,
      end,
      startIndex,
      endIndex,
      chunkRows,
      chunkCodeUnits,
      injectionPointVersion,
      state ?? undefined,
    );
  if (
    fitsChunk ||
    (layer.languageMode.shouldParseSynchronously() &&
      endIndex - startIndex <= SYNCHRONOUS_INJECTION_QUERY_UNITS)
  ) {
    return runInjectionQuery(
      layer,
      () =>
        layer._queryStaticInjectionCandidates(tree, query, start, end, injectionPointVersion, state)
          ?.records ?? null,
      tree,
      injectionPointVersion,
      fitsChunk ? null : collectChunks,
    );
  }
  return collectChunks();
}

// Query each requested window once, keeping the complete enclosing owners.
// Only a combined parser may also need members outside these windows.
async function collectIndentationInjectionCandidates(
  layer,
  tree,
  range,
  injectionPointVersion,
  { probe, combined },
) {
  const state = { records: [], patterns: new Map() };
  let deadline = performance.now() + 4;
  for (const context of layer.languageMode.indentationRanges) {
    if (!range.intersectsWith(context, true)) continue;
    const window = new Range(
      Point.max(range.start, context.start),
      Point.min(range.end, context.end),
    );
    const result = await collectStaticWindow(layer, tree, window, injectionPointVersion, state);
    if (result === null || !layer._injectionCandidateScanIsCurrent(tree, injectionPointVersion))
      return null;
    if (performance.now() >= deadline) {
      await layer.languageMode._yieldForInjectionCandidateScan();
      if (!layer._injectionCandidateScanIsCurrent(tree, injectionPointVersion)) return null;
      deadline = performance.now() + 4;
    }
  }
  if (probe) {
    const grammars = new Set(
      state.records
        .map(({ languageName }) => layer.languageMode.grammarForLanguageString(languageName))
        .filter(Boolean),
    );
    if (layer.canSkipEditedIndentation(grammars)) return [];
    if (combined) return collectStaticWindow(layer, tree, range, injectionPointVersion);
  }
  return state.records;
}

async function collectStaticInjectionCandidatesInChunks(
  layer,
  tree,
  query,
  start,
  end,
  startIndex,
  endIndex,
  chunkRows,
  chunkCodeUnits,
  injectionPointVersion,
  state,
) {
  let records = [];
  const source = layer.languageMode.document.capture().text;
  // A combined injection can span the whole document even when the private
  // indentation request covers just a few rows. Share a short worker turn
  // across cheap queries, keeping each window's limits and revision check.
  const mode = layer.languageMode;
  const draft = layer.depth === 0 && mode.indentationOnly && mode.indentationRanges?.length > 0;
  let deadline = draft ? performance.now() + DRAFT_SCAN_SLICE_MS : 0;
  let windows = 0;
  let chunkStart = start;
  let chunkStartIndex = startIndex;
  let windowCodeUnits = chunkCodeUnits;
  const pendingWindowEnds = [];
  while (chunkStartIndex < endIndex) {
    const nextRow = Math.min(end.row, chunkStart.row + chunkRows);
    const rowEnd = nextRow === end.row ? end : new Point(nextRow, 0);
    const rowEndIndex = layer.buffer.characterIndexForPosition(rowEnd);
    const chunkEndIndex = boundedQueryRange(
      source,
      chunkStartIndex,
      Math.min(
        pendingWindowEnds.at(-1) ?? endIndex,
        rowEndIndex > chunkStartIndex ? Math.min(endIndex, rowEndIndex) : endIndex,
      ),
      windowCodeUnits,
    ).endIndex;
    const chunkEnd =
      chunkEndIndex === endIndex ? end : layer.buffer.positionForCharacterIndex(chunkEndIndex);
    let result;
    try {
      result = await runInjectionQuery(
        layer,
        () =>
          layer._queryStaticInjectionCandidates(
            tree,
            query,
            chunkStart,
            chunkEnd,
            injectionPointVersion,
            state,
          ),
        tree,
        injectionPointVersion,
      );
    } catch (error) {
      const smallerWindow = smallerInjectionQueryWindow(error, chunkStartIndex, chunkEndIndex);
      pendingWindowEnds.push(chunkEndIndex);
      windowCodeUnits = smallerWindow;
      await layer.languageMode._yieldForInjectionCandidateScan();
      if (!layer._injectionCandidateScanIsCurrent(tree, injectionPointVersion)) return null;
      continue;
    }
    if (result === null) return null;
    ({ records, state } = result);
    if (chunkEndIndex >= endIndex) break;
    if (!draft || ++windows >= DRAFT_SCAN_MAX_WINDOWS || performance.now() >= deadline) {
      await mode._yieldForInjectionCandidateScan();
      windows = 0;
      if (draft) deadline = performance.now() + DRAFT_SCAN_SLICE_MS;
    }
    if (!layer._injectionCandidateScanIsCurrent(tree, injectionPointVersion)) return null;
    chunkStart = chunkEnd;
    chunkStartIndex = chunkEndIndex;
    // Finish siblings of the refined window before restoring the ordinary
    // step. A cold prefix must not leave the entire healthy suffix tiny.
    while (pendingWindowEnds.length && chunkStartIndex >= pendingWindowEnds.at(-1))
      pendingWindowEnds.pop();
    windowCodeUnits = pendingWindowEnds.length
      ? Math.max(2, pendingWindowEnds.at(-1) - chunkStartIndex)
      : chunkCodeUnits;
  }
  return records;
}

function queryStaticInjectionCandidates(
  layer,
  tree,
  query,
  start,
  end,
  injectionPointVersion,
  state,
) {
  const budget = {
    ...layer.languageMode.queryBudget,
    method: "matches",
    isCancelled: () => !layer._injectionCandidateScanIsCurrent(tree, injectionPointVersion),
  };
  const result = withPredicateTextBudget(() => {
    const queried = runQuery(
      query,
      tree.rootNode,
      { startPosition: start, endPosition: end },
      { maxPredicateTextLength: INJECTION_PREDICATE_TEXT_UNITS, ...budget },
    );
    if (!queried.complete) throw new QueryBudgetExceeded(queried.reason);
    // The language capture is read here, after native query predicates. Keep
    // it inside the same text budget and publish topology only on completion.
    return collectInjectionMatches(queried.results, query.injectionDescriptors);
  }, budget);
  if (!result.complete) {
    if (result.reason === "cancelled") return null;
    throw new QueryBudgetExceeded(result.reason);
  }
  return mergeInjectionState(state, result.value.state);
}

function runInjectionQuery(layer, operation, tree, injectionPointVersion, onWindowTimeout) {
  let retries = 0;
  const run = () => {
    if (!layer._injectionCandidateScanIsCurrent(tree, injectionPointVersion)) return null;
    try {
      return operation();
    } catch (error) {
      if (error.code !== "ERR_SYNTAX_QUERY_BUDGET" || error.reason !== "timeout") throw error;
      if (retries++ === 2) {
        // A wide synchronous window can exceed the same deadline on every
        // attempt. Finish it with the ordinary cooperative chunk limits.
        if (onWindowTimeout) return onWindowTimeout();
        throw error;
      }
      // A small, cold or preempted query may exhaust one cooperative slice.
      // Retry the same exact window after yielding, never a partial result;
      // persistent timeouts and all structural limits still fail closed.
      return layer.languageMode._yieldForInjectionCandidateScan().then(run);
    }
  };
  return run();
}

function smallerInjectionQueryWindow(error, startIndex, endIndex) {
  if (
    error.code !== "ERR_SYNTAX_QUERY_BUDGET" ||
    error.reason !== "timeout" ||
    endIndex - startIndex <= 2
  )
    throw error;
  // Refine unfinished work instead of repeating the same expensive window.
  // Each child keeps the existing query limits, and boundedQueryRange keeps
  // CRLF and surrogate pairs intact. An indivisible window still fails closed.
  return Math.max(2, Math.floor((endIndex - startIndex) / 2));
}

function queryInjectionCandidateNodes(
  layer,
  tree,
  types,
  start,
  end,
  query,
  injectionPointVersion,
) {
  const budget = {
    ...layer.languageMode.queryBudget,
    isCancelled: () => !layer._injectionCandidateScanIsCurrent(tree, injectionPointVersion),
  };
  if (query) {
    const result = runQuery(
      query,
      tree.rootNode,
      { startPosition: start, endPosition: end },
      budget,
    );
    if (!result.complete) {
      if (result.reason === "cancelled") return null;
      throw new QueryBudgetExceeded(result.reason);
    }
    return result.results.map((capture) => capture.node);
  }
  // descendantsOfType collects all native results before returning. If a
  // query cannot represent a requested type, use an interruptible cursor.
  const now = budget.now ?? (() => performance.now());
  const deadline = now() + (budget.timeoutMs ?? 25);
  const first = layer.buffer.characterIndexForPosition(start);
  const last = layer.buffer.characterIndexForPosition(end);
  const wanted = new Set(types);
  const nodes = [];
  const cursor = tree.rootNode.walk();
  try {
    for (;;) {
      if (budget.isCancelled()) return null;
      if (now() >= deadline) throw new QueryBudgetExceeded("timeout");
      const node = cursor.currentNode;
      if (node.startIndex > last) break;
      if (node.endIndex >= first) {
        if (wanted.has(node.type)) {
          if (nodes.length >= (budget.maxResults ?? 16000))
            throw new QueryBudgetExceeded("result-limit");
          nodes.push(node);
        }
        if (cursor.gotoFirstChild()) continue;
      }
      while (!cursor.gotoNextSibling()) {
        if (!cursor.gotoParent()) return nodes;
      }
    }
    return nodes;
  } finally {
    cursor.delete();
  }
}

async function collectInjectionCandidateNodesInChunks(
  layer,
  tree,
  types,
  start,
  end,
  startIndex,
  endIndex,
  chunkRows,
  chunkCodeUnits,
  injectionPointVersion,
  candidateQuery,
) {
  const result = [];
  const seenNodeIds = new Set();
  const source = layer.languageMode.document.capture().text;
  let chunkStart = start;
  let chunkStartIndex = startIndex;
  let windowCodeUnits = chunkCodeUnits;
  const pendingWindowEnds = [];

  while (chunkStartIndex < endIndex) {
    const nextRow = Math.min(end.row, chunkStart.row + chunkRows);
    const rowChunkEnd = nextRow === end.row ? end : new Point(nextRow, 0);
    const rowChunkEndIndex = layer.buffer.characterIndexForPosition(rowChunkEnd);
    const chunkEndIndex = boundedQueryRange(
      source,
      chunkStartIndex,
      Math.min(
        pendingWindowEnds.at(-1) ?? endIndex,
        rowChunkEndIndex > chunkStartIndex ? Math.min(endIndex, rowChunkEndIndex) : endIndex,
      ),
      windowCodeUnits,
    ).endIndex;
    const chunkEnd =
      chunkEndIndex === endIndex ? end : layer.buffer.positionForCharacterIndex(chunkEndIndex);

    let chunkNodes;
    try {
      chunkNodes = await runInjectionQuery(
        layer,
        () =>
          layer._queryInjectionCandidateNodes(
            tree,
            types,
            chunkStart,
            chunkEnd,
            candidateQuery,
            injectionPointVersion,
          ),
        tree,
        injectionPointVersion,
      );
    } catch (error) {
      const smallerWindow = smallerInjectionQueryWindow(error, chunkStartIndex, chunkEndIndex);
      pendingWindowEnds.push(chunkEndIndex);
      windowCodeUnits = smallerWindow;
      await layer.languageMode._yieldForInjectionCandidateScan();
      if (!layer._injectionCandidateScanIsCurrent(tree, injectionPointVersion)) return null;
      continue;
    }
    if (chunkNodes === null) return null;
    for (const node of chunkNodes) {
      if (seenNodeIds.has(node.id)) continue;
      seenNodeIds.add(node.id);
      result.push(node);
    }

    if (chunkEndIndex >= endIndex) break;
    await layer.languageMode._yieldForInjectionCandidateScan();
    if (!layer._injectionCandidateScanIsCurrent(tree, injectionPointVersion)) {
      return null;
    }
    chunkStart = chunkEnd;
    chunkStartIndex = chunkEndIndex;
    while (pendingWindowEnds.length && chunkStartIndex >= pendingWindowEnds.at(-1))
      pendingWindowEnds.pop();
    windowCodeUnits = pendingWindowEnds.length
      ? Math.max(2, pendingWindowEnds.at(-1) - chunkStartIndex)
      : chunkCodeUnits;
  }

  return result;
}

module.exports = {
  collectInjectionCandidateNodes,
  collectStaticInjectionCandidates,
  queryStaticInjectionCandidates,
  queryInjectionCandidateNodes,
  canOmitStaticInjections,
  collectStaticInjectionCandidatesInChunks,
  collectInjectionCandidateNodesInChunks,
};
