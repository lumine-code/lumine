"use strict";

const Point = require("../../../text/point");
const { paintWindows, rangeKey } = require("../../painting/paint-window");
const { PAINT_TILE_ROWS: TILE_ROWS } = require("../../worker/protocol");

const BACKGROUND_QUIET_MS = 210;

const primaryRequest = (request) => (request.priority ?? 1) <= 1;
const intersectsRows = (snapshot, first, last) =>
  snapshot.start.row <= last &&
  (snapshot.end.row > first || (snapshot.end.row === first && snapshot.end.column > 0));
const boundedPaint = (snapshot) => snapshot.bounded !== false;
const currentPaint = (snapshot) => snapshot.quality !== "provisional";
const boundedCurrentPaint = (snapshot) => boundedPaint(snapshot) && currentPaint(snapshot);
const requestIntersects = (request, tile) =>
  request.windows
    ? request.windows.some(
        (range) => range.start.compare(tile.end) < 0 && tile.start.compare(range.end) < 0,
      )
    : request.ranges.some(([first, last]) => intersectsRows(tile, first, last));
const paintCovered = (mode, range, stamp = null) =>
  Array.isArray(range)
    ? mode.cache.covers(
        mode.buffer.clipPosition([range[0], 0]),
        mode.buffer.clipPosition([range[1] + 1, 0]),
        stamp,
        stamp ? currentPaint : null,
      )
    : mode.cache.covers(range.start, range.end, stamp, stamp ? boundedCurrentPaint : boundedPaint);

function getHighlightingStatus(mode) {
  if (!mode.session)
    return { state: "pending", revision: mode.buffer.getTextRevision(), reasons: [] };
  mode.cache.rebase();
  const visible = [...mode.requests].filter(primaryRequest);
  const stamp = {
    revision: mode.buffer.getTextRevision(),
    generation: mode.session.generation,
    presentation: mode.presentationVersion,
  };
  const reasons = new Set();
  let provisional = false;
  let retained = false;
  for (const snapshot of mode.cache.snapshots) {
    if (!visible.some((request) => requestIntersects(request, snapshot))) continue;
    if (
      snapshot.stamp?.revision !== stamp.revision ||
      snapshot.stamp?.generation !== stamp.generation ||
      snapshot.stamp?.presentation !== stamp.presentation
    ) {
      retained = true;
      continue;
    }
    if (snapshot.quality === "provisional") provisional = true;
    if (snapshot.reason) reasons.add(snapshot.reason);
  }
  const covered = visible.every((request) =>
    (request.windows ?? request.ranges).every((range) => paintCovered(mode, range, stamp)),
  );
  return {
    state: provisional
      ? "provisional"
      : covered
        ? reasons.size
          ? "limited"
          : "ready"
        : retained
          ? "retained"
          : "pending",
    revision: stamp.revision,
    reasons: [...reasons],
  };
}

// The worker can use a bounded portion of a primary view for indentation
// metadata. Choose the widest contiguous fragment when folds hide rows.
function typingRows(mode, request, ranges) {
  if (!ranges.length) {
    // One split can hide while another still displays this document.
    for (const other of mode.requests) {
      if (other === request || !primaryRequest(other) || !other.ranges.length) continue;
      const owner = other.owner.deref();
      if (!owner || owner.destroyed) continue;
      ranges = other.ranges;
      break;
    }
  }
  if (!ranges.length) return;
  let [first, last] = ranges[0];
  for (let i = 1; i < ranges.length; i++) {
    const [start, end] = ranges[i];
    if (end - start > last - first) {
      first = start;
      last = end;
    }
  }
  const start = first + Math.max(0, Math.floor((last - first + 1 - TILE_ROWS) / 2));
  return [start, Math.min(last, start + TILE_ROWS - 1)];
}

