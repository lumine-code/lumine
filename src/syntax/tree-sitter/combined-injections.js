const { rangeForNode } = require("./node-helpers");
const { captureLifecycleError, throwLifecycleErrors } = require("../../base/lifecycle-errors");
const NodeRangeSet = require("./node-range-set");
const {
  rangeToTreeSitterRangeSpec,
  trackParserRange,
  parserMarkerRange,
} = require("./parse-ranges");

function prepareCombinedInjectionMember(
  parentLayer,
  { injectionPoint, injectionRange, nodeRangeSet },
) {
  // Resolve child subtraction per member; apply parent intersection and
  // newline/whitespace joins only after every member has been combined.
  const memberRanges = new NodeRangeSet(null, [], injectionPoint);
  memberRanges.nodeSpecs = nodeRangeSet.nodeSpecs;
  memberRanges.newlinesBetween = false;
  const ranges = memberRanges.getRanges(parentLayer.buffer);
  if (ranges.length === 0) return null;
  parentLayer.combinedInjectionMembersLayer ??= parentLayer.buffer.addMarkerLayer();
  const marker = trackParserRange(
    parentLayer.buffer,
    parentLayer.combinedInjectionMembersLayer,
    injectionRange,
  );
  const member = {
    marker,
    contentMarkers: [],
    initialRange: injectionRange,
    initialNodeSpecs: ranges,
  };
  try {
    for (const range of ranges) {
      const contentRange = rangeForNode(range);
      // Both roles use this layer's default marker options. A single exact
      // content range therefore follows every splice exactly like its owner.
      member.contentMarkers.push(
        ranges.length === 1 && contentRange.isEqual(injectionRange)
          ? marker
          : trackParserRange(
              parentLayer.buffer,
              parentLayer.combinedInjectionMembersLayer,
              contentRange,
            ),
      );
    }
    return member;
  } catch (error) {
    // The plan cannot release a member that has not been returned yet.
    destroyCombinedInjectionMember(member, [error]);
  }
}

function discardPreparedCombinedMembers(plan) {
  for (const candidate of plan.combinedCandidates) {
    const member = candidate.preparedMember;
    if (!member || member.group) continue;
    destroyCombinedInjectionMember(member);
  }
}

function destroyCombinedInjectionMember(member, failures = []) {
  captureLifecycleError(failures, () => member.marker.destroy());
  for (const marker of member.contentMarkers) {
    if (marker !== member.marker) captureLifecycleError(failures, () => marker.destroy());
  }
  throwLifecycleErrors(failures, "Unable to release combined injection markers");
}

