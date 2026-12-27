# Git patch refresh and notebook return performance

## Setup

This comparison uses Windows, Electron 45.8.2 and Node 24.24.0. Each renderer run starts a fresh process with a temporary Chromium profile. The editor copies have separate installations copied from the same dependency tree. Each timed process holds an exclusive slot in the workspace test queue.

The starting revisions are Core `8b0b10f38b7d395ad6d1d8cd4ad84d7f3ff7bdfb`, Git Panel `8f68d9c3f12094af8c932c6bcfb1313807758ec5` and Jupyter View `317c4f8d9f398af7292e85b8aa5e1dca5cddb25f`. The primary comparison uses only the following runtime changes, checked against their commits. A second comparison isolates the additional Marker change.

| Component    | Runtime revision                           | Files                                                                                               |
| ------------ | ------------------------------------------ | --------------------------------------------------------------------------------------------------- |
| Core         | `a0b28496585a7ca4d568dace41746195e1f30cda` | `src/text/model/text-patch.js`                                                                      |
| Git Panel    | `acf7e96220cf6d1a47e04c6a0ff9daf21aaf42a1` | `lib/models/patch/patch-buffer.js`                                                                  |
| Jupyter View | `3784040e617b667313e8c214b81db84496237384` | `lib/cells/cell-viewport.js`, `lib/cells/cell-view.jsx`, `lib/notebook-view.jsx`, `styles/main.css` |

A uses the original code, B changes only the text model in Core, C changes only the package under test, and D combines B and C. Each comparison uses the same benchmark source for every variant. [Raw timings](../benchmark/results/patch-and-notebook-2026-12-27.csv) retain run order and trial order within each run. Times below are medians across the individual trials for each case, in milliseconds. Phase medians need not add up. Animation callbacks measure opportunities to paint, excluding physical display latency.

## Repeated buffer updates

The [Node benchmark](../benchmark/text-buffer-diff.js) from `577a8ead6d71cd58300d74f70ade95a530c7443f` applies a series of immutable targets to a single buffer. Each update changes every third line. The saved case constructs the buffer from the initial text. The empty case first loads the same text into a new buffer and clears its undo stack, preserving the empty saved base used by a patch view. Both have a display layer, a context marker and an applied-change listener.

Run `node benchmark/text-buffer-diff.js --source <core-directory> --output timings.json` in Core. The A B B A series uses three warmups per case and nine measured updates per process, giving 18 samples per cell. Only `setTextViaDiff` is timed. Checks of the target text, revisions, number of edits, display row, marker position and final undo and redo are outside the timed interval.

| Pairs | Base  |     A |     B |
| ----: | ----- | ----: | ----: |
|   120 | Saved |  2.40 |  2.13 |
|   120 | Empty |  1.56 |  1.48 |
| 2,400 | Saved | 46.59 | 33.40 |
| 2,400 | Empty | 31.66 | 31.24 |

At 2,400 replacements with a saved base, the median fell by 28.3%. The empty-base case already represents all changes as one insertion and differed by 0.42 ms. The marker starts inside a context row because an edit including the preceding newline touches column zero of that row.

## Git Panel

A mounted unified diff receives five alternating pairs of sparse and dense refreshes per run. Each pair of lines is preceded by a context row. Sparse refreshes change one added row, and dense refreshes change every added row. The 2,400-pair series runs A B D C C D B A, then C D A B B A D C. The 120-pair control runs D A A D, then A D D A. Each table row covers 20 trials.

Model time starts before the repository cache is cleared and ends when the repository returns the new patch. Publication then runs through the mounted view's refresh promise. The call to `setTextViaDiff` on the existing editor buffer is part of publication. Frame time starts before the cache clear and runs through an editor update and the next animation callback. The fixture checks the buffer identity, the new text in the model and rendered line, an unchanged marker, and the scroll offset.

