// The first range in buffer order owns each union. Compare against the running
// union so chains merge transitively, but touching nonempty ranges stay separate.
// Entries are temporary plans, never live selections or marker ranges.
module.exports = function mergeRanges(ordered, displayLayer) {
  let previous;
  for (const entry of ordered) {
    if (previous) {
      const a = previous.range,
        b = entry.range;
      let intersects;
      if (displayLayer) {
        const other = displayLayer.translateBufferRange(b);
        intersects = displayLayer
          .translateBufferRange(a)
          .intersectsRowRange(other.start.row, other.end.row);
      } else {
        intersects = a.intersectsWith(b, !a.isEmpty() && !b.isEmpty());
      }
      if (intersects) {
        previous.range = a.union(b);
        previous.merged = true;
        // Column selection plans also contain ranges without live selections.
        entry.removed = true;
        entry.mergedInto = previous.selection;
        continue;
      }
    }
    previous = entry;
  }
};
