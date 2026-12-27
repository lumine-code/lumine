const { isDeepStrictEqual } = require("node:util");

// A declined grammar policy requires discovery, not different indentation
// semantics. One settled draft forest can prove that the projected original
// owners still govern the same source. Compare language ownership only:
// the raw draft's temporarily unindented statement AST is not authoritative.
function matchInputOwnership(snapshot, discovered, target, map, check) {
  if (
    !snapshot.complete ||
    !discovered?.complete ||
    !discovered.source.equals(target) ||
    !isDeepStrictEqual(snapshot.policy, discovered.policy)
  )
    return null;
  // An endpoint can sit on either side of newly inserted whitespace.
  const variants = (offset) => {
    const left = map.mapOffset(offset),
      right = map.mapOffset(offset, true);
    return left === right ? [left] : [left, right];
  };
  const sameOffset = (old, current) =>
    map.mapOffset(old) === current || map.mapOffset(old, true) === current;
  const sameRanges = (previous, current) => {
    if (!previous || !current) return previous === current;
    return (
      previous.length === current.length &&
      previous.every(
        (range, index) =>
          sameOffset(range.startIndex, current[index].startIndex) &&
          sameOffset(range.endIndex, current[index].endIndex),
      )
    );
  };
  const sameEntry = (entry, candidate) =>
    entry.grammar === candidate.grammar &&
    entry.generation === candidate.generation &&
    entry.languageString === candidate.languageString &&
    entry.injectionPoint === candidate.injectionPoint &&
    isDeepStrictEqual(entry.injectionProperties, candidate.injectionProperties) &&
    sameRanges(entry.ranges, candidate.ranges);
  const children = new Map();
  for (const entry of discovered.layers) {
    check();
    let siblings = children.get(entry.parent);
    if (!siblings) children.set(entry.parent, (siblings = new Map()));
    const first = entry.owner?.startIndex,
      last = entry.owner?.endIndex;
    let endings = siblings.get(first);
    if (!endings) siblings.set(first, (endings = new Map()));
    let bucket = endings.get(last);
    if (!bucket) endings.set(last, (bucket = []));
    bucket.push(entry);
  }
  // A scoped discovery can contain one owner among thousands of original
  // siblings. Look up the start first and check the rest only for actual hits.
  const uniqueMatch = (entry, siblings) => {
    let match;
    for (const start of entry.owner ? variants(entry.owner.startIndex) : [undefined]) {
      const endings = siblings.get(start);
      if (!endings) continue;
      for (const end of entry.owner ? variants(entry.owner.endIndex) : [undefined]) {
        for (const candidate of endings.get(end) ?? []) {
          if (candidate === match || !sameEntry(entry, candidate)) continue;
          if (match) return null;
          match = candidate;
        }
      }
    }
    return match;
  };
  const matched = new Map();
  const claimed = new Map();
  const ambiguous = new Set();
  for (const entry of snapshot.layers) {
    check();
    const parent = entry.parent ? matched.get(entry.parent) : null;
    if (entry.parent && !parent) continue;
    const siblings = children.get(parent);
    if (!siblings) continue;
    const match = uniqueMatch(entry, siblings);
    if (!match || ambiguous.has(match)) continue;
    if (claimed.has(match)) {
      matched.delete(claimed.get(match));
      claimed.delete(match);
      ambiguous.add(match);
      continue;
    }
    matched.set(entry, match);
    claimed.set(match, entry);
  }
  // A later sibling can expose an ambiguous owner. Prune its descendants too
  // instead of retaining a match through a parent whose identity was revoked.
  const result = new Map();
  for (const entry of discovered.layers) {
    check();
    const previous = claimed.get(entry);
    if (previous && (!entry.parent || result.get(entry.parent) === previous.parent))
      result.set(entry, previous);
  }
  return result;
}

module.exports = matchInputOwnership;