| Pairs | Refresh | Variant | Model | setTextViaDiff | Publication | Frame |
| ----- | ------- | ------- | ----: | -------------: | ----------: | ----: |
| 2400  | Dense   | A       |  37.9 |           48.6 |        72.7 | 111.2 |
| 2400  | Dense   | B       |  38.9 |           49.6 |        74.4 | 118.0 |
| 2400  | Dense   | C       |  35.2 |           48.2 |        72.0 | 109.5 |
| 2400  | Dense   | D       |  35.3 |           47.6 |        70.9 | 110.6 |
| 2400  | Sparse  | A       |  38.9 |            2.1 |        13.4 |  52.6 |
| 2400  | Sparse  | B       |  39.5 |            2.0 |        13.3 |  52.0 |
| 2400  | Sparse  | C       |  36.3 |            2.1 |        13.1 |  48.8 |
| 2400  | Sparse  | D       |  36.6 |            2.1 |        13.2 |  50.3 |
| 120   | Dense   | A       |   2.5 |           15.3 |        21.3 |  33.5 |
| 120   | Dense   | D       |   2.5 |           14.3 |        20.5 |  33.5 |
| 120   | Sparse  | A       |   2.7 |            1.3 |         5.5 |  32.6 |
| 120   | Sparse  | D       |   2.6 |            1.3 |         4.5 |  33.4 |

At 120 pairs, publishing a single changed row fell from 5.5 to 4.5 ms. The callback still arrived around 33 ms. At 2,400 pairs the updated package built a dense model in 35.2–35.3 ms across C and D, compared with 37.9–38.9 ms across A and B. The median time to the frame for the complete dense operation changed by less than 1 ms from A to D. These runs give no evidence of a large end-to-end gain from the saved-patch optimization in this initially empty buffer.

The text model merges row-preserving replacements with the saved patch in one ordered pass. This covers complete lines with terminators, including an earlier edit inside a later replacement. Shared edit rows, partial overlaps and multiple touched hunks retain general splice handling. Git Panel also batches the final text append and marker notifications, retains equivalent marker layers after a local edit, and checks for shared context before indexing all changed lines.

## Marker allocation

E adds the Marker change from Core `bb5f90678a05cd840d3a083234015b10dce65950` to D. Markers without custom properties can share one frozen object. Setting properties replaces that object on the affected marker. Supplying an explicit object preserves its identity. The comparison uses the same D sources in the two tests below.

The Node allocation check uses `--expose-gc` and runs D E E D with three warmups and eleven samples per process. Each sample begins with an existing buffer of 7,200 lines and five empty marker layers. Within one layer update batch, each group of three rows receives a six-column marker at column zero on each row and an exclusive six-column marker at column three on each of the last two rows. All use `invalidate: "never"`. The heap delta spans creation of the 12,000 markers with two forced collections on each side. Creation and comparison times exclude forced collection. Comparison checks every marker against its counterpart in a second buffer using `isEqual`.

| Variant | Distinct default objects | Heap delta in bytes | Creation (ms) | Comparison (ms) |
| ------- | -----------------------: | ------------------: | ------------: | --------------: |
| D       |                   12,000 |           6,638,924 |         15.89 |            6.57 |
| E       |                        1 |           5,958,000 |         15.08 |            6.20 |

The median heap increase for the marker set fell by 10.3%. This measures the additional live JavaScript heap in this fixture. It does not estimate total memory used by the editor.

The mounted Git check at 2,400 pairs ran D E E D E D D E, then E D D E D E E D, for 40 refreshes of each kind per variant. Both rounds are included. Each `git-patch-marker` record is independent of the earlier four-way comparison.

| Refresh | Variant | Model | setTextViaDiff | Publication |  Frame |
| ------- | ------- | ----: | -------------: | ----------: | -----: |
| Dense   | D       | 35.90 |          47.90 |       72.90 | 111.45 |
| Dense   | E       | 35.65 |          52.85 |       74.65 | 111.85 |
| Sparse  | D       | 36.90 |           2.15 |       13.10 |  50.70 |
| Sparse  | E       | 37.00 |           2.20 |       12.40 |  50.30 |

