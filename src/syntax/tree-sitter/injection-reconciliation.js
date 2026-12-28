"use strict";

const { finishInjectionPlanInChunks } = require("./injection-plan");
const { trackParserRange } = require("./parse-ranges");
const {
  commitCombinedInjections,
  discardPreparedCombinedMembers,
} = require("./combined-injections");
const { captureLifecycleError, throwLifecycleErrors } = require("../../base/lifecycle-errors");

function reconcileInjections(
  layer,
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
  const chunkSize = layer.languageMode.shouldParseSynchronously()
    ? Infinity
    : Math.max(1, layer.languageMode.injectionReconcileChunkSize);

  const commit = (completedPlan) => {
    if (!completedPlan || !layer._injectionCandidateScanIsCurrent(tree, injectionPointVersion)) {
      discardPreparedCombinedMembers(plan);
      return;
    }
    return layer._commitInjectionPlan(completedPlan);
  };
  try {
    if (layer._advanceInjectionPlan(plan, chunkSize, tree, injectionPointVersion)) {
      return commit(plan);
    }
  } catch (error) {
    discardPreparedCombinedMembers(plan);
    throw error;
  }
  return finishInjectionPlanInChunks(layer, plan, chunkSize, tree, injectionPointVersion)
    .then(commit)
    .catch((error) => {
      discardPreparedCombinedMembers(plan);
      throw error;
    });
}

function commitInjectionPlan(layer, plan) {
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
        marker = trackParserRange(
          layer.buffer,
          layer.languageMode.injectionsMarkerLayer,
          injectionRange,
        );
        createdMarkers.push(marker);
        marker.languageLayer = layer.createChildLayer(marker, grammar, injectionPoint);
        marker.parentLanguageLayer = layer;
        marker.languageString = languageName;
        layer.childLayerMarkers.add(marker);
      }

      markersToUpdate.set(marker, nodeRangeSet);
    }
    commitCombinedInjections(layer, plan, markersToUpdate, createdMarkers);
  } catch (error) {
    const failures = [error];
    for (const marker of createdMarkers) {
      layer.childLayerMarkers.delete(marker);
      captureLifecycleError(failures, () => {
        if (marker.languageLayer) marker.languageLayer.destroy();
        else marker.destroy();
      });
    }
    throwLifecycleErrors(failures, "Unable to create and release injection layers");
  }

  const staleRanges = [];
  for (const marker of plan.existingInjectionMarkers) {
    if (!plan.claimedMarkers.has(marker)) {
      staleRanges.push(marker.getRange());
      layer.childLayerMarkers.delete(marker);
      marker.languageLayer.destroy();
    }
  }

  for (const languageName of plan.recognizedLanguageNames) {
    layer.unrecognizedLanguageStrings.delete(languageName);
    layer.recognizedLanguageStrings.add(languageName);
  }
  for (const languageName of plan.unrecognizedLanguageNames) {
    layer.unrecognizedLanguageStrings.add(languageName);
    layer.recognizedLanguageStrings.delete(languageName);
  }

  for (const staleRange of staleRanges) {
    layer.languageMode.emitRangeUpdate(staleRange);
  }

  const promises = [];
  for (const [marker, ranges] of markersToUpdate) {
    const result = marker.languageLayer.update(ranges);
    if (result?.then) promises.push(result);
  }

  if (layer._injectionCandidateScanIsCurrent(plan.tree, plan.injectionPointVersion))
    layer.markInjectionTopology(true);
  return promises.length > 0 ? Promise.all(promises) : undefined;
}

module.exports = { reconcileInjections, commitInjectionPlan };