function requestHighlighting(
  mode,
  owner,
  ranges,
  schedule = true,
  { priority = 1, prefetch = true, background = false, windows = null } = {},
) {
  if (mode.destroyed) return;
  if (mode.onDeferredStart && priority <= 1 && ranges.length) mode.startSyntax();
  mode.updateCacheAllowance();
  if (owner !== mode.defaultOwner) {
    const initial = mode.requestsByOwner.get(mode.defaultOwner);
    if (initial) mode.requests.delete(initial);
    mode.requestsByOwner.delete(mode.defaultOwner);
  }
  let request = mode.requestsByOwner.get(owner);
  if (!request) {
    request = { owner: new WeakRef(owner), ranges: [] };
    mode.requestsByOwner.set(owner, request);
    mode.requests.add(request);
  }
  const nextWindows =
    windows?.flatMap((range) => paintWindows(mode.buffer, range.start, range.end)) ?? null;
  const changed =
    (request.windows?.map(rangeKey).join(";") ?? "") !==
      (nextWindows?.map(rangeKey).join(";") ?? "") ||
    request.ranges.length !== ranges.length ||
    request.ranges.some(
      ([first, last], index) => first !== ranges[index]?.[0] || last !== ranges[index]?.[1],
    );
  if (priority <= 1 && changed) {
    mode.warmupPaused = false;
    mode.service?.noteInteraction?.();
    if (mode.session) mode.session.typingRows = typingRows(mode, request, ranges);
  }
  const previous = request.ranges[0]?.[0];
  const start = ranges[0]?.[0];
  if (previous != null && start != null && previous !== start) {
    const now = performance.now();
    const elapsed = Math.max(16, now - (request.movedAt ?? now));
    const direction = Math.sign(start - previous);
    request.direction = direction;
    // Cover about 120 ms of travel, with a hard spatial cap. Slow scrolling
    // needs one tile; Alt-wheel needs enough lead to survive a busy worker.
    request.leadRows = Math.min(
      1024,
      Math.max(
        TILE_ROWS,
        Math.ceil(((Math.abs(start - previous) / elapsed) * 120) / TILE_ROWS) * TILE_ROWS,
      ),
    );
    request.movedAt = now;
  }
  request.ranges = ranges.map(([first, last]) => [first, last]);
  request.windows = nextWindows;
  request.priority = priority;
  request.prefetch = prefetch;
  request.background = background;
  if (changed && primaryRequest(request) && mode.activePaint) {
    const work = mode.activePaint;
    // A complete packet already being delivered can acknowledge the new
    // viewport directly. Cancel only if that packet did not retarget work.
    queueMicrotask(() => {
      if (mode.activePaint !== work) return;
      const { range, optional } = work;
      const tile = Array.isArray(range)
        ? { start: new Point(range[0], 0), end: mode.buffer.clipPosition([range[1] + 1, 0]) }
        : range;
      if (
        optional ||
        ![...mode.requests].some((view) => primaryRequest(view) && requestIntersects(view, tile))
      )
        mode.refreshController?.abort();
    });
  }
  mode.paintRetries?.update();
  if (schedule) mode.schedule();
  return (request.windows ?? ranges).every((range) => paintCovered(mode, range));
}

