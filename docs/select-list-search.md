# Select-list search

Built-in fuzzy matching uses one Chromium worker per SelectList by default, for both flat and sectioned lists of any size. The worker starts with the first nonempty query and reuses prepared text and normalization across query refinements. On a filtered source replacement with the same search configuration and candidate count, the renderer can compare up to 1,024 entries and 65,536 UTF-16 code units of search text locally. From 1,025 through 50,000 entries, the worker compares text at each source position in bounded batches that reference strings already held by its matcher. If the first different batch begins at or after the midpoint, the worker keeps the prepared prefix and rebuilds the suffix. The list recalculates ranking and selection against the new records. Other source or search configuration changes retire the worker, as does destroying the list. Empty sources need no worker.

A package whose list is always small can explicitly disable the worker:

```js
const list = lumine.workspace.buildSelectList({
  items: ["LF", "CRLF"],
  search: { worker: false },
});
```

The opt-out prepares candidates on demand and matches synchronously, reusing prepared text across queries. It does not start a worker or schedule background preparation. There are exactly two built-in execution paths: worker and synchronous.

Leave the default enabled for lists that can grow with a project, document, installed packages or user data. The file finders, bibliography entries and similar collections use it automatically. Clearing the query stops unfinished preparation unless the list requests idle preparation. For worker lists, `search.prepareOnIdle: true` can prepare candidates for the current source before a query when `getFilterText` is pure. Synchronous lists prepare when queried.

## Scoring profiles and primary labels

`search.scoringProfile` defaults to `"default"`. Use `"path"` for filenames and structured document numbers or `"command"` for action names. The path profile preserves fuzzy matches and gives complete identifiers priority over partial numbers. The command profile prefers the action after a namespace, recognizes action initials and accepts up to twelve distinct word positions in any order for space-separated prefixes. Include a colon to keep the ordered search. The `algorithm` option still selects the underlying matcher.

```js
const list = lumine.workspace.buildSelectList({
  items: [{ label: "Editor: Fold All", detail: "Collapse every fold." }],
  search: {
    scoringProfile: "command",
    getPrimaryText: (item) => item.label,
    getFilterText: (item) => item.label + " " + item.detail,
  },
});
```

Use a pure `getPrimaryText(item)` callback to prefer label matches over matches in metadata. Its result must be a prefix of the filter text. Return an empty string to leave a row unweighted. Full-text highlighting keeps the original UTF-16 offsets. The list evaluates the callback in the renderer and sends just the text to the worker. Lists with primary fields keep a private candidate snapshot even when using a shared projection. Changing primary text requires publishing new items or calling `refresh()`. Score modifiers run after profile scoring. Custom filters, matchers and query sources still control their own search.

## Completion and presentation

`await list.setQuery(text)` waits for the current request's results to render. `await list.update({ items })` and the corresponding source setters wait for any filtering they initiate. `await host.show({ query })` waits for source publication and opening-query filtering. Directly changing the mini editor starts filtering but does not return a completion promise; observing one render frame does not imply that matching has finished.

All matches are published together, in the same stable order as synchronous matching. Pagination limits rendered rows, not the result set. Superseded queries and replaced sources cannot publish stale results. During filtering, the previous rows remain on screen and selection, confirmation and actions are disabled. After 250 ms of continuous filtering, a spinner replaces the Actions icon. Subsequent input does not reset that delay or flash an already visible spinner. Source loading retains its separate loading message.

Recent-item changes reorder only the resting list. While a query is active, a history update from another window preserves its results, selected item and pending worker request.

Use `search.parseQuery` to separate searchable text from a destination such as the line number in `file.py:42`. When only the destination changes, built-in local search keeps the current matches, selection and scroll offset or lets an unfinished ranking complete. Query observers and action handlers receive the updated metadata. Query providers still receive each edit according to their debounce settings.

Closing or cancelling a host stops unfinished local filtering. The host can restore its draft on a later opening. A nested modal step suspends the list and keeps its session alive.

Query and selection observers may synchronously issue another update. The newer request supersedes the earlier request's filtering and initial-selection intent. A successful filtering retry clears the error owned by the previous failed match, including when retrying through `refresh()` or switching to synchronous search; this cleanup preserves a replacement status supplied by the package.

