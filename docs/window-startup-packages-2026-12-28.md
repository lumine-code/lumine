# Startup costs in seven development packages on Windows

The [per-launch results](../benchmark/results/startup-packages-2026-12-28.csv) compare package changes on core `d34d989cc0` with Electron 45.8.2. The previous [startup series](../benchmark/results/startup-json-2026-12-28.csv) put Jupyter View and IDE at the top of the activation list. Their counts above 5 ms were six and five in the 81 reference launches. Git Panel had four. Its runtime was frozen at `c90c404` throughout this comparison.

A new baseline of 18 measured launches produced seven overruns in three windows. One fresh profile accounted for four loads above 5 ms, including Jupyter Cells, Jupyter REPL and Jupyter Watches. Jupyter View had the highest average activation time. In a separate diagnostic run, tracing synchronous requires showed that creating a watch store imported history support, publishing code lenses imported execution code and opening a window with no notebook imported the notebook language server manager.

## Individual changes

Each listed stage compares one change with its immediate reference. The letters identify cumulative package snapshots in the CSV. The numbers are medians in milliseconds. Each pair uses the same scenario and switches the order of the two versions on the next repetition. Load includes package resources, main module evaluation and initialization.

| Stage                | Package         | Before     | After      | Pairs |        Load |  Activation |
| -------------------- | --------------- | ---------- | ---------- | ----: | ----------: | ----------: |
| watches (a → b)      | jupyter-watches | `36e082b`  | `1d9ee74`  |     8 | 3.70 → 1.85 | 1.70 → 1.75 |
| ide (b → c)          | ide             | `75d1bae`  | `b4839e9`  |    15 | 3.60 → 2.90 | 3.60 → 3.50 |
| view (c → d)         | jupyter-view    | `247753a`  | `c5a75c0`  |    12 | 2.80 → 2.50 | 4.25 → 3.80 |
| cells (d → e)        | jupyter-cells   | `ae66054`  | `f005ba3`  |     8 | 3.75 → 3.25 | 2.45 → 1.50 |
| git (e → f)          | git-chunk       | `92e3e8f`  | `d8d42db`  |     8 | 3.75 → 1.45 | 0.50 → 0.50 |
| repl (f → g)         | jupyter-repl    | `cddf6dee` | `6a7408e7` |     8 | 3.80 → 3.35 | 3.90 → 3.85 |
| empty-report (g → j) | linter          | `6d64368`  | `1a0e9a3`  |    12 | 3.60 → 3.90 | 3.95 → 3.00 |

- Jupyter Watches loads the store and history modules only when a live kernel first needs a store.
- IDE reads the document size limit on first use and registers its configuration observer with the first watched editor.
- Jupyter View listens for the first notebook before loading the language server bridge manager. A service arriving later sees notebooks that are already open.
- Jupyter Cells loads the legacy scanner on demand and prepares execution only when a lens is invoked.
- Git Chunk creates a view for eligible editors, loads comparison code when a repository is available and creates the picker when requested.
- Jupyter REPL keeps the output dock available to the opener and deserializer without loading it for ordinary file paths.
- Linter registers the provider and its event stream immediately. A provider with an initial empty project report can notify observers without allocating a message store. A later empty report must still clear all stored diagnostics.

The `combined` stage compared the first six changes against a. The sum of their load and activation times improved in all 21 pairs, from a median of 35.4 to 28.7 ms. The sole remaining overrun after those changes was a 6 ms Linter activation in fresh pair 2. In all 178 measured windows through this stage, Linter exceeded the activation budget seven times.

The first Linter experiment (`linter`, g → h) delayed allocation until a write, but ESLint, Ruff and Tasks immediately published empty reports. The median paired activation change was zero. The `final` rows cover the interim a → h comparison. The `empty-report` stage compares the revised Linter with g, and `confirmed` compares all retained changes with a. For the Linter comparisons the last two columns of the CSV measure registering a diagnostic provider and publishing an empty report after startup.

## Direct comparison

The `confirmed` series compares a with j in six pairs for each scenario. All 18 pairs are included. The sum of the seven package loads and activations fell in every pair, with a median reduction of 7.85 ms per pair. Its two group medians were 44.65 and 37.85 ms. This sum measures synchronous package work, excluding other startup phases.