function commitCombinedInjections(parentLayer, plan, markersToUpdate, createdMarkers) {
  if (
    plan.combinedCandidates.length === 0 &&
    plan.existingCombinedMembers.length === 0 &&
    plan.affectedCombinedGroups.length === 0
  )
    return;
  const changedGroups = new Set(plan.affectedCombinedGroups);
  const changedTopology = new Set();
  const retainedMembers = new Set();
  const membersByPoint = new Map();
  const memberKey = (languageName, range) => `${languageName}:${range.toString()}`;
  for (const member of plan.existingCombinedMembers) {
    const { injectionPoint, languageName } = member.group;
    let byRange = membersByPoint.get(injectionPoint);
    if (!byRange) {
      byRange = new Map();
      membersByPoint.set(injectionPoint, byRange);
    }
    const key = memberKey(languageName, parserMarkerRange(member.marker));
    let matching = byRange.get(key);
    if (!matching) {
      matching = [];
      byRange.set(key, matching);
    }
    matching.push(member);
  }
  for (const candidate of plan.combinedCandidates) {
    const prepared = candidate.preparedMember;
    if (!prepared) continue;
    const matching = membersByPoint
      .get(candidate.injectionPoint)
      ?.get(memberKey(candidate.languageName, candidate.injectionRange));
    const existing = matching?.find(
      (member) =>
        !retainedMembers.has(member) &&
        member.group.injectionPoint === candidate.injectionPoint &&
        member.group.grammar === candidate.grammar &&
        member.group.languageName === candidate.languageName &&
        parserMarkerRange(member.marker).isEqual(candidate.injectionRange) &&
        member.contentMarkers.length === prepared.contentMarkers.length &&
        member.contentMarkers.every((marker, index) =>
          parserMarkerRange(marker).isEqual(parserMarkerRange(prepared.contentMarkers[index])),
        ),
    );
    if (!existing) continue;
    retainedMembers.add(existing);
    destroyCombinedInjectionMember(prepared);
    candidate.preparedMember = null;
    changedGroups.add(existing.group);
    updateCombinedMemberLimit(existing.group.pool, changedGroups, changedTopology);
  }
  for (const member of plan.existingCombinedMembers) {
    if (retainedMembers.has(member)) continue;
    member.group.members.delete(member);
    destroyCombinedInjectionMember(member);
    if (
      member.group.members.size === 0 &&
      (!member.group.marker || member.group.marker.languageLayer.destroyed)
    ) {
      member.group.pool.pruneEmptyGroups = true;
    }
    changedGroups.add(member.group);
    changedTopology.add(member.group);
  }
  for (const candidate of plan.combinedCandidates) {
    const { injectionPoint, grammar, languageName, preparedMember: member } = candidate;
    if (!member) continue;
    let byLanguage = parentLayer.combinedInjectionGroups.get(injectionPoint);
    if (!byLanguage) {
      byLanguage = new Map();
      parentLayer.combinedInjectionGroups.set(injectionPoint, byLanguage);
    }
    let pool = byLanguage.get(languageName);
    if (pool && pool.grammar !== grammar) {
      // A newly available grammar can replace the previous exact alias
      // target. Retire every old group, including any outside this scan.
      for (const group of pool.groups) {
        for (const oldMember of group.members) {
          destroyCombinedInjectionMember(oldMember);
        }
        group.members.clear();
        changedGroups.add(group);
      }
      pool.groups = [];
      pool = null;
    }
    if (!pool) {
      pool = { injectionPoint, grammar, languageName, groups: [], maxMembers: Infinity };
      byLanguage.set(languageName, pool);
    }
    updateCombinedMemberLimit(pool, changedGroups, changedTopology);
    const group = combinedGroupForRange(pool, candidate.injectionRange);
    member.group = group;
    member.marker.combinedInjectionMember = member;
    group.members.add(member);
    const extent = combinedGroupExtent(group);
    group.pendingExtent = extent
      ? extent.union(candidate.injectionRange)
      : candidate.injectionRange;
    changedGroups.add(group);
    changedTopology.add(group);
    if (group.members.size > pool.maxMembers)
      splitCombinedGroup(group, changedGroups, changedTopology);
  }
  compactCombinedGroups(changedGroups, changedTopology);
  for (const group of changedGroups) {
    if (group.marker?.languageLayer.destroyed) group.marker = null;
    if (group.members.size === 0) {
      if (group.marker) {
        parentLayer.languageMode.emitRangeUpdate(group.marker.getRange());
        group.marker.languageLayer.destroy();
      }
      const byLanguage = parentLayer.combinedInjectionGroups.get(group.injectionPoint);
      if (byLanguage?.get(group.languageName) === group.pool && group.pool.groups.length === 0)
        byLanguage.delete(group.languageName);
      if (byLanguage?.size === 0) parentLayer.combinedInjectionGroups.delete(group.injectionPoint);
      continue;
    }
    const layer = group.marker?.languageLayer;
    const optionsUnchanged =
      group.rangeSet?.newlinesBetween === group.injectionPoint.newlinesBetween &&
      group.rangeSet?.includeAdjacentWhitespace === group.injectionPoint.includeAdjacentWhitespace;
    if (
      !changedTopology.has(group) &&
      layer?.includedRangesAreCurrent &&
      optionsUnchanged &&
      group.rangeSet.previous === plan.nodeRangeSet &&
      group.rangeSet.previousVersion === plan.nodeRangeSet?.version
    ) {
      // Content changed while every range stayed put. Reuse both the
      // serialized parser ranges and the current-range marker list.
      if (
        layer.tree &&
        !layer.treeIsDirty &&
        layer.tree.revision === parentLayer.buffer.getTextRevision() &&
        !layer.currentParsePromise &&
        !layer.injectionPopulationNeedsRetry &&
        !layer.rootRangePolicyNeedsUpdate &&
        layer.includedRangesAreCurrent
      ) {
        // Discovery can widen across an adjacent owner even when the edit
        // touched only a hole. Its content and topology are still unchanged.
        if (!layer.hasInjectionDescendants()) continue;
        markersToUpdate.set(group.marker, {
          rootRangeSet: group.rangeSet.rootRangeSet,
          rangesUnchanged: true,
          getRanges: () => layer.lastIncludedRanges,
          injectionOnly: true,
          injectionOnlyParentSnapshot: {
            layer: parentLayer,
            tree: plan.tree,
            injectionPointVersion: plan.injectionPointVersion,
          },
        });
        continue;
      }
      markersToUpdate.set(group.marker, {
        rootRangeSet: group.rangeSet.rootRangeSet,
        rangesUnchanged: true,
        getRanges: () => layer.lastIncludedRanges,
      });
      continue;
    }
    const nodes = [];
    let extent = null;
    for (const member of group.members) {
      const range = member.initialRange ?? parserMarkerRange(member.marker);
      extent = extent ? extent.union(range) : range;
      if (member.initialNodeSpecs) {
        nodes.push(...member.initialNodeSpecs);
        member.initialNodeSpecs = null;
        member.initialRange = null;
      } else {
        for (const marker of member.contentMarkers) {
          nodes.push(rangeToTreeSitterRangeSpec(parserMarkerRange(marker), parentLayer.buffer));
        }
      }
    }
    const ranges = new NodeRangeSet(plan.nodeRangeSet, nodes, {
      ...group.injectionPoint,
      includeChildren: true,
    });
    group.rangeSet = ranges;
    if (!group.marker) {
      const marker = trackParserRange(
        parentLayer.buffer,
        parentLayer.languageMode.injectionsMarkerLayer,
        extent,
      );
      createdMarkers.push(marker);
      marker.combinedInjectionGroup = group;
      marker.parentLanguageLayer = parentLayer;
      marker.languageString = group.languageName;
      marker.languageLayer = parentLayer.createChildLayer(
        marker,
        group.grammar,
        group.injectionPoint,
      );
      parentLayer.childLayerMarkers.add(marker);
      group.marker = marker;
    } else {
      trackParserRange(
        parentLayer.buffer,
        parentLayer.languageMode.injectionsMarkerLayer,
        extent,
        group.marker,
      );
    }
    group.pendingExtent = null;
    markersToUpdate.set(group.marker, ranges);
  }
}

