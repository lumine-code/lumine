const FuzzySearchWorkerClient = require("../../../tools/fuzzy-search-worker-client");
const waitWithSignal = require("../../../base/wait-with-signal");

const corpora = new WeakMap();

function getCorpus({ items, projection }, ignoreDiacritics) {
  let projections = corpora.get(items);
  if (!projections) corpora.set(items, (projections = new WeakMap()));
  let policies = projections.get(projection);
  if (!policies) projections.set(projection, (policies = []));
  return (policies[Number(ignoreDiacritics)] ??= {});
}

// The worker corpus holds immutable candidate text. Each list owns its
// rankings and cancellable scan/rank requests.
function acquireCandidateCorpus(source, ignoreDiacritics, batchSize) {
  const { items, projection } = source;
  const corpus = getCorpus(source, ignoreDiacritics);
  let entry = corpus.upload;
  if (!entry || entry.client.closed) {
    const client = new FuzzySearchWorkerClient({ ignoreDiacritics });
    const controller = new AbortController();
    entry = corpus.upload = { client, controller, next: 0, owners: 0 };
    entry.promise = (async () => {
      const { signal } = controller;
      await client.ready;
      signal.throwIfAborted();
      // Keep at most one batch queued behind the worker's current batch.
      // Projection and serialization can overlap matching-table construction.
      let pending;
      for (let offset = 0; offset < items.length; offset += batchSize) {
        const end = Math.min(items.length, offset + batchSize);
        const values = [];
        for (let index = offset; index < end; index++) values.push(projection(items[index]));
        const request = client.request("add", { offset, values }, { signal });
        // A failed projection or the previous request may retire this upload
        // before the outstanding request is awaited.
        void request.catch(() => {});
        if (pending) await pending;
        signal.throwIfAborted();
        entry.next = offset;
        pending = request;
      }
      await pending;
      signal.throwIfAborted();
      entry.next = items.length;
      return client;
    })();
    void entry.promise.catch((error) => client.close(error));
  }

  entry.owners++;
  let disposed = false;
  return {
    items,
    projection,
    client: entry.client,
    promise: entry.promise,
    get next() {
      return entry.next;
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      if (--entry.owners > 0) return;
      if (corpus.upload === entry) corpus.upload = null;
      entry.controller.abort();
      entry.client.close();
    },
  };
}

async function prepareCandidateRecords(source, ignoreDiacritics, build, signal) {
  signal?.throwIfAborted();
  const corpus = getCorpus(source, ignoreDiacritics);
  const cached = corpus.records?.deref();
  if (cached) return cached;

  let preparation = corpus.preparingRecords;
  if (!preparation) {
    const controller = new AbortController();
    preparation = corpus.preparingRecords = { controller, owners: 0 };
    preparation.promise = build(controller.signal).then(({ records, recordById, recordByItem }) => {
      controller.signal.throwIfAborted();
      // The tables are private, read-only after construction, and shared only
      // for the model's default IDs. Per-list selection and query state are separate.
      const prepared = Object.freeze({ records: Object.freeze(records), recordById, recordByItem });
      corpus.records = new WeakRef(prepared);
      return prepared;
    });
    const clear = () => {
      if (corpus.preparingRecords === preparation) corpus.preparingRecords = null;
    };
    void preparation.promise.then(clear, clear);
  }

  preparation.owners++;
  try {
    return await waitWithSignal(preparation.promise, signal);
  } finally {
    if (--preparation.owners === 0 && corpus.preparingRecords === preparation) {
      corpus.preparingRecords = null;
      preparation.controller.abort();
    }
  }
}

module.exports = { acquireCandidateCorpus, prepareCandidateRecords };
