# Worker storage for wide Git patches

## Decision

Keep the original immutable fragments for independent descending replacements in a syntax worker and share them between storage and the applied-change journal. This avoids extracting and indexing the same text twice. The buffer verifies that the source snapshot still matches after observers run. Row shifts, shared rows and identity changes keep the general storage path. The syntax protocol and the renderer are unchanged.

In the main comparison, grammar settlement took 4.6%, 6.4% and 8.4% less time for wide context, wide changed lines and the longest context respectively. The worker host diagnostic took 20.9% less time, with about the same retained heap. The first frame for wide changed lines took 9.65 ms longer in separate processes. Within a single process this difference changed direction, with the frame arriving 1.75 ms sooner. Treat the frame effect as inconclusive.

## Measurement

Windows, Node 24.24.0 and Electron 45.8.2 were used with clean archived sources. Each measured process had its own profile in the exclusive workspace queue. We used the [same Git Panel fixture and frame checks](git-patch-wrapped-2026-12-28.md) at Git Panel `c90c404d88cff00e16d2025e817611920536050c`, with 2,400 pairs unless noted. The renderer loaded the sibling Plain Text grammar explicitly and checked its active policy. The bundled dependency pin still refers to the earlier grammar.

The [872 raw observations](../benchmark/results/git-patch-worker-2026-12-28.csv) separate renderer runs, worker host diagnostics and the within-process check. Durations are medians in milliseconds. Each renderer refresh starts with repository notification. The visible frame and grammar settlement are measured from that start and overlap. The 816 renderer refreshes use the model and publication checks from Git Panel. The publication interval begins when the model is ready. The send interval covers requests from the worker client through acknowledgement, including execution on the worker. Run maximum frame gaps are repeated across all refreshes from the same process.

| Variant | Sources                                                                                                                                                                                                                                  |
| ------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| O       | Control using the six Core runtime files from `565e276f4b650ecbd70f4d1b29ef359b177bd7ff` listed in the [previous report](git-patch-wrapped-2026-12-28.md) and Plain Text `5ca341bb7193f354f2727829bf1e55f1e4a91007` over the common base |
| A       | Core `6454de2527fad8810fec01b82430d3cfd9cbcaea` and Plain Text `9a2454a7eb72d0cac681be625b852ad96ec58464`                                                                                                                                |
| B       | Experiment on A rebuilding each removed and inserted piece from strings during planning, then sharing pieces with the journal and storage                                                                                                |
| C       | A with the two runtime changes in Core `631ec8f71d33004ab3c80bc0c6232a0cb1c2d2e0`, in `src/buffer/edits/independent-edits.js` and `src/buffer/text-store.js`                                                                             |

## End-to-end results

Each renderer alternated five sparse refreshes with five dense refreshes. The last dense refresh increased the numeric suffix width. The main wrapped fixtures used four processes per variant in balanced eight-process sequences, either ABBA BAAB or its reverse with the candidate in place of B. The 550-character fixture used two per variant for B and four per variant for C. Short and unwrapped controls used two per variant. Each series has its own A measurements.

| Comparison | Fixture              | Dense samples per variant | Send to acknowledgement |           Frame |   Grammar ready | Sparse grammar ready |
| ---------- | -------------------- | ------------------------: | ----------------------: | --------------: | --------------: | -------------------: |
| A → B      | Wide context         |                        20 |           93.00 → 89.45 | 131.00 → 138.20 | 234.35 → 244.80 |        65.45 → 72.20 |
| A → B      | Wide changed lines   |                        20 |           86.80 → 73.50 | 100.00 → 102.30 | 193.15 → 197.35 |        45.30 → 48.40 |
| A → B      | 550 extra characters |                        10 |           84.00 → 71.20 | 127.25 → 129.65 | 223.05 → 238.60 |        70.20 → 68.50 |
| A → B      | 120 pairs            |                        10 |           10.65 → 11.75 |   33.65 → 34.25 |   33.40 → 41.65 |          7.50 → 9.60 |
| A → B      | Inline, wrapping     |                        10 |                       — | 103.35 → 105.35 | 108.40 → 112.00 |        56.00 → 57.10 |
| A → B      | Inline, wrap off     |                        10 |                       — | 105.95 → 104.60 | 109.95 → 107.35 |        61.70 → 55.45 |
| A → C      | Wide context         |                        20 |           87.10 → 66.60 | 113.40 → 111.20 | 206.30 → 196.80 |        55.85 → 52.10 |
| A → C      | Wide changed lines   |                        20 |           96.35 → 79.00 | 105.45 → 115.10 | 213.75 → 200.05 |        48.00 → 47.60 |
| A → C      | 550 extra characters |                        20 |           87.95 → 70.90 | 135.55 → 128.00 | 234.85 → 215.15 |        72.15 → 73.45 |
| A → C      | 120 pairs            |                        10 |           10.30 → 10.25 |   33.55 → 33.80 |   35.25 → 34.45 |          8.00 → 7.50 |
| A → C      | Inline, wrap off     |                        10 |                       — | 106.05 → 105.50 | 109.05 → 109.00 |        55.00 → 62.05 |