function createCombinedGroup(pool, index) {
  const { injectionPoint, grammar, languageName } = pool;
  const group = { injectionPoint, grammar, languageName, pool, members: new Set(), marker: null };
  pool.groups.splice(index, 0, group);
  return group;
}

function combinedGroupExtent(group) {
  return (
    group.pendingExtent ??
    (group.marker && !group.marker.languageLayer.destroyed
      ? parserMarkerRange(group.marker)
      : combinedMembersExtent(group.members))
  );
}

function combinedGroupForRange(pool, range) {
  if (pool.pruneEmptyGroups) {
    // A cancelled child can leave owner markers until the next parent
    // reconciliation. Empty dead groups have no usable extent or parser.
    pool.groups = pool.groups.filter(
      (group) => group.members.size > 0 || (group.marker && !group.marker.languageLayer.destroyed),
    );
    pool.pruneEmptyGroups = false;
  }
  const { groups, maxMembers } = pool;
  if (groups.length === 0) return createCombinedGroup(pool, 0);
  if (maxMembers === Infinity) return groups[0];
  // Initial discovery is in source order. Keep that common append path
  // constant-time, without looking through every existing group per owner.
  const finalGroup = groups.at(-1);
  if (!range.start.isLessThan(combinedGroupExtent(finalGroup).end)) {
    return finalGroup.members.size < maxMembers
      ? finalGroup
      : createCombinedGroup(pool, groups.length);
  }
  let low = 0;
  let high = groups.length;
  while (low < high) {
    const middle = Math.floor((low + high) / 2);
    if (combinedGroupExtent(groups[middle]).start.isGreaterThan(range.start)) high = middle;
    else low = middle + 1;
  }
  const index = Math.max(0, low - 1);
  const group = groups[index];
  if (group.members.size < maxMembers) return group;
  const extent = combinedGroupExtent(group);
  if (!range.end.isGreaterThan(extent.start)) return createCombinedGroup(pool, index);
  if (!range.start.isLessThan(extent.end)) return createCombinedGroup(pool, index + 1);
  return group;
}

