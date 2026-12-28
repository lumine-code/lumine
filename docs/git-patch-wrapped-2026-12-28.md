# Tree-sitter in wide Git patches

## What changed

The syntax worker can apply at least 128 independent descending replacements in a single storage batch while keeping journal order and physical UTF-16 offsets. The buffer can compose separated rows directly. Edits that shift rows, overlap or change direction keep sequential processing. Transport, rendering and scroll behavior are unchanged.

Plain Text can reuse a full root tree for one dense revision of equivalent ASCII substitutions. The new tree owns a reader for the new snapshot. It still invalidates queries. The parser checks changed characters within its normal time budget and falls back on a width change, whitespace change, changed non-ASCII unit, restricted root or active injected layer. This requires the updated grammar descriptor. Other grammars retain normal parsing.

## Comparison

Runs used Windows, Node 24.24.0 and Electron 45.8.2. Each process had a fresh profile and an exclusive test slot. Git Panel was fixed at `c90c404d88cff00e16d2025e817611920536050c`. Both variants used Core `565e276f4b650ecbd70f4d1b29ef359b177bd7ff` with the same dependencies. A used the original sources and Plain Text `5ca341bb7193f354f2727829bf1e55f1e4a91007`. J overlaid only the following runtime files on that base. The parser binary and source pin stayed unchanged.

| Revision                                              | Files                                                           |
| ----------------------------------------------------- | --------------------------------------------------------------- |
| Core `d34d989cc00245a234ffb37e9a7605f93e40a4e7`       | `src/buffer/text-store.js`                                      |
| Core `ba283dd2dc8678a49804e069cbc8f8710ade6a12`       | `src/syntax/worker/host/edits.js`, `src/buffer/text-changes.js` |
| Core `f1852347c4d75af9c2b569d352b4976fbafde50b`       | `src/syntax/tree-sitter/{document,parse-jobs,parser}.js`        |
| Plain Text `9a2454a7eb72d0cac681be625b852ad96ec58464` | `grammars/text.json`                                            |

The [raw samples](../benchmark/results/git-patch-wrapped-2026-12-28.csv) identify each variant by the final runtime change in each repository. The runtime sources used for timing were checked against these commits. The isolated probe used Git Panel's `benchmark/git-patch.test.js` with a 950 × 340 unified view of `example.txt`. Only the Git read was synthetic. In the main fixture each of 2,400 pairs had one context, one removed and one added row. For wide context, append 170 periods to every context row. For wide replacements, append a space, two slashes, a space and 166 copies of `z` to each added row. Both inputs start at 580,049 UTF-16 units. Map the middle added row to its screen row and position it five screen rows below the top.

Each run alternated five single-row and five dense refreshes. The tenth refresh widened the numeric suffix from one digit to two. Wide wrapped cases used four runs per variant in balanced order, AJJAJAAJ or JAAJAJJA. For the unwrapped control, disable soft wrapping before positioning the wide context fixture. The paired controls used two runs per variant in AJJA or JAAJ order. The largest fixture produced valid samples only in J, with two processes per owner. The series includes 600 measured refreshes in 60 renderer processes. Each median below pools all matching samples in milliseconds. Use the run column to group repeated observations in a single process.

The frame time ends after the editor update and the next animation frame. Grammar time ends when `whenGrammarSettled()` resolves. Both start at the repository refresh, so these times overlap. The synchronous publication interval starts at model readiness and includes `setTextViaDiff`. The worker send interval includes worker execution and acknowledgement. The inline journal interval covers recording changes. Each run's maximum animation frame gap is repeated on its ten rows and includes scheduling delays.