The allocation change was retained for lower memory use. Dense publication was 1.75 ms slower in this comparison. The median time to the frame moved by 0.4 ms in each direction across the two workloads. A separate instrumented run attributed about 14–16 ms of the dense update to refreshing the root syntax layer. It is excluded from all timing tables.

## Jupyter View

The notebook has code cells with varying line counts and no outputs. Three activations per run retain the current width, and three follow a change between 760 and 990 pixels while the tab is inactive. The 5,000-cell series runs A C C A, then C A A C. The 180-cell control runs C A A C. Each table row covers 12 trials for 5,000 cells and six for the control.

All four times start immediately before activation. Sync ends when activation returns. The first and second frame times end at the respective animation callbacks, before the next visibility check. Settled includes any further viewport work and the three consecutive idle frames required by the benchmark after the second callback.

| Cells | Width   | Variant | Sync | First frame | Second frame | Settled |
| ----- | ------- | ------- | ---: | ----------: | -----------: | ------: |
| 5000  | Changed | A       |  4.2 |        79.0 |        125.3 |   175.1 |
| 5000  | Changed | C       |  3.7 |        46.2 |         84.8 |   123.3 |
| 5000  | Same    | A       |  4.3 |        48.2 |         90.4 |   139.0 |
| 5000  | Same    | C       |  3.7 |        32.3 |         68.4 |   101.4 |
| 180   | Changed | A       |  1.4 |        19.8 |         33.0 |    83.6 |
| 180   | Changed | C       |  1.4 |        19.3 |         33.1 |    83.1 |
| 180   | Same    | A       |  1.4 |        19.7 |         33.4 |    83.8 |
| 180   | Same    | C       |  1.4 |        19.5 |         33.8 |    83.2 |

With 5,000 cells the median second frame arrived 40.5 ms earlier after a resize and 22.0 ms earlier at constant width. Idle confirmation improved by 51.8 ms and 37.6 ms respectively. The 180-cell control stayed within 1 ms. All runs had zero blank frames and zero measured scroll drift. The two large rounds used opposite orders because the initial baseline varied between processes. Both rounds are included.

From 512 cells onward, simple offscreen code inputs beyond the first 80 keep their line boxes while deferring their text and number. Cells with visible output, execution counts, timers or retained editors keep their ordinary previews. On a scrollbar jump the view locates the visible cells by binary search and restores their previews before full editors are mounted. The benchmark checks the selected cells, focus, active code, scroll anchor and a distant cell on the first frame after a jump.

A separate wheel check used `jupyter-view/benchmark/cell-scroll.test.js` with 1,200 cells, clearing the execution count for the no-output case. Each of four runs in A C C A order covered 54 intervals each at steps of 144, 480 and 480 pixels, with and without saved stream output. Neither variant exceeded 20 ms in its 648 intervals. Maximum measured anchor drift was zero. Both variants kept at most 23 editors alive.

## Reproduction

Use `git-panel/benchmark/git-patch.test.js` from `feb093935b36fd61c9d1d37e3bd76fff1117c6ba` and `jupyter-view/benchmark/notebook-return.test.js` from `b78370cb6e82531565073bd57a5d36e053dce3f1` in both comparison trees. Use the committed defaults for the large series. For the controls change only `pairs` to 120 or `cellCount` to 180 in both copies. Each renderer's `LUMINE_PERF` record contains the individual samples in `runs`. Run the first command on the baseline and the second on the candidate after switching the runtime sources. The local workspace manager summarizes each process. For individual trial data, run each benchmark directly with `node script/test-renderer.js` from Core and read the renderer output.

```sh
lem perf git-patch notebook-return --repeat 2 --output before.json
lem perf git-patch notebook-return --repeat 2 --compare before.json --output after.json
```

Record a new baseline after updating the benchmark files. The workspace manager checks benchmark digests, parameters and metric names before comparing runs. Keep earlier data with the benchmark revision that produced it.
