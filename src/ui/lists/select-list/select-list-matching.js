"use strict";

const fuzzyMatcher = require("../../../tools/fuzzy-matcher");
const waitWithSignal = require("../../../base/wait-with-signal");

const MAX_CACHED_RANKINGS = 8;
const MAX_CACHED_RANKING_BYTES = 8 * 1024 * 1024;
const MAX_CACHED_QUERY_LENGTH = 256;
const WORKER_BATCH_SIZE = 1024;
const MAX_REUSABLE_TEXT_LENGTH = 64 * 1024;
const MAX_COMPARED_CANDIDATES = 50_000;
const DENSE_RANK_THRESHOLD = 16384;

function copyHighlights(highlights) {
  return highlights.map(({ id, indexes }) => ({ id, indexes: indexes?.slice() ?? null }));
}

// Backtracking through a prefix is a better signal of reuse than typing past
// it once. Give revisited rankings one extra turn before eviction. Each pass
// either releases bytes or clears a flag, even if every entry was revisited.
function makeRoom(preparation, bytes) {
  const { rankings } = preparation;
  while (
    rankings.size >= MAX_CACHED_RANKINGS ||
    preparation.rankingBytes + bytes > MAX_CACHED_RANKING_BYTES
  ) {
    const [query, cached] = rankings.entries().next().value;
    rankings.delete(query);
    if (cached.revisited) {
      cached.revisited = false;
      rankings.set(query, cached);
    } else {
      preparation.rankingBytes -= cached.bytes;
    }
  }
}

