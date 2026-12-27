# Continuous typing in nested languages

The [embedded input benchmark](../benchmark/embedded-input-benchmark.test.js) exercises a real editor and its syntax worker in Electron. The HTML document contains 300 scripts with tagged CSS templates. The Markdown document wraps each HTML block in its own fence. Each trial starts inside the middle script. A second IPython document stays open on the same worker.

## Comparison

Both variants use the editor source at `0686a46d2cc411978676be20926ce76bd09f0d04` with the same installed dependencies. Variant B uses the runtime from that exact archive. Variant A restores five files from `856e2fac29867914f772acf7dddb6ad0160c6563` and two from `4d00e2949c5e02ecd3a6cef9c7d8805e7dc9e58c`. This holds parallel changes to startup, the editor view and the parser fixed, including the checkpoint replay correction in `16295069f4`. The two variants share the deletion fix and source ordering of reconstructed markers. The comparison measures the combined effect of the remaining changes.

| Baseline revision | Restored files relative to the editor root                                                                                                                                                                               |
| ----------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `856e2fac29`      | `src/editor/operations/prepared-indent.js`, `src/editor/operations/indentation/publication.js`, `src/syntax/tree-sitter/tree-reuse.js`, `src/syntax/tree-sitter/injection-candidates.js`, `src/syntax/worker/service.js` |
| `4d00e2949c`      | `src/syntax/tree-sitter/injection-population.js`, `src/syntax/tree-sitter/language-layer.js`                                                                                                                             |