function combinedMembersExtent(members) {
  let extent = null;
  for (const member of members) {
    const range = member.initialRange ?? parserMarkerRange(member.marker);
    extent = extent ? extent.union(range) : range;
  }
  return extent;
}

function splitCombinedGroup(group, changedGroups, changedTopology) {
  const { pool } = group;
  const members = [...group.members].sort((a, b) =>
    (a.initialRange ?? parserMarkerRange(a.marker)).compare(
      b.initialRange ?? parserMarkerRange(b.marker),
    ),
  );
  const split = Math.ceil(members.length / 2);
  const next = createCombinedGroup(pool, pool.groups.indexOf(group) + 1);
  group.members = new Set(members.slice(0, split));
  next.members = new Set(members.slice(split));
  for (const member of next.members) member.group = next;
  for (const item of [group, next]) {
    item.pendingExtent = combinedMembersExtent(item.members);
    changedGroups.add(item);
    changedTopology.add(item);
  }
}

function updateCombinedMemberLimit(pool, changedGroups, changedTopology) {
  const value = pool.injectionPoint.combinedMaxMembers;
  // Registration validates the option. Ignore a later invalid direct
  // mutation rather than allowing an impossible zero-member split loop.
  const limit = Number.isSafeInteger(value) && value > 0 ? value : Infinity;
  if (pool.maxMembers === limit) return;
  pool.maxMembers = limit;
  for (let index = 0; index < pool.groups.length; index++) {
    const group = pool.groups[index];
    changedGroups.add(group);
    changedTopology.add(group);
    while (group.members.size > limit) splitCombinedGroup(group, changedGroups, changedTopology);
  }
}

function compactCombinedGroups(changedGroups, changedTopology) {
  const pools = new Set([...changedTopology].map((group) => group.pool));
  const eligible = new Set(changedTopology);
  for (const pool of pools) {
    const compacted = [];
    let removedNeighbor = false;
    // Build the ordered array once. Repeated indexOf/splice would make
    // initial cap=1 and whole-document deletion quadratic in group count.
    for (const group of pool.groups) {
      const previous = compacted.at(-1);
      if (group.members.size === 0) {
        removedNeighbor = true;
        if (previous) eligible.add(previous);
        continue;
      }
      if (removedNeighbor) eligible.add(group);
      removedNeighbor = false;
      if (
        previous &&
        (eligible.has(previous) || eligible.has(group)) &&
        previous.members.size + group.members.size <= pool.maxMembers
      ) {
        const extent = combinedGroupExtent(previous).union(combinedGroupExtent(group));
        for (const member of group.members) {
          member.group = previous;
          previous.members.add(member);
        }
        group.members.clear();
        previous.pendingExtent = extent;
        eligible.add(previous);
        for (const item of [previous, group]) {
          changedGroups.add(item);
          changedTopology.add(item);
        }
      } else compacted.push(group);
    }
    pool.groups = compacted;
  }
}

module.exports = {
  prepareCombinedInjectionMember,
  commitCombinedInjections,
  discardPreparedCombinedMembers,
};
