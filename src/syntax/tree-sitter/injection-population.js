"use strict";

const Range = require("../../text/range");
const { rangeToTreeSitterRangeSpec } = require("./parse-ranges");
const { boundedQueryRange } = require("./query/query-budget");
const {
  collectIndentationInjectionCandidates,
  canOmitStaticInjections,
} = require("./injection-candidates");

// Keep the synchronous fast path. Requests arriving during a chunked scan
// share its drain and run against the union of their most recent ranges.
function populateInjections(layer, range, nodeRangeSet) {
  if (!layer.tree || layer.destroyed || layer.languageMode.grammarRegistry?.windowUnloading) {
    return;
  }
  if (!layer.hasInjectionDescendants()) {
    layer.markInjectionTopology();
    return;
  }
  layer.injectionTopologyTree = null;

  if (!nodeRangeSet && layer.depth === 0 && layer.rootRangesRestricted) {
    nodeRangeSet = layer.rootRangeSet;
  } else if (!nodeRangeSet && layer.depth > 0) {
    // Grammar and registration changes do not carry the parent update's
    // range set. Preserve this layer's current included ranges when its
    // descendants are rebuilt outside a buffer transaction.
    nodeRangeSet = {
      rootRangeSet: layer.languageMode.rootLanguageLayer.rootRangesRestricted
        ? layer.languageMode.rootLanguageLayer.rootRangeSet
        : undefined,
      getRanges: (buffer) =>
        (layer.getCurrentRanges() ?? []).map((current) =>
          rangeToTreeSitterRangeSpec(current, buffer),
        ),
    };
  }
  if (layer.languageMode.shouldParseSynchronously() && !layer.injectionPopulationDrainPromise) {
    const result = layer._performPopulateInjections(range, nodeRangeSet);
    if (!result?.then) return result;
    const finish = () => {
      if (!layer.destroyed && layer.pendingInjectionPopulationRequests.length > 0)
        return drainInjectionPopulationRequests(layer).then(finish);
    };
    const pending = result.then(finish).finally(() => {
      if (layer.injectionPopulationDrainPromise === pending)
        layer.injectionPopulationDrainPromise = null;
      if (!layer.destroyed) layer.languageMode.publishCurrentLayers();
    });
    layer.injectionPopulationDrainPromise = pending;
    return pending;
  }
  layer.pendingInjectionPopulationRequests.push({ range, nodeRangeSet });
  if (layer.injectionPopulationDrainPromise) {
    return layer.injectionPopulationDrainPromise;
  }

  const {
    promise: drainPromise,
    resolve: resolveDrain,
    reject: rejectDrain,
  } = Promise.withResolvers();
  layer.injectionPopulationDrainPromise = drainPromise;

  const finishDrain = () => {
    if (!layer.destroyed && layer.pendingInjectionPopulationRequests.length > 0) {
      drainInjectionPopulationRequests(layer).then(finishDrain, failDrain);
      return;
    }
    if (layer.injectionPopulationDrainPromise === drainPromise) {
      layer.injectionPopulationDrainPromise = null;
    }
    resolveDrain();
    if (!layer.destroyed) layer.languageMode.publishCurrentLayers();
  };
  const failDrain = (error) => {
    layer.pendingInjectionPopulationRequests.length = 0;
    if (layer.injectionPopulationDrainPromise === drainPromise) {
      layer.injectionPopulationDrainPromise = null;
    }
    rejectDrain(error);
  };

  drainInjectionPopulationRequests(layer).then(finishDrain, failDrain);
  return drainPromise;
}

async function drainInjectionPopulationRequests(layer) {
  while (!layer.destroyed && layer.pendingInjectionPopulationRequests.length > 0) {
    const { range, nodeRangeSet } = takePendingInjectionPopulationRequest(layer);
    await layer._performPopulateInjections(range, nodeRangeSet);
  }
  if (layer.destroyed) {
    layer.pendingInjectionPopulationRequests.length = 0;
  }
}

function takePendingInjectionPopulationRequest(layer) {
  const requests = layer.pendingInjectionPopulationRequests.splice(0);
  let range = requests[0].range;
  let nodeRangeSet = requests[0].nodeRangeSet;
  for (let index = 1; index < requests.length; index++) {
    const request = requests[index];
    range = range.union(request.range);
    if (request.nodeRangeSet) nodeRangeSet = request.nodeRangeSet;
  }
  return { range, nodeRangeSet };
}

