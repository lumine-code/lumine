"use strict";

const { repositoryDestroyedError, snapshotAbortError } = require("../git-error");

function request() {
  return {
    controller: new AbortController(),
    waiters: new Set(),
    background: new Set(),
    mask: null,
  };
}

// Each repository has at most one running read and one pending read. Status
// and refs share a dispatch window. The queue owns cancellation and timing,
// while the repository validates and publishes the worker response.
module.exports = class SnapshotRefreshQueue {
  #repository;
  #flight = null;
  #trailing = null;
  #scheduled = new Set();
  #deferred = new Map();
  timer = null;

  constructor(repository) {
    this.#repository = repository;
  }

  // An ensure can join work that has already started. An explicit refresh
  // needs a read that starts after the caller's change.
  join(kind, options) {
    const active = this.#flight;
    if (!active || active.controller.signal.aborted) return null;
    const included = active.mask
      ? active.mask.has(kind)
      : active.background.has(kind) || active.waiters.values().some((w) => w.kind === kind);
    if (!included) return null;
    if (options.signal?.aborted) return Promise.reject(snapshotAbortError());
    return this.#waitFor(kind, options, active);
  }

  refresh(kind, options) {
    if (options.signal?.aborted) return Promise.reject(snapshotAbortError());
    const repo = this.#repository;
    if (repo.repositoryUnavailableError) return Promise.reject(repo.repositoryUnavailableError);
    if (repo.isDestroyed()) return Promise.reject(repositoryDestroyedError());
    if (options.debounce) {
      const result = this.#waitFor(kind, options, null);
      this.#armTimer(
        kind === "status" ? repo.statusSnapshotDebounceMs : repo.refsSnapshotDebounceMs,
      );
      return result;
    }

    const batch = this.#pending();
    const result = this.#waitFor(kind, options, batch);
    this.#adopt(batch, kind);
    return result;
  }

  #waitFor(kind, { signal, debounce: _debounce, ...options }, batch) {
    const { promise, resolve, reject } = Promise.withResolvers();
    const waiter = { kind, signal, options, batch, resolve, reject, abort: null };
    if (batch) {
      batch.waiters.add(waiter);
    } else {
      if (!this.#deferred.has(kind)) this.#deferred.set(kind, new Set());
      this.#deferred.get(kind).add(waiter);
    }
    if (signal) {
      waiter.abort = () => {
        const current = waiter.batch;
        const group = current ? current.waiters : this.#deferred.get(kind);
        if (!group?.delete(waiter)) return;
        reject(snapshotAbortError());
        if (!current && !group.size) {
          this.#deferred.delete(kind);
          this.#cancelIdleTimer();
        } else if (current?.mask && !group.size && !current.background.size) {
          current.controller.abort();
        }
      };
      signal.addEventListener("abort", waiter.abort, { once: true });
    }
    return promise;
  }

  #pending() {
    if (!this.#flight) this.#start(request());
    if (!this.#flight.mask) return this.#flight;
    return (this.#trailing ??= request());
  }

  #start(batch) {
    this.#flight = batch;
    queueMicrotask(() => {
      this.#dispatch(batch).catch((error) =>
        console.error("Git snapshot coordinator failed", error),
      );
    });
  }

  async #dispatch(batch) {
    if (this.#flight !== batch) return;
    let failure;
    try {
      // Build the request from live interests only. Cancellation before
      // dispatch must not add a section or promote remaining callers.
      const mask = new Set(batch.background);
      const options = { ...batch.waiters.values().next().value?.options };
      let ignored = batch.background.has("status");
      for (const waiter of batch.waiters) {
        mask.add(waiter.kind);
        if (waiter.kind === "status" && waiter.options.includeIgnored !== false) ignored = true;
        if (waiter.options.priority === "interactive") options.priority = "interactive";
      }
      batch.mask = mask;
      if (mask.has("status")) options.includeIgnored = ignored;
      options.signal = batch.controller.signal;
      if (mask.size) await this.#repository.executeSnapshotRefresh(mask, options);
    } catch (error) {
      failure = { error };
    }
    if (this.#flight !== batch) return;
    // Retire this batch before publishing its outcome. An immediate retry
    // from a caller's catch handler must never join a settled promise.
    this.#flight = null;
    const next = this.#trailing;
    this.#trailing = null;
    this.#settle(batch.waiters, failure);
    if (next && (next.waiters.size || next.background.size)) this.#start(next);
    if (failure && batch.background.size)
      this.#repository.reportBackgroundSnapshotError(failure.error);
  }

  #settle(waiters, failure, abandon = false) {
    for (const waiter of waiters) {
      waiter.signal?.removeEventListener("abort", waiter.abort);
      if (abandon) continue;
      if (failure) waiter.reject(failure.error);
      else
        waiter.resolve(
          waiter.kind === "status"
            ? this.#repository.statusSnapshot
            : this.#repository.refsSnapshot,
        );
    }
    waiters.clear();
  }

  // A refresh also satisfies older requests waiting for the debounce timer.
  // Background interest survives the cancellation of any individual caller.
  #adopt(batch, kind) {
    if (this.#scheduled.delete(kind)) batch.background.add(kind);
    const deferred = this.#deferred.get(kind);
    if (deferred) {
      this.#deferred.delete(kind);
      for (const waiter of deferred) {
        waiter.batch = batch;
        batch.waiters.add(waiter);
      }
    }
    this.#cancelIdleTimer();
  }

  schedule(kind, delay) {
    this.#scheduled.add(kind);
    this.#armTimer(delay);
  }

  unschedule(kind) {
    this.#scheduled.delete(kind);
    this.#cancelIdleTimer();
  }

  #armTimer(delay) {
    if (this.timer !== null) return;
    this.timer = setTimeout(() => {
      this.timer = null;
      if (this.#repository.isDestroyed()) return;
      const kinds = new Set([...this.#scheduled, ...this.#deferred.keys()]);
      for (const kind of kinds) this.#adopt(this.#pending(), kind);
    }, delay);
  }

  #cancelIdleTimer() {
    if (this.#scheduled.size || this.#deferred.size || this.timer === null) return;
    clearTimeout(this.timer);
    this.timer = null;
  }

  close(error) {
    const batches = [this.#flight, this.#trailing];
    this.#flight = this.#trailing = null;
    this.#scheduled.clear();
    for (const waiters of this.#deferred.values()) this.#settle(waiters, { error });
    this.#deferred.clear();
    this.#cancelIdleTimer();
    for (const batch of batches) {
      if (!batch) continue;
      batch.controller.abort();
      // The Git host abandons outstanding replies during native unload.
      this.#settle(batch.waiters, { error }, globalThis.window?.lumine?.unloading);
    }
  }
};