The earlier first-frame slowdown without wrapping did not consistently reproduce for dense changes. Repeating O versus A over 20 samples per variant gave 133.85 → 128.85 ms for the frame and 163.80 → 140.40 ms for grammar settlement. Sparse frame time increased from 63.65 to 74.80 ms. Median dense frame times across individual processes ranged from 106.6 to 166.3 ms. This spread limits conclusions from small differences.

## Worker cost and memory

The Node diagnostic applies a prepared 19-packet revision in an initially empty mirror loaded with a 580,049-unit patch. Each independent process warms up three times and records seven dense commits. Four processes per comparison use ABBA or CAAC order. Validation covers descending offsets and conversion to ranges. Planning covers entry to the independent batch through the start of storage preparation. Preparation constructs the new snapshot. Storage commit updates dirty state and indexes. The total includes event publication. These diagnostics exclude renderer work, packet delivery and parsing.

| Experiment | Path | Validation | Planning | Storage preparation | Storage commit | Total | Before GC (MB) | After GC (MB) |
| ---------- | ---- | ---------: | -------: | ------------------: | -------------: | ----: | -------------: | ------------: |
| A → B      | A    |       6.05 |     4.33 |               13.98 |           0.04 | 41.31 |          50.43 |          7.32 |
| A → B      | B    |       1.88 |     8.39 |                3.55 |           0.04 | 29.96 |          30.21 |          7.88 |
| A → C      | C    |       6.24 |     5.40 |                3.33 |           0.04 | 31.19 |          35.10 |          7.30 |
| A → C      | A    |       5.93 |     4.16 |               13.38 |           0.04 | 39.42 |          50.44 |          7.32 |

Heap deltas are changes in V8 heap usage while the buffer is alive, relative to a collection before the commit. The first reading precedes explicit collection and the second follows it. Neither measures peak RSS. A and B used 7.32 and 7.88 MB after collection in their comparison. B improved isolated commit time but took longer to reach complete syntax on all three wide worker fixtures, so it was discarded.

For C, storage preparation took 3.33 ms compared with 13.38 ms in A. The additional validation and planning cost was 1.55 ms when comparing the sums of phase medians. The 56 diagnostic samples use decimal MB in the table and bytes in the CSV.

## Within-process check

An instrumented copy of C enabled and disabled reuse only at the mirror storage branch. Two processes per fixture alternated dense commits in ACCACAAC and CAACACCA order, including the width change at the fifth dense update. Sparse refreshes between them used the common path. The probe checked which branch ran and timed the receiving host directly. This comparison holds the process and renderer implementation constant. It supplements the independent uninstrumented runtime comparisons above.

| Fixture              | Dense samples per branch | Host commit A → C | Send to acknowledgement A → C |     Frame A → C | Grammar ready A → C |
| -------------------- | -----------------------: | ----------------: | ----------------------------: | --------------: | ------------------: |
| Wide context         |                        8 |     77.90 → 72.50 |                 85.35 → 80.25 | 117.45 → 117.10 |     216.55 → 203.25 |
| Wide changed lines   |                        8 |     76.05 → 58.95 |                 83.60 → 65.70 |  100.65 → 98.90 |     195.70 → 170.65 |
| 550 extra characters |                        8 |     72.05 → 65.80 |                 78.35 → 71.25 | 129.30 → 120.70 |     212.70 → 200.85 |

The selected code passed 3,297 Core unit tests and 495 focused integration tests on the isolated base. They covered journal order, reuse of inserted fragments, word index invalidation, markers, public events, stale plans before and after preparation, CRLF boundaries, cancellation and syntax through undo and redo. All runtime files used for C matched the committed changes. No benchmark hooks are part of the runtime.
