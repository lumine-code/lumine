const NodeRangeSet = require("./node-range-set");

function advanceInjectionPlan(layer, plan, chunkSize, tree, injectionPointVersion) {
  let operations = 0;
  const isCurrent = () => layer._injectionCandidateScanIsCurrent(tree, injectionPointVersion);

  if (plan.phase === "static-candidates") {
    while (plan.staticCandidateIndex < plan.staticCandidates.length) {
      if (!isCurrent()) {
        plan.stale = true;
        return true;
      }
      const { node, injectionPoint, languageName, contentNodes } =
        plan.staticCandidates[plan.staticCandidateIndex++];
      const grammar = grammarForInjectionLanguage(layer, plan, languageName);
      if (grammar && grammar._matchesInjectionContent(node)) {
        appendInjectionCandidate(
          layer,
          plan,
          node,
          injectionPoint,
          languageName,
          contentNodes,
          grammar,
          isCurrent,
        );
        if (plan.stale) return true;
      }
      if (++operations >= chunkSize) return false;
    }
    plan.phase = "candidates";
  }

  if (plan.phase === "candidates") {
    while (plan.nodeIndex < plan.nodes.length) {
      const node = plan.nodes[plan.nodeIndex];
      const injectionPoints = plan.injectionPointsByType[node.type] ?? [];

      while (plan.injectionPointIndex < injectionPoints.length) {
        if (!isCurrent()) {
          plan.stale = true;
          return true;
        }

        const injectionPoint = injectionPoints[plan.injectionPointIndex++];
        operations++;

        const languageName =
          typeof injectionPoint.language === "string"
            ? injectionPoint.language
            : injectionPoint.language(node);
        if (!isCurrent()) {
          plan.stale = true;
          return true;
        }

        if (languageName) {
          const grammar = grammarForInjectionLanguage(layer, plan, languageName);

          if (grammar) {
            const contentNodes = injectionPoint.content(node, layer.buffer);
            if (!isCurrent()) {
              plan.stale = true;
              return true;
            }
            if (contentNodes) {
              const injectionNodes = Array.isArray(contentNodes) ? contentNodes : [contentNodes];
              if (injectionNodes.length > 0) {
                appendInjectionCandidate(
                  layer,
                  plan,
                  node,
                  injectionPoint,
                  languageName,
                  injectionNodes,
                  grammar,
                  isCurrent,
                );
                if (plan.stale) return true;
              }
            }
          }
        }

        if (operations >= chunkSize) return false;
      }

      plan.nodeIndex++;
      plan.injectionPointIndex = 0;
    }

    // Static and dynamic discovery each preserve order independently. Pair
    // their union in owner order so existing markers remain reusable.
    if (plan.staticCandidates.length > 0) {
      plan.candidates.sort((a, b) => a.injectionRange.compare(b.injectionRange));
    }
    plan.phase = "pairing";
  }

  while (plan.candidateIndex < plan.candidates.length) {
    if (!isCurrent()) {
      plan.stale = true;
      return true;
    }

    const candidate = plan.candidates[plan.candidateIndex++];
    const { grammar, injectionPoint, injectionRange } = candidate;
    let marker;

    for (
      let index = plan.existingInjectionMarkerIndex;
      index < plan.existingInjectionMarkers.length;
      index++
    ) {
      const existingMarker = plan.existingInjectionMarkers[index];
      const comparison = plan.rangesByInjectionMarker.get(existingMarker).compare(injectionRange);
      if (comparison > 0) {
        break;
      } else if (comparison === 0) {
        if (
          !plan.claimedMarkers.has(existingMarker) &&
          existingMarker.languageLayer.grammar === grammar &&
          existingMarker.languageLayer.injectionPoint === injectionPoint
        ) {
          marker = existingMarker;
          plan.claimedMarkers.add(existingMarker);
          break;
        }
      } else {
        plan.existingInjectionMarkerIndex = index + 1;
      }
    }

    plan.assignments.push({ candidate, marker });
    operations++;
    if (operations >= chunkSize) return false;
  }

  return true;
}

function grammarForInjectionLanguage(layer, plan, languageName) {
  if (!plan.grammarsByLanguageName.has(languageName)) {
    plan.grammarsByLanguageName.set(
      languageName,
      layer.languageMode.grammarForLanguageString(languageName),
    );
  }
  const grammar = plan.grammarsByLanguageName.get(languageName);
  if (!layer.languageMode.injectionCanAffectIndentation(grammar)) return null;
  if (grammar) plan.recognizedLanguageNames.add(languageName);
  else plan.unrecognizedLanguageNames.add(languageName);
  return grammar;
}

function appendInjectionCandidate(
  layer,
  plan,
  node,
  injectionPoint,
  languageName,
  injectionNodes,
  grammar,
  isCurrent,
) {
  layer.languageMode.emitInjectionGrammarUsed(grammar);
  if (!isCurrent()) {
    plan.stale = true;
    return;
  }
  const candidate = {
    grammar,
    injectionPoint,
    languageName,
    injectionRange: node.range,
    nodeRangeSet: new NodeRangeSet(plan.nodeRangeSet, injectionNodes, injectionPoint),
  };
  // Static queries have already checked that all captures lie inside the
  // owner. JavaScript registrations can also construct synthetic ranges.
  if (
    typeof injectionPoint.content === "function" &&
    layer.languageMode.highlightRangeWaiters &&
    !layer.languageMode.hasExternalInjectionContent
  ) {
    const outsideOwner = ({ startPosition, endPosition }) =>
      !candidate.injectionRange.containsPoint(startPosition) ||
      !candidate.injectionRange.containsPoint(endPosition);
    if (
      candidate.nodeRangeSet.nodeSpecs.some(
        (node) => outsideOwner(node) || node.children?.some(outsideOwner),
      )
    )
      layer.languageMode.hasExternalInjectionContent = true;
  }
  const combined =
    typeof injectionPoint.combined === "function"
      ? injectionPoint.combined(node)
      : injectionPoint.combined;
  if (!isCurrent()) {
    plan.stale = true;
    return;
  }
  if (combined) {
    plan.combinedCandidates.push(candidate);
    candidate.preparedMember = layer._prepareCombinedInjectionMember(candidate);
  } else plan.candidates.push(candidate);
}

async function finishInjectionPlanInChunks(layer, plan, chunkSize, tree, injectionPointVersion) {
  while (true) {
    await layer.languageMode._yieldForInjectionReconcile();
    if (!layer._injectionCandidateScanIsCurrent(tree, injectionPointVersion)) {
      return null;
    }
    if (layer._advanceInjectionPlan(plan, chunkSize, tree, injectionPointVersion)) {
      return plan;
    }
  }
}

module.exports = { advanceInjectionPlan, finishInjectionPlanInChunks };