| Fixture                | Owner  | Samples per variant per refresh type | Dense publication A → J | Dense frame A → J | Dense grammar A → J | Sparse frame A → J | Sparse grammar A → J |
| ---------------------- | ------ | -----------------------------------: | ----------------------: | ----------------: | ------------------: | -----------------: | -------------------: |
| Wide context           | worker |                                   20 |           86.20 → 77.25 |   127.95 → 116.50 |     294.90 → 204.05 |      53.30 → 51.05 |        56.05 → 53.65 |
| Wide context           | inline |                                   20 |           64.90 → 65.40 |   108.90 → 104.45 |     130.40 → 112.05 |      58.80 → 59.00 |        59.05 → 57.70 |
| Wide replacements      | worker |                                   20 |           65.50 → 63.80 |     99.05 → 94.95 |     245.00 → 186.65 |      43.10 → 41.60 |        44.55 → 44.15 |
| Wide replacements      | inline |                                   20 |           57.30 → 56.70 |     95.00 → 93.05 |      118.90 → 99.15 |      42.60 → 40.90 |        42.15 → 41.75 |
| Wide context, wrap off | worker |                                   10 |           92.15 → 72.60 |   139.20 → 113.60 |     321.70 → 217.25 |      68.65 → 57.70 |        72.10 → 60.45 |
| Wide context, wrap off | inline |                                   10 |           58.40 → 63.20 |   103.50 → 107.70 |     133.75 → 115.05 |      53.00 → 58.35 |        54.90 → 59.45 |
| No padding             | worker |                                   10 |           91.85 → 67.85 |   142.70 → 107.20 |     312.25 → 191.55 |      77.60 → 50.35 |        78.55 → 50.80 |
| No padding             | inline |                                   10 |           62.20 → 63.75 |   101.55 → 100.75 |     108.70 → 102.90 |      50.85 → 49.75 |        48.45 → 48.50 |
| 120 pairs, no padding  | worker |                                   10 |           20.60 → 22.35 |     34.05 → 34.20 |       34.95 → 35.20 |      33.05 → 32.50 |          7.15 → 7.55 |
| 120 pairs, no padding  | inline |                                   10 |           19.40 → 18.90 |     33.90 → 34.05 |       22.05 → 21.60 |      33.00 → 33.40 |          7.05 → 6.95 |
| 550 extra characters   | worker |                          10 (J only) |              — → 101.70 |        — → 145.95 |          — → 250.45 |          — → 78.70 |            — → 81.75 |
| 550 extra characters   | inline |                          10 (J only) |               — → 78.25 |        — → 121.35 |          — → 132.25 |          — → 69.90 |            — → 71.15 |

## Interpretation

Dense worker updates showed the clearest benefit. The median of per-run maximum frame gaps fell from 176.8 to 141.0 ms for wrapped context and from 116.2 to 114.1 ms for wrapped replacements. For unwrapped context in inline mode, dense frame time increased from 103.5 to 107.7 ms despite earlier grammar settlement. Sparse inline frames in this control increased from 53.0 to 58.35 ms. Sparse updates and the 120-pair control showed small changes in both directions. The normal-width worker control varied considerably between processes. The last dense refresh cannot reuse the graphic structure. For wrapped context in inline mode its four-sample median grammar time increased from 126.9 to 132.0 ms. The main comparison includes these fallback samples.

Every recorded refresh checked the same buffer, an intact marker on the unchanged context, scroll position, updated visible text, grammar and paragraph scopes. The wide replacement case also checked the visible wrapped continuation. Inline checks compared tree revision and input with the buffer. Worker analysis checked the complete root text, length and absence of errors. Separate integration tests compared tree structure, text and scopes with fresh parsing through undo and redo.

## Worker diagnostics

A separate instrumented series used wide context with wrapping. D added an experimental worker batch path to A. F also added reverse composition. Both preceded the final extraction of the worker batch helper. Neither included the grammar change. The following medians cover dense updates only. Host timing measured the worker handler directly. The wait includes work between the applied-change event and the start of sending. Preparation is the sender interval outside timed requests. Chunk time sums 19 requests per revision. Request time includes queueing and execution. Medians of the parts need not sum to the median total.

| Variant | Samples |  Wait | Preparation | Begin | Chunks | Commit request | Commit on host | Send to acknowledgement | Grammar |
| ------- | ------: | ----: | ----------: | ----: | -----: | -------------: | -------------: | ----------------------: | ------: |
| A       |      10 | 24.80 |        1.20 |  1.80 |   3.15 |         133.05 |         132.70 |                  139.00 |  283.20 |
| D       |      25 | 23.80 |        1.40 |  1.80 |   3.00 |          89.00 |          88.90 |                   95.00 |  237.40 |
| F       |      20 | 24.05 |        1.40 |  1.80 |   2.80 |          80.25 |          80.15 |                   85.95 |  230.10 |

## Large unchanged context and memory

With 550 extra characters per context row, the initial buffer held 1,492,049 UTF-16 units. The baseline replaced the trimmed middle as a single change and invalidated the marker. Its run failed that assertion and is excluded from timing comparisons. The bounded scan preserved the 2,400 replacements and the marker. A separate buffer test checked the marker after undo and redo.

For the same size fixture, a Node process held the original and updated snapshots, warmed up three times and measured nine calls to `TextStore.diff` per variant. With the patch alive, the median increase in JS heap after explicit garbage collection was 6,064 bytes for the coarse patch and 3,187,128 bytes for the precise patch. Before collection the corresponding increases were 21,496 and 10,956,192 bytes. These measurements cover JS heap changes for the operation. Peak memory and renderer RSS were outside the measurement. The scan limits combined input to 8,388,608 UTF-16 units, retained changed text to 2,097,152 units and changed tokens to 4,096. Ambiguous row alignment or an exceeded budget still permits a coarse replacement.
