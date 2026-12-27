"use strict";

const {
  normalizeInitialSelection,
  PRESERVE_POSITION,
  queryResultRecord,
} = require("./select-list-model");

const FILTER_PROGRESS_DELAY = 250;

// A list owns its selection and rendered rows. This controller owns the
// pending ranking and decides when it may replace those rows.
module.exports = class SelectListQueryController {
  #list;
  #progressTimer = null;
  #failureStatus = null;
  current = null;
  progressVisible = false;

  constructor(list) {
    this.#list = list;
  }

  selectionForSearch(changes, previous, rawQueryChanged = false) {
    const sameQuery = changes.query === undefined || changes.query === this.#list.model.getQuery();
    const pending = this.current?.selection;
    const previousPublication = pending?.previous;
    // Keep the notification baseline even after a new query invalidates its
    // right to restore the previous row or position.
    const anchor =
      sameQuery && !rawQueryChanged ? (previousPublication ? pending.anchor : previous) : null;
    if ("initialSelection" in changes) {
      const initial = normalizeInitialSelection(changes.initialSelection);
      const publication =
        initial.mode === PRESERVE_POSITION.mode
          ? (previousPublication ?? previous)
          : previousPublication;
      return { initial, previous: publication, anchor };
    }
    // An ordinary update may retain the prior ID, but the explicit positional
    // fallback belongs only to the source publication that requested it.
    const initial =
      sameQuery && pending?.initial?.mode !== PRESERVE_POSITION.mode ? pending?.initial : undefined;
    const retainId = previousPublication
      ? anchor?.id
      : sameQuery
        ? (pending?.retainId ?? previous.id)
        : undefined;
    return { initial, retainId, previous: previousPublication, anchor };
  }

  start(selection = {}) {
    const list = this.#list;
    const work = {
      controller: new AbortController(),
      selection,
      generation: list.model.getGeneration(),
      query: list.model.getQuery(),
    };
    this.current = work;
    this.#startProgress();
    work.promise = this.#run(work, list.model._records, {
      ...list.props.search,
      scoreModifierVersion: list.matching.scoreModifierVersion,
    });
    // Keyboard edits have no promise consumer. Explicit callers can still
    // observe the rejection through the original promise.
    void work.promise.catch(() => {});
  }

  cancel(preserveProgress = false) {
    const work = this.current;
    this.current = null;
    work?.controller.abort();
    if (!preserveProgress && !this.current) {
      this.#stopProgress();
      if (work) this.#list.matching.clearUnusedWorker(this.#list.props.search?.prepareOnIdle);
    }
  }

  #finish(work) {
    if (this.current !== work) return;
    this.current = null;
    this.#stopProgress();
  }

  #startProgress() {
    if (this.#progressTimer !== null || this.progressVisible) return;
    this.#progressTimer = setTimeout(() => {
      this.#progressTimer = null;
      if (this.#list.destroyed || !this.current) return;
      this.progressVisible = true;
      void this.#list.updateComponent();
    }, FILTER_PROGRESS_DELAY);
  }

  #stopProgress() {
    if (this.#progressTimer !== null) clearTimeout(this.#progressTimer);
    this.#progressTimer = null;
    this.progressVisible = false;
  }

  clearFailure() {
    const list = this.#list;
    // A package can replace the error while the caller retries.
    if (this.#failureStatus && list.getStatus() === this.#failureStatus) {
      list.clearStatusTimer();
      list.props.status = null;
    }
    this.#failureStatus = null;
  }

  #check(work) {
    work.controller.signal.throwIfAborted();
    if (this.#list.destroyed || this.#list.model.getGeneration() !== work.generation)
      throw new Error("List source changed during matching");
  }

  async #run(work, records, options) {
    const list = this.#list;
    const { query, generation, controller } = work;
    let previousSelection;
    try {
      // Let the editor paint the new query before doing any candidate work.
      await new Promise((resolve) => setImmediate(resolve));
      this.#check(work);
      const { order, highlights } = await list.matchInWorker(
        records,
        generation,
        query,
        options,
        controller.signal,
      );
      this.#check(work);
      const results = new Array(order.length);
      const preparedIndex = list.model._prepareResultIndex(results);
      let deadline = performance.now() + 6;
      for (let i = 0; i < order.length; i++) {
        results[i] = queryResultRecord(records[order[i]]);
        preparedIndex?.add(results[i], i);
        if ((i & 1023) === 0 && performance.now() >= deadline) {
          await new Promise((resolve) => setImmediate(resolve));
          this.#check(work);
          deadline = performance.now() + 6;
        }
      }
      const sorted = list.model._sortPreparedRecords(results);
      // A caller-supplied sort can synchronously replace the source.
      this.#check(work);
      previousSelection = work.selection.previous ?? list.selectionSnapshot();
      this.#applyResults(work, sorted, preparedIndex, records, highlights);
    } catch (error) {
      if (controller.signal.aborted) return;
      const previous = work.selection.previous;
      this.#finish(work);
      list.clearWorkerMatcher();
      this.#failureStatus = { type: "error", message: error?.message ?? String(error) };
      void list.setStatus(this.#failureStatus);
      if (previous) list.publishSelectionChange(previous, "query");
      throw error;
    }

    // Rendering may finish after another query. Its rejection still reaches
    // the caller, but cannot tear down the new matcher or overwrite its status.
    this.#finish(work);
    this.clearFailure();
    list.publishSelectionChange(previousSelection, "query");
    list.refreshItemActionsIndicator();
    await list.updateComponent();
  }

  #applyResults({ query, selection }, results, preparedIndex, records, highlights) {
    const list = this.#list;
    list.model._applyUpdate(
      { query, initialSelection: selection.initial ?? PRESERVE_POSITION },
      false,
      results,
      preparedIndex,
      selection.initial?.mode === PRESERVE_POSITION.mode && selection.anchor
        ? selection.anchor
        : { id: selection.retainId, index: -1 },
    );
    list.showMoreSelected = false;
    list.resetRenderedItems(selection.viewport);
    list.syncModelState();
    if (highlights) {
      for (const { id, indexes } of highlights) {
        list.matchIndicesMap.set(records[id].id, {
          text: list.model.getFilterText(records[id].item),
          indexes,
        });
      }
    }
  }
};