The [benchmark instructions](syntax-worker.md#continuous-input-and-lifetime-benchmarks) give the configuration. The run order was A, B, B, A on one Windows machine using Electron 45.8.2 and Node 24.24.0. Each process had a fresh profile, one warmup and five measured trials per case. The same benchmark from the workspace at `41710544dc` ran against both archives so optional spec packages resolved from sibling repositories. The runner verified the shared worker backend, the fixture text and the expected publication order. Measurements exclude warmup. Tables use milliseconds, the mean of the middle two samples for even-sized medians and nearest ranks for tail percentiles.

## Paced input

Each trial schedules Enter followed by the twelve characters of `sample_value` at 16 ms intervals through `dispatchTextInput`. This is a stress test. The timer never waits for a preceding edit or for syntax to settle. Queue wait ends at command invocation. Publication ends at the buffer change event. Visible text ends at the first verified layout of the edited line containing that character, including a later prefix when several keys appear together. The clock starts on actual arrival in the renderer. These measurements exclude the OS input path and compositor presentation.

Each language has 130 measured events per variant, drawn from ten bursts. The 99th percentile is the second slowest event, and adjacent events in a burst share backlog. Treat these percentiles as local observations. After timing, the benchmark checked every published text snapshot, the final cursor position, full undo and redo, and restoration of the original source.

| Document | Metric       | A median | B median | A p95 | B p95 | A p99 | B p99 |
| -------- | ------------ | -------: | -------: | ----: | ----: | ----: | ----: |
| HTML     | Queue wait   |   136.25 |    24.70 | 360.5 |  75.4 | 474.6 |  80.9 |
| HTML     | Publication  |   177.30 |    47.20 | 413.2 |  94.8 | 529.0 | 105.5 |
| HTML     | Visible text |   181.80 |    55.65 | 427.1 | 107.5 | 531.9 | 110.1 |
| Markdown | Queue wait   |   168.00 |    38.10 | 415.7 | 101.6 | 514.9 | 119.7 |
| Markdown | Publication  |   209.85 |    60.80 | 465.1 | 129.0 | 567.7 | 142.3 |
| Markdown | Visible text |   219.30 |    64.75 | 472.9 | 132.2 | 578.0 | 144.5 |

The largest remaining delay is in the queue. At this input rate the worker still falls behind. In HTML, five of 130 events in B shared a subsequent layout. Every other event in both documents received its own verified layout. All events are included above. Arrival delay at p95 was at most 1.9 ms in every pooled group.

There was substantial variation between processes. The individual p95 visible-text delays in run order were 427.1, 108.4, 91.4 and 403.8 ms for HTML, and 380.2, 140.7, 108.5 and 518.7 ms for Markdown. Both B processes reduced the tail relative to both A processes in these fixtures.

| Median from start of burst | HTML A | HTML B | Markdown A | Markdown B |
| -------------------------- | -----: | -----: | ---------: | ---------: |
| Final visible line         | 578.20 | 286.85 |     640.50 |     312.50 |
| Grammar settlement         | 610.75 | 306.10 |     670.75 |     325.40 |

## Single and queued commands

The same processes exercised a single Enter and an Enter followed immediately by a single `insertText("work()")` call. These are command timings. Each trial checked the exact text of every publication and undid each command independently.

| Median publication              | HTML A | HTML B | Markdown A | Markdown B |
| ------------------------------- | -----: | -----: | ---------: | ---------: |
| Single Enter                    |  18.70 |  14.90 |      11.25 |      11.30 |
| First change of the queued pair |  18.40 |  20.65 |      12.60 |      14.30 |
| Final change of the queued pair |  91.10 |  51.15 |      75.30 |      43.20 |

The first publication of the queued pair took slightly longer in both fixtures, even though the pair finished sooner. A single Enter in Markdown was essentially unchanged.

The [timing samples](../benchmark/results/continuous-input-2026-12-27.csv) retain all four runs. Each time is relative to the start of its trial. For paced input, subtract `arrival_ms` from `invoked_ms`, `publication_ms` or `visible_text_ms` to reproduce each delay. Key 1 is Enter and keys 2 through 13 append the identifier. A missing `layout_ms` means the next recorded line included that edit. For single and queued commands, `layout_ms` measures an explicit synchronous component update. Settlement is recorded once per trial.

The HTML fixture has 3301 rows and 37800 bytes with SHA-256 `eda6e91f6510e34993581e128e6e8f3c9bc84931200bd9b816cd4bdf2cae8196`. The Markdown fixture has 4201 rows and 41700 bytes with SHA-256 `7221b5565bb5d6e0628973259c801c693cb944193df6ae511351f21262f6da12`.

## Why these paths changed

- After a single-packet edit is posted, the renderer can enqueue a bounded private indentation request for that revision while the edit acknowledgement is in transit. Publication still requires a successful edit acknowledgement and a reply for the current revision and generation. An intervening edit, mirror change or stream disables the shortcut.
- The worker yields between batches of unchanged embedded trees. It can reuse child ownership for verified contiguous inputs after a disjoint shift. A targeted test edits the suffix twice after 20 scripts and verifies that the 40 parent scans are avoided. Dynamic callbacks that can inspect surrounding text retain their discovery path.
- Edited-row discovery now uses the same successful local query for both the indentation check and independent owners. The HTML and Markdown tests observe one query per affected window. An IPython correction still queries the whole root to account for other cells.
- Drafts install fold markers in one batch and reconcile by occurrence. Coincident folds keep their separate identities across publication. The nested-language workload has no folds, so it cannot quantify this change.

## Correctness checks

Deleting characters can restore an embedded language without changing the enclosing node types. A zero-width edit now inspects both sides of the join. Tests compare restored CSS tags and Markdown Python fences with a fresh parse. A second fix puts combined members back in source order after undo, even when the first marker was recreated last. Tests check the parser, marker lookup and saved snapshot after a CRLF shift.

An isolated archive of `0686a46d2c` passed 3162 unit tests. The fleet input audit with `lem` at `1b33737c31494d61b7fa149cfdf000f55def1ce4` passed all 329 tests. It ran 164 cases through both inline syntax and the worker across 121 grammar definitions. The source fingerprint was `5e44d9c24ad1bb3cd848ebe0e13b029a8186bd2ecba2314f4229673a91b3f03b` both before and after the audit.

A separate local differential check applied 2400 insertions to eight synthetic documents, including incomplete HTML, JavaScript, Markdown, Python and IPython. It compared each result with parsing the new source from scratch, then reversed the insertion and compared with the original. Every comparison agreed on grammar, owner bounds, syntax tree representation, root text and included source coverage. For the coverage comparison, adjacent intervals were merged and unbounded ends were clipped to the source length.

## Syntax session lifetime

The [lifetime probe](../benchmark/syntax-input-lifetime.js) ran in Node 24.24.0 with `--expose-gc` and the same syntax implementation as B. One host opened 1000 HTML documents in sequence. Each contained eight JavaScript blocks with embedded CSS. Each cycle shifted the blocks, settled the document and prepared a private newline. Alternate cycles also cancelled an extra request or started an unfinished fork that a parent edit or close had to release.

At each 25-document checkpoint the probe waited through four event-loop turns and explicitly requested garbage collection. It checked the session table, input barrier, configuration jobs and previews. Across 40 checkpoints no observed buffer, mode, root tree, sampled child tree, child marker or injection marker layer remained accessible through its weak reference. The probe observed 1000 parent buffers and 1500 private buffers, including 500 unfinished forks.

| Documents closed | JS heap used (MiB) | Process RSS (MiB) | WASM capacity (MiB) |
| ---------------: | -----------------: | ----------------: | ------------------: |
|               25 |              17.28 |            100.40 |                  32 |
|              250 |              20.48 |            161.32 |                  32 |
|              500 |              20.60 |            162.48 |                  32 |
|              750 |              20.60 |            162.70 |                  32 |
|             1000 |              20.72 |            163.62 |                  32 |

The process retained allocated memory after the sampled objects were collected. These measurements cover the Node host with explicit garbage collection. They do not establish renderer, package or long-running process memory bounds. WASM capacity measures reserved linear memory.
