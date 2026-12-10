"use strict";

const fuzzyMatcher = require("./fuzzy-matcher");

const MAX_CACHED_RANKINGS = 8;
const MAX_CACHED_RANKING_BYTES = 8 * 1024 * 1024;
const MAX_CACHED_QUERY_LENGTH = 256;
const WORKER_BATCH_SIZE = 1024;
const MAX_REUSABLE_TEXT_LENGTH = 64 * 1024;

function copyHighlights(highlights) {
  return highlights.map(({ id, indexes }) => ({ id, indexes: indexes?.slice() ?? null }));
}

// A list's local matcher and worker own their prepared candidates and ranking
// state. Query publication, selection, and progress belong to the list.
module.exports = class SelectListMatching {
  #getFilterText;
  #getHighlightCount;
  #local = null;
  #worker = null;
  #scoreModifierVersion = 0;

  constructor({ getFilterText, getHighlightCount }) {
    this.#getFilterText = getFilterText;
    this.#getHighlightCount = getHighlightCount;
  }

  get localMatcher() {
    return this.#local?.matcher ?? null;
  }

  get workerPreparation() {
    return this.#worker;
  }

  get scoreModifierVersion() {
    return this.#scoreModifierVersion;
  }

  clear() {
    this.clearWorker();
    this.#local = null;
  }

  clearOutdatedWorker(generation, compareCandidates = false) {
    const preparation = this.#worker;
    if (!preparation || preparation.generation === generation) return;
    if (!compareCandidates || !preparation.reusableTexts || preparation.client.closed) {
      this.clearWorker();
      return;
    }

    // Keep uploaded text for comparison, releasing old records and any
    // rankings that may depend on their metadata.
    preparation.records = null;
    preparation.rankings.clear();
    preparation.rankingBytes = 0;
  }

  refreshScores() {
    this.#scoreModifierVersion++;
    if (this.#worker) {
      this.#worker.rankings.clear();
      this.#worker.rankingBytes = 0;
    }
  }

  matchCandidates(candidates, query, context, options) {
    // Rejected transactions may reuse a proposed generation, source records
    // or individual rows. Reuse prepared text only for the same attempt.
    let local = this.#local;
    if (
      !local ||
      local.generation !== context.generation ||
      local.records !== candidates ||
      local.options !== options
    ) {
      const texts = candidates.map(
        (candidate) => candidate.filterText ?? context.getFilterText(candidate.item),
      );
      const ignoreDiacritics = !!options.ignoreDiacritics;
      local = this.#local;
      let matcher = local?.matcher;
      if (matcher && local.ignoreDiacritics === ignoreDiacritics) matcher.setCandidates(texts);
      else matcher = fuzzyMatcher.setCandidates(texts, { ignoreDiacritics });
      local = this.#local = {
        matcher,
        ignoreDiacritics,
        ids: new Map(candidates.map((candidate, index) => [candidate.id, index])),
        generation: context.generation,
        records: candidates,
        options,
        modifyScore: options.scoreModifier
          ? (score, id) => options.scoreModifier(score, candidates[id].item)
          : undefined,
      };
    }
    return local.matcher
      .matchIds(query, {
        algorithm: options.algorithm,
        scoreModifier: local.modifyScore,
        scoreModifierVersion: this.#scoreModifierVersion,
      })
      .map((id) => candidates[id]);
  }

  getMatchIndexes(itemId, filterKey, query, options, generation, getFilterKey) {
    const local = this.#local;
    const id = local?.ids.get(itemId);
    if (id !== undefined && local.generation === generation && filterKey === getFilterKey())
      return local.matcher.getMatchIndexes(id, query, options);

    return (
      fuzzyMatcher.match(filterKey, query, { ...options, recordMatchIndexes: true })
        ?.matchIndexes ?? null
    );
  }

  clearWorker() {
    this.#worker?.controller.abort();
    this.#worker?.client.close();
    this.#worker = null;
  }

  prepareWorker(records, generation, options) {
    let preparation = this.#worker;
    if (
      !preparation ||
      preparation.generation !== generation ||
      preparation.records !== records ||
      preparation.client.closed
    ) {
      this.clearWorker();
      this.#local = null;
      const WorkerClient = require("./fuzzy-search-worker-client");
      const ignoreDiacritics = !!options.ignoreDiacritics;
      preparation = this.#worker = {
        generation,
        records,
        ignoreDiacritics,
        next: 0,
        controller: new AbortController(),
        client: new WorkerClient({ ignoreDiacritics }),
        rankings: new Map(),
        rankingBytes: 0,
      };
      const { client, controller } = preparation;
      preparation.promise = (async () => {
        await client.ready;
        while (preparation.next < records.length) {
          controller.signal.throwIfAborted();
          const offset = preparation.next;
          const end = Math.min(offset + WORKER_BATCH_SIZE, records.length);
          const values = [];
          for (let i = offset; i < end; i++) values.push(this.#getFilterText(records[i].item));
          await client.request("add", { offset, values }, { signal: controller.signal });
          preparation.next = end;
          // Retain at most one small, fully uploaded candidate snapshot.
          if (
            offset === 0 &&
            end === records.length &&
            values.reduce((length, text) => length + text.length, 0) <= MAX_REUSABLE_TEXT_LENGTH
          ) {
            preparation.reusableTexts = values;
          }
        }
        return client;
      })();
      // Idle preparation is speculative. Query requests observe the rejection;
      // a subsequent request may retry a failed worker.
      void preparation.promise.catch((error) => client.close(error));
    }
    return preparation;
  }

  #reusePreparedWorker(records, generation, options, signal) {
    const preparation = this.#worker;
    if (
      !preparation ||
      preparation.records !== null ||
      preparation.client.closed ||
      preparation.ignoreDiacritics !== !!options.ignoreDiacritics ||
      preparation.reusableTexts?.length !== records.length
    )
      return null;

    for (let i = 0; i < records.length; i++) {
      const text = this.#getFilterText(records[i].item);
      signal.throwIfAborted();
      if (text !== preparation.reusableTexts[i]) return null;
    }

    // The worker's candidate IDs still refer to the same source positions.
    preparation.records = records;
    preparation.generation = generation;
    return preparation;
  }

  async matchInWorker(records, generation, query, options, signal) {
    signal.throwIfAborted();
    const preparation =
      this.#reusePreparedWorker(records, generation, options, signal) ??
      this.prepareWorker(records, generation, options);
    const client = await new Promise((resolve, reject) => {
      const abort = () => {
        signal.removeEventListener("abort", abort);
        reject(signal.reason);
      };
      signal.addEventListener("abort", abort, { once: true });
      preparation.promise.then(
        (client) => {
          signal.removeEventListener("abort", abort);
          resolve(client);
        },
        (error) => {
          signal.removeEventListener("abort", abort);
          reject(error);
        },
      );
    });
    signal.throwIfAborted();
    const cached = preparation.rankings.get(query);
    if (
      cached &&
      cached.modifier === options.scoreModifier &&
      cached.version === options.scoreModifierVersion
    ) {
      preparation.rankings.delete(query);
      preparation.rankings.set(query, cached);
      return {
        order: cached.order,
        highlights: copyHighlights(cached.highlights),
      };
    }
    const matchingOptions = { algorithm: options.algorithm || "fuzzaldrin" };
    let scores;
    if (options.scoreModifier) {
      const raw = await client.request("scan", { query, options: matchingOptions }, { signal });
      scores = new Float64Array(records.length);
      let deadline = performance.now() + 4;
      for (let i = 0; i < records.length; i++) {
        if (raw.scores[i] > 0) {
          const score =
            raw.ceiling === null ? raw.scores[i] : Math.min(1, raw.scores[i] / raw.ceiling);
          scores[i] = options.scoreModifier(score, records[i].item);
        }
        if ((i & 255) === 0 && performance.now() >= deadline) {
          await new Promise((resolve) => setImmediate(resolve));
          signal.throwIfAborted();
          deadline = performance.now() + 4;
        }
      }
    }
    signal.throwIfAborted();
    const result = await client.request(
      "rank",
      {
        query,
        options: matchingOptions,
        scores,
        highlightCount: this.#getHighlightCount(),
      },
      { signal, transfer: scores ? [scores.buffer] : [] },
    );
    signal.throwIfAborted();
    // Modified rankings otherwise require another round trip, callback pass
    // and complete sort on every revisit. Keep bounded, revision-owned results.
    if (options.scoreModifier && query.length <= MAX_CACHED_QUERY_LENGTH) {
      const bytes =
        result.order.byteLength +
        query.length * 2 +
        result.highlights.reduce((sum, row) => sum + 8 + (row.indexes?.length ?? 0) * 8, 0);
      if (bytes <= MAX_CACHED_RANKING_BYTES) {
        preparation.rankingBytes -= preparation.rankings.get(query)?.bytes ?? 0;
        preparation.rankings.delete(query);
        preparation.rankings.set(query, {
          order: result.order,
          highlights: copyHighlights(result.highlights),
          modifier: options.scoreModifier,
          version: options.scoreModifierVersion,
          bytes,
        });
        preparation.rankingBytes += bytes;
        while (
          preparation.rankings.size > MAX_CACHED_RANKINGS ||
          preparation.rankingBytes > MAX_CACHED_RANKING_BYTES
        ) {
          const oldest = preparation.rankings.keys().next().value;
          preparation.rankingBytes -= preparation.rankings.get(oldest).bytes;
          preparation.rankings.delete(oldest);
        }
      }
    }
    return result;
  }
};