function wantedRanges(mode) {
  const last = mode.buffer.getLastRow();
  const views = [];
  for (const request of mode.requests) {
    const owner = request.owner.deref();
    if (!owner || owner.destroyed) {
      mode.requests.delete(request);
      continue;
    }
    if (mode.warmupPaused && !primaryRequest(request)) continue;
    const ranges = [];
    let size = 0;
    for (const [start, end] of request.ranges) {
      size += end - start + 1;
      if (!request.windows)
        for (let row = Math.max(0, start); row <= Math.min(last, end); row += TILE_ROWS)
          ranges.push([row, Math.min(last, end, row + TILE_ROWS - 1)]);
    }
    if (request.windows) ranges.push(...request.windows);
    const visibleCount = ranges.length;
    if (!mode.warmupPaused && request.prefetch && visibleCount) {
      const first = Math.floor(request.ranges[0][0] / TILE_ROWS) * TILE_ROWS;
      const final = Math.floor(request.ranges.at(-1)[1] / TILE_ROWS) * TILE_ROWS;
      const direction = request.direction || 1;
      const add = (row) => {
        if (row >= 0 && row <= last) ranges.push([row, Math.min(last, row + TILE_ROWS - 1)]);
      };
      // A folded view requests only visible fragments, never hidden interiors.
      if (request.ranges.length === 1) {
        if (direction > 0) for (let row = first; row <= final; row += TILE_ROWS) add(row);
        else for (let row = final; row >= first; row -= TILE_ROWS) add(row);
      }
      for (
        let distance = TILE_ROWS;
        distance <= (request.leadRows ?? TILE_ROWS);
        distance += TILE_ROWS
      )
        add(direction > 0 ? final + distance : first - distance);
      add(direction > 0 ? first - TILE_ROWS : final + TILE_ROWS);
    }
    views.push({ ranges, visibleCount, size, priority: request.priority });
  }
  views.sort((a, b) => a.priority - b.priority || a.size - b.size);
  const wanted = new Map();
  const add = (range, optional) => {
    const key = rangeKey(range);
    if (!wanted.has(key)) wanted.set(key, { range, optional });
  };
  for (const view of views)
    if (primaryRequest(view))
      for (let i = 0; i < view.visibleCount; i++) add(view.ranges[i], false);
  // Every visible split precedes the lead of another split. Minimap and
  // measurement owners cannot put auxiliary reads ahead of editor text.
  for (const priority of new Set(views.map((view) => view.priority))) {
    const group = views.filter((view) => view.priority === priority);
    if (priority > 1)
      for (const view of group)
        for (let i = 0; i < view.visibleCount; i++) add(view.ranges[i], false);
    for (const view of group)
      for (let i = view.visibleCount; i < view.ranges.length; i++) add(view.ranges[i], true);
  }
  return [...wanted.values()];
}

function pruneEvictedFolds(mode) {
  if (!mode.folds.size) return;
  const coverage = mode.cache.getOrderedSnapshots();
  for (const row of mode.folds.keys()) {
    let low = 0,
      high = coverage.length;
    while (low < high) {
      const middle = (low + high) >>> 1;
      if (coverage[middle].start.row <= row) low = middle + 1;
      else high = middle;
    }
    const end = coverage[low - 1]?.end;
    if (!end || row > end.row || (row === end.row && end.column === 0)) mode.folds.delete(row);
  }
}

function updateCacheAllowance(mode, active = mode.service.focusedBuffer?.deref() === mode.buffer) {
  const maxBytes = (active ? 32 : 8) * 1024 * 1024;
  if (mode.cache.maxBytes === maxBytes) return;
  mode.cache.maxBytes = maxBytes;
  mode.cache.maxCheckpointBytes = Math.floor(maxBytes / 4);
  mode.cache.maxEvents = active ? 512000 : 128000;
  mode.warmupPaused = false;
  if (!active) {
    if (mode.cache.evictColdSnapshots()) pruneEvictedFolds(mode);
  } else if (mode.session) mode.schedule();
}

function canWarm(request) {
  if (!request.background || !request.ranges.length || !primaryRequest(request)) return false;
  const owner = request.owner.deref();
  return owner && !owner.destroyed;
}

// Each optional tile still sends its scopes to the renderer. Leave the
// visible rows, retries and directional scroll lead on the regular stream,
// but wait for an input pause before filling distant gaps. Never reserve a
// range here: the active split and the text revision can change meanwhile.
function waitForQuiet(mode) {
  const elapsed = performance.now() - (mode.service?.lastInteraction ?? -Infinity);
  if (elapsed < 0 || elapsed >= BACKGROUND_QUIET_MS) return false;
  if (mode.warmupTimer == null) {
    const resume = () => {
      mode.warmupTimer = null;
      if (!mode.canRefresh() || mode.warmupPaused || ![...mode.requests].some(canWarm)) return;
      if (!waitForQuiet(mode)) mode.schedule();
    };
    mode.warmupTimer = setTimeout(
      () => {
        // schedule() coalesces with an active paint. That paint might be
        // awaiting its final metadata and never ask for another tile.
        if (mode.refreshPromise) {
          void mode.refreshPromise.then(resume, () => {
            mode.warmupTimer = null;
          });
        } else resume();
      },
      Math.ceil(BACKGROUND_QUIET_MS - elapsed),
    );
  }
  return true;
}

