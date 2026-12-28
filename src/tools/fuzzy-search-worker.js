// Loaded inside a standard Chromium Web Worker by fuzzy-search-worker-client.
// The local require shim contains only the installed JS matcher and its tables.
const { Matcher } = require("@lumine-code/fuzzy-search");
let matcher;
let candidateBatches;
let nextCandidateOffset;
let lengths = new Uint32Array(0);
const requests = new Map();

// SelectList IDs are source positions. A stable least-significant-byte
// radix sort preserves the matcher's tie order without rescoring: modified
// score, raw score, shorter original string, then earlier source position.
// Only positive scores survive; their IEEE-754 bits sort as unsigned integers.
const littleEndian = new Uint8Array(new Uint16Array([1]).buffer)[0] === 1;
const yieldChannel = new MessageChannel();
const waiting = [];
yieldChannel.port1.onmessage = () => waiting.shift()();
function yieldTurn() {
  return new Promise((resolve) => {
    waiting.push(resolve);
    yieldChannel.port2.postMessage(0);
  });
}

async function rankScores(raw, scores, signal) {
  const sizes = lengths;
  let order = new Uint32Array(raw.length);
  let count = 0;
  for (let i = 0; i < raw.length; i++) {
    if (raw[i] > 0 && (!scores || scores[i] > 0)) order[count++] = i;
  }
  if (!count) return new Uint32Array(0);
  let scratch = new Uint32Array(count);
  const offsets = new Uint32Array(256);
  let deadline = performance.now() + 5;
  for (const key of scores ? [sizes, raw, scores] : [sizes, raw]) {
    const bytes = new Uint8Array(key.buffer, key.byteOffset, key.byteLength);
    const stride = key.BYTES_PER_ELEMENT;
    for (let pass = 0; pass < stride; pass++) {
      if (performance.now() >= deadline) {
        await yieldTurn();
        signal.throwIfAborted();
        deadline = performance.now() + 5;
      }
      const byte = littleEndian ? pass : stride - 1 - pass;
      const reverse = key === sizes ? 0 : 255;
      offsets.fill(0);
      for (let i = 0; i < count; i++) offsets[bytes[order[i] * stride + byte] ^ reverse]++;
      if (offsets[bytes[order[0] * stride + byte] ^ reverse] === count) continue;
      let total = 0;
      for (let i = 0; i < offsets.length; i++) {
        const size = offsets[i];
        offsets[i] = total;
        total += size;
      }
      for (let i = 0; i < count; i++) {
        const id = order[i];
        scratch[offsets[bytes[id * stride + byte] ^ reverse]++] = id;
      }
      [order, scratch] = [scratch, order];
    }
  }
  return order.length === count ? order : order.slice(0, count);
}

self.onmessage = async ({ data }) => {
  const { id, type } = data;
  if (type === "cancel") {
    requests.get(id)?.abort();
    return;
  }
  const controller = new AbortController();
  requests.set(id, controller);
  try {
    let result;
    let transfer = [];
    if (type === "init") {
      matcher = new Matcher([], [], { ignoreDiacritics: data.ignoreDiacritics });
      candidateBatches = data.compareCandidateBatches ? new Map() : null;
      nextCandidateOffset = 0;
      lengths = new Uint32Array(0);
    } else if (type === "add") {
      matcher.addCandidates(
        data.values.map((_, i) => data.offset + i),
        data.values,
        data.primaryTexts,
      );
      const end = data.offset + data.values.length;
      if (end > lengths.length) {
        const next = new Uint32Array(Math.max(end, lengths.length * 2));
        next.set(lengths);
        lengths = next;
      }
      for (let i = 0; i < data.values.length; i++) lengths[data.offset + i] = data.values[i].length;
      // The matcher keeps the same input strings. Only retain the batch arrays.
      if (candidateBatches && data.offset === nextCandidateOffset) {
        candidateBatches.set(data.offset, data.values);
        nextCandidateOffset += data.values.length;
      } else {
        candidateBatches = null;
      }
    } else if (type === "compare") {
      const previous = candidateBatches?.get(data.offset);
      result =
        previous?.length === data.values.length &&
        previous.every((value, i) => value === data.values[i]);
    } else if (type === "truncate") {
      if (!candidateBatches?.has(data.offset))
        throw new Error("Expected a candidate batch boundary");
      matcher.removeCandidates(
        Array.from({ length: nextCandidateOffset - data.offset }, (_, i) => data.offset + i),
      );
      for (const offset of candidateBatches.keys()) {
        if (offset >= data.offset) candidateBatches.delete(offset);
      }
      nextCandidateOffset = data.offset;
    } else if (type === "scan") {
      const job = await matcher.scanAsync(data.query, data.options, { signal: controller.signal });
      const scores = job.raw.slice();
      result = { scores, ceiling: job.fz?.ceiling ?? null };
      transfer = [scores.buffer];
    } else if (type === "rank") {
      let order;
      if (data.dense) {
        const { signal } = controller;
        const raw = data.raw ?? (await matcher.scanAsync(data.query, data.options, { signal })).raw;
        order = await rankScores(raw, data.scores, signal);
      } else {
        const options = { ...data.options };
        if (data.scores) options.scoreModifier = (_score, index) => data.scores[index];
        const ids = await matcher.matchIdsAsync(data.query, options, { signal: controller.signal });
        order = Uint32Array.from(ids);
      }
      const highlights = Array.from(order.subarray(0, data.highlightCount), (index) => ({
        id: index,
        indexes: matcher.getMatchIndexes(index, data.query, data.options),
      }));
      result = { order, highlights };
      transfer = [order.buffer];
    } else {
      throw new Error(`Unknown fuzzy worker request: ${type}`);
    }
    controller.signal.throwIfAborted();
    self.postMessage({ id, result }, transfer);
  } catch (error) {
    self.postMessage({ id, error: { name: error.name, message: error.message } });
  } finally {
    requests.delete(id);
  }
};