| Scenario                  | Seven packages (ms) | All package loading (ms) | Synchronous activation (ms) |   Window (ms) | Launch to edit (ms) | Overruns in seven packages | Overruns in fleet |
| ------------------------- | ------------------: | -----------------------: | --------------------------: | ------------: | ------------------: | -------------------------: | ----------------: |
| Fresh profile with a file |       50.85 → 42.70 |              549.5 → 568 |               171.5 → 160.5 |   1448 → 1442 |   2327.74 → 2266.10 |                     10 → 2 |            15 → 4 |
| Restored project          |       42.45 → 34.25 |                488 → 476 |                 153.5 → 147 |   1661 → 1674 |   2128.08 → 2141.76 |                      0 → 1 |             1 → 5 |
| Empty window              |       43.25 → 36.25 |              495 → 485.5 |                 157 → 149.5 | 1391 → 1367.5 |                   — |                      0 → 2 |             0 → 3 |

The last two columns count individual package phases above 5 ms. The revised packages recorded five such events, all at 6 ms. These were Linter loading in fresh pair 1, Jupyter Cells loading in fresh pair 3, Jupyter View activation in project pair 1, and Jupyter View and Jupyter REPL activation in empty pair 4. In the full fleet the number of launches with no overrun fell from 12 to 11, even though the number of overruns fell from 16 to 12.

Host load varied between pairs. In the ten pairs where both launches averaged below 50% host CPU, the median paired reduction for the seven packages was also 7.85 ms. Overruns in those packages rose from one to two. The data support a reduction in package work but do not establish a lower overrun rate or a consistent improvement in overall window or first edit time. The restored project's median restore time moved from 523 to 520 ms.

## First use

Five pairs of warm, newly launched windows compared a and g for the first operation after startup. The table gives medians in milliseconds. These are separate from Time Cop's package times. The median host CPU utilization during startup was 34.8% before and 46.1% after. With this small sample and uneven system load, these timings describe the tested windows.

| Operation                                                      | Before | After |
| -------------------------------------------------------------- | -----: | ----: |
| Create the first watch store for a test kernel                 |    0.0 |   2.2 |
| Ask the IDE service about an absent editor                     |    0.1 |   0.2 |
| Construct the output pane and view                             |   28.8 |  34.7 |
| Open a changed Python file and wait for its Git hunk           |  730.5 | 704.9 |
| Show the Git Chunk picker                                      |   28.2 |  30.4 |
| Prepare the first Run Cell request                             |    1.9 |   3.3 |
| Open an untitled notebook and check the language server bridge |   91.5 |  90.4 |

The zero for watch storage is below the renderer clock's resolution. The watch and cell probes use test doubles for the kernel and execution service. The latter checks that the current source block is delivered and excludes kernel startup and execution. Git runs against a temporary local repository. The output pane is checked for singleton identity and the notebook for a connected view and an attached bridge.

## Linter test isolation

On Windows with core `d34d989cc0`, Electron 45.8.2 and CI unset, `empty-publication-startup.test.js` crashed the renderer with `0xC0000005` (process exit −1073741819, runner exit 100) on both the original Linter and the candidate. The other six files passed individually. Both the sequence below and its alphabetical variant reproduced the crash. These commands run from the isolated core directory with `$pkg` set to the absolute path of the Linter checkout and a separate test profile for each invocation.

```powershell
node script/test-renderer.js "$pkg/test/integration/empty-publication-startup.test.js"
node script/test-renderer.js "$pkg/test/integration/bootstrap-startup.test.js" "$pkg/test/integration/empty-publication-startup.test.js" "$pkg/test/integration/indie-delegate.test.js" "$pkg/test/integration/indie-delegate-async.test.js" "$pkg/test/integration/indie-prepared-publication.test.js" "$pkg/test/integration/provider-state.test.js" "$pkg/test/integration/project-path-policy.test.js"
```

The test used Chromium's `structuredClone` to normalize arrays from a Node VM context. Using `Array.from` for the primitive entries fixed both the standalone test and the 56-test sequence on the reference copy. The final test also checks the array type. The test fix is isolated in `f33c5d2`. All seven files passed independently after the fix, as did all 57 tests in both orders.

## Method

The harness launched separate processes in development mode with isolated profiles and fixed snapshots of the same 251 development packages. Every accepted window loaded the same 250 non-theme packages and had 252 active entries including themes. The project fixture reopened four tabs from the folder alone. Each fresh launch opened one generated file in a new profile. Where a file was open, the harness inserted text through Chromium, verified it and undid the edit. Trial zero prepared each profile and is excluded from summaries. All measured trials are retained, including high CPU loads.

The early Git Chunk and Jupyter REPL series included windows with heavy host load. For the baseline and startup comparisons the harness recorded the elapsed values at the same clock reads used for the normal rounded counters. Each package load column sums the three unrounded intervals. The two overrun columns use Time Cop's original rounded counters and strict greater-than test. They list each affected package and duration in milliseconds. The separate first-use series used the unmodified package timers, so its unrounded columns are empty. No change to the editor's timing rules is required.
