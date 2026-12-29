"use strict";

const Point = require("../../../text/point");
const Range = require("../../../text/range");
const RangeList = require("../range-list");
const { primaryRequest, requestIntersects, pruneEvictedFolds } = require("./paint-requests");

// Fold replies can outlive a view request. Only touch rows that still belong
// to this presentation and already have matching cached paint.
function publishFolds(mode, event) {
  if (
    event.revision !== mode.buffer.getTextRevision() ||
    event.generation !== mode.session.generation ||
    event.presentation !== mode.presentationVersion
  )
    return;
  const changedRows = new Set();
  const visible = event.deferred ? [...mode.requests].filter(primaryRequest) : null;
  for (const [row, fold] of event.folds) {
    const previous = mode.folds.get(row);
    if (previous != null && fold) {
      if (previous !== event.presentation) mode.folds.set(row, event.presentation);
      continue;
    }
    if (previous == null && !fold) continue;
    const start = new Point(row, 0),
      end = mode.buffer.clipPosition([row + 1, 0]);
    if (fold && !mode.cache.covers(start, end)) continue;
    if (fold) mode.folds.set(row, event.presentation);
    else mode.folds.delete(row);
    if (!visible || visible.some((request) => requestIntersects(request, { start, end })))
      changedRows.add(row);
  }
  if (changedRows.size) mode.emitter.emit("did-change-foldability", changedRows);
}

function changedScreenRanges(mode, tile, tiles, range, stamp) {
  const updates = new RangeList();
  const candidates = new RangeList();
  // Screen lines are the invalidation unit. Merge changed
  // tokens in one batch rather than emitting per-token events
  // or repeatedly sorting a dense tile's boundary list.
  updates.addAll(
    tiles.flatMap((replacement) =>
      mode.cache
        .changedRanges(replacement, [mode.grammar.idForScope(mode.grammar.scopeName)])
        .map(
          ([start, end]) =>
            new Range(
              [start.row, 0],
              end.column === 0 ? end : mode.buffer.clipPosition([end.row + 1, 0]),
            ),
        ),
    ),
  );
  if (mode.invalidateAll) {
    mode.dirtyRanges.add(mode.buffer.getRange());
    mode.invalidateAll = false;
  }
  for (const [start, end] of mode.cache.uncoveredRanges(tile.start, tile.end))
    candidates.add(new Range(start, end));
  if (mode.dirtyFromRow != null) {
    mode.dirtyRanges.add(new Range([mode.dirtyFromRow, 0], mode.buffer.getEndPosition()));
    mode.dirtyRanges.remove(new Range(mode.buffer.getEndPosition(), Point.INFINITY));
    mode.dirtyFromRow = null;
  }
  for (const dirty of tile.quality === "provisional" ? [] : mode.dirtyRanges)
    if (range.intersectsWith(dirty, true))
      candidates.add(
        new Range(
          range.start.isGreaterThan(dirty.start) ? range.start : dirty.start,
          range.end.isLessThan(dirty.end) ? range.end : dirty.end,
        ),
      );
  // A viewport may have already published the middle of a
  // larger prefetch tile. Do not invalidate those fresh rows
  // again just to fill its offscreen prefix and suffix.
  for (const candidate of candidates)
    for (const [start, end] of mode.cache.uncoveredRanges(candidate.start, candidate.end, stamp))
      updates.add(new Range(start, end));
  return updates;
}

function publishTile(mode, tile, folds, stamp, current) {
  const range = new Range(tile.start, tile.end);
  // A fragment preview may lack the enclosing string/comment
  // context. Fill cold gaps only; never downgrade retained paint.
  // Budget-limited prefetch can overlap an exact viewport of
  // this same version. Preserve its already-complete colors.
  const tiles =
    tile.quality === "provisional"
      ? mode.cache.uncoveredSnapshots(tile)
      : tile.quality === "limited"
        ? mode.cache.uncoveredSnapshots(tile, { ...stamp, quality: "exact" })
        : [tile];
  const updates = changedScreenRanges(mode, tile, tiles, range, stamp);
  const visible = [...mode.requests].filter(primaryRequest);
  const evicted = mode.cache.replace(tiles, stamp, (snapshot) =>
    visible.some((request) => requestIntersects(request, snapshot)),
  );
  mode.paintRetries.observe(
    mode.cache.covers(tile.start, tile.end, { ...stamp, quality: "exact" })
      ? { ...tile, quality: "exact", reason: null }
      : tile,
    stamp,
  );
  // Optional coverage must not repeatedly evict and request its
  // neighbours. Required primary viewports still finish even
  // when their protected coverage alone exceeds the allowance.
  if (evicted || mode.cache.estimatedBytes > mode.cache.maxBytes) mode.warmupPaused = true;
  // Completing the current viewport does not repair retained
  // paint elsewhere. Keep those invalidations until their own
  // tiles arrive, including after scrolling or a file reload.
  if (tile.quality !== "provisional") mode.dirtyRanges.remove(range);
  // Limited paint gets no fold lookup. Remove hints only where the
  // limited tile actually replaced older paint, never over exact overlaps.
  if (tile.quality === "limited" && mode.folds.size) {
    for (const { start, end } of tiles) {
      const last = end.row - (end.column === 0 ? 1 : 0);
      for (let row = start.row; row <= last; row++)
        if (mode.folds.delete(row))
          updates.add(new Range([row, 0], mode.buffer.clipPosition([row, Infinity])));
    }
  }
  for (const [row, fold] of folds ?? []) {
    if (mode.folds.has(row) !== Boolean(fold))
      updates.add(new Range([row, 0], mode.buffer.clipPosition([row, Infinity])));
    if (fold) mode.folds.set(row, stamp.presentation);
    else mode.folds.delete(row);
  }
  if (evicted) pruneEvictedFolds(mode);
  // A complete tile is useful immediately. Later packets may
  // belong to a minimap or a viewport that has already moved.
  for (const update of updates) {
    if (!current()) break;
    // Display invalidation includes the endpoint's row. A
    // half-open paint gap must not also dirty its fresh neighbor.
    const end =
      update.end.column === 0 && update.end.row > update.start.row
        ? mode.buffer.clipPosition([update.end.row - 1, Infinity])
        : update.end;
    mode.emitter.emit("did-change-highlighting", new Range(update.start, end));
  }
}

module.exports = { publishFolds, publishTile };