function performPopulateInjections(layer, range, nodeRangeSet, skipEditedProbe = false) {
  if (!layer.tree || layer.destroyed || layer.languageMode.grammarRegistry?.windowUnloading) {
    return;
  }

  // Resolve the prospective root's local ownership before parsing embedded
  // languages. A no-op proof needs only the edited rows; a real correction
  // falls back to full discovery, including distant combined members.
  if (
    !skipEditedProbe &&
    layer.depth === 0 &&
    layer.languageMode.editedIndentationRows?.length &&
    layer.childLayerMarkers.size === 0 &&
    layer.queries.injectionsQuery?.injectionDescriptors &&
    Object.keys(layer.grammar.injectionPointsByType).length === 0
  ) {
    const tree = layer.tree,
      version = layer.injectionPointVersion;
    return collectIndentationInjectionCandidates(layer, tree, range, version).then((records) => {
      if (!records || !layer._injectionCandidateScanIsCurrent(tree, version)) return;
      const grammars = new Set(
        records
          .map(({ languageName }) => layer.languageMode.grammarForLanguageString(languageName))
          .filter(Boolean),
      );
      if (layer.canSkipEditedIndentation(grammars)) return;
      return layer._performPopulateInjections(range, nodeRangeSet, true);
    });
  }

  const affected = affectedInjections(layer, range);
  if (!affected) return;
  range = affected.range;
  const tree = layer.tree;
  const injectionPointVersion = layer.injectionPointVersion;
  const injectionPointsByType = neededInjectionPoints(layer);
  // Query for all the nodes within the original range that could possibly
  // prompt the creation of injection points. A large range is collected in
  // bounded row windows so the query cannot monopolize one task.
  const nodes = layer._collectInjectionCandidateNodes(
    tree,
    Object.keys(injectionPointsByType),
    range,
    injectionPointVersion,
  );
  let staticCandidates;
  try {
    staticCandidates =
      nodes?.length === 0 && canOmitStaticInjections(layer)
        ? []
        : layer._collectStaticInjectionCandidates(tree, range, injectionPointVersion);
  } catch (error) {
    // A dynamic window may already be yielding for its bounded retry. Its
    // rejection still needs an owner if static discovery fails synchronously
    // before both operations can be joined by Promise.all below.
    if (nodes?.then) Promise.resolve(nodes).catch(() => {});
    throw error;
  }
  const reconcile = (dynamic, fixed) => {
    if (
      dynamic === null ||
      fixed === null ||
      !layer._injectionCandidateScanIsCurrent(tree, injectionPointVersion)
    )
      return;
    return layer._reconcileInjections(
      dynamic,
      nodeRangeSet,
      affected.existingInjectionMarkers,
      affected.rangesByInjectionMarker,
      injectionPointsByType,
      tree,
      injectionPointVersion,
      affected.existingCombinedMembers,
      affected.affectedCombinedGroups,
      fixed,
    );
  };
  if (nodes?.then || staticCandidates?.then)
    return Promise.all([nodes, staticCandidates]).then(([dynamic, fixed]) =>
      reconcile(dynamic, fixed),
    );
  return reconcile(nodes, staticCandidates);
}

function neededInjectionPoints(layer) {
  const injectionPointsByType = {};
  for (const [type, injectionPoints] of Object.entries(layer.grammar.injectionPointsByType)) {
    const needed = layer.languageMode.indentationOnly
      ? injectionPoints.filter(
          (point) =>
            typeof point.language !== "string" ||
            layer.languageMode.injectionCanAffectIndentation(
              layer.languageMode.grammarForLanguageString(point.language),
            ),
        )
      : injectionPoints.slice();
    if (needed.length) injectionPointsByType[type] = needed;
  }

  return injectionPointsByType;
}

function combinedMembers(layer, range) {
  return (
    layer.combinedInjectionMembersLayer
      ?.findMarkers({ intersectsRange: range })
      .filter((marker) => marker.combinedInjectionMember)
      .map((marker) => marker.combinedInjectionMember) ?? []
  );
}

function affectedInjections(layer, range) {
  // Deletion can change a tag's language without changing the native node
  // types. There may be no old owner to widen the now empty edit range.
  // Inspect the join on both sides, keeping CRLF and surrogate pairs intact.
  if (range.isEmpty()) {
    const source = layer.buffer.getTextSnapshot();
    const join = layer.buffer.characterIndexForPosition(range.start);
    const { startIndex, endIndex } = boundedQueryRange(source, join - 1, join + 1);
    range = new Range(source.positionAt(startIndex), source.positionAt(endIndex));
  }
  // We won't touch _all_ injections, but we will touch any injection that
  // could possibly have been affected by this layer's update.
  const childMarkerRanges = Array.from(layer.childLayerMarkers)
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

  // Widen to the owners of combined members, then include any siblings
  // caught by that wider range.
  for (const member of combinedMembers(layer, range)) range = range.union(member.marker.getRange());
  const existingCombinedMembers = combinedMembers(layer, range);
  const affectedCombinedGroups = [];
  for (const byLanguage of layer.combinedInjectionGroups.values()) {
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

  // Avoid a zero-width query at the origin when no existing child needs a refresh.
  if (
    range.isEmpty() &&
    existingInjectionMarkerEntries.length === 0 &&
    existingCombinedMembers.length === 0 &&
    affectedCombinedGroups.length === 0
  ) {
    layer.markInjectionTopology();
    return;
  }

  // Revisit contained markers once without expanding the range again.
  existingInjectionMarkerEntries = childMarkerRanges.filter((entry) =>
    range.containsRange(entry.range),
  );
  existingInjectionMarkerEntries.sort((a, b) => a.range.compare(b.range));
  const existingInjectionMarkers = existingInjectionMarkerEntries.map((entry) => entry.marker);
  const rangesByInjectionMarker = new Map(
    existingInjectionMarkerEntries.map((entry) => [entry.marker, entry.range]),
  );

  return {
    range,
    existingInjectionMarkers,
    rangesByInjectionMarker,
    existingCombinedMembers,
    affectedCombinedGroups,
  };
}

module.exports = { populateInjections, performPopulateInjections };
