"use strict";

const Point = require("../../../text/point");
const { PREVIEW_DOCUMENT_UNITS } = require("../../worker/protocol");
const { nextPaint, paintCovered } = require("./paint-requests");
const { publishTile } = require("./paint-publication");

function needsMetadata(mode, presentation) {
  return mode.tokenized && mode.publicationPending && mode.reconciledPresentation === presentation;
}

// A stream shares its worker-to-renderer scope IDs across tiles. Only the
// final packet of a tile may update the cache and request a follow-up range.
function receivePackets(mode, stamp, controller, current) {
  const ids = new Map();
  let tile;
  return (packet) => {
    controller.signal.throwIfAborted();
    if (!current()) throw Object.assign(new Error("Obsolete syntax paint"), { name: "AbortError" });
    for (const [id, name] of packet.names) ids.set(id, mode.grammar.idForScope(name));
    if (packet.start) {
      tile = {
        start: Point.fromObject(packet.start),
        end: Point.fromObject(packet.end),
        scopes: packet.scopes.map((id) => ids.get(id)),
        events: [],
        quality: packet.quality ?? "exact",
        reason: packet.reason ?? null,
        window: packet.window ?? false,
        bounded: Boolean(packet.window) || packet.reason !== "source-window",
      };
    }
    for (const event of packet.events)
      tile.events.push({
        position: Point.fromObject(event.position),
        open: event.open.map((id) => ids.get(id)),
        close: event.close.map((id) => ids.get(id)),
      });
    if (packet.kind !== "end") return;
    publishTile(mode, tile, packet.folds, stamp, current);
    if (current() && tile.quality !== "provisional") {
      // Once the worker has reconciled this revision, finish all required
      // tiles and let the stream return its indentation metadata. The next
      // pass resumes prefetch without delaying input behind offscreen rows.
      const next = nextPaint(mode, stamp, !needsMetadata(mode, stamp.presentation));
      mode.activePaint = next;
      return next;
    }
  };
}

function requestOptions(mode, first, presentation) {
  return {
    ranges: [first.range],
    typingRows: mode.session.typingRows,
    stream: true,
    follow: true,
    optional: first.optional,
    // Retained, edit-adjusted colors are preferable to parsing an
    // isolated fragment without its surrounding syntax context.
    allowPreview:
      !first.optional &&
      Array.isArray(first.range) &&
      (mode.buffer.getLength() <= PREVIEW_DOCUMENT_UNITS ||
        (!mode.tokenized &&
          mode.buffer.getTextSnapshot().lineStart(first.range[0]) < PREVIEW_DOCUMENT_UNITS)) &&
      !paintCovered(mode, first.range),
    presentation,
  };
}

// A viewport can leave after the color packet but before its fold reply.
// Retain the pixels. Revisit only tiles in this interrupted stream with a
// previous revision's icon still awaiting confirmation.
function retryInterruptedFolds(mode, stamp) {
  if (!mode.folds.size) return;
  for (const tile of mode.cache.snapshots) {
    if (tile.stamp !== stamp || tile.quality !== "exact") continue;
    const last = tile.end.row - (tile.end.column === 0 ? 1 : 0);
    for (let row = tile.start.row; row <= last; row++) {
      const version = mode.folds.get(row);
      if (version != null && version !== stamp.presentation) {
        tile.stamp = null;
        break;
      }
    }
  }
}

async function paint(mode) {
  while (mode.canRefresh()) {
    const revision = mode.buffer.getTextRevision();
    const generation = mode.session.generation;
    const presentation = mode.presentationVersion;
    const stamp = { revision, generation, presentation };
    const current = () =>
      !mode.destroyed &&
      revision === mode.buffer.getTextRevision() &&
      generation === mode.session.generation &&
      presentation === mode.presentationVersion;
    const first = nextPaint(mode, stamp);
    if (!first) {
      if (needsMetadata(mode, presentation)) await mode.settle();
      return;
    }
    const controller = (mode.refreshController = new AbortController());
    mode.activePaint = first;
    try {
      const metadata = await mode.service.request(
        mode.session,
        "view",
        requestOptions(mode, first, presentation),
        {
          revision,
          signal: controller.signal,
          onChunk: receivePackets(mode, stamp, controller, current),
        },
      );
      if (!current()) continue;
      if (metadata.optionalPaintPaused) mode.warmupPaused = true;
      if (metadata.syntaxReady === false) {
        if (needsMetadata(mode, presentation)) await mode.settle();
        return;
      }
      mode.receiveMetadata(metadata);
      // A did-tokenize handler can immediately request a new revision.
      if (current()) mode.publicationPending = false;
    } catch (error) {
      if (error.name === "AbortError" && !mode.destroyed) {
        if (current()) retryInterruptedFolds(mode, stamp);
        continue;
      }
      throw error;
    } finally {
      mode.activePaint = null;
      if (mode.refreshController === controller) mode.refreshController = null;
    }
  }
}

module.exports = paint;
