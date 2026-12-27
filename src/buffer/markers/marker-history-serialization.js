const MarkerHistoryMap = require("./marker-history-map");
const { isDeepStrictEqual } = require("node:util");
const Range = require("../../text/range");

// Scope the tables to one buffer capture. Ranges and properties have independent
// copy-on-write lifetimes, so a moving cursor can keep its property block and a
// stationary fold can share both maps across the undo and redo stacks.
function createWriter(buffer) {
  const maps = [],
    blocks = [];
  const mapIds = new Map(),
    blockIds = new Map();

  function writeMap(snapshot) {
    const root = snapshot.blocks;
    if (mapIds.has(root)) return mapIds.get(root);
    const ids = [];
    for (const block of root.values()) {
      if (!blockIds.has(block)) {
        const entries = [];
        for (const [id, value] of block) {
          // A live marker retains its layer and buffer. Coordinates are kept
          // separately, including for histories imported from earlier sessions.
          const { marker: _marker, range: _range, ...data } = value;
          entries.push([id, data]);
        }
        blockIds.set(block, blocks.push(entries) - 1);
      }
      ids.push(blockIds.get(block));
    }
    const index = maps.push(ids) - 1;
    mapIds.set(root, index);
    return index;
  }

  function write(snapshot) {
    const result = {};
    for (const id in snapshot) {
      if (!buffer.getMarkerLayer(id)?.persistent) continue;
      const layer = snapshot[id];
      const { ranges, props } = layer.__lazyMarkerSnapshot ? layer : splitSnapshot(layer);
      result[id] = [writeMap(ranges), writeMap(props)];
    }
    return result;
  }

  return { write, tables: { maps, blocks } };
}

// Import consecutive version 7 snapshots through the same copy-on-write maps.
// Otherwise the next save would persist a fresh copy of every unchanged block.
function splitSnapshot(
  layer,
  { ranges = new MarkerHistoryMap(), props = new MarkerHistoryMap() } = {},
) {
  for (const id of ranges.keys()) {
    if (!Object.hasOwn(layer, id)) {
      ranges.delete(id);
      props.delete(id);
    }
  }
  for (const [key, state] of Object.entries(layer)) {
    const id = Number(key);
    const { range, marker: _marker, ...data } = state;
    const { start, end } = Range.fromObject(range);
    const old = ranges.get(id);
    if (
      !old ||
      old.sr !== start.row ||
      old.sc !== start.column ||
      old.er !== end.row ||
      old.ec !== end.column
    )
      ranges.set(id, { sr: start.row, sc: start.column, er: end.row, ec: end.column });
    if (!isDeepStrictEqual(data, props.get(id))) props.set(id, data);
  }
  return { __lazyMarkerSnapshot: true, ranges: ranges.snapshot(), props: props.snapshot() };
}

function createLegacyReader() {
  const layers = new Map();
  return (snapshot) => {
    const result = {};
    for (const id in snapshot) {
      if (!layers.has(id))
        layers.set(id, { ranges: new MarkerHistoryMap(), props: new MarkerHistoryMap() });
      result[id] = splitSnapshot(snapshot[id], layers.get(id));
    }
    return result;
  };
}

function decodeBlock(entries) {
  const block = new Map();
  const key = MarkerHistoryMap.blockKey(entries[0]?.[0]);
  const positions = entries[0]?.[1]?.sr !== undefined;
  for (const [id, value] of entries) {
    if (
      !Number.isSafeInteger(id) ||
      id < 1 ||
      block.has(id) ||
      MarkerHistoryMap.blockKey(id) !== key
    )
      throw new Error("Invalid marker history id");
    if (positions) {
      const { sr, sc, er, ec } = value;
      if (
        ![sr, sc, er, ec].every((n) => Number.isSafeInteger(n) && n >= 0) ||
        er < sr ||
        (er === sr && ec < sc)
      )
        throw new Error("Invalid marker history range");
      block.set(id, { sr, sc, er, ec });
    } else {
      if (!value.properties || value.sr !== undefined || value.marker !== undefined)
        throw new Error("Invalid marker history properties");
      block.set(id, { ...value, properties: Object.freeze({ ...value.properties }) });
    }
  }
  return block;
}

function createReader(tables = { maps: [], blocks: [] }) {
  const blocks = tables.blocks.map(decodeBlock);
  const maps = tables.maps.map((ids) =>
    MarkerHistoryMap.snapshotFromBlocks(ids.map((id) => Number.isSafeInteger(id) && blocks[id])),
  );
  // Validate shared block pairs once, even when thousands of history entries
  // refer to the same fold layer.
  const checked = new Map();
  return function read(snapshot) {
    const result = {};
    for (const id in snapshot) {
      const [rangeId, propId] = snapshot[id];
      const ranges = Number.isSafeInteger(rangeId) && maps[rangeId];
      const props = Number.isSafeInteger(propId) && maps[propId];
      if (!ranges || !props) throw new Error("Missing marker history map");
      if (checked.get(ranges) !== props) {
        if (ranges.blocks.size !== props.blocks.size)
          throw new Error("Mismatched marker history maps");
        for (const [key, block] of ranges.blocks) {
          const other = props.blocks.get(key);
          if (
            other?.size !== block.size ||
            block.values().next().value.sr === undefined ||
            !other.values().next().value.properties
          )
            throw new Error("Mismatched marker history blocks");
          if (checked.get(block) !== other) {
            for (const markerId of block.keys())
              if (!other.has(markerId)) throw new Error("Mismatched marker history ids");
            checked.set(block, other);
          }
        }
        checked.set(ranges, props);
      }
      result[id] = { __lazyMarkerSnapshot: true, ranges, props };
    }
    return result;
  };
}

module.exports = { createReader, createLegacyReader, createWriter };