function backgroundRange(mode, stamp) {
  if (mode.warmupPaused) return;
  // Spend spare worker time on nearby unvisited text, retaining it within
  // the existing event allowance. Keep headroom for new visible windows.
  const requests = [...mode.requests].filter(canWarm).sort((a, b) => a.priority - b.priority);
  const request = requests[0];
  if (!request || request.ranges.length !== 1) return;
  const center = request.ranges[0][0];
  const first = Math.max(0, Math.floor(center / TILE_ROWS) * TILE_ROWS - 16384);
  const end = mode.buffer.clipPosition([center + 16384, 0]);
  const gaps = mode.cache.uncoveredRanges(new Point(first, 0), end, stamp);
  gaps.sort(
    (a, b) =>
      Math.max(a[0].row - center, center - a[1].row, 0) -
      Math.max(b[0].row - center, center - b[1].row, 0),
  );
  const gap = gaps[0];
  if (!gap || waitForQuiet(mode)) return;
  if (
    mode.cache.snapshots.length >= mode.cache.maxSnapshots * 0.75 ||
    mode.cache.snapshots.reduce((sum, item) => sum + item.events.length, 0) >=
      mode.cache.maxEvents * 0.75 ||
    mode.cache.estimatedBytes >= mode.cache.maxBytes * 0.75
  ) {
    // A full cache must follow a new viewport instead of staying frozen
    // around the first one. Replace only a strictly more distant fragment,
    // with two tiles of hysteresis to avoid work oscillating at the edge.
    const protectedRanges = [...mode.requests]
      .filter(primaryRequest)
      .flatMap((request) => request.ranges);
    let distance = Math.max(gap[0].row - center, center - gap[1].row, 0) + 2 * TILE_ROWS;
    let index = -1;
    for (let i = 0; i < mode.cache.snapshots.length; i++) {
      const snapshot = mode.cache.snapshots[i];
      const candidate = Math.max(snapshot.start.row - center, center - snapshot.end.row, 0);
      if (
        candidate <= distance ||
        protectedRanges.some(([first, last]) => intersectsRows(snapshot, first, last))
      )
        continue;
      distance = candidate;
      index = i;
    }
    if (index < 0) return;
    const removed = mode.cache.removeSnapshot(index);
    for (const row of mode.folds.keys())
      if (
        row >= removed.start.row &&
        (row < removed.end.row || (row === removed.end.row && removed.end.column > 0))
      )
        mode.folds.delete(row);
  }
  const last = gap[1].row - (gap[1].column === 0 ? 1 : 0);
  const row = Math.max(
    gap[0].row,
    Math.min(Math.floor(last / TILE_ROWS) * TILE_ROWS, Math.floor(center / TILE_ROWS) * TILE_ROWS),
  );
  return [row, Math.min(last, row + TILE_ROWS - 1)];
}

function nextPaint(mode, stamp, includeOptional = true) {
  const first = mode.wantedRanges().find(({ range }) => !paintCovered(mode, range, stamp));
  if (first && !first.optional) return first;
  const retry = mode.paintRetries.next();
  if (retry) {
    const { start, end } = retry;
    const range = retry.window ? { start, end } : [start.row, end.row - (end.column === 0 ? 1 : 0)];
    return { range, optional: false };
  }
  if (!includeOptional) return;
  if (first) return first;
  const range = mode.backgroundRange(stamp);
  if (range) return { range, optional: true };
}

module.exports = {
  primaryRequest,
  requestIntersects,
  paintCovered,
  getHighlightingStatus,
  requestHighlighting,
  wantedRanges,
  updateCacheAllowance,
  pruneEvictedFolds,
  backgroundRange,
  nextPaint,
};
