# Editor performance diagnostics

Benchmark procedures and recorded comparisons for the editor's display, injection routing, markers and captured-frame diagnostics. The records below describe their original measured revisions and environments; the current implementation is described in [JavaScript document core](javascript-document-core.md). Native measurements below are historical records; their comparison infrastructure has been retired.

The current model and validation entry points are described in [JavaScript document core](javascript-document-core.md), and the production ownership and notification boundary in [document edit contract](document-edit-contract.md).

Historical native-era records include [text change boundary measurements](text-change-performance.md), the [shared edit ownership experiment](shared-edit-performance.md), [document edit measurements](document-edit-performance.md) and [Superstring integration measurements](superstring-performance.md). Their commands and implementation descriptions apply to the recorded revisions.

## Everyday editing

The [editor interaction benchmark](editor-interactions.md) exercises typing, selection, edge dragging, wheel reversals and held keyboard scroll commands in an isolated window. Run it with both the bundled packages and your active development packages. Record input-to-layout latency as well as frame intervals. A syntax request can delay the first visible edit for many frames while an otherwise idle renderer continues to run callbacks on time.

The [development fleet comparison](editor-interactions-2026-12-28.md) covers held mouse selections, keyboard scrolling, rapid expressions, Unicode identifiers and line moves. Its [synthetic results](../benchmark/results/editor-interactions-2026-12-28.csv) record the viewport, source revisions, frame intervals and typing latency for each gesture.

The [editing workflow comparison](editing-workflows-performance-2026-12-27.md) covers 12 commands with LF and CRLF documents in the syntax worker, plus Git patch publication, navigation, scrolling, file loading and notebook returns. It includes the measured command, layout, syntax and history costs and the inputs for repeating the comparison.

### Measuring stylesheet invalidation

For an indicator that should pause during input, match `body:is(.is-blurred, [data-lumine-input-active])` followed by the indicator's own class. The signal is local to the document. It stays active while the focused editor holds a steady caret or scrolling is in progress. Repeated selection changes, frames and wheel reversals extend the same pause without rewriting the attribute. Typing can keep an animation paused after scrolling stops and vice versa.

Measure scrolling immediately after a typing burst while the language server reports progress. Repeat with just the status animation paused and again after the server goes idle. Even a small icon with stepped timing can compete with the compositor. Check both the indicator and the editor after a keyboard scroll, a wheel gesture over a nested list and a move to another window.

Compare fresh windows as well as toggling rules in one document. With three status animations listening for focus through `body:has()`, replacing a child of a neighboring line in a dense JavaScript editor could take over a millisecond even when the indicators were idle. Removing one rule after startup left much of that cost in place. Start a new window with the proposed styles and verify the actual input path, including a job in progress, tab changes and reduced motion.

Use the [isolated development window](editor-interactions.md) with all package styles active. In a Chromium trace with `devtools.timeline` and `blink.user_timing`, bracket each group of changes with `performance.mark()`. Count `UpdateLayoutTree` elements and `Layout` events separately. Force the same computed color read on a mounted token after each change. Keep those reads out of the input benchmark.

On Windows with Electron 45.8.2, Node 24.24.0, One Day and 253 active packages, the 724 × 1276 editor mounted 168 unwrapped rows. Each of the 610 JavaScript rows declared a numbered constant with an array containing six repetitions of `8,12,23,54,` followed by `3`. The caret was on buffer row 310. The comparison swapped the original and updated stylesheets in the same window in A B B A order. Each pass warmed up four times and measured 24 changes per case. The counts below are mean elements per change. The times are the range of the two runs' medians through the computed style read, including any synchronous layout.

| Change                               | Original elements | Updated elements | Original ms | Updated ms |
| ------------------------------------ | ----------------: | ---------------: | ----------: | ---------: |
| Toggle editor focus class            |               340 |                3 |   3.70–3.85 |  0.57–0.59 |
| Toggle pane focus class              |               348 |               11 |   3.87–3.93 |  0.71–0.72 |
| Pin and release the gutter highlight |               538 |              5.5 |   4.74–4.77 |       0.39 |
| Move the Autocomplete anchor         |               885 |                4 |   5.96–6.01 |       0.56 |
| Move the Hover anchor                |               180 |               20 |   2.43–2.45 |  0.66–0.67 |