// A list's local matcher and worker own their prepared candidates and ranking
// state. SelectListQueryController handles publication and progress.
module.exports = class SelectListMatching {
  #getFilterText;
  #getHighlightCount;
  #local = null;
  #worker = null;
  #releasePreload = null;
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
    this.#releasePreload?.();
    this.clearWorker();
    this.#local = null;
  }

  // An immutable snapshot can start uploading while the list builds its ID
  // tables. Keep the currently published worker alive until publication. A
  // loader may discard its result, so release the temporary lease next turn.
  preloadCorpus(corpus, ready, signal) {
    if (signal?.aborted || corpus.items.length < WORKER_BATCH_SIZE) return;
    if (this.#worker?.shared?.items === corpus.items) return;
    const { acquireCandidateCorpus } = require("./candidate-corpus");
    let upload;
    try {
      upload = acquireCandidateCorpus(corpus, corpus.ignoreDiacritics, WORKER_BATCH_SIZE);
    } catch {
      return;
    }
    this.#releasePreload?.();
    const dispose = () => {
      if (this.#releasePreload !== dispose) return;
      this.#releasePreload = null;
      signal?.removeEventListener("abort", dispose);
      upload.dispose();
    };
    this.#releasePreload = dispose;
    signal?.addEventListener("abort", dispose, { once: true });
    void ready.then(() => setImmediate(dispose), dispose);
  }

  clearOutdatedWorker(generation, compareCandidates = false) {
    const preparation = this.#worker;
    if (!preparation || preparation.generation === generation) return;
    if (
      !compareCandidates ||
      preparation.client.closed ||
      !(preparation.reusableTexts || preparation.canCompareBatches)
    ) {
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
      if (options.getPrimaryText) {
        const primaryTexts = candidates.map(({ item }) => options.getPrimaryText(item));
        matcher = fuzzyMatcher.setCandidates(texts, { ignoreDiacritics, primaryTexts });
      } else if (matcher && local.ignoreDiacritics === ignoreDiacritics)
        matcher.setCandidates(texts);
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
        scoringProfile: options.scoringProfile,
        scoreModifier: local.modifyScore,
        scoreModifierVersion: this.#scoreModifierVersion,
      })
      .map((id) => candidates[id]);
  }

  getMatchIndexes(
    itemId,
    filterKey,
    query,
    options,
    generation,
    getFilterKey,
    getPrimaryText,
    item,
  ) {
    const local = this.#local;
    const id = local?.ids.get(itemId);
    if (id !== undefined && local.generation === generation && filterKey === getFilterKey())
      return local.matcher.getMatchIndexes(id, query, options);

    const primaryText =
      getPrimaryText && filterKey === getFilterKey() ? getPrimaryText(item) : undefined;
    return (
      fuzzyMatcher.match(filterKey, query, { ...options, primaryText, recordMatchIndexes: true })
        ?.matchIndexes ?? null
    );
  }

  clearWorker() {
    const preparation = this.#worker;
    this.#worker = null;
    if (preparation?.shared) preparation.shared.dispose();
    else {
      preparation?.controller.abort();
      preparation?.client.close();
    }
  }

  clearUnusedWorker(prepareOnIdle) {
    const preparation = this.#worker;
    if (
      preparation &&
      (!preparation.records || (!prepareOnIdle && preparation.next < preparation.records.length))
    ) {
      this.clearWorker();
    }
  }

  #readCandidateBatch(records, offset, signal) {
    const end = Math.min(offset + WORKER_BATCH_SIZE, records.length);
    const values = [];
    for (let i = offset; i < end; i++) {
      signal.throwIfAborted();
      values.push(this.#getFilterText(records[i].item));
    }
    return values;
  }

  async #addCandidateBatch(preparation, values, signal) {
    const offset = preparation.next;
    const data = { offset, values };
    if (preparation.getPrimaryText) {
      data.primaryTexts = values.map((_, i) =>
        preparation.getPrimaryText(preparation.records[offset + i].item),
      );
    }
    await preparation.client.request("add", data, { signal });
    signal.throwIfAborted();
    preparation.next += values.length;
  }

  prepareWorker(records, generation, options, corpus) {
    if (corpus) return this.prepareSharedWorker(records, generation, options, corpus);
    if (this.#worker?.shared) this.clearWorker();
    let preparation = this.#worker;
    if (
      !preparation ||
      preparation.generation !== generation ||
      preparation.records !== records ||
      preparation.client.closed
    ) {
      this.clearWorker();
      this.#local = null;
      const WorkerClient = require("../../../tools/fuzzy-search-worker-client");
      const ignoreDiacritics = !!options.ignoreDiacritics;
      const compareCandidateBatches =
        !options.getPrimaryText &&
        records.length > WORKER_BATCH_SIZE &&
        records.length <= MAX_COMPARED_CANDIDATES;
      preparation = this.#worker = {
        generation,
        records,
        ignoreDiacritics,
        next: 0,
        controller: new AbortController(),
        getPrimaryText: options.getPrimaryText,
        client: new WorkerClient({ ignoreDiacritics, compareCandidateBatches }),
        rankings: new Map(),
        rankingBytes: 0,
      };
      const { client, controller } = preparation;
      preparation.promise = (async () => {
        await client.ready;
        while (preparation.next < records.length) {
          const offset = preparation.next;
          const values = this.#readCandidateBatch(records, offset, controller.signal);
          await this.#addCandidateBatch(preparation, values, controller.signal);
          // Retain at most one small, fully uploaded candidate snapshot.
          if (
            !options.getPrimaryText &&
            values.length === records.length &&
            values.reduce((length, text) => length + text.length, 0) <= MAX_REUSABLE_TEXT_LENGTH
          ) {
            preparation.reusableTexts = values;
          }
        }
        preparation.canCompareBatches = compareCandidateBatches;
        return client;
      })();
      // Idle preparation is speculative. Query requests observe the rejection;
      // a subsequent request may retry a failed worker.
      void preparation.promise.catch((error) => client.close(error));
    }
    return preparation;
  }

  prepareSharedWorker(records, generation, options, corpus) {
    const preparation = this.#worker;
    const ignoreDiacritics = !!options.ignoreDiacritics;
    if (
      preparation?.shared?.items === corpus.items &&
      preparation.shared.projection === corpus.projection &&
      preparation.records === records &&
      preparation.generation === generation &&
      preparation.ignoreDiacritics === ignoreDiacritics &&
      !preparation.client.closed
    )
      return preparation;

    this.clearWorker();
    this.#local = null;
    const { acquireCandidateCorpus } = require("./candidate-corpus");
    const shared = acquireCandidateCorpus(corpus, ignoreDiacritics, WORKER_BATCH_SIZE);
    return (this.#worker = {
      shared,
      client: shared.client,
      promise: shared.promise,
      get next() {
        return shared.next;
      },
      records,
      generation,
      ignoreDiacritics,
      rankings: new Map(),
      rankingBytes: 0,
    });
  }

  async #reusePreparedWorker(records, generation, options, signal) {
    const preparation = this.#worker;
    if (
      !preparation ||
      preparation.records !== null ||
      options.getPrimaryText ||
      preparation.client.closed ||
      preparation.ignoreDiacritics !== !!options.ignoreDiacritics ||
      !(preparation.reusableTexts || preparation.canCompareBatches) ||
      preparation.next !== records.length
    )
      return null;

    if (preparation.reusableTexts) {
      for (let i = 0; i < records.length; i++) {
        const text = this.#getFilterText(records[i].item);
        signal.throwIfAborted();
        if (text !== preparation.reusableTexts[i]) return null;
      }
    } else {
      for (let offset = 0; offset < records.length; offset += WORKER_BATCH_SIZE) {
        const values = this.#readCandidateBatch(records, offset, signal);
        const matches = await preparation.client.request("compare", { offset, values }, { signal });
        signal.throwIfAborted();
        if (matches) continue;
        if (offset < records.length / 2) return null;
        await this.#replaceCandidateSuffix(preparation, records, offset, values, signal);
        signal.throwIfAborted();
        break;
      }
    }

    // The worker's candidate IDs still refer to the same source positions.
    preparation.records = records;
    preparation.generation = generation;
    return preparation;
  }

  async #replaceCandidateSuffix(preparation, records, offset, values, signal) {
    // Until the complete suffix is uploaded, a superseding query must start
    // from a fresh worker. The matched prefix keeps its prepared text.
    preparation.canCompareBatches = false;
    try {
      await preparation.client.request("truncate", { offset }, { signal });
      signal.throwIfAborted();
      preparation.next = offset;
      await this.#addCandidateBatch(preparation, values, signal);
      while (preparation.next < records.length) {
        const batch = this.#readCandidateBatch(records, preparation.next, signal);
        await this.#addCandidateBatch(preparation, batch, signal);
      }
      preparation.canCompareBatches = true;
    } catch (error) {
      if (this.#worker === preparation) this.clearWorker();
      throw error;
    }
  }

  async matchInWorker(records, generation, query, options, signal, corpus) {
    signal.throwIfAborted();
    let preparation;
    if (!corpus && this.#worker?.records === null) {
      preparation = await this.#reusePreparedWorker(records, generation, options, signal);
      signal.throwIfAborted();
    }
    preparation ??= this.prepareWorker(records, generation, options, corpus);
    const client = await waitWithSignal(preparation.promise, signal);
    signal.throwIfAborted();
    const cached = preparation.rankings.get(query);
    if (
      cached &&
      cached.modifier === options.scoreModifier &&
      cached.version === options.scoreModifierVersion
    ) {
      preparation.rankings.delete(query);
      cached.revisited = true;
      preparation.rankings.set(query, cached);
      return {
        order: cached.order,
        highlights: copyHighlights(cached.highlights),
      };
    }
    const matchingOptions = { algorithm: options.algorithm || "fuzzaldrin" };
    if (options.scoringProfile) matchingOptions.scoringProfile = options.scoringProfile;
    const dense = records.length >= DENSE_RANK_THRESHOLD;
    let scores, rawScores;
    const transfer = [];
    if (options.scoreModifier) {
      const raw = await client.request("scan", { query, options: matchingOptions }, { signal });
      signal.throwIfAborted();
      if (dense) {
        rawScores = raw.scores;
        transfer.push(rawScores.buffer);
      }
      scores = new Float64Array(records.length);
      transfer.push(scores.buffer);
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
        raw: rawScores,
        dense,
        highlightCount: this.#getHighlightCount(),
      },
      { signal, transfer },
    );
    // Keep bounded, revision-owned results when the matcher does not own
    // the final order. Never cache a cancelled or invalidated ranking.
    signal.throwIfAborted();
    if ((dense || options.scoreModifier) && query.length <= MAX_CACHED_QUERY_LENGTH) {
      const bytes =
        result.order.byteLength +
        query.length * 2 +
        result.highlights.reduce((sum, row) => sum + 8 + (row.indexes?.length ?? 0) * 8, 0);
      if (bytes <= MAX_CACHED_RANKING_BYTES) {
        preparation.rankingBytes -= preparation.rankings.get(query)?.bytes ?? 0;
        preparation.rankings.delete(query);
        makeRoom(preparation, bytes);
        preparation.rankings.set(query, {
          order: result.order,
          highlights: copyHighlights(result.highlights),
          modifier: options.scoreModifier,
          version: options.scoreModifierVersion,
          bytes,
          revisited: false,
        });
        preparation.rankingBytes += bytes;
      }
    }
    return result;
  }
};