Query-driven sources retain their previous rows while a changed query or replacement source loads, but those rows cannot be navigated or confirmed until the current source publishes item data. Status-only publications do not make old results actionable. Progressive item publications enable the current results immediately, even if the loader continues. Source loading keeps its loading message rather than using the local filtering spinner.

## Selection after source updates

Use `await list.setItems(items, { selection: { mode: "preserve-position" } })` to keep the selection near its previous position after removing a row. The selected stable ID wins if it is still a match. Otherwise the list selects the previous filtered index, capped at the last result. An empty result has no selection. When there was no selected row, the normal first-row or empty-selection policy applies. The same selection option works with `setSections()` and `refresh()`.

The list publishes the selected row together with the updated results. Overlapping refreshes for the same query use the last published selection until the current result is ready. Changing the search text or ending the host session retires the outstanding selection request.

For background updates, pass `preserveViewport: true` to `setItems()`, `setSections()` or `refresh()`. This keeps expanded pages and lets the user keep scrolling during filtering. The list skips scrolling to the selected row, even if another row takes its place. The browser limits the offset to the space remaining when a list shrinks. Explicit navigation, a new query or a fresh session reveals the selection as usual.

## Immutable source snapshots

A frozen `items` array opts into immutable snapshot semantics: its entries, item IDs and searchable fields must remain unchanged. Publishing that same array again reuses the source records and worker preparation. Publish a new array and new objects for changed entries when the data changes. Ordinary mutable arrays retain replacement semantics, including callers that mutate an array before submitting it again. Public `getItems()` always returns an independent array.

Explicit `refresh()` always invalidates derived records and search text, including when `getFilterText` reads external state that changed while the items remained identical. Snapshot reuse applies to ordinary source publication, not an explicit request to refresh its derived content.

Large snapshot loaders can call `await list.prepareItems(items, {signal})` before returning `{items}`. This requires a frozen array and prepares identity records in bounded renderer batches without publishing them. Item identity callbacks remain in their owning renderer. Cancellation or invalid IDs leave the current list and selection unchanged; a subsequent update consumes the prepared records. This is source preparation, independent of the two search backends. Unchanged records at unchanged source positions are reused across prepared snapshots.

Lists that enable both `search.prepareOnIdle` and `search.sharedCandidateProjection` can upload searchable text while preparing the records of a large snapshot. The projection must be pure because preparation may run even if the caller discards the snapshot. Publish the same immutable array immediately after preparation to reuse the upload. Cancellation releases the caller's share without interrupting other lists using the same snapshot.

```js
let list;
list = lumine.workspace.buildSelectList({
  getItemId: (item) => item.id,
  source: {
    mode: "snapshot",
    async load({ signal }) {
      const items = await loadImmutableItems(signal);
      await list.prepareItems(items, { signal });
      return { items };
    },
  },
});
```

## Callback ownership

`getFilterText`, score modifiers and custom sort callbacks remain in the owning renderer; arbitrary closures are not serialized into a worker. On the worker path, candidate extraction and score modification use yielding batches. Worker matching, built-in ordering and first-page highlighting run off the UI thread. A custom sort runs after fuzzy ranking and retains the model's callback context and stable tie order; an expensive custom comparator can still block the renderer. With `worker: false`, candidate preparation, matching and these callbacks run synchronously.

Custom `search.filter` or `search.matcher` callbacks and `source.mode: "query"` providers own their filtering and scheduling. The built-in worker does not wrap or replace their implementations.

## Score invalidation

Built-in search reuses adjusted rankings when a query is revisited with the same candidate snapshot and score modifier. Call `await list.refreshScores()` when state captured by `search.scoreModifier` changes. This invalidates adjusted results and reruns the current query while retaining prepared candidate text and the existing worker. Publishing new items, replacing the search configuration or calling `refresh()` also invalidates the affected scores; a plain `setQuery()` does not signal changed modifier state.

For lists of at least 16,384 candidates, the worker orders matches by their numeric scores using a stable radix sort. Higher adjusted scores come first, followed by higher original scores, shorter original text and earlier source positions. The worker returns every match and calculates highlights for the first page.

Worker lists retain at most eight rankings, with up to eight MiB for their order and highlight arrays. When the cache fills, a ranking reused since its last eviction check gets a second chance. This helps when deleting characters returns to a previous query. The worker matcher's prepared-query cache is separate. Failed or superseded requests do not populate the ranking cache. Synchronous lists use the library's versioned modifier cache and its existing eight-MiB query-cache budget.