The pin case toggled the gutter attribute together with a 315 px top and 21 px height. Each overlay contained 80 synthetic rows of ten labels. The arrow positions agreed before and after the change. See [theme authoring](developing-a-theme.md#limit-style-recalculation) for selector order and custom property inheritance.

The effect depends on the gesture. In a separate [interaction run](editor-interactions.md) with wrapping enabled on 12000-row files, the regular wheel moved 1200.5 px after reversal in both versions. The median callback interval in JavaScript was 6.07 ms and p95 was 12.11–12.13 ms across all four runs. The full sequence, including suggestions, missed an estimated 356, 355, 349 and 334 callbacks in A B B A order. These data show no consistent improvement in overall frame cadence.

After the full gesture sequence, JavaScript input-to-layout p95 increased from 12.19–15.43 ms to 22.41–29.08 ms. Six further JavaScript trials with the preceding gestures yielded 11.45–11.58 ms originally and 11.61–13.60 ms after the change. Twelve typing-only trials on the same document gave 7.89–13.92 ms originally and 7.90–8.66 ms after the change. Keep both the preceding gestures and a typing-only control when investigating slow inputs.

#### First edit after scrolling wrapped text

A follow-up trace found that the two sides of a soft wrap included the same source character. The [display layer](../src/buffer/display/display-layer.js) reported 35 overlapping ranges for one continuous region. Semantic Tokens treated the breaks as gaps, as it would for folded source. After scrolling, the first edit rebuilt decorations on 56 extra rows. Merging overlapping windows keeps genuine gaps and lets the package retain its usual bounded reserve. In this fixture it held 343 markers instead of 104 before typing, out of 21000 classifications. A separate diagnostic counted eight computed style reads on the first input, down from 564.

The [interaction benchmark](editor-interactions.md) used the 12000-row JavaScript fixture with wrapping in a 525 × 1276 viewport, 253 active packages and a 6.06–6.07 ms idle cadence. Six trials alternated the previous and updated window calculation in A B B A B A order in the same renderer. Each cell gives the range across three trials. Use `--samples` to distinguish the first edit from the 28th character, which added a wrapped row and still took 11.69–14.89 ms after the change.

| Metric                                               |    Previous |     Updated |
| ---------------------------------------------------- | ----------: | ----------: |
| First input to visible layout, ms                    | 30.37–46.35 |   5.86–6.78 |
| Median input to visible layout, ms                   |   6.01–8.53 |   5.16–6.25 |
| Input to visible layout p95, ms                      | 12.69–40.38 |   7.45–8.91 |
| Longest frame interval during typing, ms             | 30.38–48.54 | 12.08–12.18 |
| Estimated missed callbacks during typing             |        5–22 |         1–2 |
| Final vertical displacement after wheel reversal, px |      1200.5 |      1200.5 |

The separate panel navigation benchmark still exceeded its 50 ms first-switch target. With the same installed dependencies and package sources, first readiness ranged from 46.2 to 63.0 ms on the previous Core code and 42.7 to 62.2 ms on the updated code. Two of three trials exceeded the target in each group. All six second switches took less than 50 ms. Three further runs on the working trees gave a first-switch median of 59.6 ms. Treat this as a separate unresolved cost.

#### Panel reveal and Python completions

On a return to an evicted tab, the first render now covers the viewport and one extra tile on each side. The first native scroll restores the normal margin, and an idle editor grows its reserve gradually. With 18 documents, three side-panel views and project find, the final Windows run of `lem perf panels --check` reported 46.6 ms and 34.2 ms for the first two transitions and zero notebook scroll drift. This is a single passing run. The earlier variation warrants repeating it on the target machine.

For Python, repeat the 12000-row `--suggestions --samples` trial with a document-symbol lookup pending when typing starts. A warm symbol tree can hide the cost. In a paired diagnostic with Basedpyright, the original cursor observer requested a fresh document outline for each of the 24 keys. The revised observer waited for the registry's settled invalidation. The server still received all 24 incremental text changes. Input-to-layout p95 was 17.76 ms originally and 9.12 ms with the revised observer. This isolates the pending-symbol case and does not guarantee a maximum latency for other providers.

#### Package styles

Separate checks isolated package work.

- In a dense view with 168 rows, toggling a command context such as `autocomplete-active` or `hover-active` triggered 8736 calls to `getComputedStyle` when checking text shaping. The editor now checks live selectors on dense rows and skips those reads when the class is unused. It also checks both boundaries of `@scope` so opening a PDF with an unrelated scoped stylesheet no longer forces the full pass on selection changes. Adding a custom rule that recolors tokens restored all 8736 reads.
- In a Git patch fixture with three gutters of 168 rows, moving focus between the patch and an outside button recalculated 507 elements originally and six after putting the selected-line class first. Selected colors agreed in both states. In Color Picker, moving the opaque gradient endpoint from the dialog to its alpha input lowered the count from 36 to four during a hue change.
- With the pointer over a token in the dense document, switching the Hyperclick class and reading the cursor took about 82 ms originally and 2.8–2.9 ms with a stable text cursor on unhovered rows. Chromium recalculated 9417–9473 and 233–234 elements respectively. A separate Alt press, pointer movement and release verified the cursor and link decoration.
- Color Inline published 3000 background markers on a connected view with a stub decoration sink. The measurement ended at the first correct computed background color. Two warmups preceded seven samples per pass. The original implementation created 3000 stylesheets. The updated view created one sheet and shared rules by exact color. With eight colors, median time fell from 198–201 ms to 0.73–0.93 ms. With 3000 different colors, it fell from 206 ms to 7.39–7.47 ms. Changing one of those distinct colors took 2.96–3.01 ms originally and 1.22–1.24 ms after the change. The measurement excludes scanning, editor decoration projection and paint.

### Counting repeated work in the renderer

These diagnostics used a focused Windows development window with 253 active packages, One Day themes, Electron 45.8.2 and a 6.07 ms idle frame interval. The editor measured 724 × 1276 CSS pixels with wrapping disabled. The two runs included other changes to the development fleet. Use the counts to check which work was avoided. Wall times from a single pair cannot isolate the effect of one commit.

| Workload                                                              | Counted operation                         | Before | After |
| --------------------------------------------------------------------- | ----------------------------------------- | -----: | ----: |
| Type 36 characters on one line with 168 rows mounted                  | Rows passed to `updateTileLineNumbers`    |   6216 |     0 |
| Move the caret vertically 36 times through 15 rows                    | Rows passed to `updateTileLineNumbers`    |   6048 |   252 |
| Deliver 36 layout resize completions to each of 18 tabs               | Width and height reads on hidden editors  |   1152 |     0 |
| Toggle a pane class 14 times with six hidden items of 350 rows each   | Computed style reads on those hidden rows |  29400 |     0 |
| Move and clear a two-row selection over 6000 CSS colors for 48 frames | Calls to `selectionIntersectsBufferRange` | 288000 |   128 |

The gutter still positioned tiles on each update. Its row counts include checks that produced no DOM writes. For scrollbars, insert a nested scrolling element while its owner is hidden. Verify the controller appears when that item becomes visible and the existing ports retain their offsets.

In the color test, alternate between two adjacent, non-overlapping pairs of rows and then clear the selection. Median / p95 / maximum time in the selection pass fell from 3.205 / 5.435 / 10.600 ms to 0.040 / 0.075 / 0.080 ms. Frame intervals were 18.19 / 24.28 / 30.30 ms and 6.09 / 12.20 / 18.21 ms respectively, with 84 and 25 estimated missed callbacks. The separate `lem perf color-selection` benchmark uses overlapping pairs, checks the resulting decoration classes each frame and measures the package pass independently of paint.

### Accessibility during line resizing

Use an isolated Electron window with the same theme, font, zoom, wrapping and package set for each run. To exercise native accessibility even without a connected screen reader, pass `--force-renderer-accessibility` to that test process only. Leave system accessibility preferences alone. Allow the initial document and syntax to settle and record the number of mounted rows and syntax spans.

Generate 2,400 JavaScript rows, each declaring an object with a numbered identifier, a string and an array of 28 integers. Disable wrapping in the fixture and type 18 letters into the identifier on row 1,201 so each insertion extends the widest row. Repeat with a longer line at the end of the document to hold the layout width fixed. Compare plain text with the same contents. Measure idle, typing and wheel reversal separately.

In a Chromium trace with the `accessibility` category, inspect `LocalFrameView::RunAccessibilitySteps` and its nested `SerializeLifecycleStage` on the renderer thread. On the browser thread check `BrowserAccessibilityManager::OnAccessibilityEvents` and, on Windows, `NotifyWinEvent`. Nested times overlap. Record keyboard input delay, event handling and presentation delay separately. A slow accessibility update alone cannot establish the cause of an individual interaction delay.

The outer line must still cover the full scroll width for decorations. Its first span keeps the intrinsic text width so changing the widest line does not reflow the text in unrelated rows. Compare accessible text, roles and focus in a separate run, including empty lines, trailing spaces, tabs, combining characters and bidirectional text. Check caret hit testing and the horizontal range after growing and shrinking the widest row.

## Workspace navigation

Run `npm run benchmark:navigation` from the editor repository with installed dependencies. The benchmark loads the bundled One Night appearance and tab bar in Electron. It opens six independent 60,000-line text editors at different scroll positions and adds same-named pane items to reach 180 and 600 tabs. Each size exercises 60 switches with production frame scheduling, alternating dock changes and scrolling. It checks the current model, tab, visible text, row and retained scroll position on the first frame and again after each six switches.

Each `WORKSPACE_NAVIGATION` record contains tab insertion time, synchronous activation time, the interval between animation callbacks and the elapsed time until the first callback has validated every visible line and both dock masks. Each size contributes 60 activation and readiness samples and 70 frame intervals, including a second inspection after each six switches. The two counters for intervals and handlers over one thirtieth of a second use unrounded samples. These measurements describe renderer scheduling and cannot establish when a display presented a pixel. Compare fresh processes on the same display and machine, keep the same dimensions and theme, and retain the editor and bundled dependency revisions alongside the output.

The [panel navigation workload](../benchmark/panel-navigation.test.js) needs nine sibling package checkouts with installed dependencies. Set `LUMINE_TEST_PACKAGES` to `tabs wrap-guide tree-view metadata status-bar search-panel navigation-panel git-panel jupyter-view` and run `node script/test-renderer.js benchmark/panel-navigation.test.js` in an isolated profile. In a complete maintenance workspace, `lem perf panels` provides the package list and profile. The test verifies each resolved path. It creates a temporary Git repository, 18 JavaScript files of 1200 lines each and a 120-cell notebook. It switches files, swaps the right dock between Git, Navigation and Metadata, opens and closes project find, checks that the current headings arrive, narrows the tab strip by opening Tree View and checks the active notebook line and scroll anchor on six returns. The notebook has no outputs and never starts a kernel. The heading times include the wait for the text to appear in the panel.

Panel navigation uses the production Git worker even under the renderer test harness. It records `firstReadyMs` and `secondReadyMs` separately to expose first-use stalls that can disappear in a percentile. Both actions still contribute to `readyP95Ms` and `readyMaxMs`. The timer includes the synchronous commands and the first validation of the editor and panels. There is no extra warmup between opening the views and switching documents.

#### Switching with a populated Git panel

The [panel reveal benchmark](../benchmark/panel-reveal.test.js) waits for 600 untracked files to appear. It supplies a repository-local identity and signals window restoration in the spec environment. It uses the real Git worker and change list. Run it in a fresh test profile from the editor checkout, with these sibling checkouts installed.

```powershell
Remove-Item Env:CI -ErrorAction SilentlyContinue
Remove-Item Env:LUMINE_DISABLE_WINDOW_STATE_PERSISTENCE -ErrorAction SilentlyContinue
$env:LUMINE_TEST_PACKAGES = "tabs wrap-guide tree-view metadata status-bar search-panel navigation-panel git-panel"
node script/test-renderer.js benchmark/panel-reveal.test.js
```

The run alternates Git, Navigation and Metadata across 18 scrolled JavaScript files. Every fourth switch reopens project find. On both animation callbacks it checks the active tab and input, the document and gutter, the selected change in Git and the search fields. Their positions must agree across the two callbacks. The `REVEAL` record includes the first transition, all 36 samples, the measured frame interval and estimated missed callbacks. Each sample separates synchronous search, dock and document activation times from elapsed time through the first correct layout. Compare this workload separately from `lem perf panels`, which also exercises notebook returns and can encounter Git during startup.

### Tab history

Run `node script/test-renderer.js benchmark/pane-history.test.js` to measure a detached pane model. The [144 timing records](../benchmark/results/pane-history-2026-12-27.csv) cover 60, 600, 2400 and 10000 items. Four fresh Electron processes ran in A B B A order on Windows with Electron 45.8.2 and Node 24.24.0. Both copies used core `8b0b10f38b` and the same dependencies. B changed only the pane model to rebuild the saved order directly, use its existing identity index when filtering a batch and defer insertion work until a tab needs adding. Each process warmed up once per size and retained nine samples.

With 10000 items, median time to rebuild recent-item history fell from 5.45 to 0.45 ms. Filtering a batch containing the same items in a different order fell from 5.25 to 0.20 ms. A burst of 360 activations among the last 12 items went from 0.90 to 0.50 ms and stopped consulting the insertion index. The timing includes the lookup counter. Smaller samples approached the timer resolution. The model checks cover ordering, item identity, duplicate filtering and active-item events. Use the mounted workloads above for layout and visible response.

## Display performance benchmarks

The editor repository provides `npm run benchmark:display` for display mapping, decoration queries, long-line edits and scrolling. Freeze the baseline before changing production code. The runner copies tracked and untracked editor sources into the output directory. Use that same directory for the comparison.

Each renderer gets a fresh profile with the test packages declared by its own revision. The runner resolves siblings from the workspace containing the benchmark launcher, even when the baseline lives in a separate directory. Keep that workspace and installed dependencies fixed across both phases. Check that the older revision's test packages remain available.

```sh
npm run benchmark:display -- --phase baseline --profile quick --output <temporary-directory>/display-legacy/my-run
npm run benchmark:display -- --compare --profile release --output <temporary-directory>/display-legacy/my-run
```

The release comparison alternates baseline and candidate in three A–B–B–A blocks, giving six fresh processes per variant, five warmups and thirty measured samples per case. Run it on the same machine with fixed editor dimensions and font settings, after builds and other test processes finish. Raw samples, runtime and source metadata, semantic checksums, medians, p95 and bootstrap confidence intervals remain in the output directory; generated reports are not committed.

Measure the complete operation rather than the index lookup alone: packed mapping still pays for JavaScript clipping and result allocation, and cached markers can be cheaper than a batch. Geometry reuse applies to short ASCII identifier replacements that preserve layout; parser highlighting events may invalidate a larger range afterwards. The component-update measurements report synchronous CPU and DOM work, not the time a frame is presented on screen.

### Recorded legacy display comparison

The September 30, 2026 comparison used Windows x64, Electron 44.5.0 and Node 24.21.0. A full 278-case release comparison covered six fresh processes per variant and 180 measured samples per case. A subsequent cached-decoration allocation cleanup received a separate 22-case comparison with the same process and sample counts; the original full results and intermediate control confirmations were retained. All comparisons matched their output checksums.

| Operation                                                       | Legacy median | Candidate median | Improvement |
| --------------------------------------------------------------- | ------------: | ---------------: | ----------: |
| Uncached decoration query, 256 endpoints with wrap              |        1.3 ms |           0.7 ms |         46% |
| Uncached decoration query, 5000 endpoints with wrap             |       33.0 ms |          14.5 ms |         56% |
| Uncached decoration query, 5000 endpoints with folds            |       42.6 ms |          15.5 ms |         64% |
| Replacement to component update, 250k-character plain-text line |        3.5 ms |           1.0 ms |         71% |
| Replacement to component update, 1M-character plain-text line   |        8.2 ms |           1.9 ms |         77% |

The decoration rows come from the final focused comparison; the replacement rows come from the full comparison, whose geometry implementation and native addon remained unchanged by the later collector cleanup. The final 22 cases had no median or p95 regression exceeding both 5% and 0.5 ms. The broad comparison initially had uncertain control regressions, which prompted isolated confirmations and a cleanup that avoids allocating unused batch structures for cached-only decorations.

These measurements apply to Superstring commit `57a49a92f51b088642a130d03bed70598906887d` and editor commit `87a2c435304f8064bdf6c94523952fa814fc45ae`. They are examples of the tested workloads, not an estimate of whole-editor speedup.

## Injection routing benchmarks

The focused `npm run benchmark:injection-routing` benchmark separates buffer-change routing, synchronous editing and the complete edit-to-syntax-settled interval. It uses 500 and 5000 independent WASM injections, with edits before, inside and after them, plus a length-changing control. Freeze the source before changing it, then compare against that snapshot:

```sh
npm run benchmark:display -- --freeze --output <temporary-directory>/injection-routing/before
npm run benchmark:injection-routing -- --compare --profile release --baseline <temporary-directory>/injection-routing/before/baseline/lumine --output <temporary-directory>/injection-routing/comparison
```

The release comparison uses three A–B–B–A blocks, six fresh processes per variant, five warmups and thirty measured edits per case. Parser, tree-edit and injection discovery/reconciliation counters come from a separate diagnostic pass, not the timing loop. Semantic SHA256 checks cover the complete trees, included ranges and highlight boundaries after the final measured edit and diagnostic edit; they do not replace the functional suite. Runtime versions, loaded module/addon hashes and grammar/query hashes accompany the raw samples. `--electron <executable>` selects a separately provisioned runtime, and `--power-profile <description>` records the measured environment.

An equal-extent edit strictly before an injection can skip its tree edit only when both its owner and all known content ranges follow the edit. Boundary touches, coordinate shifts and unknown ranges keep the full update path. The root still parses and reconciles injection topology. This is a small legacy optimization, not a replacement parser or worker system.

### Recorded injection routing comparison

The September 30, 2026 final comparison used Electron 44.5.1 on Windows x64, with six fresh processes per variant and 180 measured edits per case. The baseline was editor commit `99d1dee32dffb251adf969cbea4fe77c362408d0`; the candidate was `335e8d733b2c69054c4c1d3682b65ac8178eca26`, including the fold-cache compatibility correction. Both sources were frozen separately from concurrent workspace edits. All eight cases matched their complete-tree/range/highlight checksums. Another Electron validation process was active on the machine, so these are paired results under that recorded background load, not a quiet-machine absolute latency gate.

| Case                                                  | Routing before | Routing after | Complete edit before | Complete edit after |
| ----------------------------------------------------- | -------------: | ------------: | -------------------: | ------------------: |
| 500 injections, equal-extent replacement before them  |        1.96 ms |       0.77 ms |              6.07 ms |             4.87 ms |
| 5000 injections, equal-extent replacement before them |       30.12 ms |      11.23 ms |             89.27 ms |            66.04 ms |
| 5000 injections, replacement inside the first one     |       30.00 ms |      11.60 ms |             93.03 ms |            71.06 ms |

Leading replacements reduced child `handleTextChange`/`tree.edit` calls from 500 or 5000 to zero. An internal replacement routed to one child instead of all following children; both backends still parsed that one child. Neither backend parsed unchanged children for the leading edit, so this is routing/tree-edit savings, not newly introduced parser reuse. Fold predicates can inspect text outside a child's included ranges, so the shortcut still resets its fold cache; a same-row prefix regression is tested with both WASM and native runtimes. The 5000-layer leading routing ratio's bootstrap 95% interval was approximately 0.33–0.43; the complete edit improved by about 26%, not 63%. Ordinary insertion and deletion shift later coordinates and do not qualify for this shortcut.

The final trailing and length-changing controls showed no median/p95 regression exceeding both 5% and 0.5 ms in any measured phase. The earlier candidate's broad run had one routing p95 increase from 9.06 to 9.94 ms while its complete-operation p95 improved. Its separate six-process-per-variant trailing-only confirmation gave routing median 7.05 → 6.95 ms and p95 9.77 → 7.82 ms, consistent with an unchanged path and timing variability. These observations are retained, not substituted into the final results. The final fold-cache results form a separate series from the earlier `release`, `trailing-control` and short `orientation` runs. Absolute timings differ between these separate series, which is another reason to compare each paired baseline/candidate rather than mixing runs.

## Marker edit profiling

The injection runner also supports `--suites injections,markers,representative`. The general-marker suite covers 1000 and 10000 markers with no, sparse and dense change listeners; the representative suite uses real HTML, Vue and IPython injection providers. Insert/delete controls accompany equal-extent replacements. Grammar assets and provider/helper source hashes must agree across the comparison. Private provider instances and temporary registrations are disposed without unloading a live package generation.

```sh
npm run benchmark:injection-routing -- --compare --profile release --suites injections,markers,representative --baseline <temporary-directory>/marker-splice/before/baseline/lumine --output <temporary-directory>/marker-splice/comparison
```

The separate diagnostic pass counts and measures native text mutation, marker-index splices, JavaScript layer splices, marker range reads, transaction events, parser entry and injection discovery/reconciliation. Nested instrumented spans have inclusive and exclusive durations; async parse wall time is not CPU time. Instrumentation changes the workload, so these spans identify profiling candidates rather than replacing the uninstrumented edit latency. Native methods are shadowed only on actual buffer/index instances, not on a second loaded addon or a non-configurable prototype.

The September 30, 2026 experiment tried a small native shortcut for equal-extent edits strictly outside a singleton marker index. It added no API or cache fields, but its six-process-per-variant comparison did not demonstrate a worthwhile complete-edit improvement: all complete-edit bootstrap intervals included a ratio of one. For 5000 injections, leading edits were 50.50 → 51.85 ms and trailing edits 49.98 → 49.68 ms. The experiment was removed from production; its boundary, enclosing-range, exclusive-marker, maximum-coordinate and randomized regression tests remain. The reported figures come from the full native-only release comparison.

An instrumented 5000-layer diagnostic observed approximately 5000 native splices and 10000 marker range reads, with about 18 ms and 14 ms of inclusive method time respectively. These include wrapper/conversion and instrumentation overhead, not just C++ tree work. Layer event emission was much smaller in that probe. This points toward measuring boundary/allocation costs before changing the index algorithm or adding a subsystem. It does not yet justify a particular batch API.

The profiling work also reproduced independent correctness issues. Fold predicates can read a suffix outside their injection, and cached `isFoldableAtRow` results can depend on a different row: skipped syntax edits now invalidate the relevant fold context and clear the boolean cache once when row contexts overlap or ranges are unknown. Known different-row contexts keep that cache. Streamed native regex matches across a split CRLF now use logical coordinates and advance correctly after a pending CR; native CLI failures on Windows stay in stderr/nonzero exit status instead of opening a runtime dialog. These are correctness changes, not claimed performance gains.

The follow-up 38-case comparison used six fresh processes per variant and 180 edits per case, including real 50-block HTML/Vue/IPython fixtures and 1000/10000 general markers. Representative equal-extent edit medians remained approximately 1.17 ms, 1.98 ms and 0.86 ms respectively. With 10000 markers, no-listener edits were about 0.04 ms, sparse-listener edits 0.20 ms and dense-listener edits 15.87 ms. Synthetic 5000-injection trailing routing increased from 7.09 to 8.31 ms after the necessary fold invalidation, while the complete operation changed from 48.86 to 49.74 ms. Some component p95 values fluctuated or crossed the diagnostic regression threshold; this series is not reported as a speedup or a universal no-regression result.

A separate dense-search control alternated six fresh Node processes per variant with 180 samples per case. Normalizing every LF endpoint initially added avoidable cost to edited buffers; the final correction clips only a leading LF whose CR context can come from another chunk. At 10000 rows, edited newline-search medians changed from 1.067 to 1.125 ms and edited word-search medians from 3.530 to 3.753 ms, with identical outputs and no median/p95 increase exceeding both 5% and 0.5 ms. These are correctness-overhead controls, not gains. The final source is Superstring `c622eaa57af0cd31a7689cb504390f1507fa99c9`; both the initial `search-control` and final `search-control-offset0` datasets remain beside the other artifacts.

### Packed marker transfer comparison

The next legacy optimization adds two small Superstring methods, not another engine: `splicePacked` returns sorted id/flag pairs or `null` instead of four JavaScript Sets, and `getRanges` reads requested marker ranges into one owned typed array. The editor uses the first in its existing marker-layer splice and the second for owner-range routing at 64 or more injections. Smaller routing loops and older addons retain the scalar path. The native indexing algorithm, parser, public marker objects, event order and history remain in place; `null` means no touched markers, not unchanged positions.

The September 30, 2026 release comparison froze editor `bb6cc2e7e40b8e725bdeb04f2c6ca44fe4b72faf` with Superstring `c622eaa57af0cd31a7689cb504390f1507fa99c9` as baseline. The candidate facade is editor `ebed843446032d47a0726e0d8d1ec673ae18d7bb`, using Superstring `fc960bed66d93d483e00113d6e83b5817a3cb0f3`; editor `67615d05a8e5f53d68a38a4097b61083758b23a8` pins that dependency and its build permission. Both benchmark addons were compiled in Release with Node 24.18.0 and the same Windows toolchain, then frozen independently of the live installation. The measurement used Electron 44.5.1, Ultimate Performance on AC, three A–B–B–A blocks, six fresh processes per variant, five warmups and 180 samples per case. No local build or test suite ran alongside the timed processes; a pre-existing validation window remained open. All 38 cases matched their semantic checksums.

| Case                                             | Complete edit before | Complete edit after | Median reduction |
| ------------------------------------------------ | -------------------: | ------------------: | ---------------: |
| 500 injections, leading equal-extent edit        |              5.07 ms |             3.01 ms |              41% |
| 5000 injections, leading equal-extent edit       |             72.67 ms |            44.10 ms |              39% |
| 5000 injections, edit inside the first injection |             78.80 ms |            45.67 ms |              42% |
| HTML, 50 blocks, leading equal-extent edit       |              2.14 ms |             1.83 ms |              15% |
| Vue, 50 blocks, leading equal-extent edit        |              3.76 ms |             3.10 ms |              18% |
| IPython, 50 blocks, leading equal-extent edit    |              1.67 ms |             0.92 ms |              45% |

For the 5000-injection leading edit, synchronous edit time fell from 49.35 to 18.62 ms and routing from 15.13 to 2.44 ms. Complete-edit p95 fell from 90.72 to 59.57 ms. Its complete-edit candidate/baseline bootstrap 95% interval was approximately 0.49–0.70, and its synchronous-edit interval 0.31–0.44. Leading, trailing, length-changing and internal edits all reduced complete-edit medians by 39–42% at 5000 injections. Several smaller HTML/Vue cases have intervals crossing one, so their median changes are observations, not proof of a universal speedup. These are edit/settlement timings, not physical frame-presentation latency.

Diagnostics still count 5003 native splices for the 5000-layer case: the optimization removes transfer/allocation work, not those calls. One batch replaces the 5000 owner-range reads in routing; about 5000 scalar reads elsewhere remain. Root/child tree-edit and parse counts agree with baseline. Separate short splice-only and range-only comparisons support that attribution but do not replace the full release result.

General-marker controls showed no median or p95 regression exceeding both 5% and 0.5 ms. However, the broad series recorded a 10000-marker dense-listener leading median of 31.19 → 32.50 ms, a 4.2% increase whose interval excluded one. A separate six-process-per-variant dense-listener confirmation did not reproduce it: leading medians were 16.05 → 15.97 ms, insertion 21.17 → 18.20 ms, and deletion 30.30 → 30.33 ms; all complete-edit intervals included one and p95 did not increase. Both datasets remain, rather than substituting the confirmation into the broad series. The absolute variation between series is another reason not to promise a gain for ordinary markers or combine unrelated timings.

The combined release run followed the exploratory `combined-quick`, `splice-only-quick` and `ranges-only-quick` runs and had a separate `dense-marker-confirmation` run. Exact addon/module hashes and frozen manifests identify each measured variant. Functional validation also covers invalidation strategies, boundary touches, null-result coordinate shifts, identity, undo/redo, serialization, reentrant/throwing listeners, Unicode/CRLF routing and both WASM/native grammar paths. This supports retaining the small boundary optimization; it does not reopen the document-engine migration.

The frozen Windows Release addon grew from 1144320 to 1146880 bytes, a 2560-byte increase, without new dependencies. Final integration pin `4d2b03f2b4dfd00d951de966293bc5b7599a556b` retains the measured production code and additionally pins git-diff `c7ae206c682a76f15f0969d823c7f0f6cb873219`. The first Windows CI run passed all editor/main-process specs but exposed a git-diff fixture cleanup race: an aborted promise could finish before its Git subprocess released the temporary working directory. The test-only correction drains owned work and awaits process `close`; deterministic string/Buffer-cwd regressions and all 40 installed package specs pass. The original failed run is retained, not retried or hidden. Separately, Superstring's pre-existing optional `test:threads` command references a missing file; native validation used the 122-spec Node suite and 53-case native suite, not that command.

## Scroll frame diagnostics

Run `node script/test-renderer.js benchmark/editor-scroll-frames.test.js` in the editor checkout. Set `LUMINE_SYNTAX_EXECUTION=worker` to include asynchronous syntax publication. The test drives 150 wheel events through a mounted 18,000-line JavaScript editor and reverses direction after 90 frames. It fails on missing viewport coverage or a missing direction change.

`EDITOR_SCROLL_FRAMES` records animation callback intervals, synchronous wheel dispatch durations, intervals above 20 ms, movement and gaps. Compare samples with the same renderer, syntax mode, display refresh rate and machine load. The intervals measure scheduling in the renderer. Use the capture procedure below to inspect rendered frames.

## Captured-frame diagnostics

Run captures on an available desktop. Both the presentation benchmark and the multicursor capture wait for normal window activation. They reject a hidden or unfocused window without raising it above other applications. Calibration spans at least 40 animation callbacks and normally 600 ms so a high refresh rate still leaves enough time to observe the capture stream. A failed presentation run records the window and content focus separately in `windowAtFailure`. Both captures wait for the native window to close. A teardown error fails the run even when all samples passed.

`npm run benchmark:presentation` drives a real visible, focused editor window through main-process `sendInputEvent`. It covers typing, benchmark-payload paste, undo and scrolling, plus HTML, Vue and IPython injections. A rendered pixel marker identifies the input revision after the editor DOM acknowledges the expected change, rejecting unrelated cursor frames and stale captures. The default run collects one hundred interactions per case and keeps failures, warmups and raw samples in its output directory.

```sh
npm run benchmark:presentation -- --samples 100 --output <temporary-directory>/editor-presentation/my-run
```

Treat its latency as input-to-subscription-observed captured frame, not physical monitor scanout or the earliest presented frame. Electron 44.5.1 limits `beginFrameSubscription` to thirty captures per second and returns dirty crops in physical pixels; see the [Electron implementation](https://github.com/electron/electron/blob/v44.5.1/shell/browser/api/frame_subscriber.cc). Capture cadence cannot establish a 16.7 ms or 8.33 ms frame deadline or count missed monitor frames. A precise presentation gate requires a separate presentation-feedback/trace measurement.

The report separates captured-frame latency from instrumented component/editor method durations collected until settling; those method durations are not total renderer CPU, may overlap and exclude asynchronous parser work outside the wrappers. Syntax settles between samples, but the first captured frame does not prove syntax-correct paint. Paste uses an editor-scoped in-memory payload after native command dispatch, leaving the user's clipboard untouched and excluding clipboard transfer/providers. Smooth-scroll animation drains between samples, and the no-op control must not acknowledge or capture a changed revision. Font, viewport, DPI, packages, grammar assets and loaded addons are recorded. Do not run builds or other benchmarks concurrently, and do not reuse an output directory.

The first diagnostic series collected 1400 measured actions and 100 no-op controls on a 120 Hz Windows monitor, with zero failed interactions and zero observed long tasks. Plain-text typing had an input-to-capture median/p95 of 17.88/18.98 ms; the fixed 720-character paste into a reset 2000-line fixture had 101.58/114.67 ms. The paste's DOM acknowledgement reached the main process after a median of 13.09 ms, with another 88.27 ms to the accepted capture; those independently summarized phases must not be mistaken for physical presentation latency. This illustrates why captured-frame timing cannot substitute for editor CPU or a monitor-frame deadline. That series used the original renderer method timer; later high-resolution method timing, summary metadata and orderly teardown received a separate smoke run, not a second 1400-action run.
